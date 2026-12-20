/**
 * The control link: JSON-RPC over TCP (port 4700), one JSON object per CRLF line.
 *
 *   → { id, method, params? }                               request
 *   ← { jsonrpc, Timestamp, id, method, code, result|error } reply
 *   ← { Event, state, ... }                                  notification
 *
 * The link behaves like the official app: a test_connection heartbeat every 2 s, the connection is
 * dropped after 15 s of silence, a request is given 20 s (60 s for a view start/stop), and a dropped
 * link is redialled with a backoff of 1 → 30 s. It stays open from start() to stop(); the owner is
 * told through 'connected', 'disconnected', 'event', 'authFailed' and 'health'.
 *
 * Firmware 10.03+ encrypts the link after the handshake (rpc-crypto.ts): every line after
 * verify_client goes out as an rpc1 frame, and a frame that does not decrypt drops the connection,
 * as the app does. The wire log keeps the plaintext.
 */
import net from 'node:net';
import { SafeEmitter } from '../../util/events.js';
import { LinkQualityTracker, type LinkQuality } from '../link-quality.js';
import { errMsg, logger } from '../../log.js';
import { estop } from '../../safety/estop.js';
import { handshake, type RpcResponse, type Send } from './auth.js';
import { RpcCryptoSession } from './rpc-crypto.js';

const log = logger('seestar.link');

export const DEFAULT_TIMEOUT_MS = 20_000;
export const VIEW_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 8_000;
const HEARTBEAT_MS = 2_000;
const SILENT_AFTER_MS = 15_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const WIRE_LINES = 2000;
const WIRE_CHARS = 2000;
const FIRST_ID = 10_000;
const MAX_ID = 2 ** 31 - 1;

export class SeestarRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    readonly detail: string,
    readonly response: RpcResponse,
  ) {
    super(`${method} failed: code ${code} (${detail})`);
    this.name = 'SeestarRpcError';
  }
}

export interface LinkHealth {
  host: string;
  port: number;
  connected: boolean;
  authenticated: boolean;
  authRequired: boolean;
  /** the link carries encrypted rpc1 frames (firmware 10.03+) */
  encrypted: boolean;
  lastRxAt: number | null;
  connectedAt: number | null;
  reconnects: number;
  lastError: string | null;
  /** the link's round trip and loss, from the test_connection heartbeat (through the ZWO tunnel when remote) */
  quality: LinkQuality;
}

export interface LinkOptions {
  host: string;
  port: number;
  loadKey: () => string;
  /** test seam: how a socket is made */
  connect?: (host: string, port: number) => net.Socket;
  heartbeatMs?: number;
  silentAfterMs?: number;
  /** every request waits at least this long for its reply (over the ZWO tunnel: its stalls) */
  minRequestTimeoutMs?: number;
  backoffMinMs?: number;
  /** through a relay (ZWO Telescope Network): the link's quality is judged against a relay's round trips */
  remote?: boolean;
}

export interface RequestOptions {
  timeoutMs?: number;
  /** resolve with the reply even when its code is non-zero */
  allowError?: boolean;
}

export interface SeestarEvent {
  Event?: string;
  event?: string;
  state?: string;
  at: number;
  [k: string]: unknown;
}

interface Pending {
  method: string;
  resolve: (r: RpcResponse) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  onReply?: (reply: RpcResponse) => void;
}

/** What may still be sent under the E-Stop: reads and the link's own upkeep; anything unrecognised is refused. */
export const READ_ONLY_RPC = /^((scope_|iscope_|pi_)?get_|test_connection$|verify_client$|pi_is_verified$)/;

