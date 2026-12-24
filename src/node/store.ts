import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { join, resolve } from 'node:path';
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

// sha256 of the stored header bytes, then the proof bytes (see the auxsum column).
export function auxSum(header: Bytes, aux: Bytes): Bytes {
  return new Uint8Array(createHash('sha256').update(header).update(aux).digest());
}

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

// One node per data folder (fault H5). The lock is an exclusive sqlite lock on its own empty
// file, node.lock, held by an open handle for as long as the store is open. The operating system
// drops it when the process ends in any way (a crash, kill -9, a power cut, TerminateProcess),
// so a lock can never outlive its node and there is no process id to go stale after a reboot.
// chain.sqlite itself is not locked: readers that open it read only keep working.
// On Linux do not open node.lock with other code inside a node process: closing any handle to
// the file in the locking process drops a POSIX lock. sqlite itself takes care of this.
//
// On Linux a held file can be removed or renamed, and then a second start would lock a new
// node.lock beside the running node (fault PP14, 2026-12-23). So there the folder itself is locked
// too: the node listens on a unix socket name in the kernel's own name space (an abstract socket),
// made of the device and inode number of the data folder. Such a name is no file, so nothing in the
// folder can take it away. It can have one owner, and the kernel drops it when the process ends in
// any way. It is only asked for once node.lock is held. Two limits: processes in different network
// name spaces (two containers on one shared folder) do not see each other's names, so there
// node.lock alone counts, and macOS has no such names. Windows refuses to remove a held file.
export const LOCK_FILE = 'node.lock';

// How long a start waits for a lock that is being let go. Windows may take a moment to drop
// the locks of a process that was killed. Far below the 5 second restart delay of the services.
export const LOCK_WAIT_MS = 2000;

export class DataDirInUse extends Error {
  readonly dataDir: string;

  constructor(dataDir: string) {
    super(
      `Another node is running on the data folder ${dataDir}. Stop it first or use another --data folder. ` +
        'This start changed nothing in the folder.',
    );
    this.name = 'DataDirInUse';
    this.dataDir = dataDir;
  }
}

export class LockFileNotWritable extends Error {
  readonly file: string;
  // sqlite's own words, for a test or a debugger. The operator gets the plain line only.
  readonly sqliteMessage: string;

  constructor(file: string, sqliteMessage: string) {
    super(`The lock file ${file} cannot be written. Check its permissions and owner. This start changed nothing in the folder.`);
    this.name = 'LockFileNotWritable';
    this.file = file;
    this.sqliteMessage = sqliteMessage;
  }
}

export class DataDirLock {
  private db: DatabaseSync | null;
  private folderName: Server | null;
  // Why the folder name could not be taken on a system that has such names, or null. The lock on
  // node.lock holds all the same. ChainState logs it.
  readonly nameProblem: string | null;
  private handOver = false;

  readonly dataDir: string;

  private constructor(dataDir: string, db: DatabaseSync, folderName: Server | null, nameProblem: string | null) {
    this.dataDir = dataDir;
    this.db = db;
    this.folderName = folderName;
    this.nameProblem = nameProblem;
  }

  // Takes the lock of an existing folder or throws DataDirInUse. Writes nothing when the lock
  // is held elsewhere. The folder must exist.
  static acquire(dataDir: string, waitMs = LOCK_WAIT_MS): DataDirLock {
    const dir = resolve(dataDir);
    // This process holds it already: refuse at once instead of waiting.
    if (held.has(dir)) throw new DataDirInUse(dir);
    // Two starts that race (fault R1, 2026-12-23) could both be refused. Each side took a SHARED
    // lock on its way to EXCLUSIVE. One side then held PENDING and waited for the other's SHARED,
    // and the other, under locking_mode EXCLUSIVE, kept its SHARED while it waited for RESERVED.
    // Both waited out the timeout. Now the locking mode stays normal, so a side that fails a step
    // lets its SHARED go and the other side gets through. On top of that a try that still meets
    // a lock closes its handle, which drops every lock it got, sleeps and tries again until
    // waitMs is used up. A real holder keeps its lock for its whole life, so it is still refused,
    // after waitMs and at most one more try.
    const deadline = Date.now() + waitMs;
    const { db, name } = (() => {
      for (let attempt = 0; ; attempt++) {
        const db = tryLock(dir, Math.max(0, Math.min(TRY_WAIT_MS, deadline - Date.now())));
        if (db !== 'busy') {
          const name = takeFolderName(dir);
          if (name !== 'busy') return { db, name };
          db.close();
        }
        const pause = retryPause(attempt);
        if (Date.now() + pause > deadline) throw new DataDirInUse(dir);
        sleepMs(pause);
      }
    })();
    // The lock is proved by a write (fault P14). When node.lock cannot be opened for writing,
    // sqlite opens it read only without a word, and on such a handle BEGIN EXCLUSIVE takes no
    // real lock, so two processes would both hold the folder. node:sqlite has no open flag that
    // turns that fallback off. A write in this transaction fails on a read only handle. The
    // transaction is never committed: the change stays in the page cache and the memory journal
    // and is dropped when the handle closes, so the file stays empty on disk.
    try {
      db.exec('CREATE TABLE lock_proof (x INTEGER)');
    } catch (e) {
      db.close();
      name.server?.close();
      throw new LockFileNotWritable(join(dir, LOCK_FILE), (e as Error).message);
    }
    const lock = new DataDirLock(dir, db, name.server, name.problem);
    // The map keeps every held lock and its handle reachable until release(), so the garbage
    // collector can never close a lock that nobody refers to any more.
    held.set(dir, lock);
    return lock;
  }

