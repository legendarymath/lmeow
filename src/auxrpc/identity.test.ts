// Round 10. Whose journal it is: a moved data folder, a changed key, a changed network, an older
// copy, a first start. And the folder lock when a dead holder's process id lives again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { COIN, encodeAddress, keyFromMnemonic, newMnemonic, sha3, toHex } from '../core/index.ts';
import type { WalletKey } from '../core/index.ts';
import { ALERT_PREFIXES } from './alerts.ts';
import { LOCK_FILE, lockFolder } from './lock.ts';
import { NodeClient } from './node.ts';
import { JOURNAL_FILE, Records } from './records.ts';
import { startBridge } from './rpc.ts';
import type { Bridge } from './rpc.ts';
import { PASSWORD, RpcFault, USER, rig } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';

let people = 0;
const someone = (r: Rig) => encodeAddress(r.params, sha3(new TextEncoder().encode(`identity ${++people}`)));
const folder = () => mkdtempSync(join(tmpdir(), 'mm_wp5-id-'));

function start(r: Rig, key: WalletKey, records: Records, lines: string[], newJournal?: string): Promise<Bridge> {
  return startBridge({
    params: r.params, key, records, node: new NodeClient(r.node.url), rpcUser: USER, rpcPassword: PASSWORD,
    now: () => r.clock.ms, resendEveryMs: 0, watchRetryMs: 50, holdMs: 200, holdStepMs: 50, log: (l) => lines.push(l), newJournal,
    wallet: { attempts: 2, retryMs: 5, autoSend: false },
  });
}

test('identity: a new data folder beside a key with history is refused, with a line for alerts.log, until the operator names the address', async () => {
  const r = await rig({ wallet: { autoSend: false } });
  const dir = folder();
  const fresh = new Records(dir);
  let b: Bridge | undefined;
  try {
    r.node.fund(r.key.address, 100n * COIN);
    await r.rpcNow('sendtoaddress', someone(r), 1);
    await r.bridge.wallet.resend();
    r.node.mine(1);
    await r.bridge.wallet.resend();
    await r.rpcNow('sendtoaddress', someone(r), 7);
    await r.bridge.close();
    const lines: string[] = [];
    await assert.rejects(start(r, r.key, fresh, lines), /it has made 1 transfers.*set dataDir back.*"If the data folder is lost" in the README.*start once with --new-journal/s);
    assert.ok(lines.some((l) => l.startsWith('WRONG JOURNAL') && ALERT_PREFIXES.some((p) => l.startsWith(p))));
    assert.equal(fresh.identity(), undefined, 'the refused start claimed nothing');
    // Refused again: the empty journal the first try left is no history.
    await assert.rejects(start(r, r.key, fresh, lines), /--new-journal/);
    // The word for another address opens nothing.
    await assert.rejects(start(r, r.key, fresh, lines, someone(r)), /--new-journal names/);
    b = await start(r, r.key, fresh, lines, r.bridge.wallet.address);
    assert.equal(fresh.identity()!.first_nonce, 1);
    await b.close();
    await assert.rejects(start(r, r.key, fresh, lines, r.bridge.wallet.address), /is not needed/, 'never left in the start command');
    // The word is needed once.
    b = await start(r, r.key, fresh, lines);
  } finally {
    await b?.close();
    fresh.close();
    rmSync(dir, { recursive: true, force: true });
    await r.close();
  }
});

test('identity: a key that only holds coins, and a node that is syncing, are no proof of a new key either', async () => {
  const r = await rig({});
  const fresh = new Records(':memory:');
  const key = keyFromMnemonic(newMnemonic());
  const lines: string[] = [];
  let b: Bridge | undefined;
  try {
    r.node.fund(key.address, COIN);
    await assert.rejects(start(r, key, fresh, lines), /it holds coins/);
    r.node.account(toHex(key.address)).balance = 0n;
    r.node.syncing = true;
    await assert.rejects(start(r, key, fresh, lines), /still syncing/);
    r.node.failPaths.set('GET /account/', { status: 500, body: { error: 'x', code: 'internal' } });
    r.node.syncing = false;
    await assert.rejects(start(r, key, fresh, lines), 'an account that cannot be read is unknown');
    r.node.failPaths.clear();
    // The fresh key, never seen by the chain, beside a synced node: it starts, with no option.
    b = await start(r, key, fresh, lines);
    assert.equal(fresh.identity()!.address, encodeAddress(r.params, key.address));
    assert.equal(fresh.identity()!.first_nonce, 0);
    // Later starts of a claimed journal do not mind a syncing node.
    await b.close();
    r.node.syncing = true;
    b = await start(r, key, fresh, lines);
    // Funded after that first start: nothing to say.
    await b.close();
    r.node.fund(key.address, COIN);
    b = await start(r, key, fresh, lines);
  } finally {
    r.node.syncing = false;
    await b?.close();
    fresh.close();
    await r.close();
  }
});

