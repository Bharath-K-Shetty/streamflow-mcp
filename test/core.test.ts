import { test } from "node:test";
import assert from "node:assert/strict";
import BN from "bn.js";
import { Keypair } from "@solana/web3.js";
import { fromRaw, parseDuration, parseTime, toRaw } from "../src/units.js";
import { buildSchedule } from "../src/schedule.js";
import { buildTree, leafHash, verifyProof } from "../src/merkle.js";

test("toRaw/fromRaw convert without floating point error", () => {
  assert.equal(toRaw("1.5", 6).toString(), "1500000");
  assert.equal(toRaw("0.1", 9).toString(), "100000000");
  assert.equal(toRaw("1000", 0).toString(), "1000");
  assert.equal(fromRaw(new BN("1500000"), 6), "1.5");
  assert.equal(fromRaw(new BN("100000000"), 9), "0.1");
  assert.equal(fromRaw(new BN("7"), 9), "0.000000007");
  assert.throws(() => toRaw("1.1234567", 6), /decimal places/);
  assert.throws(() => toRaw("-1", 6), /Invalid/);
  assert.throws(() => toRaw("1e9", 6), /Invalid/);
});

test("parseDuration reads human durations", () => {
  assert.equal(parseDuration("90 days"), 90 * 86400);
  assert.equal(parseDuration("12 months"), 12 * 30 * 86400);
  assert.equal(parseDuration("1y"), 365 * 86400);
  assert.equal(parseDuration("3600"), 3600);
  assert.throws(() => parseDuration("soon"), /Could not read/);
  assert.throws(() => parseDuration("5 fortnights"), /Unknown time unit/);
});

test("parseTime reads now, ISO and unix", () => {
  assert.equal(parseTime("now", 100), 100);
  assert.equal(parseTime(undefined, 100), 100);
  assert.equal(parseTime("2027-01-01T00:00:00Z"), 1798761600);
  assert.equal(parseTime("1798761600"), 1798761600);
  assert.throws(() => parseTime("tomorrow-ish"), /Could not read/);
});

test("schedule: 12 months with 3 month cliff releases 25% at cliff and finishes on time", () => {
  const total = new BN(1_200_000);
  const day = 86400;
  const s = buildSchedule({ total, startTs: 0, durationSec: 360 * day, cliffSec: 90 * day });
  assert.equal(s.start, 90 * day);
  assert.equal(s.cliff, 90 * day);
  assert.equal(s.cliffAmount.toString(), "300000");
  assert.equal(s.period, day);
  // 900k over 270 daily periods
  assert.equal(s.amountPerPeriod.toString(), "3334");
  assert.ok(s.end <= 360 * day, "must not finish later than requested");
  // cliff + periods * rate covers the deposit
  const periods = (s.end - s.cliff) / s.period;
  assert.ok(s.cliffAmount.add(s.amountPerPeriod.muln(periods)).gte(total));
});

test("schedule: no cliff, linear", () => {
  const s = buildSchedule({ total: new BN(1000), startTs: 50, durationSec: 10, periodSec: 1 });
  assert.equal(s.cliffAmount.toString(), "0");
  assert.equal(s.amountPerPeriod.toString(), "100");
  assert.equal(s.end, 60);
});

test("schedule: cliff equal to duration becomes an all-at-once unlock", () => {
  const s = buildSchedule({ total: new BN(1000), startTs: 0, durationSec: 100, cliffSec: 100 });
  assert.equal(s.cliffAmount.toString(), "999");
  assert.equal(s.amountPerPeriod.toString(), "1");
});

test("schedule rejects bad input", () => {
  assert.throws(() => buildSchedule({ total: new BN(1000), startTs: 0, durationSec: 100, cliffSec: 200 }), /Cliff/);
  assert.throws(() => buildSchedule({ total: new BN(1000), startTs: 0, durationSec: 100, periodSec: 500 }), /period/);
  assert.throws(() => buildSchedule({ total: new BN(1000), startTs: 0, durationSec: 100, cliffSec: 10, cliffAmount: new BN(1000) }), /less than the total/);
});

test("merkle: every proof verifies, for odd and even sizes", () => {
  for (const n of [1, 2, 3, 7, 8, 33]) {
    const entries = Array.from({ length: n }, (_, i) => ({
      claimant: Keypair.generate().publicKey,
      amountUnlocked: new BN(i + 1),
      amountLocked: new BN(i % 2),
    }));
    const tree = buildTree(entries);
    entries.forEach((e, i) => {
      assert.ok(verifyProof(tree.proofs[i], tree.root, leafHash(e)), `n=${n} i=${i}`);
    });
  }
});

test("merkle: a changed amount fails verification", () => {
  const entries = [0, 1, 2].map(() => ({ claimant: Keypair.generate().publicKey, amountUnlocked: new BN(10), amountLocked: new BN(0) }));
  const tree = buildTree(entries);
  const forged = { ...entries[0], amountUnlocked: new BN(11) };
  assert.equal(verifyProof(tree.proofs[0], tree.root, leafHash(forged)), false);
});

test("merkle: duplicates are rejected", () => {
  const k = Keypair.generate().publicKey;
  assert.throws(
    () => buildTree([{ claimant: k, amountUnlocked: new BN(1), amountLocked: new BN(0) }, { claimant: k, amountUnlocked: new BN(2), amountLocked: new BN(0) }]),
    /Duplicate/,
  );
});

test("config: devnet by default, mainnet needs an explicit opt-in", async () => {
  const { loadConfig } = await import("../src/config.js");
  assert.equal(loadConfig({}).cluster, "devnet");
  assert.throws(() => loadConfig({ STREAMFLOW_CLUSTER: "mainnet" }), /Mainnet is disabled/);
  assert.equal(loadConfig({ STREAMFLOW_CLUSTER: "mainnet", STREAMFLOW_ALLOW_MAINNET: "true" }).cluster, "mainnet");
  assert.throws(() => loadConfig({ STREAMFLOW_CLUSTER: "testnet" }), /Unknown STREAMFLOW_CLUSTER/);
});

test("resolveStart: now gets a buffer, past times are rejected", async () => {
  const { resolveStart, START_BUFFER_SEC } = await import("../src/units.js");
  assert.equal(resolveStart("now", 1000), 1000 + START_BUFFER_SEC);
  assert.equal(resolveStart(undefined, 1000), 1000 + START_BUFFER_SEC);
  assert.throws(() => resolveStart("500", 1000), /in the past/);
  assert.equal(resolveStart("5000", 1000), 5000);
});
