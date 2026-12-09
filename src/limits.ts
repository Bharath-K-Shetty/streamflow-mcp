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
}

export function parseLimits(env: NodeJS.ProcessEnv): Limits {
  const maxAmount = env.STREAMFLOW_MAX_AMOUNT?.trim() || undefined;
  if (maxAmount && !/^\d+(\.\d+)?$/.test(maxAmount)) {
    throw new Error(`STREAMFLOW_MAX_AMOUNT must be a plain number like 10000 or 2.5, got "${maxAmount}".`);
  }
  return {
    readOnly: env.STREAMFLOW_READ_ONLY === "true",
    maxAmount,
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
}

/** Converts the human max to raw units, rounding extra decimals down so the cap is never loosened. */
function maxRaw(max: string, decimals: number): BN {
  const [whole, frac = ""] = max.split(".");
  return new BN(whole + frac.slice(0, decimals).padEnd(decimals, "0"));
}

export function describeLimits(limits: Limits) {
  return {
    read_only: limits.readOnly,
    max_amount_per_call: limits.maxAmount ?? null,
    allowed_recipients: limits.allowedRecipients ? [...limits.allowedRecipients] : null,
    allowed_mints: limits.allowedMints ? [...limits.allowedMints] : null,
  };
}
