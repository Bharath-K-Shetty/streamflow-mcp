#!/usr/bin/env node
// Must stay first: patches fetch before @solana/web3.js captures it.
import "./net.js";
import { describeLimits } from "./limits.js";
import { registerPaymentTools } from "./tools/payments.js";
import { registerStakingTools } from "./tools/staking.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createChain } from "./chain.js";
import { loadConfig, loadSigner } from "./config.js";
import { registerAirdropTools } from "./tools/airdrops.js";
import { json, safe } from "./tools/common.js";
import { registerStreamTools } from "./tools/streams.js";

const config = loadConfig();
const chain = createChain(config);

const server = new McpServer({ name: "streamflow-mcp", version: "0.2.0" });

server.registerTool(
  "get_wallet",
  {
    title: "Show the connected wallet",
    description: "Show which wallet and cluster this server uses, and its SOL balance. Run this first.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  safe(async (_args: Record<string, never>) => {
    const wallet = loadSigner(config).publicKey;
    const lamports = await chain.connection.getBalance(wallet);
    return json({
      wallet: wallet.toBase58(),
      cluster: config.cluster,
      rpc: config.rpcUrl,
      sol_balance: lamports / 1e9,
      writes_need_confirm: true,
      limits: describeLimits(config.limits),
    });
  }),
);

registerStreamTools(server, chain);
registerAirdropTools(server, chain);
registerStakingTools(server, chain);
registerPaymentTools(server, chain);

await server.connect(new StdioServerTransport());
console.error(`streamflow-mcp running on ${config.cluster}`);
