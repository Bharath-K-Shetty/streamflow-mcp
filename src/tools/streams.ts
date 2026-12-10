import { readFileSync } from "node:fs";
import BN from "bn.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamDirection, StreamType, type Stream } from "@streamflow/stream";
import { type Chain, mintDecimals, parseAddress, selfAddress } from "../chain.js";
import { explorerAddress, explorerTx, loadSigner } from "../config.js";
import { buildSchedule, type StreamflowSchedule } from "../schedule.js";
import { enforceLimits, withSpend } from "../limits.js";
import { fromRaw, isoTime, parseDuration, parseTime, resolveStart, toRaw } from "../units.js";
import { confirmField, json, preview, safe } from "./common.js";

const MAX_NAME_BYTES = 64;

function checkName(name: string): string {
  if (Buffer.byteLength(name, "utf8") > MAX_NAME_BYTES) throw new Error(`Name must be at most ${MAX_NAME_BYTES} bytes.`);
  return name;
}

function describeSchedule(s: StreamflowSchedule, decimals: number) {
  return {
    first_unlock_at: isoTime(s.cliff),
    unlocked_at_first_unlock: fromRaw(s.cliffAmount, decimals),
    then_unlocks: `${fromRaw(s.amountPerPeriod, decimals)} every ${s.period} seconds`,
    fully_unlocked_at: isoTime(s.end),
  };
}

/**
 * Unlocked amount, matching the contract. The SDK's formula counts from the last rate change even
 * when that change happened before the cliff, which over-reports for payment streams whose rate was
 * changed before they started. The contract counts from the later of the two.
 */
export function unlockedNow(s: Stream, now = Math.floor(Date.now() / 1000)): BN {
  if (s.lastRateChangeTime > 0 && s.lastRateChangeTime < s.cliff) {
    return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { lastRateChangeTime: 0 }).unlocked(now);
  }
  return s.unlocked(now);
}

/** Streamflow's protocol fee rate for this wallet, read from the on-chain fee config. */
export async function feeRate(chain: Chain, kind: "stream" | "lock"): Promise<string> {
  try {
    const self = selfAddress(chain);
    const fees = (self ? await chain.streams.getFees({ address: self }) : null) ?? (await chain.streams.getDefaultFees());
    const pct = (kind === "lock" ? fees.streamflowLockFee : fees.streamflowFee) + fees.partnerFee;
    return `${pct}% of the amount (Streamflow protocol fee)`;
  } catch {
    return "could not be read right now";
  }
}

function summarizeStream(id: string, s: Stream, decimals: number, chain: Chain) {
  const now = Math.floor(Date.now() / 1000);
  const unlocked = unlockedNow(s, now);
  const available = BN.max(unlocked.sub(s.withdrawnAmount), new BN(0));
  return {
    id,
    name: s.name.replace(/\0/g, "").trim(),
    type: s.type,
    sender: s.sender,
    recipient: s.recipient,
    mint: s.mint,
    deposited: fromRaw(s.depositedAmount, decimals),
    unlocked_now: fromRaw(unlocked, decimals),
    withdrawn: fromRaw(s.withdrawnAmount, decimals),
    available_to_withdraw: fromRaw(available, decimals),
    starts_at: isoTime(s.start),
    cliff_at: isoTime(s.cliff),
    cliff_amount: fromRaw(s.cliffAmount, decimals),
    ends_at: isoTime(s.end),
    canceled_at: s.canceledAt ? isoTime(s.canceledAt) : null,
    closed: s.closed,
    permissions: {
      cancelable_by_sender: s.cancelableBySender,
      cancelable_by_recipient: s.cancelableByRecipient,
      transferable_by_sender: s.transferableBySender,
      transferable_by_recipient: s.transferableByRecipient,
    },
    explorer: explorerAddress(chain.config, id),
  };
}