export class SeestarLink extends SafeEmitter {
  private socket: net.Socket | null = null;
  private wanted = false;
  private ready = false;
  private readonly quality: LinkQualityTracker;
  private publishedQuality: LinkQuality | null = null;
  private buffer = '';
  private nextId = FIRST_ID;
  private readonly pending = new Map<number, Pending>();
  private heartbeat: NodeJS.Timeout | null = null;
  private silence: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private backoffMs: number;
  private readonly wire: string[] = [];
  private h: LinkHealth;
  private readonly connectFn: (host: string, port: number) => net.Socket;
  private readonly heartbeatMs: number;
  private readonly silentAfterMs: number;
  private readonly minRequestTimeoutMs: number;
  private readonly backoffMinMs: number;
  private generation = 0;
  /** this connection's rpc1 keys (cleared on every drop) */
  private readonly crypto = new RpcCryptoSession('client');

  constructor(private readonly opts: LinkOptions) {
    super();
    this.setMaxListeners(50);
    this.connectFn = opts.connect ?? ((host, port) => net.connect({ host, port }));
    this.heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
    this.silentAfterMs = opts.silentAfterMs ?? SILENT_AFTER_MS;
    this.minRequestTimeoutMs = opts.minRequestTimeoutMs ?? 0;
    this.backoffMinMs = opts.backoffMinMs ?? BACKOFF_MIN_MS;
    this.backoffMs = this.backoffMinMs;
    this.quality = new LinkQualityTracker(opts.remote ? 'remote' : 'lan');
    this.h = { host: opts.host, port: opts.port, connected: false, authenticated: false, authRequired: false, encrypted: false, lastRxAt: null, connectedAt: null, reconnects: 0, lastError: null, quality: this.quality.snapshot() };
  }

  /** connected and past the handshake */
  get usable(): boolean {
    return this.ready;
  }

  get target(): { host: string; port: number } {
    return { host: this.h.host, port: this.h.port };
  }

  health(): LinkHealth {
    return { ...this.h, quality: this.quality.snapshot() };
  }

  start(): void {
    if (this.wanted) return;
    this.wanted = true;
    this.backoffMs = this.backoffMinMs;
    this.dial();
  }

  stop(): void {
    this.wanted = false;
    this.clearRetry();
    this.drop('stopped');
  }

  /** Point the link somewhere else (a tunnel that moved); redials when running. */
  retarget(host: string, port = this.h.port): void {
    if (host === this.h.host && port === this.h.port) return;
    this.h.host = host;
    this.h.port = port;
    if (this.wanted) {
      this.drop('retargeted');
      this.clearRetry();
      this.backoffMs = this.backoffMinMs;
      this.dial();
    }
  }

  async request(method: string, params?: unknown, options: RequestOptions = {}): Promise<RpcResponse> {
    if (!READ_ONLY_RPC.test(method)) estop.assertClear();
    if (!this.ready) throw new Error(`${method}: the Seestar is not connected`);
    const reply = await this.send(method, params, Math.max(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, this.minRequestTimeoutMs));
    const code = typeof reply.code === 'number' ? reply.code : 0;
    if (code !== 0 && !options.allowError) throw new SeestarRpcError(method, code, describeError(reply), reply);
    return reply;
  }

  /** The last lines on the wire (→ sent, ← reply, ⚡ notification). */
  wireLines(n = 60, { notifications = true } = {}): string[] {
    const lines = notifications ? this.wire : this.wire.filter((l) => !l.includes(' ⚡ '));
    return lines.slice(-n);
  }

