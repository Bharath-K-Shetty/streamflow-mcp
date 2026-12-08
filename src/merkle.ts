import { createHash } from "node:crypto";
import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";

/**
 * Merkle tree for Streamflow airdrops (merkle_distributor program, a fork of
 * Jito's distributor). Built locally so no Streamflow API key is needed.
 *
 *   leaf = sha256(0x00 || sha256(claimant || u64le(amountUnlocked) || u64le(amountLocked)))
 *   node = sha256(0x01 || min(a, b) || max(a, b))
 *
 * An odd node at the end of a level is paired with itself.
 */

export interface AirdropEntry {
  claimant: PublicKey;
  amountUnlocked: BN;
  amountLocked: BN;
}

export interface MerkleTree {
  root: Buffer;
  leaves: Buffer[];
  proofs: Buffer[][];
}

const LEAF_PREFIX = Buffer.from([0]);
const NODE_PREFIX = Buffer.from([1]);

function sha256(...parts: Buffer[]): Buffer {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

function u64le(value: BN): Buffer {
  if (value.isNeg() || value.bitLength() > 64) throw new Error(`Amount ${value.toString()} does not fit in a u64.`);
  return value.toArrayLike(Buffer, "le", 8);
}

export function leafHash(entry: AirdropEntry): Buffer {
  const inner = sha256(entry.claimant.toBuffer(), u64le(entry.amountUnlocked), u64le(entry.amountLocked));
  return sha256(LEAF_PREFIX, inner);
}

export function hashPair(a: Buffer, b: Buffer): Buffer {
  return Buffer.compare(a, b) <= 0 ? sha256(NODE_PREFIX, a, b) : sha256(NODE_PREFIX, b, a);
}

export function buildTree(entries: AirdropEntry[]): MerkleTree {
  if (entries.length === 0) throw new Error("An airdrop needs at least one recipient.");
  const seen = new Set<string>();
  for (const e of entries) {
    const key = e.claimant.toBase58();
    if (seen.has(key)) throw new Error(`Duplicate recipient ${key}. Merge their amounts into one row.`);
    seen.add(key);
  }

  const leaves = entries.map(leafHash);
  const levels: Buffer[][] = [leaves];
  while (levels[levels.length - 1].length > 1) {
    const level = levels[levels.length - 1];
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(hashPair(level[i], level[i + 1] ?? level[i]));
    }
    levels.push(next);
  }

  const proofs = leaves.map((_, leafIndex) => {
    const proof: Buffer[] = [];
    let index = leafIndex;
    for (let depth = 0; depth < levels.length - 1; depth++) {
      const level = levels[depth];
      const sibling = index % 2 === 0 ? (level[index + 1] ?? level[index]) : level[index - 1];
      proof.push(sibling);
      index = Math.floor(index / 2);
    }
    return proof;
  });

  return { root: levels[levels.length - 1][0], leaves, proofs };
}

/** Mirrors the on-chain check, so proofs can be verified before anything is sent. */
export function verifyProof(proof: Buffer[], root: Buffer, leaf: Buffer): boolean {
  let computed = leaf;
  for (const sibling of proof) computed = hashPair(computed, sibling);
  return computed.equals(root);
}
