/**
 * One camera's picture socket (4800 for the tele, 4804 for the wide). It is opened with the control
 * link and stays open while connected: the app keeps both sockets alive with a test_connection
 * every 4 s, asks begin_streaming on the camera whose view is live, and never closes a socket to
 * change what it shows.
 *
 *   → { id, method }\r\n                 begin_streaming | stop_streaming | get_stacked_img |
 *                                        get_current_img | test_connection
 *   ← { id, method, code, result }\r\n   JSON reply lines, between pictures
 *   ← picture frame                      live previews (image_id 65535 or type preview), and the
 *                                        answers to get_stacked_img / get_current_img (image_id = id)
 */
import net from 'node:net';
import { SafeEmitter } from '../../util/events.js';
import { errMsg, logger } from '../../log.js';
import { FrameReader, IMG_TYPE, isLive, LIVE_IMAGE_ID, type Camera, type Frame } from './frames.js';

const log = logger('seestar.image');

const HEARTBEAT_MS = 4_000;
const FIRST_REDIAL_MS = 500;
const REDIAL_MIN_MS = 3_000;
const REDIAL_MAX_MS = 30_000;
/**
 * A begin_streaming the firmware does not act on (sent while the view was still starting, verified
 * 2026-11-04: after a tele -> wide switch the wide pushed nothing until the socket was redialled
 * 90 s later) is sent again (stop + begin) if no live frame came within KICK_MS, up to KICKS times;
 * then the socket is redialled. Once frames flow, a silence of STREAM_SILENCE_MS redials too.
 */
const KICK_MS = 8_000;
/**
 * Over the ZWO tunnel the wide camera's first picture byte came 29 s after begin_streaming
 * (2026-11-12), so the 8 s kicks (stop + begin) and the 24 s redial restarted it every time and no
 * frame ever arrived: the obstruction survey could not get one. There the first kick waits this long
 * (plus one live exposure, see armKick).
 */
export const TUNNEL_KICK_MS = 300_000;
/**
 * over the tunnel a frame can be held up for minutes (a 16.6 MB RAW frame at 0.12 MB/s is ~140 s,
 * 2026-11-29); a redial throws it away and costs ~30 s to restart. 45 s kicks restarted a quality
 * probe's 60 s subs before one could come in.
 */
export const TUNNEL_STREAM_SILENCE_MS = 300_000;
const KICKS = 2;
/**
 * While the stream is paused, a preview grab resumes it for the frame it needs; it stops again this
 * long after the last one, so a run of grabs (a survey, a focus sweep) does not restart it each time.
 */
const PAUSED_GRAB_LINGER_MS = 20_000;
/**
 * Burst mode: a begin_streaming waits until the socket has brought no picture bytes for this long,
 * so the tail of the last picture (and any frame the camera sent before its stop) is through first.
 */
export const DRAIN_QUIET_MS = 1_500;
/**
 * Burst mode with only a viewer waiting (no grab): the next picture is asked for this soon after the
 * last one stopped arriving. Nothing needs a frame exposed after some event, so only the tail of the
 * last picture has to be through.
 */
export const WATCH_QUIET_MS = 250;
/** a chunk bigger than any JSON reply on the picture socket is picture data */
const PICTURE_CHUNK_BYTES = 1024;
/**
 * Burst mode (the ZWO tunnel) streams a watched view continuously but never lets it fall behind:
 * every live JPEG carries the scope's running image counter (+1 per exposure, ~1 a second), the first
 * frame after a begin_streaming is a fresh one, so the counter the scope is at now is known from it
 * and the clock, and a frame this many exposures older than that means frames are queuing at the
 * scope (the tunnel carried 0.2-0.95 MB/s, 2026-11-28, against ~0.8 MB a second of bin-2 frames):
 * the stream is stopped, what was already sent drains (it is shown) and it starts again.
 */
export const MAX_BEHIND_FRAMES = 1.5;
/**
 * Burst mode: a grab takes only a frame exposed after the begin that asked for it. A stop reaches
 * the scope late (the tunnel's upstream delay), so frames sent before it can still be arriving when
 * the next grab begins (2026-11-28: three frames, 4-10 s after one begin): a focus sweep would have
 * measured the previous position. The counter the scope is at when the begin goes out is estimated
 * from the last frame's counter and the clock; frames this many exposures short of it are not fresh.
 */
