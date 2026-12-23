import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Account, Bytes } from '../core/index.ts';

export const STATUS_VALID = 0;
export const STATUS_INVALID = 1;

export interface BlockRow {
  id: Bytes;
  height: number;
  prev: Bytes;
  work: bigint;
  status: number;
  header: Bytes;
}

export interface UndoRecord {
  accounts: { addr: string; balance: string | null; nonce: number }[];
  burns: string[];
  // Address hashes whose key this block stored first. Missing in records
  // written before the key registry existed, which means none.
  keys?: string[];
  released: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS blocks (
  id BLOB PRIMARY KEY, height INTEGER NOT NULL, prev BLOB NOT NULL,
  work TEXT NOT NULL, status INTEGER NOT NULL, header BLOB NOT NULL, body BLOB NOT NULL);
CREATE INDEX IF NOT EXISTS blocks_prev ON blocks(prev);
CREATE INDEX IF NOT EXISTS blocks_height ON blocks(height);
CREATE TABLE IF NOT EXISTS best (height INTEGER PRIMARY KEY, id BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS accounts (addr BLOB PRIMARY KEY, balance TEXT NOT NULL, nonce INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS burns (id BLOB PRIMARY KEY);
CREATE TABLE IF NOT EXISTS pubkeys (addr BLOB PRIMARY KEY, pubkey BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS undo (id BLOB PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS txindex (txid BLOB PRIMARY KEY, height INTEGER NOT NULL, raw BLOB NOT NULL);
CREATE INDEX IF NOT EXISTS txindex_height ON txindex(height);
CREATE TABLE IF NOT EXISTS history (addr BLOB NOT NULL, height INTEGER NOT NULL, txid BLOB NOT NULL);
CREATE INDEX IF NOT EXISTS history_addr ON history(addr, height);
CREATE INDEX IF NOT EXISTS history_height ON history(height);
CREATE TABLE IF NOT EXISTS checkpoints (height INTEGER PRIMARY KEY, raw BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS certs (serial INTEGER PRIMARY KEY, raw BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

function toBlockRow(r: Record<string, unknown>): BlockRow {
  return {
    id: r.id as Bytes,
    height: Number(r.height),
    prev: r.prev as Bytes,
    work: BigInt(r.work as string),
    status: Number(r.status),
    header: r.header as Bytes,
  };
}

// Thin typed layer over the sqlite file. All consensus logic lives in chain.ts.
export class Store {
  readonly db: DatabaseSync;
  private readonly s: Record<string, StatementSync>;

  constructor(dataDir: string) {
    let file = ':memory:';
    if (dataDir !== ':memory:') {
      mkdirSync(dataDir, { recursive: true });
      file = join(dataDir, 'chain.sqlite');
    }
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA);
    const p = (sql: string) => this.db.prepare(sql);
    this.s = {
      putBlock: p('INSERT OR IGNORE INTO blocks (id, height, prev, work, status, header, body) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      blockRow: p('SELECT id, height, prev, work, status, header FROM blocks WHERE id = ?'),
      blockBody: p('SELECT header, body FROM blocks WHERE id = ?'),
      setStatus: p('UPDATE blocks SET status = ? WHERE id = ?'),
      heaviest: p('SELECT id, height, prev, work, status, header FROM blocks WHERE status = 0 ORDER BY length(work) DESC, work DESC LIMIT ?'),
      children: p('SELECT id, height, prev, work, status, header FROM blocks WHERE prev = ?'),
      bestId: p('SELECT id FROM best WHERE height = ?'),
      setBest: p('INSERT OR REPLACE INTO best (height, id) VALUES (?, ?)'),
      delBest: p('DELETE FROM best WHERE height = ?'),
      bestHeight: p('SELECT MAX(height) AS h FROM best'),
      getAccount: p('SELECT balance, nonce FROM accounts WHERE addr = ?'),
      putAccount: p('INSERT OR REPLACE INTO accounts (addr, balance, nonce) VALUES (?, ?, ?)'),
      delAccount: p('DELETE FROM accounts WHERE addr = ?'),
      getKey: p('SELECT pubkey FROM pubkeys WHERE addr = ?'),
      putKey: p('INSERT INTO pubkeys (addr, pubkey) VALUES (?, ?)'),
      delKey: p('DELETE FROM pubkeys WHERE addr = ?'),
      hasBurn: p('SELECT 1 AS x FROM burns WHERE id = ?'),
      addBurn: p('INSERT INTO burns (id) VALUES (?)'),
      delBurn: p('DELETE FROM burns WHERE id = ?'),
      putUndo: p('INSERT OR REPLACE INTO undo (id, data) VALUES (?, ?)'),
      getUndo: p('SELECT data FROM undo WHERE id = ?'),
      delUndo: p('DELETE FROM undo WHERE id = ?'),
      putTx: p('INSERT OR REPLACE INTO txindex (txid, height, raw) VALUES (?, ?, ?)'),
      getTx: p('SELECT height, raw FROM txindex WHERE txid = ?'),
      delTxAt: p('DELETE FROM txindex WHERE height = ?'),
      putHistory: p('INSERT INTO history (addr, height, txid) VALUES (?, ?, ?)'),
      delHistoryAt: p('DELETE FROM history WHERE height = ?'),
      history: p('SELECT h.txid AS txid, h.height AS height, t.raw AS raw FROM history h JOIN txindex t ON t.txid = h.txid WHERE h.addr = ? AND h.height < ? ORDER BY h.height DESC, h.rowid DESC LIMIT ?'),
      allCheckpoints: p('SELECT raw FROM checkpoints ORDER BY height'),
      putCheckpoint: p('INSERT OR REPLACE INTO checkpoints (height, raw) VALUES (?, ?)'),
      delCheckpoint: p('DELETE FROM checkpoints WHERE height = ?'),
      allCerts: p('SELECT raw FROM certs ORDER BY serial'),
      putCert: p('INSERT OR REPLACE INTO certs (serial, raw) VALUES (?, ?)'),
      pruneBodies: p("UPDATE blocks SET body = X'' WHERE height >= ? AND height < ?"),
      pruneUndo: p('DELETE FROM undo WHERE id IN (SELECT id FROM best WHERE height >= ? AND height < ?)'),
      pruneTx: p('DELETE FROM txindex WHERE height >= ? AND height < ?'),
      pruneHistory: p('DELETE FROM history WHERE height >= ? AND height < ?'),
      getMeta: p('SELECT v FROM meta WHERE k = ?'),
      putMeta: p('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)'),
      delMeta: p('DELETE FROM meta WHERE k = ?'),
    };
  }

  close(): void {
    this.db.close();
  }

  // Runs fn inside one sqlite transaction. A throw rolls back every write.
  atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  putBlock(id: Bytes, height: number, prev: Bytes, work: bigint, header: Bytes, body: Bytes): void {
    this.s.putBlock.run(id, height, prev, work.toString(), STATUS_VALID, header, body);
  }

  blockRow(id: Bytes): BlockRow | undefined {
    const r = this.s.blockRow.get(id);
    return r ? toBlockRow(r) : undefined;
  }

  blockBytes(id: Bytes): { header: Bytes; body: Bytes } | undefined {
    const r = this.s.blockBody.get(id);
    return r ? { header: r.header as Bytes, body: r.body as Bytes } : undefined;
  }

  setStatus(id: Bytes, status: number): void {
    this.s.setStatus.run(status, id);
  }

  children(id: Bytes): BlockRow[] {
    return this.s.children.all(id).map(toBlockRow);
  }

  // Valid blocks by total work, heaviest first. Work is a decimal string
  // without leading zeros, so ordering by length then text is numeric order.
  heaviestBlocks(limit: number): BlockRow[] {
    return this.s.heaviest.all(limit).map(toBlockRow);
  }

  bestId(height: number): Bytes | undefined {
    const r = this.s.bestId.get(height);
    return r ? (r.id as Bytes) : undefined;
  }

  setBest(height: number, id: Bytes): void {
    this.s.setBest.run(height, id);
  }

  delBest(height: number): void {
    this.s.delBest.run(height);
  }

  bestHeight(): number {
    const r = this.s.bestHeight.get();
    return r && r.h !== null ? Number(r.h) : -1;
  }

  getAccount(addr: Bytes): Account | undefined {
    const r = this.s.getAccount.get(addr);
    return r ? { balance: BigInt(r.balance as string), nonce: Number(r.nonce) } : undefined;
  }

  putAccount(addr: Bytes, a: Account): void {
    this.s.putAccount.run(addr, a.balance.toString(), a.nonce);
  }

  delAccount(addr: Bytes): void {
    this.s.delAccount.run(addr);
  }

  getPubKey(addr: Bytes): Bytes | undefined {
    const r = this.s.getKey.get(addr);
    return r ? (r.pubkey as Bytes) : undefined;
  }

  putPubKey(addr: Bytes, pubkey: Bytes): void {
    this.s.putKey.run(addr, pubkey);
  }

  delPubKey(addr: Bytes): void {
    this.s.delKey.run(addr);
  }

  hasBurn(id: Bytes): boolean {
    return this.s.hasBurn.get(id) !== undefined;
  }

  addBurn(id: Bytes): void {
    this.s.addBurn.run(id);
  }

  delBurn(id: Bytes): void {
    this.s.delBurn.run(id);
  }

  putUndo(id: Bytes, u: UndoRecord): void {
    this.s.putUndo.run(id, JSON.stringify(u));
  }

  getUndo(id: Bytes): UndoRecord | undefined {
    const r = this.s.getUndo.get(id);
    return r ? (JSON.parse(r.data as string) as UndoRecord) : undefined;
  }

  delUndo(id: Bytes): void {
    this.s.delUndo.run(id);
  }

  putTx(txid: Bytes, height: number, raw: Bytes): void {
    this.s.putTx.run(txid, height, raw);
  }

  getTx(txid: Bytes): { height: number; raw: Bytes } | undefined {
    const r = this.s.getTx.get(txid);
    return r ? { height: Number(r.height), raw: r.raw as Bytes } : undefined;
  }

  putHistory(addr: Bytes, height: number, txid: Bytes): void {
    this.s.putHistory.run(addr, height, txid);
  }

  // Removes the tx index and history rows written for one best chain height.
  dropIndexAt(height: number): void {
    this.s.delTxAt.run(height);
    this.s.delHistoryAt.run(height);
  }

  history(addr: Bytes, limit: number, beforeHeight: number): { txid: Bytes; height: number; raw: Bytes }[] {
    return this.s.history.all(addr, beforeHeight, limit).map((r) => ({
      txid: r.txid as Bytes,
      height: Number(r.height),
      raw: r.raw as Bytes,
    }));
  }

  allCheckpoints(): Bytes[] {
    return this.s.allCheckpoints.all().map((r) => r.raw as Bytes);
  }

  putCheckpoint(height: number, raw: Bytes): void {
    this.s.putCheckpoint.run(height, raw);
  }

  delCheckpoint(height: number): void {
    this.s.delCheckpoint.run(height);
  }

  allCerts(): Bytes[] {
    return this.s.allCerts.all().map((r) => r.raw as Bytes);
  }

  putCert(serial: number, raw: Bytes): void {
    this.s.putCert.run(serial, raw);
  }

  // Deletes what a pruned node does not keep for heights from..to-1: block
  // bodies (headers stay), undo records, the transaction index and address
  // history. Call inside atomic(): lowestBlock moves in the same transaction.
  pruneHeights(from: number, to: number): void {
    this.s.pruneBodies.run(from, to);
    this.s.pruneUndo.run(from, to);
    this.s.pruneTx.run(from, to);
    this.s.pruneHistory.run(from, to);
    this.putMeta('lowestBlock', String(to));
  }

  getMeta(k: string): string | undefined {
    const r = this.s.getMeta.get(k);
    return r ? (r.v as string) : undefined;
  }

  putMeta(k: string, v: string): void {
    this.s.putMeta.run(k, v);
  }

  delMeta(k: string): void {
    this.s.delMeta.run(k);
  }
}
