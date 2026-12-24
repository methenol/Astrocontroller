import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as sky from '../astro/sky.js';
import { config } from '../config.js';
import { findObject, isMessier, isCaldwell } from '../astro/catalog.js';
import { planNight } from '../astro/planner.js';
import { PLAN_DEFAULTS, addTarget, removeTarget, saveSettings, type PlanSettings } from '../night/program.js';
import { setRest, liftRest } from '../astro/rest.js';
import { alternatesAt, daysFromFull, moonFactor, moonRequiredSep, quadrantOf, seasonOf, solveNight, type Block, type Candidate, type Hold } from '../night/solver.js';
import { Journal, summarize } from '../night/journal.js';
import { JournalRecorder, type ScopeSnapshot } from '../night/recorder.js';
import { dwarfProbe } from '../drivers/dwarf/journal.js';
import type { Dwarf } from '../drivers/dwarf/device.js';
import type { StreamHub } from '../media/streams.js';
import { learn } from '../night/progress.js';
import { journalNight, nightOfStamp, planWindow } from '../night/clock.js';
import { PlanService } from '../night/service.js';

const SITE = { lat: 31.5475, lon: -99.3817, elev: 454 };
const NOON = new Date('2026-11-01T18:00:00Z');
const SETTINGS: PlanSettings = { ...PLAN_DEFAULTS, minAltitude: 25, useForecast: false, fillers: false };
const W = planWindow(SITE, NOON, SETTINGS);

function cand(name: string, o: Partial<Candidate> = {}): Candidate {
  const x = findObject(name)!;
  return { key: x.id.toLowerCase(), name: x.id, displayName: name, gotoName: name, raHours: x.raHours, decDeg: x.decDeg, source: 'program', priority: 3, goalMin: 600, collectedMin: 0, moonKeep: 1, ...o };
}

const solve = (candidates: Candidate[], extra: Partial<Parameters<typeof solveNight>[0]> = {}) =>
  solveNight({ site: SITE, start: W.start, end: W.end, candidates, settings: SETTINGS, overheadMin: 8, efficiency: 0.75, ...extra });

const targetBlocks = (r: ReturnType<typeof solveNight>) => r.blocks.filter((b) => b.kind === 'target');

describe('night plan: the Moon rule', () => {
  test('days from full: new is ~14.8, full is 0', () => {
    assert.ok(Math.abs(daysFromFull(0) - 14.77) < 0.05);
    assert.ok(daysFromFull(1) < 0.01);
    assert.ok(Math.abs(daysFromFull(0.5) - 7.38) < 0.1);
  });
  test('the required separation relaxes away from full Moon (Lorentzian)', () => {
    const rule = { distanceDeg: 120, widthDays: 10 };
    assert.equal(moonRequiredSep(rule, 0), 120);
    assert.equal(moonRequiredSep(rule, 10), 60);
    assert.ok(moonRequiredSep(rule, 14) < 45);
  });
  test('a slot is whole beyond the requirement, lost well inside it, and scaled by what the Moon leaves', () => {
    assert.equal(moonFactor(90, 60, 1), 1);
    assert.equal(moonFactor(30, 60, 1), 0);
    assert.ok(moonFactor(48, 60, 1) > 0 && moonFactor(48, 60, 1) < 1);
    assert.equal(moonFactor(90, 60, 0.4), 0.4);
  });
});