const FRESH_MARGIN_FRAMES = 1.5;
/** the estimate is only made from a frame this recent (after longer, nothing old is still in flight) */
const FRESH_HORIZON_MS = 30_000;
const STREAM_SILENCE_MS = 45_000;
const FIRST_ID = 1;

export type GrabKind = 'stacked' | 'current' | 'preview';

/**
 * A grab whose time is up while a picture is still coming in (its bytes arrived this recently) waits
 * on for it: over the ZWO tunnel a bin-1 RAW frame is 16.6 MB and the S30 Pro's tunnel carried
 * 0.12 MB/s (2026-11-29), ~140 s a frame, so every quality probe's 80 s grab ran out mid-picture.
 */
export const GRAB_BYTES_GRACE_MS = 10_000;
/** but never longer than this past its own time */
const GRAB_MAX_OVERRUN_MS = 300_000;

interface Waiter {
  id: number | null;
  kind: GrabKind;
  resolve: (f: Frame) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export interface ImageLinkStatus {
  camera: Camera;
  connected: boolean;
  streaming: boolean;
  liveFrames: number;
  lastFrameAt: number | null;
  note: string | null;
  /** the viewer paused the live stream (to save bandwidth); preview grabs still get their frames */
  paused: boolean;
  watched: boolean;
}

/** Does a frame of this type answer a grab of this kind? */
function answers(kind: GrabKind, imgType: number): boolean {
  if (kind === 'stacked') return imgType === IMG_TYPE.jpegStack || imgType === IMG_TYPE.rawStack;
  return imgType === IMG_TYPE.preview || imgType === IMG_TYPE.jpegStack;
}

export class SeestarImageLink extends SafeEmitter {
  private socket: net.Socket | null = null;
  private wanted = false;
  private isConnected = false;
  private wantStream = false;
  private isStreaming = false;
  private nextId = FIRST_ID;
  private readonly waiters: Waiter[] = [];
  private readonly reader: FrameReader;
  private heartbeat: NodeJS.Timeout | null = null;
  private silence: NodeJS.Timeout | null = null;
  private kick: NodeJS.Timeout | null = null;
  private kicks = 0;
  /**
   * Whether live frames should be arriving now (the camera's view in ContinuousExposure): the
   * watchdogs act only then; during a GoTo, an autofocus or a stack's long subs they wait.
   */
  expecting: () => boolean = () => true;
  /** a live frame came since the last begin_streaming */
  private flowing = false;
  /** picture bytes arrived since the kick was last armed: a frame is on its way, do not restart it */
  private gotBytes = false;
  /**
   * The live stream is paused from the web UI: no begin_streaming while nothing needs a frame. A
   * preview grab (an agent's or a tool's) resumes it until PAUSED_GRAB_LINGER_MS after the last one.
   */
  private paused = false;
  /**
   * Someone is watching this camera's live picture (a viewer of its video source). Unwatched, the
   * stream runs only for a grab, as when paused: over the tunnel a full-resolution frame per sub is
   * ~3 MB, more than half the link (2026-11-18), and nobody was looking at it.
   */
  private watched = false;
  private linger: NodeJS.Timeout | null = null;
  /** when the socket last brought bytes: a burst begins only once what was in flight has drained */
  private lastBytesAt = 0;
  private drainTimer: NodeJS.Timeout | null = null;
  /** burst mode: stopped, and the pictures already on their way still come (they are shown) */
  private trailing = false;
  /** burst mode: the image counter of the first fresh frame of this stream, and when it came */
  private refId: number | null = null;
  private refAt = 0;
  /**
   * Burst mode: frames are wanted at full resolution (a measurement, a focus sweep): even a watched
   * stream then runs one fresh frame at a time, so no frame from before a focuser move is measured.
   */
  burstOnly: () => boolean = () => false;
  /** the camera's live frame rate (its ContinuousExposure fps), 0 outside the live view; set by the device */
  frameRate: () => number = () => 1;
  /** the newest image counter seen on a live frame, and when it came */
  private lastId: number | null = null;
  private lastIdAt = 0;
  /** burst mode: frames short of this counter were sent before this stream's begin (null: all fresh) */
  private freshFromId: number | null = null;
  /** burst mode: when this stream's begin_streaming went out */
  private beganAt = 0;
  private redial: NodeJS.Timeout | null = null;
  private redialMs = FIRST_REDIAL_MS;
  private _note: string | null = null;
  last: Frame | null = null;
  lastLive: Frame | null = null;
  liveFrames = 0;

