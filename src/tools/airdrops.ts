import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import BN from "bn.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getClaimantStatusPda, getDistributorPda } from "@streamflow/distributor/solana";
import { type Chain, mintDecimals, parseAddress, selfAddress } from "../chain.js";
import { enforceLimits, withSpend } from "../limits.js";
import { explorerAddress, explorerTx, loadSigner } from "../config.js";
import { buildTree, leafHash, verifyProof, type AirdropEntry } from "../merkle.js";
import { fromRaw, isoTime, parseDuration, resolveStart, toRaw } from "../units.js";
import { confirmField, json, preview, safe } from "./common.js";

interface AirdropRow {
  wallet: string;
  amount: string;
  locked_amount?: string;
}

/** Saved after creation so claims (by you or by recipients) can be made later. */
interface AirdropRecord {
  cluster: string;
  distributor: string;
  mint: string;
  decimals: number;
  root: string;
  created_at: string;
  recipients: { wallet: string; amount_unlocked: string; amount_locked: string; proof: string[] }[];
}

function readAirdropCsv(path: string): AirdropRow[] {
  const rows = readFileSync(path, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out: AirdropRow[] = [];
  for (const [i, row] of rows.entries()) {
    const [wallet, amount, locked] = row.split(",").map((c) => c.trim());
    if (i === 0 && !/^\d/.test(amount ?? "")) continue; // header row
    if (!wallet || !amount) throw new Error(`Row ${i + 1} of ${path} needs at least "wallet,amount".`);
    out.push({ wallet, amount, locked_amount: locked || undefined });
  }
  return out;
}

function recordPath(dataDir: string, distributor: string): string {
  return join(dataDir, "airdrops", `${distributor}.json`);
}

function saveRecord(dataDir: string, record: AirdropRecord): string {
  const dir = join(dataDir, "airdrops");
  mkdirSync(dir, { recursive: true });
  const path = recordPath(dataDir, record.distributor);
  writeFileSync(`${path}.tmp`, JSON.stringify(record, null, 2));
  renameSync(`${path}.tmp`, path);
  return path;
}

export function registerAirdropTools(server: McpServer, chain: Chain): void {
  server.registerTool(
    "create_airdrop",
    {
      title: "Create an airdrop",
      description:
        "Airdrop tokens to many wallets (thousands are fine). You pay a fixed cost; each recipient claims their share and pays their own gas. " +
        "Each recipient can get an amount claimable right away and an optional amount that vests over time. " +
        "The Merkle tree is built locally, so no Streamflow API key is needed. Previews by default; pass confirm: true to send.",
      inputSchema: {
        mint: z.string().describe("Token mint address."),
        recipients: z
          .array(z.object({ wallet: z.string(), amount: z.string(), locked_amount: z.string().optional() }))
          .optional()
          .describe("amount = whole tokens claimable at start; locked_amount = whole tokens that vest over vesting_duration."),
        csv_path: z.string().optional().describe("CSV of wallet,amount[,locked_amount] in whole tokens. Used if recipients is not given."),
        start: z.string().optional().describe('When claiming opens: "now" (default, about a minute from now), ISO date, or unix seconds.'),
        vesting_duration: z.string().optional().describe('Required if any locked_amount is set, e.g. "6 months".'),
        unlock_every: z.string().optional().describe('How often locked tokens unlock, e.g. "1 day" (default).'),
        clawback_after: z
          .string()
          .default("30 days")
          .describe("How long after the airdrop ends before unclaimed tokens can be pulled back to you."),
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      const rows = args.recipients ?? (args.csv_path ? readAirdropCsv(args.csv_path) : []);
      if (rows.length === 0) throw new Error("Give recipients or csv_path.");
      const decimals = await mintDecimals(chain.connection, args.mint);

      const entries: AirdropEntry[] = rows.map((r) => ({
        claimant: parseAddress(r.wallet, "Recipient"),
        amountUnlocked: toRaw(r.amount, decimals),
        amountLocked: r.locked_amount ? toRaw(r.locked_amount, decimals) : new BN(0),
      }));
      const hasLocked = entries.some((e) => !e.amountLocked.isZero());
      if (hasLocked && !args.vesting_duration) throw new Error("vesting_duration is required when any locked_amount is set.");

      const startTs = resolveStart(args.start);
      const vestingSec = hasLocked ? parseDuration(args.vesting_duration!) : 1;
      const endTs = startTs + vestingSec;
      const unlockPeriod = hasLocked ? (args.unlock_every ? parseDuration(args.unlock_every) : Math.min(86400, vestingSec)) : 1;
      const clawbackTs = endTs + parseDuration(args.clawback_after);

      const tree = buildTree(entries);
      tree.proofs.forEach((proof, i) => {
        if (!verifyProof(proof, tree.root, tree.leaves[i])) throw new Error(`Internal error: proof for ${rows[i].wallet} does not verify.`);
      });
      const maxTotalClaim = entries.reduce((s, e) => s.add(e.amountUnlocked).add(e.amountLocked), new BN(0));
      enforceLimits(chain.config.limits, {
        action: "create_airdrop",
        mint: args.mint,
        recipients: entries.map((e) => e.claimant.toBase58()),
        totalRaw: maxTotalClaim,
        decimals,
        self: selfAddress(chain),
      });

      const summary = {
        action: "create_airdrop",
        cluster: chain.config.cluster,
        mint: args.mint,
        recipients: entries.length,
        total_tokens: fromRaw(maxTotalClaim, decimals),
        claimable_from: isoTime(startTs),
        locked_part_fully_vested_at: hasLocked ? isoTime(endTs) : null,
        unclaimed_can_be_clawed_back_after: isoTime(clawbackTs),
        merkle_root: tree.root.toString("hex"),
      };
      if (!args.confirm) return preview(summary);
      return withSpend(chain.config.limits, { action: "create_airdrop", mint: args.mint, recipients: entries.map((e) => e.claimant.toBase58()), totalRaw: maxTotalClaim, decimals, self: selfAddress(chain) }, async () => {

        const invoker = loadSigner(chain.config);
        // The distributor address is derived from mint + version, so a fresh version gives a fresh airdrop.
        const version = Date.now();
        const distributor = getDistributorPda(chain.distributor.getDistributorProgramId(), parseAddress(args.mint, "Mint"), version).toBase58();

        // Save proofs before sending, so they are never lost if the process dies mid-flight.
        const record: AirdropRecord = {
          cluster: chain.config.cluster,
          distributor,
          mint: args.mint,
          decimals,
          root: tree.root.toString("hex"),
          created_at: new Date().toISOString(),
          recipients: entries.map((e, i) => ({
            wallet: e.claimant.toBase58(),
            amount_unlocked: e.amountUnlocked.toString(),
            amount_locked: e.amountLocked.toString(),
            proof: tree.proofs[i].map((p) => p.toString("hex")),
          })),
        };
        const proofsFile = saveRecord(chain.config.dataDir, record);

        const result = await chain.distributor.create(
          {
            mint: args.mint,
            version,
            root: Array.from(tree.root),
            maxTotalClaim,
            maxNumNodes: entries.length,
            unlockPeriod,
            startVestingTs: startTs,
            endVestingTs: endTs,
            clawbackStartTs: clawbackTs,
            claimsClosableByAdmin: false,
          },
          { invoker },
        );
        return json({
          status: "created",
          ...summary,
          airdrop_id: result.metadataId,
          proofs_file: proofsFile,
          share_with_recipients: "Recipients need their row from proofs_file (wallet, amounts, proof) to claim.",
          transaction: explorerTx(chain.config, result.txId),
          explorer: explorerAddress(chain.config, result.metadataId),
        });
      });
    }),
  );

  server.registerTool(
    "list_airdrops",
    {
      title: "List airdrops",
      description:
        "List airdrops created by a wallet (defaults to this wallet), with totals and claim progress. Also says whether this machine has the claim proofs for each.",
      inputSchema: {
        admin: z.string().optional().describe("Creator wallet. Defaults to the server's wallet."),
        mint: z.string().optional().describe("Only airdrops of this token."),
      },
      annotations: { readOnlyHint: true },
    },
    safe(async (args) => {
      const admin = args.admin ?? loadSigner(chain.config).publicKey.toBase58();
      parseAddress(admin, "Admin");
      if (args.mint) parseAddress(args.mint, "Mint");
      const found = await chain.distributor.searchDistributors({ admin, ...(args.mint ? { mint: args.mint } : {}) });
      const out = [];
      for (const { publicKey, account: d } of found.slice(0, 50)) {
        const id = publicKey.toBase58();
        const decimals = await mintDecimals(chain.connection, d.mint.toBase58());
        out.push({
          id,
          mint: d.mint.toBase58(),
          total: fromRaw(d.maxTotalClaim, decimals),
          claimed: fromRaw(d.totalAmountClaimed, decimals),
          recipients_claimed: `${d.numNodesClaimed.toString()} of ${d.maxNumNodes.toString()}`,
          clawback_after: isoTime(d.clawbackStartTs.toNumber()),
          clawed_back: d.clawedBack,
          proofs_on_this_machine: existsSync(recordPath(chain.config.dataDir, id)),
        });
      }
      return json({ admin, cluster: chain.config.cluster, count: found.length, shown: out.length, airdrops: out });
    }),
  );

  server.registerTool(
    "get_airdrop",
    {
      title: "Get an airdrop",
      description: "Show an airdrop's status: total, how much has been claimed and by how many wallets, timing, and whether it was clawed back.",
      inputSchema: { id: z.string().describe("Airdrop (distributor) address.") },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ id }) => {
      parseAddress(id, "Airdrop id");
      const [d] = await chain.distributor.getDistributors({ ids: [id] });
      if (!d) throw new Error(`No airdrop found at ${id} on ${chain.config.cluster}.`);
      const mint = d.mint.toBase58();
      const decimals = await mintDecimals(chain.connection, mint);
      return json({
        id,
        cluster: chain.config.cluster,
        mint,
        admin: d.admin.toBase58(),
        total: fromRaw(d.maxTotalClaim, decimals),
        claimed: fromRaw(d.totalAmountClaimed, decimals),
        recipients: d.maxNumNodes.toString(),
        recipients_claimed: d.numNodesClaimed.toString(),
        starts_at: isoTime(d.startTs.toNumber()),
        ends_at: isoTime(d.endTs.toNumber()),
        clawback_after: isoTime(d.clawbackStartTs.toNumber()),
        clawed_back: d.clawedBack,
        explorer: explorerAddress(chain.config, id),
      });
    }),
  );

  server.registerTool(
    "claim_airdrop",
    {
      title: "Claim an airdrop",
      description:
        "Claim your share of an airdrop with your wallet. Uses the proofs file saved when the airdrop was created (or one you were given). Previews by default.",
      inputSchema: {
        id: z.string().describe("Airdrop (distributor) address."),
        proofs_file: z.string().optional().describe("Path to the airdrop's proofs JSON. Default: the file saved when it was created here."),
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      const path = args.proofs_file ?? recordPath(chain.config.dataDir, args.id);
      const record = JSON.parse(readFileSync(path, "utf8")) as AirdropRecord;
      if (record.distributor !== args.id) throw new Error(`${path} belongs to airdrop ${record.distributor}, not ${args.id}.`);
      const wallet = loadSigner(chain.config).publicKey;
      const row = record.recipients.find((r) => r.wallet === wallet.toBase58());
      if (!row) throw new Error(`Your wallet ${wallet.toBase58()} is not in this airdrop.`);

      const entry = { claimant: wallet, amountUnlocked: new BN(row.amount_unlocked), amountLocked: new BN(row.amount_locked) };
      const proof = row.proof.map((h) => Buffer.from(h, "hex"));
      if (!verifyProof(proof, Buffer.from(record.root, "hex"), leafHash(entry))) throw new Error("Your proof does not match this airdrop's root.");

      const claimStatus = getClaimantStatusPda(chain.distributor.getDistributorProgramId(), parseAddress(args.id, "Airdrop id"), wallet);
      const existing = await chain.distributor.getClaim(claimStatus);
      enforceLimits(chain.config.limits, { action: "claim_airdrop" });
      const summary = {
        action: "claim_airdrop",
        cluster: chain.config.cluster,
        id: args.id,
        wallet: wallet.toBase58(),
        claimable_at_start: fromRaw(entry.amountUnlocked, record.decimals),
        vesting_over_time: fromRaw(entry.amountLocked, record.decimals),
        already_claimed_before: existing !== null,
      };
      if (!args.confirm) return preview(summary);

      const result = await chain.distributor.claim(
        {
          id: args.id,
          amountUnlocked: entry.amountUnlocked,
          amountLocked: entry.amountLocked,
          claimableAmount: entry.amountUnlocked,
          proof: proof.map((p) => Array.from(p)),
        },
        { invoker: loadSigner(chain.config) },
      );
      return json({ status: "claimed", ...summary, transaction: explorerTx(chain.config, result.txId) });
    }),
  );

  server.registerTool(
    "clawback_airdrop",
    {
      title: "Pull back unclaimed airdrop tokens",
      description: "Return all unclaimed tokens from an airdrop to its creator. Only possible after the clawback time. Previews by default.",
      inputSchema: { id: z.string().describe("Airdrop (distributor) address."), confirm: confirmField },
    },
    safe(async (args) => {
      const [d] = await chain.distributor.getDistributors({ ids: [args.id] });
      if (!d) throw new Error(`No airdrop found at ${args.id} on ${chain.config.cluster}.`);
      const decimals = await mintDecimals(chain.connection, d.mint.toBase58());
      const clawbackTs = d.clawbackStartTs.toNumber();
      enforceLimits(chain.config.limits, { action: "clawback_airdrop" });
      const summary = {
        action: "clawback_airdrop",
        cluster: chain.config.cluster,
        id: args.id,
        unclaimed: fromRaw(d.maxTotalClaim.sub(d.totalAmountClaimed), decimals),
        clawback_allowed_after: isoTime(clawbackTs),
        allowed_now: Math.floor(Date.now() / 1000) >= clawbackTs,
        already_clawed_back: d.clawedBack,
      };
      if (!args.confirm) return preview(summary);
      const result = await chain.distributor.clawback({ id: args.id }, { invoker: loadSigner(chain.config) });
      return json({ status: "clawed_back", ...summary, transaction: explorerTx(chain.config, result.txId) });
    }),
  );
}
