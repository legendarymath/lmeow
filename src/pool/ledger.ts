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
  // submitted: written before the node's answer (round 9, F3), judged by settleOnce like pending.
  status: 'submitted' | 'pending' | 'orphaned' | 'credited';
  confirmations: number;
  fee: string | null;
  // Round 9 (F4): the PPLNS window of this block as an amount of work, fixed when the row is written.
  // null on rows written before round 9: those keep the launch rule, the newest LEGACY_COUNT_WINDOW shares.
  window_work: string | null;
}

// The launch rule for rows written before round 9: the newest 10,000 shares, the default and the
// value of the live config.
export const LEGACY_COUNT_WINDOW = 10_000;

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
  // Round 10 (L2): why a failed row frees its amount. null on a failed row means no proof, as on every
  // failed row the launch day pool wrote: the ledger check judges it again. Values:
  //   tx:<txid>                another transfer of the pool at the same nonce is settled on the best chain
  //   settled-tip:<h>:<id>     the nonce was used and the tip block where the pool saw that is settled
  //   wrong-era                the bytes were signed for the other key era, settled: they can never be mined
  proof?: string | null;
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
CREATE TABLE IF NOT EXISTS final (
  kind TEXT NOT NULL, id TEXT NOT NULL, height INTEGER, chain_id TEXT,
  PRIMARY KEY (kind, id));
`;

// What each address is owed, as a running sum kept by the database itself: credits minus every payout
// that is not failed. Reading it costs one row per address, not one row per address and block. It is a
// TEMP table with TEMP triggers: it lives in this connection's memory, the file does not change, and it
// is counted again from the two tables at every open. A change by another connection to the same file
// (a repair by hand) does not fire these triggers, so owedNow counts again when data_version moved.
const OWED = `
PRAGMA temp_store = MEMORY;
CREATE TEMP TABLE owed (address TEXT PRIMARY KEY, amount INTEGER NOT NULL);
CREATE INDEX temp.owed_amount ON owed(amount);
CREATE TEMP TRIGGER owed_ci AFTER INSERT ON main.credits BEGIN
  INSERT INTO owed (address, amount) VALUES (NEW.address, CAST(NEW.amount AS INTEGER))
    ON CONFLICT (address) DO UPDATE SET amount = amount + excluded.amount;
END;
CREATE TEMP TRIGGER owed_cd AFTER DELETE ON main.credits BEGIN
  INSERT INTO owed (address, amount) VALUES (OLD.address, -CAST(OLD.amount AS INTEGER))
    ON CONFLICT (address) DO UPDATE SET amount = amount + excluded.amount;
END;
CREATE TEMP TRIGGER owed_cu AFTER UPDATE ON main.credits BEGIN
  INSERT INTO owed (address, amount) VALUES (OLD.address, -CAST(OLD.amount AS INTEGER))
    ON CONFLICT (address) DO UPDATE SET amount = amount + excluded.amount;
  INSERT INTO owed (address, amount) VALUES (NEW.address, CAST(NEW.amount AS INTEGER))
    ON CONFLICT (address) DO UPDATE SET amount = amount + excluded.amount;
END;
CREATE TEMP TRIGGER owed_pi AFTER INSERT ON main.payouts WHEN NEW.status != 'failed' BEGIN
  INSERT INTO owed (address, amount) VALUES (NEW.address, -CAST(NEW.amount AS INTEGER))
    ON CONFLICT (address) DO UPDATE SET amount = amount + excluded.amount;
END;
CREATE TEMP TRIGGER owed_pd AFTER DELETE ON main.payouts WHEN OLD.status != 'failed' BEGIN
  INSERT INTO owed (address, amount) VALUES (OLD.address, CAST(OLD.amount AS INTEGER))
    ON CONFLICT (address) DO UPDATE SET amount = amount + excluded.amount;
END;
CREATE TEMP TRIGGER owed_pu AFTER UPDATE OF address, amount, status ON main.payouts BEGIN
  INSERT INTO owed (address, amount) VALUES (OLD.address, CASE WHEN OLD.status = 'failed' THEN 0 ELSE CAST(OLD.amount AS INTEGER) END)
    ON CONFLICT (address) DO UPDATE SET amount = amount + excluded.amount;
  INSERT INTO owed (address, amount) VALUES (NEW.address, CASE WHEN NEW.status = 'failed' THEN 0 ELSE -CAST(NEW.amount AS INTEGER) END)
    ON CONFLICT (address) DO UPDATE SET amount = amount + excluded.amount;