  constructor(
    private host: string,
    private port: number,
    readonly camera: Camera,
    private readonly connectFn: (host: string, port: number) => net.Socket = (h, p) => net.connect({ host: h, port: p }),
    /** how long after begin_streaming the first kick waits (longer over the ZWO tunnel) */
    private readonly kickMs = KICK_MS,
    /** how long a flowing stream may go without a frame before the socket is redialled */
    private readonly streamSilenceMs = STREAM_SILENCE_MS,
    /** over the ZWO tunnel: a stream that runs only for grabs carries one picture at a time (see `continuous`) */
    private readonly burst = false,
  ) {
    super();
    this.setMaxListeners(50);
    this.reader = new FrameReader(
      (f) => this.onFrame(f),
      (line) => this.onJson(line),
    );
  }

  get connected(): boolean {
    return this.isConnected;
  }

  get streaming(): boolean {
    return this.isStreaming;
  }

  get note(): string | null {
    return this._note;
  }

  status(): ImageLinkStatus {
    return { camera: this.camera, connected: this.isConnected, streaming: this.isStreaming, liveFrames: this.liveFrames, lastFrameAt: this.last?.at ?? null, note: this._note, paused: this.paused, watched: this.watched };
  }

  open(): void {
    if (this.wanted) return;
    this.wanted = true;
    this.redialMs = FIRST_REDIAL_MS;
    this.dial();
  }

  close(): void {
    this.wanted = false;
    this.wantStream = false;
    if (this.redial) clearTimeout(this.redial);
    this.redial = null;
    this.drop('closed', false);
  }

  retarget(host: string, port: number): void {
    if (host === this.host && port === this.port) return;
    this.host = host;
    this.port = port;
    if (this.wanted) {
      this.drop('retargeted', true);
    }
  }

