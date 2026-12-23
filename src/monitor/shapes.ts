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
