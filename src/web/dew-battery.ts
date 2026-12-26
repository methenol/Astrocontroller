/**
 * The dew heater's battery guard: the heater may run only at a power that leaves the telescope
 * above DEW_BATTERY_FLOOR_PCT at the end of the night.
 *
 * It goes by the battery percentage alone, never by the charging flag: a Starfront scope reports
 * itself plugged in and charging while its Ethernet adapter gives back less than the heater draws
 * (2026-12-03: 80% → 19% overnight), a scope on an external pack reports plugged in while the pack
 * runs down, and one on its own battery reports discharging. The drain rate is the least-squares
 * slope of the percentage over the last hour; from it and the heater's estimated share comes a
 * projection to the end of the night, with the heater on only for the hours the forecast gives a
 * dew risk. A battery at DEW_BATTERY_CUTOFF_PCT or under turns the heater off whatever the
 * projection: a Seestar that runs flat at Starfront waits for the staff to power it back on.
 */

/** The battery the night must end above (%). */
export const DEW_BATTERY_FLOOR_PCT = 10;
/** At or under this (%) the heater stays off, whatever the projection says. */
export const DEW_BATTERY_CUTOFF_PCT = 15;
/**
 * What the heater costs at full power (90%), in battery % per hour: the S30 Pro on Starfront's
 * Ethernet adapter, 2026-12-03, lost 80% → 25% in 10.3 h with it on. Scaled by the power.
 */
export const DEW_HEATER_COST_PCT_H = 5.5;
export const DEW_POWER_FULL = 90;
const WINDOW_MS = 60 * 60e3;
const MIN_SPAN_MS = 20 * 60e3;
const KEEP_MS = 3 * 3600e3;
const SAMPLE_MS = 60e3;

export const heaterCost = (power: number) => (DEW_HEATER_COST_PCT_H * power) / DEW_POWER_FULL;

interface Sample {
  t: number;
  pct: number;
  /** the heater power while it was taken (0: off) */
  power: number;
}

export interface Drain {
  /** battery lost per hour (negative: gaining) */
  pctPerH: number;
  /** the heater's mean power over the window */
  power: number;
}

/** The battery percentage over the last few hours, and its drain rate. */
export class BatteryTrend {
  private samples: Sample[] = [];

  add(t: number, pct: number, power: number): void {
    const last = this.samples.at(-1);
    if (last && t - last.t < SAMPLE_MS && last.pct === pct) return;
    this.samples.push({ t, pct, power });
    while (this.samples.length && this.samples[0]!.t < t - KEEP_MS) this.samples.shift();
  }

  /** the drain over the last hour: null with too little of it to say (under 20 min, or under 3 samples) */
  drain(now: number): Drain | null {
    const s = this.samples.filter((x) => x.t >= now - WINDOW_MS);
    if (s.length < 3 || s.at(-1)!.t - s[0]!.t < MIN_SPAN_MS) return null;
    const n = s.length;
    const mt = s.reduce((a, x) => a + x.t, 0) / n;
    const mp = s.reduce((a, x) => a + x.pct, 0) / n;
    let num = 0;
    let den = 0;
    for (const x of s) {
      num += (x.t - mt) * (x.pct - mp);
      den += (x.t - mt) ** 2;
    }
    const slopePerMs = den ? num / den : 0;
    return { pctPerH: -slopePerMs * 3600e3, power: s.reduce((a, x) => a + x.power, 0) / n };
  }

  clear(): void {
    this.samples = [];
  }
}

export interface BudgetInput {
  /** the battery now (%), null: the telescope does not say */
  battery: number | null;
  drain: Drain | null;
  /** the heater powers the telescope can run, highest first ([90] for a heater that is only on or off) */
  levels: number[];
  /** the power the dew need asks for (0: off); one the heater cannot run counts as its next level up */
  want: number;
  /** hours to the end of the night */
  hoursLeft: number;
  /** of those, the hours the forecast gives a dew risk (the heater's hours) */
  heaterHours: number;
}

export interface Budget {
  /** the power allowed (one of the levels, no higher than the one wanted; 0: off) */
  power: number;
  /** why it is less than wanted, null when it is not */
  reason: string | null;
  /** the battery projected at the end of the night with that power */
  projected: number | null;
}

const r0 = (x: number) => Math.round(x);
const r1 = (x: number) => Math.round(x * 10) / 10;

/** The highest power, up to the one wanted, that keeps the projected battery at the end of the night above the floor. */
export function batteryBudget(b: BudgetInput): Budget {
  if (b.battery == null || b.want <= 0) return { power: Math.max(0, b.want), reason: null, projected: null };
  if (b.battery <= DEW_BATTERY_CUTOFF_PCT) return { power: 0, reason: `battery ${b.battery}%: at ${DEW_BATTERY_CUTOFF_PCT}% or under the heater stays off so the scope lasts the night`, projected: null };
  // the lowest level that gives the power wanted: an on/off heater asked for 50% runs at its only one. Taking the
  // levels at or under the 50% instead left it none, and it was held off with a full battery (both Dwarfs, 2026-12-25)
  const want = b.levels.filter((l) => l >= b.want).at(-1) ?? b.levels[0] ?? b.want;
  // the telescope's own drain without the heater: the measured one less the heater's estimated share
  const base = b.drain ? b.drain.pctPerH - heaterCost(b.drain.power) : 0;
  const project = (p: number) => b.battery! - base * b.hoursLeft - heaterCost(p) * Math.min(b.heaterHours, b.hoursLeft);
  const rate = b.drain ? `, ${b.drain.pctPerH >= 0 ? 'losing' : 'gaining'} ${r1(Math.abs(b.drain.pctPerH))}%/h` : '';
  const ctx = `battery ${b.battery}%${rate}, ${r1(b.hoursLeft)} h of night left`;
  for (const p of b.levels.filter((l) => l <= want)) {
    const end = project(p);
    if (end >= DEW_BATTERY_FLOOR_PCT) return { power: p, reason: p === want ? null : `${ctx}: held to ${p}% to end the night above ${DEW_BATTERY_FLOOR_PCT}% (about ${r0(end)}%)`, projected: end };
  }
  return { power: 0, reason: `${ctx}: off, the heater would take it under ${DEW_BATTERY_FLOOR_PCT}% by the end of the night (about ${r0(project(b.levels.at(-1) ?? want))}% at its lowest power)`, projected: project(0) };
}
