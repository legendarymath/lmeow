// An install says what really happened, and a reply of the node has a limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as client from './client.ts';
import { APP_EXE, BUILD_FILE, INSTALL_ENV, SHORTCUT_ENV, installSelf } from './install.ts';
import { UnclearSendError, submitSigned } from './wallet.ts';

const WIN = process.platform === 'win32' ? false : 'Windows only';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function withPlace(f: (p: { dir: string; exe: string; links: string; env: Record<string, string | undefined>; file: (name: string, text: string, ago: number) => string }) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'lmeow-trouble-'));
  const dir = join(root, 'Programs', 'LMEOW Wallet');
  const links = join(root, 'links');
  mkdirSync(links);
  const file = (name: string, text: string, ago: number) => {
    const p = join(root, name);
    writeFileSync(p, text);
    utimesSync(p, new Date(), new Date(Date.now() - ago));
    return p;
  };
  try {
    await f({ dir, exe: join(dir, APP_EXE), links, env: { ...process.env, [INSTALL_ENV]: dir, [SHORTCUT_ENV]: links }, file });
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test('the new file vanishes while it waits: the install says that it did not happen', { skip: WIN }, () => withPlace(async (p) => {
  mkdirSync(p.dir, { recursive: true });
  // A program that runs cannot be replaced.
  writeFileSync(p.exe, readFileSync(process.execPath));
  const child = spawn(p.exe, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  await new Promise<void>((r) => child.once('spawn', () => r()));
  try {
    const size = statSync(p.exe).size;
    const install = installSelf(p.file('new.exe', 'the new program', 0), 'win32', p.env, { build: 2, retryMs: 100 });
    await sleep(400);
    chmodSync(p.exe + '.new', 0o666);
    rmSync(p.exe + '.new');
    assert.deepEqual(await install, { exe: p.exe, copied: false, shortcuts: false });
    assert.equal(statSync(p.exe).size, size);
    assert.deepEqual(readdirSync(p.links), [], 'no shortcut was made');
  } finally {
    const ended = new Promise((r) => child.once('close', r));
    child.kill();
    await ended;
  }
}));

test('a folder in the place of build.json: one plain notice, and the old program stays', { skip: WIN }, () => withPlace(async (p) => {
  const told: string[] = [];
  const tell = (text: string) => void told.push(text);
  const first = await installSelf(p.file('one.exe', 'one', 60_000), 'win32', p.env, { build: 1, retryMs: 50, tell });
  assert.equal(first!.copied, true);
  assert.equal(told.length, 0);
  rmSync(join(p.dir, BUILD_FILE));
  mkdirSync(join(p.dir, BUILD_FILE));
  await installSelf(p.file('two.exe', 'number two', 0), 'win32', p.env, { build: 2, retryMs: 50, tell });
  assert.equal(told.length, 1);
  assert.match(told[0], /^The new LMEOW Wallet works, but it could not be put in its usual place\. A folder named build\.json is in the way\. Delete that folder, then open the new file again\. The folder is in /);
  assert.ok(told[0].includes(p.dir));
  assert.equal(readFileSync(p.exe, 'utf8'), 'one');
  assert.equal(existsSync(p.exe + '.new'), false);
}));

async function node(reply: string, f: (c: client.NodeClient, posts: () => number) => Promise<void>): Promise<void> {
  let posts = 0;
  const s = createServer((req, res) => {
    if (req.method === 'POST') posts++;
    req.resume();
    req.on('end', () => res.end(reply));
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  try {
    await f(new client.NodeClient('http://127.0.0.1:' + (s.address() as AddressInfo).port), () => posts);
  } finally {
    s.closeAllConnections();
    s.close();
  }
}
const BIG = 9 * 1024 * 1024;
const TXID = 'ab'.repeat(32);
const signed = { hex: '00', txid: TXID } as Parameters<typeof submitSigned>[1];
const padded = (o: object, bytes: number) => JSON.stringify({ ...o, pad: 'x'.repeat(bytes) });

test('a reply over the limit is an error of that call', () => node(padded({ minFeePerByte: '1' }, BIG), async (c) => {
  await assert.rejects(c.status(), { code: 'bad-response' });
}));

test('a large real reply is read: 50 rows with the largest signatures stay far below the limit', () => {
  const rows = Array.from({ length: 50 }, () => ({ txid: TXID, height: 1, tx: { from: 'a', to: 'b', amount: '1', fee: '1', memo: 'ab'.repeat(80), fromBackupPubKey: 'ab'.repeat(64), signature: 'ab'.repeat(16_224) } }));
  const text = JSON.stringify({ txs: rows });
  assert.ok(text.length * 4 < client.MAX_REPLY, String(text.length));
  return node(text, async (c) => assert.equal((await c.history('x')).length, 50));
});

for (const [what, reply] of [['with an id', { txid: TXID }], ['with a refusal', { error: 'no', code: 'bad-nonce' }]] as const) {
  test('a reply to a send that is too long, ' + what + ', leaves open whether the transfer went out', () => node(padded(reply, BIG), async (c, posts) => {
    let unclear = 0;
    await assert.rejects(submitSigned(c, signed, { attempts: 2, retryMs: 1, onUnclear: () => unclear++ }), UnclearSendError);
    assert.equal(unclear, 2);
    assert.equal(posts(), 2, 'the same bytes are sent again');
  }));
}
