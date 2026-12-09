/**
 * Devnet check that operator limits hold even when the agent passes confirm: true.
 * Uses the same .devnet wallets as devnet-e2e.ts.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Keypair } from "@solana/web3.js";

const root = resolve(import.meta.dirname, "..");
const mint = readFileSync(resolve(root, ".devnet/mint.txt"), "utf8").trim();
const recipient = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(resolve(root, ".devnet/recipient.json"), "utf8")))).publicKey.toBase58();
const stranger = Keypair.generate().publicKey.toBase58();

const client = new Client({ name: "limits-e2e", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: "npx",
    args: ["tsx", resolve(root, "src/index.ts")],
    env: {
      ...(process.env as Record<string, string>),
      STREAMFLOW_KEYPAIR: resolve(root, ".devnet/sender.json"),
      STREAMFLOW_DATA_DIR: mkdtempSync(resolve(tmpdir(), "sfmcp-limits-")),
      STREAMFLOW_MAX_AMOUNT: "1000",
      STREAMFLOW_MAX_DAILY: "1200",
      STREAMFLOW_ALLOWED_RECIPIENTS: recipient,
      STREAMFLOW_ALLOWED_MINTS: mint,
    },
  }),
);

let failed = 0;
async function call(name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { error: !!r.isError, text: r.content[0]?.text ?? "" };
}
function check(label: string, ok: boolean, detail: string) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n      ${detail}`}`);
  if (!ok) failed++;
}

const vest = { mint, name: "limits check", duration: "30 days" };

const wallet = await call("get_wallet", {});
check("get_wallet reports the limits", wallet.text.includes('"max_amount_per_call": "1000"'), wallet.text);

let r = await call("create_vesting", { ...vest, recipient, amount: "50000", confirm: true });
check("over the cap is blocked even with confirm: true", r.error && r.text.includes("STREAMFLOW_MAX_AMOUNT"), r.text);

r = await call("create_vesting", { ...vest, recipient: stranger, amount: "10", confirm: true });
check("unlisted recipient is blocked even with confirm: true", r.error && r.text.includes("ALLOWED_RECIPIENTS"), r.text);

r = await call("create_airdrop", { mint, recipients: [{ wallet: recipient, amount: "600" }, { wallet: stranger, amount: "1" }], confirm: true });
check("airdrop with one unlisted wallet is blocked", r.error && r.text.includes("ALLOWED_RECIPIENTS"), r.text);

r = await call("create_vesting_batch", { ...vest, recipients: [{ recipient, amount: "600" }, { recipient, amount: "600" }], confirm: true });
check("batch total over the cap is blocked", r.error && r.text.includes("1200"), r.text);

r = await call("create_token_lock", { mint: "So11111111111111111111111111111111111111112", amount: "1", unlock_at: "2030-01-01", confirm: true });
check("unlisted mint is blocked", r.error && r.text.includes("ALLOWED_MINTS"), r.text);

r = await call("create_vesting", { ...vest, recipient, amount: "500" });
check("within limits still previews", !r.error && r.text.includes('"status": "preview"'), r.text);

r = await call("create_vesting", { ...vest, recipient, amount: "500", confirm: true });
check("within limits still sends on devnet", !r.error && r.text.includes("explorer.solana.com"), r.text);

r = await call("create_vesting", { ...vest, recipient, amount: "500", confirm: true });
check("second send still fits the daily cap (1000 of 1200)", !r.error && r.text.includes("explorer.solana.com"), r.text);

r = await call("create_vesting", { ...vest, recipient, amount: "500", confirm: true });
check("third small send is blocked by the daily cap", r.error && r.text.includes("STREAMFLOW_MAX_DAILY=1200 leaves 200"), r.text);

await client.close();
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