describe('night plan: the solver', () => {
  test("the window's short last slot yields its own minutes, not a whole slot's", () => {
    const end = new Date(W.start.getTime() + 2 * 3600e3 + 4 * 60e3); // 2 h 4 min: twelve slots and a 4-min tail
    const r = solveNight({ site: SITE, start: W.start, end, candidates: [cand('M 31')], settings: { ...SETTINGS, minBlockMin: 30 }, overheadMin: 8, efficiency: 1 });
    const b = targetBlocks(r)[0];
    assert.equal(b.end, end.getTime());
    assert.equal(b.expectedMin, Math.round((end.getTime() - b.start) / 60e3 - 8), 'its minutes less the overhead');
  });

  test('a pin before its target rises promises no minutes for the time it is down, and says so', () => {
    const m42 = cand('M 42');
    const pin: Hold = { id: 'p', kind: 'pin', target: m42.key, from: W.start.getTime(), until: W.start.getTime() + 2 * 3600e3, reason: 'owner', by: 'user', createdAt: 0 };
    const r = solve([m42, cand('M 31')], { holds: [pin], mount: 'eq' });
    const pinned = r.blocks.find((b) => b.pinned)!;
    assert.ok(pinned.alt!.max < SETTINGS.minAltitude, 'the pin holds M 42 below the minimum altitude (test premise)');
    assert.equal(pinned.expectedMin, 0, 'nothing to collect while it is down');
    assert.match(pinned.reason, /below the limits or the Moon's for \d+ min of it/);
  });

  test('a target collecting on past its goal goes on after tonight meets the goal, instead of leaving the sky idle', () => {
    // IC 1805 is circumpolar here: up all night, 60 min to its goal, then kept collecting
    const r = solve([cand('IC 1805', { goalMin: 60, keepCollecting: true })], { mount: 'eq' });
    const t = targetBlocks(r);
    const total = t.reduce((p, b) => p + b.expectedMin, 0);
    // past the goal it takes up to a night's cap for collecting on (240 min), as it would had the goal been met before tonight
    assert.ok(total >= 60 + 200, `it keeps collecting past its 60-min goal, up to the night's cap (got ${total} min)`);
  });

  test('once tonight meets its goal, a kept-collecting target gives way to one that still needs time', () => {
    const r = solve([cand('IC 1805', { goalMin: 60, keepCollecting: true, priority: 3 }), cand('M 31', { goalMin: 2000, priority: 3 })], { mount: 'eq' });
    const ic = targetBlocks(r).filter((b) => b.target!.displayName === 'IC 1805').reduce((p, b) => p + b.expectedMin, 0);
    const m31 = targetBlocks(r).filter((b) => b.target!.displayName === 'M 31').reduce((p, b) => p + b.expectedMin, 0);
    assert.ok(m31 > ic, `M 31 (still to collect) gets more of the night than IC 1805 past its goal (${m31} vs ${ic})`);
  });

  test('at the longest block, a target nothing can replace goes on in a new block: no idle slot, no second GoTo', () => {
    const r = solve([cand('IC 1805', { goalMin: 2000 })], { settings: { ...SETTINGS, maxBlockMin: 180 }, mount: 'eq' });
    const t = targetBlocks(r);
    assert.ok(t.length >= 2, 'split at the longest block');
    for (let i = 1; i < t.length; i++) {
      assert.equal(t[i].start, t[i - 1].end, 'no gap between the parts');
      assert.equal(t[i].overheadMin, 0, 'no second GoTo');
    }
  });

  test("in the night's last minutes no block is started that its switch would eat", () => {
    // M 42 is up for the last half hour only in this window: ending it 9 min after it clears the limit
    const o = findObject('M 42')!;
    let rise = W.start.getTime();
    while (rise < W.end.getTime() && sky.altAz(SITE, o.raHours, o.decDeg, new Date(rise + 300e3)).altitude < SETTINGS.minAltitude) rise += 600e3;
    const end = new Date(rise + 600e3 + 9 * 60e3);
    const r = solveNight({ site: SITE, start: W.start, end, candidates: [cand('M 42')], settings: SETTINGS, overheadMin: 8, efficiency: 0.75 });
    assert.ok(targetBlocks(r).every((b) => b.expectedMin >= 8), targetBlocks(r).map((b) => `${b.target!.displayName} ${b.expectedMin}`).join(', ') || 'no blocks');
  });

  test('a re-solve in the middle of a slot counts only the minutes left in it', () => {
    const from = new Date(W.start.getTime() + 3 * 3600e3 + 7 * 60e3); // 3 min left in its slot
    const r = solve([cand('M 31'), cand('M 42')], { from, mount: 'eq' });
    for (const b of targetBlocks(r)) assert.ok(b.expectedMin <= (b.end - b.start) / 60e3 + 0.5, `${b.target!.displayName} expects ${b.expectedMin} in ${(b.end - b.start) / 60e3} min`);
  });

  test('a re-solve on the running target keeps its block whole: start, switch and expected minutes', () => {
    const cs = [cand('M 31', { goalMin: 2000 }), cand('M 42', { goalMin: 2000 })];
    const p1 = solve(cs, { mount: 'eq' });
    const b0 = p1.blocks[0];
    const from = new Date(b0.start + 2 * 3600e3);
    const p2 = solve(cs, { mount: 'eq', from, current: { key: b0.target!.key, since: b0.start }, history: p1.blocks });
    const m = p2.blocks[0];
    assert.equal(m.start, b0.start);
    assert.equal(m.end, b0.end, 'same block (test premise)');
    assert.equal(m.overheadMin, b0.overheadMin, 'its switch stays');
    assert.ok(Math.abs(m.expectedMin - b0.expectedMin) <= 2, `its expected minutes stay whole (${m.expectedMin} vs ${b0.expectedMin})`);
  });

  test('a target planned under a 0/100 forecast is scheduled in its outlook, not "weather"', () => {
    const r = solve([cand('M 31')], { settings: { ...SETTINGS, useForecast: true }, conditions: () => ({ observability: 0 }) as never, mount: 'eq' });
    assert.ok(targetBlocks(r).length, 'it has blocks (advisory floor)');
    const o = r.outlook.find((x) => x.displayName === 'M 31')!;
    assert.equal(o.status, 'scheduled');
    assert.match(o.reason, /forecast is below \d+\/100 for all of it/);
  });

  test('a pin that starts after the window is not placed tonight', () => {
    const m31 = cand('M 31');
    const pin: Hold = { id: 'p', kind: 'pin', target: m31.key, from: W.end.getTime() + 2 * 3600e3, until: W.end.getTime() + 3 * 3600e3, reason: 'tomorrow', by: 'user', createdAt: 0 };
    const r = solve([cand('M 42'), m31], { holds: [pin] });
    assert.ok(r.blocks.every((b) => !b.pinned), 'nothing pinned');
  });

  test("a season ends on the observer's night, not the UTC date (west of Greenwich dusk is already tomorrow in UTC)", () => {
    const c = cand('M 27', { goalMin: 6000 });
    const local = seasonOf({ site: SITE, start: W.start, end: W.end, settings: SETTINGS, efficiency: 0.8, timezone: 'America/Chicago' }, c).endsAround;
    const utc = seasonOf({ site: SITE, start: W.start, end: W.end, settings: SETTINGS, efficiency: 0.8 }, c).endsAround;
    assert.ok(local && utc, 'its season ends within the look-ahead');
    assert.equal(Date.parse(utc!) - Date.parse(local!), 86_400e3, `the local night (${local}) is the day before the UTC date (${utc})`);
  });

  test('a gap says what keeps the targets out, counted', () => {
    // M 42 rises late; the obstruction map walls off the whole sky below 80° until it is high
    const wall = { limit: () => 80, summary: 'test wall' };
    const r = solve([cand('M 42', { goalMin: 300 }), cand('M 31', { goalMin: 0, collectedMin: 50 })], { horizon: wall, settings: { ...SETTINGS, useHorizon: true } });
    const gap = r.blocks.find((b) => b.kind === 'gap');
    assert.ok(gap, 'a gap');
    assert.match(gap!.reason, /of the 1 with time still to collect, 1 (below the minimum altitude|behind the obstruction map)/);
    assert.match(gap!.reason, /1 program target has met its goal/);
    assert.doesNotMatch(gap!.reason, /below the limits, the Moon, holds, or every goal met/);
  });

  test('goals covered early do not leave the rest of the night empty: what is up fills it', () => {
    const r = solve([cand('M 42', { goalMin: 150 }), cand('M 31', { goalMin: 120 })]);
    const gaps = r.blocks.filter((b) => b.kind === 'gap');
    for (const g of gaps) {
      // only where neither is up at all may the sky be empty
      for (const name of ['M 42', 'M 31']) {
        const o = findObject(name)!;
        assert.ok(sky.altAz(SITE, o.raHours, o.decDeg, new Date((g.start + g.end) / 2)).altitude < SETTINGS.minAltitude + 3, `${name} is up in the gap ${new Date(g.start).toISOString()}: ${g.reason}`);
      }
    }
    assert.ok(targetBlocks(r).some((b) => /past what it needed tonight|fills a stretch/.test(b.reason)), 'the free hours are filled');
  });
  test('blocks cover the window in order, without overlap', () => {
    const r = solve([cand('M 31'), cand('M 42'), cand('M 33')]);
    assert.ok(r.blocks.length > 0);
    assert.equal(r.blocks[0].start, W.start.getTime());
    assert.equal(r.blocks[r.blocks.length - 1].end, W.end.getTime());
    for (let i = 1; i < r.blocks.length; i++) assert.equal(r.blocks[i].start, r.blocks[i - 1].end);
  });

  test('a higher priority wins the hours two targets share', () => {
    const lo = solve([cand('M 31', { priority: 1 }), cand('M 33', { priority: 5 })]);
    const m33 = targetBlocks(lo).filter((b) => b.target!.displayName === 'M 33').reduce((a, b) => a + b.expectedMin, 0);
    const m31 = targetBlocks(lo).filter((b) => b.target!.displayName === 'M 31').reduce((a, b) => a + b.expectedMin, 0);
    assert.ok(m33 > m31, `M 33 ${m33} min vs M 31 ${m31} min`);
  });

  test('a target leaves once its goal is met, and a met goal is not scheduled', () => {
    const r = solve([cand('M 31', { goalMin: 60, priority: 5 }), cand('M 33', { goalMin: 600, collectedMin: 600 }), cand('M 42')]);
    const m31 = targetBlocks(r).filter((b) => b.target!.displayName === 'M 31');
    assert.ok(m31.length >= 1);
    // a gap fill may carry it on where nothing else is up; it is not planned past its goal otherwise
    const planned = m31.filter((b) => !/past what it needed tonight|fills a stretch/.test(b.reason));
    // (a fill just before its block saves that block's switch: up to the overhead more)
    assert.ok(planned.reduce((a, b) => a + b.expectedMin, 0) <= 60 + (10 + 8) * 0.75, m31.map((b) => `${b.expectedMin}: ${b.reason}`).join(' | '));
    assert.equal(targetBlocks(r).filter((b) => b.target!.displayName === 'M 33').length, 0);
    assert.equal(r.outlook.find((o) => o.displayName === 'M 33')!.status, 'complete');
  });

  test('blocks keep the minimum length unless their target runs out', () => {
    const r = solve([cand('M 31'), cand('M 42'), cand('M 33'), cand('M 45'), cand('NGC 7000')]);
    for (const b of targetBlocks(r)) {
      const isLast = b.end === W.end.getTime();
      assert.ok(isLast || b.end - b.start >= SETTINGS.minBlockMin * 60e3, `${b.target!.displayName} ${(b.end - b.start) / 60e3} min`);
    }
  });

  test('the minimum block holds for targets that need less than it, and in the night’s last hours', () => {
    const long = { ...SETTINGS, minBlockMin: 120 };
    // the short needs (4 and 47 min) are the ones the solver used to give 40- and 90-min blocks
    const cands = [cand('M 76', { goalMin: 4 }), cand('M 27', { goalMin: 47, priority: 4 }), cand('M 42', { goalMin: 14, priority: 2 }), cand('M 31'), cand('M 33'), cand('M 45'), cand('NGC 7000')];
    const r = solve(cands, { settings: long, overheadMin: 26.6 });
    const blocks = targetBlocks(r);
    assert.ok(blocks.length >= 2, 'the plan has blocks (test premise)');
    for (const [k, b] of blocks.entries()) {
      const prev = blocks[k - 1];
      const goesOn = !!prev && prev.target!.key === b.target!.key && prev.end === b.start;
      assert.ok(goesOn || b.end - b.start >= 120 * 60e3, `${b.target!.displayName} at ${new Date(b.start).toISOString()}: ${(b.end - b.start) / 60e3} min`);
    }
    // a 4-min need is still a whole minimum block, never a short one
    for (const b of blocks.filter((x) => x.target!.displayName === 'M 76')) assert.ok(b.end - b.start >= 120 * 60e3);
  });

  test('a target that needs less than the minimum block gets the whole block, not its need', () => {
    const long = { ...SETTINGS, minBlockMin: 120 };
    for (const goalMin of [4, 14, 47]) {
      const r = solve([cand('M 42', { goalMin, priority: 2 }), cand('M 76', { goalMin, priority: 3 })], { settings: long, overheadMin: 26.6, mount: 'eq' });
      for (const b of targetBlocks(r).filter((x) => !/fills a stretch/.test(x.reason))) assert.ok(b.end - b.start >= 120 * 60e3, `goal ${goalMin}: ${b.target!.displayName} ${(b.end - b.start) / 60e3} min`);
    }
  });

  test("the night's last hour, shorter than a minimum block, is filled rather than left empty", () => {
    const long = { ...SETTINGS, minBlockMin: 120 };
    const end = W.end.getTime();
    const r = solve([cand('M 42', { goalMin: 30 })], { settings: long, from: new Date(end - 60 * 60e3), mount: 'eq' });
    const t = targetBlocks(r);
    assert.equal(t.length, 1, r.blocks.map((b) => `${b.kind} ${b.reason}`).join(' | '));
    assert.match(t[0].reason, /fills a stretch no 120-min block fits/);
    assert.equal(r.blocks.filter((b) => b.kind === 'gap').length, 0);
  });

  test('temporary holds never leave a gap: whatever is up fills the time, however short of a minimum block', () => {
    const long = { ...SETTINGS, minBlockMin: 120 };
    const cands = [cand('M 31'), cand('M 33'), cand('M 42'), cand('M 45'), cand('NGC 7000'), cand('IC 1805')];
    const free = solve(cands, { settings: long, mount: 'eq' });
    const at = W.start.getTime() + 3 * 3600e3;
    // the agent's cloud holds on what is planned, 15 min each: the plan must still use what is up around them
    const holds: Hold[] = targetBlocks(free).slice(0, 6).map((b, k) => ({ id: `h${k}`, kind: 'hold', target: b.target!.key, from: at, until: at + 15 * 60e3, reason: 'cloud', by: 'agent', cause: 'cloud', createdAt: at }));
    const r = solve(cands, { settings: long, mount: 'eq', holds });
    for (const g of r.blocks.filter((b) => b.kind === 'gap')) {
      const up = cands.filter((c) => {
        const o = findObject(c.name)!;
        const mid = new Date((g.start + g.end) / 2);
        return sky.altAz(SITE, o.raHours, o.decDeg, mid).altitude >= SETTINGS.minAltitude + 3 && !holds.some((h) => h.target === c.key && mid.getTime() < h.until!);
      });
      assert.deepEqual(up.map((c) => c.displayName), [], `a gap ${new Date(g.start).toISOString()}–${new Date(g.end).toISOString()} with targets up: ${g.reason}`);
    }
  });

  test('a running target whose need is covered still keeps its minimum block', () => {
    const long = { ...SETTINGS, minBlockMin: 120 };
    const from = new Date(W.start.getTime() + 3600e3);
    // M 31 has run 60 min and needs 10 more: it goes on to its 120 min, not 20 min more
    const r = solve([cand('M 31', { goalMin: 10 }), cand('M 33')], { settings: long, from, current: { key: 'ngc 224', since: W.start.getTime() } });
    const first = targetBlocks(r)[0];
    assert.equal(first.target!.displayName, 'M 31');
    assert.ok(first.end - W.start.getTime() >= 120 * 60e3, `M 31 ends ${(first.end - W.start.getTime()) / 60e3} min after it started`);
  });

  test('a planned block nothing has started keeps its minimum block through every forecast update', () => {
    const long = { ...SETTINGS, minBlockMin: 120 };
    const start = W.start.getTime();
    const cs = (best: string) => ['M 31', 'M 33', 'NGC 7000'].map((n) => cand(n, { priority: n === best ? 5 : 1 }));
    let plan = solve(cs('M 31'), { settings: long, mount: 'eq' });
    const b0 = targetBlocks(plan)[0];
    assert.equal(b0.start, start);
    const others = ['M 33', 'NGC 7000', 'M 31'].filter((n) => n !== b0.target!.displayName);
    const at = (k: number) => new Date(start + k * 15.5 * 60e3);
    // the premise: without the plan's own block, the update moves to another target
    assert.notEqual(targetBlocks(solve(cs(others[0]), { settings: long, mount: 'eq', from: at(1) }))[0].target!.key, b0.target!.key);
    for (let k = 1; k <= 7; k++) {
      const now = plan.blocks.find((b) => b.start <= at(k).getTime() && b.end > at(k).getTime())!;
      plan = solve(cs(others[k % 2]), { settings: long, mount: 'eq', from: at(k), history: plan.blocks, planned: { key: now.target!.key, start: now.start, end: now.end } });
    }
    const first = targetBlocks(plan)[0];
    assert.equal(first.target!.key, b0.target!.key);
    assert.ok(first.end - first.start >= 120 * 60e3, `${(first.end - first.start) / 60e3} min`);
    // a hold still takes it out at once
    const hold: Hold = { id: 'h', kind: 'hold', target: b0.target!.key, from: at(1).getTime(), until: at(2).getTime(), reason: 'cloud', by: 'agent', cause: 'cloud', createdAt: at(1).getTime() };
    const held = solve(cs('M 31'), { settings: long, mount: 'eq', from: at(1), holds: [hold], planned: { key: b0.target!.key, start: b0.start, end: b0.end } });
    assert.notEqual(held.blocks[0].target?.key, b0.target!.key);
  });

  test('a running target that met its goal in the middle of its minimum block keeps the block', () => {
    const long = { ...SETTINGS, minBlockMin: 120 };
    const run = (ranMin: number) => solve([cand('M 31', { goalMin: 100, collectedMin: 101 }), cand('M 33', { priority: 5 })], { settings: long, mount: 'eq', from: new Date(W.start.getTime() + ranMin * 60e3), current: { key: 'ngc 224', since: W.start.getTime() } });
    const first = targetBlocks(run(60))[0];
    assert.equal(first.target!.displayName, 'M 31');
    assert.equal(first.end - W.start.getTime(), 120 * 60e3);
    // past its minimum block, a met goal hands the sky over
    assert.equal(targetBlocks(run(120))[0].target!.displayName, 'M 33');
  });

  test('a switch costs the overhead, and continuing the running target does not', () => {
    const r = solve([cand('M 31')], { from: new Date(W.start.getTime() + 3600e3), current: { key: 'ngc 224', since: W.start.getTime() } });
    const first = targetBlocks(r)[0];
    assert.equal(first.target!.displayName, 'M 31');
    assert.equal(first.overheadMin, 0);
    const fresh = targetBlocks(solve([cand('M 31')]))[0];
    assert.equal(fresh.overheadMin, 8);
  });

  test('a hold takes the target out, and a pin puts one in', () => {
    const from = W.start.getTime();
    const hold: Hold = { id: 'h', kind: 'skip', target: 'ngc 224', from, until: null, reason: 'test', by: 'user', createdAt: from };
    const r = solve([cand('M 31', { priority: 5 }), cand('M 33')], { holds: [hold] });
    assert.equal(targetBlocks(r).filter((b) => b.target!.displayName === 'M 31').length, 0);
    assert.equal(r.outlook.find((o) => o.displayName === 'M 31')!.status, 'held');
    const pinFrom = W.start.getTime() + 2 * 3600e3;
    const pin: Hold = { id: 'p', kind: 'pin', target: 'ngc 598', from: pinFrom, until: pinFrom + 3600e3, reason: 'test', by: 'user', createdAt: from };
    const p = solve([cand('M 31', { priority: 5 }), cand('M 33', { priority: 1 })], { holds: [pin] });
    const pinned = targetBlocks(p).find((b) => b.pinned);
    assert.ok(pinned);
    assert.equal(pinned!.target!.displayName, 'M 33');
  });

  test('a sky hold keeps the plan out of that quadrant', () => {
    const from = W.start.getTime();
    const hold: Hold = { id: 's', kind: 'sky', quadrant: 'E', from, until: null, reason: 'cloud bank', by: 'agent', createdAt: from };
    const r = solve([cand('M 31'), cand('M 42'), cand('M 33'), cand('M 45')], { holds: [hold] });
    for (const b of targetBlocks(r)) {
      const o = findObject(b.target!.name)!;
      for (let t = b.start + 5 * 60e3; t < b.end; t += 10 * 60e3) assert.notEqual(quadrantOf(sky.altAz(SITE, o.raHours, o.decDeg, new Date(t)).azimuth), 'E', `${b.target!.displayName} at ${new Date(t).toISOString()}`);
    }
  });

  test('alternates come from other quadrants than the block’s own first', () => {
    const r = solve([cand('M 31'), cand('M 42'), cand('M 33'), cand('M 45'), cand('NGC 7000'), cand('IC 1805'), cand('M 74')]);
    const b = targetBlocks(r).find((x) => x.alternates.length >= 2)!;
    assert.ok(b);
    assert.notEqual(b.alternates[0].quadrant, b.quadrant);
    assert.ok(!b.alternates.some((a) => a.key === b.target!.key));
  });

  test('alternates in an hour the forecast puts below the floor: the sky check beats the forecast', () => {
    const cands = [cand('M 31'), cand('M 42'), cand('M 33'), cand('M 45'), cand('NGC 7000')];
    const cloudy = () => ({ observability: 10 }) as never;
    const input = { site: SITE, start: W.start, end: W.end, candidates: cands, settings: { ...SETTINGS, useForecast: true }, overheadMin: 8, efficiency: 0.75, conditions: cloudy };
    const at = new Date(W.start.getTime() + 2 * 3600e3);
    // the forecast below the floor is advisory: targets are still planned, each block says so
    const r = solveNight({ ...input, from: at });
    const tb = r.blocks.filter((b) => b.kind === 'target');
    assert.ok(tb.length > 0, 'targets planned under a cloudy forecast');
    assert.ok(r.blocks.every((b) => b.kind !== 'weather'));
    assert.ok(tb.every((b) => b.clouds && /sky_check/.test(b.clouds.advisory) && /obscured cause=cloud/.test(b.clouds.advisory)));
    assert.ok(r.slots.filter((s) => s.t >= at.getTime()).every((s) => s.cloudy));
    const alts = alternatesAt(input, at);
    assert.ok(alts.length > 0, 'alternates when the sky check found it clear');
    assert.ok(alts.every((a) => /below 35\/100 \(advisory: the sky check decides\)/.test(a.reason)));
    // with a clear forecast there is no advisory
    const clear = alternatesAt({ ...input, conditions: () => ({ observability: 90 }) as never }, at);
    assert.ok(clear.length > 0 && clear.every((a) => !/advisory/.test(a.reason)));
    assert.ok(solveNight({ ...input, from: at, conditions: () => ({ observability: 90 }) as never }).blocks.every((b) => !b.clouds));
  });

  test('cloudy hours yield less, so a program target is not used up before the clear hours', () => {
    const cands = [cand('M 31', { goalMin: 120, priority: 5 })];
    const mid = W.start.getTime() + 3 * 3600e3;
    const cond = (t: Date) => ({ observability: t.getTime() < mid ? 10 : 90 }) as never;
    const r = solveNight({ site: SITE, start: W.start, end: W.end, candidates: cands, settings: { ...SETTINGS, useForecast: true }, overheadMin: 8, efficiency: 0.75, conditions: cond });
    const m31 = r.blocks.filter((b) => b.kind === 'target' && b.target!.displayName === 'M 31');
    assert.ok(m31.some((b) => b.start < mid && b.clouds), 'planned (advisory) under the cloudy hours');
    assert.ok(m31.some((b) => b.end > mid + 3600e3), 'its goal is not used up by the cloudy hours: it carries on into the clear ones');
    const cloudy = m31.find((b) => b.clouds)!;
    assert.ok(cloudy.clouds!.cloudyMin < (cloudy.end - cloudy.start) / 60e3, 'only the cloudy part is flagged');
  });

  test('a target that never clears the limits says so', () => {
    const r = solve([cand('M 31'), cand('M 7')]);
    assert.equal(r.outlook.find((o) => o.displayName === 'M 7')!.status, 'not-up');
  });

  test('a re-plan keeps the night so far as past blocks', () => {
    const first = solve([cand('M 31'), cand('M 42')], { idPrefix: 'a' });
    const from = new Date(W.start.getTime() + 2.5 * 3600e3);
    // whatever ran at the re-plan is taken out from then on, so the night so far stays as it was
    const running = first.blocks.find((b) => b.start <= from.getTime() && b.end > from.getTime())!.target!;
    const skip: Hold = { id: 'k', kind: 'skip', target: running.key, from: from.getTime(), until: null, reason: 'test', by: 'user', createdAt: from.getTime() };
    const again = solve([cand('M 31'), cand('M 42'), cand('M 33')], { from, history: first.blocks, idPrefix: 'b', holds: [skip] });
    assert.ok(again.blocks.some((b) => b.past && b.target?.key === running.key));
    assert.ok(!again.blocks.some((b) => !b.past && b.target?.key === running.key));
    assert.ok(again.blocks.filter((b) => b.past).every((b) => b.end <= from.getTime()));
    assert.equal(again.blocks[0].start, W.start.getTime());
  });

  test('blocks of another night are not kept as history', () => {
    const shift = (b: Block, ms: number): Block => ({ ...b, start: b.start - ms, end: b.end - ms });
    const lastNight = solve([cand('M 31'), cand('M 42')], { idPrefix: 'y' }).blocks.map((b) => shift(b, 86400e3));
    const r = solve([cand('M 31'), cand('M 42')], { history: lastNight, idPrefix: 'z' });
    assert.ok(!r.blocks.some((b) => b.past));
    assert.ok(r.blocks.every((b) => b.start >= W.start.getTime()));
  });
});

describe('night plan: fillers', () => {
  const filler = (name: string, o: Partial<Candidate> = {}) => cand(name, { source: 'filler', fillerScore: 60, priority: undefined, goalMin: undefined, collectedMin: undefined, ...o });
  const minutes = (r: ReturnType<typeof solveNight>, name: string) => targetBlocks(r).filter((b) => b.target!.displayName === name).reduce((a, b) => a + b.expectedMin, 0);
  const on = { ...SETTINGS, fillers: true };

  test('a filler in progress goes before a better new one', () => {
    // M 42 and M 45 share their best hours; M 42 is the one started, on a far lower score
    const r = solve([filler('M 42', { fillerScore: 20, goalMin: 600, collectedMin: 100 }), filler('M 45', { fillerScore: 90 })], { settings: on });
    const b = targetBlocks(r).find((x) => x.target!.displayName === 'M 42')!;
    assert.match(b.reason, /in progress \(100 of 600/);
    assert.ok(b.alt!.max >= Math.max(...r.tracks.find((t) => t.displayName === 'M 42')!.alt) - 3, 'collected at the top of its arc');
  });

  test('a filler in progress stops at its goal and the night goes on with a new one', () => {
    const r = solve([filler('M 33', { goalMin: 130, collectedMin: 100 }), filler('M 31')], { settings: on });
    const planned = targetBlocks(r).filter((b) => b.target!.displayName === 'M 33' && !/past what it needed tonight|fills a stretch/.test(b.reason)).reduce((a, b) => a + b.expectedMin, 0);
    assert.ok(planned <= 30 + 10 * 0.75, `M 33 ${planned} min`);
    assert.ok(minutes(r, 'M 31') > 0);
  });

  test('a filler at its goal is an ordinary filler', () => {
    const r = solve([filler('M 33', { fillerScore: 20, goalMin: 100, collectedMin: 100 }), filler('M 31', { fillerScore: 90 })], { settings: on });
    assert.ok(minutes(r, 'M 31') > minutes(r, 'M 33'));
  });

  test('a program target with a goal to meet still beats a filler in progress', () => {
    const r = solve([cand('M 31', { priority: 5 }), filler('M 33', { goalMin: 600, collectedMin: 100 })], { settings: on });
    assert.ok(minutes(r, 'M 31') > minutes(r, 'M 33'));
  });
});

describe('night plan: a program target is collected at its best', () => {
  const filler = (name: string) => cand(name, { source: 'filler', fillerScore: 60, priority: undefined, goalMin: undefined, collectedMin: undefined });
  const on = { ...SETTINGS, fillers: true };
  const blocksOf = (r: ReturnType<typeof solveNight>, name: string) => targetBlocks(r).filter((b) => b.target!.displayName === name);
  const peak = (r: ReturnType<typeof solveNight>, name: string) => Math.max(...r.tracks.find((t) => t.displayName === name)!.alt);

  test('a short need waits for the top of its arc, and fillers take the hours before it', () => {
    const r = solve([cand('M 42', { goalMin: 600, collectedMin: 570 }), filler('M 31')], { settings: on });
    const [b] = blocksOf(r, 'M 42');
    assert.ok(b.alt!.max >= peak(r, 'M 42') - 3, `M 42 at ${b.alt!.max}° of ${peak(r, 'M 42')}°`);
    assert.equal(r.blocks[0].target!.displayName, 'M 31');
  });

  test('two short needs that want the same hours do not collide, and both are collected', () => {
    const r = solve([cand('M 42', { goalMin: 600, collectedMin: 570, priority: 4 }), cand('M 45', { goalMin: 600, collectedMin: 570 }), filler('M 31')], { settings: on });
    assert.ok(blocksOf(r, 'M 42').length && blocksOf(r, 'M 45').length);
    const [a, b] = [blocksOf(r, 'M 42')[0], blocksOf(r, 'M 45')[0]].sort((x, y) => x.start - y.start);
    assert.ok(a.end <= b.start);
  });

  test('a need larger than the night starts as soon as the target is up', () => {
    const r = solve([cand('M 42', { goalMin: 6000 }), filler('M 31')], { settings: on });
    const first = r.tracks.find((t) => t.displayName === 'M 42')!.alt.findIndex((a) => a >= 25);
    const startSlot = Math.round((blocksOf(r, 'M 42')[0].start - W.start.getTime()) / 600e3);
    assert.ok(startSlot <= first + 6, `started at slot ${startSlot}, up from slot ${first}`);
  });
});

describe('the catalog planner: a list that spans the night', () => {
  const opts = { start: W.start, end: W.end, now: NOON, minAltitude: 25, fovArcmin: { w: 177, h: 100 }, timezone: 'America/Chicago', applyRest: false } as const;
  const quadrants = (t: { raHours: number; decDeg: number }[], at: Date) => new Set(t.map((x) => sky.altAz(SITE, x.raHours, x.decDeg, at)).filter((a) => a.altitude >= 25).map((a) => quadrantOf(a.azimuth)));

  test('"emission" covers the Lynds and Cederblad bright nebulae (2026-11-26: the Dwarf mini\'s fillers were 42 without them)', () => {
    // the Dwarf mini's frame and filler filter: emission and planetaries filling at least 25% of a 177' frame
    const p = planNight(SITE, { ...opts, limit: Infinity, types: ['galaxy', 'emission', 'planetary'], minFovPercent: 25 });
    const neb = p.targets.filter((t) => /^(LBN|Ced) /.test(t.name) || t.name === 'IC 405');
    assert.ok(p.targets.some((t) => t.name === 'IC 405'), 'the Flaming Star Nebula (IC 405, a Neb) is on the list');
    assert.ok(neb.length >= 100, `${neb.length} LBN/Ced rows of ${p.targets.length}`);
    // the size floor still holds: nothing smaller than 25% of the frame width
    for (const t of p.targets) assert.ok((findObject(t.name)?.majorArcmin ?? 0) >= 0.25 * 177, `${t.name} ${findObject(t.name)?.majorArcmin}'`);
  });

  test('every hour of the night has targets in at least three quadrants', () => {
    const { targets } = planNight(SITE, { ...opts, limit: 120, spanNight: { blockMin: 45 } });
    for (let t = W.start.getTime() + 30 * 60e3; t < W.end.getTime(); t += 3600e3) {
      const q = quadrants(targets.filter((x) => !x.gated), new Date(t));
      assert.ok(q.size >= 3, `only ${[...q]} at ${new Date(t).toISOString()}`);
    }
  });

  test('a started target stays on the list past the limit', () => {
    const all = planNight(SITE, { ...opts, limit: 200, spanNight: { blockMin: 45 } }).targets;
    const low = all[all.length - 1];
    const key = low.name.trim().toLowerCase();
    const short = planNight(SITE, { ...opts, limit: 8, spanNight: { blockMin: 45 } }).targets;
    assert.ok(!short.some((t) => t.name === low.name), 'not on the short list by its own rank');
    const kept = planNight(SITE, { ...opts, limit: 8, spanNight: { blockMin: 45 }, started: new Set([key]) }).targets;
    assert.ok(kept.some((t) => t.name === low.name));
  });

  test('without spanNight the order is the one the Tonight tab shows: up at the start first', () => {
    const { targets } = planNight(SITE, { ...opts, limit: 20 });
    const up = targets.map((t) => sky.altAz(SITE, t.raHours, t.decDeg, W.start).altitude >= 25);
    assert.ok(up.lastIndexOf(true) < (up.indexOf(false) === -1 ? Infinity : up.length) && up.indexOf(false) === -1 ? true : up.lastIndexOf(true) < up.indexOf(false));
  });
});

describe('night plan: time', () => {
  test('a library stamp before noon belongs to the evening before', () => {
    assert.equal(nightOfStamp('2026-10-28T01:12:00'), '2026-10-27');
    assert.equal(nightOfStamp('2026-10-27T21:12:00'), '2026-10-27');
  });
  test('the window runs from astronomical dusk to dawn by default, with offsets', () => {
    const w = sky.nightWindow(SITE, NOON);
    assert.equal(W.start.getTime(), w.astroDusk!.getTime());
    assert.equal(W.end.getTime(), w.astroDawn!.getTime());
    const o = planWindow(SITE, NOON, { ...SETTINGS, startOffsetMin: -30, windowEnd: '04:00' });
    assert.equal(o.start.getTime(), w.astroDusk!.getTime() - 30 * 60e3);
    assert.equal(sky.fmtTime(o.end, config.observer.timezone)?.slice(-5), '04:00');
  });
});

class FakeProbe extends EventEmitter {
  snap: ScopeSnapshot = { connected: true, goto: { state: 'idle' }, autofocus: { state: 'idle' }, fineFocus: { running: false }, stack: { running: false } };
  snapshot() {
    return structuredClone(this.snap);
  }
  set(f: (s: ScopeSnapshot) => void) {
    f(this.snap);
    this.emit('state');
  }
}

describe('night journal: the recorder', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
  const night = sky.localDate(sky.nightWindow(SITE, NOON).sunset!, config.observer.timezone);
  const t0 = W.start.getTime() + 3600e3;

  test('a visit: GoTo, focus, stack, rejections, end', () => {
    const journal = new Journal({ dir: dir() });
    const probe = new FakeProbe();
    let t = t0;
    const rec = new JournalRecorder({ journal, probe, site: () => SITE, now: () => t, settleMs: 0 });
    rec.observe();
    const step = (s: number, f: (x: ScopeSnapshot) => void) => {
      t += s * 1000;
      probe.set(f);
      rec.observe();
    };
    step(1, (x) => (x.goto = { state: 'running', target: 'M 31' }));
    step(95, (x) => (x.goto = { state: 'complete', target: 'M 31' }));
    step(5, (x) => (x.autofocus = { state: 'running' }));
    step(60, (x) => {
      x.autofocus = { state: 'complete' };
      x.focusPosition = 1712;
    });
    step(5, (x) => (x.stack = { running: true, target: 'M 31', stacked: 0, rejected: 0, subS: 10 }));
    step(600, (x) => (x.stack = { ...x.stack, stacked: 55, rejected: 2 }));
    step(30, (x) => (x.stack = { ...x.stack, stacked: 57, rejected: 5 }));
    step(600, (x) => (x.stack = { ...x.stack, stacked: 110, rejected: 6 }));
    step(10, (x) => (x.stack = { ...x.stack, running: false }));
    const s = journal.night(night).sessions;
    assert.equal(s.length, 1);
    const st = s[0].stats;
    assert.equal(st.acquireS, 95);
    assert.equal(st.focusS, 60);
    assert.equal(st.focusPosition, 1712);
    assert.equal(st.stacked, 110);
    assert.equal(st.rejected, 6);
    assert.equal(st.integrationS, 1100);
    assert.ok(st.efficiencyPct! > 80);
    const kinds = s[0].marks.map((m) => m.kind);
    assert.deepEqual(kinds.filter((k) => k !== 'reject'), ['goto-start', 'goto-done', 'focus-start', 'focus-done', 'stack-start', 'stack-end']);
    // 2 then 3 within the burst window are one mark, the 1 ten minutes later another
    assert.deepEqual(s[0].marks.filter((m) => m.kind === 'reject').map((m) => m.n), [5, 1]);
    assert.ok(st.altStart !== undefined && st.moonIllumPct !== undefined);
  });

  test("the stack's filter is the one the device reads at its start, not the state's flag (LP logged as IRCUT, 2026-11-27 Soul Nebula)", async () => {
    const journal = new Journal({ dir: dir() });
    const probe = new FakeProbe() as FakeProbe & { stackFilter(): Promise<string | null> };
    probe.stackFilter = async () => 'LP';
    let t = t0;
    const rec = new JournalRecorder({ journal, probe, site: () => SITE, now: () => t, settleMs: 0 });
    rec.observe();
    probe.set((x) => (x.goto = { state: 'running', target: 'IC 1848' }));
    rec.observe();
    t += 60e3;
    probe.set((x) => (x.goto = { state: 'complete', target: 'IC 1848' }));
    rec.observe();
    t += 5e3;
    probe.set((x) => (x.stack = { running: true, target: 'IC 1848', stacked: 0, rejected: 0, subS: 60, filter: 'IRCUT' }));
    rec.observe();
    await new Promise((r) => setImmediate(r));
    const s = journal.night(night).sessions[0];
    assert.equal(s.stats.filter, 'LP');
    assert.equal(s.marks.find((m) => m.kind === 'stack-start')?.text, 'stacking 60 s subs, LP');
  });

  test("a wheel still in the dark slot at the stack's start is read again until it is out (S50 Pro logged \"dark\", 2026-12-03)", async () => {
    const journal = new Journal({ dir: dir() });
    const probe = new FakeProbe() as FakeProbe & { stackFilter(): Promise<string | null> };
    const reads = ['dark', 'dark', 'IRCUT'];
    probe.stackFilter = async () => reads.shift() ?? 'IRCUT';
    let t = t0;
    const rec = new JournalRecorder({ journal, probe, site: () => SITE, now: () => t, settleMs: 0, filterRetryMs: 5 });
    rec.observe();
    probe.set((x) => (x.goto = { state: 'complete', target: 'IC 1848' }));
    rec.observe();
    t += 5e3;
    probe.set((x) => (x.stack = { running: true, target: 'IC 1848', stacked: 0, rejected: 0, subS: 60 }));
    rec.observe();
    await new Promise((r) => setTimeout(r, 60));
    const s = journal.night(night).sessions[0];
    assert.equal(s.stats.filter, 'IRCUT');
    assert.equal(s.marks.find((m) => m.kind === 'stack-start')?.text, 'stacking 60 s subs, IRCUT');
  });

  test('a restart during a stack carries on with the open session: one session, the scope\'s frames counted once (2026-11-18 C 20)', () => {
    const d = dir();
    const probe = new FakeProbe();
    let t = t0;
    const first = new JournalRecorder({ journal: new Journal({ dir: d }), probe, site: () => SITE, now: () => t, settleMs: 0 });
    const j1 = (first as unknown as { d: { journal: Journal } }).d.journal;
    first.observe();
    probe.set((x) => (x.goto = { state: 'running', target: 'M 31' }));
    first.observe();
    t += 60e3;
    probe.set((x) => (x.goto = { state: 'complete', target: 'M 31' }));
    first.observe();
    t += 5e3;
    probe.set((x) => (x.stack = { running: true, target: 'M 31', stacked: 0, rejected: 0, subS: 30 }));
    first.observe();
    t += 1500e3;
    probe.set((x) => (x.stack = { ...x.stack, stacked: 50 }));
    first.observe();
    j1.flush();
    // the process restarts twice while the same stack runs on
    for (const count of [61, 74]) {
      t += 400e3;
      probe.snap.stack = { ...probe.snap.stack, stacked: count };
      const again = new JournalRecorder({ journal: new Journal({ dir: d }), probe, site: () => SITE, now: () => t, settleMs: 0 });
      // the second time the link comes up only after the recorder, and the stack is read later still (over ZWO)
      const now = probe.snap.stack;
      if (count === 74) Object.assign(probe.snap, { connected: false, stack: { running: false } });
      again.start();
      if (count === 74) {
        probe.set((x) => (x.connected = true));
        again.observe();
        probe.set((x) => (x.stack = now));
        again.observe();
      }
      again.stop();
    }
    const s = new Journal({ dir: d }).night(night).sessions;
    assert.equal(s.length, 1, 'no session per restart');
    assert.equal(s[0].status, 'active');
    assert.equal(s[0].stats.stacked, 74);
    assert.equal(s[0].stats.integrationS, 74 * 30);
    assert.equal(s[0].marks.filter((m) => m.kind === 'stack-start').length, 1);
  });

  test('a second stack in the same visit adds to the session: the scope counts it from zero', () => {
    const journal = new Journal({ dir: dir() });
    const probe = new FakeProbe();
    let t = t0;
    const rec = new JournalRecorder({ journal, probe, site: () => SITE, now: () => t, settleMs: 0 });
    rec.observe();
    const step = (sec: number, f: (x: ScopeSnapshot) => void) => {
      t += sec * 1000;
      probe.set(f);
      rec.observe();
    };
    step(1, (x) => (x.goto = { state: 'running', target: 'C 20' }));
    step(60, (x) => (x.goto = { state: 'complete', target: 'C 20' }));
    step(5, (x) => (x.stack = { running: true, target: 'C 20', stacked: 0, rejected: 0, subS: 30 }));
    step(2500, (x) => (x.stack = { ...x.stack, stacked: 82 }));
    step(10, (x) => (x.stack = { ...x.stack, running: false }));
    step(600, (x) => (x.stack = { running: true, target: 'C 20', stacked: 0, rejected: 0, subS: 30 }));
    step(600, (x) => (x.stack = { ...x.stack, stacked: 20, rejected: 1 }));
    const s = journal.night(night).sessions;
    assert.equal(s.length, 1);
    assert.equal(s[0].stats.stacked, 102);
    assert.equal(s[0].stats.rejected, 1);
    assert.equal(s[0].stats.integrationS, 102 * 30);
    assert.deepEqual(s[0].stats.priorStacks, { stacked: 82, rejected: 0, integrationS: 82 * 30 });
  });

  test('a scope that carries its count on across a refocus is not counted twice (2026-11-22 IC 1848 on the Seestar: 151 min logged as 363)', () => {
    const journal = new Journal({ dir: dir() });
    const probe = new FakeProbe();
    let t = t0;
    const rec = new JournalRecorder({ journal, probe, site: () => SITE, now: () => t, settleMs: 0 });
    rec.observe();
    const step = (sec: number, f: (x: ScopeSnapshot) => void) => {
      t += sec * 1000;
      probe.set(f);
      rec.observe();
    };
    // the Seestar reports integration as frames × exposure, so it carries on with the count
    const count = (x: ScopeSnapshot, n: number) => (x.stack = { ...x.stack, stacked: n, integrationS: n * 60 });
    step(1, (x) => (x.goto = { state: 'running', target: 'IC 1848' }));
    step(50, (x) => (x.goto = { state: 'complete', target: 'IC 1848' }));
    // the first stack starts showing the last target's 80 frames, then the scope starts from zero
    step(5, (x) => (x.stack = { running: true, target: 'IC 1848', stacked: 80, rejected: 0, subS: 60, integrationS: 80 * 60 }));
    step(300, (x) => count(x, 80));
    step(300, (x) => count(x, 1));
    step(4000, (x) => count(x, 69));
    step(10, (x) => (x.stack = { ...x.stack, running: false }));
    // refocus, then the scope carries on from 69
    step(360, (x) => (x.stack = { ...x.stack, running: true, stacked: 69, integrationS: 69 * 60 }));
    step(300, (x) => count(x, 73));
    step(5000, (x) => count(x, 147));
    step(10, (x) => (x.stack = { ...x.stack, running: false }));
    step(500, (x) => (x.stack = { ...x.stack, running: true, stacked: 147, integrationS: 147 * 60 }));
    step(300, (x) => count(x, 151));
    step(10, (x) => (x.stack = { ...x.stack, running: false }));
    const st = journal.night(night).sessions[0].stats;
    assert.equal(st.stacked, 151);
    assert.equal(st.integrationS, 151 * 60);
    assert.ok(st.integrationS! <= st.stackS!, 'never more integration than stacking time');
  });

  test('a stack that begins on the last count and starts over from zero counts from zero', () => {
    const journal = new Journal({ dir: dir() });
    const probe = new FakeProbe();
    let t = t0;
    const rec = new JournalRecorder({ journal, probe, site: () => SITE, now: () => t, settleMs: 0 });
    rec.observe();
    const step = (sec: number, f: (x: ScopeSnapshot) => void) => {
      t += sec * 1000;
      probe.set(f);
      rec.observe();
    };
    step(1, (x) => (x.stack = { running: true, target: 'C 20', stacked: 0, rejected: 0, subS: 30 }));
    step(2500, (x) => (x.stack = { ...x.stack, stacked: 82 }));
    step(10, (x) => (x.stack = { ...x.stack, running: false }));
    step(600, (x) => (x.stack = { ...x.stack, running: true }));
    step(60, (x) => (x.stack = { ...x.stack, stacked: 2 }));
    step(540, (x) => (x.stack = { ...x.stack, stacked: 20 }));
    const st = journal.night(night).sessions[0].stats;
    assert.equal(st.stacked, 102);
    assert.equal(st.integrationS, 102 * 30);
  });

  describe('the Dwarf probe, on what the telescope really sends (wire log, 2026-11-08, C 34)', () => {
    const rig = () => {
      const st: Record<string, any> = { connected: true, released: false, goto: { state: 'idle' }, tracking: { state: 'idle' }, autofocus: { state: 'idle' }, stacking: { tele: { state: 'idle' } } };
      const journal = new Journal({ dir: dir() });
      let t = t0;
      const dwarf = Object.assign(new EventEmitter(), { state: st }) as unknown as Dwarf;
      const rec = new JournalRecorder({ journal, probe: dwarfProbe(dwarf, null as unknown as StreamHub), site: () => SITE, now: () => t, settleMs: 0 });
      rec.observe();
      const step = (s: number, f: () => void) => {
        t += s * 1000;
        f();
        rec.observe();
      };
      const oneClick = (d: Record<string, unknown>, at = Date.now()) => (st.oneClickGoto = { ...d, at });
      const session = () => journal.night(night).sessions[0];
      return { st, step, oneClick, session, journal };
    };

    test('a one-click GoTo is timed, though it never reports as gotoState', () => {
      const { st, step, oneClick, session, journal } = rig();
      const name = 'M 31';
      step(1, () => oneClick({ astroGotoState: { state: 1, targetName: name } }));
      step(6, () => oneClick({ astroGotoState: { state: 4, targetName: name } }));
      step(10, () => oneClick({ astroGotoState: { state: 3, targetName: name } }));
      // the stage's end, seen before the tracking that follows it, is not the GoTo failing
      assert.ok(!session().marks.some((m) => m.kind === 'goto-failed' || m.kind === 'goto-done'));
      step(0, () => {
        oneClick({ astroTrackingState: { state: 1, targetName: name } });
        st.tracking = { state: 'running', target: name };
      });
      assert.equal(session().target, name);
      assert.equal(session().stats.acquireS, 16);
      assert.equal(journal.summary(night).acquireMin, 0.3, 'a short GoTo does not round away to 0 min');
      assert.equal(session().stats.gotoAttempts, 1);
      assert.deepEqual(session().marks.map((m) => m.kind), ['goto-start', 'goto-done']);
    });

    test('a one-click GoTo that stops without tracking failed', () => {
      const { step, oneClick, session } = rig();
      step(1, () => oneClick({ astroGotoState: { state: 1, targetName: 'M 31' } }));
      step(10, () => oneClick({ astroGotoState: { state: 3, targetName: 'M 31' } }, Date.now() - 5_000));
      assert.deepEqual(session().marks.map((m) => m.kind), ['goto-start', 'goto-failed']);
    });

    test('the integration uses the sub length that only arrives with the progress', () => {
      const { st, step, session } = rig();
      step(1, () => (st.stacking.tele = { state: 'running', target: 'M 31' }));
      assert.equal(session().stats.subS, undefined);
      step(90, () => (st.stacking.tele = { state: 'running', target: 'M 31', currentCount: 1, stackedCount: 1, expIndex: 163 }));
      step(1710, () => (st.stacking.tele = { state: 'running', target: 'M 31', currentCount: 21, stackedCount: 20, expIndex: 163 }));
      assert.equal(session().stats.subS, 90);
      assert.equal(session().stats.integrationS, 1800);
      assert.equal(session().stats.rejected, 1);
    });

    test("the horizon survey's slews are not sessions", () => {
      const { st, step, oneClick, journal } = rig();
      step(1, () => oneClick({ astroGotoState: { state: 1, targetName: 'survey anchor NE' } }));
      step(20, () => {
        oneClick({ astroTrackingState: { state: 1, targetName: 'survey anchor NE' } });
        st.tracking = { state: 'running', target: 'survey anchor NE' };
      });
      assert.equal(journal.night(night).sessions.length, 0);
    });
  });

  test('the next target opens a new session and closes the last one', () => {
    const journal = new Journal({ dir: dir() });
    const probe = new FakeProbe();
    let t = t0;
    const rec = new JournalRecorder({ journal, probe, site: () => SITE, now: () => t, settleMs: 0 });
    rec.observe();
    const at = (s: number, f: (x: ScopeSnapshot) => void) => {
      t += s * 1000;
      probe.set(f);
      rec.observe();
    };
    at(1, (x) => (x.stack = { running: true, target: 'M 31', stacked: 10, rejected: 0, subS: 10 }));
    at(600, (x) => (x.stack = { ...x.stack, running: false, stacked: 60 }));
    at(60, (x) => (x.goto = { state: 'running', target: 'M 33' }));
    const s = journal.night(night).sessions;
    assert.equal(s.length, 2);
    assert.equal(s[0].status, 'done');
    assert.equal(s[1].target, 'M 33');
    assert.equal(rec.active()?.session.target, 'M 33');
  });

  test("the journal's night turns over at local noon, not at dawn: the morning after belongs to the night that ended", () => {
    const tz = 'America/Chicago';
    // 2026-11-14 05:40 CST is astronomical dawn at the site: the duty ending then is the 13th's
    assert.equal(journalNight(Date.parse('2026-11-14T11:40:00Z'), tz), '2026-11-13');
    assert.equal(journalNight(Date.parse('2026-11-14T17:59:00Z'), tz), '2026-11-13'); // 11:59
    assert.equal(journalNight(Date.parse('2026-11-14T18:00:00Z'), tz), '2026-11-14'); // 12:00
    assert.equal(journalNight(Date.parse('2026-11-15T03:00:00Z'), tz), '2026-11-14'); // 21:00
    assert.equal(journalNight(Date.parse('2026-11-01T06:00:00Z'), tz), '2026-10-31', 'across a month');
  });

  test('a session still open at dawn closes then, though the journal keeps the morning for its night', () => {
    const journal = new Journal({ dir: dir() });
    const probe = new FakeProbe();
    const dawn = W.astroDawn!.getTime();
    let t = dawn - 2 * 3600e3;
    const rec = new JournalRecorder({ journal, probe, site: () => SITE, now: () => t, settleMs: 0 });
    rec.observe();
    probe.set((x) => (x.stack = { running: true, target: 'M 31', stacked: 10, rejected: 0, subS: 10 }));
    rec.observe();
    const open = rec.active()!;
    t = dawn - 60e3;
    rec.tick();
    assert.equal(open.session.status, 'active', 'still dark');
    t = dawn + 60e3;
    rec.tick();
    assert.equal(open.session.status, 'done');
    assert.equal(open.session.endReason, 'the night ended');
    assert.equal(open.session.endedAt, dawn + 60e3);
  });

  test("the night's span is its activity: plan re-solves and the scope's link coming and going do not stretch it", () => {
    const at = (h: number) => Date.parse('2026-11-14T00:00:00Z') + h * 3600e3;
    const s = summarize({
      night: '2026-11-13',
      sessions: [{ id: 's', target: 'M 31', startedAt: at(1), endedAt: at(10), status: 'done', marks: [], samples: [], stats: {} }],
      events: [
        { at: at(-8), kind: 'plan', text: 'plan made: M 31 19:00–05:00' },
        { at: at(0.5), kind: 'duty', text: 'duty on' },
        { at: at(11), kind: 'duty', text: 'duty ended: end time reached' },
        { at: at(-6), kind: 'link', text: 'telescope connected' },
        { at: at(11.5), kind: 'hold', text: 'hold M 31 until 06:12 — obscured (cloud)' },
        { at: at(12), kind: 'link', text: 'telescope connection lost' },
        { at: at(13), kind: 'plan', text: 'plan changed (the forecast was updated): no target blocks' },
      ],
      notes: [],
    });
    assert.equal(s.firstAt, at(0.5));
    assert.equal(s.lastAt, at(11.5));
  });

  test('notes are kept and show on the active session', () => {
    const journal = new Journal({ dir: dir() });
    const s = journal.openSession(night, { target: 'M 31' });
    const n = journal.addNote(night, { text: 'dew on the lens at 01:00', author: 'user' });
    assert.equal(journal.night(night).notes.length, 1);
    assert.ok(s.marks.some((m) => m.kind === 'note'));
    journal.deleteNote(night, n.id);
    assert.equal(journal.night(night).notes.length, 0);
  });

  test('the overhead and efficiency are learned once there are enough sessions', () => {
    const journal = new Journal({ dir: dir() });
    for (let i = 0; i < 4; i++) {
      const s = journal.openSession(night, { target: `T${i}`, at: t0 });
      s.marks.push({ at: t0, kind: 'goto-start' }, { at: t0 + 6 * 60e3, kind: 'stack-start' });
      s.stats = { stackS: 3600, efficiencyPct: 80 };
    }
    const l = learn(journal);
    assert.equal(l.overheadMin, 6);
    assert.equal(l.efficiency, 0.8);
    assert.equal(learn(new Journal({ dir: dir() })).samples, 0);
  });
});

describe('night plan: the target being worked', () => {
  const hour = 3600e3;
  const twin = (key: string, score: number) => cand('M 31', { key, displayName: key, source: 'filler', fillerScore: score, goalMin: undefined, collectedMin: undefined });
  const slotAfter = (hours: number) => new Date(W.start.getTime() + Math.round(hours * 6) * 600e3);
  /** when a target last stands above the plan's minimum altitude in the window */
  const setsAt = (name: string) => {
    const o = findObject(name)!;
    let last = W.start.getTime();
    for (let t = W.start.getTime(); t < W.end.getTime(); t += 300e3) if (sky.altAz(SITE, o.raHours, o.decDeg, new Date(t)).altitude >= SETTINGS.minAltitude) last = t;
    return last;
  };

  test('a running target with less than a minimum block left stays until it sets (the C 34 case)', () => {
    const sets = setsAt('NGC 7000');
    const from = new Date(sets - 90 * 60e3);
    const r = solve([cand('NGC 7000'), cand('M 42', { priority: 5 })], { from, current: { key: 'ngc 7000', since: from.getTime() - 3 * hour }, lock: { key: 'ngc 7000', until: sets + hour } });
    const first = targetBlocks(r)[0];
    assert.equal(first.target!.displayName, 'NGC 7000');
    assert.ok(first.end >= sets - 600e3, `it left ${(sets - first.end) / 60e3} min before setting`);
  });

  test('the margin protects the running target from a slightly better one, not from a much better one', () => {
    const from = slotAfter(2);
    const current = { key: 'a', since: from.getTime() - 3 * hour };
    assert.equal(targetBlocks(solve([twin('a', 50), twin('b', 55)], { from, current }))[0].target!.key, 'a');
    const beaten = targetBlocks(solve([twin('a', 50), twin('b', 70)], { from, current }))[0];
    assert.equal(beaten.target!.key, 'b');
    assert.equal(beaten.start, from.getTime());
    assert.ok(Number.isFinite(beaten.alt!.start));
  });

  test('the minimum block counts from when the scope went to it', () => {
    const from = slotAfter(2);
    const fresh = targetBlocks(solve([twin('a', 50), twin('b', 90)], { from, current: { key: 'a', since: from.getTime() - 600e3 } }))[0];
    assert.equal(fresh.target!.key, 'a');
    assert.equal(targetBlocks(solve([twin('a', 50), twin('b', 90)], { from, current: { key: 'a', since: from.getTime() - 3 * hour } }))[0].target!.key, 'b');
  });

  test('a locked target holds to the end of the lock against a much better one, then competes (the Sh2-131 case)', () => {
    const from = slotAfter(2);
    const until = slotAfter(3.5).getTime();
    const first = targetBlocks(solve([twin('a', 50), twin('b', 90)], { from, current: { key: 'a', since: from.getTime() - 3 * hour }, lock: { key: 'a', until } }))[0];
    assert.equal(first.target!.key, 'a');
    assert.equal(first.end, until);
  });

  test('a hold on it, or a pin, ends the lock early', () => {
    const from = slotAfter(2);
    const input = { from, current: { key: 'a', since: from.getTime() - 3 * hour }, lock: { key: 'a', until: slotAfter(5).getTime() } };
    const base = { id: 'h', from: from.getTime(), until: null, reason: 'test', by: 'agent' as const, createdAt: from.getTime() };
    assert.equal(targetBlocks(solve([twin('a', 50), twin('b', 40)], { ...input, holds: [{ ...base, kind: 'hold', target: 'a', cause: 'cloud' }] }))[0].target!.key, 'b');
    const pinned = targetBlocks(solve([twin('a', 50), twin('b', 40)], { ...input, holds: [{ ...base, kind: 'pin', target: 'b', until: slotAfter(4).getTime() }] }))[0];
    assert.equal(pinned.target!.key, 'b');
  });

  test('a target at its goal is not held by its lock', () => {
    const from = slotAfter(2);
    const r = solve([cand('M 31', { goalMin: 300, collectedMin: 300 }), cand('M 33')], { from, current: { key: 'ngc 224', since: from.getTime() - hour }, lock: { key: 'ngc 224', until: slotAfter(5).getTime() } });
    assert.equal(targetBlocks(r)[0].target!.displayName, 'M 33');
  });

  test('before the night starts, what the scope is on does not take the first block', () => {
    const r = solve([twin('a', 40), twin('b', 90)], { current: { key: 'a', since: W.start.getTime() - 600e3 } });
    assert.equal(targetBlocks(r)[0].target!.key, 'b');
  });

  test('the next block keeps its target by the margin only, and only in its own time', () => {
    const from = slotAfter(2);
    const end = W.end.getTime();
    assert.equal(targetBlocks(solve([twin('a', 50), twin('b', 55)], { from }))[0].target!.key, 'b');
    assert.equal(targetBlocks(solve([twin('a', 50), twin('b', 55)], { from, incumbent: { key: 'a', start: from.getTime(), end } }))[0].target!.key, 'a');
    assert.equal(targetBlocks(solve([twin('a', 50), twin('b', 70)], { from, incumbent: { key: 'a', start: from.getTime(), end } }))[0].target!.key, 'b');
    assert.equal(targetBlocks(solve([twin('a', 50), twin('b', 55)], { from, incumbent: { key: 'a', start: end - hour, end } }))[0].target!.key, 'b');
  });

  test('the service locks what the scope is on: re-solves plan around it, obscured releases it', async () => {
    const now = Date.parse('2026-11-02T03:30:00Z');
    const night = sky.localDate(new Date(now - 12 * hour), config.observer.timezone);
    const a = addTarget({ name: 'M 33', goalMin: 600, priority: 3 }, night);
    let active: { target: string; startedAt: number } | null = null;
    const svc: PlanService = new PlanService({
      site: () => SITE,
      fovArcmin: () => ({ w: 83, h: 147 }),
      journal: new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'lock-j-')) }),
      active: () => (active ? { night: svc.currentNight().night, session: active as never } : null),
      now: () => now,
      conditions: async () => null,
      forecastStamp: async () => null,
      dir: fs.mkdtempSync(path.join(os.tmpdir(), 'lock-p-')),
    });
    const on = (p: { blocks: Block[] }) => p.blocks.find((b) => b.start <= now && b.end > now)?.target?.displayName;
    await svc.plan();
    active = { target: 'M 33', startedAt: now - 4 * hour };
    assert.equal(on(await svc.replan('a session ended')), 'M 33');
    const b = addTarget({ name: 'M 31', goalMin: 600, priority: 5 }, night);
    try {
      assert.equal(on(await svc.replan('the program changed')), 'M 33');
      assert.equal(on(await svc.replan('the forecast was updated')), 'M 33');
      const out = await svc.obscured('M 33', { cause: 'cloud', by: 'agent' });
      assert.notEqual(out.now.block?.target?.displayName, 'M 33');
    } finally {
      removeTarget(a.id);
      removeTarget(b.id);
    }
  });

  test('the service keeps the block of now on a forecast update with nothing running, and lets an edit change it', async () => {
    let now = Date.parse('2026-11-02T03:30:00Z');
    const night = sky.localDate(new Date(now - 12 * hour), config.observer.timezone);
    const a = addTarget({ name: 'M 33', goalMin: 600, priority: 3 }, night);
    const svc = new PlanService({
      site: () => SITE,
      fovArcmin: () => ({ w: 83, h: 147 }),
      journal: new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'keep-j-')) }),
      active: () => null,
      now: () => now,
      conditions: async () => null,
      forecastStamp: async () => null,
      dir: fs.mkdtempSync(path.join(os.tmpdir(), 'keep-p-')),
    });
    const on = (p: { blocks: Block[] }) => p.blocks.find((b) => b.start <= now && b.end > now)?.target?.displayName;
    let b: { id: string } | null = null;
    try {
      assert.equal(on(await svc.plan()), 'M 33');
      b = addTarget({ name: 'M 31', goalMin: 600, priority: 5 }, night);
      now += 15 * 60e3;
      assert.equal(on(await svc.replan('the forecast was updated')), 'M 33');
      assert.equal(on(await svc.replan('the program changed')), 'M 31');
    } finally {
      removeTarget(a.id);
      if (b) removeTarget(b.id);
    }
  });

  test('sessions without a GoTo mark count towards the switch overhead, and each figure says if it is learned', () => {
    const journal = new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'over-j-')) });
    const night = new Date(Date.now() - 86_400e3).toISOString().slice(0, 10);
    const at = Date.now() - 20 * hour;
    for (let i = 0; i < 3; i++) {
      const s = journal.openSession(night, { target: `M ${i + 1}`, at: at + i * hour });
      s.marks.push({ kind: 'stack-start', at: at + i * hour + 20 * 60e3 });
      journal.closeSession(night, s, 'done', 'test');
    }
    const l = learn(journal);
    assert.equal(l.overheadMin, 20);
    assert.equal(l.overheadLearned, true);
    assert.equal(l.efficiencyLearned, false);
  });
});

