import { test } from "node:test";
import assert from "node:assert/strict";
import BN from "bn.js";
import { enforceLimits, parseLimits } from "../src/limits.js";
import { loadConfig } from "../src/config.js";

const A = "5Jucu1PHYPQM11jvZPnbHfsgFo44p8RFa59RyrPnguE1";
const B = "7n2giyYFxGjB4r14wLgpUyNUmkHX7uJTcBjz77bgbsYh";
const MINT = "Bt4iCLQEewgbuPB7DLC4J2CbMu9LWZChC683NVZK5Gk2";
const OTHER_MINT = "So11111111111111111111111111111111111111112";

test("limits: nothing set means nothing is blocked", () => {
  const limits = parseLimits({});
  enforceLimits(limits, { action: "create_vesting", mint: MINT, recipients: [A], totalRaw: new BN("999999999999"), decimals: 6 });
});

test("limits: max amount blocks totals above the cap, allows the cap itself", () => {
  const limits = parseLimits({ STREAMFLOW_MAX_AMOUNT: "10000" });
  enforceLimits(limits, { action: "create_vesting", totalRaw: new BN("10000000000"), decimals: 6 });
  assert.throws(
    () => enforceLimits(limits, { action: "create_vesting", totalRaw: new BN("10000000001"), decimals: 6 }),
    /above STREAMFLOW_MAX_AMOUNT=10000/,
  );
});

test("limits: extra decimals in the cap round down, never loosening it", () => {
  const limits = parseLimits({ STREAMFLOW_MAX_AMOUNT: "1.999" });
  assert.throws(() => enforceLimits(limits, { action: "x", totalRaw: new BN("2"), decimals: 0 }), /Blocked/);
  enforceLimits(limits, { action: "x", totalRaw: new BN("1"), decimals: 0 });
});

test("limits: recipient allowlist blocks strangers but always allows the signer", () => {
  const limits = parseLimits({ STREAMFLOW_ALLOWED_RECIPIENTS: ` ${A} ` });
  enforceLimits(limits, { action: "create_vesting", recipients: [A] });
  enforceLimits(limits, { action: "create_token_lock", recipients: [B], self: B });
  assert.throws(() => enforceLimits(limits, { action: "create_vesting", recipients: [A, B] }), /1 recipient\(s\) not in STREAMFLOW_ALLOWED_RECIPIENTS/);
});

test("limits: mint allowlist", () => {
  const limits = parseLimits({ STREAMFLOW_ALLOWED_MINTS: MINT });
  enforceLimits(limits, { action: "create_airdrop", mint: MINT });
  assert.throws(() => enforceLimits(limits, { action: "create_airdrop", mint: OTHER_MINT }), /not in STREAMFLOW_ALLOWED_MINTS/);
});

test("limits: read-only blocks every write", () => {
  const limits = parseLimits({ STREAMFLOW_READ_ONLY: "true" });
  assert.throws(() => enforceLimits(limits, { action: "withdraw_stream" }), /STREAMFLOW_READ_ONLY/);
});

test("limits: bad env values fail at startup, not silently", () => {
  assert.throws(() => parseLimits({ STREAMFLOW_MAX_AMOUNT: "10k" }), /plain number/);
  assert.throws(() => parseLimits({ STREAMFLOW_ALLOWED_RECIPIENTS: "notanaddress" }), /invalid Solana address/);
  assert.throws(() => loadConfig({ STREAMFLOW_MAX_AMOUNT: "-5" }), /plain number/);
});

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSpend } from "../src/limits.js";

function dailyLimits(max: string) {
  const ledger = join(mkdtempSync(join(tmpdir(), "sfmcp-")), "spend-ledger.json");
  return { limits: parseLimits({ STREAMFLOW_MAX_DAILY: max }, ledger), ledger };
}
const spend = (n: string) => ({ action: "create_vesting", mint: MINT, totalRaw: new BN(n), decimals: 0 });

test("daily cap: many small calls cannot add up past it", async () => {
  const { limits } = dailyLimits("100");
  for (let i = 0; i < 4; i++) await withSpend(limits, spend("25"), async () => "ok");
  await assert.rejects(withSpend(limits, spend("1"), async () => "ok"), /already sent in the last 24 hours.*leaves 0/);
  // A different mint has its own budget.
  await withSpend(limits, { ...spend("50"), mint: OTHER_MINT }, async () => "ok");
});

test("daily cap: parallel calls cannot both slip under it", async () => {
  const { limits } = dailyLimits("100");
  const results = await Promise.allSettled([
    withSpend(limits, spend("60"), () => new Promise((r) => setTimeout(() => r("a"), 20))),
    withSpend(limits, spend("60"), () => new Promise((r) => setTimeout(() => r("b"), 20))),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
});

test("daily cap: failed simulation is refunded, unknown failures still count", async () => {
  const { limits } = dailyLimits("100");
  await assert.rejects(withSpend(limits, spend("80"), async () => { throw new Error("Simulation failed: custom program error"); }));
  await withSpend(limits, spend("80"), async () => "ok");
  const { limits: l2 } = dailyLimits("100");
  await assert.rejects(withSpend(l2, spend("80"), async () => { throw new Error("block height exceeded"); }));
  await assert.rejects(withSpend(l2, spend("80"), async () => "ok"), /Blocked/);
});

test("daily cap: entries older than 24 hours no longer count, a corrupt ledger blocks", async () => {
  const { limits, ledger } = dailyLimits("100");
  writeFileSync(ledger, JSON.stringify([{ id: "x", ts: Date.now() - 25 * 3600 * 1000, mint: MINT, raw: "100", action: "old" }]));
  await withSpend(limits, spend("100"), async () => "ok");
  assert.equal(JSON.parse(readFileSync(ledger, "utf8")).length, 1);
  writeFileSync(ledger, "{not json");
  await assert.rejects(withSpend(limits, spend("1"), async () => "ok"), /refusing to send/);
});
