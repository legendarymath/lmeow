// Round 6: after the journal write nothing turns into an error answer, no node or caller text
// reaches a log line, and the list cap is a setting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { COIN, encodeAddress, sha3, signPayment } from '../core/index.ts';
import { ALERTS_FILE, keepStreams, operatorLog } from './alerts.ts';
import { bodyLimit } from './rpc.ts';
import { parseSettings } from './settings.ts';
import { poolProof, raw, rig, RpcFault } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';
import { DEFAULT_MAX_RECIPIENTS, JOURNAL_FAULT, MAX_RECIPIENTS, SIGN_YIELD } from './wallet.ts';

const FUND = 100_000n * COIN;
let people = 0;
function someone(r: Rig): string {
  return encodeAddress(r.params, sha3(new TextEncoder().encode(`journal recipient ${++people}`)));
}
function list(r: Rig, n: number): Record<string, number> {
  return Object.fromEntries(Array.from({ length: n }, () => [someone(r), 1]));
}

interface Row {
  point: string;
  // What the request is set up with.
  wallet?: Record<string, unknown>;
  before?: (r: Rig) => void;
  // true when the fault leaves the journal written and the answer must be the id.
  written: boolean;
  // true when the bridge enters the journal fault state.
  fault: boolean;
}

function rows(): Row[] {
  let reads = 0;
  let n = 0;
  return [
    { point: 'the status read fails', before: (r) => r.node.failPaths.set('GET /status', { status: 503, body: { error: 'down', code: 'unreachable' } }), written: false, fault: false },
    { point: 'the first account read fails', before: (r) => (r.node.accountHook = () => { if (++reads === 1) throw new Error('broken'); }), written: false, fault: false },
    { point: 'the second account read fails', before: (r) => { reads = 0; r.node.accountHook = () => { if (++reads === 2) throw new Error('broken'); }; }, written: false, fault: false },
    { point: 'signing throws after two yields', wallet: { sign: ((...a: Parameters<typeof signPayment>) => { if (++n === 45) throw new Error('signer broke'); return signPayment(...a); }) as typeof signPayment }, written: false, fault: false },
    {
      point: 'an INSERT fails at row 25 of 50',
      before: (r) => r.records.db.exec("CREATE TEMP TRIGGER fail25 BEFORE INSERT ON payments WHEN NEW.position = 25 BEGIN SELECT RAISE(ABORT, 'disk full'); END;"),
      written: false,
      fault: true,
    },
    { point: 'the commit fails before it lands', wallet: { journalWrite: () => { throw new Error('commit failed'); } }, written: false, fault: true },
    { point: 'the commit lands and then reports an error', wallet: { journalWrite: (w: () => void) => { w(); throw new Error('I/O error after commit'); } }, written: true, fault: true },
    {
      point: 'the commit lands and errors, and every log line throws',
      wallet: { journalWrite: (w: () => void) => { w(); throw new Error('I/O error after commit'); }, log: () => { throw new Error('EPIPE'); } },
      written: true,
      fault: true,
    },
    { point: 'the log line after the journal throws', wallet: { log: (l: string) => { if (l.includes('signed and saved')) throw new Error('EPIPE'); } }, written: true, fault: false },
    { point: 'the afterJournal hook throws', wallet: { afterJournal: () => { throw new Error('hook'); } }, written: true, fault: false },
  ];
}

test('journal: one row per fault point, an error answer means no row and an id means every row', async () => {
  for (const row of rows()) {
    const r = await rig({ wallet: { autoSend: false, ...row.wallet } });
    try {
      r.node.fund(r.key.address, FUND);
      row.before?.(r);
      let answer: string;
      try {
        answer = await r.rpcNow('sendmany', '', list(r, 50));
      } catch (e) {
        assert.ok(e instanceof RpcFault, `${row.point}: ${String(e)}`);
        answer = 'error';
      }
      const n = r.records.allPayments().length;
      if (row.written) {
        assert.match(answer, /^[0-9a-f]{64}$/, row.point);
        assert.equal(n, 50, row.point);
      } else {
        assert.equal(answer, 'error', row.point);
        assert.equal(n, 0, row.point);
      }
      assert.equal(r.bridge.wallet.faulted, row.fault, row.point);
    } finally {
      await r.close();
    }
  }
});