  // The next Store opened in this process on this folder takes over this lock instead of
  // taking a new one. For main.ts, which locks the folder before it does anything else in it.
  handToNextStore(): void {
    if (this.db === null) throw new Error('this lock was already released');
    this.handOver = true;
    handed.set(this.dataDir, this);
  }

  static claimHanded(dataDir: string): DataDirLock | undefined {
    const dir = resolve(dataDir);
    const lock = handed.get(dir);
    if (!lock || !lock.handOver) return undefined;
    lock.handOver = false;
    handed.delete(dir);
    return lock;
  }

  get released(): boolean {
    return this.db === null;
  }

  release(): void {
    if (this.db === null) return;
    const db = this.db;
    this.db = null;
    if (handed.get(this.dataDir) === this) handed.delete(this.dataDir);
    if (held.get(this.dataDir) === this) held.delete(this.dataDir);
    // node.lock goes last: a start that gets it finds the name free.
    this.folderName?.close();
    this.folderName = null;
    db.close();
  }
}

// The longest sqlite busy wait of one try, in milliseconds.
const TRY_WAIT_MS = 100;

// One try for the lock with a short sqlite busy wait. Gives the open handle with the exclusive
// lock, or 'busy' after closing the handle so that it keeps no lock at all.
function tryLock(dir: string, sqliteWaitMs: number): DatabaseSync | 'busy' {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(join(dir, LOCK_FILE), { timeout: sqliteWaitMs });
  } catch (e) {
    throw new Error(`cannot open the lock file of the data folder ${dir}: ${(e as Error).message}`);
  }
  try {
    // The journal stays in memory, so no node.lock-journal is ever made (journal_mode OFF is
    // refused by this sqlite and would leave a 512 byte journal, seen 2026-12-23). The open
    // transaction, never committed, holds the exclusive lock until the handle closes. The locking
    // mode stays normal on purpose (see acquire).
    db.exec('PRAGMA journal_mode = MEMORY');
    db.exec('BEGIN EXCLUSIVE');
    return db;
  } catch (e) {
    db.close();
    if (/locked|busy/i.test((e as Error).message)) return 'busy';
    throw new Error(`cannot lock the data folder ${dir}: ${(e as Error).message}`);
  }
}

// Takes the kernel's name for this folder on Linux (see LOCK_FILE). 'busy' when another process has
// it. The bind happens inside listen(), so listening is true or false when listen() returns. The
// socket takes no connection: whoever connects is closed at once. It never keeps the process alive.
function takeFolderName(dir: string): { server: Server | null; problem: string | null } | 'busy' {
  if (process.platform !== 'linux') return { server: null, problem: null };
  const st = statSync(dir, { bigint: true });
  const name = `lmeow-node-${st.dev}-${st.ino}`;
  const server = createServer((c) => c.destroy());
  // A failed bind is told by an event in a later tick. It was judged here already.
  server.on('error', () => {});
  let problem = 'the system refused the name';
  try {
    server.listen({ path: '\0' + name, exclusive: true });
  } catch (e) {
    problem = (e as Error).message;
  }
  if (server.listening) {
    server.unref();
    return { server, problem: null };
  }
  return folderNameTaken(name) ? 'busy' : { server: null, problem };
}

// True when the kernel's list of unix sockets shows this name. An abstract name starts with @ there.
function folderNameTaken(name: string): boolean {
  try {
    return readFileSync('/proc/net/unix', 'latin1')
      .split('\n')
      .some((l) => l.trimEnd().endsWith(' @' + name));
  } catch {
    return false;
  }
}

