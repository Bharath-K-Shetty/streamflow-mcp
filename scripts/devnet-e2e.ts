/**
 * End-to-end test on Solana devnet. Starts the real MCP server over stdio
 * (once as the sender, once as the recipient) and calls every tool the way an
 * AI client would.
 *
 * Needs: .devnet/sender.json and .devnet/recipient.json funded with devnet
 * SOL, and .devnet/mint.txt holding a mint the sender has tokens of.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Keypair } from "@solana/web3.js";

const root = resolve(import.meta.dirname, "..");
const mint = readFileSync(resolve(root, ".devnet/mint.txt"), "utf8").trim();
const dataDir = resolve(root, ".devnet/data");

async function connect(keypair: string): Promise<Client> {
  const client = new Client({ name: "e2e", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: "npx",
      args: ["tsx", resolve(root, "src/index.ts")],
      env: { ...process.env, STREAMFLOW_CLUSTER: "devnet", STREAMFLOW_KEYPAIR: resolve(root, keypair), STREAMFLOW_DATA_DIR: dataDir } as Record<string, string>,
      stderr: "ignore",
    }),
  );
  return client;
}

let failures = 0;

async function call(client: Client, name: string, args: Record<string, unknown>, expectError = false): Promise<any> {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = res.content[0]?.text ?? "";
  const ok = Boolean(res.isError) === expectError;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${args.confirm ? " (confirm)" : ""}${expectError ? " [expected error]" : ""}`);
  if (!ok || process.env.VERBOSE) console.log(text.split("\n").map((l) => `      ${l}`).join("\n"));
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function check(label: string, cond: boolean, detail?: unknown) {
  if (!cond) failures++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `  ${JSON.stringify(detail)}`}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const sender = await connect(".devnet/sender.json");
const recipient = await connect(".devnet/recipient.json");

const tools = await sender.listTools();
console.log(`tools: ${tools.tools.map((t) => t.name).join(", ")}\n`);

const s = await call(sender, "get_wallet", {});
const r = await call(recipient, "get_wallet", {});
check("server is on devnet", s.cluster === "devnet", s);

// Vesting: preview must not send anything.
const vestingArgs = {
  recipient: r.wallet,
  mint,
  amount: "1000",
  duration: "4 minutes",
  unlock_every: "10 seconds",
  name: "e2e vesting",
  transferable_by_recipient: true,
};
const pv = await call(sender, "create_vesting", vestingArgs);
check("preview does not send", pv.status === "preview" && !pv.stream_id, pv);

const created = await call(sender, "create_vesting", { ...vestingArgs, confirm: true });
check("vesting created", created.status === "created" && typeof created.stream_id === "string", created);
const streamId = created.stream_id;

await call(sender, "get_stream", { id: streamId });
const listed = await call(sender, "list_streams", { direction: "outgoing" });
check("list_streams finds the new stream", listed.streams?.some((x: any) => x.id === streamId), listed.count);

console.log("      waiting 90s for vesting to start and tokens to unlock...");
await sleep(90_000);
const before = await call(recipient, "get_stream", { id: streamId });
check("tokens have unlocked", Number(before.available_to_withdraw) > 0, before.available_to_withdraw);
const wd = await call(recipient, "withdraw_stream", { id: streamId, confirm: true });
check("recipient withdrew", wd.status === "withdrawn", wd);

const newOwner = Keypair.generate().publicKey.toBase58();
const tr = await call(recipient, "transfer_stream", { id: streamId, new_recipient: newOwner, confirm: true });
check("recipient transferred the contract", tr.status === "transferred", tr);
const afterTransfer = await call(sender, "get_stream", { id: streamId });
check("stream now points at the new recipient", afterTransfer.recipient === newOwner, afterTransfer.recipient);

// Batch vesting, then cancel one.
const batch = await call(sender, "create_vesting_batch", {
  mint,
  recipients: [
    { recipient: r.wallet, amount: "200" },
    { recipient: Keypair.generate().publicKey.toBase58(), amount: "300" },
  ],
  duration: "12 months",
  cliff: "3 months",
  name: "e2e batch",
  confirm: true,
});
check("batch created 2 streams", batch.created?.length === 2 && batch.failed?.length === 0, batch);
const toCancel = batch.created?.[1]?.stream_id;
const cancel = await call(sender, "cancel_stream", { id: toCancel, confirm: true });
check("sender canceled a batch stream", cancel.status === "canceled", cancel);

// Token lock.
const lock = await call(sender, "create_token_lock", {
  mint,
  amount: "500",
  unlock_at: String(Math.floor(Date.now() / 1000) + 86400),
  name: "e2e lock",
  confirm: true,
});
check("token lock created", lock.status === "created", lock);
const lockInfo = await call(sender, "get_stream", { id: lock.stream_id });
check("lock is not cancelable", lockInfo.permissions?.cancelable_by_sender === false, lockInfo.permissions);
await call(sender, "cancel_stream", { id: lock.stream_id, confirm: true }, true);

// Airdrop: build the Merkle tree locally, then claim on-chain with the proofs.
const drop = await call(sender, "create_airdrop", {
  mint,
  recipients: [
    { wallet: s.wallet, amount: "100" },
    { wallet: r.wallet, amount: "50", locked_amount: "50" },
    { wallet: Keypair.generate().publicKey.toBase58(), amount: "10" },
  ],
  vesting_duration: "10 minutes",
  unlock_every: "1 minute",
  confirm: true,
});
check("airdrop created", drop.status === "created" && typeof drop.airdrop_id === "string", drop);

console.log("      waiting 70s for the airdrop to open...");
await sleep(70_000);
const claimS = await call(sender, "claim_airdrop", { id: drop.airdrop_id, confirm: true });
check("sender claimed with a locally built proof", claimS.status === "claimed", claimS);
const claimR = await call(recipient, "claim_airdrop", { id: drop.airdrop_id, proofs_file: drop.proofs_file, confirm: true });
check("recipient claimed (unlocked + vesting part)", claimR.status === "claimed", claimR);

const info = await call(sender, "get_airdrop", { id: drop.airdrop_id });
check("airdrop shows 2 of 3 recipients claimed", info.recipients_claimed === "2", info);

// Clawback is only allowed 30 days after the airdrop ends, so check the preview only.
const cb = await call(sender, "clawback_airdrop", { id: drop.airdrop_id });
check("clawback preview says not allowed yet", cb.allowed_now === false, cb);

await sender.close();
await recipient.close();
console.log(failures === 0 ? "\nALL PASSED" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
