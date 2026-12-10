import BN from "bn.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type Chain, mintDecimals, parseAddress, selfAddress } from "../chain.js";
import { explorerTx, loadSigner } from "../config.js";
import { enforceLimits, withSpend } from "../limits.js";
import { fromRaw, isoTime, parseDuration, resolveStart, toRaw } from "../units.js";
import { confirmField, json, preview, safe } from "./common.js";
import { feeRate } from "./streams.js";

const MAX_NAME_BYTES = 64;

/**
 * Converts "rate per period" into Streamflow's amountPerPeriod for a release step.
 * Rounds down so the stream never pays faster than asked; the effective rate is reported back.
 */
function releaseRate(rateRaw: BN, everySec: number, stepSec: number): BN {
  if (stepSec > everySec) throw new Error("release_every cannot be longer than the rate period.");
  const perStep = rateRaw.muln(stepSec).divn(everySec);
  if (perStep.isZero()) throw new Error("Rate is too small to release anything per step. Use a longer release_every or a higher rate.");
  return perStep;
}

function runsOutAt(startTs: number, depositRaw: BN, perStep: BN, stepSec: number): number {
  return startTs + depositRaw.add(perStep).subn(1).div(perStep).toNumber() * stepSec;
}

export function registerPaymentTools(server: McpServer, chain: Chain): void {
  server.registerTool(
    "create_payment_stream",
    {
      title: "Create a payment stream",
      description:
        "Pay someone continuously, like payroll or a retainer: tokens release at a set rate for as long as the stream is funded. " +
        "Top it up any time with topup_stream; change the rate with update_stream_rate. Previews by default; pass confirm: true to send.",
      inputSchema: {
        recipient: z.string().describe("Wallet that gets paid."),
        mint: z.string().describe("Token to pay in."),
        rate: z.string().describe('Amount paid per rate_period, e.g. "5000".'),
        rate_period: z.string().default("30 days").describe('Period the rate is for, e.g. "30 days", "1 week".'),
        deposit: z.string().describe("Tokens to fund the stream with now. The stream pays until this runs out."),
        release_every: z.string().default("1 day").describe('How often payment unlocks, e.g. "1 hour", "1 day". Shorter is smoother.'),
        start: z.string().optional().describe('"now" (default, about a minute from now), an ISO date or unix seconds.'),
        name: z.string().default("Payment"),
        cancelable_by_sender: z.boolean().default(true),
        allow_rate_change: z.boolean().default(true).describe("Let the sender change the rate later."),
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      parseAddress(args.recipient, "Recipient");
      if (Buffer.byteLength(args.name, "utf8") > MAX_NAME_BYTES) throw new Error(`Name must be at most ${MAX_NAME_BYTES} bytes.`);
      const decimals = await mintDecimals(chain.connection, args.mint);
      const rateRaw = toRaw(args.rate, decimals);
      const deposit = toRaw(args.deposit, decimals);
      if (rateRaw.isZero() || deposit.isZero()) throw new Error("rate and deposit must be more than 0.");
      const everySec = parseDuration(args.rate_period);
      const stepSec = parseDuration(args.release_every);
      if (stepSec <= 0 || everySec <= 0) throw new Error("rate_period and release_every must be longer than 0.");
      const perStep = releaseRate(rateRaw, everySec, stepSec);
      const startTs = resolveStart(args.start);
      const check = { action: "create_payment_stream", mint: args.mint, recipients: [args.recipient], totalRaw: deposit, decimals, self: selfAddress(chain) };
      enforceLimits(chain.config.limits, check);

      const effective = perStep.muln(everySec).divn(stepSec);
      const summary = {
        action: "create_payment_stream",
        cluster: chain.config.cluster,
        recipient: args.recipient,
        mint: args.mint,
        rate: `${fromRaw(effective, decimals)} every ${args.rate_period}`,
        releases: `${fromRaw(perStep, decimals)} every ${args.release_every}`,
        deposit: args.deposit,
        starts_at: isoTime(startTs),
        funded_until: isoTime(runsOutAt(startTs, deposit, perStep, stepSec)),
        cancelable_by_sender: args.cancelable_by_sender,
        rate_can_change: args.allow_rate_change,
        streamflow_fee: await feeRate(chain, "stream"),
        note: effective.eq(rateRaw) ? undefined : "Rate rounded down slightly so it divides evenly into release steps.",
      };
      if (!args.confirm) return preview(summary);

      return withSpend(chain.config.limits, check, async () => {
        const sender = loadSigner(chain.config);
        const result = await chain.streams.create(
          {
            recipient: args.recipient,
            tokenId: args.mint,
            amount: deposit,
            name: args.name,
            start: startTs,
            cliff: startTs,
            cliffAmount: new BN(0),
            amountPerPeriod: perStep,
            period: stepSec,
            canTopup: true,
            canUpdateRate: args.allow_rate_change,
            cancelableBySender: args.cancelable_by_sender,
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
    "topup_stream",
    {
      title: "Top up a payment stream",
      description: "Add tokens to a payment stream so it keeps paying longer. Only works on streams created with top-ups allowed. Previews by default; pass confirm: true to send.",
      inputSchema: {
        id: z.string().describe("Stream (contract) address."),
        amount: z.string().describe('Tokens to add, e.g. "10000".'),
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      parseAddress(args.id, "Stream id");
      const stream = await chain.streams.getOne({ id: args.id });
      if (!stream.canTopup) throw new Error("This stream does not allow top-ups (vesting contracts and locks are fixed).");
      if (stream.closed) throw new Error("This stream is closed.");
      const decimals = await mintDecimals(chain.connection, stream.mint);
      const amount = toRaw(args.amount, decimals);
      if (amount.isZero()) throw new Error("amount must be more than 0.");
      const check = { action: "topup_stream", mint: stream.mint, recipients: [stream.recipient], totalRaw: amount, decimals, self: selfAddress(chain) };
      enforceLimits(chain.config.limits, check);

      const deposited = stream.depositedAmount.add(amount);
      const summary = {
        action: "topup_stream",
        cluster: chain.config.cluster,
        id: args.id,
        recipient: stream.recipient,
        add: args.amount,
        total_deposited_after: fromRaw(deposited, decimals),
        funded_until_after: isoTime(runsOutAt(stream.start, deposited, stream.amountPerPeriod, stream.period)),
      };
      if (!args.confirm) return preview(summary);

      return withSpend(chain.config.limits, check, async () => {
        const invoker = loadSigner(chain.config);
        const result = await chain.streams.topup({ id: args.id, amount }, { invoker });
        return json({ status: "topped_up", ...summary, transaction: explorerTx(chain.config, result.txId) });
      });
    }),
  );

  server.registerTool(
    "update_stream_rate",
    {
      title: "Change a payment stream's rate",
      description: "Change how fast a payment stream pays. Only the sender can, and only if the stream allows rate changes. Previews by default; pass confirm: true to send.",
      inputSchema: {
        id: z.string().describe("Stream (contract) address."),
        rate: z.string().describe('New amount per rate_period, e.g. "6000".'),
        rate_period: z.string().default("30 days"),
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      enforceLimits(chain.config.limits, { action: "update_stream_rate" });
      parseAddress(args.id, "Stream id");
      const stream = await chain.streams.getOne({ id: args.id });
      if (!stream.canTopup) throw new Error("Rate changes are for payment streams; vesting contracts and locks are fixed.");
      const self = selfAddress(chain);
      if (self && stream.sender !== self) throw new Error(`Only the sender (${stream.sender}) can change the rate.`);
      const decimals = await mintDecimals(chain.connection, stream.mint);
      const everySec = parseDuration(args.rate_period);
      const perStep = releaseRate(toRaw(args.rate, decimals), everySec, stream.period);
      const summary = {
        action: "update_stream_rate",
        cluster: chain.config.cluster,
        id: args.id,
        old_release: `${fromRaw(stream.amountPerPeriod, decimals)} every ${stream.period}s`,
        new_release: `${fromRaw(perStep, decimals)} every ${stream.period}s`,
        new_rate: `${fromRaw(perStep.muln(everySec).divn(stream.period), decimals)} every ${args.rate_period}`,
      };
      if (!args.confirm) return preview(summary);

      const invoker = loadSigner(chain.config);
      const result = await chain.streams.update({ id: args.id, amountPerPeriod: perStep }, { invoker });
      return json({ status: "updated", ...summary, transaction: explorerTx(chain.config, result.txId) });
    }),
  );
}