describe('night plan: the focus calibration in the instruction', () => {
  const hour = 3600e3;
  const t0 = Date.parse('2026-11-02T00:00:00Z');
  const svc = new PlanService({ site: () => SITE, fovArcmin: () => ({ w: 83, h: 147 }), journal: new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cal-j-')) }), now: () => t0, conditions: async () => null, forecastStamp: async () => null, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cal-p-')) });
  const field = { name: 'NGC 7243', displayName: 'C 16', gotoName: 'C 16', raHours: 22.25, decDeg: 49.9, altDeg: 64 };
  const cal = { id: 'c', kind: 'calibration', start: t0, end: t0 + 40 * 60e3, overheadMin: 0, expectedMin: 0, sky: 70, merit: 0, reason: '', alternates: [], calibration: { field, minutes: 40, why: "the night's first clear stretch" } } as unknown as Block;
  const tgt = { id: 't', kind: 'target', start: t0 + 40 * 60e3, end: t0 + 4 * hour, overheadMin: 7, expectedMin: 200, sky: 70, merit: 1, reason: '', alternates: [], target: { key: 'ngc 253', name: 'NGC 253', displayName: 'C 65', gotoName: 'C 65', raHours: 0.79, decDeg: -25.3, source: 'program' } } as unknown as Block;
  const plan = (blocks: Block[]) => ({ night: '2026-11-01', window: { start: t0, end: t0 + 10 * hour }, blocks }) as never;

  test('before dark, a calibration opening the night is what the agent is told to do first', () => {
    const v = svc.viewOf(plan([cal, tgt]), t0 - 30 * 60e3);
    assert.equal(v.phase, 'before');
    assert.match(v.instruction, /starts at \S+ with the focus calibration/);
    assert.match(v.instruction, /goto_target name=C 16/);
    assert.match(v.instruction, /focus_offsets action=calibrate field=C 16/);
    assert.match(v.instruction, /Then C 65 at/);
  });

  test('no calibration block: the first target, and nothing about a calibration', () => {
    const v = svc.viewOf(plan([{ ...tgt, start: t0 } as Block]), t0 - 30 * 60e3);
    assert.match(v.instruction, /starts at \S+ with C 65/);
    assert.doesNotMatch(v.instruction, /calibration/);
  });

  test('a gap before the calibration names it before the target after it', () => {
    const gap = { id: 'g', kind: 'gap', start: t0, end: t0 + 20 * 60e3, overheadMin: 0, expectedMin: 0, sky: 0, merit: 0, reason: '', alternates: [] } as unknown as Block;
    const v = svc.viewOf(plan([gap, { ...cal, start: t0 + 20 * 60e3, end: t0 + 60 * 60e3 } as Block, { ...tgt, start: t0 + 60 * 60e3 } as Block]), t0 + 5 * 60e3);
    assert.match(v.instruction, /then the focus calibration .*then C 65/);
  });
});

