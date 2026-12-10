/**
 * Devnet run of every staking tool through the real MCP server over stdio:
 * create pool, add + fund rewards, stake with a short lock, wait, check rewards, claim, unstake.
 * Uses the same .devnet wallet and mint as devnet-e2e.ts.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(import.meta.dirname, "..");
const mint = readFileSync(resolve(root, ".devnet/mint.txt"), "utf8").trim();

const client = new Client({ name: "staking-e2e", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: "npx",
    args: ["tsx", resolve(root, "src/index.ts")],
    env: {
      ...(process.env as Record<string, string>),
      STREAMFLOW_KEYPAIR: resolve(root, ".devnet/sender.json"),
      STREAMFLOW_DATA_DIR: mkdtempSync(resolve(tmpdir(), "sfmcp-staking-")),
    },
  }),
);

let failed = 0;
async function call(name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content[0]?.text ?? "";
  if (r.isError) return { error: true, text, data: {} as Record<string, any> };
  return { error: false, text, data: JSON.parse(text) as Record<string, any> };
}
function check(label: string, ok: boolean, detail: string) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n      ${detail}`}`);
  if (!ok) failed++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let r = await call("create_stake_pool", { mint, min_lock: "0", max_lock: "10 min", max_multiplier: 2 });
check("create_stake_pool previews", r.data.status === "preview", r.text);
r = await call("create_stake_pool", { mint, min_lock: "0", max_lock: "10 min", max_multiplier: 2, confirm: true });
check("create_stake_pool creates", r.data.status === "created", r.text);
const pool = r.data.stake_pool;

r = await call("add_reward_pool", { stake_pool: pool, reward_mint: mint, reward_rate: "0.01", period: "10s", confirm: true });
check("add_reward_pool creates", r.data.status === "created", r.text);
const rewardPool = r.data.reward_pool;

r = await call("fund_reward_pool", { reward_pool: rewardPool, amount: "1000" });
check("fund_reward_pool previews with fee", r.data.status === "preview" && typeof r.data.streamflow_fee === "string", r.text);
r = await call("fund_reward_pool", { reward_pool: rewardPool, amount: "1000", confirm: true });
check("fund_reward_pool funds", r.data.status === "funded", r.text);

r = await call("stake", { stake_pool: pool, amount: "100", lock: "20 min" });
check("stake rejects a lock above the pool max", r.error && r.text.includes("between"), r.text);
r = await call("stake", { stake_pool: pool, amount: "100", lock: "1 min" });
check("stake previews with multiplier", r.data.status === "preview" && /x$/.test(r.data.reward_multiplier), r.text);
r = await call("stake", { stake_pool: pool, amount: "100", lock: "1 min", confirm: true });
check("stake sends", r.data.status === "staked", r.text);
const entry = r.data.stake_entry;

// A second pool with an unstake waiting period, staked now so both locks end together.
r = await call("create_stake_pool", { mint, min_lock: "0", max_lock: "10 min", unstake_waiting_period: "20s", confirm: true });
check("create_stake_pool with a waiting period", r.data.status === "created" && r.data.unstake_waiting_period === "20 s", r.text);
const coolPool = r.data.stake_pool;
r = await call("stake", { stake_pool: coolPool, amount: "10", lock: "1 min", confirm: true });
check("stake into the waiting-period pool", r.data.status === "staked", r.text);
const coolEntry = r.data.stake_entry;

r = await call("unstake", { stake_entry: entry, confirm: true });
check("unstake is refused while locked", r.error && r.text.includes("Still locked"), r.text);

r = await call("get_stake_pool", { id: pool });
check("get_stake_pool shows 100 staked and 1 reward pool", r.data.total_staked === "100" && r.data.reward_pools?.length === 1, r.text);
r = await call("find_stake_pools", { mint, creator: r.data.creator });
check("find_stake_pools finds it", r.data.pools?.some((p: { id: string }) => p.id === pool), r.text);

console.log("      waiting 75s for the lock to end and rewards to accrue...");
await sleep(75_000);

r = await call("list_stakes", { stake_pool: pool });
const s = r.data.stakes?.[0];
check("list_stakes shows the stake unlocked with rewards", s?.status?.startsWith("unlocked") && Number(s?.rewards?.[0]?.claimable) > 0, r.text);

r = await call("claim_staking_rewards", { stake_entry: entry, confirm: true });
check("claim_staking_rewards claims", r.data.status === "claimed", r.text);

r = await call("unstake", { stake_entry: entry, confirm: true });
check("unstake returns the tokens", r.data.status === "unstaked", r.text);

r = await call("unstake", { stake_entry: coolEntry, confirm: true });
check("waiting-period pool: first unstake requests it", r.data.status === "unstake_requested", r.text);
r = await call("unstake", { stake_entry: coolEntry, confirm: true });
check("waiting-period pool: unstaking again too early is refused", r.error && r.text.includes("waiting period ends"), r.text);
console.log("      waiting 25s for the unstake waiting period...");
await sleep(25_000);
r = await call("unstake", { stake_entry: coolEntry, confirm: true });
check("waiting-period pool: unstake completes after the wait", r.data.status === "unstaked", r.text);

await client.close();
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
