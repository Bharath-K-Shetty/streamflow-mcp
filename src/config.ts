import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Keypair, clusterApiUrl } from "@solana/web3.js";
import { ICluster } from "@streamflow/common";
import { type Limits, parseLimits } from "./limits.js";

export type ClusterName = "devnet" | "mainnet";

export interface Config {
  cluster: ClusterName;
  sdkCluster: ICluster;
  rpcUrl: string;
  keypairPath: string;
  dataDir: string;
  limits: Limits;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const raw = (env.STREAMFLOW_CLUSTER ?? "devnet").toLowerCase();
  const cluster: ClusterName = raw === "mainnet" || raw === "mainnet-beta" ? "mainnet" : raw === "devnet" ? "devnet" : invalidCluster(raw);

  if (cluster === "mainnet" && env.STREAMFLOW_ALLOW_MAINNET !== "true") {
    throw new Error(
      "Mainnet is disabled by default. Set STREAMFLOW_ALLOW_MAINNET=true together with STREAMFLOW_CLUSTER=mainnet to use real funds.",
    );
  }

  const dataDir = expandHome(env.STREAMFLOW_DATA_DIR ?? join("~", ".streamflow-mcp"));
  return {
    cluster,
    sdkCluster: cluster === "mainnet" ? ICluster.Mainnet : ICluster.Devnet,
    rpcUrl: env.STREAMFLOW_RPC_URL ?? clusterApiUrl(cluster === "mainnet" ? "mainnet-beta" : "devnet"),
    keypairPath: expandHome(env.STREAMFLOW_KEYPAIR ?? join("~", ".config", "solana", "id.json")),
    dataDir,
    limits: parseLimits(env, join(dataDir, "spend-ledger.json")),
  };
}

function invalidCluster(raw: string): never {
  throw new Error(`Unknown STREAMFLOW_CLUSTER "${raw}". Use "devnet" or "mainnet".`);
}

function expandHome(p: string): string {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

let cachedSigner: Keypair | undefined;

/** Loads the signing keypair from disk. The secret key never leaves this process. */
export function loadSigner(config: Config): Keypair {
  if (cachedSigner) return cachedSigner;
  let bytes: number[];
  try {
    bytes = JSON.parse(readFileSync(config.keypairPath, "utf8"));
  } catch (err) {
    throw new Error(
      `Could not read the wallet keypair at ${config.keypairPath}. Set STREAMFLOW_KEYPAIR to a Solana keypair JSON file. (${(err as Error).message})`,
    );
  }
  cachedSigner = Keypair.fromSecretKey(Uint8Array.from(bytes));
  return cachedSigner;
}

export function explorerTx(config: Config, signature: string): string {
  return `https://explorer.solana.com/tx/${signature}${config.cluster === "devnet" ? "?cluster=devnet" : ""}`;
}

export function explorerAddress(config: Config, address: string): string {
  return `https://explorer.solana.com/address/${address}${config.cluster === "devnet" ? "?cluster=devnet" : ""}`;
}