describe('night plan: obstruction holds follow the sky', () => {
  test('rising in the east: held until it clears; setting in the west: out for the night; cloud: for a while', async () => {
    const now = Date.parse('2026-11-02T03:30:00Z');
    const svc = new PlanService({ site: () => SITE, fovArcmin: () => ({ w: 83, h: 147 }), journal: new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'plan-j-')) }), now: () => now, conditions: async () => null, forecastStamp: async () => null, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'plan-')) });
    const east = await svc.obscured('M 45', { cause: 'obstruction', by: 'user' });
    assert.ok(east.hold.until && east.hold.until > now, 'east: a time it clears');
    assert.match(east.hold.note ?? '', /rising/);
    const west = await svc.obscured('NGC 7000', { cause: 'obstruction', by: 'user' });
    assert.equal(west.hold.until, null);
    assert.match(west.hold.note ?? '', /setting/);
    const cloud = await svc.obscured('M 31', { cause: 'cloud', by: 'agent' });
    assert.equal(cloud.hold.until, now + 15 * 60e3);
    assert.equal(svc.holds().length, 3);
  });

  test('a cloud, or a cause not given, holds the target and never raises the horizon', async () => {
    const now = Date.parse('2026-11-02T03:30:00Z');
    const site = { lat: SITE.lat + 3, lon: SITE.lon, elev: SITE.elev }; // a site of its own: no other test's blocked views
    const svc = new PlanService({ site: () => site, fovArcmin: () => ({ w: 83, h: 147 }), journal: new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-j-')) }), now: () => now, conditions: async () => null, forecastStamp: async () => null, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-')) });
    const cloud = await svc.obscured('M 31', { cause: 'cloud', by: 'agent' });
    assert.equal(cloud.hold.until, now + 15 * 60e3, 'held 15 min');
    const unsaid = await svc.obscured('M 45', { by: 'agent' });
    assert.equal(unsaid.hold.cause, 'other');
    assert.equal(unsaid.hold.until, now + 15 * 60e3, 'held 15 min, like a cloud');
    // the agent never holds a cloud longer, whatever it asks; the owner's own hold is what they asked
    const long = await svc.obscured('M 33', { cause: 'cloud', minutes: 90, by: 'agent' });
    assert.equal(long.hold.until, now + 15 * 60e3, 'agent cloud hold capped');
    const skyH = await svc.skyHold('E', { minutes: 60, by: 'agent' });
    assert.equal(skyH.until, now + 15 * 60e3, 'agent sky hold capped');
    const owner = await svc.obscured('M 42', { cause: 'cloud', minutes: 90, by: 'user' });
    assert.equal(owner.hold.until, now + 90 * 60e3, "the owner's hold is theirs");
    const wall = await svc.obscured('NGC 7000', { cause: 'obstruction', by: 'user' });
    assert.equal(wall.hold.cause, 'obstruction');
    // an obstruction holds its target only: nothing is recorded for the site (2026-12-05)
    assert.equal(fs.existsSync(path.join(config.paths.data, 'blocked-sightings.json')), false, 'no obstruction record written');
  });
});

