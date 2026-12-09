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
