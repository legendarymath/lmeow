import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { splitReward } from './pplns.ts';

export interface BlockRow {
  block_id: string;
  height: number;
  reward: string;
  last_share: number;
  found_at: number;
  status: 'pending' | 'orphaned' | 'credited';
  confirmations: number;
  fee: string | null;
}

export interface PayoutRow {
  id: number;
  address: string;
  amount: string;
  fee: string;
  nonce: number;
  txid: string;
  hex: string;
  status: 'signed' | 'sent' | 'confirmed' | 'failed';
  created: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS shares (
  id INTEGER PRIMARY KEY, address TEXT NOT NULL, worker TEXT NOT NULL,
  difficulty TEXT NOT NULL, height INTEGER NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS shares_ts ON shares(ts);
CREATE TABLE IF NOT EXISTS blocks (
  block_id TEXT PRIMARY KEY, height INTEGER NOT NULL, reward TEXT NOT NULL,
  last_share INTEGER NOT NULL, found_at INTEGER NOT NULL, status TEXT NOT NULL,
  confirmations INTEGER NOT NULL DEFAULT 0, fee TEXT);
CREATE TABLE IF NOT EXISTS credits (
  block_id TEXT NOT NULL, address TEXT NOT NULL, amount TEXT NOT NULL,
  PRIMARY KEY (block_id, address));
CREATE TABLE IF NOT EXISTS payouts (
  id INTEGER PRIMARY KEY, address TEXT NOT NULL, amount TEXT NOT NULL, fee TEXT NOT NULL,
  nonce INTEGER NOT NULL, txid TEXT NOT NULL UNIQUE, hex TEXT NOT NULL,
  status TEXT NOT NULL, created INTEGER NOT NULL);
`;

// Amounts are stored as decimal text and summed as bigint in JS so nothing
// passes through a float.
export class Ledger {
  readonly db: DatabaseSync;

  constructor(dataDir: string) {
    if (dataDir === ':memory:') {
      this.db = new DatabaseSync(':memory:');
    } else {
      mkdirSync(dataDir, { recursive: true });
      this.db = new DatabaseSync(join(dataDir, 'pool.sqlite'));
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    }
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  addShare(address: string, worker: string, difficulty: bigint, height: number, ts: number): number {
    const r = this.db
      .prepare('INSERT INTO shares (address, worker, difficulty, height, ts) VALUES (?, ?, ?, ?, ?)')
      .run(address, worker, difficulty.toString(), height, ts);
    return Number(r.lastInsertRowid);
  }

  addBlock(blockId: string, height: number, reward: bigint, lastShare: number, ts: number): void {
    this.db
      .prepare("INSERT OR IGNORE INTO blocks (block_id, height, reward, last_share, found_at, status) VALUES (?, ?, ?, ?, ?, 'pending')")
      .run(blockId, height, reward.toString(), lastShare, ts);
  }

  openBlocks(): BlockRow[] {
    return this.db.prepare("SELECT * FROM blocks WHERE status != 'credited' ORDER BY height").all() as unknown as BlockRow[];
  }

  setBlockState(blockId: string, status: 'pending' | 'orphaned', confirmations: number): void {
    this.db.prepare("UPDATE blocks SET status = ?, confirmations = ? WHERE block_id = ? AND status != 'credited'").run(status, confirmations, blockId);
  }

  // Credits a matured block once. The status check sits inside the same
  // transaction as the inserts, so a second call or a restart is a no-op.
  creditBlock(blockId: string, confirmations: number, feeBps: number, window: number): boolean {
    return this.tx(() => {
      const b = this.db.prepare('SELECT * FROM blocks WHERE block_id = ?').get(blockId) as unknown as BlockRow | undefined;
      if (!b || b.status === 'credited') return false;
      const rows = this.db
        .prepare('SELECT address, difficulty FROM shares WHERE id <= ? ORDER BY id DESC LIMIT ?')
        .all(b.last_share, window) as { address: string; difficulty: string }[];
      const split = splitReward(BigInt(b.reward), feeBps, rows.map((r) => ({ address: r.address, difficulty: BigInt(r.difficulty) })));
      const ins = this.db.prepare('INSERT INTO credits (block_id, address, amount) VALUES (?, ?, ?)');
      for (const [address, amount] of split.credits) ins.run(blockId, address, amount.toString());
      this.db.prepare("UPDATE blocks SET status = 'credited', confirmations = ?, fee = ? WHERE block_id = ?").run(confirmations, split.fee.toString(), blockId);
      return true;
    });
  }

  creditsFor(blockId: string): Map<string, bigint> {
    const out = new Map<string, bigint>();
    for (const r of this.db.prepare('SELECT address, amount FROM credits WHERE block_id = ?').all(blockId) as { address: string; amount: string }[]) {
      out.set(r.address, BigInt(r.amount));
    }
    return out;
  }

  // Balance = credits minus every payout that is not known to have failed.
  // A payout row is written before its transaction is broadcast.
  balances(): Map<string, bigint> {
    const out = new Map<string, bigint>();
    for (const r of this.db.prepare('SELECT address, amount FROM credits').all() as { address: string; amount: string }[]) {
      out.set(r.address, (out.get(r.address) ?? 0n) + BigInt(r.amount));
    }
    for (const r of this.db.prepare("SELECT address, amount FROM payouts WHERE status != 'failed'").all() as { address: string; amount: string }[]) {
      out.set(r.address, (out.get(r.address) ?? 0n) - BigInt(r.amount));
    }
    return out;
  }

  addPayout(p: Omit<PayoutRow, 'id' | 'status'>): void {
    this.db
      .prepare("INSERT INTO payouts (address, amount, fee, nonce, txid, hex, status, created) VALUES (?, ?, ?, ?, ?, ?, 'signed', ?)")
      .run(p.address, p.amount, p.fee, p.nonce, p.txid, p.hex, p.created);
  }

  setPayoutStatus(txid: string, status: PayoutRow['status']): void {
    this.db.prepare('UPDATE payouts SET status = ? WHERE txid = ?').run(status, txid);
  }

  outstandingPayouts(): PayoutRow[] {
    return this.db.prepare("SELECT * FROM payouts WHERE status IN ('signed', 'sent') ORDER BY nonce").all() as unknown as PayoutRow[];
  }

  recentPayouts(limit: number): PayoutRow[] {
    return this.db.prepare('SELECT * FROM payouts ORDER BY id DESC LIMIT ?').all(limit) as unknown as PayoutRow[];
  }

  recentBlocks(limit: number): BlockRow[] {
    return this.db.prepare('SELECT * FROM blocks ORDER BY height DESC LIMIT ?').all(limit) as unknown as BlockRow[];
  }

  blockCounts(): Record<string, number> {
    const out: Record<string, number> = { pending: 0, orphaned: 0, credited: 0 };
    for (const r of this.db.prepare('SELECT status, COUNT(*) AS n FROM blocks GROUP BY status').all() as { status: string; n: number }[]) out[r.status] = r.n;
    return out;
  }

  sharesSince(ts: number): { address: string; worker: string; difficulty: string }[] {
    return this.db.prepare('SELECT address, worker, difficulty FROM shares WHERE ts >= ?').all(ts) as { address: string; worker: string; difficulty: string }[];
  }
}
