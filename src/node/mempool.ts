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
// Reserve releases (types 1 and 4) pay no fee, so they cannot buy a place. They have room of their
// own beside the two limits above: 20 full blocks of them at 50 a block, at most 16.4 MB. Only the
// reserve key can make one. A release never pushes a transfer out and a transfer never pushes a
// release out (fault NN1r, 2026-12-23).
export const MEMPOOL_MAX_RELEASES = 1000;

interface Entry {
  tx: Tx;
  id: Bytes;
  idHex: string;
  sender: Bytes;
  senderHex: string;
  fee: bigint;
  size: number;
  // The entry with the lowest fee per byte among this one and the ones before it in its sender's
  // queue (see rated). Set when the entry joins a queue.
  rate: Entry;
}

export type AddResult =
  | { status: 'accepted'; txid: Bytes }
  | { status: 'known'; txid: Bytes }
  | { status: 'rejected'; code: string; message: string };

// a pays a higher fee per byte than b
function richer(a: Entry, b: Entry): boolean {
  return a.fee * BigInt(b.size) > b.fee * BigInt(a.size);
}

// What an entry is worth to a full waiting list (fault NN1, 2026-12-23). A dear transfer behind a
// cheap one of the same sender cannot be mined before it, so it counts at the lowest fee per byte
// among itself and the entries before it. The last entry of a queue therefore never counts more than
// any other in that queue, and looking at the last entries finds the cheapest of the whole list.
// Before this one sender hid 4,999 cheap transfers behind one dear last one, and nobody got in.
function rated(e: Entry, before: Entry | undefined): Entry {
  return before && !richer(e, before.rate) ? e : (before?.rate ?? e);
}

// The eviction rule (round 8, reworded 2026-12-23, node policy and not a chain rule): every waiting
// transfer and every newcomer is counted at the lowest fee per byte among itself and the transfers
// before it in its sender's queue, and a newcomer that evicts must be counted at least one tenth
// above every entry it evicts, counted the same way.
// Whole numbers only. Without a step two funded keys could push each other's waves out forever,
// every wave relayed by every node and none ever mined or paid.
const EVICT_STEP_NUM = 11n;
const EVICT_STEP_DEN = 10n;
// Takes the entries both sides are counted at (Entry.rate). A newcomer counted at its bare fee could
// push others out from behind its own cheap entries, be pushed out itself and come back for nothing.
function evicts(newcomer: Entry, old: Entry): boolean {
  // richer as well, so a transfer with no fee pushes nothing out.
  return richer(newcomer, old) && newcomer.fee * BigInt(old.size) * EVICT_STEP_DEN >= old.fee * BigInt(newcomer.size) * EVICT_STEP_NUM;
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
  const e = { tx, id, idHex: toHex(id), sender, senderHex: toHex(sender), fee: txFee(tx), size: txSize(tx) } as Entry;
  e.rate = e;
  return e;
}

// Only a type 0 stores a key. A type 3 shows the backup key, which is never stored.
function queuedKey(queued: Entry[]): Bytes | undefined {
  for (const e of queued) if (e.tx.type === 0) return e.tx.fromPubKey;
  return undefined;
}

// A sender's place in the template pick: its queue, the next transfer and the sender's rank.
interface Head {
  queue: Entry[];
  i: number;
  order: number;
}

function goesFirst(a: Head, b: Head): boolean {
  const x = a.queue[a.i];
  const y = b.queue[b.i];
  const l = x.fee * BigInt(y.size);
  const r = y.fee * BigInt(x.size);
  return l > r || (l === r && a.order < b.order);
}

// Moves the head at this place down a binary heap until nothing below it goes first.
function sink(heap: Head[], at: number): void {
  const h = heap[at];
  for (;;) {
    let child = 2 * at + 1;
    if (child >= heap.length) break;
    if (child + 1 < heap.length && goesFirst(heap[child + 1], heap[child])) child++;
    if (!goesFirst(heap[child], h)) break;
    heap[at] = heap[child];
    at = child;
  }
  heap[at] = h;
}

export class Mempool {
  private readonly params: Params;
  private readonly maxTxs: number;
  private readonly maxBytes: number;
  private readonly maxReleases: number;
  private totalBytes = 0;
  // The part of the count and of the bytes that releases hold. The two limits do not count them.
  private releaseCount = 0;
  private releaseBytes = 0;
  private readonly byId = new Map<string, Entry>();
  // Each sender's transactions, sorted by nonce with no gaps, starting at the account nonce.
  private readonly bySender = new Map<string, Entry[]>();
  private readonly burns = new Set<string>();

