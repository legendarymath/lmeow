// The last page is gone while the wallet still sends. It ends after that work and not in the middle of it.
// The wallet runs in a process of its own, as after a double click. Every folder is a temp folder and every port is a free one.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { COIN, encodeAddress, getParams } from '../core/index.ts';
import { startFakeNode } from './fake-node.ts';
import { encryptKeystore, writeKeystore } from './keystore.ts';

const params = getParams('regtest');
const PHRASE = Array(23).fill('abandon').join(' ') + ' art';
const PASSWORD = 'correct horse 9';
const TO = encodeAddress(params, new Uint8Array(32).fill(7));
const CLOSE = 400;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const children = new Set<ChildProcess>();
after(() => {
  for (const c of children) c.kill();
});

async function until<T>(what: string, f: () => T, ms = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out: ' + what);
    await sleep(10);
  }
}

// A node behind a gate. While the gate is shut it takes requests and answers none of them.
async function slowNode() {
  const node = await startFakeNode(params, 2000n * COIN, 0);
  const gate = { shut: false, waiting: [] as (() => void)[], open: () => {} };
  gate.open = () => {
    gate.shut = false;
    for (const go of gate.waiting.splice(0)) go();
  };
  const s = createServer((req, res) => {
    const pass = () => {
      const on = request(node.url + req.url, { method: req.method, headers: req.headers, agent: false }, (r) => {
        res.writeHead(r.statusCode!, r.headers);
        r.pipe(res);
      });
      on.on('error', () => res.destroy());
      req.pipe(on);
    };
    if (gate.shut) gate.waiting.push(pass);
    else pass();
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const close = async () => {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
    await node.close();
  };
  return { node, gate, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, close };
}

const PROGRAM = "const o = JSON.parse(process.env.T_OPTS);" +
  "const { runDesktop } = await import(o.dir + '/desktop.ts');" +
  "const { getParams } = await import(o.dir + '/../core/index.ts');" +
  "const page = (file) => { process.stdout.write('@' + JSON.stringify(file) + '\\n'); return 'window'; };" +
  "await runDesktop({ params: getParams('regtest'), walletFile: o.home + '/w.json', nodeUrl: o.node, home: o.home, open: true, port: 0, closeMs: o.closeMs, windowWaitMs: 60000, screen: { page, browser() {}, notice() {} } });";

async function startWallet(home: string, node: string) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', PROGRAM], { env: { ...process.env, T_OPTS: JSON.stringify({ dir: pathToFileURL(import.meta.dirname).href, home, node, closeMs: CLOSE }) }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  children.add(child);
  const w = { on: true, endedAt: 0 };
  child.on('close', () => {
    w.on = false;
    w.endedAt = performance.now();
    children.delete(child);
  });
  let out = '';
  child.stdout!.on('data', (c) => (out += c));
  const file = JSON.parse((await until('the wallet shows its page', () => /^@(.*)\n/m.exec(out)))[1]) as string;
  const [, port, key] = /127\.0\.0\.1:(\d+)\/#k=([A-Za-z0-9_-]+)"/.exec(readFileSync(file, 'utf8'))!;
  const base = { host: '127.0.0.1', port: Number(port), agent: false as const };
  // A call of the page. cut drops its connection, as a page that goes away does.
  const call = (path: string, body: object) => {
    const req = request({ ...base, method: 'POST', path, headers: { 'x-wallet-token': key, 'content-type': 'application/json' } });
    const answer = new Promise<{ status: number; body: Record<string, unknown> } | null>((done) => {
      req.on('response', (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => done({ status: res.statusCode!, body: JSON.parse(text) }));
        res.on('error', () => done(null));
      });
      req.on('error', () => done(null));
    });
    req.end(JSON.stringify(body));
    return { answer, cut: () => req.destroy() };
  };
  const ok = async (path: string, body: object) => {
    const a = await call(path, body).answer;
    assert.equal(a?.status, 200, JSON.stringify(a));
    return a!.body;
  };
  // The stream of a page. The result drops it.
  const page = () => new Promise<() => void>((open, fail) => {
    const req = request({ ...base, path: '/api/alive', headers: { 'x-wallet-token': key } }, (res) => {
      res.on('error', () => {});
      res.once('data', () => open(() => req.destroy()));
    });
    req.on('error', fail);
    req.end();
  });
  return { w, call, ok, page };
}

async function withWallet(f: (n: Awaited<ReturnType<typeof slowNode>>, p: Awaited<ReturnType<typeof startWallet>>) => Promise<void>, saved = true): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'lmeow-last-'));
  const n = await slowNode();
  try {
    if (saved) writeKeystore(join(home, 'w.json'), encryptKeystore(params, PHRASE, PASSWORD, { N: 1 << 12, r: 8, p: 1 }));
    await f(n, await startWallet(home, n.url));
  } finally {
    for (const c of children) c.kill();
    await until('the test wallet ended', () => children.size === 0);
    await n.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

// A send that hangs at the node before it is signed.
async function hangingSend(n: Awaited<ReturnType<typeof slowNode>>, p: Awaited<ReturnType<typeof startWallet>>) {
  await p.ok('/api/unlock', { password: PASSWORD });
  const { checkId } = await p.ok('/api/send/check', { to: TO, amount: '3' });
  n.gate.shut = true;
  const send = p.call('/api/send/confirm', { checkId });
  await until('the send waits at the node', () => n.gate.waiting.length > 0);
  return send;
}

test('the last page goes in the middle of a send: the transfer goes out whole, and then the wallet ends', () => withWallet(async (n, p) => {
  const drop = await p.page();
  const send = await hangingSend(n, p);
  drop();
  send.cut();
  await sleep(CLOSE + 1500);
  assert.equal(p.w.on, true, 'the wallet is still there after the close time');
  assert.equal(n.node.received.length, 0);
  n.gate.open();
  await until('the transfer is at the node', () => n.node.received.length === 1 || !p.w.on);
  await until('the wallet ends by itself', () => !p.w.on, 5000);
  assert.equal(n.node.posts, 1);
  const [tx] = n.node.received;
  assert.ok(tx && 'amount' in tx);
  assert.equal(tx.amount, 3n * COIN);
}));

test('a page that comes back while the wallet waits for its work keeps the wallet running', () => withWallet(async (n, p) => {
  const drop = await p.page();
  const send = await hangingSend(n, p);
  drop();
  await sleep(CLOSE + 700);
  assert.equal(p.w.on, true);
  const again = await p.page();
  n.gate.open();
  assert.equal((await send.answer)?.status, 200);
  await sleep(CLOSE + 1000);
  assert.equal(p.w.on, true, 'the page is there');
  again();
  await until('the wallet ends', () => !p.w.on, 5000);
}));

test('a wallet with no work ends after the close time, also while 24 new words wait', async () => {
  for (const words of [false, true]) {
    await withWallet(async (_n, p) => {
      const drop = await p.page();
      if (words) await p.ok('/api/create/start', {});
      const from = performance.now();
      drop();
      await until('the wallet ends', () => !p.w.on, 5000);
      const took = p.w.endedAt - from;
      assert.ok(took >= CLOSE - 20 && took < CLOSE + 1500, `it took ${took} ms`);
    }, !words);
  }
});