describe('night plan: the target memory', () => {
  const svc = (journal: Journal, now: number) =>
    new PlanService({ site: () => SITE, fovArcmin: () => ({ w: 83, h: 147 }), journal, now: () => now, conditions: async () => null, forecastStamp: async () => null, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'plan-mem-')) });

  test("a program target the owner snoozed is held, with when it comes back; lifting it puts it back", async () => {
    const now = Date.parse('2026-11-01T18:00:00Z');
    const today = sky.localDate(new Date(now), config.observer.timezone);
    addTarget({ name: 'M 33', goalMin: 300, priority: 5 }, today);
    setRest('M 33', 'snoozed', today);
    const p = await svc(new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'mem-j-')) }), now).plan();
    const o = p.outlook.find((x) => x.displayName === 'M 33')!;
    assert.equal(o.status, 'held');
    assert.match(o.reason, /snoozed until \d{4}-\d{2}-\d{2}/);
    liftRest('M 33');
    const q = await svc(new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'mem-j-')) }), now).plan();
    assert.notEqual(q.outlook.find((x) => x.displayName === 'M 33')!.status, 'held');
    removeTarget('M 33');
  });

  test('collecting past the goal rests for the target-rest days from the night the goal was reached', async () => {
    const now = Date.parse('2026-11-01T18:00:00Z');
    const night = sky.localDate(sky.nightWindow(SITE, new Date(now)).sunset!, config.observer.timezone);
    addTarget({ name: 'M 42', goalMin: 60, priority: 3, keepCollecting: true }, night);
    const journal = new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'mem-j-')) });
    const yesterday = new Date(Date.parse(`${night}T12:00:00Z`) - 86_400e3).toISOString().slice(0, 10);
    // what was collected is what the library holds: 90 one-minute subs from yesterday's night
    const savedLib = config.paths.library;
    config.paths.library = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-lib-'));
    const folder = path.join(config.paths.library, `DWARF_RAW_TELE_M 42_EXP_60_GAIN_60_${yesterday}-22-00-00-000`);
    fs.mkdirSync(folder);
    for (let i = 0; i < 90; i++) fs.writeFileSync(path.join(folder, `M 42_60s60_Astro_${i}.fits`), '');
    try {
      const p = await svc(journal, now).plan();
      const o = p.outlook.find((x) => x.displayName === 'M 42')!;
      assert.equal(o.status, 'held');
      assert.match(o.reason, new RegExp(`goal met on ${yesterday}: resting until`));
    } finally {
      config.paths.library = savedLib;
      removeTarget('M 42');
    }
  });
});

