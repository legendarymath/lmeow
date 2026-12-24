// Round 9: check mode. Reads the config exactly as a real start would, but never opens the key
// file's secret part, never asks for a password, never opens a port and never writes. The ledger is
// read from a copy in a temporary folder, so the live pool.sqlite and its journal stay untouched.
// Exits 0 only when a real start would get past every point below.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fromHex, genesisId, parseHeader, toHex } from '../core/index.ts';
import { parseConfig } from './config.ts';
import type { PoolConfig } from './config.ts';
import { Ledger } from './ledger.ts';
import { DatabaseSync } from 'node:sqlite';
import { judgeLedgerKey, judgeMissingLedger } from './startguard.ts';
import type { AccountReader, LedgerKeyAnswer, NewLedgerFlags, PayoutKeyRow, StartAnswer } from './startguard.ts';
import { Pool, PRUNING_NODE, expectedVersion, formatLmeow } from './pool.ts';

const COPY_TRIES = 5;

// Round 10 (L3): the start guard, run before any Ledger is made, at a real start (main.ts) and in
// check mode. A folder with no ledger is judged by judgeMissingLedger. A ledger that exists must be
// of this pool's key: every payout row's signed bytes name the sender (judgeLedgerKey).
export async function guardMissingLedger(cfg: PoolConfig, address: string, node: AccountReader, flags: NewLedgerFlags): Promise<StartAnswer | null> {
  if (existsSync(join(cfg.dataDir, 'pool.sqlite'))) return null;
  return judgeMissingLedger({ ledgerDir: resolve(cfg.dataDir), poolAddress: address, newLedger: flags.newLedger, forAddress: flags.forAddress, node });
}

// A ledger file with no row in it says nothing about what this key paid or earned: a repair tool of an
// older release made such a file in a folder with no ledger. It is judged like a missing ledger, except
// that a key new to the chain may go on without the flag (a first start that stopped before its first share).
export function ledgerIsEmpty(db: DatabaseSync): boolean {
  for (const t of ['shares', 'blocks', 'credits', 'payouts']) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) && db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get()) return false;
  }
  return true;
}

export async function guardEmptyLedger(cfg: PoolConfig, address: string, node: AccountReader, flags: NewLedgerFlags, db: DatabaseSync): Promise<StartAnswer | null> {
  if (!ledgerIsEmpty(db)) return null;
  const a = await judgeMissingLedger({ ledgerDir: resolve(cfg.dataDir), poolAddress: address, newLedger: flags.newLedger, forAddress: flags.forAddress, node });
  if (a.seen === 'first-start-no-flag' || a.seen === 'first-start') return null;
  return { ...a, line: `The ledger file in ${resolve(cfg.dataDir)} is empty, so it counts as no ledger. ${a.line}` };
}

export function guardLedgerKey(cfg: PoolConfig, address: string, db: DatabaseSync): LedgerKeyAnswer {
  const rows = db.prepare('SELECT id, txid, hex FROM payouts ORDER BY id').all() as unknown as PayoutKeyRow[];
  return judgeLedgerKey(cfg.params, address, rows);
}

// For main.ts: the guard of a real start, before Pool.start opens or makes the ledger. Throws the
// operator's line on a refusal. The live file is read read only, and only when it exists.
export async function guardRealStart(cfg: PoolConfig, pool: Pool, flags: NewLedgerFlags, log: (line: string) => void): Promise<void> {
  const missing = await guardMissingLedger(cfg, pool.address, pool.node, flags);
  if (missing !== null) {
    if (!missing.ok) throw new Error(missing.line);
    log(missing.line);
    return;
  }
  const db = new DatabaseSync(join(cfg.dataDir, 'pool.sqlite'), { readOnly: true });
  try {
    const k = guardLedgerKey(cfg, pool.address, db);
    if (!k.ok) throw new Error(k.line);
    const empty = await guardEmptyLedger(cfg, pool.address, pool.node, flags, db);
    if (empty !== null && !empty.ok) throw new Error(empty.line);
  } finally {
    db.close();
  }
}

