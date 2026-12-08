import BN from "bn.js";

const UNIT_SECONDS: Record<string, number> = {
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
  d: 86400, day: 86400, days: 86400,
  w: 604800, wk: 604800, week: 604800, weeks: 604800,
  mo: 2592000, month: 2592000, months: 2592000,
  y: 31536000, yr: 31536000, year: 31536000, years: 31536000,
};

/**
 * Parses a human duration such as "12 months", "90d", "1 week" or a plain
 * number of seconds. A month is 30 days and a year is 365 days.
 */
export function parseDuration(input: string | number): number {
  if (typeof input === "number") return assertWhole(input, input);
  const text = input.trim().toLowerCase();
  if (/^\d+$/.test(text)) return Number(text);
  const match = text.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/);
  if (!match) throw new Error(`Could not read duration "${input}". Use forms like "30 days", "12 months" or seconds.`);
  const unit = UNIT_SECONDS[match[2]];
  if (!unit) throw new Error(`Unknown time unit "${match[2]}" in "${input}".`);
  return assertWhole(Math.round(Number(match[1]) * unit), input);
}

/** Parses "now", an ISO date/time, or unix seconds. Returns unix seconds. */
export function parseTime(input: string | number | undefined, nowSec = Math.floor(Date.now() / 1000)): number {
  if (input === undefined || input === "" || input === "now") return nowSec;
  if (typeof input === "number" || /^\d+$/.test(input)) return Number(input);
  const ms = Date.parse(input);
  if (Number.isNaN(ms)) throw new Error(`Could not read time "${input}". Use "now", an ISO date like 2027-01-31T00:00:00Z, or unix seconds.`);
  return Math.floor(ms / 1000);
}

/**
 * Seconds added to "now" so a start time is still in the future when the
 * transaction lands. Streamflow's programs reject timestamps in the past.
 */
export const START_BUFFER_SEC = 60;

/** Resolves a start time for a new contract: "now" means a minute from now; past times are rejected. */
export function resolveStart(input: string | number | undefined, nowSec = Math.floor(Date.now() / 1000)): number {
  if (input === undefined || input === "" || input === "now") return nowSec + START_BUFFER_SEC;
  const ts = parseTime(input, nowSec);
  if (ts < nowSec + 10) throw new Error(`Start time ${new Date(ts * 1000).toISOString()} is in the past. Use "now" or a future time.`);
  return ts;
}

function assertWhole(seconds: number, original: unknown): number {
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`Invalid duration "${String(original)}".`);
  return Math.round(seconds);
}

/** Converts a human token amount ("1.5") to raw base units without floating point error. */
export function toRaw(amount: string | number, decimals: number): BN {
  const text = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`Invalid token amount "${amount}".`);
  const [whole, frac = ""] = text.split(".");
  if (frac.length > decimals) throw new Error(`Amount "${amount}" has more than ${decimals} decimal places for this token.`);
  return new BN(whole + frac.padEnd(decimals, "0"));
}

/** Converts raw base units to a human token amount string. */
export function fromRaw(raw: BN | string | number, decimals: number): string {
  const s = new BN(raw.toString()).toString().padStart(decimals + 1, "0");
  if (decimals === 0) return s;
  const whole = s.slice(0, -decimals);
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

export function isoTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}