  constructor(params: Params, maxTxs = MEMPOOL_MAX_TXS, maxBytes = MEMPOOL_MAX_BYTES, maxReleases = MEMPOOL_MAX_RELEASES) {
    this.params = params;
    this.maxTxs = maxTxs;
    this.maxBytes = maxBytes;
    this.maxReleases = maxReleases;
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

    const queued = this.bySender.get(entry.senderHex) ?? [];
    entry.rate = rated(entry, queued[queued.length - 1]);
    const evict = this.evictionsFor(entry);
    if (!evict) {
      const message = isRelease(tx)
        ? `${this.maxReleases} reserve releases wait already`
        : entry.rate === entry
          ? 'mempool is full and this fee is not at least one tenth above the cheapest entries'
          : 'mempool is full and an earlier waiting transfer of this sender pays less than one tenth above the cheapest entries';
      return { status: 'rejected', code: 'mempool-full', message };
    }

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
    this.releaseCount = 0;
    this.releaseBytes = 0;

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
        if (!this.hasRoom(e)) break;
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
    // The next transfer of each sender in a heap, dearest first. Equal fees per byte go in the order
    // the senders joined the list. Before this every pick looked at every sender: with 5,000 senders
    // one template took about a second (fault NN3, 2026-12-23).
    const heap: Head[] = [];
    let order = 0;
    let smallest = Infinity;
    for (const queue of this.bySender.values()) {
      heap.push({ queue, i: 0, order: order++ });
      for (const e of queue) if (e.size < smallest) smallest = e.size;
    }
    for (let at = (heap.length >> 1) - 1; at >= 0; at--) sink(heap, at);

    // Once not even the smallest waiting transfer fits, nothing more does.
    while (heap.length > 0 && bodyBytes + smallest <= maxBodyBytes) {
      const head = heap[0];
      const best = head.queue[head.i];
      const fits =
        bodyBytes + best.size <= maxBodyBytes && (!isRelease(best.tx) || releases < maxReleases) && rightEra(this.params, best.tx, height);
      if (fits) {
        out.push(best.tx);
        bodyBytes += best.size;
        if (isRelease(best.tx)) releases++;
        head.i++;
      }
      if (!fits || head.i >= head.queue.length) {
        const last = heap.pop()!;
        if (heap.length === 0) break;
        if (last !== head) heap[0] = last;
      }
      sink(heap, 0);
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
    // Set anew on every rebuild: a mined entry no longer holds back the ones after it.
    e.rate = rated(e, q?.[q.length - 1]);
    if (q) q.push(e);
    else this.bySender.set(e.senderHex, [e]);
    if (isRelease(e.tx)) {
      this.burns.add(toHex(e.tx.burnId));
      this.releaseCount++;
      this.releaseBytes += e.size;
    }
  }

  // True when the entry fits without pushing anything out.
  private hasRoom(e: Entry): boolean {
    if (isRelease(e.tx)) return this.releaseCount < this.maxReleases;
    return this.byId.size - this.releaseCount < this.maxTxs && this.totalBytes - this.releaseBytes + e.size <= this.maxBytes;
  }

  // The entries that must leave so the new one fits under both limits, cheapest
  // tail first, or undefined when the new entry does not pay at least one tenth
  // more per byte than each of them (evicts, by rate). Only the last transaction of a sender can
  // leave without breaking the nonce chain. The incoming sender is skipped: its new
  // transaction was checked against a queue that still holds its tail. Releases stay.
  private evictionsFor(entry: Entry): Entry[] | undefined {
    const out: Entry[] = [];
    if (isRelease(entry.tx)) return this.hasRoom(entry) ? out : undefined;
    const taken = new Map<string, number>();
    let count = this.byId.size - this.releaseCount + 1;
    let bytes = this.totalBytes - this.releaseBytes + entry.size;
    while (count > this.maxTxs || bytes > this.maxBytes) {
      let worst: Entry | undefined;
      for (const [sender, q] of this.bySender) {
        if (sender === entry.senderHex) continue;
        const k = taken.get(sender) ?? 0;
        if (k >= q.length) continue;
        const tail = q[q.length - 1 - k];
        if (isRelease(tail.tx)) continue;
        if (!worst || richer(worst.rate, tail.rate)) worst = tail;
      }
      if (!worst || !evicts(entry.rate, worst.rate)) return undefined;
      out.push(worst);
      taken.set(worst.senderHex, (taken.get(worst.senderHex) ?? 0) + 1);
      count--;
      bytes -= worst.size;
    }
    return out;
  }

  // Takes out the last entry of a queue. Only transfers leave this way, never a release.
  private removeTail(e: Entry): void {
    const q = this.bySender.get(e.senderHex)!;
    q.pop();
    if (q.length === 0) this.bySender.delete(e.senderHex);
    this.byId.delete(e.idHex);
    this.totalBytes -= e.size;
  }
}