export async function checkPool(file: string, say: (line: string) => void, flags: NewLedgerFlags = { newLedger: false, forAddress: null }): Promise<boolean> {
  let ok = true;
  const problem = (line: string): void => {
    ok = false;
    say(`PROBLEM: ${line}`);
  };
  let cfg: PoolConfig;
  try {
    const path = resolve(file);
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('config: the file must hold one JSON object');
    cfg = parseConfig(raw, dirname(path), undefined, { noKey: true });
    say(`config ${path} reads as a real start reads it (the key file's password is not asked here)`);
  } catch (e) {
    problem((e as Error).message);
    return false;
  }
  const pool = new Pool(cfg, { log: (l) => say(`pool: ${l}`) });
  say(`pool address ${pool.address}, network ${cfg.params.name}, node ${cfg.nodeUrl}`);

  // The node.
  let st: Awaited<ReturnType<Pool['node']['status']>> & { genesisId?: unknown };
  try {
    st = (await pool.node.status()) as typeof st;
  } catch (e) {
    problem(`the node at ${cfg.nodeUrl} does not answer /status: ${(e as Error).message}`);
    return false;
  }
  const want = toHex(genesisId(cfg.params));
  if (st.genesisId !== undefined && st.genesisId !== want) problem(`the node runs another network: its genesis is ${String(st.genesisId).slice(0, 16)}, ${cfg.params.name} has ${want.slice(0, 16)}`);
  else say(st.genesisId === undefined ? 'the node does not send its genesis id, the network is not checked' : `the node runs ${cfg.params.name}`);
  if (st.pruned !== false) problem(PRUNING_NODE);
  else say('the node keeps every block');
  try {
    const t = await pool.node.template(pool.address);
    const h = parseHeader(fromHex(t.headerHex));
    const v = expectedVersion(cfg.params, t.height);
    if (h.version !== v) problem(`the node's template for height ${t.height} carries block version ${h.version}, this pool's rule gives ${v} (switch height ${cfg.params.auxSwitchHeight ?? 'none'}). A real start would pause with no work`);
    else say(`the node's template for height ${t.height} fits the version rule (switch height ${cfg.params.auxSwitchHeight ?? 'none'})`);
  } catch (e) {
    problem(`the node gives no usable template: ${(e as Error).message}`);
  }
  try {
    const top = await pool.node.blockAt(st.height);
    say(top && typeof top.settled === 'boolean' ? 'the node serves the settled field' : 'the node does not serve the settled field: the pool would take more than 10 confirmations as settled');
  } catch (e) {
    problem(`the node gives no block at its tip: ${(e as Error).message}`);
  }

  // The ledger, from a copy.
  const db = join(cfg.dataDir, 'pool.sqlite');
  const missing = await guardMissingLedger(cfg, pool.address, pool.node, flags);
  if (missing !== null) {
    say(`start case: ${missing.seen}`);
    if (missing.ok) say(missing.line);
    else problem(missing.line);
    return ok;
  }
  // The old pool may write while this runs, so the three files copied one after another may not be
  // one moment. A copy is believed only when none of the three source files moved during the copy
  // and SQLite's quick_check passes on it. Otherwise it is taken again, up to 5 times.
  const files = ['', '-wal', '-shm'].map((ext) => db + ext);
  const stamp = () => files.map((f) => {
    try {
      const st = statSync(f);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return '-';
    }
  }).join(',');
  let ledger: Ledger | null = null;
  let tmp = '';
  for (let attempt = 0; attempt < COPY_TRIES && ledger === null; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 200 + 100 * attempt));
    tmp = mkdtempSync(join(tmpdir(), 'lmeow-pool-check-'));
    const before = stamp();
    try {
      for (const f of files) if (existsSync(f)) copyFileSync(f, join(tmp, basename(f)));
    } catch {
      // a file went away during the copy: try again
    }
    let whole = stamp() === before;
    let opened: Ledger | null = null;
    if (whole) {
      try {
        opened = new Ledger(tmp);
        const q = opened.db.prepare('PRAGMA quick_check').all() as { quick_check: string }[];
        whole = q.length === 1 && q[0].quick_check === 'ok';
      } catch {
        whole = false;
      }
    }
    if (whole) ledger = opened;
    else {
      try {
        opened?.close();
      } catch {
        // nothing to close
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  if (ledger === null) {
    ok = false;
    say(`could not take a clean copy of the ledger while the pool writes, run the check again`);
    return ok;
  }
  say('the ledger was read from a copy taken a moment ago, as it stood then. A real start checks it again');
  try {
    const k = guardLedgerKey(cfg, pool.address, ledger.db);
    if (k.ok) say(`start case: existing ledger, ${k.line}`);
    else problem(k.line);
    const empty = await guardEmptyLedger(cfg, pool.address, pool.node, flags, ledger.db);
    if (empty !== null) {
      say(`start case: ${empty.seen}`);
      if (empty.ok) say(empty.line);
      else problem(empty.line);
    }
    const r = await pool.checkLedgerOnly(ledger);
    if (r.ok) say('the ledger matches the node\'s best chain');
    else {
      for (const f of r.faults) problem(f);
      problem('the ledger does not match the node\'s best chain, see "Ledger does not match the chain" in src/pool/README.md');
    }
    if (r.stopped !== null) problem(r.stopped);
    // Round 10: money a real start moves that the old pool never moved. Not problems.
    for (const n of r.credited) say(`NOTE will be credited: ${n}`);
    if (r.credited.length > 0) say(`NOTE will be credited: ${r.credited.length} blocks, ${formatLmeow(r.creditTotal)} LMEOW in all`);
    for (const n of r.paid) say(`NOTE will be paid or marked paid: ${n}`);
    if (r.credited.length === 0 && r.paid.length === 0) say('no money moves at the first start that the old pool did not move');
  } catch (e) {
    problem(`the ledger check could not run: ${(e as Error).message}`);
  } finally {
    ledger.close();
    rmSync(tmp, { recursive: true, force: true });
  }
  return ok;
}