  /** Ask the camera for live frames; remembered across redials. */
  startStream(): void {
    this.wantStream = true;
    this.apply();
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /**
   * Burst mode: frames from now on must be exposed after this call (a measurement starts, burstOnly
   * just turned on): a running stream is stopped and begun again, which sets the freshness mark.
   */
  freshStart(): void {
    if (!this.burst || !this.isConnected) return;
    if (this.isStreaming) this.halt();
    this.apply();
  }

  /** Pause (or resume) the live stream; grabs keep working. */
  setPaused(on: boolean): void {
    if (on === this.paused) return;
    this.paused = on;
    this.apply();
    this.changed();
  }

  /** A viewer started (or stopped) watching this camera's live picture. */
  setWatched(on: boolean): void {
    if (on === this.watched) return;
    this.watched = on;
    this.apply();
    this.changed();
  }

  /** The stream runs for a viewer (unless paused) or for a grab waiting on a frame. */
  private get live(): boolean {
    return (this.watched && !this.paused) || this.previewWanted;
  }

  /**
   * Burst mode (the ZWO tunnel): one fresh frame, then stop, when only a grab waits (no viewer) or
   * full resolution is wanted (burstOnly). The camera pushes a frame per exposure whether or not the
   * last one got through, and the tunnel carries 0.7-0.95 MB/s (2026-11-28) while a bin-2 frame is
   * ~0.8 MB a second and a bin-1 one 2.5-3 MB: a free-running stream queued frames at the scope, the
   * picture ran 10-30 s behind a pan and the control replies waited behind it (4-21 s). A viewer's
   * stream otherwise runs on, paced so it is never more than one frame behind (paceBurst).
   */
  private get bursting(): boolean {
    return this.burst && (this.burstOnly() || !(this.watched && !this.paused));
  }

  private get previewWanted(): boolean {
    return this.waiters.some((w) => w.id === null);
  }

  /** Start or stop the stream to match `wantStream`, the pause and the grabs waiting for a frame. */
  private apply(): void {
    if (!this.isConnected) return;
    if (this.wantStream && this.live) {
      if (this.linger) clearTimeout(this.linger);
      this.linger = null;
      if (this.isStreaming) return;
      // burst: what is still in flight (sent before the stop) drains first, so the first frame after
      // this begin is a fresh one (its counter is the reference) and nothing queues behind it
      if (this.burst) {
        const quietIn = this.lastBytesAt + (this.previewWanted ? DRAIN_QUIET_MS : WATCH_QUIET_MS) - Date.now();
        if (quietIn > 0) {
          this.drainTimer ??= setTimeout(() => {
            this.drainTimer = null;
            this.apply();
          }, quietIn);
          return;
        }
      }
      this.isStreaming = true;
      this.kicks = 0;
      this.begin();
      this.changed();
      return;
    }
    if (!this.isStreaming) return;
    // burst: nothing waits for a frame any more, so nothing more is sent
    if (!this.wantStream || this.bursting) {
      this.halt();
      return;
    }
    this.linger ??= setTimeout(() => {
      this.linger = null;
      if (this.isConnected && this.isStreaming && !this.live) this.halt();
    }, PAUSED_GRAB_LINGER_MS);
  }

  private halt(): void {
    if (this.burst) this.trailing = true;
    if (this.linger) clearTimeout(this.linger);
    this.linger = null;
    this.isStreaming = false;
    this.write('stop_streaming');
    this.disarmSilence();
    this.disarmKick();
    this.changed();
  }

  /**
   * The camera's view just started exposing: ask for the stream again (stop + begin), since a
   * begin_streaming that arrived before the exposures started is not acted on.
   */
  restartStream(): void {
    this.wantStream = true;
    if (!this.isConnected) return;
    if (!this.live) {
      this.apply();
      return;
    }
    if (this.isStreaming) this.write('stop_streaming');
    this.isStreaming = true;
    this.kicks = 0;
    this.begin();
    this.changed();
  }

  private begin(): void {
    this.flowing = false;
    if (this.burst) {
      this.trailing = false;
      this.refId = null;
      const now = Date.now();
      this.beganAt = now;
      // the counter now: the last frame's plus the exposures since (none counted outside the live view)
      this.freshFromId = this.lastId !== null && now - this.lastIdAt < FRESH_HORIZON_MS ? this.lastId + ((now - this.lastIdAt) / 1000) * Math.max(0, this.frameRate()) : null;
    }
    this.write('begin_streaming');
    this.armSilence();
    this.armKick();
  }

  private armKick(): void {
    if (this.kick) clearTimeout(this.kick);
    this.gotBytes = false;
    // the first frame after a begin is the exposure under way: a kick before it can be done restarts
    // it (a quality probe's 60 s sub was kicked at 45 and 90 s and never came, S30 Pro, 2026-11-29)
    const rate = this.frameRate();
    const exposureMs = rate > 0 ? 1000 / rate : 0;
    this.kick = setTimeout(() => {
      this.kick = null;
      if (!this.isStreaming || this.flowing || !this.isConnected) return;
      if (!this.expecting() || this.gotBytes) {
        this.armKick();
        return;
      }
      if (this.kicks >= KICKS) {
        this.drop(`no live frames ${Math.round(((this.kickMs + exposureMs) * (KICKS + 1)) / 1000)} s after begin_streaming`, true);
        return;
      }
      this.kicks++;
      log.info(`${this.camera}: no live frame ${Math.round((this.kickMs + exposureMs) / 1000)} s after begin_streaming, asking again (${this.kicks}/${KICKS})`);
      this.write('stop_streaming');
      this.begin();
    }, this.kickMs + exposureMs);
  }

  private disarmKick(): void {
    if (this.kick) clearTimeout(this.kick);
    this.kick = null;
  }

  stopStream(): void {
    this.wantStream = false;
    this.apply();
  }

  /**
   * One picture: the current stack (get_stacked_img), the firmware's current frame (get_current_img,
   * the picture the app shows when the stream is paused), or the next live preview.
   */
  grab(kind: GrabKind, timeoutMs: number): Promise<Frame> {
    if (!this.isConnected) return Promise.reject(new Error(`the ${this.camera} camera's picture socket is not connected`));
    return new Promise<Frame>((resolve, reject) => {
      const id = kind === 'preview' ? null : this.nextId++;
      const due = Date.now() + timeoutMs;
      const expire = () => {
        // a picture part-way in may be this grab's answer: wait for it while its bytes keep coming
        if (this.reader.receiving && Date.now() - this.lastBytesAt < GRAB_BYTES_GRACE_MS && Date.now() - due < GRAB_MAX_OVERRUN_MS) {
          w.timer = setTimeout(expire, GRAB_BYTES_GRACE_MS);
          return;
        }
        this.forget(w);
        const late = Date.now() - due > 1000 ? ` (and ${Math.round((Date.now() - due) / 1000)} s more for a picture that stopped coming)` : '';
        reject(new Error(`no ${kind === 'stacked' ? 'stacked image' : 'frame'} from the ${this.camera} camera in ${Math.round(timeoutMs / 1000)} s${late}`));
      };
      const w: Waiter = { id, kind, resolve, reject, timer: setTimeout(expire, timeoutMs) };
      this.waiters.push(w);
      if (id === null) this.apply();
      if (id !== null) this.write(kind === 'stacked' ? 'get_stacked_img' : 'get_current_img', id);
    });
  }

  private dial(): void {
    if (!this.wanted || this.socket) return;
    let socket: net.Socket;
    try {
      socket = this.connectFn(this.host, this.port);
    } catch (err) {
      this._note = errMsg(err);
      this.scheduleRedial();
      return;
    }
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 10_000);
    socket.on('connect', () => {
      if (this.socket !== socket) return;
      this.isConnected = true;
      this._note = null;
      this.redialMs = FIRST_REDIAL_MS;
      this.reader.reset();
      this.heartbeat = setInterval(() => this.write('test_connection'), HEARTBEAT_MS);
      log.info(`${this.camera} picture socket connected (${this.host}:${this.port})`);
      this.apply();
      this.changed();
    });
    socket.on('data', (chunk: Buffer) => {
      if (this.socket !== socket) return;
      try {
        this.reader.push(chunk);
      } catch (err) {
        log.warn(`${this.camera} picture socket: ${errMsg(err)}`);
        this.reader.reset();
      }
      // a picture is part-way in (heartbeat replies do not count): the stream is not silent,
      // whatever its pace over the tunnel, and restarting it would throw the picture away
      if (this.reader.receiving || chunk.length > PICTURE_CHUNK_BYTES) this.lastBytesAt = Date.now();
      if (this.reader.receiving) {
        this.gotBytes = true;
        if (this.silence) this.armSilence();
      }
    });
    socket.on('error', (err) => {
      if (this.socket !== socket) return;
      this.drop(errMsg(err), true);
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.drop('closed by the Seestar', true);
    });
  }

