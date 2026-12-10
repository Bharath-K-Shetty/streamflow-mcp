import BN from "bn.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PublicKey, type Connection, type TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  calcRewards,
  calculateRewardAmountFromRate,
  calculateRewardRateFromAmount,
  calculateStakeWeight,
  deriveFeeValuePDA,
  deriveRewardPoolPDA,
  deriveStakeEntryPDA,
  deriveStakePoolPDA,
  type RewardEntry,
  type RewardPool,
  type StakeEntry,
  type StakePool,
} from "@streamflow/staking";
import type { ProgramAccount } from "@coral-xyz/anchor";
import { type Chain, mintInfo, parseAddress, selfAddress } from "../chain.js";
import { explorerAddress, explorerTx, loadSigner } from "../config.js";
import { enforceLimits, withSpend } from "../limits.js";
import { fromRaw, isoTime, parseDuration, toRaw } from "../units.js";
import { confirmField, json, preview, safe } from "./common.js";

const WEIGHT_ONE = new BN(1_000_000_000);
const FEE_PRECISION = 10_000;

function multiplierText(weight: BN): string {
  return `${(Number(weight.toString()) / 1e9).toFixed(2).replace(/\.?0+$/, "")}x`;
}

function durationText(seconds: number): string {
  if (seconds <= 1) return "no lock";
  if (seconds % 86400 === 0) return `${seconds / 86400} day${seconds === 86400 ? "" : "s"}`;
  if (seconds % 3600 === 0) return `${seconds / 3600} hour${seconds === 3600 ? "" : "s"}`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

async function exists(connection: Connection, key: PublicKey): Promise<boolean> {
  return (await connection.getAccountInfo(key)) !== null;
}

/** Finds the first unused nonce for a PDA. Streamflow PDAs include a nonce so one wallet can own several. */
async function vacantNonce(connection: Connection, derive: (nonce: number) => PublicKey, max: number): Promise<number> {
  for (let n = 0; n < max; n++) {
    if (!(await exists(connection, derive(n)))) return n;
  }
  throw new Error(`No free slot left (tried ${max}).`);
}

function programId(chain: Chain, key: "stakePoolProgram" | "rewardPoolProgram" | "feeManagerProgram"): PublicKey {
  return chain.staking.getCurrentProgramId(key);
}

async function loadPool(chain: Chain, id: string): Promise<StakePool> {
  parseAddress(id, "Stake pool");
  const pool = await chain.staking.programs.stakePoolProgram.account.stakePool.fetchNullable(id);
  if (!pool) throw new Error(`Stake pool ${id} was not found on ${chain.config.cluster}.`);
  return pool;
}

function describeRewardPool(chain: Chain, rp: ProgramAccount<RewardPool>, stakeDecimals: number, rewardDecimals: number) {
  const a = rp.account;
  const funded = a.fundedAmount as BN;
  const claimed = a.claimedAmount as BN;
  return {
    id: rp.publicKey.toBase58(),
    reward_mint: a.mint.toBase58(),
    rate: `${calculateRewardRateFromAmount(a.rewardAmount, stakeDecimals, rewardDecimals)} reward tokens per staked token (at 1x) every ${durationText(a.rewardPeriod.toNumber())}`,
    funded: fromRaw(funded, rewardDecimals),
    claimed: fromRaw(claimed, rewardDecimals),
    remaining: fromRaw(BN.max(funded.sub(claimed), new BN(0)), rewardDecimals),
    clawed_back: !(a.clawedBackTs as BN).isZero(),
    explorer: explorerAddress(chain.config, rp.publicKey.toBase58()),
  };
}

export function registerStakingTools(server: McpServer, chain: Chain): void {
  server.registerTool(
    "create_stake_pool",
    {
      title: "Create a staking pool",
      description:
        "Create a Streamflow staking pool for a token. Holders lock tokens for a chosen time; longer locks can earn a reward multiplier. " +
        "Add rewards afterwards with add_reward_pool and fund_reward_pool. Previews by default; pass confirm: true to send.",
      inputSchema: {
        mint: z.string().describe("Token holders will stake."),
        min_lock: z.string().default("0").describe('Shortest allowed lock, e.g. "0" (no lock) or "7 days".'),
        max_lock: z.string().default("365 days").describe('Longest allowed lock, e.g. "365 days".'),
        max_multiplier: z
          .number()
          .min(1)
          .max(10)
          .default(1)
          .describe("Reward multiplier for the longest lock. 1 means every lock earns the same rate; 2 means the max lock earns double."),
        anyone_can_add_rewards: z.boolean().default(false).describe("If true, anyone can attach a reward pool. Usually leave false."),
        unstake_waiting_period: z
          .string()
          .optional()
          .describe('Optional cooldown: stakers must request an unstake and wait this long, e.g. "7 days". Omit for instant unstake after the lock.'),
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      const { decimals, programId: tokenProgramId } = await mintInfo(chain.connection, args.mint);
      // The program needs a minimum of at least 1 second; "0" means effectively no lock.
      const minLock = Math.max(1, parseDuration(args.min_lock));
      const maxLock = parseDuration(args.max_lock);
      if (maxLock < minLock) throw new Error("max_lock must be at least min_lock.");
      if (maxLock === 0) throw new Error("max_lock must be longer than 0.");
      const maxWeight = new BN(Math.round(args.max_multiplier * 1e9));
      const waitSec = args.unstake_waiting_period ? parseDuration(args.unstake_waiting_period) : 0;
      enforceLimits(chain.config.limits, { action: "create_stake_pool", mint: args.mint });

      const creator = selfAddress(chain);
      const mintKey = parseAddress(args.mint, "Mint");
      const nonce = creator
        ? await vacantNonce(chain.connection, (n) => deriveStakePoolPDA(programId(chain, "stakePoolProgram"), mintKey, new PublicKey(creator), n), 256)
        : 0;
      const summary = {
        action: "create_stake_pool",
        cluster: chain.config.cluster,
        mint: args.mint,
        token_decimals: decimals,
        lock_range: `${durationText(minLock)} to ${durationText(maxLock)}`,
        multiplier: args.max_multiplier === 1 ? "same rate for every lock" : `1x at ${durationText(minLock)}, up to ${args.max_multiplier}x at ${durationText(maxLock)}`,
        anyone_can_add_rewards: args.anyone_can_add_rewards,
        unstake_waiting_period: waitSec ? durationText(waitSec) : "none",
        next_step: "After creating, add a reward pool (add_reward_pool) and fund it (fund_reward_pool), or stakers earn nothing.",
      };
      if (!args.confirm) return preview(summary);

      const invoker = loadSigner(chain.config);
      const result = await chain.staking.createStakePool(
        {
          mint: args.mint,
          nonce,
          minDuration: new BN(minLock),
          maxDuration: new BN(maxLock),
          maxWeight,
          permissionless: args.anyone_can_add_rewards,
          unstakePeriod: waitSec ? new BN(waitSec) : null,
          tokenProgramId,
        },
        { invoker },
      );
      const id = result.metadataId.toString();
      return json({ status: "created", ...summary, stake_pool: id, pool: explorerAddress(chain.config, id), transaction: explorerTx(chain.config, result.txId) });
    }),
  );

  server.registerTool(
    "add_reward_pool",
    {
      title: "Add rewards to a staking pool",
      description:
        "Attach a reward pool to a staking pool: stakers earn reward_rate reward tokens per staked token (at 1x) every period. " +
        "The reward token can be the staked token itself or a different one. Fund it afterwards with fund_reward_pool. Previews by default; pass confirm: true to send.",
      inputSchema: {
        stake_pool: z.string().describe("Staking pool address."),
        reward_mint: z.string().describe("Token paid out as rewards."),
        reward_rate: z.string().describe('Reward tokens per 1 staked token per period, e.g. "0.001".'),
        period: z.string().default("1 day").describe('How often rewards accrue, e.g. "1 day".'),
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      const pool = await loadPool(chain, args.stake_pool);
      const stake = await mintInfo(chain.connection, pool.mint.toBase58());
      const reward = await mintInfo(chain.connection, args.reward_mint);
      const rate = Number(args.reward_rate);
      if (!(rate > 0)) throw new Error("reward_rate must be a positive number.");
      const rewardAmount = calculateRewardAmountFromRate(rate, stake.decimals, reward.decimals);
      if (rewardAmount.isZero()) throw new Error("This rate is too small for these token decimals. Use a larger reward_rate.");
      const period = parseDuration(args.period);
      if (period <= 0) throw new Error("period must be longer than 0.");
      enforceLimits(chain.config.limits, { action: "add_reward_pool", mint: args.reward_mint });

      const self = selfAddress(chain);
      if (self && !pool.permissionless && pool.creator.toBase58() !== self) {
        throw new Error(`Only the pool creator (${pool.creator.toBase58()}) can add reward pools to this staking pool.`);
      }
      const rewardMintKey = parseAddress(args.reward_mint, "Reward mint");
      const nonce = await vacantNonce(
        chain.connection,
        (n) => deriveRewardPoolPDA(programId(chain, "rewardPoolProgram"), new PublicKey(args.stake_pool), rewardMintKey, n),
        256,
      );
      const example = 1000;
      const summary = {
        action: "add_reward_pool",
        cluster: chain.config.cluster,
        stake_pool: args.stake_pool,
        staked_token: pool.mint.toBase58(),
        reward_mint: args.reward_mint,
        rate: `${calculateRewardRateFromAmount(rewardAmount, stake.decimals, reward.decimals)} per staked token every ${durationText(period)}`,
        example: `${example} tokens staked at 1x earn about ${calculateRewardRateFromAmount(rewardAmount, stake.decimals, reward.decimals) * example} reward tokens every ${durationText(period)}`,
        next_step: "Fund the pool with fund_reward_pool so there is something to pay out.",
      };
      if (!args.confirm) return preview(summary);

      const invoker = loadSigner(chain.config);
      const result = await chain.staking.createRewardPool(
        {
          stakePool: args.stake_pool,
          stakePoolMint: pool.mint,
          stakePoolNonce: pool.nonce,
          rewardMint: args.reward_mint,
          nonce,
          rewardAmount,
          rewardPeriod: new BN(period),
          permissionless: false,
          lastClaimPeriodOpt: null,
          tokenProgramId: reward.programId,
        },
        { invoker },
      );
      const id = result.metadataId.toString();
      return json({ status: "created", ...summary, reward_pool: id, explorer: explorerAddress(chain.config, id), transaction: explorerTx(chain.config, result.txId) });
    }),
  );

  server.registerTool(
    "fund_reward_pool",
    {
      title: "Fund a reward pool",
      description: "Deposit reward tokens into a staking reward pool so stakers can claim them. Previews by default; pass confirm: true to send.",
      inputSchema: {
        reward_pool: z.string().describe("Reward pool address (from add_reward_pool or get_stake_pool)."),
        amount: z.string().describe('Reward tokens to deposit, e.g. "50000".'),
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      parseAddress(args.reward_pool, "Reward pool");
      const account = await chain.staking.programs.rewardPoolProgram.account.rewardPool.fetchNullable(args.reward_pool);
      if (!account) throw new Error(`Reward pool ${args.reward_pool} was not found on ${chain.config.cluster}.`);
      const rp = { publicKey: new PublicKey(args.reward_pool), account };
      const stakePool = await loadPool(chain, rp.account.stakePool.toBase58());
      const rewardMint = rp.account.mint.toBase58();
      const reward = await mintInfo(chain.connection, rewardMint);
      const total = toRaw(args.amount, reward.decimals);
      if (total.isZero()) throw new Error("amount must be more than 0.");
      const check = { action: "fund_reward_pool", mint: rewardMint, totalRaw: total, decimals: reward.decimals };
      enforceLimits(chain.config.limits, check);

      const self = selfAddress(chain);
      let feePct: number | null = null;
      let feeValue: PublicKey | null = null;
      if (self) {
        const perWallet = await chain.staking.getFeeValueIfExists(self);
        if (perWallet) feeValue = deriveFeeValuePDA(programId(chain, "feeManagerProgram"), new PublicKey(self));
        const fee = perWallet ?? (await chain.staking.getDefaultFeeValue());
        feePct = Number(fee.streamflowFee.toString()) / (FEE_PRECISION / 100);
      }
      const summary = {
        action: "fund_reward_pool",
        cluster: chain.config.cluster,
        reward_pool: args.reward_pool,
        stake_pool: rp.account.stakePool.toBase58(),
        reward_mint: rewardMint,
        amount: args.amount,
        streamflow_fee: feePct === null ? "unknown until a wallet is configured" : `${feePct}%`,
        already_funded: fromRaw(rp.account.fundedAmount, reward.decimals),
      };
      if (!args.confirm) return preview(summary);

      return withSpend(chain.config.limits, check, async () => {
        const invoker = loadSigner(chain.config);
        const result = await chain.staking.fundPool(
          {
            stakePool: rp.account.stakePool,
            stakePoolMint: stakePool.mint,
            rewardMint,
            nonce: rp.account.nonce,
            amount: total,
            feeValue,
            tokenProgramId: reward.programId,
          },
          { invoker },
        );
        return json({ status: "funded", ...summary, transaction: explorerTx(chain.config, result.txId) });
      });
    }),
  );

  server.registerTool(
    "stake",
    {
      title: "Stake tokens",
      description:
        "Stake tokens into a Streamflow staking pool for a lock period. Tokens can be unstaked after the lock ends. " +
        "Reward tracking is set up for every reward pool at the same time. Previews by default; pass confirm: true to send.",
      inputSchema: {
        stake_pool: z.string().describe("Staking pool address."),
        amount: z.string().describe('Tokens to stake, e.g. "1000".'),
        lock: z.string().describe('How long to lock, e.g. "30 days". Must be within the pool\'s lock range.'),
        confirm: confirmField,
      },
    },
    safe(async (args) => {
      const pool = await loadPool(chain, args.stake_pool);
      const mint = pool.mint.toBase58();
      const { decimals, programId: tokenProgramId } = await mintInfo(chain.connection, mint);
      const total = toRaw(args.amount, decimals);
      if (total.isZero()) throw new Error("amount must be more than 0.");
      const lock = parseDuration(args.lock);
      const min = pool.minDuration.toNumber();
      const max = pool.maxDuration.toNumber();
      if (lock < min || lock > max) throw new Error(`lock must be between ${durationText(min)} and ${durationText(max)} for this pool.`);
      const check = { action: "stake", mint, totalRaw: total, decimals };
      enforceLimits(chain.config.limits, check);

      const rewardPools = await chain.staking.searchRewardPools({ stakePool: new PublicKey(args.stake_pool) });
      const weight = calculateStakeWeight(pool.minDuration, pool.maxDuration, pool.maxWeight, new BN(lock));
      const unlockTs = Math.floor(Date.now() / 1000) + lock;
      const summary = {
        action: "stake",
        cluster: chain.config.cluster,
        stake_pool: args.stake_pool,
        mint,
        amount: args.amount,
        lock: durationText(lock),
        unlocks_at: isoTime(unlockTs),
        reward_multiplier: multiplierText(weight),
        reward_pools: rewardPools.length,
        note: rewardPools.length === 0 ? "This pool has no reward pools yet, so staking earns nothing until the creator adds one." : undefined,
      };
      if (!args.confirm) return preview(summary);

      return withSpend(chain.config.limits, check, async () => {
        const invoker = loadSigner(chain.config);
        const staker = invoker.publicKey;
        const poolKey = new PublicKey(args.stake_pool);
        const nonce = await vacantNonce(chain.connection, (n) => deriveStakeEntryPDA(programId(chain, "stakePoolProgram"), poolKey, staker, n), 1000);

        // Streamflow's staking instructions expect these token accounts to exist already.
        const setup: TransactionInstruction[] = [
          ataIx(staker, pool.stakeMint, tokenProgramId),
          ...(await Promise.all(
            rewardPools.map(async (rp) => ataIx(staker, rp.account.mint, (await mintInfo(chain.connection, rp.account.mint.toBase58())).programId)),
          )),
        ];
        const { ixs } = await chain.staking.prepareStakeAndCreateEntriesInstructions(
          {
            stakePool: poolKey,
            stakePoolMint: pool.mint,
            amount: total,
            duration: new BN(lock),
            nonce,
            tokenProgramId,
            rewardPools: await Promise.all(
              rewardPools.map(async (rp) => ({
                nonce: rp.account.nonce,
                mint: rp.account.mint,
                rewardPoolType: "fixed" as const,
                tokenProgramId: (await mintInfo(chain.connection, rp.account.mint.toBase58())).programId,
              })),
            ),
          },
          { invoker },
        );
        const { signature } = await chain.staking.execute([...setup, ...ixs], { invoker });
        const entry = deriveStakeEntryPDA(programId(chain, "stakePoolProgram"), poolKey, staker, nonce).toBase58();
        return json({ status: "staked", ...summary, stake_entry: entry, transaction: explorerTx(chain.config, signature) });
      });
    }),
  );

  server.registerTool(
    "list_stakes",
    {
      title: "List stakes",
      description: "List a wallet's stakes (defaults to this wallet): amount, unlock time, multiplier and claimable rewards.",
      inputSchema: {
        wallet: z.string().optional().describe("Wallet to look up. Defaults to the server's wallet."),
        stake_pool: z.string().optional().describe("Only show stakes in this pool."),
      },
      annotations: { readOnlyHint: true },
    },
    safe(async (args) => {
      const wallet = args.wallet ?? loadSigner(chain.config).publicKey.toBase58();
      parseAddress(wallet, "Wallet");
      const criteria: { authority: PublicKey; stakePool?: PublicKey } = { authority: new PublicKey(wallet) };
      if (args.stake_pool) criteria.stakePool = parseAddress(args.stake_pool, "Stake pool");
      const entries = await chain.staking.searchStakeEntries(criteria);
      const out = [];
      for (const e of entries) out.push(publicView(await describeStake(chain, e)));
      return json({ wallet, cluster: chain.config.cluster, count: out.length, stakes: out });
    }),
  );

  server.registerTool(
    "get_stake_pool",
    {
      title: "Get a staking pool",
      description: "Show a staking pool's settings, total staked and its reward pools (rate, funded, claimed, remaining).",
      inputSchema: { id: z.string().describe("Staking pool address.") },
      annotations: { readOnlyHint: true },
    },
    safe(async (args) => {
      const pool = await loadPool(chain, args.id);
      const stake = await mintInfo(chain.connection, pool.mint.toBase58());
      const rewardPools = await chain.staking.searchRewardPools({ stakePool: new PublicKey(args.id) });
      const rewards = [];
      for (const rp of rewardPools) {
        rewards.push(describeRewardPool(chain, rp, stake.decimals, (await mintInfo(chain.connection, rp.account.mint.toBase58())).decimals));
      }
      return json({
        id: args.id,
        cluster: chain.config.cluster,
        mint: pool.mint.toBase58(),
        creator: pool.creator.toBase58(),
        lock_range: `${durationText(pool.minDuration.toNumber())} to ${durationText(pool.maxDuration.toNumber())}`,
        max_multiplier: multiplierText(pool.maxWeight),
        total_staked: fromRaw(pool.totalStake, stake.decimals),
        unstake_waiting_period: pool.unstakePeriod.isZero() ? "none" : durationText(pool.unstakePeriod.toNumber()),
        anyone_can_add_rewards: pool.permissionless,
        reward_pools: rewards,
        explorer: explorerAddress(chain.config, args.id),
      });
    }),
  );

  server.registerTool(
    "find_stake_pools",
    {
      title: "Find staking pools",
      description: "Find Streamflow staking pools for a token and/or created by a wallet.",
      inputSchema: {
        mint: z.string().optional().describe("Staked token."),
        creator: z.string().optional().describe("Pool creator wallet."),
      },
      annotations: { readOnlyHint: true },
    },
    safe(async (args) => {
      if (!args.mint && !args.creator) throw new Error("Give mint, creator or both.");
      const criteria: { mint?: PublicKey; creator?: PublicKey } = {};
      if (args.mint) criteria.mint = parseAddress(args.mint, "Mint");
      if (args.creator) criteria.creator = parseAddress(args.creator, "Creator");
      const pools = await chain.staking.searchStakePools(criteria);
      const out = [];
      for (const p of pools.slice(0, 50)) {
        const d = (await mintInfo(chain.connection, p.account.mint.toBase58())).decimals;
        out.push({
          id: p.publicKey.toBase58(),
          mint: p.account.mint.toBase58(),
          creator: p.account.creator.toBase58(),
          total_staked: fromRaw(p.account.totalStake, d),
          lock_range: `${durationText(p.account.minDuration.toNumber())} to ${durationText(p.account.maxDuration.toNumber())}`,
        });
      }
      return json({ cluster: chain.config.cluster, count: pools.length, shown: out.length, pools: out });
    }),
  );

  server.registerTool(
    "claim_staking_rewards",
    {
      title: "Claim staking rewards",
      description: "Claim the rewards a stake has earned so far, from every reward pool of its staking pool. Previews by default; pass confirm: true to send.",
      inputSchema: { stake_entry: z.string().describe("Stake entry address (from stake or list_stakes)."), confirm: confirmField },
    },
    safe(async (args) => {
      enforceLimits(chain.config.limits, { action: "claim_staking_rewards" });
      const { entry, info } = await loadOwnStake(chain, args.stake_entry);
      const claimable = info.rewards.filter((r) => r.claimable_raw.gtn(0));
      const summary = {
        action: "claim_staking_rewards",
        cluster: chain.config.cluster,
        stake_entry: args.stake_entry,
        rewards: info.rewards.map(({ claimable_raw: _r, ...rest }) => rest),
      };
      if (claimable.length === 0) throw new Error("Nothing to claim yet for this stake.");
      if (!args.confirm) return preview(summary);

      const invoker = loadSigner(chain.config);
      const ixs: TransactionInstruction[] = [];
      for (const r of claimable) {
        const { programId: tokenProgramId } = await mintInfo(chain.connection, r.reward_mint);
        ixs.push(ataIx(invoker.publicKey, new PublicKey(r.reward_mint), tokenProgramId));
        const base = {
          stakePool: entry.stakePool,
          stakePoolMint: info.pool.mint,
          depositNonce: entry.nonce,
          rewardPoolNonce: r.nonce,
          rewardMint: r.reward_mint,
          tokenProgramId,
          rewardPoolType: "fixed" as const,
        };
        if (!r.tracked) ixs.push(...(await chain.staking.prepareCreateRewardEntryInstructions(base, { invoker })).ixs);
        ixs.push(...(await chain.staking.prepareClaimRewardsInstructions(base, { invoker })).ixs);
      }
      const { signature } = await chain.staking.execute(ixs, { invoker });
      return json({ status: "claimed", ...summary, transaction: explorerTx(chain.config, signature) });
    }),
  );

  server.registerTool(
    "unstake",
    {
      title: "Unstake tokens",
      description:
        "Unstake a stake whose lock has ended: claims its rewards, returns the staked tokens and closes the stake. " +
        "If the pool has an unstake waiting period, the first call requests the unstake and a second call after the wait completes it. Previews by default; pass confirm: true to send.",
      inputSchema: { stake_entry: z.string().describe("Stake entry address (from stake or list_stakes)."), confirm: confirmField },
    },
    safe(async (args) => {
      enforceLimits(chain.config.limits, { action: "unstake" });
      const { entry, info } = await loadOwnStake(chain, args.stake_entry);
      if (!entry.closedTs.isZero()) throw new Error("This stake is already closed.");
      const unlockTs = entry.createdTs.add(entry.duration).toNumber();
      const now = Math.floor(Date.now() / 1000);
      if (now < unlockTs) throw new Error(`Still locked until ${isoTime(unlockTs)}.`);
      const waitSec = info.pool.unstakePeriod.toNumber();
      if (waitSec > 0 && entry.unstakeTs.isZero()) {
        // Pools with a cooldown need two steps: request now, unstake after the waiting period.
        const summary = {
          action: "request_unstake",
          cluster: chain.config.cluster,
          stake_entry: args.stake_entry,
          waiting_period: durationText(waitSec),
          next_step: `This pool has an unstake waiting period. This call starts it; run unstake again after about ${isoTime(now + waitSec)} to get the tokens back.`,
        };
        if (!args.confirm) return preview(summary);
        const invoker = loadSigner(chain.config);
        const ix = await chain.staking.programs.stakePoolProgram.methods
          .requestUnstake()
          .accountsPartial({ stakePool: entry.stakePool, stakeEntry: new PublicKey(args.stake_entry), authority: invoker.publicKey })
          .instruction();
        const { signature } = await chain.staking.execute([ix], { invoker });
        return json({ status: "unstake_requested", ...summary, transaction: explorerTx(chain.config, signature) });
      }
      if (waitSec > 0) {
        const readyAt = entry.unstakeTs.toNumber() + waitSec;
        if (now < readyAt) throw new Error(`Unstake already requested. The waiting period ends at ${isoTime(readyAt)}.`);
      }
      const summary = {
        action: "unstake",
        cluster: chain.config.cluster,
        stake_entry: args.stake_entry,
        returns: info.amount,
        rewards_claimed_too: info.rewards.filter((r) => r.tracked).map(({ claimable_raw: _r, ...rest }) => rest),
      };
      if (!args.confirm) return preview(summary);

      const invoker = loadSigner(chain.config);
      const { programId: tokenProgramId } = await mintInfo(chain.connection, info.pool.mint.toBase58());
      const tracked = info.rewards.filter((r) => r.tracked);
      const setup = await Promise.all(
        tracked.map(async (r) => ataIx(invoker.publicKey, new PublicKey(r.reward_mint), (await mintInfo(chain.connection, r.reward_mint)).programId)),
      );
      const { ixs } = await chain.staking.prepareUnstakeAndClaimInstructions(
        {
          stakePool: entry.stakePool,
          stakePoolMint: info.pool.mint,
          nonce: entry.nonce,
          tokenProgramId,
          rewardPools: await Promise.all(
            tracked.map(async (r) => ({
              nonce: r.nonce,
              mint: r.reward_mint,
              rewardPoolType: "fixed" as const,
              tokenProgramId: (await mintInfo(chain.connection, r.reward_mint)).programId,
            })),
          ),
        },
        { invoker },
      );
      const { signature } = await chain.staking.execute([...setup, ...ixs], { invoker });
      return json({ status: "unstaked", ...summary, transaction: explorerTx(chain.config, signature) });
    }),
  );
}

function publicView(info: Awaited<ReturnType<typeof describeStake>>) {
  const { pool: _pool, rewards, ...rest } = info;
  return { ...rest, rewards: rewards.map(({ claimable_raw: _raw, nonce: _nonce, ...r }) => r) };
}

function ataIx(owner: PublicKey, mint: PublicKey, tokenProgramId: PublicKey): TransactionInstruction {
  return createAssociatedTokenAccountIdempotentInstruction(owner, getAssociatedTokenAddressSync(mint, owner, true, tokenProgramId), owner, mint, tokenProgramId);
}

async function loadOwnStake(chain: Chain, id: string) {
  parseAddress(id, "Stake entry");
  const entry = await chain.staking.programs.stakePoolProgram.account.stakeEntry.fetchNullable(id);
  if (!entry) throw new Error(`Stake entry ${id} was not found on ${chain.config.cluster}.`);
  const self = loadSigner(chain.config).publicKey.toBase58();
  if (entry.authority.toBase58() !== self) throw new Error(`This stake belongs to ${entry.authority.toBase58()}, not this server's wallet.`);
  const info = await describeStake(chain, { publicKey: new PublicKey(id), account: entry });
  return { entry, info };
}

async function describeStake(chain: Chain, e: ProgramAccount<StakeEntry>) {
  const a = e.account;
  const pool = await chain.staking.getStakePool(a.stakePool);
  const stake = await mintInfo(chain.connection, pool.mint.toBase58());
  const rewardPools = await chain.staking.searchRewardPools({ stakePool: a.stakePool });
  const rewardEntries = await chain.staking.searchRewardEntries({ stakeEntry: e.publicKey });
  const unlockTs = a.createdTs.add(a.duration).toNumber();
  const now = Math.floor(Date.now() / 1000);
  const rewards = [];
  for (const rp of rewardPools) {
    const re = rewardEntries.find((r) => r.account.rewardPool.equals(rp.publicKey)) as ProgramAccount<RewardEntry> | undefined;
    const d = (await mintInfo(chain.connection, rp.account.mint.toBase58())).decimals;
    let claimable = new BN(0);
    try {
      claimable = calcRewards(re, e, rp);
    } catch {
      // A stake that predates a reward entry can't be valued locally; it shows as 0 until tracked.
    }
    const remaining = BN.max(rp.account.fundedAmount.sub(rp.account.claimedAmount), new BN(0));
    rewards.push({
      reward_pool: rp.publicKey.toBase58(),
      reward_mint: rp.account.mint.toBase58(),
      nonce: rp.account.nonce as number,
      tracked: Boolean(re),
      claimable: fromRaw(BN.min(claimable, remaining), d),
      claimed: re ? fromRaw(re.account.claimedAmount, d) : "0",
      claimable_raw: BN.min(claimable, remaining),
    });
  }
  return {
    stake_entry: e.publicKey.toBase58(),
    stake_pool: a.stakePool.toBase58(),
    pool,
    amount: fromRaw(a.amount, stake.decimals),
    multiplier: multiplierText(a.effectiveAmount.mul(WEIGHT_ONE).div(BN.max(a.amount, new BN(1)))),
    staked_at: isoTime(a.createdTs.toNumber()),
    unlocks_at: isoTime(unlockTs),
    status: !a.closedTs.isZero() ? "closed" : now >= unlockTs ? "unlocked, can unstake" : "locked",
    rewards,
  };
}
