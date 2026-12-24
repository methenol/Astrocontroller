/** The Agent / Autopilot switch: who is woken, handing a night over, the owner's controls, and Starfront's roof. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DutyLoop, type DutyAgent, type DutyDevice } from '../agent/duty.js';
import { NightController } from '../autopilot/controller.js';
import { usesScope } from '../autopilot/scope-tools.js';
import type { Autopilot } from '../autopilot/engine.js';
import { decide, freshMemory, reduce, type Memory, type Situation } from '../autopilot/decide.js';
import { defaultPolicy } from '../autopilot/policy.js';
import { savedController } from '../autopilot/saved.js';
import { toolGate } from '../mcp/tools/common.js';

class FakeAgent extends EventEmitter {
  ready = true;
  busy = false;
  prompts: string[] = [];
  note() {}
  async prompt(t: string) {
    this.prompts.push(t);
  }
}
class FakePilot extends EventEmitter {
  active = false;
  finishing = false;
  calls: string[] = [];
  decisions = [];
  start = () => ((this.active = true), void this.calls.push('start'));
  stop = async (why: string) => ((this.active = false), void this.calls.push(`stop: ${why}`));
  shutdown = async () => undefined;
  interrupt = async () => void this.calls.push('interrupt');
  nudge = () => void this.calls.push('nudge');
  takenOver = async (w: string) => void this.calls.push(`taken: ${w}`);
  closeOut = async (w: string) => void this.calls.push(`close: ${w}`);
  roofChanged = async (open: boolean) => void this.calls.push(`roof ${open}`);
  fetchNight = () => void this.calls.push('fetch');
  status = () => ({});
}
const until = () => new Promise((r) => setTimeout(r, 5));

function setup(o: { fallback?: 'agent' | 'autopilot'; agentEnabled?: boolean; autonomous?: boolean; dir?: string } = {}) {
  const dir = o.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ctl-'));
  const clock = { now: Date.UTC(2026, 11, 22, 3) };
  const agent = new FakeAgent();
  const scope: DutyDevice = { state: {}, autonomous: () => !!o.autonomous, requireLocation: () => ({ lat: 31, lon: -99, elev: 400 }) as never, measure: () => [], watch: () => () => undefined, closeOut: () => 'park' };
  const duty = new DutyLoop(scope, agent as unknown as DutyAgent, { now: () => clock.now, tickMs: 0, file: path.join(dir, 'duty.json') });
  const pilot = new FakePilot();
  const stopped: string[] = [];
  const c = new NightController({ duty, autopilot: pilot as unknown as Autopilot, agentEnabled: o.agentEnabled ?? true, fallback: o.fallback ?? null, file: path.join(dir, 'controller.json'), stopAgent: async () => void stopped.push(`agent stopped, pilot ${pilot.active}`) });
  c.start();
  const plan = () => duty.start({ objective: "Carry out tonight's night plan", until: new Date(clock.now + 3600e3).toISOString(), by: 'user', plan: true });
  return { c, duty, agent, pilot, stopped, clock, plan, dir };
}

describe('the Agent / Autopilot switch', () => {
  test('it starts on Agent, is saved with the profile, and needs no restart', async () => {
    const s = setup();
    assert.equal(s.c.current, 'agent');
    await s.c.set('autopilot');
    assert.equal(s.duty.status().controller, 'autopilot');
    await s.c.stop();
    assert.equal(setup({ dir: s.dir }).c.current, 'autopilot');
  });

  test('the later choice wins: the switch over the setting it was used under, a setting changed since over the switch', async () => {
    const s = setup({ fallback: 'agent' });
    await s.c.set('autopilot');
    await s.c.stop();
    const again = setup({ dir: s.dir, fallback: 'agent' });
    assert.equal(again.c.current, 'autopilot');
    await again.c.set('agent');
    await again.c.stop();
    const changed = setup({ dir: s.dir, fallback: 'autopilot' });
    assert.equal(changed.c.current, 'autopilot');
    await changed.c.stop();
  });

  test('without an LLM the autopilot runs the nights, and the switch says why it cannot go to Agent', async () => {
    const s = setup({ agentEnabled: false });
    assert.equal(s.c.current, 'autopilot');
    assert.equal(s.c.status().agentAvailable, false);
    await assert.rejects(s.c.set('agent'), /turned off/);
    await s.c.stop();
  });

  test('a night is handed over both ways: the one leaving lets go before the other starts', async () => {
    const s = setup();
    s.plan();
    s.duty.tick();
    await until();
    assert.equal(s.agent.prompts.length, 1);
    await s.c.set('autopilot');
    assert.deepEqual(s.stopped, ['agent stopped, pilot false']);
    assert.ok(s.pilot.active);
    // on the autopilot nothing wakes the agent
    s.clock.now += 10 * 60_000;
    s.duty.tick();
    s.duty.event('the night plan moved on', true);
    await until();
    assert.equal(s.agent.prompts.length, 1);
    assert.ok(s.pilot.calls.includes('nudge'));
    await s.c.set('agent');
    assert.equal(s.pilot.active, false);
    s.duty.tick();
    await until();
    assert.equal(s.agent.prompts.length, 2, 'the agent gets a fresh sample at once');
    await s.c.stop();
  });

  test("an objective in the owner's words stays the agent's", async () => {
    const s = setup();
    s.duty.start({ objective: 'Image the Moon', by: 'user' });
    assert.match(s.c.status().blocked ?? '', /your words/);
    await assert.rejects(s.c.set('autopilot'), /only the agent/);
    s.duty.stop('test');
    await s.c.set('autopilot');
    assert.throws(() => s.duty.start({ objective: 'Image the Moon', by: 'user' }), /Autopilot runs tonight's plan/);
    await s.c.stop();
  });

  test('the end of the duty closes the night; a stop or pause by the owner lets go and leaves the stack', async () => {
    const s = setup();
    await s.c.set('autopilot');
    s.plan();
    s.clock.now += 2 * 3600e3;
    s.duty.tick();
    assert.ok(s.pilot.calls.some((x) => x.startsWith('close:')), s.pilot.calls.join());
    assert.equal(s.agent.prompts.length, 0);
    const t = setup();
    await t.c.set('autopilot');
    t.plan();
    t.duty.pause('paused by the user');
    assert.equal(t.pilot.active, false);
    assert.ok(!t.pilot.calls.some((x) => x.startsWith('close:')));
    await s.c.stop();
    await t.c.stop();
  });

  test('a tool that uses the scope takes the controls before it runs; one that reads does not', async () => {
    const s = setup();
    await s.c.set('autopilot');
    s.plan();
    await toolGate.before!('goto_target');
    await toolGate.before!('telescope_status');
    await toolGate.before!('night_plan');
    await toolGate.before!('focus_model', { action: 'status' });
    await toolGate.before!('focus_model', { action: 'apply' });
    await toolGate.before!('map_obstructions', {});
    assert.deepEqual(s.pilot.calls.filter((x) => x.startsWith('taken')), ['taken: goto_target', 'taken: focus_model']);
    assert.ok(usesScope('a_tool_added_later'), 'an unknown tool counts as using the scope');
    await s.c.stop();
    assert.equal(toolGate.before, null);
  });

  test("Starfront's orders reach the autopilot typed, and never the agent", async () => {
    const s = setup({ autonomous: true });
    await s.c.set('autopilot');
    s.plan();
    s.duty.order('park now', { urgent: true, kind: 'roof-closing' });
    s.duty.order('check it', { kind: 'roof-check' });
    s.duty.order('open again', { kind: 'roof-reopened' });
    s.duty.order('fetch', { kind: 'transfer-night' });
    await until();
    assert.deepEqual(s.pilot.calls.filter((x) => /roof|fetch/.test(x)), ['roof false', 'roof true', 'fetch']);
    assert.equal(s.agent.prompts.length, 0);
    await s.c.stop();
  });
});

describe('autopilot: putting the scope away', () => {
  const base: Situation = {
    now: 0, night: 'n', pastDawn: false, onDuty: true, action: null, leadMs: 0, checks: null, quality: null, weather: null, policy: defaultPolicy(), fired: [], panel: null, transfers: 0, roof: { open: false },
    snap: { connected: true, released: false, busy: null, parked: false, stacking: true, target: 'M 1', stacked: 5, rejected: 0, batteryPct: 80, charging: false, storageFreeMB: 9999 },
  };
  /** the steps from a situation until it only waits; `after` applies what a step does to the scope */
  const steps = (s: Situation, m: Memory) => {
    const out: string[] = [];
    let mem = m;
    let sit = s;
    for (let i = 0; i < 12; i++) {
      const step = decide(sit, mem);
      if (step.do === 'idle') break;
      out.push(step.do);
      mem = reduce(mem, step, { ok: true }, { now: 0, policy: sit.policy });
      const snap = { ...sit.snap };
      if (step.do === 'stop') snap.stacking = false;
      if (step.do === 'park' || step.do === 'close') Object.assign(snap, { parked: true, stacking: false });
      if (step.do === 'connect') snap.connected = true;
      if (step.do === 'disconnect') snap.connected = false;
      sit = { ...sit, snap };
    }
    return { out, mem };
  };

  test('the roof closes over a stack: stop, park, copy the night, let go', () => {
    assert.deepEqual(steps(base, freshMemory('n')).out, ['stop', 'park', 'transfer', 'disconnect']);
  });

  test('a scope lost while it was out is connected again to be parked', () => {
    const lost = { ...base, snap: { ...base.snap, connected: false, stacking: false } };
    assert.deepEqual(steps(lost, freshMemory('n')).out, ['connect', 'park', 'transfer', 'disconnect']);
  });

  test('it stays connected while the copies run', () => {
    assert.deepEqual(steps({ ...base, transfers: 2 }, freshMemory('n')).out, ['stop', 'park', 'transfer']);
  });

  test('a roof with no status parks the scope and copies nothing', () => {
    assert.deepEqual(steps({ ...base, roof: { open: null } }, freshMemory('n')).out, ['stop', 'park']);
  });

  test('the duty over, the night is closed although no duty runs', () => {
    const s = { ...base, onDuty: false, roof: null };
    const r = steps(s, { ...freshMemory('n'), closingOut: 'end time reached' });
    assert.deepEqual(r.out, ['stop', 'close']);
    assert.equal(r.mem.closingOut, null);
  });

  test('the morning after: the night still on the card is fetched with no duty running', () => {
    const s = { ...base, onDuty: false, snap: { ...base.snap, connected: false, parked: true, stacking: false } };
    assert.deepEqual(steps(s, { ...freshMemory('n'), errand: 'transfer' }).out, ['connect', 'transfer', 'disconnect']);
  });
});

test('the saved switch, as the hub reads it: no agent means autopilot, and the later of switch and setting wins', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-')), 'controller.json');
  assert.equal(savedController(f, { agentEnabled: true, setting: null }), 'agent');
  assert.equal(savedController(f, { agentEnabled: true, setting: 'autopilot' }), 'autopilot');
  fs.writeFileSync(f, JSON.stringify({ controller: 'autopilot', setting: 'agent' }));
  assert.equal(savedController(f, { agentEnabled: true, setting: 'agent' }), 'autopilot');
  fs.writeFileSync(f, JSON.stringify({ controller: 'agent', setting: 'agent' }));
  assert.equal(savedController(f, { agentEnabled: true, setting: 'autopilot' }), 'autopilot');
  assert.equal(savedController(f, { agentEnabled: false, setting: 'agent' }), 'autopilot');
});
