/**
 * Devnet run of the payment stream tools through the real MCP server:
 * create, top up, change rate, then check the recipient can withdraw what has released.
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

async function connect(keypair: string) {
  const client = new Client({ name: "payments-e2e", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: "npx",
      args: ["tsx", resolve(root, "src/index.ts")],
      env: { ...(process.env as Record<string, string>), STREAMFLOW_KEYPAIR: resolve(root, keypair), STREAMFLOW_DATA_DIR: mkdtempSync(resolve(tmpdir(), "sfmcp-pay-")) },
    }),
  );
  return async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content[0]?.text ?? "";
    return { error: !!r.isError, text, data: r.isError ? ({} as Record<string, any>) : (JSON.parse(text) as Record<string, any>) };
  };
}

let failed = 0;
function check(label: string, ok: boolean, detail: string) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n      ${detail}`}`);
  if (!ok) failed++;
}

const sender = await connect(".devnet/sender.json");
const payee = await connect(".devnet/recipient.json");
const base = { recipient, mint, rate: "600", rate_period: "10 min", release_every: "10s", name: "e2e payroll" };

let r = await sender("create_payment_stream", { ...base, deposit: "100" });
check("create_payment_stream previews with funded_until and fee", r.data.status === "preview" && !!r.data.funded_until && /%/.test(r.data.streamflow_fee), r.text);
r = await sender("create_payment_stream", { ...base, deposit: "100", confirm: true });
check("create_payment_stream creates", r.data.status === "created", r.text);
const id = r.data.stream_id;

r = await sender("topup_stream", { id, amount: "50" });
check("topup_stream previews 150 total", r.data.total_deposited_after === "150", r.text);
r = await sender("topup_stream", { id, amount: "50", confirm: true });
check("topup_stream tops up", r.data.status === "topped_up", r.text);

r = await sender("update_stream_rate", { id, rate: "1200", rate_period: "10 min", confirm: true });
check("update_stream_rate doubles the rate", r.data.status === "updated" && r.data.new_release.startsWith("20 "), r.text);

r = await payee("update_stream_rate", { id, rate: "99999", rate_period: "10 min", confirm: true });
check("recipient cannot change the rate", r.error && r.text.includes("Only the sender"), r.text);

console.log("      waiting 90s for payments to release...");
await new Promise((res) => setTimeout(res, 90_000));

r = await payee("get_stream", { id });
check("stream is a topped-up payment with funds released", r.data.deposited === "150" && Number(r.data.available_to_withdraw) > 0, r.text);
const shown = Number(r.data.available_to_withdraw);
r = await payee("withdraw_stream", { id, confirm: true });
check("recipient withdraws released payment", !r.error && r.text.includes("explorer.solana.com"), r.text);
r = await payee("get_stream", { id });
const withdrawn = Number(r.data.withdrawn);
check(`local available (${shown}) matches the contract (${withdrawn} withdrawn) within one step`, withdrawn >= shown && withdrawn - shown <= 40, r.text);

r = await sender("topup_stream", { id: "11111111111111111111111111111111", amount: "1" });
check("topup of a missing stream errors cleanly", r.error, r.text);

r = await sender("list_airdrops", {});
check("list_airdrops finds airdrops this wallet created", r.data.count > 0 && Array.isArray(r.data.airdrops), r.text);

console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
