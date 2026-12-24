import { createHash, scryptSync } from 'node:crypto';
import type { BlockHeader, Bytes } from './types.ts';
import type { Params } from './params.ts';
import { Writer } from './bytes.ts';
import { sha3 } from './hash.ts';
import { ConsensusError } from './errors.ts';
import { targetFromDifficulty } from './block.ts';
import { auxEraAt, checkAuxSwitchHeight } from './params.ts';
import { auxVersion, blockId, isAuxVersion, soloVersion } from './header.ts';
import { auxLeafOfBlockId, checkAuxPow } from './auxpow.ts';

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

// The version rule, by the header's own height. Below auxSwitchHeight only version 1.
export function checkVersion(params: Params, header: BlockHeader): void {
  checkAuxSwitchHeight(params);
  const v = header.version;
  if (!auxEraAt(params, header.height)) {
    if (v !== 1) throw new ConsensusError('bad-version', `header version must be 1, got ${v}`);
    return;
  }
  if (v === soloVersion(params) || v === auxVersion(params)) return;
  if (v === 1) throw new ConsensusError('late-legacy-block', `version 1 is not allowed from height ${params.auxSwitchHeight}`);
  throw new ConsensusError('bad-chain-id', `header version ${v} does not carry chain id ${params.auxChainId}`);
}

// A proof counts as handed in when it is not undefined or null. A store column without a
// proof may read as null, and an old block must not fail for that.
function hasProof(auxpow: Bytes | undefined | null): auxpow is Bytes {
  return auxpow !== undefined && auxpow !== null;
}

// The one check that says a block's work is good. For a merge mined block the proof must
// commit to this block id before the parent header's hash is looked at.
export function checkWork(params: Params, header: BlockHeader, auxpow?: Bytes): void {
  checkVersion(params, header);
  if (!isAuxVersion(header.version)) {
    if (hasProof(auxpow)) throw new ConsensusError('bad-block', 'a proof with a version that has no proof bit');
    if (!powMeetsTarget(powHash(params, header), header.difficulty)) {
      throw new ConsensusError('bad-pow', 'proof of work does not meet the target');
    }
    return;
  }
  if (header.nonce !== 0n) throw new ConsensusError('bad-nonce', `a merge mined header must have nonce 0, got ${header.nonce}`);
  if (!hasProof(auxpow) || auxpow.length === 0) {
    throw new ConsensusError('bad-block', 'the version has the proof bit and no proof was given');
  }
  const a = checkAuxPow(auxLeafOfBlockId(blockId(header)), params.auxChainId, auxpow);
  if (!powMeetsTarget(powHashOfWorkHeader(params, a.parentHeader), header.difficulty)) {
    throw new ConsensusError('bad-pow', 'the parent header does not meet the target');
  }
}

export function workOk(params: Params, header: BlockHeader, auxpow?: Bytes): boolean {
  try {
    checkWork(params, header, auxpow);
    return true;
  } catch (e) {
    if (e instanceof ConsensusError) return false;
    throw e;
  }
}

// True when a fault belongs to the proof or the frame and not to the block id. The same id with
// another proof, or with none, may still be valid, so the id must not be marked invalid for it.
// bad-block counts at any version: a block mined alone can be handed a proof it must not have.
// The answer is only right for a header that passed checkVersion. A frame fault of a version that
// is bad for ever, such as 0x101 below the switch height, also says true here. A caller that
// wants to condemn such an id must run checkVersion first and use its code.
export function isProofFault(header: BlockHeader, code: string): boolean {
  if (code === 'bad-block') return true;
  return isAuxVersion(header.version) && (code === 'bad-auxpow' || code === 'bad-pow');
}
