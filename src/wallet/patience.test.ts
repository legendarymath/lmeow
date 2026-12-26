// A start that meets a wallet which is only busy waits for it. A start that meets a wrong answer does not wait.
// Every folder is a temp folder and every port is a free one. The limits are short and passed in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getParams } from '../core/index.ts';
import * as desktop from './desktop.ts';
import * as proofs from './proof.ts';
import { startUiServer } from './server.ts';

const params = getParams('regtest');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TITLE = '<title>LMEOW wallet</title>';

// A wallet that says nothing while silent() is true. It takes every connection, as a program does whose one
// thread is busy, and it never answers a question that came in that time. The one who asked has gone by then.
async function busyWallet(home: string, build: number | null, silent: (line: string) => boolean) {
  const secret = proofs.makeSecret();
  if (build !== null) proofs.writeSecret(home, secret);
  const given = new WeakMap<Socket, string>();
  const seen: string[] = [];
  let port = 0;
  const answer = (req: IncomingMessage, res: ServerResponse) => {
    const line = `${req.method} ${req.url}`;
    seen.push(line);
    req.resume();
    if (silent(line)) return;
    // The published wallet knows no hello and has a page.
    if (build === null) return void (req.url === '/' ? res.end(TITLE) : res.writeHead(404).end('{}'));
    if (req.url === '/hello') {
      given.set(req.socket, proofs.freshNumber());
      return void res.end(JSON.stringify({ nonce: given.get(req.socket) }));
    }
    const value = String(req.headers['x-lmeow-program'] ?? req.headers['x-lmeow-reopen']);
    const q = { port, route: req.url!, value, asker: String(req.headers['x-lmeow-proof']).split('.')[0], answerer: given.get(req.socket)! };
    const body = JSON.stringify({ wallet: 'lmeow', build });
    res.setHeader('x-lmeow-proof', proofs.answerProof(secret, q, body));
    res.end(body);
  };
  const s = createServer(answer);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  port = (s.address() as AddressInfo).port;
  return { port, seen, close: () => { s.closeAllConnections(); return new Promise<void>((r) => s.close(() => r())); } };
}

// A second start in this process, with how long it took.
async function start(home: string, port: number, more: object) {
  const notices: string[] = [];
  const pages: string[] = [];
  const log = console.log;
  console.log = () => {};
  const from = Date.now();
  try {
    await desktop.runDesktop({
      params, walletFile: join(home, 'w.json'), nodeUrl: 'http://127.0.0.1:1', home, open: true, port, build: 2, reopenMs: 100, ...more,
      screen: { page: (f) => { pages.push(f); return 'window' as const; }, browser() {}, notice: (t) => void notices.push(t) },
    });
  } finally {
    console.log = log;
  }
  return { notices, pages, took: Date.now() - from };
}

async function withHome(f: (home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'lmeow-patience-'));
  try {
    await f(home);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test('a wallet that is busy for longer than the tries of a wrong answer take shows its window, with no notice', () => withHome(async (home) => {
  const from = Date.now();
  const w = await busyWallet(home, 2, () => Date.now() - from < 5000);
  try {
    const s = await start(home, w.port, { silentMs: 20_000 });
    assert.deepEqual(s.notices, []);
    assert.equal(w.seen.at(-1), 'POST /reopen');
  } finally {
    await w.close();
  }
}));

test('a wallet that gets busy between two questions gets no notice either', () => withHome(async (home) => {
  let since = 0;
  const w = await busyWallet(home, 2, (line) => line === 'POST /reopen' && Date.now() - (since ||= Date.now()) < 1500);
  try {
    const s = await start(home, w.port, { silentMs: 20_000 });
    assert.deepEqual(s.notices, []);
  } finally {
    await w.close();
  }
}));

test('an older wallet that gets busy while the start waits for it to end is waited for', () => withHome(async (home) => {
  // The time that counts is the one of a silent port, not the short one of a strange answer.
  let since = 0;
  const w = await busyWallet(home, null, () => since > 0 && Date.now() - since > 1000 && Date.now() - since < 4000);
  try {
    since = Date.now();
    const s = await start(home, w.port, { silentMs: 20_000, strangeMs: 500, takeoverMs: 6000 });
    assert.deepEqual(s.notices, [desktop.WAITED_TOO_LONG]);
  } finally {
    await w.close();
  }
}));

test('a port that stays silent gets the notice when the patience is over, and it is 45 seconds', () => withHome(async (home) => {
  assert.equal(desktop.SILENT_MS, 45_000);
  const w = await busyWallet(home, 2, () => true);
  try {
    const s = await start(home, w.port, { silentMs: 5000 });
    assert.deepEqual(s.notices, [desktop.portTaken(w.port)]);
    assert.ok(s.took >= 4900 && s.took < 7000, `it took ${s.took} ms`);
  } finally {
    await w.close();
  }
}));

test('a wrong answer gets the notice as fast as before, whatever the patience is', () => withHome(async (home) => {
  for (const reply of [(res: ServerResponse) => void res.end('{"wallet":"lmeow","build":9}'), (res: ServerResponse) => void res.destroy()]) {
    const s = createServer((_q, res) => reply(res));
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const { port } = s.address() as AddressInfo;
    try {
      const got = await start(home, port, { silentMs: 60_000 });
      assert.deepEqual(got.notices, [desktop.portTaken(port)]);
      assert.ok(got.took < 5000, `it took ${got.took} ms`);
    } finally {
      s.closeAllConnections();
      s.close();
    }
  }
}));

test('a number the wallet handed out goes with its connection, and many connections keep only so many', () => withHome(async (home) => {
  const ui = await startUiServer({ params, walletFile: join(home, 'w.json'), nodeUrl: 'http://127.0.0.1:1', port: 0, secret: proofs.makeSecret(), build: 2 });
  const socks: Socket[] = [];
  const hello = () => new Promise<void>((done, fail) => {
    const c = connect(ui.port, '127.0.0.1', () => c.write(`GET /hello HTTP/1.1\r\nHost: 127.0.0.1:${ui.port}\r\nx-lmeow-program: 1\r\n\r\n`));
    socks.push(c);
    c.once('data', (d) => (String(d).startsWith('HTTP/1.1 200') ? done() : fail(new Error(String(d)))));
    c.once('error', fail);
  });
  try {
    for (let i = 0; i < 30; i++) await Promise.all(Array.from({ length: 10 }, hello));
    assert.equal(ui.numbersKept(), proofs.NUMBERS_KEPT, 'more connections than numbers');
    for (const c of socks) c.destroy();
    for (let i = 0; ui.numbersKept() > 0 && i < 100; i++) await sleep(20);
    assert.equal(ui.numbersKept(), 0, 'a connection that closed without asking leaves nothing');
  } finally {
    for (const c of socks) c.destroy();
    await ui.close();
  }
}));

test('a flood takes the oldest number first, and a number works once', () => {
  const n = new proofs.Numbers();
  const all = Array.from({ length: proofs.NUMBERS_KEPT + 1 }, () => ({}));
  const given = all.map((c) => n.give(c));
  assert.equal(n.take(all[0]), undefined);
  assert.equal(n.take(all[1]), given[1]);
  assert.equal(n.take(all[1]), undefined);
  assert.equal(n.take(all.at(-1)!), given.at(-1));
});
