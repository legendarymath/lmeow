import type { BlockHeader, Bytes } from './types.ts';
import { HASH_BYTES, HEADER_BYTES } from './params.ts';
import type { Params } from './params.ts';
import { Reader, Writer } from './bytes.ts';
import { sha3 } from './hash.ts';
import { ConsensusError } from './errors.ts';

function need32(name: string, b: Bytes): void {
  if (b.length !== HASH_BYTES) throw new ConsensusError('bad-header', `${name} must be ${HASH_BYTES} bytes, got ${b.length}`);
}

export function serializeHeader(h: BlockHeader): Bytes {
  need32('prevId', h.prevId);
  need32('txRoot', h.txRoot);
  need32('miner', h.miner);
  need32('extra', h.extra);
  return new Writer()
    .u32(h.version)
    .u64(h.height)
    .bytes(h.prevId)
    .bytes(h.txRoot)
    .u64(h.timestamp)
    .u128(h.difficulty)
    .bytes(h.miner)
    .bytes(h.extra)
    .u64(h.nonce)
    .finish();
}

export function readHeader(r: Reader): BlockHeader {
  return {
    version: r.u32(),
    height: r.u64n(),
    prevId: r.bytes(HASH_BYTES),
    txRoot: r.bytes(HASH_BYTES),
    timestamp: r.u64n(),
    difficulty: r.u128(),
    miner: r.bytes(HASH_BYTES),
    extra: r.bytes(HASH_BYTES),
    nonce: r.u64(),
  };
}

export function parseHeader(b: Bytes): BlockHeader {
  if (b.length !== HEADER_BYTES) throw new ConsensusError('bad-header', `header must be ${HEADER_BYTES} bytes, got ${b.length}`);
  const r = new Reader(b);
  const h = readHeader(r);
  r.assertDone();
  return h;
}

export function blockId(h: BlockHeader): Bytes {
  return sha3(serializeHeader(h));
}

// Dogecoin's VERSION_AUXPOW: the version bit of a merge mined block.
export const AUX_VERSION_BIT = 0x100;

// The version of a block mined alone at the switch height and above: the chain id in the upper 16 bits.
export function soloVersion(params: Params): number {
  return ((params.auxChainId << 16) | 1) >>> 0;
}

// The version of a merge mined block.
export function auxVersion(params: Params): number {
  return ((params.auxChainId << 16) | AUX_VERSION_BIT | 1) >>> 0;
}

// True when the version carries the proof bit, so the block carries a proof.
export function isAuxVersion(version: number): boolean {
  return (version & AUX_VERSION_BIT) !== 0;
}