describe('night plan: Find targets and the plan agree', () => {
  test("every filler the plan scheduled is in Find targets, first, with its block; the rest are ranked by the plan's own scoring", async () => {
    const now = Date.parse('2026-11-01T18:00:00Z');
    const svc = new PlanService({ site: () => SITE, fovArcmin: () => ({ w: 83, h: 147 }), journal: new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'find-j-')) }), now: () => now, conditions: async () => null, forecastStamp: async () => null, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'find-')) });
    const plan = await svc.plan();
    const fillers = [...new Set(plan.blocks.filter((b) => b.target?.source === 'filler').map((b) => b.target!.key))];
    assert.ok(fillers.length > 0, 'the empty program is filled from the catalog');
    const { targets } = await svc.suggestions({ limit: 40 });
    const keys = targets.map((t) => String(t.name).toLowerCase());
    fillers.forEach((k, i) => assert.equal(keys[i], k, `scheduled filler ${k} at the top of Find targets`));
    for (const t of targets.slice(0, fillers.length)) assert.ok((t.scheduled as unknown[]).length > 0);
    const rest = targets.slice(fillers.length).map((t) => t.planValue as number);
    for (let i = 1; i < rest.length; i++) assert.ok(rest[i - 1] >= rest[i], 'the rest by plan value');
  });

  test('Find targets is drawn from the catalogs chosen, several at once; a misspelt filler catalog is refused', async () => {
    const now = Date.parse('2026-11-01T18:00:00Z');
    const svc = new PlanService({ site: () => SITE, fovArcmin: () => ({ w: 83, h: 147 }), journal: new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cat-j-')) }), now: () => now, conditions: async () => null, forecastStamp: async () => null, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cat-')) });
    const { targets } = await svc.suggestions({ catalogs: ['messier', 'caldwell'], limit: 40 });
    assert.ok(targets.length > 0);
    for (const t of targets) {
      const o = findObject(String(t.name))!;
      assert.ok(isMessier(o) || isCaldwell(o), `${t.displayName} is in neither list`);
    }
    assert.ok(targets.some((t) => isCaldwell(findObject(String(t.name))!) && !isMessier(findObject(String(t.name))!)), 'Caldwell objects too, not Messier alone');
    assert.throws(() => saveSettings({ fillerCatalogs: ['messier', 'nope'] }), /unknown catalog "nope"/);
  });
});