  private dial(): void {
    if (!this.wanted || this.socket) return;
    const gen = ++this.generation;
    const { host, port } = this.h;
    log.info(`connecting to ${host}:${port}`);
    let socket: net.Socket;
    try {
      socket = this.connectFn(host, port);
    } catch (err) {
      this.h.lastError = errMsg(err);
      this.scheduleRetry();
      return;
    }
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 10_000);
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => {
      if (!this.h.connected && this.socket === socket) this.drop('connect timeout');
    });
    socket.on('connect', () => {
      if (this.socket !== socket) return;
      socket.setTimeout(0);
      this.h.connected = true;
      this.h.connectedAt = Date.now();
      this.h.lastError = null;
      this.touch();
      void this.establish(gen);
    });
    socket.on('data', (chunk: Buffer) => {
      if (this.socket !== socket) return;
      this.touch();
      this.buffer += chunk.toString('utf8');
      if (this.buffer.length > MAX_LINE_BYTES) {
        this.buffer = '';
        this.drop('oversized line');
        return;
      }
      let nl: number;
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        const frame = this.buffer.slice(0, nl).replace(/\r$/, '');
        this.buffer = this.buffer.slice(nl + 1);
        if (!frame.trim()) continue;
        let line: string;
        try {
          line = this.crypto.decode(frame);
        } catch (err) {
          this.record('←', frame);
          this.h.lastError = `RPC frame rejected: ${errMsg(err)}`;
          this.drop(this.h.lastError);
          return;
        }
        this.onLine(line);
        if (this.socket !== socket) return;
      }
    });
    socket.on('error', (err) => {
      if (this.socket !== socket) return;
      this.h.lastError = errMsg(err);
      this.drop(errMsg(err));
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.drop('closed by the Seestar');
    });
  }

  private async establish(gen: number): Promise<void> {
    const send: Send = (method, params, timeoutMs, onReply) => this.send(method, params, timeoutMs, onReply);
    try {
      const r = await handshake(send, this.opts.loadKey, this.crypto);
      if (gen !== this.generation || !this.socket) return;
      this.h.authRequired = r.required;
      this.h.authenticated = r.required ? r.verified : true;
      this.h.encrypted = r.encrypted;
    } catch (err) {
      if (gen !== this.generation) return;
      const msg = errMsg(err);
      this.h.lastError = msg;
      this.h.authenticated = false;
      log.error(`handshake failed: ${msg}`);
      this.emit('authFailed', msg);
      this.drop(`handshake failed: ${msg}`);
      return;
    }
    this.ready = true;
    this.backoffMs = this.backoffMinMs;
    this.startHeartbeat();
    this.emitHealth();
    log.info(`connected to ${this.h.host}:${this.h.port}${this.h.authRequired ? ' (verified' + (this.h.encrypted ? ', encrypted)' : ')') : ''}`);
    this.emit('connected');
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.quality.reset();
    const gen = this.generation;
    // the app's HeartCmd: one test_connection at a time, the next heartbeatMs after its reply (or
    // its miss). A fixed interval kept sending into a stalled tunnel and stacked them up behind it.
    const beat = (): void => {
      this.heartbeat = null;
      if (!this.ready || gen !== this.generation) return;
      // each heartbeat is timed: its round trip, or a miss when no reply came in time (not when the link dropped)
      const sentAt = Date.now();
      const next = () => {
        if (gen === this.generation && this.ready) this.heartbeat = setTimeout(beat, this.heartbeatMs);
      };
      // a reply that never comes (not merely late) must not hold the next heartbeat back until the
      // link is declared silent: each one is given a third of the silence allowance
      this.send('test_connection', undefined, Math.max(this.heartbeatMs, Math.round(this.silentAfterMs / 3))).then(
        () => {
          if (gen === this.generation) this.qualitySample(Date.now() - sentAt);
          next();
        },
        (err) => {
          if (gen === this.generation && /no reply/.test(errMsg(err))) this.qualitySample(null);
          next();
        },
      );
    };
    this.heartbeat = setTimeout(beat, this.heartbeatMs);
  }

  /** A heartbeat's outcome; 'quality' when what the UI shows moved. */
  private qualitySample(rttMs: number | null): void {
    if (rttMs === null) this.quality.missed();
    else this.quality.answered(rttMs);
    const q = this.quality.snapshot();
    if (!LinkQualityTracker.differs(this.publishedQuality, q)) return;
    this.publishedQuality = q;
    this.emit('quality', q);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearTimeout(this.heartbeat);
    this.heartbeat = null;
  }

  private touch(): void {
    this.h.lastRxAt = Date.now();
    if (this.silence) clearTimeout(this.silence);
    this.silence = setTimeout(() => this.drop(`silent for ${Math.round(this.silentAfterMs / 1000)} s`), this.silentAfterMs);
  }

  private onLine(line: string): void {
    let msg: RpcResponse;
    try {
      msg = JSON.parse(line) as RpcResponse;
    } catch {
      this.record('←', line);
      log.warn(`unparseable line from the Seestar: ${line.slice(0, 120)}`);
      return;
    }
    const name = (msg as { Event?: unknown; event?: unknown }).Event ?? (msg as { event?: unknown }).event;
    const isEvent = typeof name === 'string' && !(typeof msg.id === 'number' && this.pending.has(msg.id));
    if (msg.method !== 'test_connection' || isEvent) this.record(isEvent ? '⚡' : '←', line);
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (p.onReply) {
        try {
          p.onReply(msg);
        } catch (err) {
          p.reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }
      p.resolve(msg);
      return;
    }
    if (isEvent) this.emit('event', { ...msg, Event: msg.Event ?? msg.event, at: Date.now() } as SeestarEvent);
  }

  private send(method: string, params: unknown, timeoutMs: number, onReply?: (reply: RpcResponse) => void): Promise<RpcResponse> {
    const socket = this.socket;
    if (!socket || !this.h.connected) return Promise.reject(new Error(`${method}: the Seestar is not connected`));
    const id = this.nextId;
    this.nextId = this.nextId >= MAX_ID ? FIRST_ID : this.nextId + 1;
    const body: Record<string, unknown> = { id, method };
    if (params !== undefined) body.params = params;
    const line = JSON.stringify(body);
    if (method !== 'test_connection') this.record('→', line);
    let wireLine: string;
    try {
      wireLine = this.crypto.encode(line, method);
    } catch (err) {
      return Promise.reject(new Error(`${method}: ${errMsg(err)}`));
    }
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no reply from the Seestar in ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer, onReply });
      socket.write(wireLine, (err) => {
        if (err) {
          const p = this.pending.get(id);
          if (p) {
            this.pending.delete(id);
            clearTimeout(p.timer);
            reject(new Error(`${method}: ${errMsg(err)}`));
          }
        }
      });
    });
  }

  private record(dir: '→' | '←' | '⚡', line: string): void {
    const text = line.length > WIRE_CHARS ? line.slice(0, WIRE_CHARS) + '…' : line;
    this.wire.push(`${new Date().toISOString()} ${dir} ${text}`);
    if (this.wire.length > WIRE_LINES) this.wire.splice(0, this.wire.length - WIRE_LINES);
  }

  private drop(reason: string): void {
    const socket = this.socket;
    const wasReady = this.ready;
    this.socket = null;
    this.ready = false;
    this.buffer = '';
    this.crypto.clear();
    this.h.encrypted = false;
    this.stopHeartbeat();
    if (this.silence) clearTimeout(this.silence);
    this.silence = null;
    this.generation++;
    if (socket) {
      socket.removeAllListeners();
      socket.on('error', () => undefined);
      socket.destroy();
    }
    const wasConnected = this.h.connected;
    this.h.connected = false;
    this.h.authenticated = false;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new Error(`${p.method}: the connection to the Seestar closed (${reason})`));
    }
    if (wasConnected) log.warn(`disconnected: ${reason}`);
    this.emitHealth();
    if (wasReady) this.emit('disconnected', reason);
    if (this.wanted && reason !== 'stopped') this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (!this.wanted || this.retry || this.socket) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(BACKOFF_MAX_MS, this.backoffMs * 2);
    this.retry = setTimeout(() => {
      this.retry = null;
      if (!this.wanted) return;
      this.h.reconnects++;
      this.dial();
    }, delay);
  }

  private clearRetry(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
  }

  private emitHealth(): void {
    this.emit('health', this.health());
  }
}

function describeError(reply: RpcResponse): string {
  const e = reply.error;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') {
    const m = (e as { message?: unknown }).message;
    if (typeof m === 'string') return m;
    return JSON.stringify(e);
  }
  if (typeof reply.result === 'string') return reply.result;
  return 'no detail';
}
