/**
 * What the owner can change about the autopilot, per profile (<data>/autopilot-policy.json): steps
 * on or off, thresholds, and WHEN/THEN rules. Data only: a rule names facts and an action from
 * fixed lists, so a policy file can never run anything.
 *
 * What no policy can change is not in here: the E-Stop, Sun avoidance, a closed roof, Starfront's
 * transfer hold, never stacking on an unconfirmed focus, and never deleting a file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { config } from '../config.js';
import { errMsg, logger } from '../log.js';
import { writeFileAtomic } from '../util/fs.js';
import type { RefocusReadiness } from '../night/service.js';

const log = logger('autopilot');

export const FACTS = {
  hfrRisePct: 'HFR rise against the first good subs (%)',
  minutesSinceFocus: 'minutes since the last focus',
  tempChangeC: 'temperature change since the last focus (°C, either way)',
  starLossPct: 'stars lost against the first good subs (%)',
  transparencyPct: 'star brightness against the first good subs (%)',
  effectivePct: 'what these subs add against the best this field gave (%)',
  driftPx: 'drift of the field during one sub (px)',
  roundness: 'star roundness (1 = round)',
  rejectPct: 'frames rejected over the last samples (%)',
  batteryPct: 'battery (%)',
  storageFreeMB: 'free storage on the telescope (MB)',
  altitudeDeg: 'altitude of the target (°)',
  gustKmh: 'forecast gusts (km/h)',
  cloudPct: 'forecast cloud (%)',
  minutesOnTarget: 'minutes collected on this target tonight',
  rainAlarm: 'Rain Guard alarm (1 = on)',
} as const;
export type FactName = keyof typeof FACTS;
/** A fact that is not known is absent: a condition on it is then never true. */
export type Facts = Partial<Record<FactName, number>>;

export const RULE_ACTIONS = ['refocus', 'regoto', 'hold', 'skip', 'pause', 'park', 'end', 'transfer', 'notify'] as const;
export type RuleAction = (typeof RULE_ACTIONS)[number];

const Condition = z.object({
  fact: z.enum(Object.keys(FACTS) as [FactName, ...FactName[]]),
  op: z.enum(['<', '<=', '>', '>=']),
  value: z.number().finite(),
});

const RuleSchema = z.object({
  id: z.string().min(1).max(60),
  name: z.string().min(1).max(120),
  enabled: z.boolean().default(true),
  /** every one of them holds */
  when: z.array(Condition).min(1).max(6),
  /** for this many samples in a row */
  samples: z.number().int().min(1).max(60).default(1),
  then: z.enum(RULE_ACTIONS),
  cooldownMin: z.number().min(0).max(1440).default(30),
  /** at most this often per target (0: no limit) */
  maxPerTarget: z.number().int().min(0).max(50).default(0),
  maxPerNight: z.number().int().min(0).max(200).default(0),
});
export type Rule = z.infer<typeof RuleSchema>;

const min = (d: number, lo: number, hi: number) => z.number().min(lo).max(hi).default(d);

export const FOCUS_DRIFT = ['relaxed', 'balanced', 'eager'] as const;
export type FocusDrift = (typeof FOCUS_DRIFT)[number];

/**
 * How hard focus drift is chased. `ready` is for the drift predicted from the temperature; `rule` is
 * what the star-growth rule (id "hfr") is set to when the level is chosen, and it stays editable.
 * From the night of 2026-12-24: an S30 Pro's stars grew 15-20 % over 4.5 h before the balanced level
 * refocused (8 units, ~10 % sharper; eager does it about 1.5 h sooner), while an S50 Pro's refocus after
 * 4 h moved the focuser by 1 unit and gained nothing. Trails alone move a sample's star size by some
 * 10 %, so eager still asks for three samples in a row.
 */
export const DRIFT_LEVELS: Record<FocusDrift, { ready: RefocusReadiness; rule: { risePct: number; samples: number; cooldownMin: number; maxPerTarget: number } }> = {
  relaxed: { ready: { modelShare: 1.5, deltaC: 3, maxMin: 240, minGapMin: 90 }, rule: { risePct: 25, samples: 4, cooldownMin: 90, maxPerTarget: 2 } },
  balanced: { ready: { modelShare: 1, deltaC: 2, maxMin: 120, minGapMin: 0 }, rule: { risePct: 15, samples: 3, cooldownMin: 45, maxPerTarget: 3 } },
  eager: { ready: { modelShare: 0.6, deltaC: 1, maxMin: 60, minGapMin: 45 }, rule: { risePct: 10, samples: 3, cooldownMin: 45, maxPerTarget: 6 } },
};

