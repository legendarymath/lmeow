import {
  ConsensusError,
  checkTxAgainstState,
  checkTxEra,
  isRelease,
  minFeeForTx,
  toHex,
  txFee,
  txId,
  txSender,
  txSize,
} from '../core/index.ts';
import type { Account, Bytes, Params, StateReader, Tx } from '../core/index.ts';

export const MEMPOOL_MAX_TXS = 5000;
// A byte limit beside the count limit. A type 3 is 16,366 bytes, about five
// times a type 2, so the count alone would let the pool grow five times in the
// backup era. This matches what the count allowed before: 5,000 type 0 transfers of 5,355 bytes.
export const MEMPOOL_MAX_BYTES = MEMPOOL_MAX_TXS * 5355;

interface Entry {
  tx: Tx;
  id: Bytes;
  idHex: string;
  sender: Bytes;
  senderHex: string;
  fee: bigint;
  size: number;
}

export type AddResult =
  | { status: 'accepted'; txid: Bytes }
  | { status: 'known'; txid: Bytes }
  | { status: 'rejected'; code: string; message: string };

// a pays a higher fee per byte than b
function richer(a: Entry, b: Entry): boolean {
  return a.fee * BigInt(b.size) > b.fee * BigInt(a.size);
}

// Policy minimum: a fee per byte for transfers (types 0, 2 and 3), none for releases (types 1 and 4).
function belowMinFee(params: Params, e: Entry): boolean {
  return !isRelease(e.tx) && e.fee < minFeeForTx(params, e.tx);
}

// True when the transaction may go into a block at this height.
function rightEra(params: Params, tx: Tx, height: number): boolean {
  try {
    checkTxEra(params, tx, height);
    return true;
  } catch (err) {
    if (err instanceof ConsensusError) return false;
    throw err;
  }
}

function makeEntry(tx: Tx, id: Bytes): Entry {
  const sender = txSender(tx);
  return { tx, id, idHex: toHex(id), sender, senderHex: toHex(sender), fee: txFee(tx), size: txSize(tx) };
}

// Only a type 0 stores a key. A type 3 shows the backup key, which is never stored.
function queuedKey(queued: Entry[]): Bytes | undefined {
  for (const e of queued) if (e.tx.type === 0) return e.tx.fromPubKey;
  return undefined;
}

export class Mempool {
  private readonly params: Params;
  private readonly maxTxs: number;
  private readonly maxBytes: number;
  private totalBytes = 0;
  private readonly byId = new Map<string, Entry>();
  // Each sender's transactions, sorted by nonce with no gaps, starting at the account nonce.
  private readonly bySender = new Map<string, Entry[]>();
  private readonly burns = new Set<string>();

  constructor(params: Params, maxTxs = MEMPOOL_MAX_TXS, maxBytes = MEMPOOL_MAX_BYTES) {
    this.params = params;
    this.maxTxs = maxTxs;
    this.maxBytes = maxBytes;
  }

  get size(): number {
    return this.byId.size;
  }

  // The serialized size of every waiting transaction together.
  get bytes(): number {
    return this.totalBytes;
  }

  get(idHex: string): Tx | undefined {
    return this.byId.get(idHex)?.tx;
  }

  all(): Tx[] {
    return [...this.byId.values()].map((e) => e.tx);
  }

  pendingCount(senderHex: string): number {
    return this.bySender.get(senderHex)?.length ?? 0;
  }

  // `height` is the height of the next block, the one the transaction would go into.
  add(tx: Tx, id: Bytes, state: StateReader, height: number): AddResult {
    const entry = makeEntry(tx, id);
    if (this.byId.has(entry.idHex)) return { status: 'known', txid: id };
    if (belowMinFee(this.params, entry)) {
      const min = minFeeForTx(this.params, tx);
      return { status: 'rejected', code: 'low-fee', message: `fee ${entry.fee} is below the minimum ${min} for ${entry.size} bytes` };
    }

    const evict = this.evictionsFor(entry);
    if (!evict) {
      return { status: 'rejected', code: 'mempool-full', message: 'mempool is full and this fee does not beat the cheapest entries' };
    }

    const queued = this.bySender.get(entry.senderHex) ?? [];
    const view: StateReader = {
      getAccount: (addr) => {
        const base = state.getAccount(addr);
        if (toHex(addr) !== entry.senderHex) return base;
        return this.afterQueue(base, queued);
      },
      hasBurn: (b) => this.burns.has(toHex(b)) || state.hasBurn(b),
      // A type 2 may follow a queued type 0 from the same sender, which will store the key first.
      getPubKey: (addr) => state.getPubKey(addr) ?? (toHex(addr) === entry.senderHex ? queuedKey(queued) : undefined),
    };
    try {
      checkTxAgainstState(this.params, tx, view, height);
    } catch (err) {
      if (err instanceof ConsensusError) return { status: 'rejected', code: err.code, message: err.message };
      throw err;
    }

    for (const e of evict) this.removeTail(e);
    this.insert(entry);
    return { status: 'accepted', txid: id };
  }

