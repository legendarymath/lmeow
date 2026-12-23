import { commitBlob, compactBits, targetFromDifficulty, toHex } from '../core/index.ts';
import type { BlockHeader } from '../core/index.ts';

const MAX_U256 = (1n << 256n) - 1n;
// Scrypt pools define share difficulty 1 as this target (spec section 9).
const DIFF1 = 0xffffn << 224n;
const SCALE = 1_000_000_000n;

export const EXTRANONCE2_SIZE = 4;
// Where the pool's job bytes, extranonce1 and extranonce2 sit inside the commit blob.
export const COINB1_BYTES = 108;
export const COINB2_START = 116;

export function hex32(n: number): string {
  return (n >>> 0).toString(16).padStart(8, '0');
}

// Stratum sends prevhash as eight 4 byte words with each word's bytes reversed.
export function stratumPrevhash(prevId: Uint8Array): string {
  const out = new Uint8Array(32);
  for (let w = 0; w < 8; w++) for (let i = 0; i < 4; i++) out[w * 4 + i] = prevId[w * 4 + 3 - i];
  return toHex(out);
}

export function shareTarget(difficulty: number): bigint {
  const scaled = BigInt(Math.max(1, Math.round(difficulty * Number(SCALE))));
  const t = (DIFF1 * SCALE) / scaled;
  return t > MAX_U256 ? MAX_U256 : t;
}

// Expected hashes per share at a target. Used as the share's PPLNS weight and for hash rates.
export function workOfTarget(target: bigint): bigint {
  return (1n << 256n) / (target + 1n);
}

// The Stratum difficulty whose share target equals the block target.
export function stratumDifficultyOfBlock(chainDifficulty: bigint): number {
  return Number((DIFF1 * SCALE) / targetFromDifficulty(chainDifficulty)) / Number(SCALE);
}

export function leInt(hash: Uint8Array): bigint {
  let n = 0n;
  for (let i = hash.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(hash[i]);
  return n;
}

export interface NotifyParts {
  prevhash: string;
  coinb1: string;
  coinb2: string;
  version: string;
  nbits: string;
  ntime: string;
}

// The header's extra bytes 16 to 23 are left for extranonce1 and extranonce2.
export function notifyParts(header: BlockHeader): NotifyParts {
  const blob = commitBlob(header);
  return {
    prevhash: stratumPrevhash(header.prevId),
    coinb1: toHex(blob.subarray(0, COINB1_BYTES)),
    coinb2: toHex(blob.subarray(COINB2_START)),
    version: hex32(header.version),
    nbits: hex32(compactBits(targetFromDifficulty(header.difficulty))),
    ntime: hex32(header.timestamp),
  };
}