  private write(method: string, id = this.nextId++): void {
    const s = this.socket;
    if (!s || !this.isConnected) return;
    s.write(JSON.stringify({ id, method }) + '\r\n');
  }

  private onFrame(f: Frame): void {
    this.last = f;
    let kind: GrabKind | null = null;
    // an ack carries the request's id but no picture: the picture follows (or nothing does)
    if (f.header.imgType === IMG_TYPE.ack) {
      this.emit('frame', f, null);
      return;
    }
    // an answer carries the request's id. Everything else that comes while streaming is a pushed
    // live frame: the app's 65535 id, or (Jpg transfer mode, firmware 9.75) a JPEG stamped with its
    // own running id; a live frame answers every id-less preview waiter
    // A stacked image answers a waiting get_stacked_img even when it does not carry the request's id.
    // Taken first: while the stream runs (a viewer on the tele or stack view) every id-less frame
    // counted as live, so the stack's answer only fed the preview waiters and get_stacked_img timed
    // out every time (2026-12-21, S30 Pro: view_image source=stack 240 s, the stack view black).
    // A raw stack is always one. A JPEG is one only when the stream is not itself made of JPEGs (Jpg
    // transfer mode pushes the live frames with the stack's type): there a live frame would pass for the stack.
    const jpegIsStack = this.isStreaming || (this.burst && this.trailing) ? this.lastLive?.header.imgType === IMG_TYPE.preview : true;
    const isStack = f.header.imgType === IMG_TYPE.rawStack || (f.header.imgType === IMG_TYPE.jpegStack && jpegIsStack);
    const byId =
      (f.header.imageId !== 65535 ? this.waiters.find((w) => w.id === f.header.imageId) : undefined) ??
      (isStack ? this.waiters.find((w) => w.kind === 'stacked') : undefined);
    // burst mode: pictures sent before a stop still come and are shown (they are at most a frame or
    // two behind, see MAX_BEHIND_FRAMES)
    const live = !byId && (isLive(f.header) || this.isStreaming || (this.burst && this.trailing));
    // burst mode: only a frame of a running stream, exposed after its begin, answers a grab
    // (FRESH_MARGIN_FRAMES); the tail of a stopped one is shown but answers nothing (it is older than
    // whatever a grab asked for since, e.g. a focus sweep's next position)
    const fresh = !this.burst || !live || (this.isStreaming && this.isFresh(f));
    if (live && f.header.imageId !== LIVE_IMAGE_ID && (this.lastId === null || idDiff(f.header.imageId, this.lastId) > 0)) {
      this.lastId = f.header.imageId;
      this.lastIdAt = f.at;
    }
    if (live && this.burst) this.paceBurst(f, fresh);
    if (live) {
      this.liveFrames++;
      this.lastLive = f;
      if (this.isStreaming) {
        this.flowing = true;
        this.kicks = 0;
        this.disarmKick();
        this.armSilence();
      }
    }
    if (byId) {
      kind = byId.kind;
      this.forget(byId);
      clearTimeout(byId.timer);
      byId.resolve(f);
    } else if (live && fresh) {
      for (const w of this.waiters.filter((w) => w.id === null)) {
        this.forget(w);
        clearTimeout(w.timer);
        w.resolve(f);
      }
    } else {
      const byType = this.waiters.find((w) => w.id !== null && answers(w.kind, f.header.imgType));
      if (byType) {
        kind = byType.kind;
        this.forget(byType);
        clearTimeout(byType.timer);
        byType.resolve(f);
      }
    }
    this.emit('frame', f, kind);
  }

