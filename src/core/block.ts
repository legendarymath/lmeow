import type { Block, BlockHeader, Bytes, Tx } from './types.ts';
import { HEADER_BYTES } from './params.ts';
import { Reader, Writer, toHex } from './bytes.ts';
import { readTx, serializeTx, txId } from './tx.ts';
import { ConsensusError } from './errors.ts';
import { blockId, readHeader, serializeHeader } from './header.ts';

// The header code lives in header.ts, so that genesis.ts can use it without loading the transaction code.
export { blockId, parseHeader, serializeHeader } from './header.ts';

const MAX_U256 = (1n << 256n) - 1n;

export function serializeBody(txs: Tx[]): Bytes {
  const w = new Writer().u32(txs.length);
  for (const tx of txs) w.bytes(serializeTx(tx, true));
  return w.finish();
}

export function serializeBlock(b: Block): Bytes {
  const w = new Writer().bytes(serializeHeader(b.header)).bytes(serializeBody(b.txs));
  return w.finish();
}

// The smallest transaction is far larger than this, so a count above
// remaining/MIN_TX_BYTES cannot be honest and is refused before allocating.
const MIN_TX_BYTES = 1000;

export function parseBlock(bytes: Bytes): Block {
  if (bytes.length < HEADER_BYTES + 4) throw new ConsensusError('bad-block', 'block too short');
  const r = new Reader(bytes);
  const header = readHeader(r);
  const count = r.u32();
  if (count > (bytes.length - HEADER_BYTES - 4) / MIN_TX_BYTES) {
    throw new ConsensusError('bad-block', `transaction count ${count} does not fit in ${bytes.length} bytes`);
  }
  const txs: Tx[] = [];
  for (let i = 0; i < count; i++) txs.push(readTx(r));
  r.assertDone();
  return { header, txs };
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