const scheduleShape = {
  mint: z.string().describe("Token mint address."),
  duration: z.string().describe('Total vesting length including the cliff, e.g. "12 months", "90 days", "4 years".'),
  cliff: z.string().optional().describe('Time after start before anything unlocks, e.g. "3 months". Default: no cliff.'),
  unlock_every: z.string().optional().describe('How often tokens unlock after the cliff, e.g. "1 day", "1 month". Default: daily.'),
  start: z.string().optional().describe('When vesting starts: "now" (default, about a minute from now), an ISO date like "2027-01-01T00:00:00Z", or unix seconds.'),
  cancelable_by_sender: z.boolean().default(true).describe("Whether the sender can cancel and reclaim unvested tokens."),
  transferable_by_recipient: z.boolean().default(false).describe("Whether the recipient can move the contract to another wallet."),
};

function scheduleFrom(args: { duration: string; cliff?: string; unlock_every?: string; start?: string }, total: BN, cliffAmount?: BN) {
  return buildSchedule({
    total,
    startTs: resolveStart(args.start),
    durationSec: parseDuration(args.duration),
    cliffSec: args.cliff ? parseDuration(args.cliff) : 0,
    cliffAmount,
    periodSec: args.unlock_every ? parseDuration(args.unlock_every) : undefined,
  });
}