  /**
   * Burst mode, for each live frame: a grab has its fresh frame, so the stream stops; a viewer's
   * stream runs on unless this frame is more than MAX_BEHIND_FRAMES exposures older than the one the
   * scope is at now, which is then stopped and started again once what was sent has drained.
   */
  private paceBurst(f: Frame, fresh: boolean): void {
    if (!this.isStreaming) {
      setImmediate(() => this.apply());
      return;
    }
    // a frame sent before this stream's begin: neither a grab's answer nor the pacing reference
    if (!fresh) return;
    if (this.bursting) {
      this.halt();
      setImmediate(() => this.apply());
      return;
    }
    const id = f.header.imageId;
    // a stamp of 65535 (older firmware's live frames) carries no counter: nothing to pace by
    if (id === LIVE_IMAGE_ID) return;
    if (this.refId === null) {
      this.refId = id;
      this.refAt = f.at;
      return;
    }
    // the live view's rate; 0 outside it (a stack's subs): not paced
    const rate = this.frameRate();
    if (rate <= 0) return;
    const sinceRef = (id - this.refId + 0x10000) % 0x10000;
    const expected = ((f.at - this.refAt) / 1000) * rate;
    const behind = expected - sinceRef;
    if (behind > MAX_BEHIND_FRAMES) {
      log.debug(`${this.camera}: live frame ${behind.toFixed(1)} exposures behind: letting the tunnel catch up`);
      this.halt();
      setImmediate(() => this.apply());
    }
  }

