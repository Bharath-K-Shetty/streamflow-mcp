import { Connection, PublicKey } from "@solana/web3.js";
import { getMint, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { SolanaStreamClient } from "@streamflow/stream";
import { SolanaDistributorClient } from "@streamflow/distributor/solana";
import { SolanaStakingClient } from "@streamflow/staking";
import { type Config, loadSigner } from "./config.js";

export interface Chain {
  config: Config;
  connection: Connection;
  streams: SolanaStreamClient;
  distributor: SolanaDistributorClient;
  staking: SolanaStakingClient;
}

export function createChain(config: Config): Chain {
  const connection = new Connection(config.rpcUrl, "confirmed");
  return {
    config,
    connection,
    streams: new SolanaStreamClient(config.rpcUrl, config.sdkCluster, "confirmed"),
    distributor: new SolanaDistributorClient({
      clusterUrl: config.rpcUrl,
      cluster: config.sdkCluster,
      apiUrl: "https://api-public.streamflow.finance",
    }),
    staking: new SolanaStakingClient({ clusterUrl: config.rpcUrl, cluster: config.sdkCluster, commitment: "confirmed" }),
  };
}

export function parseAddress(value: string, label: string): PublicKey {
  try {
    return new PublicKey(value);
  } catch {
    throw new Error(`${label} "${value}" is not a valid Solana address.`);
  }
}

export interface MintInfo {
  decimals: number;
  programId: PublicKey;
}

const mintCache = new Map<string, MintInfo>();

/** Reads a mint's decimals and token program, for both SPL Token and Token-2022 mints. */
export async function mintInfo(connection: Connection, mint: string): Promise<MintInfo> {
  const cached = mintCache.get(mint);
  if (cached) return cached;
  const key = parseAddress(mint, "Token mint");
  const info = await connection.getAccountInfo(key);
  if (!info) throw new Error(`Token mint ${mint} was not found on this cluster.`);
  const programId = info.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const decimals = (await getMint(connection, key, "confirmed", programId)).decimals;
  const result = { decimals, programId };
  mintCache.set(mint, result);
  return result;
}

export async function mintDecimals(connection: Connection, mint: string): Promise<number> {
  return (await mintInfo(connection, mint)).decimals;
}

/** The signing wallet's address, or undefined if no keypair is configured yet (previews still work without one). */
export function selfAddress(chain: Chain): string | undefined {
  try {
    return loadSigner(chain.config).publicKey.toBase58();
  } catch {
    return undefined;
  }
}
