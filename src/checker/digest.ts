// The digest D of CHECKER.md. Equal D after a block means the node and the
// checker hold the same result for every account the block touched.
import type { Block, Bytes } from '../core/index.ts';
import { Writer, blockId, tagged, txSender } from '../core/index.ts';

// What D reads about one address, after the whole block is applied.
export interface LedgerView {
  balance(address: Bytes): bigint;
  number(address: Bytes): bigint;
  storedKey(address: Bytes): Bytes | undefined;
}

export interface BlockTotals {
  subsidy: bigint;
  fees: bigint;
  released: bigint;
  usedBurns: bigint;
}

export function initDigest(initPayload: Bytes): Bytes {
  return tagged('LMEOW-CHECK-INIT-v1', initPayload);
}

const ZERO32 = new Uint8Array(32);

function record(w: Writer, ledger: LedgerView, a: Bytes): void {
  const key = ledger.storedKey(a);
  w.bytes(a)
    .u64(ledger.balance(a))
    .u64(ledger.number(a))
    .bytes(key ? tagged('LMEOW-PK-ML-DSA-65', key) : ZERO32);
}

// D(block) = TAGGED("LMEOW-CHECK-v1", parent D, blockId, numbers, records).
// The numbers are one part and the records are one part, each a plain concatenation.
export function blockDigest(parentD: Bytes, block: Block, totals: BlockTotals, ledger: LedgerView): Bytes {
  const numbers = new Writer()
    .u64(block.header.height)
    .u64(totals.subsidy)
    .u128(totals.fees)
    .u128(totals.released)
    .u64(totals.usedBurns)
    .finish();
  const w = new Writer();
  for (const tx of block.txs) {
    record(w, ledger, txSender(tx));
    record(w, ledger, tx.to);
  }
  record(w, ledger, block.header.miner);
  return tagged('LMEOW-CHECK-v1', parentD, blockId(block.header), numbers, w.finish());
}
