/**
 * Who runs this profile's nights: the LLM agent or the autopilot. The choice is the switch in the
 * web UI, saved with the profile (<data>/controller.json) and applied at once; with a duty running
 * it is a hand-over. One of them has the scope at a time: the one that leaves is stopped, and
 * waited for, before the other starts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import type { ControllerId, DutyLoop, DutyState, OrderKind } from '../agent/duty.js';
import { errMsg, logger } from '../log.js';
import { estop } from '../safety/estop.js';
import { SafeEmitter } from '../util/events.js';
import { writeFileAtomic } from '../util/fs.js';
import { toolGate } from '../mcp/tools/common.js';
import { savedController } from './saved.js';
import { usesScope } from './scope-tools.js';
import type { Autopilot } from './engine.js';
import { loadPolicy, type Policy } from './policy.js';

const log = logger('controller');
/** the autopilot is let go of once it has parked and copied what a finished duty left */
const FINISH_CHECK_MS = 15_000;
const SHADOW_MS = 60_000;

export interface ControllerDeps {
  duty: DutyLoop;
  autopilot: Autopilot;
  /** end the agent's turn (its running tool included), so it no longer commands the scope */
  stopAgent(): Promise<void>;
  agentEnabled?: boolean;
  policy?: () => Policy;
  /** NIGHT_CONTROLLER: what a profile starts with before its switch was ever used */
  fallback?: ControllerId | null;
  file?: string;
}

/** What the autopilot would have done at a moment of an agent night, and what the scope was doing. */
export interface ShadowEntry {
  at: number;
  would: string;
  why: string;
  scope: string;
  weather?: string;
}

export class NightController extends SafeEmitter {
  private readonly file: string;
  private readonly agentEnabled: boolean;
  private changing: Promise<unknown> = Promise.resolve();
  private finishTimer: NodeJS.Timeout | null = null;
  private started = false;
  private shadowTimer: NodeJS.Timeout | null = null;
  private readonly shadowLog: ShadowEntry[] = [];
  private readonly onDuty = (s: DutyState) => this.follow(s);
  private readonly onClosing = (why: string) => void this.d.autopilot.closeOut(why).then(() => this.releaseWhenDone());
  private readonly onNudge = () => this.d.autopilot.nudge();
  private readonly onOrder = (kind?: OrderKind) => this.order(kind);
  private readonly onState = () => this.publish();
  private readonly onEStop = (s: { engaged: boolean }) => {
    if (s.engaged) void this.d.autopilot.interrupt('E-Stop');
  };
  private readonly beforeTool = async (name: string, args?: unknown) => {
    if (usesScope(name, args)) await this.userTook(name);
  };

  constructor(private readonly d: ControllerDeps) {
    super();
    this.file = d.file ?? path.join(config.paths.data, 'controller.json');
    this.agentEnabled = d.agentEnabled ?? config.agent.enabled;
    d.duty.controller = this.saved();
  }

  get current(): ControllerId {
    return this.d.duty.controller;
  }

  /** The switch as it was left; before it was ever used, the profile's setting; without an LLM, always the autopilot. */
  private saved(): ControllerId {
    return savedController(this.file, { agentEnabled: this.agentEnabled, setting: this.d.fallback ?? null }, (e) => log.warn(`ignoring an unreadable ${this.file}: ${errMsg(e)}`));
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const { duty, autopilot } = this.d;
    duty.on('state', this.onDuty);
    duty.on('closing', this.onClosing);
    duty.on('nudge', this.onNudge);
    duty.on('order', this.onOrder);
    autopilot.on('state', this.onState);
    estop.on('state', this.onEStop);
    toolGate.before = this.beforeTool;
    this.shadowTimer = setInterval(() => void this.shadow(), SHADOW_MS);
    this.shadowTimer.unref?.();
    this.follow(duty.status());
    // a close-out or a copy that a restart cut short is finished
    if (this.current === 'autopilot' && autopilot.finishing) {
      autopilot.start();
      this.releaseWhenDone();
    }
  }

  async stop(): Promise<void> {
    const { duty, autopilot } = this.d;
    duty.off('state', this.onDuty);
    duty.off('closing', this.onClosing);
    duty.off('nudge', this.onNudge);
    duty.off('order', this.onOrder);
    autopilot.off('state', this.onState);
    estop.off('state', this.onEStop);
    if (toolGate.before === this.beforeTool) toolGate.before = null;
    if (this.finishTimer) clearInterval(this.finishTimer);
    if (this.shadowTimer) clearInterval(this.shadowTimer);
    this.finishTimer = null;
    this.shadowTimer = null;
    this.started = false;
    await autopilot.shutdown();
  }

