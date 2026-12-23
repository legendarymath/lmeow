import { createHash, scryptSync } from 'node:crypto';
import type { BlockHeader, Bytes } from './types.ts';
import type { Params } from './params.ts';
import { Writer } from './bytes.ts';
import { sha3 } from './hash.ts';
import { ConsensusError } from './errors.ts';
import { targetFromDifficulty } from './block.ts';

export const COMMIT_BLOB_BYTES = 156;
export const WORK_HEADER_BYTES = 80;

// Dogecoin and Litecoin settings. 128 * N * r bytes of memory per hash.
const SCRYPT = { N: 1024, r: 1, p: 1 } as const;

function sha256d(data: Bytes): Bytes {
  const once = createHash('sha256').update(data).digest();
  return new Uint8Array(createHash('sha256').update(once).digest());
}

export function commitBlob(header: BlockHeader): Bytes {
  return new Writer()
    .u32(header.version)
    .u64(header.height)
    .bytes(header.prevId)
    .bytes(header.txRoot)
    .u128(header.difficulty)
    .bytes(header.extra)
    .bytes(header.miner)
    .finish();
}

export function compactBits(target: bigint): number {
  if (target < 0n) throw new ConsensusError('bad-target', 'target must not be negative');
  let hex = target === 0n ? '' : target.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  if (hex.length > 0 && parseInt(hex.slice(0, 2), 16) >= 0x80) hex = '00' + hex;
  const size = hex.length / 2;
  const mantissa = parseInt((hex + '000000').slice(0, 6), 16);
  return size * 0x1000000 + mantissa;
}

export function workHeader(header: BlockHeader): Bytes {
  const blob = commitBlob(header);
  if (blob.length !== COMMIT_BLOB_BYTES) throw new ConsensusError('bad-header', 'header fields have the wrong sizes');
  return new Writer()
    .u32(header.version)
    .bytes(header.prevId)
    .bytes(sha256d(blob))
    .u32(header.timestamp)
    .u32(compactBits(targetFromDifficulty(header.difficulty)))
    .u32(Number(header.nonce))
    .finish();
}

export function powHashOfWorkHeader(params: Params, workHeader80: Bytes): Bytes {
  if (workHeader80.length !== WORK_HEADER_BYTES) {
    throw new ConsensusError('bad-work-header', `work header must be ${WORK_HEADER_BYTES} bytes`);
  }
  if (params.pow === 'sha3') return sha3(workHeader80);
  return new Uint8Array(scryptSync(workHeader80, workHeader80, 32, SCRYPT));
}

export function powHash(params: Params, header: BlockHeader): Bytes {
  return powHashOfWorkHeader(params, workHeader(header));
}

export function powMeetsTarget(powHash: Bytes, difficulty: bigint): boolean {
  let n = 0n;
  for (let i = powHash.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(powHash[i]);
  return n <= targetFromDifficulty(difficulty);
}
