import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";
import { fromRaw } from "./units.js";

/**
 * Spending limits set by the operator through environment variables.
 * They are enforced inside the server, so an agent (or a prompt injection
 * reaching it) cannot change or skip them: confirm: true does not bypass them.
 */
export interface Limits {
  readOnly: boolean;
  /** Max tokens moved by one tool call, in whole-token units (e.g. "10000"). Batch and airdrop totals count as one call. */
  maxAmount?: string;
  allowedRecipients?: Set<string>;
  allowedMints?: Set<string>;
  /** Max tokens of any one mint sent in a rolling 24 hours, across all calls. Stops many small calls adding up. */
  maxDaily?: string;
  /** Where sends are recorded for the daily cap. */
  ledgerPath?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function parseAmountEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim() || undefined;
  if (value && !/^\d+(\.\d+)?$/.test(value)) {
    throw new Error(`${name} must be a plain number like 10000 or 2.5, got "${value}".`);
  }
  return value;
}

export function parseLimits(env: NodeJS.ProcessEnv, ledgerPath?: string): Limits {
  return {
    readOnly: env.STREAMFLOW_READ_ONLY === "true",
    maxAmount: parseAmountEnv(env, "STREAMFLOW_MAX_AMOUNT"),
    maxDaily: parseAmountEnv(env, "STREAMFLOW_MAX_DAILY"),
    ledgerPath,
    allowedRecipients: parseAddressList(env.STREAMFLOW_ALLOWED_RECIPIENTS, "STREAMFLOW_ALLOWED_RECIPIENTS"),
    allowedMints: parseAddressList(env.STREAMFLOW_ALLOWED_MINTS, "STREAMFLOW_ALLOWED_MINTS"),
  };
}

function parseAddressList(raw: string | undefined, name: string): Set<string> | undefined {
  if (!raw?.trim()) return undefined;
  const out = new Set<string>();
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    try {
      out.add(new PublicKey(part).toBase58());
    } catch {
      throw new Error(`${name} contains an invalid Solana address: "${part}".`);
    }
  }
  return out;
}

export interface LimitCheck {
  action: string;
  mint?: string;
  recipients?: string[];
  /** Total raw amount this call moves out of the wallet. */
  totalRaw?: BN;
  decimals?: number;
  /** The signing wallet. Sending to yourself is always allowed by the recipient allowlist. */
  self?: string;
}

/** Throws if the call breaks an operator limit. Call it before previewing, so blocked calls never reach signing. */
export function enforceLimits(limits: Limits, check: LimitCheck): void {
  if (limits.readOnly) {
    throw new Error(`Blocked: ${check.action} is disabled because STREAMFLOW_READ_ONLY=true.`);
  }
  if (check.mint && limits.allowedMints && !limits.allowedMints.has(check.mint)) {
    throw new Error(`Blocked: mint ${check.mint} is not in STREAMFLOW_ALLOWED_MINTS.`);
  }
  if (check.recipients && limits.allowedRecipients) {
    const bad = check.recipients.filter((r) => r !== check.self && !limits.allowedRecipients!.has(r));
    if (bad.length) {
      const shown = bad.slice(0, 5).join(", ") + (bad.length > 5 ? ` and ${bad.length - 5} more` : "");
      throw new Error(`Blocked: ${bad.length} recipient(s) not in STREAMFLOW_ALLOWED_RECIPIENTS: ${shown}.`);
    }
  }
  if (limits.maxAmount && check.totalRaw && check.decimals !== undefined) {
    const max = maxRaw(limits.maxAmount, check.decimals);
    if (check.totalRaw.gt(max)) {
      throw new Error(
        `Blocked: this call moves ${fromRaw(check.totalRaw, check.decimals)} tokens, above STREAMFLOW_MAX_AMOUNT=${limits.maxAmount}.`,
      );
    }
  }
  checkDaily(limits, check);
}

/** Converts the human max to raw units, rounding extra decimals down so the cap is never loosened. */
function maxRaw(max: string, decimals: number): BN {
  const [whole, frac = ""] = max.split(".");
  return new BN(whole + frac.slice(0, decimals).padEnd(decimals, "0"));
}

interface LedgerEntry {
  id: string;
  ts: number;
  mint: string;
  raw: string;
  action: string;
}

function readLedger(path: string): LedgerEntry[] {
  try {
    const entries = JSON.parse(readFileSync(path, "utf8")) as LedgerEntry[];
    return Array.isArray(entries) ? entries : [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    // A corrupted ledger must not silently reset the cap to zero spent.
    throw new Error(`Could not read the spend ledger at ${path}; refusing to send. (${(err as Error).message})`);
  }
}

function writeLedger(path: string, entries: LedgerEntry[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(entries, null, 2));
  renameSync(tmp, path);
}

function spentToday(entries: LedgerEntry[], mint: string, now: number): BN {
  return entries.filter((e) => e.mint === mint && now - e.ts < DAY_MS).reduce((sum, e) => sum.add(new BN(e.raw)), new BN(0));
}

function checkDaily(limits: Limits, check: LimitCheck): void {
  if (!limits.maxDaily || !limits.ledgerPath || !check.mint || !check.totalRaw || check.decimals === undefined) return;
  const spent = spentToday(readLedger(limits.ledgerPath), check.mint, Date.now());
  const cap = maxRaw(limits.maxDaily, check.decimals);
  if (spent.add(check.totalRaw).gt(cap)) {
    const left = cap.gt(spent) ? cap.sub(spent) : new BN(0);
    throw new Error(
      `Blocked: this call moves ${fromRaw(check.totalRaw, check.decimals)} tokens, but ${fromRaw(spent, check.decimals)} of this mint were already sent in the last 24 hours. ` +
        `STREAMFLOW_MAX_DAILY=${limits.maxDaily} leaves ${fromRaw(left, check.decimals)}.`,
    );
  }
}

/**
 * Runs a send under the limits. Re-checks everything right before signing and records the amount
 * in the ledger first, so parallel calls cannot both slip under the daily cap. Only sends that were
 * clearly rejected before reaching the chain (failed simulation) are removed again; any other error
 * keeps the entry, because the transaction may have landed. Over-counting is the safe side.
 */
export async function withSpend<T>(limits: Limits, check: LimitCheck, send: () => Promise<T>): Promise<T> {
  enforceLimits(limits, check);
  if (!limits.maxDaily || !limits.ledgerPath || !check.mint || !check.totalRaw) return send();
  const path = limits.ledgerPath;
  const now = Date.now();
  const entry: LedgerEntry = { id: randomUUID(), ts: now, mint: check.mint, raw: check.totalRaw.toString(), action: check.action };
  writeLedger(path, [...readLedger(path).filter((e) => now - e.ts < DAY_MS), entry]);
  try {
    return await send();
  } catch (err) {
    if (rejectedBeforeSend(err)) writeLedger(path, readLedger(path).filter((e) => e.id !== entry.id));
    throw err;
  }
}

function rejectedBeforeSend(err: unknown): boolean {
  const e = err as { message?: string; contractErrorCode?: string };
  return /simulation failed/i.test(e?.message ?? "") || Boolean(e?.contractErrorCode);
}

export function describeLimits(limits: Limits) {
  return {
    read_only: limits.readOnly,
    max_amount_per_call: limits.maxAmount ?? null,
    max_per_mint_per_24h: limits.maxDaily ?? null,
    allowed_recipients: limits.allowedRecipients ? [...limits.allowedRecipients] : null,
    allowed_mints: limits.allowedMints ? [...limits.allowedMints] : null,
  };
}
