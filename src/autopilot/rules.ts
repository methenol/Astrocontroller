/** The owner's WHEN/THEN rules against a sample's facts. Pure: the counters go in and come out. */
import type { Facts, Rule } from './policy.js';

export interface RuleState {
  /** samples in a row its conditions have held */
  streak: number;
  firedAt?: number;
  target?: string;
  perTarget: number;
  perNight: number;
}
export type RuleStates = Record<string, RuleState>;

const holds = (a: number, op: Rule['when'][number]['op'], b: number) => (op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b);

/** The rules that fire on this sample, in the policy's order, and the counters after it. */
export function evaluateRules(rules: Rule[], facts: Facts, states: RuleStates, o: { now: number; target: string | null }): { fired: Rule[]; states: RuleStates } {
  const next: RuleStates = {};
  const fired: Rule[] = [];
  for (const r of rules) {
    const was = states[r.id] ?? { streak: 0, perTarget: 0, perNight: 0 };
    const s: RuleState = { ...was, target: o.target ?? undefined, perTarget: was.target === (o.target ?? undefined) ? was.perTarget : 0 };
    next[r.id] = s;
    // an unknown fact is not evidence: the condition does not hold
    const met = r.enabled && r.when.every((c) => facts[c.fact] !== undefined && holds(facts[c.fact]!, c.op, c.value));
    s.streak = met ? was.streak + 1 : 0;
    if (!met || s.streak < r.samples) continue;
    if (s.firedAt !== undefined && o.now - s.firedAt < r.cooldownMin * 60_000) continue;
    if (r.maxPerTarget && s.perTarget >= r.maxPerTarget) continue;
    if (r.maxPerNight && s.perNight >= r.maxPerNight) continue;
    s.firedAt = o.now;
    s.streak = 0;
    s.perTarget++;
    s.perNight++;
    fired.push(r);
  }
  return { fired, states: next };
}