  status() {
    const s = this.d.duty.status();
    return {
      controller: this.current,
      agentAvailable: this.agentEnabled,
      /** why the switch cannot go to the other one now */
      blocked: this.current === 'agent' && s.status !== 'off' && !s.plan ? "the duty running has an objective in your words, which only the agent can carry out: stop it and run tonight's plan instead" : null,
      autopilot: this.d.autopilot.status(),
      decisions: this.d.autopilot.decisions.slice(-200),
      shadow: this.shadowLog.slice(-100),
    };
  }

  /** The switch. Two presses in a row are carried out one after the other. */
  set(to: ControllerId): Promise<void> {
    const next = this.changing.catch(() => undefined).then(() => this.change(to));
    this.changing = next;
    return next;
  }

  private async change(to: ControllerId): Promise<void> {
    if (to === this.current) return;
    const { duty, autopilot } = this.d;
    if (to === 'agent' && !this.agentEnabled) throw new Error('the agent is turned off for this profile (AGENT_ENABLED=false)');
    const blocked = this.status().blocked;
    if (to === 'autopilot' && blocked) throw new Error(blocked);
    const onDuty = duty.status().status === 'active';
    // the one that has the scope lets go first
    if (to === 'autopilot') {
      if (onDuty) await this.d.stopAgent();
    } else await autopilot.stop('handed over to the agent');
    writeFileAtomic(this.file, JSON.stringify({ controller: to, setting: this.d.fallback ?? null }, null, 1));
    duty.setController(to);
    log.info(`the ${to} runs this profile's nights${onDuty ? ' from now on: tonight is handed over' : ''}`);
    this.follow(duty.status());
    this.publish();
  }

  /** The owner used the scope (the controls, a tool, the agent asked in chat): the autopilot lets go before the command goes out. */
  async userTook(what: string): Promise<void> {
    if (this.current === 'autopilot' && this.d.duty.status().status === 'active') await this.d.autopilot.takenOver(what);
  }

  /** Put the scope away with no duty running (plugged in to charge): park, copy, and switch off when everything is copied. */
  async endSession(why: string): Promise<void> {
    await this.d.autopilot.closeOut(why, { shutdown: true });
    this.releaseWhenDone();
  }

  /** Beside an agent night, when the settings ask for it: what the autopilot would do, kept when it changes. */
  async shadow(): Promise<void> {
    const s = this.d.duty.status();
    if (this.current !== 'agent' || s.status !== 'active' || !s.plan || !(this.d.policy ?? loadPolicy)().steps.shadow) return;
    try {
      const { step, situation } = await this.d.autopilot.wouldDo();
      const snap = situation.snap;
      const e: ShadowEntry = { at: situation.now, would: step.do === 'goto' ? `goto ${step.goto.name}` : step.do, why: step.why, scope: `${snap.stacking ? `stacking ${snap.target ?? '?'}` : (snap.busy ?? 'not stacking')}${snap.parked ? ', parked' : ''}`, weather: situation.weather?.line };
      const last = this.shadowLog[this.shadowLog.length - 1];
      if (last && last.would === e.would && last.scope === e.scope) return;
      this.shadowLog.push(e);
      if (this.shadowLog.length > 400) this.shadowLog.shift();
      fs.appendFileSync(path.join(path.dirname(this.file), 'autopilot-shadow.jsonl'), `${JSON.stringify(e)}\n`);
      this.publish();
    } catch (err) {
      log.debug(`shadow: ${errMsg(err)}`);
    }
  }

  private follow(s: DutyState): void {
    if (this.current !== 'autopilot') return;
    const ap = this.d.autopilot;
    if (s.status === 'active') ap.start();
    // stopped or paused by the owner: it lets go where it is, as the agent does, and leaves a running stack
    else if (ap.active && !ap.finishing) void ap.stop(s.status === 'paused' ? 'the duty is paused' : 'the duty was stopped');
  }

  private order(kind?: OrderKind): void {
    const ap = this.d.autopilot;
    if (kind === 'roof-closing' || kind === 'roof-reopened') void ap.roofChanged(kind === 'roof-reopened');
    else if (kind === 'transfer-night') {
      ap.fetchNight();
      this.releaseWhenDone();
    }
    // verify-roof and roof-check: without a plate solve nothing the autopilot could see settles a roof,
    // and by day there is none to be had. The API's word and the first GoTo at dark decide.
  }

  private releaseWhenDone(): void {
    if (this.finishTimer) return;
    this.finishTimer = setInterval(() => {
      if (this.d.autopilot.finishing) return;
      if (this.finishTimer) clearInterval(this.finishTimer);
      this.finishTimer = null;
      if (this.d.duty.status().status !== 'active') void this.d.autopilot.stop('the night is put away');
    }, FINISH_CHECK_MS);
    this.finishTimer.unref?.();
  }

  private publish(): void {
    this.emit('state', this.status());
  }
}
