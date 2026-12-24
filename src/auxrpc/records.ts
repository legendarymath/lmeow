// The bridge's journal, in one sqlite file. A payment is written here, signed bytes and all,
// before it is sent to the node. After a crash the same bytes are sent again and nothing new is
// signed. Amounts are decimal text and are summed as bigint.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { FolderLocked } from './lock.ts';

// signed: in the journal, not yet taken by the node. sent: the node took it. done: mined deeper
// than any reorg. failed: never sent, or its nonce went to another transaction. Nothing was paid.
// released: the operator released it with the release command after the node refused it for
// good. Nothing was paid by the bridge, the operator settles it by hand, and its nonce is free.
export type PaymentStatus = 'signed' | 'sent' | 'done' | 'failed' | 'released';

// The signed bytes of a transfer are read with it only where they are needed: open() leaves them
// out, since a list of 10,000 holds 68 MB of them.
export type OpenRow = Omit<PaymentRow, 'hex'>;
// A signed transfer before it is in the journal.
export type NewPayment = Omit<PaymentRow, 'id' | 'request' | 'status' | 'created' | 'accepted' | 'mined' | 'mined_height' | 'mined_block' | 'gone_height' | 'gone_block'>;

export interface PaymentRow {
  id: number;
  request: string;
  position: number;
  address: string;
  amount: string;
  fee: string;
  nonce: number;
  type: number;
  txid: string;
  hex: string;
  status: PaymentStatus;
  created: number;
  // 1 once the node has taken it. Its bytes may then sit with peers and can still be applied.
  accepted: number;
  mined: number;
  // Where the node first showed it mined: the height and the block id there. null until known.
  mined_height: number | null;
  mined_block: string | null;
  // Rule B: where the node first showed this row's nonce used by another transaction, the tip
  // height and block id then. The row is failed only once the node calls that block settled.
  gone_height: number | null;
  gone_block: string | null;
}

export type AnswerState = 'open' | 'answered' | 'undelivered' | 'unsure' | 'acknowledged';

export interface RequestRow {
  id: string;
  method: string;
  created: number;
  answer: AnswerState;
}

// Whose journal this is. Written once, when the bridge first starts on it.
export interface Identity {
  // The payout address, the network name and the genesis id.
  address: string;
  network: string;
  genesis: string;
  // Every transfer of the key below this nonce was made before this journal. 0 for a key that had
  // spent nothing.
  first_nonce: number;
  created: number;
}