function readRecipientsCsv(path: string): { recipient: string; amount: string; name?: string }[] {
  const rows = readFileSync(path, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out: { recipient: string; amount: string; name?: string }[] = [];
  for (const [i, row] of rows.entries()) {
    const [recipient, amount, name] = row.split(",").map((c) => c.trim());
    if (i === 0 && !/^\d/.test(amount ?? "")) continue; // header row
    if (!recipient || !amount) throw new Error(`Row ${i + 1} of ${path} needs at least "wallet,amount".`);
    out.push({ recipient, amount, name });
  }
  return out;
}

export function registerStreamTools(server: McpServer, chain: Chain): void {
  server.registerTool(
    "create_vesting",
    {
      title: "Create a vesting contract",
      description:
        "Lock tokens for one recipient and release them on a schedule: optional cliff, then steady unlocks until the end. Previews by default; pass confirm: true to send.",
      inputSchema: {
        recipient: z.string().describe("Wallet that receives the vested tokens."),
        amount: z.string().describe('Total tokens to vest, in whole tokens (e.g. "1000" or "2.5").'),
        cliff_amount: z.string().optional().describe("Tokens released at the cliff. Default: proportional to the cliff's share of the duration."),
        name: z.string().default("Vesting").describe("Label shown in the Streamflow app (max 64 bytes)."),
        ...scheduleShape,
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      parseAddress(args.recipient, "Recipient");
      const decimals = await mintDecimals(chain.connection, args.mint);
      const total = toRaw(args.amount, decimals);
      const schedule = scheduleFrom(args, total, args.cliff_amount ? toRaw(args.cliff_amount, decimals) : undefined);
      enforceLimits(chain.config.limits, { action: "create_vesting", mint: args.mint, recipients: [args.recipient], totalRaw: total, decimals, self: selfAddress(chain) });
      const summary = {
        action: "create_vesting",
        cluster: chain.config.cluster,
        recipient: args.recipient,
        mint: args.mint,
        amount: args.amount,
        schedule: describeSchedule(schedule, decimals),
        cancelable_by_sender: args.cancelable_by_sender,
        transferable_by_recipient: args.transferable_by_recipient,
        streamflow_fee: await feeRate(chain, "stream"),
      };
      if (!args.confirm) return preview(summary);
      return withSpend(chain.config.limits, { action: "create_vesting", mint: args.mint, recipients: [args.recipient], totalRaw: total, decimals, self: selfAddress(chain) }, async () => {

        const sender = loadSigner(chain.config);
        const result = await chain.streams.create(
          {
            recipient: args.recipient,
            tokenId: args.mint,
            amount: total,
            name: checkName(args.name),
            ...schedule,
            canTopup: false,
            cancelableBySender: args.cancelable_by_sender,
            cancelableByRecipient: false,
            transferableBySender: false,
            transferableByRecipient: args.transferable_by_recipient,
            automaticWithdrawal: false,
            withdrawalFrequency: 0,
          },
          { sender },
        );
        return json({
          status: "created",
          ...summary,
          stream_id: result.metadataId,
          transaction: explorerTx(chain.config, result.txId),
        });
      });
    }),
  );

  server.registerTool(
    "create_vesting_batch",
    {
      title: "Create vesting for many wallets",
      description:
        "Create the same vesting schedule for many recipients (e.g. all investors). Give recipients inline or as a CSV file of wallet,amount[,name]. Previews by default; pass confirm: true to send.",
      inputSchema: {
        recipients: z
          .array(z.object({ recipient: z.string(), amount: z.string(), name: z.string().optional() }))
          .optional()
          .describe("List of recipients with whole-token amounts."),
        csv_path: z.string().optional().describe("Path to a CSV of wallet,amount[,name]. Used if recipients is not given."),
        name: z.string().default("Vesting").describe("Default label for contracts without their own name."),
        ...scheduleShape,
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      const list = args.recipients ?? (args.csv_path ? readRecipientsCsv(args.csv_path) : []);
      if (list.length === 0) throw new Error("Give recipients or csv_path.");
      const decimals = await mintDecimals(chain.connection, args.mint);
      const rows = list.map((r) => {
        parseAddress(r.recipient, "Recipient");
        const total = toRaw(r.amount, decimals);
        return { ...r, total, schedule: scheduleFrom(args, total) };
      });
      const grand = rows.reduce((sum, r) => sum.add(r.total), new BN(0));
      enforceLimits(chain.config.limits, { action: "create_vesting_batch", mint: args.mint, recipients: rows.map((r) => r.recipient), totalRaw: grand, decimals, self: selfAddress(chain) });
      const summary = {
        action: "create_vesting_batch",
        cluster: chain.config.cluster,
        mint: args.mint,
        recipients: rows.length,
        total_amount: fromRaw(grand, decimals),
        schedule_for_first_recipient: describeSchedule(rows[0].schedule, decimals),
        cancelable_by_sender: args.cancelable_by_sender,
        streamflow_fee: await feeRate(chain, "stream"),
      };
      if (!args.confirm) return preview(summary);
      return withSpend(chain.config.limits, { action: "create_vesting_batch", mint: args.mint, recipients: rows.map((r) => r.recipient), totalRaw: grand, decimals, self: selfAddress(chain) }, async () => {

        const first = rows[0].schedule;
        const sender = loadSigner(chain.config);
        const result = await chain.streams.createMultiple(
          {
            recipients: rows.map((r) => ({
              recipient: r.recipient,
              amount: r.total,
              name: checkName(r.name ?? args.name),
              cliffAmount: r.schedule.cliffAmount,
              amountPerPeriod: r.schedule.amountPerPeriod,
            })),
            tokenId: args.mint,
            start: first.start,
            cliff: first.cliff,
            period: first.period,
            canTopup: false,
            cancelableBySender: args.cancelable_by_sender,
            cancelableByRecipient: false,
            transferableBySender: false,
            transferableByRecipient: args.transferable_by_recipient,
            automaticWithdrawal: false,
            withdrawalFrequency: 0,
          },
          { sender },
        );
        const failedRecipients = new Set(result.errors.map((e) => e.recipient));
        const created = result.metadatas
          .map((id) => ({ stream_id: id, recipient: result.metadataToRecipient[id]?.recipient }))
          .filter((c) => !failedRecipients.has(c.recipient));
        return json({
          status: result.errors.length === 0 ? "created" : created.length === 0 ? "failed" : "partially_created",
          ...summary,
          created,
          failed: result.errors.map((e) => ({ recipient: e.recipient, error: String(e.error) })),
          retry_hint: result.errors.length ? "Run create_vesting_batch again with only the failed recipients." : undefined,
          transactions: result.txs.map((tx) => explorerTx(chain.config, tx)),
        });
      });
    }),
  );

  server.registerTool(
    "create_token_lock",
    {
      title: "Lock tokens until a date",
      description:
        "Lock tokens so nothing can move until a set date, then everything unlocks at once (team tokens, LP tokens). Not cancelable or transferable. Previews by default; pass confirm: true to send.",
      inputSchema: {
        mint: z.string().describe("Token mint address."),
        amount: z.string().describe("Whole tokens to lock."),
        unlock_at: z.string().describe('When the tokens unlock: ISO date like "2027-06-01T00:00:00Z" or unix seconds.'),
        recipient: z.string().optional().describe("Wallet that can withdraw after unlock. Default: your own wallet."),
        name: z.string().default("Token lock").describe("Label shown in the Streamflow app (max 64 bytes)."),
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      const decimals = await mintDecimals(chain.connection, args.mint);
      const total = toRaw(args.amount, decimals);
      const unlockTs = parseTime(args.unlock_at);
      if (unlockTs <= Math.floor(Date.now() / 1000)) throw new Error("unlock_at must be in the future.");
      const recipient = args.recipient ?? loadSigner(chain.config).publicKey.toBase58();
      parseAddress(recipient, "Recipient");
      enforceLimits(chain.config.limits, { action: "create_token_lock", mint: args.mint, recipients: [recipient], totalRaw: total, decimals, self: selfAddress(chain) });
      const summary = {
        action: "create_token_lock",
        cluster: chain.config.cluster,
        mint: args.mint,
        amount: args.amount,
        recipient,
        unlocks_at: isoTime(unlockTs),
        note: "A lock cannot be canceled or transferred by anyone once created.",
        streamflow_fee: await feeRate(chain, "lock"),
      };
      if (!args.confirm) return preview(summary);
      return withSpend(chain.config.limits, { action: "create_token_lock", mint: args.mint, recipients: [recipient], totalRaw: total, decimals, self: selfAddress(chain) }, async () => {

        const sender = loadSigner(chain.config);
        const result = await chain.streams.create(
          {
            recipient,
            tokenId: args.mint,
            amount: total,
            name: checkName(args.name),
            start: unlockTs,
            cliff: unlockTs,
            cliffAmount: total.subn(1),
            amountPerPeriod: new BN(1),
            period: 1,
            canTopup: false,
            cancelableBySender: false,
            cancelableByRecipient: false,
            transferableBySender: false,
            transferableByRecipient: false,
            automaticWithdrawal: false,
            withdrawalFrequency: 0,
          },
          { sender },
        );
        return json({ status: "created", ...summary, stream_id: result.metadataId, transaction: explorerTx(chain.config, result.txId) });
      });
    }),
  );

  server.registerTool(
    "get_stream",
    {
      title: "Get a vesting contract or lock",
      description: "Show a Streamflow contract: who, how much, what has unlocked, what can be withdrawn now, and its schedule.",
      inputSchema: { id: z.string().describe("Stream (contract) address.") },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ id }) => {
      parseAddress(id, "Stream id");
      const stream = await chain.streams.getOne({ id });
      const decimals = await mintDecimals(chain.connection, stream.mint);
      return json(summarizeStream(id, stream, decimals, chain));
    }),
  );

  server.registerTool(
    "list_streams",
    {
      title: "List vesting contracts and locks",
      description: "List Streamflow contracts a wallet sends or receives. Defaults to your own wallet.",
      inputSchema: {
        address: z.string().optional().describe("Wallet to look up. Default: your own wallet."),
        direction: z.enum(["all", "incoming", "outgoing"]).default("all"),
        type: z.enum(["all", "vesting", "lock"]).default("all"),
      },
      annotations: { readOnlyHint: true },
    },
    safe(async (args) => {
      const address = args.address ?? loadSigner(chain.config).publicKey.toBase58();
      parseAddress(address, "Address");
      const streams = await chain.streams.get({
        address,
        direction: { all: StreamDirection.All, incoming: StreamDirection.Incoming, outgoing: StreamDirection.Outgoing }[args.direction],
        type: { all: StreamType.All, vesting: StreamType.Vesting, lock: StreamType.Lock }[args.type],
      });
      const out = [];
      for (const [id, s] of streams) out.push(summarizeStream(id, s, await mintDecimals(chain.connection, s.mint), chain));
      return json({ address, cluster: chain.config.cluster, count: out.length, streams: out });
    }),
  );

  server.registerTool(
    "withdraw_stream",
    {
      title: "Withdraw unlocked tokens",
      description: "Withdraw unlocked tokens from a contract you receive. Withdraws everything available unless an amount is given. Previews by default.",
      inputSchema: {
        id: z.string().describe("Stream (contract) address."),
        amount: z.string().optional().describe("Whole tokens to withdraw. Default: everything currently available."),
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      const stream = await chain.streams.getOne({ id: args.id });
      const decimals = await mintDecimals(chain.connection, stream.mint);
      const available = BN.max(unlockedNow(stream).sub(stream.withdrawnAmount), new BN(0));
      const amount = args.amount ? toRaw(args.amount, decimals) : available;
      if (amount.isZero()) throw new Error("Nothing is available to withdraw yet.");
      if (amount.gt(available)) throw new Error(`Only ${fromRaw(available, decimals)} is available to withdraw right now.`);
      enforceLimits(chain.config.limits, { action: "withdraw_stream" });
      const summary = { action: "withdraw_stream", cluster: chain.config.cluster, id: args.id, amount: fromRaw(amount, decimals), to: stream.recipient };
      if (!args.confirm) return preview(summary);
      const invoker = loadSigner(chain.config);
      // Without an explicit amount, let the contract withdraw exactly what it considers available.
      const result = await chain.streams.withdraw(args.amount ? { id: args.id, amount } : { id: args.id }, { invoker });
      return json({ status: "withdrawn", ...summary, transaction: explorerTx(chain.config, result.txId) });
    }),
  );

  server.registerTool(
    "cancel_stream",
    {
      title: "Cancel a vesting contract",
      description:
        "Cancel a contract. Unlocked tokens go to the recipient and the rest returns to the sender. Only allowed if the contract was made cancelable. Previews by default.",
      inputSchema: { id: z.string().describe("Stream (contract) address."), confirm: confirmField },
    },
    safe(async (args) => {
      const stream = await chain.streams.getOne({ id: args.id });
      const decimals = await mintDecimals(chain.connection, stream.mint);
      const unlocked = unlockedNow(stream);
      const toRecipient = BN.max(unlocked.sub(stream.withdrawnAmount), new BN(0));
      const toSender = BN.max(stream.depositedAmount.sub(unlocked), new BN(0));
      enforceLimits(chain.config.limits, { action: "cancel_stream" });
      const summary = {
        action: "cancel_stream",
        cluster: chain.config.cluster,
        id: args.id,
        estimated_to_recipient: fromRaw(toRecipient, decimals),
        estimated_back_to_sender: fromRaw(toSender, decimals),
        cancelable_by_sender: stream.cancelableBySender,
        cancelable_by_recipient: stream.cancelableByRecipient,
      };
      if (!args.confirm) return preview(summary);
      const invoker = loadSigner(chain.config);
      const result = await chain.streams.cancel({ id: args.id }, { invoker });
      return json({ status: "canceled", ...summary, transaction: explorerTx(chain.config, result.txId) });
    }),
  );

  server.registerTool(
    "transfer_stream",
    {
      title: "Move a contract to a new recipient",
      description: "Change who receives a contract's tokens. Only allowed if the contract was made transferable for your role. Previews by default.",
      inputSchema: {
        id: z.string().describe("Stream (contract) address."),
        new_recipient: z.string().describe("Wallet that will receive the contract."),
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      parseAddress(args.new_recipient, "New recipient");
      enforceLimits(chain.config.limits, { action: "transfer_stream", recipients: [args.new_recipient], self: selfAddress(chain) });
      const stream = await chain.streams.getOne({ id: args.id });
      const summary = {
        action: "transfer_stream",
        cluster: chain.config.cluster,
        id: args.id,
        from: stream.recipient,
        to: args.new_recipient,
        transferable_by_sender: stream.transferableBySender,
        transferable_by_recipient: stream.transferableByRecipient,
      };
      if (!args.confirm) return preview(summary);
      const invoker = loadSigner(chain.config);
      const result = await chain.streams.transfer({ id: args.id, newRecipient: args.new_recipient }, { invoker });
      return json({ status: "transferred", ...summary, transaction: explorerTx(chain.config, result.txId) });
    }),
  );
}