test('journal: a commit that lands and errors answers the id, enters the fault state, keeps sending and mining, and refuses new payments before any read', async () => {
  const lines: string[] = [];
  const r = await rig({ wallet: { log: (l) => lines.push(l), journalWrite: (w: () => void) => { w(); throw new Error('I/O error after commit'); } } });
  try {
    r.node.fund(r.key.address, FUND);
    const id = await r.rpc('sendmany', '', list(r, 5));
    assert.match(id, /^[0-9a-f]{64}$/);
    assert.equal(r.node.mempool.length, 5, 'the journal is still sent');
    const fault = () => lines.filter((l) => l.startsWith('JOURNAL FAULT'));
    assert.equal(fault().length, 1);
    let reads = 0;
    r.node.accountHook = () => void reads++;
    const posts = r.node.txPosts.length;
    await assert.rejects(r.rpcNow('sendtoaddress', someone(r), 1), (e: unknown) => e instanceof RpcFault && e.message.includes(JOURNAL_FAULT));
    await assert.rejects(r.rpcNow('sendmany', '', list(r, 2)), (e: unknown) => e instanceof RpcFault && e.message.includes(JOURNAL_FAULT));
    assert.equal(reads, 0, 'nothing was read for a refused request');
    assert.equal(r.node.txPosts.length, posts);
    // Mining and the read calls go on.
    const b = await r.rpcNow('createauxblock', someone(r));
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    assert.equal(typeof (await r.rpcNow('getbalance')), 'number');
    assert.equal((await r.rpcNow('gettransaction', id)).txids.length, 5);
    // The line again once a minute.
    await r.bridge.wallet.resend();
    assert.equal(fault().length, 1);
    r.clock.ms += 61_000;
    await r.bridge.wallet.resend();
    assert.equal(fault().length, 2);
  } finally {
    await r.close();
  }
});