export interface RewardRow {
  block_id: string;
  height: number;
  miner: string;
  created: number;
  // Since round 6: the reward in paws and the header bytes in hex, written at submit time, so a
  // block the node no longer knows or has pruned can still be answered. null in older journals.
  reward: string | null;
  header: string | null;
  // Whether the pool got its true: 1 yes, or another line told the operator. 0 not known yet.
  told?: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, method TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY, request TEXT NOT NULL REFERENCES requests(id), position INTEGER NOT NULL,
  address TEXT NOT NULL, amount TEXT NOT NULL, fee TEXT NOT NULL, nonce INTEGER NOT NULL,
  type INTEGER NOT NULL, txid TEXT NOT NULL UNIQUE, hex TEXT NOT NULL, status TEXT NOT NULL,
  created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS payments_request ON payments(request);
CREATE INDEX IF NOT EXISTS payments_status ON payments(status);
CREATE INDEX IF NOT EXISTS payments_nonce ON payments(nonce);
CREATE TABLE IF NOT EXISTS rewards (
  block_id TEXT PRIMARY KEY, height INTEGER NOT NULL, miner TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS handovers (
  block_id TEXT PRIMARY KEY, height INTEGER NOT NULL, miner TEXT NOT NULL, created INTEGER NOT NULL,
  reward TEXT NOT NULL, header TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS identity (
  one INTEGER PRIMARY KEY CHECK (one = 1), address TEXT NOT NULL, network TEXT NOT NULL,
  genesis TEXT NOT NULL, first_nonce INTEGER NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bodies (txid TEXT PRIMARY KEY, hex TEXT NOT NULL);
`;

// Every column of a payment but the bytes. The bytes of a long list lie in bodies, those of a
// short one, and of every older journal, in the row itself.
const LIGHT = 'id, request, position, address, amount, fee, nonce, type, txid, status, created, accepted, mined, mined_height, mined_block, gone_height, gone_block';
const FULL = `${LIGHT}, CASE WHEN hex = '' THEN (SELECT b.hex FROM bodies b WHERE b.txid = payments.txid) ELSE hex END AS hex`;
// A list longer than this has its bytes written ahead, this many transfers in one step, so no
// step holds the bridge for long.
export const BODY_CHUNK = 100;

export const JOURNAL_FILE = 'auxrpc.sqlite';
export const JOURNAL_LOCKED = 'Another process holds the journal of the data folder';

// For the operator's commands, which only read or mark what a journal holds. Opening would make an
// empty one, and an empty one would answer that nothing waits.
export function needJournal(dataDir: string): void {
  if (!existsSync(join(dataDir, JOURNAL_FILE))) {
    throw new Error(`There is no journal (${JOURNAL_FILE}) in the data folder ${dataDir}. Check dataDir in the settings file. Nothing was read or changed.`);
  }
}

// An error of the journal itself, not of the node or of the code around it.
export function journalError(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('ERR_SQLITE') || code === 'ERR_INVALID_STATE');
}

export class Records {
  readonly db: DatabaseSync;
  // True while tx() runs its own transaction.
  private inTx = false;
  // Set when a COMMIT reported an error, until a later write went through. The failed bytes can
  // still lie in the file, and a restart could then take them for committed.
  private unsure = false;

  constructor(dataDir: string) {
    if (dataDir === ':memory:') {
      this.db = new DatabaseSync(':memory:');
    } else {
      mkdirSync(dataDir, { recursive: true });
      this.db = new DatabaseSync(join(dataDir, JOURNAL_FILE), { timeout: 0 });
      // The journal is its own lock. In exclusive locking mode SQLite keeps the operating
      // system's lock on the file from the first write until the connection closes, so a second
      // process cannot read or write it, whatever bridge.lock says. Set before the first access,
      // so WAL mode uses no shared memory file either.
      try {
        this.db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; BEGIN EXCLUSIVE; COMMIT;');
      } catch (e) {
        this.db.close();
        if (/locked|busy/i.test((e as Error).message)) throw new FolderLocked(`${JOURNAL_LOCKED} ${dataDir}. Nothing was started.`);
        throw e;
      }
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    // A journal written before the accepted column existed. Every transfer of it counts as taken,
    // so none of them can be released.
    const cols = this.db.prepare('PRAGMA table_info(payments)').all() as unknown as { name: string }[];
    if (!cols.some((c) => c.name === 'accepted')) {
      this.db.exec("ALTER TABLE payments ADD COLUMN accepted INTEGER NOT NULL DEFAULT 1; UPDATE payments SET accepted = 1;");
    }
    // A journal written before round 6 has rewards without reward and header.
    const rcols = this.db.prepare('PRAGMA table_info(rewards)').all() as unknown as { name: string }[];
    if (!rcols.some((c) => c.name === 'reward')) this.db.exec('ALTER TABLE rewards ADD COLUMN reward TEXT;');
    if (!rcols.some((c) => c.name === 'header')) this.db.exec('ALTER TABLE rewards ADD COLUMN header TEXT;');
    // Round 7: 1 once the node showed the transfer in a block, back to 0 if it showed it in its
    // mempool again (a reorg). A journal without it counts only its done rows as applied.
    if (!cols.some((c) => c.name === 'mined')) this.db.exec('ALTER TABLE payments ADD COLUMN mined INTEGER NOT NULL DEFAULT 0;');
    // Round 8: where the answer stands. Requests of an older journal count as answered.
    const qcols = this.db.prepare('PRAGMA table_info(requests)').all() as unknown as { name: string }[];
    if (!qcols.some((c) => c.name === 'answer')) this.db.exec("ALTER TABLE requests ADD COLUMN answer TEXT NOT NULL DEFAULT 'answered';");
    if (!cols.some((c) => c.name === 'gone_height')) this.db.exec('ALTER TABLE payments ADD COLUMN gone_height INTEGER; ALTER TABLE payments ADD COLUMN gone_block TEXT;');
    if (!cols.some((c) => c.name === 'mined_height')) this.db.exec('ALTER TABLE payments ADD COLUMN mined_height INTEGER; ALTER TABLE payments ADD COLUMN mined_block TEXT;');
    // Round 10: whether the pool got its true for a block. Older rows count as told.
    if (!rcols.some((c) => c.name === 'told')) this.db.exec('ALTER TABLE rewards ADD COLUMN told INTEGER NOT NULL DEFAULT 1;');
  }

  // The database for every read and write of this class. tx() never yields, so a transaction that
  // is open outside of it is one whose ROLLBACK failed. Its rows were never committed and nobody
  // may see them, let alone act on them: it is rolled back here first, and while that fails this
  // throws, so nothing is read, sent or marked.
  private get q(): DatabaseSync {
    if (!this.inTx && this.db.isTransaction) this.db.exec('ROLLBACK');
    return this.db;
  }

  identity(): Identity | undefined {
    return this.q.prepare('SELECT address, network, genesis, first_nonce, created FROM identity').get() as unknown as Identity | undefined;
  }

  setIdentity(i: Identity): void {
    this.q.prepare('INSERT OR REPLACE INTO identity (one, address, network, genesis, first_nonce, created) VALUES (1, ?, ?, ?, ?, ?)').run(i.address, i.network, i.genesis, i.first_nonce, i.created);
  }

  // True for a journal nothing was ever written to.
  empty(): boolean {
    const r = this.q.prepare('SELECT EXISTS (SELECT 1 FROM requests) + EXISTS (SELECT 1 FROM payments) + EXISTS (SELECT 1 FROM rewards) + EXISTS (SELECT 1 FROM handovers) AS n').get() as { n: number };
    return r.n === 0;
  }

  firstPayment(): PaymentRow | undefined {
    return this.q.prepare(`SELECT ${FULL} FROM payments ORDER BY id LIMIT 1`).get() as unknown as PaymentRow | undefined;
  }

  // The lowest nonce this journal does not account for: above every transfer it ever signed, and
  // never below the nonce the key had when the journal began.
  explainedNonce(): number {
    const r = this.q.prepare('SELECT MAX(nonce) AS n FROM payments').get() as { n: number | null };
    return Math.max(this.identity()?.first_nonce ?? 0, r.n === null ? 0 : r.n + 1);
  }

  // The bytes of a part of a long list, before the list is in the journal. Nothing reads them
  // until addRequest names their transfers, all at once.
  addBodies(payments: NewPayment[]): void {
    this.tx(() => {
      // A part left by a list whose clean up failed: same id, so its bytes are as good.
      const ins = this.q.prepare('INSERT OR IGNORE INTO bodies (txid, hex) VALUES (?, ?)');
      for (const p of payments) ins.run(p.txid, p.hex);
    });
  }

  dropBodies(txids: string[]): void {
    this.tx(() => {
      const del = this.q.prepare('DELETE FROM bodies WHERE txid = ? AND NOT EXISTS (SELECT 1 FROM payments WHERE txid = bodies.txid)');
      for (const t of txids) del.run(t);
    });
  }

  // At a start: bytes of lists that never reached the journal. Nothing was answered for them.
  sweepBodies(): void {
    this.q.exec('DELETE FROM bodies WHERE NOT EXISTS (SELECT 1 FROM payments WHERE txid = bodies.txid)');
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.q.exec('BEGIN IMMEDIATE');
    this.inTx = true;
    try {
      const out = fn();
      this.unsure = true;
      this.db.exec('COMMIT');
      this.unsure = false;
      return out;
    } catch (e) {
      try {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
      } catch {
        // Tried again before the next read or write.
      }
      throw e;
    } finally {
      this.inTx = false;
    }
  }

  // One request and all its signed transfers, in one sqlite transaction, with its answer open.
  // bodies: the bytes were written ahead by addBodies.
  addRequest(id: string, method: string, created: number, payments: NewPayment[], bodies = false): void {
    this.tx(() => {
      this.q.prepare("INSERT INTO requests (id, method, created, answer) VALUES (?, ?, ?, 'open')").run(id, method, created);
      const ins = this.q.prepare(
        "INSERT INTO payments (request, position, address, amount, fee, nonce, type, txid, hex, status, created, accepted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'signed', ?, 0)",
      );
      for (const p of payments) ins.run(id, p.position, p.address, p.amount, p.fee, p.nonce, p.type, p.txid, bodies ? '' : p.hex, created);
    });
  }

  setStatus(txid: string, status: PaymentStatus): void {
    if (status === 'sent') this.q.prepare('UPDATE payments SET status = ?, accepted = 1 WHERE txid = ?').run(status, txid);
    else this.q.prepare('UPDATE payments SET status = ? WHERE txid = ?').run(status, txid);
  }

  // Where the answer to a payment call stands: open (written with the rows, not yet out),
  // answered (the response finished), undelivered (the connection closed before it finished),
  // unsure (still open at a start: a crash in between), acknowledged (by the operator).
  setAnswer(request: string, answer: AnswerState): void {
    this.q.prepare('UPDATE requests SET answer = ? WHERE id = ?').run(answer, request);
  }

  // At a start: every answer still open may not have gone out. Reading them and marking them are
  // two steps, so a journal that reads and does not write still names them.
  openAnswers(): string[] {
    return (this.q.prepare("SELECT id FROM requests WHERE answer = 'open' ORDER BY created").all() as { id: string }[]).map((r) => r.id);
  }

  // Calls whose answer the pool may not have, until the operator acknowledges them.
  // withOpen: the bridge is stopped, so an open answer never went out either.
  answersToAct(withOpen = false): RequestRow[] {
    return this.q.prepare(`SELECT * FROM requests WHERE answer IN ('undelivered', 'unsure'${withOpen ? ", 'open'" : ''}) ORDER BY created`).all() as unknown as RequestRow[];
  }

  requestPayments(request: string): OpenRow[] {
    return this.q.prepare(`SELECT ${LIGHT} FROM payments WHERE request = ? ORDER BY position`).all(request) as unknown as OpenRow[];
  }

  setMined(txid: string, mined: boolean): void {
    this.q.prepare('UPDATE payments SET mined = ? WHERE txid = ?').run(mined ? 1 : 0, txid);
  }

  setGoneAt(txid: string, height: number | null, block: string | null): void {
    this.q.prepare('UPDATE payments SET gone_height = ?, gone_block = ? WHERE txid = ?').run(height, block, txid);
  }

  // The place the transfer was mined in, kept until the mark is taken back.
  setMinedAt(txid: string, height: number, block: string | null): void {
    this.q.prepare('UPDATE payments SET mined = 1, mined_height = ?, mined_block = ? WHERE txid = ?').run(height, block, txid);
  }

  // The highest nonce of a transfer the chain applied: done, or seen in a block and not ended
  // since. null when there is none. Read from every row, so open() dropping done rows changes
  // nothing here.
  appliedNonce(): number | null {
    const r = this.q.prepare("SELECT MAX(nonce) AS n FROM payments WHERE status = 'done' OR (mined = 1 AND status IN ('signed', 'sent'))").get() as { n: number | null } | undefined;
    return r?.n ?? null;
  }

  // The highest nonce known to be used in the chain: one of appliedNonce, or one of a row that
  // failed because another transaction used its nonce in a block the node called settled.
  usedNonce(): number | null {
    const r = this.q.prepare("SELECT MAX(nonce) AS n FROM payments WHERE status = 'done' OR (mined = 1 AND status IN ('signed', 'sent')) OR (status = 'failed' AND gone_height IS NOT NULL)").get() as { n: number | null } | undefined;
    return r?.n ?? null;
  }

  markAccepted(txid: string): void {
    this.q.prepare('UPDATE payments SET accepted = 1 WHERE txid = ?').run(txid);
  }

  // Only after a clear refusal of an attempt that began with accepted 0.
  clearAccepted(txid: string): void {
    this.q.prepare("UPDATE payments SET accepted = 0 WHERE txid = ? AND status = 'signed'").run(txid);
  }

  // Marks these transfers released, all in one sqlite transaction, and only if each is still open
  // and was never taken by the node. Returns false and changes nothing otherwise.
  release(txids: string[]): boolean {
    return this.tx(() => {
      const check = this.q.prepare("SELECT 1 FROM payments WHERE txid = ? AND status = 'signed' AND accepted = 0");
      for (const t of txids) if (!check.get(t)) return false;
      const set = this.q.prepare("UPDATE payments SET status = 'released' WHERE txid = ?");
      for (const t of txids) set.run(t);
      return true;
    });
  }

  // Payments that are signed and not known to have failed, oldest nonce first.
  open(): OpenRow[] {
    return this.q.prepare(`SELECT ${LIGHT} FROM payments WHERE status IN ('signed', 'sent') ORDER BY nonce`).all() as unknown as OpenRow[];
  }

  payment(txid: string): PaymentRow | undefined {
    return this.q.prepare(`SELECT ${FULL} FROM payments WHERE txid = ?`).get(txid) as unknown as PaymentRow | undefined;
  }

  request(id: string): RequestRow | undefined {
    return this.q.prepare('SELECT * FROM requests WHERE id = ?').get(id) as unknown as RequestRow | undefined;
  }

  // After a journal write that reported an error: whether the request is in the file, now and after
  // a restart. Throws while that cannot be told. After a failed COMMIT one more write has to go
  // through first. It takes the place of the failed bytes in the file, or makes them last.
  landed(id: string): boolean {
    if (this.unsure) {
      const v = (this.q.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      this.q.exec(`PRAGMA user_version = ${(v + 1) % 1_000_000}`);
      this.unsure = false;
    }
    return this.request(id) !== undefined;
  }

  paymentsOf(request: string): PaymentRow[] {
    return this.q.prepare(`SELECT ${FULL} FROM payments WHERE request = ? ORDER BY position`).all(request) as unknown as PaymentRow[];
  }

  allPayments(): PaymentRow[] {
    return this.q.prepare(`SELECT ${FULL} FROM payments ORDER BY id`).all() as unknown as PaymentRow[];
  }

  addReward(blockId: string, height: number, miner: string, created: number, reward: string | null = null, header: string | null = null, told = 1): void {
    this.q
      .prepare('INSERT OR IGNORE INTO rewards (block_id, height, miner, created, reward, header, told) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(blockId, height, miner, created, reward, header, told);
  }

  // The pool got its true for this block, or a line told the operator that it may not have.
  setTold(blockId: string): void {
    this.q.prepare('UPDATE rewards SET told = 1 WHERE block_id = ?').run(blockId);
  }

  // At a start: blocks the node took whose answer to the pool never finished.
  untold(): RewardRow[] {
    return this.q.prepare('SELECT * FROM rewards WHERE told = 0 ORDER BY height').all() as unknown as RewardRow[];
  }

  // A solved block, written before the node first sees it. It becomes a reward row on a clear
  // accept, and goes on a clear refusal. Never listed itself.
  addHandover(blockId: string, height: number, miner: string, created: number, reward: string, header: string): void {
    this.q.prepare('INSERT OR IGNORE INTO handovers (block_id, height, miner, created, reward, header) VALUES (?, ?, ?, ?, ?, ?)').run(blockId, height, miner, created, reward, header);
  }

  handovers(limit = 1024): RewardRow[] {
    return this.q.prepare('SELECT * FROM handovers ORDER BY created LIMIT ?').all(limit) as unknown as RewardRow[];
  }

  hasHandover(blockId: string): boolean {
    return this.q.prepare('SELECT 1 FROM handovers WHERE block_id = ?').get(blockId) !== undefined;
  }

  handoverCount(): number {
    return Number((this.q.prepare('SELECT COUNT(*) AS n FROM handovers').get() as { n: number }).n);
  }

  // The node took it: one reward row, the hand over row gone, in one transaction.
  handoverTaken(blockId: string): void {
    this.tx(() => {
      this.q.prepare('INSERT OR IGNORE INTO rewards (block_id, height, miner, created, reward, header) SELECT block_id, height, miner, created, reward, header FROM handovers WHERE block_id = ?').run(blockId);
      this.q.prepare('DELETE FROM handovers WHERE block_id = ?').run(blockId);
    });
  }

  closeHandover(blockId: string): void {
    this.q.prepare('DELETE FROM handovers WHERE block_id = ?').run(blockId);
  }

  // A block this bridge submitted and the node took.
  reward(blockId: string): RewardRow | undefined {
    return this.q.prepare('SELECT * FROM rewards WHERE block_id = ?').get(blockId) as unknown as RewardRow | undefined;
  }

  // Newest first, at most limit rows, since < height <= upTo.
  rewardsIn(miner: string, since: number, upTo: number, limit: number): RewardRow[] {
    return this.q
      .prepare('SELECT * FROM rewards WHERE miner = ? AND height > ? AND height <= ? ORDER BY height DESC LIMIT ?')
      .all(miner, since, upTo, limit) as unknown as RewardRow[];
  }

  rewardsOf(miner: string): RewardRow[] {
    return this.q.prepare('SELECT * FROM rewards WHERE miner = ? ORDER BY height').all(miner) as unknown as RewardRow[];
  }
}
