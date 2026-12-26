import { HASH_BYTES, MAX_AUXPOW_BYTES, MERGED_MINING_MARK, PARENT_HEADER_BYTES } from '../core/index.ts';

// Readers for the node's JSON (spec section 7). The node is written in parallel,
// so these accept the small variations its contract leaves open (a block as flat
// header fields or under "header", a tx under "tx" or flat) and reject anything
// that lacks the fields the monitor depends on.

export interface NodeStatus {
  network: string;
  height: number;
  tipId: string;
  difficulty: string;
  peers: number | null;
  mempoolSize: number | null;
  syncing: boolean;
  alarm: string | null;
  lastCheckpoint: { height: number; blockId: string } | null;
  supply: { mined: bigint; reserveRemaining: bigint; released: bigint; max: bigint } | null;
  hashrateEstimate: number | null;
  // The node's second checker, when it runs one: its state and the disagreement it reported, if any.
  checker: { state: string; down: string | null; disagreement: string | null } | null;
}

export interface BlockInfo {
  id: string;
  height: number;
  prevId: string;
  timestamp: number;
  difficulty: string;
  miner: string;
  size: number | null;
  txIds: string[];
  txs: Record<string, unknown>[] | null;
  // The header's version when it is a whole number, else null.
  version: number | null;
  // The size only when the node sent it as a whole JSON number of 0 or more, else null. The size above
  // also reads text, and version 1 pages keep using it so they stay as they were.
  strictSize: number | null;
  // The node's summary of a merged mining proof, or null when it sent none. A field that
  // fails its check is null, so one bad value never hides the others.
  auxpow: AuxInfo | null;
}

export interface AuxInfo {
  parentHash: string | null;
  parentVersion: number | null;
  bytes: number | null;
  // Both null unless the slot lies inside a tree whose size is a power of two.
  treeSize: number | null;
  chainIndex: number | null;
}

export interface TxInfo {
  tx: Record<string, unknown>;
  height: number | null;
  confirmations: number | null;
}

export interface AccountInfo {
  balance: bigint;
  nonce: number | null;
  pendingNonce: number | null;
  keyKnown: boolean | null;
}

export interface HistoryItem {
  txid: string;
  height: number | null;
  tx: Record<string, unknown> | null;
}

type Obj = Record<string, unknown>;