END;
`;

// A credited block or a confirmed payout the node called settled. height and chain_id are the block
// that holds it. A pruned payout has neither. An 'orphan' row is a block of the pool given up:
// another block holds its height and the node called that one settled. height and chain_id are
// that rival block's.
export interface FinalRow {
  kind: 'block' | 'payout' | 'orphan';
  id: string;
  height: number | null;
  chain_id: string | null;
}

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
    const cols = (this.db.prepare('PRAGMA table_info(blocks)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('window_work')) this.db.exec('ALTER TABLE blocks ADD COLUMN window_work TEXT');
    // Round 10 (L2): a launch day ledger gets the column with null in every row. A null on a failed row
    // means it carries no proof and is judged again.
    const pcols = (this.db.prepare('PRAGMA table_info(payouts)').all() as { name: string }[]).map((c) => c.name);
    if (!pcols.includes('proof')) this.db.exec('ALTER TABLE payouts ADD COLUMN proof TEXT');
    this.db.exec(OWED);
    this.countOwed();
  }

  private owedVersion = 0;

  private dataVersion(): number {
    return Number((this.db.prepare('PRAGMA main.data_version').get() as { data_version: number }).data_version);
  }

  private countOwed(): void {
    this.owedVersion = this.dataVersion();
    this.db.exec(`
      DELETE FROM owed;
      INSERT INTO owed (address, amount) SELECT address, SUM(a) FROM (
        SELECT address, CAST(amount AS INTEGER) AS a FROM credits
        UNION ALL SELECT address, -CAST(amount AS INTEGER) FROM payouts WHERE status != 'failed') GROUP BY address;`);
  }

  private owedNow(): void {
    if (this.dataVersion() !== this.owedVersion) this.countOwed();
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
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // A full disk can end the transaction by itself. The first error is the one to show.
      }
      throw e;
    }
  }

  addShare(address: string, worker: string, difficulty: bigint, height: number, ts: number): number {
    const r = this.db
      .prepare('INSERT INTO shares (address, worker, difficulty, height, ts) VALUES (?, ?, ?, ?, ?)')
      .run(address, worker, difficulty.toString(), height, ts);
    return Number(r.lastInsertRowid);
  }

  // windowWork null keeps the launch count rule, for rows that stand for blocks found before round 9.
  addBlock(blockId: string, height: number, reward: bigint, lastShare: number, ts: number, windowWork: bigint | null = null, status: 'pending' | 'submitted' = 'pending'): void {
    this.db
      .prepare('INSERT OR IGNORE INTO blocks (block_id, height, reward, last_share, found_at, status, window_work) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(blockId, height, reward.toString(), lastShare, ts, status, windowWork === null ? null : windowWork.toString());
  }

  // Round 9 (F3): a row written before the node's answer. The node clearly refused it: gone.
  removeSubmitted(blockId: string): void {
    this.db.prepare("DELETE FROM blocks WHERE block_id = ? AND status = 'submitted'").run(blockId);
  }

  // Round 9 (F3): the node took it.
  submittedTaken(blockId: string): void {
    this.db.prepare("UPDATE blocks SET status = 'pending' WHERE block_id = ? AND status = 'submitted'").run(blockId);
  }

  // Round 9 (F4): the shares a block pays, newest first from its last share. With a work window the
  // walk stops once the summed work reaches it, and the last share counts only for the part that
  // fills the window exactly. Read in bounded pages.
  windowShares(b: BlockRow): { address: string; difficulty: bigint }[] {
    if (b.window_work === null) {
      return (this.db.prepare('SELECT address, difficulty FROM shares WHERE id <= ? ORDER BY id DESC LIMIT ?').all(b.last_share, LEGACY_COUNT_WINDOW) as { address: string; difficulty: string }[]).map(
        (r) => ({ address: r.address, difficulty: BigInt(r.difficulty) }),
      );
    }
    const want = BigInt(b.window_work);
    const out: { address: string; difficulty: bigint }[] = [];
    let sum = 0n;
    let below = b.last_share + 1;
    const page = this.db.prepare('SELECT id, address, difficulty FROM shares WHERE id < ? ORDER BY id DESC LIMIT 5000');
    while (sum < want) {
      const rows = page.all(below) as { id: number; address: string; difficulty: string }[];
      if (rows.length === 0) break;
      for (const r of rows) {
        let d = BigInt(r.difficulty);
        if (sum + d > want) d = want - sum;
        out.push({ address: r.address, difficulty: d });
        sum += d;
        if (sum >= want) break;
      }
      below = Number(rows[rows.length - 1].id);
    }
    return out;
  }

  openBlocks(): BlockRow[] {
    return this.db
      .prepare("SELECT * FROM blocks WHERE status != 'credited' AND block_id NOT IN (SELECT id FROM final WHERE kind = 'orphan') ORDER BY height")
      .all() as unknown as BlockRow[];
  }

  setBlockState(blockId: string, status: 'pending' | 'orphaned', confirmations: number): void {
    this.db.prepare("UPDATE blocks SET status = ?, confirmations = ? WHERE block_id = ? AND status != 'credited'").run(status, confirmations, blockId);
  }

  // Credits a matured block once. The status check sits inside the same
  // transaction as the inserts, so a second call or a restart is a no-op.
  creditBlock(blockId: string, confirmations: number, feeBps: number): boolean {
    return this.tx(() => {
      const b = this.db.prepare('SELECT * FROM blocks WHERE block_id = ?').get(blockId) as unknown as BlockRow | undefined;
      if (!b || b.status === 'credited') return false;
      const split = splitReward(BigInt(b.reward), feeBps, this.windowShares(b));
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
    this.owedNow();
    const out = new Map<string, bigint>();
    for (const r of this.db.prepare('SELECT address, CAST(amount AS TEXT) AS amount FROM owed').all() as { address: string; amount: string }[]) out.set(r.address, BigInt(r.amount));
    return out;
  }

  balanceOf(address: string): bigint {
    this.owedNow();
    const r = this.db.prepare('SELECT CAST(amount AS TEXT) AS amount FROM owed WHERE address = ?').get(address) as { amount: string } | undefined;
    return r ? BigInt(r.amount) : 0n;
  }

  // The addresses owed at least this much, in address order. Costs the rows it returns.
  dueBalances(least: bigint): [string, bigint][] {
    // More than a balance can ever be, and more than the database takes as a number.
    if (least >= 1n << 63n) return [];
    this.owedNow();
    const rows = this.db.prepare('SELECT address, CAST(amount AS TEXT) AS amount FROM owed WHERE amount >= ?').all(least) as { address: string; amount: string }[];
    return rows.map((r): [string, bigint] => [r.address, BigInt(r.amount)]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }

  addPayout(p: Omit<PayoutRow, 'id' | 'status'>): void {
    this.db
      .prepare("INSERT INTO payouts (address, amount, fee, nonce, txid, hex, status, created) VALUES (?, ?, ?, ?, ?, ?, 'signed', ?)")
      .run(p.address, p.amount, p.fee, p.nonce, p.txid, p.hex, p.created);
  }

  setPayoutStatus(txid: string, status: PayoutRow['status']): void {
    this.db.prepare('UPDATE payouts SET status = ? WHERE txid = ?').run(status, txid);
  }

  // Round 10 (L2): a payout turns failed only with its proof.
  setPayoutFailed(txid: string, proof: string): void {
    this.db.prepare("UPDATE payouts SET status = 'failed', proof = ? WHERE txid = ?").run(proof, txid);
  }

  // Failed rows that carry no proof: those the launch day pool wrote. The ledger check judges each.
  failedWithoutProof(): PayoutRow[] {
    return this.db.prepare("SELECT * FROM payouts WHERE status = 'failed' AND proof IS NULL ORDER BY nonce, id").all() as unknown as PayoutRow[];
  }

  // Every row the pool ever signed at this nonce, oldest first. One nonce is one debt: at most one
  // of them can be on the chain.
  payoutsAtNonce(nonce: number): PayoutRow[] {
    return this.db.prepare('SELECT * FROM payouts WHERE nonce = ? ORDER BY id').all(nonce) as unknown as PayoutRow[];
  }

  // Drops every final mark of blocks and payouts (not the given up rows), after a settled block was replaced.
  dropFinalRows(): void {
    this.db.prepare("DELETE FROM final WHERE kind IN ('block', 'payout')").run();
  }

  // Takes a payout's final mark out, when the node no longer has it in a block.
  unmarkFinalPayout(txid: string): void {
    this.db.prepare("DELETE FROM final WHERE kind = 'payout' AND id = ?").run(txid);
  }

  outstandingPayouts(): PayoutRow[] {
    return this.db.prepare("SELECT * FROM payouts WHERE status IN ('signed', 'sent') ORDER BY nonce").all() as unknown as PayoutRow[];
  }

  // Rows the chain check looks at one by one: those not yet final, or all of them when the anchor failed.
  creditedBlocksToCheck(all: boolean): BlockRow[] {
    const notFinal = all ? '' : " AND block_id NOT IN (SELECT id FROM final WHERE kind = 'block')";
    return this.db.prepare(`SELECT * FROM blocks WHERE status = 'credited'${notFinal} ORDER BY height`).all() as unknown as BlockRow[];
  }

  confirmedPayoutsToCheck(all: boolean): PayoutRow[] {
    const notFinal = all ? '' : " AND txid NOT IN (SELECT id FROM final WHERE kind = 'payout')";
    return this.db.prepare(`SELECT * FROM payouts WHERE status = 'confirmed'${notFinal} ORDER BY nonce`).all() as unknown as PayoutRow[];
  }

  markFinal(kind: FinalRow['kind'], id: string, height: number | null, chainId: string | null): void {
    this.db.prepare('INSERT OR IGNORE INTO final (kind, id, height, chain_id) VALUES (?, ?, ?, ?)').run(kind, id, height, chainId);
  }

  // Given up rows, highest first. The first one's rival is read every pass: its id fixes every block below it.
  givenUp(): { id: string; height: number; chain_id: string }[] {
    return (this.db.prepare("SELECT id, height, chain_id FROM final WHERE kind = 'orphan' AND height IS NOT NULL ORDER BY height DESC").all() as { id: string; height: number; chain_id: string }[]).map(
      (r) => ({ id: r.id, height: Number(r.height), chain_id: r.chain_id }),
    );
  }

  // Takes a given up row back into the open rows. Its status stays orphaned.
  reopen(blockId: string): void {
    this.db.prepare("DELETE FROM final WHERE kind = 'orphan' AND id = ?").run(blockId);
  }

  // The highest final block. Its id fixes every block below it, so one look covers every final row.
  finalAnchor(): { height: number; chain_id: string } | null {
    const r = this.db.prepare("SELECT height, chain_id FROM final WHERE kind != 'orphan' AND height IS NOT NULL ORDER BY height DESC LIMIT 1").get() as
      | { height: number; chain_id: string }
      | undefined;
    return r ? { height: Number(r.height), chain_id: r.chain_id } : null;
  }

  recentPayouts(limit: number): PayoutRow[] {
    return this.db.prepare('SELECT * FROM payouts ORDER BY id DESC LIMIT ?').all(limit) as unknown as PayoutRow[];
  }

  // Round 10: the rows for the stats field found, at most 2 windows of rows, so the work per request is bounded.
  blocksAbove(height: number, limit: number): { height: number; block_id: string; status: string }[] {
    return this.db.prepare('SELECT height, block_id, status FROM blocks WHERE height > ? ORDER BY height DESC LIMIT ?').all(height, limit) as unknown as {
      height: number;
      block_id: string;
      status: string;
    }[];
  }

  recentBlocks(limit: number): BlockRow[] {
    return this.db.prepare('SELECT * FROM blocks ORDER BY height DESC LIMIT ?').all(limit) as unknown as BlockRow[];
  }

  blockCounts(): Record<string, number> {
    const out: Record<string, number> = { pending: 0, orphaned: 0, credited: 0 };
    for (const r of this.db.prepare('SELECT status, COUNT(*) AS n FROM blocks GROUP BY status').all() as { status: string; n: number }[]) out[r.status] = r.n;
    return out;
  }

  lastShareId(): number {
    return Number((this.db.prepare('SELECT MAX(id) AS id FROM shares').get() as { id: number | null }).id ?? 0);
  }

  // Share work per address, summed by the database, for the hash rates of the status page.
  workSince(ts: number): Map<string, number> {
    const rows = this.db.prepare('SELECT address, TOTAL(CAST(difficulty AS INTEGER)) AS w FROM shares WHERE ts >= ? GROUP BY address').all(ts) as { address: string; w: number }[];
    return new Map(rows.map((r) => [r.address, r.w]));
  }

  sharesSince(ts: number): { address: string; worker: string; difficulty: string }[] {
    return this.db.prepare('SELECT address, worker, difficulty FROM shares WHERE ts >= ?').all(ts) as { address: string; worker: string; difficulty: string }[];
  }
}