/** The policy at another level: the star-growth rule gets that level's numbers, when it is still there. */
export function atDriftLevel(p: Policy, level: FocusDrift): Policy {
  const { risePct, ...rule } = DRIFT_LEVELS[level].rule;
  return { ...p, focusDrift: level, rules: p.rules.map((r) => (r.id === 'hfr' ? { ...r, ...rule, when: r.when.map((c) => (c.fact === 'hfrRisePct' ? { ...c, value: risePct } : c)) } : r)) };
}

export const DEFAULT_RULES: Rule[] = [
  { id: 'hfr', name: 'Stars grew while their number held: refocus', enabled: true, when: [{ fact: 'hfrRisePct', op: '>', value: 15 }, { fact: 'starLossPct', op: '<', value: 20 }], samples: 3, then: 'refocus', cooldownMin: 45, maxPerTarget: 3, maxPerNight: 0 },
  { id: 'battery', name: 'Battery getting low', enabled: true, when: [{ fact: 'batteryPct', op: '<', value: 15 }], samples: 1, then: 'notify', cooldownMin: 120, maxPerTarget: 0, maxPerNight: 2 },
  { id: 'storage', name: 'Telescope storage nearly full', enabled: true, when: [{ fact: 'storageFreeMB', op: '<', value: 2048 }], samples: 1, then: 'notify', cooldownMin: 120, maxPerTarget: 0, maxPerNight: 2 },
  { id: 'rain', name: 'Rain Guard alarm', enabled: true, when: [{ fact: 'rainAlarm', op: '>=', value: 1 }], samples: 1, then: 'notify', cooldownMin: 30, maxPerTarget: 0, maxPerNight: 0 },
];

export const PolicySchema = z.object({
  steps: z
    .object({
      wideLook: z.boolean().default(true),
      quality: z.boolean().default(true),
      calibration: z.boolean().default(true),
      transferDuringNight: z.boolean().default(true),
      reboot: z.boolean().default(true),
      shutdownAtEnd: z.boolean().default(false),
      /** beside an agent night: log what the autopilot would do, and send nothing */
      shadow: z.boolean().default(false),
    })
    .prefault({}),
  thresholds: z
    .object({
      sampleMin: min(5, 1, 30),
      /** a sky that hid everything is looked at again after this */
      skyRetryMin: min(8, 5, 30),
      holdMin: min(15, 5, 120),
      batteryStopPct: min(10, 5, 50),
      /** after the owner used the controls, carry on after this long without them; 0: only on Resume */
      takeoverMin: min(30, 0, 240),
    })
    .prefault({}),
  /** how readily a stack is stopped to correct focus drift (DRIFT_LEVELS) */
  focusDrift: z.enum(FOCUS_DRIFT).default('balanced'),
  rules: z.array(RuleSchema).max(40).default(DEFAULT_RULES),
});
export type Policy = z.infer<typeof PolicySchema>;

export const policyFile = () => path.join(config.paths.data, 'autopilot-policy.json');
export const defaultPolicy = (): Policy => PolicySchema.parse({});

/** The saved policy. One that cannot be read falls back to the defaults, and says so: a night must not stop on it. */
export function loadPolicy(file = policyFile()): Policy {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`the autopilot policy cannot be read, the defaults are used: ${errMsg(e)}`);
    return defaultPolicy();
  }
  try {
    return PolicySchema.parse(JSON.parse(raw));
  } catch (e) {
    log.warn(`the autopilot policy is not valid, the defaults are used: ${errMsg(e)}`);
    return defaultPolicy();
  }
}

export function savePolicy(input: unknown, file = policyFile()): Policy {
  const p = PolicySchema.parse(input);
  const ids = p.rules.map((r) => r.id);
  if (new Set(ids).size !== ids.length) throw new Error('two rules have the same id');
  writeFileAtomic(file, JSON.stringify(p, null, 1));
  return p;
}