function obj(v: unknown, what: string): Obj {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${what} is not an object`);
  return v as Obj;
}

function num(v: unknown, what: string): number {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`${what} is not a number`);
  return n;
}

function optNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function big(v: unknown, what: string): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  throw new Error(`${what} is not a whole number`);
}

function str(v: unknown, what: string): string {
  if (typeof v !== 'string') throw new Error(`${what} is not text`);
  return v;
}

export function readStatus(v: unknown): NodeStatus {
  const o = obj(v, 'status');
  const cp = o.lastCheckpoint;
  let lastCheckpoint: NodeStatus['lastCheckpoint'] = null;
  if (cp && typeof cp === 'object') {
    const c = cp as Obj;
    if (c.height !== null && c.height !== undefined) {
      lastCheckpoint = { height: num(c.height, 'lastCheckpoint.height'), blockId: String(c.blockId ?? '') };
    }
  }
  let supply: NodeStatus['supply'] = null;
  if (o.supply && typeof o.supply === 'object') {
    const s = o.supply as Obj;
    supply = {
      mined: big(s.mined, 'supply.mined'),
      reserveRemaining: big(s.reserveRemaining, 'supply.reserveRemaining'),
      released: big(s.released, 'supply.released'),
      max: big(s.max, 'supply.max'),
    };
  }
  const alarm = o.alarm;
  return {
    network: String(o.network ?? ''),
    height: num(o.height, 'height'),
    tipId: str(o.tipId, 'tipId'),
    difficulty: String(o.difficulty ?? ''),
    peers: Array.isArray(o.peers) ? o.peers.length : optNum(o.peers),
    mempoolSize: optNum(o.mempoolSize),
    syncing: o.syncing === true,
    alarm: alarm === null || alarm === undefined || alarm === false || alarm === '' ? null : typeof alarm === 'string' ? alarm : JSON.stringify(alarm),
    lastCheckpoint,
    supply,
    hashrateEstimate: optNum(o.hashrateEstimate),
    checker: readChecker(o.checker),
  };
}

function readChecker(v: unknown): NodeStatus['checker'] {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const c = v as Obj;
  const d = c.disagreement;
  let disagreement: string | null = null;
  if (d && typeof d === 'object') {
    const r = d as Obj;
    disagreement = `at height ${String(r.height ?? '?')}: ${String(r.what ?? 'the two checkers gave different verdicts')}`;
  }
  return { state: String(c.state ?? ''), down: typeof c.down === 'string' ? c.down : null, disagreement };
}

export function readBlock(v: unknown): BlockInfo {
  const o = obj(v, 'block');
  const h = o.header && typeof o.header === 'object' ? (o.header as Obj) : o;
  const rawTxs = Array.isArray(o.txs) ? o.txs : Array.isArray(o.transactions) ? o.transactions : null;
  const txs = rawTxs && rawTxs.every((t) => t && typeof t === 'object') ? (rawTxs as Obj[]) : null;
  let txIds: string[] = [];
  if (Array.isArray(o.txIds)) txIds = o.txIds.map(String);
  else if (Array.isArray(o.txids)) txIds = o.txids.map(String);
  else if (rawTxs) txIds = rawTxs.map((t) => (typeof t === 'string' ? t : String((t as Obj).id ?? '')));
  return {
    id: str(o.id ?? h.id, 'block id'),
    height: num(h.height ?? o.height, 'block height'),
    prevId: str(h.prevId, 'prevId'),
    timestamp: num(h.timestamp, 'timestamp'),
    difficulty: String(h.difficulty ?? ''),
    miner: String(h.miner ?? ''),
    size: optNum(o.size),
    txIds,
    txs,
    version: Number.isSafeInteger(h.version ?? o.version) ? ((h.version ?? o.version) as number) : null,
    strictSize: wholeIn(o.size, 0, Number.MAX_SAFE_INTEGER),
    auxpow: readAux(o.auxpow),
  };
}

// Only JSON numbers count, never text that looks like one. Number.isSafeInteger refuses every non number.
function wholeIn(v: unknown, lo: number, hi: number): number | null {
  return Number.isSafeInteger(v) && (v as number) >= lo && (v as number) <= hi ? (v as number) : null;
}

// The fewest bytes a proof with a chain tree of treeSize slots can have, by what src/core/auxpow.ts requires.
// The parent coinbase: version 4, one input (count 1, prevout 36, script length 1, sequence 4), whose script
// holds at least the mark, the root and the tree size and nonce (4 each), then an output count of 1 byte
// (no output is needed) and locktime 4. Then the parent block hash, an empty coinbase branch (count 1,
// index 4), the chain branch (count 1, one hash per level, index 4) and the parent header.
export function minProofBytes(treeSize: number): number {
  const script = MERGED_MINING_MARK.length + HASH_BYTES + 4 + 4;
  const coinbase = 4 + 1 + 36 + 1 + script + 4 + 1 + 4;
  return coinbase + HASH_BYTES + (1 + 4) + (1 + HASH_BYTES * Math.log2(treeSize) + 4) + PARENT_HEADER_BYTES;
}

// A node from before merged mining sends no auxpow field. That reads as null, the same as a block mined alone.
// Anything else that is not an object reads as a proof with no readable field.
export function readAux(v: unknown): AuxInfo | null {
  if (v === null || v === undefined) return null;
  const o = v as Obj;
  const tree = wholeIn(o.treeSize, 1, 2 ** 30);
  let slot = tree !== null && (tree & (tree - 1)) === 0 ? wholeIn(o.chainIndex, 0, tree - 1) : null;
  let bytes = wholeIn(o.bytes, 1, MAX_AUXPOW_BYTES);
  // A proof too small to be any proof, or too small for the tree it claims, cannot be true. Then the
  // proof size is not shown, and neither is the tree it claims.
  if (bytes !== null && bytes < minProofBytes(slot !== null ? (tree as number) : 1)) {
    bytes = null;
    slot = null;
  }
  return {
    parentHash: typeof o.parentHash === 'string' && /^[0-9a-fA-F]{64}$/.test(o.parentHash) ? o.parentHash.toLowerCase() : null,
    parentVersion: wholeIn(o.parentVersion, 0, 0xffffffff),
    bytes,
    treeSize: slot === null ? null : tree,
    chainIndex: slot,
  };
}

export function readTx(v: unknown): TxInfo {
  const o = obj(v, 'transaction');
  const tx = o.tx && typeof o.tx === 'object' ? (o.tx as Obj) : o;
  const inMempool = o.mempool === true || o.height === null || o.status === 'mempool';
  return {
    tx,
    height: inMempool ? null : optNum(o.height),
    confirmations: inMempool ? 0 : optNum(o.confirmations),
  };
}

export function readAccount(v: unknown): AccountInfo {
  const o = obj(v, 'account');
  return {
    balance: big(o.balance, 'balance'),
    nonce: optNum(o.nonce),
    pendingNonce: optNum(o.pendingNonce),
    keyKnown: typeof o.keyKnown === 'boolean' ? o.keyKnown : null,
  };
}

export function readHistory(v: unknown): HistoryItem[] {
  const list = Array.isArray(v) ? v : Array.isArray((v as Obj)?.txs) ? ((v as Obj).txs as unknown[]) : Array.isArray((v as Obj)?.history) ? ((v as Obj).history as unknown[]) : null;
  if (!list) throw new Error('history is not a list');
  return list.map((item) => {
    const o = obj(item, 'history item');
    const tx = o.tx && typeof o.tx === 'object' ? (o.tx as Obj) : null;
    return {
      txid: String(o.txid ?? o.id ?? tx?.id ?? ''),
      height: optNum(o.height),
      tx: tx ?? (o.type !== undefined ? o : null),
    };
  });
}