test('alerts: the lines an operator acts on go to alerts.log, and a failing output or file never throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mm_wp5-alerts-'));
  try {
    const out: string[] = [];
    const log = operatorLog(dir, (t) => out.push(t), () => new Date(0));
    log('sent abc');
    log('PAYMENT NEVER MADE: 1 LMEOW');
    log('PAYMENTS BLOCKED: x\u0085y');
    log('JOURNAL FAULT: a write failed');
    log('PAYMENT LIST REFUSED: 9 and 3');
    assert.equal(out.length, 5);
    const file = readFileSync(join(dir, ALERTS_FILE), 'utf8').trim().split('\n');
    assert.deepEqual(file, ['1970-01-01T00:00:00.000Z PAYMENT NEVER MADE: 1 LMEOW', '1970-01-01T00:00:00.000Z PAYMENTS BLOCKED: x?y', '1970-01-01T00:00:00.000Z JOURNAL FAULT: a write failed', '1970-01-01T00:00:00.000Z PAYMENT LIST REFUSED: 9 and 3']);
    // Standard output gone, and a folder that cannot take the file.
    const broken = operatorLog(join(dir, 'no', 'such', 'folder'), () => { throw new Error('EPIPE'); });
    broken('PAYMENT NEVER MADE: 2 LMEOW');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('alerts: an error on standard output or standard error is handled, so it never ends the process', () => {
  const out = process.stdout.listenerCount('error');
  const err = process.stderr.listenerCount('error');
  keepStreams();
  assert.equal(process.stdout.listenerCount('error'), out + 1);
  assert.equal(process.stderr.listenerCount('error'), err + 1);
  // The test runner reports through these streams, so the added handlers are called directly.
  (process.stdout.listeners('error').at(-1) as (e: Error) => void)(new Error('EPIPE'));
  (process.stderr.listeners('error').at(-1) as (e: Error) => void)(new Error('EPIPE'));
});

const FORGED = 'FORGED PAYMENT NEVER MADE x\nPAYMENTS UNBLOCKED: forged';

test('log: a forged text through every node error path and every caller field reaches no log line and no alerts.log line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mm_wp5-forged-'));
  const printed: string[] = [];
  const op = operatorLog(dir, (t) => printed.push(t));
  const lines: string[] = [];
  const both = (l: string) => {
    lines.push(l);
    op(l);
  };
  const r = await rig({ log: both, wallet: { log: both, attempts: 1 } });
  const bad = { error: FORGED, code: FORGED };
  try {
    r.node.fund(r.key.address, FUND);
    // The node refuses a transfer with a forged code and text, then a taken one stays refused.
    r.node.refuseCode = FORGED;
    r.node.refuseText = FORGED;
    r.node.txFaults = Array(20).fill('refuse');
    await r.rpc('sendtoaddress', someone(r), 1);
    r.clock.ms += 11 * 60_000;
    await r.bridge.wallet.resend();
    r.node.txFaults = [];
    await r.bridge.wallet.resend();
    await r.rpc('sendtoaddress', someone(r), 1);
    r.node.mempool = [];
    r.node.txFaults = Array(20).fill('refuse');
    await r.bridge.wallet.resend();
    r.clock.ms += 11 * 60_000;
    await r.bridge.wallet.resend();
    r.node.txFaults = [];
    // Every node answer path with a forged error body.
    for (const [path, status] of [['GET /tx/', 400], ['GET /tx/', 500], ['GET /account/', 400], ['GET /status', 500], ['POST /tx', 400], ['POST /tx', 500], ['GET /mining/template', 400], ['GET /block/', 500], ['GET /address/', 400]] as const) {
      r.node.failPaths.set(path, { status, body: bad });
      await r.bridge.wallet.resend().catch(() => undefined);
      await r.rpcNow('sendtoaddress', someone(r), 1).catch(() => undefined);
      await r.rpcNow('createauxblock', someone(r)).catch(() => undefined);
      await r.rpcNow('listsinceblock', '').catch(() => undefined);
      await r.rpcNow('getblock', '00'.repeat(32)).catch(() => undefined);
      r.node.failPaths.clear();
    }
    // A refused block with a forged code and text.
    const b = await r.rpcNow('createauxblock', someone(r));
    r.node.failPaths.set('POST /mining/submit', { status: 400, body: { accepted: false, ...bad } });
    await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)).catch(() => undefined);
    r.node.failPaths.clear();
    // Every caller field.
    await r.rpcNow(FORGED).catch(() => undefined);
    await r.rpcNow('sendmany', FORGED, { [someone(r)]: 1 }).catch(() => undefined);
    await r.rpcNow('sendmany', '', { [FORGED]: 1 }).catch(() => undefined);
    await r.rpcNow('sendmany', '', { [someone(r)]: 1 }, 1, FORGED).catch(() => undefined);
    await r.rpcNow('sendtoaddress', FORGED, 1).catch(() => undefined);
    await r.rpcNow('sendtoaddress', someone(r), FORGED).catch(() => undefined);
    await r.rpcNow('gettransaction', FORGED).catch(() => undefined);
    await r.rpcNow('submitauxblock', FORGED, FORGED).catch(() => undefined);
    await r.rpcNow('createauxblock', FORGED).catch(() => undefined);
    await r.call('getinfo', `{"id":"${FORGED.replace('\n', '\\n')}","method":"${FORGED.replace('\n', '\\n')}","params":[]}`).catch(() => undefined);
    await raw(r.bridge.port, '{"id":1,"method":"getinfo","params":[]}', { authorization: `Basic ${Buffer.from(`${FORGED}:${FORGED}`).toString('base64')}` }).catch(() => undefined);
    await r.bridge.wallet.idle();
  } finally {
    await r.close();
  }
  try {
    assert.ok(lines.length > 10, `${lines.length} lines`);
    assert.ok(lines.some((l) => l.startsWith('payments waiting')), 'the waiting line was written');
    assert.ok(lines.some((l) => l.startsWith('PAYMENTS BLOCKED')), 'the blocked line was written');
    for (const l of [...lines, ...printed]) assert.ok(!l.includes('FORGED') && !l.includes('forged'), l);
    let alerts = '';
    try {
      alerts = readFileSync(join(dir, ALERTS_FILE), 'utf8');
    } catch {
      alerts = '';
    }
    assert.ok(!alerts.includes('FORGED') && !alerts.includes('forged'), alerts);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('list cap: maxRecipients is a setting, 2,000 by default and 1 to 10,000, and a longer list is refused with nothing journaled and a must act line', async () => {
  const base = { network: 'regtest', rpcUser: 'pool', rpcPassword: 'sixteen chars and more', keyFile: 'k.json' };
  assert.equal(parseSettings(base, '.').maxRecipients, DEFAULT_MAX_RECIPIENTS);
  assert.equal(DEFAULT_MAX_RECIPIENTS, 2000);
  assert.equal(MAX_RECIPIENTS, 10_000);
  assert.equal(parseSettings({ ...base, maxRecipients: 10_000 }, '.').maxRecipients, 10_000);
  assert.throws(() => parseSettings({ ...base, maxRecipients: 10_001 }, '.'), /maxRecipients must be a whole number from 1 to 10000/);
  assert.throws(() => parseSettings({ ...base, maxRecipients: 0 }, '.'), /maxRecipients/);
  // A full list of the longest addresses and amounts fits the request body limit.
  for (const n of [1, DEFAULT_MAX_RECIPIENTS, MAX_RECIPIENTS]) {
    const entry = `"${'t'.repeat(66)}":${'1'.repeat(24)},`;
    const body = `{"jsonrpc":"1.0","id":"payout-of-a-long-name","method":"sendmany","params":["",{${entry.repeat(n)}},1,"a comment"]}`;
    assert.ok(body.length <= bodyLimit(n), `${n}: ${body.length} > ${bodyLimit(n)}`);
  }
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l), maxRecipients: 3 });
  try {
    r.node.fund(r.key.address, FUND);
    let reads = 0;
    r.node.accountHook = () => void reads++;
    const refused = () => lines.filter((l) => l.startsWith('PAYMENT LIST REFUSED'));
    await assert.rejects(r.rpcNow('sendmany', '', list(r, 4)), (e: unknown) => e instanceof RpcFault && e.code === -8 && /At most 3 recipients/.test(e.message));
    assert.equal(r.records.allPayments().length, 0);
    assert.equal(reads, 0);
    assert.equal(refused().length, 1);
    assert.match(refused()[0], /named 4 addresses and the maxRecipients setting is 3/);
    // At most once a minute.
    await assert.rejects(r.rpcNow('sendmany', '', list(r, 5)));
    assert.equal(refused().length, 1);
    r.clock.ms += 60_000;
    await assert.rejects(r.rpcNow('sendmany', '', list(r, 5)));
    assert.equal(refused().length, 2);
    assert.match(await r.rpcNow('sendmany', '', list(r, 3)), /^[0-9a-f]{64}$/);
  } finally {
    await r.close();
  }
  // The default refuses 2,001 and takes 2,000.
  const d = await rig({ wallet: { autoSend: false } });
  try {
    d.node.fund(d.key.address, FUND);
    await assert.rejects(d.rpcNow('sendmany', '', list(d, 2001)), (e: unknown) => e instanceof RpcFault && /At most 2000 recipients/.test(e.message));
    assert.equal(d.records.allPayments().length, 0);
  } finally {
    await d.close();
  }
});

