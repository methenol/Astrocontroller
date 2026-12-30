import type { FakeDwarf } from './fake-dwarf.js';
import { Cmd } from '../drivers/dwarf/protocol.js';
import { PULSE_DEG, PULSE_MAX_HZ } from '../drivers/dwarf/controller/rotation-odometer.js';

/**
 * The Dwarf mini's mount as fw 1.1.4.19 drives it (2026-11-21): rotation never reports a position
 * (-14520) and refuses run-to; pitch is un-homed after power-on until a reset; a pulse move turns an
 * axis by pulses × 0.009° (direction=true: rotation up, pitch down), replies at once and runs on for
 * pulses / rate; a second pulse move on the same axis while one runs cancels it.
 */
export class FakeMiniMount {
  /** true rotation from power-on, in pulses (+ = direction true) */
  rotationPulses = 0;
  pitch: number;
  pitchHomed = false;
  /** pulse moves sent while one was still running on the same axis */
  overlaps = 0;
  /** true for a rotation move the motor counts but the base does not make (seen 2026-12-28) */
  slips: (deg: number) => boolean = () => false;
  private busyUntil: Record<number, number> = { 1: 0, 2: 0 };
  constructor(fake: FakeDwarf, pitch = 2.5) {
    this.pitch = pitch;
    fake.on(Cmd.STEP_MOTOR_GET_POSITION, (req) => {
      const id = Number(req.data.id);
      if (id === 2 && this.pitchHomed) return { id, code: 0, position: this.pitch };
      return { id, code: -14520 };
    });
    fake.on(Cmd.STEP_MOTOR_RESET, (req) => {
      const id = Number(req.data.id);
      if (id === 1) return { id, code: -14511 };
      this.pitchHomed = true;
      return { id, code: 0 };
    });
    fake.on(Cmd.STEP_MOTOR_RUN_TO, (req) => {
      const id = Number(req.data.id);
      if (id === 1 || !this.pitchHomed) return { id, code: -14520 };
      this.pitch = Number(req.data.endPosition);
      return { id, code: 0 };
    });
    fake.on(Cmd.STEP_MOTOR_RUN_IN_PULSE, (req) => {
      const id = Number(req.data.id);
      const pulses = Number(req.data.pulse);
      const hz = Math.min(Number(req.data.frequency), PULSE_MAX_HZ);
      const now = Date.now();
      if (now < this.busyUntil[id] - 30) this.overlaps++;
      this.busyUntil[id] = now + (pulses / hz) * 1000;
      const sign = req.data.direction ? 1 : -1;
      if (id === 1) this.rotationPulses += this.slips(sign * pulses * PULSE_DEG) ? 0 : sign * pulses;
      else this.pitch = Math.round((this.pitch - sign * pulses * PULSE_DEG) * 1e6) / 1e6;
      return { id };
    });
  }
  get rotationDeg(): number {
    return Math.round(this.rotationPulses * PULSE_DEG * 1000) / 1000;
  }
}