  // Re-checks every queued transaction against new state, after a block or a
  // reorg. `returning` are transactions from disconnected blocks. Their
  // signatures were verified when those blocks were applied, so only nonce,
  // balance, burn, key, era and policy rules are checked here. A type 2 stays
  // only while its key is stored or an earlier type 0 of the same sender stays.
  // `height` is the height of the next block. An entry of the wrong era for it
  // leaves, and so do the later entries of the same sender.
  rebuild(state: StateReader, returning: Tx[], height: number): void {
    const candidates = new Map<string, Entry>();
    for (const e of this.byId.values()) candidates.set(e.idHex, e);
    for (const tx of returning) {
      const e = makeEntry(tx, txId(tx));
      if (!candidates.has(e.idHex)) candidates.set(e.idHex, e);
    }
    this.byId.clear();
    this.bySender.clear();
    this.burns.clear();
    this.totalBytes = 0;

    const groups = new Map<string, Entry[]>();
    for (const e of candidates.values()) {
      if (belowMinFee(this.params, e)) continue;
      const g = groups.get(e.senderHex);
      if (g) g.push(e);
      else groups.set(e.senderHex, [e]);
    }

    for (const group of groups.values()) {
      group.sort((a, b) => a.tx.nonce - b.tx.nonce);
      const acct = state.getAccount(group[0].sender) ?? { balance: 0n, nonce: 0 };
      let nonce = acct.nonce;
      let balance = acct.balance;
      let keyKnown = state.getPubKey(group[0].sender) !== undefined;
      for (const e of group) {
        if (e.tx.nonce < nonce) continue;
        if (e.tx.nonce > nonce) break;
        if (!rightEra(this.params, e.tx, height)) break;
        const cost = e.tx.amount + e.fee;
        if (cost > balance) break;
        if (e.tx.type === 2 && !keyKnown) break;
        if (isRelease(e.tx)) {
          const burn = toHex(e.tx.burnId);
          if (this.burns.has(burn) || state.hasBurn(e.tx.burnId)) break;
        }
        if (this.byId.size >= this.maxTxs || this.totalBytes + e.size > this.maxBytes) break;
        this.insert(e);
        if (e.tx.type === 0) keyKnown = true;
        nonce++;
        balance -= cost;
      }
    }
  }

  // Picks transactions for a block: highest fee per byte first, each sender
  // strictly in nonce order, within the body size and release count limits.
  // Types 1 and 4 count together against the release limit. `height` is the
  // height of the block. A transaction of the wrong era for it is never picked,
  // and neither is anything after it from the same sender.
  select(maxBodyBytes: number, maxReleases: number, height: number): Tx[] {
    const out: Tx[] = [];
    let bodyBytes = 4;
    let releases = 0;
    const cursors = new Map<string, number>();
    for (const k of this.bySender.keys()) cursors.set(k, 0);

    while (cursors.size > 0) {
      let best: Entry | undefined;
      for (const [sender, i] of cursors) {
        const e = this.bySender.get(sender)![i];
        if (!best || richer(e, best)) best = e;
      }
      if (!best) break;
      const sender = best.senderHex;
      const fits =
        bodyBytes + best.size <= maxBodyBytes && (!isRelease(best.tx) || releases < maxReleases) && rightEra(this.params, best.tx, height);
      if (!fits) {
        cursors.delete(sender);
        continue;
      }
      out.push(best.tx);
      bodyBytes += best.size;
      if (isRelease(best.tx)) releases++;
      const next = cursors.get(sender)! + 1;
      if (next >= this.bySender.get(sender)!.length) cursors.delete(sender);
      else cursors.set(sender, next);
    }
    return out;
  }

  private afterQueue(base: Account | undefined, queued: Entry[]): Account {
    const acct = base ?? { balance: 0n, nonce: 0 };
    let spend = 0n;
    for (const e of queued) spend += e.tx.amount + e.fee;
    return { balance: acct.balance - spend, nonce: acct.nonce + queued.length };
  }

  private insert(e: Entry): void {
    this.byId.set(e.idHex, e);
    this.totalBytes += e.size;
    const q = this.bySender.get(e.senderHex);
    if (q) q.push(e);
    else this.bySender.set(e.senderHex, [e]);
    if (isRelease(e.tx)) this.burns.add(toHex(e.tx.burnId));
  }

  // The entries that must leave so the new one fits under both limits, cheapest
  // tail first, or undefined when the new entry does not pay more per byte than
  // each of them. Only the last transaction of a sender can leave without
  // breaking the nonce chain. The incoming sender is skipped: its new
  // transaction was checked against a queue that still holds its tail.
  private evictionsFor(entry: Entry): Entry[] | undefined {
    const out: Entry[] = [];
    const taken = new Map<string, number>();
    let count = this.byId.size + 1;
    let bytes = this.totalBytes + entry.size;
    while (count > this.maxTxs || bytes > this.maxBytes) {
      let worst: Entry | undefined;
      for (const [sender, q] of this.bySender) {
        if (sender === entry.senderHex) continue;
        const k = taken.get(sender) ?? 0;
        if (k >= q.length) continue;
        const tail = q[q.length - 1 - k];
        if (!worst || richer(worst, tail)) worst = tail;
      }
      if (!worst || !richer(entry, worst)) return undefined;
      out.push(worst);
      taken.set(worst.senderHex, (taken.get(worst.senderHex) ?? 0) + 1);
      count--;
      bytes -= worst.size;
    }
    return out;
  }

  private removeTail(e: Entry): void {
    const q = this.bySender.get(e.senderHex)!;
    q.pop();
    if (q.length === 0) this.bySender.delete(e.senderHex);
    this.byId.delete(e.idHex);
    this.totalBytes -= e.size;
    if (isRelease(e.tx)) this.burns.delete(toHex(e.tx.burnId));
  }
}