describe('night plan: capture settings per block', () => {
  test("with the scope's facts every target block carries the acquisition planner's settings, in the device's own filter names", async () => {
    const now = Date.parse('2026-11-01T18:00:00Z');
    const svc = new PlanService({
      site: () => SITE,
      fovArcmin: () => ({ w: 83, h: 147 }),
      journal: new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'acq-j-')) }),
      now: () => now,
      conditions: async () => null,
      forecastStamp: async () => null,
      facts: async () => ({ driver: 'seestar', model: 'Seestar S50 Pro', eqMode: true, gain: 200 }),
      dir: fs.mkdtempSync(path.join(os.tmpdir(), 'acq-')),
    });
    const plan = await svc.plan();
    const blocks = plan.blocks.filter((b) => b.kind === 'target' && !b.past);
    assert.ok(blocks.length > 0);
    for (const b of blocks) {
      const a = b.target!.advice?.acquisition;
      assert.ok(a, `${b.target!.displayName} has capture settings`);
      assert.ok(['IRCUT', 'LP'].includes(a.filter) && a.filter === b.target!.filter, `${a.filter} is the block's filter`);
      assert.ok([2, 5, 10, 20, 30, 60].includes(a.subS) && a.gain === 200);
      assert.ok(a.backgroundPct <= 25);
      assert.match(a.apply, /^set_camera_setting setting=exposure value=\d+; goto_target … lp_filter=(true|false)/);
    }
    const { targets } = await svc.suggestions({ limit: 5 });
    assert.ok(targets.some((t) => (t.capture as { subS: number } | null)?.subS), 'Find targets carries capture settings too');
  });
});