// The pause before try number attempt + 1, from 5 to 35 milliseconds. It is a hash of the process
// id and the try number, so two racers walk different sequences of pauses and do not stay in step.
// A pause from pid mod 11 alone was not enough: two racers with the same remainder kept meeting
// and both were refused (seen on Linux, 1 round of 300). No random numbers.
export function retryPause(attempt: number, pid = process.pid): number {
  let h = Math.imul(pid ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(attempt + 1, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h ^= h >>> 15;
  return 5 + ((h >>> 0) % 31);
}

const napCell = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms: number): void {
  Atomics.wait(napCell, 0, 0, ms);
}

// The locks this process holds by folder, and locks waiting for their Store.
const held = new Map<string, DataDirLock>();
const handed = new Map<string, DataDirLock>();

// Thin typed layer over the sqlite file. All consensus logic lives in chain.ts.
export class Store {
  readonly db: DatabaseSync;
  private readonly s: Record<string, StatementSync>;
  private readonly lock: DataDirLock | null = null;

  constructor(dataDir: string) {
    let file = ':memory:';
    if (dataDir !== ':memory:') {
      mkdirSync(dataDir, { recursive: true });
      // The lock comes before chain.sqlite is opened, so a second node never touches the store.
      this.lock = DataDirLock.claimHanded(dataDir) ?? DataDirLock.acquire(dataDir);
      file = join(dataDir, 'chain.sqlite');
    }
    try {
      this.db = new DatabaseSync(file);
      this.s = this.setup();
    } catch (e) {
      try {
        (this as { db?: DatabaseSync }).db?.close();
      } catch {
        // already closed
      }
      this.lock?.release();
      throw e;
    }
  }

  private setup(): Record<string, StatementSync> {
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA);
    // The proof of a merge mined block. NULL for every other block. A folder made before this
    // column existed gets it here, with NULL in every old row. Pruning never touches it.
    const columns = this.db.prepare('PRAGMA table_info(blocks)').all();
    if (!columns.some((c) => c.name === 'aux')) this.db.exec('ALTER TABLE blocks ADD COLUMN aux BLOB');
    // auxsum: sha256 of the stored header bytes and then the proof bytes, written with every block
    // that has a proof, after its work check passed. NULL for every other block and in rows written
    // before this column existed.
    if (!columns.some((c) => c.name === 'auxsum')) this.db.exec('ALTER TABLE blocks ADD COLUMN auxsum BLOB');
    const p = (sql: string) => this.db.prepare(sql);
    return {
      putBlock: p('INSERT OR IGNORE INTO blocks (id, height, prev, work, status, header, body, aux, auxsum) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      blockRow: p('SELECT id, height, prev, work, status, header FROM blocks WHERE id = ?'),
      blockBody: p('SELECT header, body, aux, auxsum FROM blocks WHERE id = ?'),
      blockAux: p('SELECT header, aux, auxsum FROM blocks WHERE id = ?'),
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

  // A second close does nothing: a constructor that fails closes its store, and a caller that
  // also closes it must not fail.
  // The store closes before the lock goes, so a node that takes the folder next never meets an
  // open handle of this one.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } finally {
      this.lock?.release();
    }
  }
  private closed = false;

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

  // aux: the proof of a merge mined block, or null for a block without one. A caller stores a
  // proof only after the block's work check passed, so auxsum marks bytes that were good.
  putBlock(id: Bytes, height: number, prev: Bytes, work: bigint, header: Bytes, body: Bytes, aux: Bytes | null = null): void {
    this.s.putBlock.run(id, height, prev, work.toString(), STATUS_VALID, header, body, aux, aux === null ? null : auxSum(header, aux));
  }

  blockRow(id: Bytes): BlockRow | undefined {
    const r = this.s.blockRow.get(id);
    return r ? toBlockRow(r) : undefined;
  }

  // aux is null for a block without a proof. A pruned block keeps its header and its proof.
  // auxsum is null when no sum was stored (no proof, or a row older than the column).
  blockBytes(id: Bytes): { header: Bytes; body: Bytes; aux: Bytes | null; auxsum: Bytes | null } | undefined {
    const r = this.s.blockBody.get(id);
    return r ? { header: r.header as Bytes, body: r.body as Bytes, aux: (r.aux as Bytes | null) ?? null, auxsum: (r.auxsum as Bytes | null) ?? null } : undefined;
  }

  // The stored header bytes, proof and sum of a block. aux is null when it has none. Undefined
  // when the block is unknown.
  blockAux(id: Bytes): { header: Bytes; aux: Bytes | null; auxsum: Bytes | null } | undefined {
    const r = this.s.blockAux.get(id);
    return r ? { header: r.header as Bytes, aux: (r.aux as Bytes | null) ?? null, auxsum: (r.auxsum as Bytes | null) ?? null } : undefined;
  }

  // The blocks at this height or above whose version is none of these, lowest first. 'best': those on
  // the best chain, the lowest only. 'valid side': those off the best chain that are not marked
  // invalid. SQLite compares the first four header bytes, so no header is parsed.
  oldVersionRows(from: number, versions: [number, number], which: 'best' | 'valid side'): { id: Bytes; height: number }[] {
    const le = (n: number) => {
      const b = new Uint8Array(4);
      new DataView(b.buffer).setUint32(0, n, true);
      return b;
    };
    const on = 'EXISTS (SELECT 1 FROM best WHERE best.height = blocks.height AND best.id = blocks.id)';
    return this.db
      .prepare(
        'SELECT id, height FROM blocks WHERE height >= ? AND substr(header, 1, 4) NOT IN (?, ?) AND ' +
          (which === 'best' ? `${on} ORDER BY height LIMIT 1` : `status = ${STATUS_VALID} AND NOT ${on} ORDER BY height`),
      )
      .all(from, le(versions[0]), le(versions[1]))
      .map((r) => ({ id: r.id as Bytes, height: Number(r.height) }));
  }

  // Why the folder itself could not be locked beside node.lock, or null (DataDirLock.nameProblem).
  lockProblem(): string | null {
    return this.lock?.nameProblem ?? null;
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
