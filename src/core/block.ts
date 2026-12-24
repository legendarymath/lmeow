import type { Block, BlockHeader, Bytes, Tx } from './types.ts';
import { HEADER_BYTES, MAX_AUXPOW_BYTES } from './params.ts';
import { Reader, Writer, toHex } from './bytes.ts';
import { readTx, serializeTx, txId } from './tx.ts';
import { ConsensusError } from './errors.ts';
import { blockId, isAuxVersion, readHeader, serializeHeader } from './header.ts';

// The header code lives in header.ts, so that genesis.ts can use it without loading the transaction code.
export { blockId, parseHeader, serializeHeader } from './header.ts';

const MAX_U256 = (1n << 256n) - 1n;

export function serializeBody(txs: Tx[]): Bytes {
  const w = new Writer().u32(txs.length);
  for (const tx of txs) w.bytes(serializeTx(tx, true));
  return w.finish();
}

// A block carries a proof exactly when its version has the proof bit. Returns the proof or null.
// null counts as no proof, as in checkWork. A store column without a proof can read as null.
function frameProof(b: Block): Bytes | null {
  const aux = isAuxVersion(b.header.version);
  if (!aux) {
    if (b.auxpow !== undefined && b.auxpow !== null) throw new ConsensusError('bad-block', 'a proof in a block whose version has no proof bit');
    return null;
  }
  if (b.auxpow === undefined || b.auxpow === null || b.auxpow.length === 0) throw new ConsensusError('bad-block', 'the version has the proof bit and the block has no proof');
  if (b.auxpow.length > MAX_AUXPOW_BYTES) throw new ConsensusError('bad-block', `proof of ${b.auxpow.length} bytes, at most ${MAX_AUXPOW_BYTES}`);
  return b.auxpow;
}

// header, then for a merge mined block u32 LE proof length and the proof, then the body.
export function serializeBlock(b: Block): Bytes {
  // The header first, so a header that cannot be written is refused as it was before merged mining.
  const head = serializeHeader(b.header);
  const proof = frameProof(b);
  const w = new Writer().bytes(head);
  if (proof) w.u32(proof.length).bytes(proof);
  w.bytes(serializeBody(b.txs));
  return w.finish();
}

// The bytes of the whole block, the proof and its length included.
export function blockSize(b: Block): number {
  serializeHeader(b.header); // refuses a header that cannot be written, as serializeBlock does
  const proof = frameProof(b);
  return HEADER_BYTES + (proof ? 4 + proof.length : 0) + serializeBody(b.txs).length;
}

// The smallest transaction is far larger than this, so a count above
// remaining/MIN_TX_BYTES cannot be honest and is refused before allocating.
const MIN_TX_BYTES = 1000;

export function parseBlock(bytes: Bytes): Block {
  if (bytes.length < HEADER_BYTES + 4) throw new ConsensusError('bad-block', 'block too short');
  const r = new Reader(bytes);
  const header = readHeader(r);
  let frame = 0;
  let auxpow: Bytes | undefined;
  if (isAuxVersion(header.version)) {
    const n = r.u32();
    if (n === 0) throw new ConsensusError('bad-block', 'the version has the proof bit and the block has no proof');
    if (n > MAX_AUXPOW_BYTES) throw new ConsensusError('bad-block', `proof of ${n} bytes, at most ${MAX_AUXPOW_BYTES}`);
    // Room for the length, the proof and the 4 byte transaction count.
    if (n > bytes.length - HEADER_BYTES - 8) throw new ConsensusError('bad-block', `proof of ${n} bytes does not fit in ${bytes.length} bytes`);
    auxpow = r.bytes(n);
    frame = 4 + n;
  }
  const count = r.u32();
  if (count > (bytes.length - HEADER_BYTES - frame - 4) / MIN_TX_BYTES) {
    throw new ConsensusError('bad-block', `transaction count ${count} does not fit in ${bytes.length} bytes`);
  }
  const txs: Tx[] = [];
  for (let i = 0; i < count; i++) txs.push(readTx(r));
  r.assertDone();
  return auxpow === undefined ? { header, txs } : { header, auxpow, txs };
}

export function targetFromDifficulty(d: bigint): bigint {
  if (d < 1n) throw new ConsensusError('bad-difficulty', `difficulty must be at least 1, got ${d}`);
  return MAX_U256 / d;
}

export function headerToJson(h: BlockHeader): Record<string, unknown> {
  return {
    id: toHex(blockId(h)),
    version: h.version,
    height: h.height,
    prevId: toHex(h.prevId),
    txRoot: toHex(h.txRoot),
    timestamp: h.timestamp,
    difficulty: h.difficulty.toString(),
    miner: toHex(h.miner),
    extra: toHex(h.extra),
    nonce: h.nonce.toString(),
  };
}

export function txIds(txs: Tx[]): Bytes[] {
  return txs.map((tx) => txId(tx));
}
