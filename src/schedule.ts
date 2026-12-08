import BN from "bn.js";

export interface ScheduleInput {
  /** Total amount in raw base units. */
  total: BN;
  /** Unix seconds when vesting begins (the clock for the cliff starts here). */
  startTs: number;
  /** Total vesting length in seconds, cliff included. */
  durationSec: number;
  /** Seconds after start before anything unlocks. Default 0. */
  cliffSec?: number;
  /** Raw amount released at the cliff. Default: proportional to cliff length. */
  cliffAmount?: BN;
  /** Seconds between unlocks after the cliff. Default: 1 day, or 1 second for schedules shorter than a day. */
  periodSec?: number;
}

/** The fields Streamflow's create call needs, derived from a plain-English schedule. */
export interface StreamflowSchedule {
  start: number;
  cliff: number;
  cliffAmount: BN;
  amountPerPeriod: BN;
  period: number;
  /** Unix seconds when everything has unlocked. */
  end: number;
}

/**
 * Maps "X tokens over D, with a C cliff, unlocking every P" onto Streamflow's
 * model, where a stream starts at the cliff timestamp, releases cliffAmount
 * there, then releases amountPerPeriod every period until the deposit is gone.
 */
export function buildSchedule(input: ScheduleInput): StreamflowSchedule {
  const { total, startTs, durationSec } = input;
  const cliffSec = input.cliffSec ?? 0;

  if (total.lten(1)) throw new Error("Amount must be more than 1 base unit.");
  if (durationSec <= 0) throw new Error("Duration must be longer than 0.");
  if (cliffSec < 0 || cliffSec > durationSec) throw new Error("Cliff must be between 0 and the total duration.");

  const cliffTs = startTs + cliffSec;

  // Everything unlocks at once: Streamflow's token-lock shape.
  if (cliffSec === durationSec) {
    return { start: cliffTs, cliff: cliffTs, cliffAmount: total.subn(1), amountPerPeriod: new BN(1), period: 1, end: cliffTs + 1 };
  }

  const cliffAmount = input.cliffAmount ?? (cliffSec === 0 ? new BN(0) : total.muln(cliffSec).divn(durationSec));
  if (cliffAmount.gte(total)) throw new Error("Cliff amount must be less than the total amount.");

  const linearSec = durationSec - cliffSec;
  const periodSec = input.periodSec ?? (linearSec >= 86400 ? 86400 : 1);
  if (periodSec < 1) throw new Error("Unlock period must be at least 1 second.");
  if (periodSec > linearSec) throw new Error("Unlock period is longer than the time left after the cliff.");

  const periods = Math.floor(linearSec / periodSec);
  const remaining = total.sub(cliffAmount);
  // Round up so the schedule finishes on time; the last period releases whatever is left.
  const amountPerPeriod = remaining.addn(periods - 1).divn(periods);
  const periodsNeeded = remaining.add(amountPerPeriod).subn(1).div(amountPerPeriod).toNumber();

  return {
    start: cliffTs,
    cliff: cliffTs,
    cliffAmount,
    amountPerPeriod,
    period: periodSec,
    end: cliffTs + periodsNeeded * periodSec,
  };
}
