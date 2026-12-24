// The data folder lock, and the operator's release command for a transfer the node refuses for good.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { COIN, encodeAddress, fromHex, sha3, toHex, txId } from '../core/index.ts';
import { FolderLocked, LOCK_FILE, lockFolder } from './lock.ts';
import { releaseCommand } from './release.ts';
import { JOURNAL_LOCKED, Records } from './records.ts';
import { rig } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';

const FUND = 1000n * COIN;

let people = 0;
function someone(r: Rig): string {
  return encodeAddress(r.params, sha3(new TextEncoder().encode(`release recipient ${++people}`)));
}

function balanceOf(r: Rig, address: string): bigint {
  for (const [k, a] of r.node.accounts) if (encodeAddress(r.params, fromHex(k)) === address) return a.balance;
  return 0n;
}

function io(answer: string) {
  const lines: string[] = [];
  return { lines, io: { print: (l: string) => lines.push(l), ask: async () => answer } };
}

function folder(): string {
  return mkdtempSync(join(tmpdir(), 'mm_wp5-lock-'));
}

test('lock: a second holder of the same data folder stops with a clear line, and after release it may start', () => {
  const dir = folder();
  try {
    const a = lockFolder(dir);
    assert.throws(() => lockFolder(dir), (e: unknown) => e instanceof FolderLocked && /uses the data folder/.test((e as Error).message));
    a.release();
    lockFolder(dir).release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lock: the lock comes free when the process that holds it dies', async () => {
  const dir = folder();
  const args = [...process.execArgv.filter((a) => !a.startsWith('--test')), join(import.meta.dirname, 'testing', 'lockHolder.ts'), dir];
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise<void>((res, rej) => {
      child.stdout.on('data', (c: Buffer) => c.toString().includes('locked') && res());
      child.once('exit', () => rej(new Error('the holder ended early')));
    });
    assert.throws(() => lockFolder(dir), FolderLocked);
    const gone = new Promise((res) => child.once('exit', res));
    child.kill('SIGKILL');
    await gone;
    lockFolder(dir).release();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lock: a lock file with no process id is taken over only once it is old', () => {
  const dir = folder();
  try {
    const file = join(dir, LOCK_FILE);
    writeFileSync(file, '');
    assert.throws(() => lockFolder(dir), FolderLocked);
    const old = new Date(Date.now() - 60_000);
    utimesSync(file, old, old);
    lockFolder(dir).release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function holder(dir: string, mode = ''): { child: ReturnType<typeof spawn>; said: Promise<string> } {
  const args = [...process.execArgv.filter((a) => !a.startsWith('--test')), join(import.meta.dirname, 'testing', 'journalHolder.ts'), dir, mode];
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const said = new Promise<string>((res) => {
    let got = '';
    const t = setTimeout(() => res(`nothing after 20 s: ${got}`), 20_000);
    child.stdout!.on('data', (c: Buffer) => {
      got += c.toString();
      if (got.includes('\n')) {
        clearTimeout(t);
        res(got.trim());
      }
    });
    child.once('exit', () => {
      clearTimeout(t);
      res(got.trim());
    });
  });
  return { child, said };
}

function kill(child: ReturnType<typeof spawn>): Promise<unknown> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const gone = new Promise((res) => child.once('exit', res));
  child.kill('SIGKILL');
  return gone;
}

test('lock: the journal itself is the lock, a second process cannot open it whatever bridge.lock says', async () => {
  const dir = folder();
  const a = holder(dir);
  try {
    assert.equal(await a.said, 'held');
    // No bridge.lock at all: the journal still refuses a second process.
    const b = holder(dir);
    try {
      assert.match(await b.said, /^refused Another process holds the journal/);
    } finally {
      await kill(b.child);
    }
    // In this process too.
    assert.throws(() => new Records(dir), (e: unknown) => e instanceof FolderLocked && e.message.startsWith(JOURNAL_LOCKED));
    await kill(a.child);
    // Once the holder is dead the journal opens.
    new Records(dir).close();
  } finally {
    await kill(a.child);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lock: two processes that take over the same dead lock at once, only one runs', async () => {
  const dir = folder();
  writeFileSync(join(dir, LOCK_FILE), '999999');
  const a = holder(dir, 'lock');
  const b = holder(dir, 'lock');
  try {
    const said = [await a.said, await b.said].sort();
    assert.equal(said.filter((x) => x === 'held').length, 1, said.join(' | '));
    assert.ok(said.some((x) => x.startsWith('refused')), said.join(' | '));
  } finally {
    await kill(a.child);
    await kill(b.child);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lock: a lock written by another host is never taken over', () => {
  const dir = folder();
  try {
    // A process id that is free here, written by a computer of another name.
    writeFileSync(join(dir, LOCK_FILE), `999999 ${Buffer.from('another-computer').toString('hex')}`);
    assert.throws(() => lockFolder(dir), (e: unknown) => e instanceof FolderLocked && /another computer/.test((e as Error).message));
    // A dead process of this host is taken over, and the file names this host.
    writeFileSync(join(dir, LOCK_FILE), `999999 ${Buffer.from(hostname()).toString('hex')}`);
    const l = lockFolder(dir);
    assert.equal(readFileSync(join(dir, LOCK_FILE), 'utf8'), `${process.pid} ${Buffer.from(hostname()).toString('hex')}`);
    l.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A payment the node refuses on every send.
async function stuck(r: Rig, n = 1): Promise<{ id: string; txids: string[]; to: string[] }> {
  r.node.fund(r.key.address, FUND);
  r.node.refuseCode = 'low-fee';
  r.node.txFaults = Array(100).fill('refuse');
  const to = Array.from({ length: n }, () => someone(r));
  const amounts = Object.fromEntries(to.map((a) => [a, 1]));
  const id = n === 1 ? await r.rpc('sendtoaddress', to[0], 1) : await r.rpc('sendmany', '', amounts);
  const txids = r.records.open().map((p) => p.txid);
  return { id, txids, to };
}

test('release: a transfer refused for good is released by its txid typed twice, and its nonce pays the next payment', async () => {
  const r = await rig({ onDisk: true });
  try {
    const { txids, to } = await stuck(r);
    // A payment after it is signed above it and waits too. Releasing the first takes both.
    const later = await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(r.records.open().length, 2);
    await r.bridge.close();
    const { lines, io: answer } = io(txids[0]);
    assert.equal(await releaseCommand(r.records, txids[0], answer), true);
    assert.ok(lines.some((l) => l.includes(`1.00000000 LMEOW to ${to[0]}`)));
    assert.ok(lines.some((l) => l.includes('counts each of them as paid')));
    assert.equal(r.records.payment(txids[0])!.status, 'released');
    assert.equal(r.records.payment(later)!.status, 'released');
    r.node.txFaults = [];
    await r.restart();
    // Dogecoin's mark for a transfer that cannot be mined.
    assert.equal((await r.rpc('gettransaction', txids[0])).confirmations, -1);
    const posts = r.node.txPosts.length;
    const next = await r.rpc('sendtoaddress', someone(r), 2);
    assert.equal(r.node.mempool.length, 1);
    assert.equal(r.node.mempool[0].nonce, 0, 'the released nonce pays the next payment');
    assert.equal(toHex(txId(r.node.mempool[0])), next);
    assert.equal(r.node.txPosts.length, posts + 1, 'the released transfer is never sent again');
    r.node.mine(1);
    await r.bridge.wallet.resend();
    assert.equal(balanceOf(r, to[0]), 0n);
  } finally {
    await r.close();
  }
});

test('release: a txid typed differently the second time releases nothing', async () => {
  const r = await rig();
  try {
    const { txids } = await stuck(r);
    const { lines, io: answer } = io('00'.repeat(32));
    assert.equal(await releaseCommand(r.records, txids[0], answer), false);
    assert.ok(lines.some((l) => l.includes('Nothing was released')));
    assert.equal(r.records.payment(txids[0])!.status, 'signed');
  } finally {
    await r.close();
  }
});

test('release: the waiting transfers after it go with it, and one at a lower nonce must go first', async () => {
  const r = await rig();
  try {
    const { txids } = await stuck(r, 3);
    assert.equal(txids.length, 3);
    const later = io(txids[1]);
    assert.equal(await releaseCommand(r.records, txids[1], later.io), false);
    assert.ok(later.lines.some((l) => l.includes('Release that one first')));
    const { lines, io: answer } = io(txids[0]);
    assert.equal(await releaseCommand(r.records, txids[0], answer), true);
    assert.equal(lines.filter((l) => l.includes('LMEOW to')).length, 3);
    assert.deepEqual(txids.map((t) => r.records.payment(t)!.status), ['released', 'released', 'released']);
    assert.equal(r.records.open().length, 0);
  } finally {
    await r.close();
  }
});

test('release: a transfer the node may have taken is never released', async () => {
  const r = await rig({ wallet: { attempts: 1 } });
  try {
    r.node.fund(r.key.address, FUND);
    // The node takes the transfer and the answer is lost. Then the node forgets it and refuses it.
    r.node.txFaults = ['drop-after'];
    const txid = await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(r.records.payment(txid)!.status, 'signed');
    r.node.mempool = [];
    const { lines, io: answer } = io(txid);
    assert.equal(await releaseCommand(r.records, txid, answer), false);
    assert.ok(lines.some((l) => l.includes('cannot be released')));
    assert.equal(r.records.payment(txid)!.status, 'signed');
  } finally {
    await r.close();
  }
});

test('release: a transfer the node took is never released', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    const txid = await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(r.records.payment(txid)!.status, 'sent');
    const { io: answer } = io(txid);
    assert.equal(await releaseCommand(r.records, txid, answer), false);
    // Even when it is back to waiting after the node lost it.
    r.records.setStatus(txid, 'signed');
    assert.equal(await releaseCommand(r.records, txid, answer), false);
    // The journal itself refuses it too, for a change between the plan and the mark.
    assert.equal(r.records.release([txid]), false);
    assert.equal(r.records.payment(txid)!.status, 'signed');
  } finally {
    await r.close();
  }
});