  /** Burst mode: was this frame exposed after this stream's begin (see FRESH_MARGIN_FRAMES)? */
  private isFresh(f: Frame): boolean {
    if (this.freshFromId === null || f.header.imageId === LIVE_IMAGE_ID) return true;
    // what was in flight at the begin came within 4-10 s (2026-11-28); a frame this long after it was
    // sent after it, whatever the estimate said (an estimate from a stale rate ran ~20 frames ahead
    // and rejected every frame of a 20 s live exposure, 2026-11-29)
    if (idDiff(f.header.imageId, this.freshFromId) < -FRESH_MARGIN_FRAMES && f.at - this.beganAt < FRESH_HORIZON_MS) return false;
    // everything after the first fresh frame of a stream is newer still
    this.freshFromId = null;
    return true;
  }

  private onJson(line: string): void {
    let msg: { id?: number; method?: string; code?: number; result?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method === 'test_connection') return;
    if (typeof msg.code === 'number' && msg.code !== 0 && typeof msg.id === 'number') {
      const w = this.waiters.find((x) => x.id === msg.id);
      if (w) {
        this.forget(w);
        clearTimeout(w.timer);
        w.reject(new Error(`${msg.method ?? 'request'} on the ${this.camera} camera failed: code ${msg.code}`));
      }
    }
  }

  private forget(w: Waiter): void {
    const i = this.waiters.indexOf(w);
    if (i >= 0) this.waiters.splice(i, 1);
    if (w.id === null) this.apply();
  }

  private armSilence(): void {
    this.disarmSilence();
    // a stream of long exposures is silent for one exposure between its frames
    const rate = this.frameRate();
    const ms = this.streamSilenceMs + (rate > 0 ? 1000 / rate : 0);
    this.silence = setTimeout(() => {
      this.silence = null;
      if (!this.expecting()) this.armSilence();
      else this.drop(`no live frames for ${Math.round(ms / 1000)} s`, true);
    }, ms);
  }

  private disarmSilence(): void {
    if (this.silence) clearTimeout(this.silence);
    this.silence = null;
  }

  private drop(reason: string, redial: boolean): void {
    const socket = this.socket;
    this.socket = null;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.disarmSilence();
    this.disarmKick();
    if (this.linger) clearTimeout(this.linger);
    this.linger = null;
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = null;
    this.trailing = false;
    this.refId = null;
    this.freshFromId = null;
    const was = this.isConnected;
    if (socket) {
      socket.removeAllListeners();
      socket.on('error', () => undefined);
      if (was && this.isStreaming) {
        try {
          socket.write(JSON.stringify({ id: this.nextId++, method: 'stop_streaming' }) + '\r\n');
        } catch {
          /* closing anyway */
        }
      }
      socket.destroy();
    }
    this.isConnected = false;
    this.isStreaming = false;
    // replies die with the connection; a wait for the next live frame carries over
    for (const w of [...this.waiters]) {
      if (w.id === null) continue;
      this.forget(w);
      clearTimeout(w.timer);
      w.reject(new Error(`the ${this.camera} camera's picture socket closed (${reason})`));
    }
    if (was) {
      log.warn(`${this.camera} picture socket dropped: ${reason}`);
      this._note = reason === 'closed' ? null : `picture socket dropped: ${reason}`;
    }
    this.changed();
    if (redial && this.wanted) this.scheduleRedial();
  }

  private scheduleRedial(): void {
    if (!this.wanted || this.redial || this.socket) return;
    const delay = this.redialMs;
    this.redialMs = Math.min(REDIAL_MAX_MS, Math.max(REDIAL_MIN_MS, this.redialMs * 2));
    this.redial = setTimeout(() => {
      this.redial = null;
      this.dial();
    }, delay);
  }

  private changed(): void {
    this.emit('status', this.status());
  }
}

/** a - b for the frames' 16-bit image counters (b may be fractional), across the wrap */
function idDiff(a: number, b: number): number {
  let d = (a - b) % 0x10000;
  if (d > 0x8000) d -= 0x10000;
  if (d < -0x8000) d += 0x10000;
  return d;
}