test('identity: a changed key file with the old folder is refused and names both addresses, also for a journal from before the identity was kept', async () => {
  const r = await rig({});
  const key2 = keyFromMnemonic(newMnemonic());
  const lines: string[] = [];
  try {
    r.node.fund(r.key.address, 100n * COIN);
    await r.rpc('sendtoaddress', someone(r), 1);
    await r.bridge.close();
    for (const old of [false, true]) {
      if (old) r.records.db.exec('DELETE FROM identity');
      await assert.rejects(start(r, key2, r.records, lines), (e: Error) => e.message.includes(r.bridge.wallet.address) && e.message.includes(encodeAddress(r.params, key2.address)));
      // The operator's word is for a missing journal, never for another key's.
      await assert.rejects(start(r, key2, r.records, lines, encodeAddress(r.params, key2.address)), /belongs to the key/);
    }
    // The right key takes the older journal over and writes its identity down.
    const b = await start(r, r.key, r.records, lines);
    assert.equal(r.records.identity()!.address, r.bridge.wallet.address);
    await b.close();
  } finally {
    await r.close();
  }
});

test('identity: a journal of another network or genesis is refused', async () => {
  const r = await rig({});
  try {
    await r.bridge.close();
    const id = r.records.identity()!;
    for (const change of [{ network: 'testnet' }, { genesis: 'ab'.repeat(32) }]) {
      r.records.setIdentity({ ...id, ...change });
      await assert.rejects(start(r, r.key, r.records, []), /was written on network/);
    }
  } finally {
    await r.close();
  }
});

test('identity: an older copy of the journal is refused at start, and beside a node that was behind then, at the first payment', async () => {
  const r = await rig({ onDisk: true });
  const dir = folder();
  let old: Records | undefined;
  let b: Bridge | undefined;
  try {
    r.node.fund(r.key.address, 100n * COIN);
    await r.rpc('sendtoaddress', someone(r), 1);
    r.node.mine(1);
    await r.bridge.wallet.resend();
    r.records.db.prepare('VACUUM INTO ?').run(join(dir, JOURNAL_FILE));
    await r.rpc('sendtoaddress', someone(r), 1);
    r.node.mine(1);
    await r.bridge.wallet.resend();
    old = new Records(dir);
    await assert.rejects(start(r, r.key, old, []), /up to nonce 1, and the journal in the data folder knows none from nonce 1 on/);
    // The node shows less at the start and catches up later.
    const acct = r.node.account(toHex(r.key.address));
    acct.nonce = 1;
    const lines: string[] = [];
    b = await start(r, r.key, old, lines);
    acct.nonce = 2;
    const call = b.wallet.pay('sendtoaddress', [{ address: someone(r), hash: sha3(new Uint8Array([1])), amount: COIN }]);
    await assert.rejects(call, (e: unknown) => (e as RpcFault).code === -4);
    assert.ok(lines.some((l) => l.startsWith('WRONG JOURNAL')));
    assert.equal(old.allPayments().length, 1, 'nothing signed');
  } finally {
    await b?.close();
    old?.close();
    rmSync(dir, { recursive: true, force: true });
    await r.close();
  }
});

test('identity: the answers and release commands never make an empty journal and read it as nothing to do', () => {
  const dir = folder();
  try {
    const f = join(dir, 'auxrpc.json');
    writeFileSync(f, JSON.stringify({ network: 'regtest', rpcUser: 'pool', rpcPassword: PASSWORD, keyFile: 'none.json', dataDir: join(dir, 'moved') }));
    for (const args of [['answers.ts', '--settings', f], ['release.ts', '--settings', f, '--txid', 'ab'.repeat(32)]]) {
      const out = spawnSync(process.execPath, [join(import.meta.dirname, args[0]), ...args.slice(1)], { encoding: 'utf8', timeout: 60_000 });
      assert.equal(out.status, 1, args[0]);
      assert.match(out.stderr, /There is no journal/);
      assert.equal(out.stdout, '');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lock: a dead lock whose process id belongs to another living program, or to this one, does not keep the bridge out', async () => {
  const dir = folder();
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    for (const pid of [other.pid, process.pid]) {
      writeFileSync(join(dir, LOCK_FILE), `${pid} ${Buffer.from(hostname(), 'utf8').toString('hex').slice(0, 128)}`);
      const l = lockFolder(dir);
      assert.throws(() => lockFolder(dir), /uses the data folder/, 'and the new holder keeps others out');
      l.release();
    }
    // The same file beside a process that does hold the journal, as an older bridge would.
    const held = new Records(dir);
    writeFileSync(join(dir, LOCK_FILE), `${other.pid} ${Buffer.from(hostname(), 'utf8').toString('hex').slice(0, 128)}`);
    assert.throws(() => lockFolder(dir), /uses the data folder/);
    held.close();
    lockFolder(dir).release();
  } finally {
    other.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});
