# streamflow-mcp

An MCP server that lets AI agents (Claude, Cursor, any MCP client) **create and manage** [Streamflow](https://streamflow.finance) vesting contracts, token locks, airdrops, staking pools and payment streams on Solana.

![Claude Code creating a Streamflow vesting contract on devnet with streamflow-mcp](assets/demo.gif)

> "Vest 1,200,000 tokens to this wallet over 12 months with a 3 month cliff."
>
> "Airdrop to everyone in `holders.csv`, half now and half vesting over 6 months."
>
> "What can I withdraw from my vesting contracts right now?"

Existing tools such as Vestream's MCP *read* vesting data. This one *acts*: it builds, previews, signs and sends Streamflow transactions with your wallet.

## Tools

| Tool | What it does |
|---|---|
| `get_wallet` | Wallet, cluster and SOL balance the server is using |
| `create_vesting` | Vest tokens to one wallet: optional cliff, then steady unlocks |
| `create_vesting_batch` | Same schedule for many wallets, inline or from a CSV |
| `create_token_lock` | Lock tokens until a date, then unlock all at once. Can't be canceled or moved. |
| `get_stream` | A contract's state: unlocked so far, withdrawn, available now, schedule |
| `list_streams` | Contracts a wallet sends or receives |
| `withdraw_stream` | Withdraw unlocked tokens |
| `cancel_stream` | Cancel a contract: unlocked tokens go to the recipient, the rest back to the sender |
| `transfer_stream` | Move a contract to a new recipient |
| `create_airdrop` | Airdrop to thousands of wallets, with an optional part that vests over time |
| `list_airdrops` | Airdrops a wallet created, with claim progress |
| `get_airdrop` | Airdrop totals, claims and timing |
| `claim_airdrop` | Claim your share |
| `clawback_airdrop` | Return unclaimed tokens to the creator after the clawback date |
| **Staking** | |
| `create_stake_pool` | Staking pool for a token: lock range, an optional multiplier for longer locks, and an optional unstake waiting period |
| `add_reward_pool` | Rewards for stakers: a rate per staked token per period, in any token |
| `fund_reward_pool` | Deposit reward tokens (shows Streamflow's fee first) |
| `stake` | Stake for a lock period; reward tracking is set up in the same transaction |
| `list_stakes` | A wallet's stakes: amount, unlock time, multiplier, claimable rewards |
| `get_stake_pool` / `find_stake_pools` | Pool settings, total staked, reward pools and what's left in them |
| `claim_staking_rewards` | Claim earned rewards from every reward pool |
| `unstake` | After the lock ends: claim rewards, return the tokens, close the stake. Handles pools with an unstake waiting period (request first, then unstake). |
| **Payment streams** | |
| `create_payment_stream` | Payroll-style: pay a rate (e.g. 5,000 a month) for as long as it's funded |
| `topup_stream` | Add funds so it keeps paying |
| `update_stream_rate` | Change the rate (sender only) |

Create previews show Streamflow's protocol fee rate, read from its on-chain fee config.

Amounts are in whole tokens (`"2.5"`), durations in plain English (`"12 months"`, `"90 days"`), and times are `"now"`, an ISO date, or unix seconds.

## Safety

This server signs transactions that move tokens, so:

- **Devnet by default.** Mainnet needs both `STREAMFLOW_CLUSTER=mainnet` and `STREAMFLOW_ALLOW_MAINNET=true`.
- **Every write previews first.** Without `confirm: true`, a tool only returns what it *would* do. Nothing is signed.
- **Your key stays local.** The keypair is read from a file on your machine and is never sent to the AI or any API.
- **No API key needed.** Airdrop Merkle trees and proofs are built locally, and every proof is checked against the root before anything is sent.

### Spending limits

The preview step guards against mistakes, but `confirm` is a tool argument, so an agent that has been prompt-injected could pass it itself. For hard limits, set them in the server's environment. The agent cannot see past or change these, and `confirm: true` does not bypass them:

| Variable | Effect |
|---|---|
| `STREAMFLOW_MAX_AMOUNT` | Max tokens one tool call can move, e.g. `10000`. Batch vesting and airdrops count their full total. |
| `STREAMFLOW_MAX_DAILY` | Max tokens of each mint sent in any rolling 24 hours, across all calls. Stops a hijacked agent from splitting a large send into many small ones. |
| `STREAMFLOW_ALLOWED_RECIPIENTS` | Comma-separated wallets that streams, locks, airdrops and transfers may go to. Your own wallet is always allowed. |
| `STREAMFLOW_ALLOWED_MINTS` | Comma-separated token mints that may be used. |
| `STREAMFLOW_READ_ONLY` | `true` blocks every write. Useful for a reporting-only agent. |

Limits are checked before the preview and again right before signing, so a blocked call never reaches signing. `get_wallet` shows the active limits. For mainnet, setting at least `STREAMFLOW_MAX_AMOUNT`, `STREAMFLOW_MAX_DAILY` and `STREAMFLOW_ALLOWED_MINTS` is recommended, and keep your MCP client's per-tool approval prompt on.

The daily cap is tracked in `spend-ledger.json` in the data directory. The amount is recorded before the transaction is sent, so parallel calls cannot both slip under the cap. If a send fails in simulation it is refunded; any other failure keeps counting, because the transaction may have landed.

**Limits only hold if the agent cannot edit them.** If your agent also has shell or file access (Claude Code, Cursor), it could in principle change the MCP config or the ledger. For real funds, deny the agent write access to your MCP config and the data directory, or run the server for an agent that has no shell access.

The on-chain programs are Streamflow's own audited programs. This server is a client for them and is **not affiliated with Streamflow**. On mainnet, Streamflow's normal protocol fees apply.

## Setup

Needs Node 20+ and a Solana keypair file. Start with a devnet keypair.

### Claude Code

```bash
claude mcp add streamflow -e STREAMFLOW_KEYPAIR=/path/to/devnet-keypair.json -- npx -y streamflow-mcp
```

### Claude Desktop, Cursor and other clients

```json
{
  "mcpServers": {
    "streamflow": {
      "command": "npx",
      "args": ["-y", "streamflow-mcp"],
      "env": {
        "STREAMFLOW_CLUSTER": "devnet",
        "STREAMFLOW_KEYPAIR": "/absolute/path/to/devnet-keypair.json"
      }
    }
  }
}
```

### From source

```bash
git clone https://github.com/Bharath-K-Shetty/streamflow-mcp
cd streamflow-mcp
npm install && npm run build
# then use "command": "node", "args": ["/absolute/path/to/streamflow-mcp/dist/index.js"]
```

### Environment variables

| Variable | Default | |
|---|---|---|
| `STREAMFLOW_CLUSTER` | `devnet` | `devnet` or `mainnet` |
| `STREAMFLOW_ALLOW_MAINNET` | unset | Must be `true` to use mainnet |
| `STREAMFLOW_KEYPAIR` | `~/.config/solana/id.json` | Solana keypair JSON used to sign |
| `STREAMFLOW_RPC_URL` | public RPC | Use a dedicated RPC (Helius, Triton, etc.) for anything serious |
| `STREAMFLOW_DATA_DIR` | `~/.streamflow-mcp` | Where airdrop proofs are saved |
| `STREAMFLOW_MAX_AMOUNT` | unset | Max tokens per tool call (see [Spending limits](#spending-limits)) |
| `STREAMFLOW_MAX_DAILY` | unset | Max tokens per mint in a rolling 24 hours |
| `STREAMFLOW_ALLOWED_RECIPIENTS` | unset | Wallet allowlist |
| `STREAMFLOW_ALLOWED_MINTS` | unset | Token mint allowlist |
| `STREAMFLOW_READ_ONLY` | unset | `true` disables all writes |

## How schedules map to Streamflow

Streamflow streams start at the cliff, release `cliffAmount` there, then release `amountPerPeriod` every `period` seconds. `create_vesting` converts a plain schedule into that shape:

- **12 months, 3 month cliff, 1,200,000 tokens:** 300,000 unlock at month 3, then the rest daily until month 12.
- The per-period amount is rounded up, so the schedule never finishes later than asked.
- `"now"` means about a minute from now, because Streamflow rejects start times already in the past when the transaction lands.

## Airdrops

`create_airdrop` builds the Merkle tree for Streamflow's `merkle_distributor` program locally:

```
leaf = sha256(0x00 || sha256(claimant || u64le(amount_unlocked) || u64le(amount_locked)))
node = sha256(0x01 || min(a, b) || max(a, b))
```

The proofs are saved to `~/.streamflow-mcp/airdrops/<airdrop_id>.json` **before** the transaction is sent, so they can't be lost. Share each recipient's row with them so they can claim, or build a claim page on top of the file.

CSV format: `wallet,amount[,locked_amount]` in whole tokens, header optional.

## Testing

```bash
npm test              # unit tests: amounts, durations, schedules, Merkle proofs, config guards, limits
npm run e2e           # full run on devnet through the real MCP server
npm run e2e:limits    # devnet check that limits block calls even with confirm: true
npm run e2e:staking   # pool, rewards, stake, claim and unstake on devnet
npm run e2e:payments  # payment stream create, top-up, rate change and withdraw on devnet
```

`npm run e2e` starts the server twice over stdio, once as a sender and once as a recipient, and runs every tool on devnet. It covers vesting create, preview, list, withdraw and transfer; batch create and cancel; a token lock and a refused cancel; and an airdrop with two real on-chain claims using locally built proofs. It needs `.devnet/sender.json`, `.devnet/recipient.json` (funded with devnet SOL) and `.devnet/mint.txt` (a mint the sender holds).

## Not yet supported

- Price-based (aligned) vesting and airdrops
- Dynamic (governance) reward pools
- Airdrops with KYC
- Launchpad

PRs welcome.

## License

MIT