// Work for miners never waits behind a list. Counted in signatures, which do not depend on how
// busy the machine is. The first version had a bar of 15 s on the second list's answer and failed
// on a busy machine with nothing wrong. The stall bar is wall time: about 7 times the 0.21 s
// measured on the quiet rented machine.
const STALL_BAR_MS = 1_500;

test('list cap: two lists of the default size back to back with a submitauxblock and a getblocktemplate between them', async () => {
  let signed = 0;
  const r = await rig({ wallet: { autoSend: false, sign: (...a) => { signed++; return signPayment(...a); } } });
  const h = monitorEventLoopDelay({ resolution: 10 });
  // The most signatures made in one turn of the event loop, while no other call can be answered.
  let run = 0;
  let last = 0;
  let watching = true;
  const turn = () => {
    run = Math.max(run, signed - last);
    last = signed;
    if (watching) setImmediate(turn);
  };
  try {
    r.node.fund(r.key.address, FUND);
    const blk = await r.rpcNow('createauxblock', someone(r));
    const proof = poolProof(r.params, blk.hash, r.node.difficulty);
    const one = list(r, DEFAULT_MAX_RECIPIENTS);
    const two = list(r, DEFAULT_MAX_RECIPIENTS);
    h.enable();
    turn();
    const t0 = Date.now();
    const at = (p: Promise<unknown>) => p.then(() => ({ ms: Date.now() - t0, signed }));
    const first = at(r.rpcNow('sendmany', '', one));
    // Asked in the middle of the first list, with the second one queued behind it.
    const second = at(r.rpcNow('sendmany', '', two));
    while (signed < DEFAULT_MAX_RECIPIENTS / 4) await new Promise<void>((x) => setImmediate(x));
    const from = signed;
    const submit = at(r.rpcNow('submitauxblock', blk.hash, proof));
    const tpl = at(r.rpcNow('getblocktemplate'));
    const [a, s, t, b] = await Promise.all([first, submit, tpl, second]);
    h.disable();
    const stall = h.max / 1e6;
    console.log(`two lists of ${DEFAULT_MAX_RECIPIENTS}: first ${a.ms} ms, second ${b.ms} ms. Asked after ${from} signatures: submit answered ${s.signed - from} later, template ${t.signed - from} later. Most signatures in one turn ${run}, longest stall ${stall.toFixed(0)} ms (bar ${STALL_BAR_MS})`);
    assert.ok(run > 0 && run <= 2 * SIGN_YIELD, `${run} signatures in one turn`);
    assert.ok(s.signed < DEFAULT_MAX_RECIPIENTS, 'the submit did not wait for the first list');
    assert.ok(t.signed < DEFAULT_MAX_RECIPIENTS, 'the template did not wait for the first list');
    assert.ok(stall < STALL_BAR_MS, `longest stall ${stall.toFixed(0)} ms`);
    assert.equal(signed, 2 * DEFAULT_MAX_RECIPIENTS);
    assert.equal(r.records.allPayments().length, 2 * DEFAULT_MAX_RECIPIENTS);
  } finally {
    watching = false;
    h.disable();
    await r.close();
  }
});
