// The pay button through the wallet program (docs/SPEC.md 13.8, "The wallet page's key stays in
// its window"). A tab opened by a pay link has no key. It offers the text after # to the program
// with POST /pay/offer, and the page that holds the key fetches it with GET /api/pay/next.
// The first tests call the program the way a browser or another site would. The later ones run
// the page's own scripts in a node:vm "tab" with a small pretend page, as in review_pay_f.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, createServer as createHttpServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import { COIN, encodeAddress, getParams } from '../core/index.ts';
import { startFakeNode } from './fake-node.ts';
import { encryptKeystore, writeKeystore } from './keystore.ts';
import { PAY_HOLD_MS, PAY_NEXT_PATH, PAY_OFFER_MAX, PAY_OFFER_PATH, PAY_STATE_PATH, PAY_TAKEN_KEPT, startUiServer } from './server.ts';

const params = getParams('regtest');
const PHRASE = Array(23).fill('abandon').join(' ') + ' art';
const FAST = { N: 1 << 12, r: 8, p: 1 };
const PASSWORD = 'correct horse 9';
const VAULT = encodeAddress(params, new Uint8Array(32).fill(9));
const STRANGER = encodeAddress(params, new Uint8Array(32).fill(7));
const W = base58.encode(ed25519.getPublicKey(new Uint8Array(32).fill(1)));
const MEMO = `lmeow-door:1:${W}`;
const UI = join(import.meta.dirname, 'ui');
const agent = new Agent({ keepAlive: true, maxSockets: 32 });

type Answer = { status: number; body: Record<string, unknown>; text: string; headers?: Record<string, unknown> };

function raw(port: number, method: string, path: string, headers: Record<string, string>, body?: string | Buffer): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, agent, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text.startsWith('{') ? JSON.parse(text) : {}, text, headers: res.headers }));
    });
    // A refused offer may close the connection before the whole body went out.
    req.on('error', (e: NodeJS.ErrnoException) => (e.code === 'ECONNRESET' || e.code === 'EPIPE' ? resolve({ status: -1, body: {}, text: '' }) : reject(e)));
    req.end(body);
  });
}

function call(port: number, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Answer> {
  return raw(port, method, path, body === undefined ? headers : { 'content-type': 'application/json', ...headers }, body === undefined ? undefined : JSON.stringify(body));
}

// The headers a browser sends with a fetch from a page of the wallet's own address and port.
const own = (port: number) => ({ origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'content-type': 'text/plain' });
const offer = (port: number, text: string, over: Record<string, string> = {}) => raw(port, 'POST', PAY_OFFER_PATH, { ...own(port), ...over }, text);
const stateOf = (port: number, n: number | string, over: Record<string, string> = {}) =>
  raw(port, 'GET', `${PAY_STATE_PATH}?offer=${n}`, { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', ...over });

// A gate in front of the pretend node, as in review_pay_k. Open, it passes every request on.
// Shut, it keeps each request until the test lets it through or fails it.
interface Gate {
  url: string;
  open: boolean;
  queue: { path: string; go(): void; fail(): void }[];
  close(): Promise<void>;
}

async function startGate(target: string): Promise<Gate> {
  const gate: Gate = { url: '', open: true, queue: [], close: async () => {} };
  const server = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const go = () => {
      const up = request(target + (req.url ?? '/'), { method: req.method, headers: { 'content-type': 'application/json' }, agent: false }, (u) => {
        res.writeHead(u.statusCode ?? 502, { 'content-type': 'application/json' });
        u.pipe(res);
      });
      up.on('error', () => res.destroy());
      up.end(body.length ? body : undefined);
    };
    const fail = () => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'the gate failed this request', code: 'gate' }));
    };
    if (gate.open) go();
    else gate.queue.push({ path: req.url ?? '/', go, fail });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  gate.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  gate.close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return gate;
}

type Wallet = { file: string; port: number; token: string; h: Record<string, string>; node: Awaited<ReturnType<typeof startFakeNode>>; gate: Gate; close(): Promise<void> };
const openWallets = new Set<Wallet>();
const openTabs = new Set<Tab>();
after(async () => {
  for (const t of openTabs) t.close();
  for (const w of openWallets) await w.close();
  agent.destroy();
});

async function wallet(opts: { doorVault?: string; idleMs?: number; clock?: () => number; payHoldMs?: number; locked?: boolean; noFile?: boolean; submit?: { attempts?: number; retryMs?: number } } = {}): Promise<Wallet> {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-pay-tabs-'));
  const file = join(dir, 'w.json');
  const { locked, noFile, ...rest } = opts;
  if (!noFile) writeKeystore(file, encryptKeystore(params, PHRASE, PASSWORD, FAST));
  const node = await startFakeNode(params, 2000n * COIN, 0);
  const gate = await startGate(node.url);
  const ui = await startUiServer({ params, walletFile: file, nodeUrl: gate.url, port: 0, scrypt: FAST, doorVault: VAULT, ...rest });
  const h = { 'x-wallet-token': ui.token };
  if (!locked && !noFile) assert.equal((await call(ui.port, 'POST', '/api/unlock', h, { password: PASSWORD })).body.unlocked, true);
  const w: Wallet = {
    file,
    port: ui.port,
    token: ui.token,
    h,
    node,
    gate,
    close: async () => {
      if (!openWallets.delete(w)) return;
      for (const q of gate.queue.splice(0)) q.fail();
      await ui.close();
      await gate.close();
      await node.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  openWallets.add(w);
  return w;
}

async function next(w: Wallet, headers: Record<string, string> = w.h): Promise<Answer> {
  return call(w.port, 'GET', PAY_NEXT_PATH, { 'x-wallet-poll': '1', ...headers });
}

function payText(over: Record<string, string> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return new URLSearchParams({ pay: '1', network: 'regtest', to: VAULT, amount: '1002', memo: MEMO, expires: String(now + 900), ...over }).toString();
}
const payHash = (over: Record<string, string> = {}) => '#' + payText(over);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 1. The offer: only from a page of the wallet's own address and port.

test('an offer from a page of another site, a form, a wrong host or with a GET is refused and nothing is stored', async () => {
  const w = await wallet();
  try {
    const t = payText();
    const cases: [string, Promise<Answer>, number][] = [
      ['origin of another site', offer(w.port, t, { origin: 'https://evil.example' }), 403],
      ['origin on another port', offer(w.port, t, { origin: `http://127.0.0.1:${w.port + 1}` }), 403],
      ['the string null as origin', offer(w.port, t, { origin: 'null' }), 403],
      ['no origin, cross-site', raw(w.port, 'POST', PAY_OFFER_PATH, { 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' }, t), 403],
      ['no origin, said to be same-origin', raw(w.port, 'POST', PAY_OFFER_PATH, { 'sec-fetch-site': 'same-origin', 'content-type': 'text/plain' }, t), 403],
      ['no origin and no fetch headers, as another program sends', raw(w.port, 'POST', PAY_OFFER_PATH, { 'content-type': 'text/plain' }, t), 403],
      ['own origin, cross-site', offer(w.port, t, { 'sec-fetch-site': 'cross-site' }), 403],
      ['own origin, same-site', offer(w.port, t, { 'sec-fetch-site': 'same-site' }), 403],
      ['own origin, no sec-fetch-site', raw(w.port, 'POST', PAY_OFFER_PATH, { origin: `http://127.0.0.1:${w.port}`, 'content-type': 'text/plain' }, t), 403],
      ['a form post of another site', offer(w.port, t, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'content-type': 'application/x-www-form-urlencoded' }), 403],
      ['a form post that claims the own origin', offer(w.port, t, { 'sec-fetch-mode': 'navigate' }), 403],
      ['a wrong host, as in DNS rebinding', offer(w.port, t, { host: 'evil.example:9339', origin: 'http://evil.example:9339' }), 403],
      ['a wrong host with the own origin', offer(w.port, t, { host: 'evil.example' }), 403],
      ['a GET', raw(w.port, 'GET', `${PAY_OFFER_PATH}?${t}`, own(w.port)), 405],
      ['JSON', offer(w.port, JSON.stringify({ hash: t }), { 'content-type': 'application/json' }), 415],
      ['a form body', offer(w.port, t, { 'content-type': 'application/x-www-form-urlencoded' }), 415],
      ['no content type', raw(w.port, 'POST', PAY_OFFER_PATH, { origin: `http://127.0.0.1:${w.port}`, 'sec-fetch-site': 'same-origin' }, t), 415],
    ];
    for (const [what, p, want] of cases) {
      const r = await p;
      assert.equal(r.status, want, what);
      assert.equal(r.body.offer, undefined, what);
      assert.equal((await next(w)).body.request, null, `${what}: something was stored`);
    }
    // The same text from the wallet's own page is taken, on both names of the address.
    const good = await offer(w.port, t);
    assert.equal(good.status, 200);
    assert.equal(good.body.offer, 1);
    assert.equal((await next(w)).body.request, t);
    const local = await offer(w.port, t, { host: `localhost:${w.port}`, origin: `http://localhost:${w.port}` });
    assert.equal(local.status, 200);
    assert.equal((await next(w)).body.request, t);
  } finally {
    await w.close();
  }
});

test('an offer that is too long, empty or holds a character outside printable ASCII is refused', async () => {
  const w = await wallet();
  try {
    const max = 'a'.repeat(PAY_OFFER_MAX);
    const bad: [string, string | Buffer, number][] = [
      ['one character too long', max + 'b', 413],
      ['far too long', 'a'.repeat(64 * 1024), 413],
      ['empty', '', 400],
      ['a tab', payText() + '\t', 400],
      ['a line break, as a text form sends', 'pay=1\r\nnetwork=regtest', 400],
      ['a zero byte', 'pay=1\u0000', 400],
      ['a delete', 'pay=1\u007f', 400],
      ['a byte above ASCII', Buffer.from([0x70, 0x61, 0x79, 0x3d, 0x80]), 400],
      ['a letter outside ASCII', 'pay=1&memo=caf\u00e9', 400],
    ];
    for (const [what, body, want] of bad) {
      const r = await raw(w.port, 'POST', PAY_OFFER_PATH, own(w.port), body);
      // A body far too long may lose its connection before the answer is read.
      assert.ok(r.status === want || (want === 413 && r.status === -1), `${what}: ${r.status}`);
      assert.equal((await next(w)).body.request, null, `${what}: something was stored`);
    }
    // Exactly the limit, every printable character, is taken.
    const all = Array.from({ length: 95 }, (_, i) => String.fromCharCode(0x20 + i)).join('');
    for (const text of [max, all]) {
      const r = await offer(w.port, text);
      assert.equal(r.status, 200);
      assert.equal((await next(w)).body.request, text);
    }
  } finally {
    await w.close();
  }
});

// 2. One request at a time. The first one wins.

test('a second offer while one is held is refused and does not replace the first', async () => {
  const w = await wallet();
  try {
    const first = payText({ amount: '1002' });
    assert.equal((await offer(w.port, first)).body.offer, 1);
    const second = await offer(w.port, payText({ amount: '1999', to: STRANGER }));
    assert.equal(second.status, 409);
    assert.match(String(second.body.error), /tries again/);
    assert.equal(second.body.offer, undefined);
    assert.equal((await stateOf(w.port, 1)).body.state, 'waiting');
    assert.equal((await next(w)).body.request, first);
    // Once it was taken, the next offer is taken in.
    assert.equal((await offer(w.port, payText({ amount: '7' }))).body.offer, 2);
  } finally {
    await w.close();
  }
});

test('the page gets a request only with its key, once, and a wrong key leaves it for the real page', async () => {
  const w = await wallet();
  try {
    const t = payText();
    await offer(w.port, t);
    for (const h of [{} as Record<string, string>, { 'x-wallet-token': '' }, { 'x-wallet-token': 'x'.repeat(w.token.length) }, { 'x-wallet-token': w.token + 'a' }]) {
      const r = await call(w.port, 'GET', PAY_NEXT_PATH, h);
      assert.equal(r.status, 401);
      assert.equal(r.body.request, undefined);
      assert.ok(!r.text.includes('pay=1'));
    }
    // From another site with the key, as a page could never have it, is still refused.
    assert.equal((await call(w.port, 'GET', PAY_NEXT_PATH, { ...w.h, origin: 'https://evil.example' })).status, 403);
    assert.equal((await call(w.port, 'GET', PAY_NEXT_PATH, { ...w.h, 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await stateOf(w.port, 1)).body.state, 'waiting');
    const r = await next(w);
    assert.equal(r.status, 200);
    assert.equal(r.body.request, t);
    assert.equal((await next(w)).body.request, null);
    assert.equal((await stateOf(w.port, 1)).body.state, 'taken');
  } finally {
    await w.close();
  }
});

// 3. The three words.

test('the state of an offer is one of three words and nothing else', async () => {
  const w = await wallet();
  try {
    const t = payText();
    const look = async (n: number | string, want: string) => {
      const r = await stateOf(w.port, n);
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(r.body), ['state']);
      assert.equal(r.body.state, want);
      assert.ok(!r.text.includes(VAULT) && !r.text.includes('pay=') && !r.text.includes('unlock') && !r.text.includes(w.token), r.text);
    };
    await look(1, 'gone');
    await offer(w.port, t);
    await look(1, 'waiting');
    await look(2, 'gone');
    await next(w);
    await look(1, 'taken');
    // The same words for a locked wallet.
    await call(w.port, 'POST', '/api/lock', w.h, {});
    await look(1, 'taken');
    await look(99, 'gone');
    for (const bad of ['', 'x', '0', '-1', '1.5', '01', '1e3', '9'.repeat(16)]) assert.equal((await stateOf(w.port, bad)).status, 400, bad);
    // Only from a page of the wallet's own address and port.
    assert.equal((await stateOf(w.port, 1, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await stateOf(w.port, 1, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await stateOf(w.port, 1, { host: 'evil.example' })).status, 403);
    assert.equal((await raw(w.port, 'POST', `${PAY_STATE_PATH}?offer=1`, own(w.port), 'x')).status, 405);
  } finally {
    await w.close();
  }
});

// 4. Time and memory.

test('a request nobody fetched is gone after its time, and a new offer is then taken in', async () => {
  let now = Date.now();
  const w = await wallet({ clock: () => now, payHoldMs: 5000 });
  try {
    assert.equal(PAY_HOLD_MS, 60_000);
    const t = payText();
    assert.equal((await offer(w.port, t)).body.offer, 1);
    now += 4999;
    assert.equal((await stateOf(w.port, 1)).body.state, 'waiting');
    assert.equal((await offer(w.port, payText({ amount: '3' }))).status, 409);
    now += 1;
    assert.equal((await stateOf(w.port, 1)).body.state, 'gone');
    assert.equal((await next(w)).body.request, null);
    const again = await offer(w.port, t);
    assert.equal(again.body.offer, 2);
    assert.equal((await next(w)).body.request, t);
  } finally {
    await w.close();
  }
});

test('thousands of offers fill one slot only, and only the counter moves', async () => {
  const w = await wallet();
  try {
    const first = payText();
    assert.equal((await offer(w.port, first)).body.offer, 1);
    const big = 'b'.repeat(PAY_OFFER_MAX);
    const heapBefore = process.memoryUsage().heapUsed;
    for (let round = 0; round < 10; round++) {
      const rs = await Promise.all(Array.from({ length: 300 }, () => offer(w.port, big)));
      assert.ok(rs.every((r) => r.status === 409));
    }
    assert.equal((await next(w)).body.request, first);
    assert.equal((await next(w)).body.request, null);
    // Refused offers got no number.
    assert.equal((await offer(w.port, payText())).body.offer, 2);
    await next(w);
    // The list of taken offers stays short however many came.
    const last = PAY_TAKEN_KEPT + 32;
    for (let i = 3; i <= last; i++) {
      assert.equal((await offer(w.port, payText())).body.offer, i);
      await next(w);
    }
    assert.equal((await stateOf(w.port, last)).body.state, 'taken');
    assert.equal((await stateOf(w.port, 33)).body.state, 'taken');
    assert.equal((await stateOf(w.port, 32)).body.state, 'gone');
    assert.equal((await stateOf(w.port, 1)).body.state, 'gone');
    // A loose look only: 3,000 bodies of 1 KB held anywhere would show.
    assert.ok(process.memoryUsage().heapUsed - heapBefore < 64 * 1024 * 1024);
  } finally {
    await w.close();
  }
});

// 5. Never use of the wallet, never an unlock.

test('a page that asks for requests every 50 ms, and tabs that offer and ask, do not keep the wallet open', async () => {
  const w = await wallet({ idleMs: 600 });
  try {
    const end = Date.now() + 1300;
    let n = 0;
    while (Date.now() < end) {
      // Without the quiet header: the program itself must not count it.
      await call(w.port, 'GET', PAY_NEXT_PATH, w.h);
      if (n++ % 4 === 0) await offer(w.port, payText());
      await stateOf(w.port, 1);
      await sleep(50);
    }
    assert.equal((await call(w.port, 'GET', '/api/state', { ...w.h, 'x-wallet-poll': '1' })).body.unlocked, false);
    // The same stream of a call that counts as use keeps it open, so the test can tell.
    assert.equal((await call(w.port, 'POST', '/api/unlock', w.h, { password: PASSWORD })).body.unlocked, true);
    const end2 = Date.now() + 1300;
    while (Date.now() < end2) {
      await call(w.port, 'GET', '/api/state', w.h);
      await sleep(50);
    }
    assert.equal((await call(w.port, 'GET', '/api/state', { ...w.h, 'x-wallet-poll': '1' })).body.unlocked, true);
  } finally {
    await w.close();
  }
});

test('a request never unlocks a wallet, and a locked wallet still gets it', async () => {
  const w = await wallet({ locked: true });
  try {
    const t = payText();
    assert.equal((await offer(w.port, t)).status, 200);
    assert.equal((await next(w, { ...w.h })).body.request, t);
    assert.equal((await call(w.port, 'GET', '/api/state', { ...w.h, 'x-wallet-poll': '1' })).body.unlocked, false);
    const check = await call(w.port, 'POST', '/api/send/check', w.h, { to: VAULT, amount: '1', memo: MEMO, network: 'regtest', expires: String(Math.floor(Date.now() / 1000) + 600) });
    assert.equal(check.status, 400);
    assert.match(String(check.body.error), /locked itself/);
  } finally {
    await w.close();
  }
});

test('a stream of pay request checks does not keep the wallet open past its idle time, the holder\'s own checks do', async () => {
  const w = await wallet({ idleMs: 600 });
  const body = () => ({ to: VAULT, amount: '1', memo: MEMO, network: 'regtest', expires: String(Math.floor(Date.now() / 1000) + 600) });
  try {
    const end = Date.now() + 1200;
    while (Date.now() < end) {
      await call(w.port, 'POST', '/api/send/check', w.h, body());
      await sleep(60);
    }
    assert.equal((await call(w.port, 'GET', '/api/state', { ...w.h, 'x-wallet-poll': '1' })).body.unlocked, false);
    const late = await call(w.port, 'POST', '/api/send/check', w.h, body());
    assert.equal(late.status, 400);
    assert.match(String(late.body.error), /locked itself/);
    assert.equal((await call(w.port, 'POST', '/api/unlock', w.h, { password: PASSWORD })).body.unlocked, true);
    const end2 = Date.now() + 1200;
    while (Date.now() < end2) {
      await call(w.port, 'POST', '/api/send/check', w.h, { to: STRANGER, amount: '1' });
      await sleep(60);
    }
    assert.equal((await call(w.port, 'GET', '/api/state', { ...w.h, 'x-wallet-poll': '1' })).body.unlocked, true);
  } finally {
    await w.close();
  }
});


test('FIXED K4: the check of a pay request posts nothing to the node, the next Send now sends the kept transfer first', async () => {
  const w = await wallet({ submit: { attempts: 1, retryMs: 0 } });
  try {
    // The holder's own send, whose reply the node never sends. The wallet keeps the signed bytes.
    const c = await call(w.port, 'POST', '/api/send/check', w.h, { to: STRANGER, amount: '5' });
    assert.equal(c.status, 200);
    w.node.dropReplies = 1;
    const s = await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: c.body.checkId });
    assert.equal(s.status, 400);
    assert.match(String(s.body.error), /did not answer clearly/);
    const posts = w.node.posts;
    const received = w.node.received.length;
    const p = await call(w.port, 'POST', '/api/send/check', w.h, { to: VAULT, amount: '1', memo: MEMO, network: 'regtest', expires: String(Math.floor(Date.now() / 1000) + 600) });
    assert.equal(p.status, 200);
    assert.equal(w.node.posts, posts, 'the check of a pay request posted to the node');
    // The holder's press on that review sends the kept bytes first and signs nothing new.
    const confirm = await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: p.body.checkId });
    assert.equal(confirm.status, 400);
    assert.match(String(confirm.body.error), /last transfer went out now/);
    assert.equal(w.node.posts, posts + 1);
    assert.equal(w.node.received.at(-1)!.amount, 5n * COIN);
    assert.ok(w.node.received.length <= received + 1);
    // That review is gone. A new check is needed.
    assert.match(String((await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: p.body.checkId })).body.error), /not checked/);
  } finally {
    await w.close();
  }
});

test('FIXED K1: the program keeps a checked send typed by hand and a checked pay request apart, in both directions', async () => {
  const w = await wallet();
  const pageBody = () => ({ to: VAULT, amount: '1002', memo: MEMO, network: 'regtest', expires: String(Math.floor(Date.now() / 1000) + 600) });
  try {
    // A pay check does not take the place of a hand check.
    const hand = await call(w.port, 'POST', '/api/send/check', w.h, { to: STRANGER, amount: '5' });
    const page = await call(w.port, 'POST', '/api/send/check', w.h, pageBody());
    assert.equal(page.status, 200);
    const sentHand = await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: hand.body.checkId });
    assert.equal(sentHand.status, 200, String(sentHand.body.error));
    assert.equal(sentHand.body.to, STRANGER);
    // A hand check does not take the place of a pay check.
    const hand2 = await call(w.port, 'POST', '/api/send/check', w.h, { to: STRANGER, amount: '6' });
    assert.equal(hand2.status, 200);
    const sentPage = await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: page.body.checkId });
    assert.equal(sentPage.status, 200, String(sentPage.body.error));
    assert.equal(sentPage.body.to, VAULT);
    const sentHand2 = await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: hand2.body.checkId });
    assert.equal(sentHand2.status, 200, String(sentHand2.body.error));
    assert.deepEqual(w.node.received.map((t) => t.amount), [5n * COIN, 1002n * COIN, 6n * COIN]);
    // A new hand check replaces the old hand check only, a new pay check the old pay check only.
    const h3 = await call(w.port, 'POST', '/api/send/check', w.h, { to: STRANGER, amount: '6' });
    await call(w.port, 'POST', '/api/send/check', w.h, { to: STRANGER, amount: '7' });
    assert.match(String((await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: h3.body.checkId })).body.error), /not checked/);
    const p3 = await call(w.port, 'POST', '/api/send/check', w.h, pageBody());
    await call(w.port, 'POST', '/api/send/check', w.h, pageBody());
    assert.match(String((await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: p3.body.checkId })).body.error), /not checked/);
  } finally {
    await w.close();
  }
});

test('FIXED K4: an unclear answer to the kept transfer at the press signs nothing new', async () => {
  const w = await wallet({ submit: { attempts: 1, retryMs: 0 } });
  try {
    const c = await call(w.port, 'POST', '/api/send/check', w.h, { to: STRANGER, amount: '5' });
    w.node.dropReplies = 1;
    assert.match(String((await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: c.body.checkId })).body.error), /did not answer clearly/);
    const p = await call(w.port, 'POST', '/api/send/check', w.h, { to: VAULT, amount: '1', memo: MEMO, network: 'regtest', expires: String(Math.floor(Date.now() / 1000) + 600) });
    assert.equal(p.status, 200);
    const posts = w.node.posts;
    const received = w.node.received.length;
    w.node.dropReplies = 1;
    const confirm = await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: p.body.checkId });
    assert.equal(confirm.status, 400);
    assert.match(String(confirm.body.error), /still gives no clear answer about your last transfer.*Nothing new was signed/);
    assert.equal(w.node.posts, posts + 1, 'only the kept bytes went to the node');
    assert.ok(!w.node.received.slice(received).some((t) => t.amount === 1n * COIN), 'the pay request was signed and sent');
  } finally {
    await w.close();
  }
});

// 6. The page.

class El {
  id: string;
  hidden = false;
  textContent = '';
  className = '';
  disabled = false;
  checked = false;
  value = '';
  placeholder = '';
  dataset: Record<string, string> = {};
  children: unknown[] = [];
  listeners: Record<string, ((e: unknown) => unknown)[]> = {};
  parentElement: { dataset: Record<string, string> } = { dataset: {} };
  constructor(id: string) {
    this.id = id;
  }
  addEventListener(t: string, f: (e: unknown) => unknown) {
    (this.listeners[t] ??= []).push(f);
  }
  querySelector() {
    return new El(this.id + '>span');
  }
  querySelectorAll() {
    return [];
  }
  contains(other: unknown) {
    return other === this;
  }
  replaceChildren(...c: unknown[]) {
    this.children = c;
  }
  append(...c: unknown[]) {
    this.children.push(...c);
  }
  reset() {}
  focus() {}
}

// A clock the test moves by hand. Only the page's setTimeout runs on it.
class Clock {
  now = 0;
  private jobs: { at: number; f: () => void; id: number }[] = [];
  private next = 1;
  set(f: () => void, ms: number): number {
    const id = this.next++;
    this.jobs.push({ at: this.now + ms, f, id });
    return id;
  }
  clear(id: number) {
    this.jobs = this.jobs.filter((j) => j.id !== id);
  }
  advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      this.jobs.sort((a, b) => a.at - b.at);
      const j = this.jobs[0];
      if (!j || j.at > end) break;
      this.jobs.shift();
      this.now = j.at;
      j.f();
    }
    this.now = end;
  }
}

interface Tab {
  el(id: string): El;
  view(): string;
  title(): string;
  // Every request the tab made: its path and its headers.
  sent: { path: string; headers: Record<string, string> }[];
  // What the send form holds, as the holder typed it.
  form: Record<string, string>;
  // Requests to this path wait until release() is called.
  stall(path: string): { waiting(): number; release(): void };
  hashchange(hash: string): void;
  press(target: El): boolean;
  key(target: El): void;
  submit(target: El): void;
  setShown(shown: boolean): void;
  setFocus(focus: boolean): void;
  close(): void;
}

function openTab(port: number, hash: string, clock?: Clock): Tab {
  const els = new Map<string, El>();
  const el = (id: string) => {
    if (!els.has(id)) els.set(id, new El(id));
    return els.get(id)!;
  };
  const timers = new Set<NodeJS.Timeout>();
  const intervals = new Set<NodeJS.Timeout>();
  const win: Record<string, { f: (e: unknown) => unknown; capture: boolean }[]> = {};
  const docListeners: Record<string, ((e: unknown) => unknown)[]> = {};
  const location = { hash, pathname: '/' };
  const body = { dataset: {} as Record<string, string> };
  const sent: Tab['sent'] = [];
  const aborts = new Set<AbortController>();
  const form: Record<string, string> = { to: '', amount: '', fee: '', memo: '' };
  const stalls = new Map<string, (() => void)[]>();
  const doc = {
    getElementById: el,
    body,
    title: 'LMEOW wallet',
    visibilityState: 'visible',
    focused: true,
    hasFocus() {
      return this.focused;
    },
    querySelectorAll: () => [],
    createElement: () => new El('p'),
    addEventListener: (t: string, f: (e: unknown) => unknown) => (docListeners[t] ??= []).push(f),
  };
  const fire = (t: string, e: unknown) => {
    for (const l of win[t] ?? []) l.f(e);
  };
  // A browser adds these to every fetch of the page. Origin goes with all but GET and HEAD.
  const pageFetch = async (path: string, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = { ...(init.headers as Record<string, string>), 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' };
    if (method !== 'GET' && method !== 'HEAD') headers.origin = `http://127.0.0.1:${port}`;
    sent.push({ path, headers });
    const held = stalls.get(path);
    if (held) await new Promise<void>((r) => held.push(r));
    const ac = new AbortController();
    aborts.add(ac);
    return fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers, signal: ac.signal }).finally(() => aborts.delete(ac));
  };
  const ctx: Record<string, unknown> = {
    document: doc,
    location,
    history: { replaceState: (_s: unknown, _t: unknown, path: string) => { location.hash = ''; location.pathname = path; } },
    sessionStorage: (() => {
      const m = new Map<string, string>();
      return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v), removeItem: (k: string) => m.delete(k) };
    })(),
    window: { addEventListener: (t: string, f: (e: unknown) => unknown, capture?: boolean) => (win[t] ??= []).push({ f, capture: !!capture }), scrollTo() {} },
    setTimeout: clock
      ? (f: () => void, ms: number) => clock.set(f, ms)
      : (f: () => void, ms: number) => { const t = setTimeout(() => { timers.delete(t); f(); }, ms); timers.add(t); return t; },
    clearTimeout: clock ? (t: number) => clock.clear(t) : (t: NodeJS.Timeout) => { clearTimeout(t); timers.delete(t); },
    setInterval: (f: () => void, ms: number) => { const t = setInterval(f, ms); intervals.add(t); return t; },
    fetch: pageFetch,
    // The send form holds what the test typed, the unlock form the test password.
    FormData: class {
      private id: string;
      constructor(f: El) {
        this.id = f.id;
      }
      entries() {
        return (this.id === 'f-send' ? Object.entries(form) : [['password', PASSWORD]])[Symbol.iterator]();
      }
    },
    console,
    Date,
    URLSearchParams,
    crypto: webcrypto,
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    navigator: {},
  };
  vm.createContext(ctx);
  vm.runInContext(readFileSync(join(UI, 'pay-request.js'), 'utf8'), ctx);
  vm.runInContext(readFileSync(join(UI, 'app.js'), 'utf8'), ctx);
  const tab: Tab = {
    el,
    view: () => body.dataset.view ?? '',
    title: () => doc.title,
    sent,
    form,
    stall: (path: string) => {
      const list: (() => void)[] = [];
      stalls.set(path, list);
      return {
        waiting: () => list.length,
        release: () => {
          stalls.delete(path);
          for (const r of list.splice(0)) r();
        },
      };
    },
    hashchange: (h: string) => {
      location.hash = h;
      fire('hashchange', {});
    },
    press: (target: El) => {
      const e = { target, currentTarget: target, preventDefault() {} };
      fire('pointerdown', e);
      fire('mousedown', e);
      // A browser fires no click on a disabled button.
      if (target.disabled) return false;
      fire('click', e);
      for (const f of target.listeners.click ?? []) f(e);
      return true;
    },
    key: (target: El) => fire('keydown', { target, key: 'a' }),
    submit: (target: El) => {
      for (const f of target.listeners.submit ?? []) f({ target, currentTarget: target, preventDefault() {} });
    },
    setShown: (shown: boolean) => {
      doc.visibilityState = shown ? 'visible' : 'hidden';
      for (const f of docListeners.visibilitychange ?? []) f({});
    },
    setFocus: (focus: boolean) => {
      doc.focused = focus;
      fire(focus ? 'focus' : 'blur', {});
    },
    close: () => {
      openTabs.delete(tab);
      for (const t of timers) clearTimeout(t);
      for (const t of intervals) clearInterval(t);
      for (const list of stalls.values()) for (const r of list.splice(0)) r();
      for (const a of aborts) a.abort();
    },
  };
  openTabs.add(tab);
  return tab;
}

async function until(what: string, cond: () => boolean, ms = 10000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for ' + what + ' | ' + [...openTabs].map((t) => t.view() + ': ' + t.el('msg').textContent + ' / ' + t.el('pay-wait').textContent).join(' | '));
    await sleep(20);
  }
}

async function closeAll(w: Wallet): Promise<void> {
  for (const t of [...openTabs]) t.close();
  await w.close();
}

const HANDED = 'Your LMEOW Wallet window has picked this up. Switch to that window. It shows the payment, or it says why it cannot take it. You can close this tab.';
const WAITING = 'A page asks for a payment. The wallet has it and waits for its window to pick it up.';
const BUSY = 'Your wallet already holds another payment. This tab tries again every few seconds.';
const NONE = 'The LMEOW wallet is not running. Start it from its shortcut. This tab passes the payment on as soon as the wallet runs.';
const RAN_OUT = 'This payment link has run out. Go back to the door page and press the button again.';
const QUIET = 'A page keeps sending payment requests. They are not shown for a few minutes. You can still send by hand.';

const lineShown = (t: Tab) => t.el('pay-ask').hidden === false;
const asks = (t: Tab) => t.sent.filter((s) => s.path === PAY_NEXT_PATH).length;
const checks = (t: Tab) => t.sent.filter((s) => s.path === '/api/send/check').length;

// The holder presses "Look at it" on the waiting line, and the review opens.
async function look(t: Tab): Promise<void> {
  await until('the waiting line', () => lineShown(t));
  assert.equal(t.press(t.el('pay-look')), true);
  await until('the review', () => t.view() === 'review');
}

async function holderAtMain(w: Wallet, clock?: Clock): Promise<Tab> {
  const holder = openTab(w.port, '#k=' + w.token, clock);
  await until('the wallet page to open', () => holder.view() === 'main');
  return holder;
}

const handSend = (t: Tab) => {
  Object.assign(t.form, { to: STRANGER, amount: '5', fee: '', memo: '' });
  t.submit(t.el('f-send'));
};

test('FIXED K5: a fetched request shows one waiting line and no review, and the review opens on the holder\'s press', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    const payTab = openTab(w.port, payHash());
    await until('the waiting line', () => lineShown(holder));
    await until('the handed note', () => payTab.el('pay-wait').textContent === HANDED);
    await sleep(1500);
    assert.equal(holder.view(), 'main', 'a review appeared by itself');
    assert.equal(checks(holder), 0, 'the page checked the request before the press');
    assert.equal(holder.press(holder.el('pay-look')), true);
    await until('the review', () => holder.view() === 'review');
    assert.equal(lineShown(holder), false);
    assert.equal(holder.el('r-to').textContent, VAULT);
    assert.equal(holder.el('r-amount').textContent, '1,002 LMEOW');
    assert.equal(holder.el('r-web').hidden, false);
    assert.equal(holder.el('r-send').disabled, true);
    // The pay tab only offered and asked for the state, and never had a key to send.
    const paths = [...new Set(payTab.sent.map((s) => s.path.split('?')[0]))].sort();
    assert.deepEqual(paths, [PAY_OFFER_PATH, PAY_STATE_PATH].sort());
    for (const s of payTab.sent) assert.ok(!JSON.stringify(s).includes(w.token) && !('x-wallet-token' in s.headers), JSON.stringify(s));
    for (const a of holder.sent.filter((s) => s.path === PAY_NEXT_PATH)) assert.equal(a.headers['x-wallet-poll'], '1');
    assert.equal(w.node.received.length, 0);
  } finally {
    await closeAll(w);
  }
});

test('FIXED K5: "Put it aside" drops the request, and the page asks for the next one', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    openTab(w.port, payHash());
    await until('the waiting line', () => lineShown(holder));
    holder.press(holder.el('pay-aside'));
    assert.equal(lineShown(holder), false);
    assert.equal(holder.view(), 'main');
    openTab(w.port, payHash({ amount: '7' }));
    await look(holder);
    assert.equal(holder.el('r-amount').textContent, '7 LMEOW');
    assert.equal(checks(holder), 1);
  } finally {
    await closeAll(w);
  }
});

test('FIXED K1: while a send typed by hand is on its way the page does not ask, and the holder\'s review is never replaced', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    w.gate.open = false;
    handSend(holder);
    await until('the hand check at the node', () => w.gate.queue.length >= 1);
    const asked = asks(holder);
    const payTab = openTab(w.port, payHash());
    await until('the tab waits', () => payTab.el('pay-wait').textContent === WAITING);
    await sleep(2500);
    assert.equal(asks(holder), asked, 'the page asked while a hand check was on its way');
    assert.equal((await stateOf(w.port, 1)).body.state, 'waiting');
    w.gate.open = true;
    for (const q of w.gate.queue.splice(0)) q.go();
    await until('the review of the hand send', () => holder.view() === 'review');
    assert.equal(holder.el('r-to').textContent, STRANGER);
    assert.equal(holder.el('r-web').hidden, true);
    await sleep(2000);
    assert.equal(holder.el('r-to').textContent, STRANGER);
    assert.equal(holder.el('r-amount').textContent, '5 LMEOW');
    assert.equal(checks(holder), 1);
    assert.equal((await stateOf(w.port, 1)).body.state, 'waiting', 'the page asked while a review was open');
    // Back on the main view the request shows as the line.
    holder.press(holder.el('r-back'));
    await until('the waiting line', () => lineShown(holder));
    await until('the handed note', () => payTab.el('pay-wait').textContent === HANDED);
    assert.equal(holder.view(), 'main');
  } finally {
    await closeAll(w);
  }
});

test('FIXED K1: the answer to a check that comes after the holder moved on draws no review', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    w.gate.open = false;
    handSend(holder);
    await until('the hand check at the node', () => w.gate.queue.length >= 1);
    // The holder locks the wallet while the check waits for the node.
    holder.press(holder.el('lock'));
    await until('the unlock view', () => holder.view() === 'unlock');
    w.gate.open = true;
    for (const q of w.gate.queue.splice(0)) q.go();
    await sleep(1500);
    assert.equal(holder.view(), 'unlock', 'a late answer drew a review');
  } finally {
    await closeAll(w);
  }
});

test('FIXED K1: a request fetched while the holder opened a review by hand waits on the line and replaces nothing', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    const gate = holder.stall(PAY_NEXT_PATH);
    await until('the page asks', () => gate.waiting() >= 1);
    const payTab = openTab(w.port, payHash());
    await until('the tab waits', () => payTab.el('pay-wait').textContent === WAITING);
    handSend(holder);
    await until('the review of the hand send', () => holder.view() === 'review');
    gate.release();
    await until('the request was fetched', () => payTab.el('pay-wait').textContent === HANDED);
    await sleep(500);
    assert.equal(holder.el('r-to').textContent, STRANGER);
    assert.equal(holder.el('r-web').hidden, true);
    assert.equal(lineShown(holder), false);
    holder.press(holder.el('r-back'));
    assert.equal(lineShown(holder), true, 'the fetched request was lost');
    await look(holder);
    assert.equal(holder.el('r-to').textContent, VAULT);
  } finally {
    await closeAll(w);
  }
});

test('FIXED K6: the page does not ask while the Sent screen shows, so the tab does not say the payment is in the window', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    handSend(holder);
    await until('the review of the hand send', () => holder.view() === 'review');
    holder.press(holder.el('r-send'));
    await until('sent', () => holder.view() === 'sent');
    const payTab = openTab(w.port, payHash());
    await until('the tab waits', () => payTab.el('pay-wait').textContent === WAITING);
    await sleep(2500);
    assert.equal(payTab.el('pay-wait').textContent, WAITING);
    assert.equal((await stateOf(w.port, 1)).body.state, 'waiting');
    holder.press(holder.el('sent-ok'));
    await until('the waiting line', () => lineShown(holder));
    await until('the handed note', () => payTab.el('pay-wait').textContent === HANDED);
  } finally {
    await closeAll(w);
  }
});

test('FIXED K2: after a failed Send now, the button of a review from a request stays off and the 1.5 seconds start again', async () => {
  const w = await wallet({ submit: { attempts: 1, retryMs: 0 } });
  const clock = new Clock();
  const holder = await holderAtMain(w, clock);
  try {
    openTab(w.port, payHash());
    await look(holder);
    const send = holder.el('r-send');
    clock.advance(1500);
    assert.equal(send.disabled, false);
    // The node takes the transfer but its answer is lost. The wallet says so.
    w.node.dropReplies = 1;
    assert.equal(holder.press(send), true);
    await until('the refusal', () => /did not answer clearly/.test(holder.el('msg').textContent));
    await sleep(200);
    assert.equal(holder.view(), 'review');
    assert.equal(send.disabled, true, 'Send now came on at once after a failed send');
    assert.equal(holder.press(send), false);
    clock.advance(1499);
    assert.equal(send.disabled, true);
    clock.advance(1);
    assert.equal(send.disabled, false);
  } finally {
    await closeAll(w);
  }
});

// What a page on the wallet's own address without the key sees: a first request the reader
// may refuse, then whether a second one is taken.
async function probe(kind: 'open' | 'locked' | 'none', first: string): Promise<string> {
  const w = await wallet({ locked: kind === 'locked', noFile: kind === 'none' });
  try {
    const holder = openTab(w.port, '#k=' + w.token);
    await until('the wallet page', () => holder.view() === { open: 'main', locked: 'unlock', none: 'start' }[kind]);
    const a = await offer(w.port, first);
    assert.equal(a.status, 200);
    const t0 = Date.now();
    while ((await stateOf(w.port, Number(a.body.offer))).body.state !== 'taken') {
      assert.ok(Date.now() - t0 < 8000, 'the first request was never taken');
      await sleep(100);
    }
    const b = await offer(w.port, payText());
    assert.equal(b.status, 200);
    await sleep(3000);
    return String((await stateOf(w.port, Number(b.body.offer))).body.state);
  } finally {
    await closeAll(w);
  }
}

test('FIXED K3 and FIXED M3: a page without the key cannot tell a locked wallet from an open one, or a window with no wallet from either', async () => {
  const probes: [string, string, string][] = [
    ['a request for another network, which the reader refuses', payText({ network: 'testnet', to: encodeAddress(getParams('testnet'), new Uint8Array(32).fill(5)) }), 'taken'],
    ['a door note to an address that is not the vault', payText({ to: STRANGER }), 'waiting'],
  ];
  for (const [what, text, want] of probes) {
    const open = await probe('open', text);
    const shut = await probe('locked', text);
    const none = await probe('none', text);
    assert.equal(open, shut, `${what}: an open wallet answers "${open}" and a locked one "${shut}"`);
    assert.equal(none, shut, `${what}: a window with no wallet answers "${none}" and a locked one "${shut}"`);
    assert.equal(open, want, what);
  }
});

test('FIXED K7: two requests put aside within a minute stop the asking and the page says so', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    openTab(w.port, payHash());
    await until('the first line', () => lineShown(holder));
    holder.press(holder.el('pay-aside'));
    openTab(w.port, payHash({ amount: '7' }));
    // The second one is put aside from its review.
    await look(holder);
    holder.press(holder.el('r-back'));
    assert.equal(holder.el('msg').textContent, QUIET);
    const asked = asks(holder);
    const third = openTab(w.port, payHash({ amount: '9' }));
    await until('the third tab waits', () => third.el('pay-wait').textContent === WAITING);
    await sleep(2500);
    assert.equal(asks(holder), asked, 'the page asked again');
    assert.equal(lineShown(holder), false);
    assert.equal((await stateOf(w.port, 3)).body.state, 'waiting');
    // A send by hand still works.
    handSend(holder);
    await until('the review of the hand send', () => holder.view() === 'review' && holder.el('r-to').textContent === STRANGER);
  } finally {
    await closeAll(w);
  }
});

test('FIXED K8: a pay tab whose offer the program dropped offers it again, and the review then opens (reader K, CHECK 1)', async () => {
  // The program's clock is moved by hand, so a busy computer cannot run out a hold early.
  let skew = 0;
  const w = await wallet({ clock: () => Date.now() + skew });
  try {
    const payTab = openTab(w.port, payHash());
    await until('the tab waits', () => payTab.el('pay-wait').textContent === WAITING);
    assert.equal((await stateOf(w.port, 1)).body.state, 'waiting');
    skew = PAY_HOLD_MS;
    assert.equal((await stateOf(w.port, 1)).body.state, 'gone');
    await until('a second offer after gone', () => payTab.sent.filter((s) => s.path === PAY_OFFER_PATH).length >= 2);
    for (let i = 0; i < 100 && (await stateOf(w.port, 2)).body.state !== 'waiting'; i++) await sleep(50);
    assert.equal((await stateOf(w.port, 2)).body.state, 'waiting');
    const holder = await holderAtMain(w);
    await look(holder);
    assert.equal(holder.el('r-to').textContent, VAULT);
    await until('the handed note', () => payTab.el('pay-wait').textContent === HANDED);
  } finally {
    await closeAll(w);
  }
});

test('a pay tab that comes before the wallet page waits, and the line shows when the page opens', async () => {
  const w = await wallet();
  try {
    const payTab = openTab(w.port, payHash());
    await until('the waiting note', () => payTab.el('pay-wait').textContent === WAITING);
    assert.equal(payTab.view(), 'nokey');
    assert.equal(payTab.el('nokey-pay').hidden, false);
    assert.equal(payTab.el('nokey-lost').hidden, true);
    const holder = await holderAtMain(w);
    await look(holder);
    await until('the handed note', () => payTab.el('pay-wait').textContent === HANDED);
    assert.equal(payTab.el('nokey-pay').hidden, true);
    assert.equal(w.node.received.length, 0);
  } finally {
    await closeAll(w);
  }
});

test('a pay tab says when the wallet is not running', async () => {
  // A port with nothing behind it.
  const free = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
  const payTab = openTab(free, payHash());
  try {
    await until('the not running note', () => payTab.el('pay-wait').textContent === NONE);
    assert.equal(payTab.view(), 'nokey');
  } finally {
    payTab.close();
  }
});

test('while a review is open the page does not ask, a second request waits in the program and shows after, a third is told to wait', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    openTab(w.port, payHash());
    await look(holder);
    const asked = asks(holder);
    const second = openTab(w.port, payHash({ amount: '7' }));
    await until('the second tab waits', () => second.el('pay-wait').textContent === WAITING);
    const third = openTab(w.port, payHash({ amount: '9', to: STRANGER }));
    await until('the third tab is told to wait', () => third.el('pay-wait').textContent === BUSY);
    await sleep(1500);
    assert.equal(asks(holder), asked, 'the page asked while its review was open');
    assert.equal(holder.el('r-amount').textContent, '1,002 LMEOW');
    holder.press(holder.el('r-back'));
    await look(holder);
    assert.equal(holder.el('r-amount').textContent, '7 LMEOW');
    await until('the second tab is handed', () => second.el('pay-wait').textContent === HANDED);
    assert.equal(w.node.received.length, 0);
  } finally {
    await closeAll(w);
  }
});

test('opening the printed address in the waiting tab shows the request there, once', async () => {
  const w = await wallet();
  try {
    const payTab = openTab(w.port, payHash());
    await until('the waiting note', () => payTab.el('pay-wait').textContent === WAITING);
    payTab.hashchange('#k=' + w.token);
    await look(payTab);
    assert.equal(payTab.el('r-to').textContent, VAULT);
    assert.equal(payTab.el('r-send').disabled, true);
    assert.equal((await next(w)).body.request, null);
  } finally {
    await closeAll(w);
  }
});

test('a pay link opened in the tab with the key itself shows its review as before (13.8 rule 5)', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    holder.hashchange(payHash());
    await until('the review', () => holder.view() === 'review');
    assert.equal(holder.el('r-to').textContent, VAULT);
    assert.equal(holder.el('r-web').hidden, false);
    assert.equal(holder.el('r-send').disabled, true);
  } finally {
    await closeAll(w);
  }
});

test('a tab that lost its key keeps the old text, and a refused link offers nothing', async () => {
  const w = await wallet();
  try {
    const lost = openTab(w.port, '');
    await until('no key', () => lost.view() === 'nokey');
    assert.equal(lost.el('nokey-lost').hidden, false);
    assert.equal(lost.el('nokey-pay').hidden, true);
    const refused = openTab(w.port, payHash({ pay: '2' }));
    await until('no key', () => refused.view() === 'nokey');
    assert.match(refused.el('msg').textContent, /version this wallet cannot read/);
    assert.equal(refused.el('nokey-lost').hidden, true);
    await sleep(1500);
    assert.ok(!refused.sent.some((s) => s.path === PAY_OFFER_PATH));
    assert.equal((await next(w)).body.request, null);
  } finally {
    await closeAll(w);
  }
});

test('a pay tab whose request ran out stops offering and says so', async () => {
  const w = await wallet();
  try {
    const payTab = openTab(w.port, payHash({ expires: String(Math.floor(Date.now() / 1000) + 2) }));
    await until('the waiting note', () => payTab.el('pay-wait').textContent === WAITING);
    await until('the ran out note', () => payTab.el('pay-wait').textContent === RAN_OUT);
    const offers = payTab.sent.filter((s) => s.path === PAY_OFFER_PATH).length;
    await sleep(2500);
    assert.equal(payTab.sent.filter((s) => s.path === PAY_OFFER_PATH).length, offers);
  } finally {
    await closeAll(w);
  }
});

test('a locked wallet shows the waiting line, and the review opens only after the holder opened the wallet and pressed', async () => {
  const w = await wallet({ locked: true });
  const holder = openTab(w.port, '#k=' + w.token);
  try {
    await until('the unlock view', () => holder.view() === 'unlock');
    openTab(w.port, payHash());
    await until('the waiting line', () => lineShown(holder));
    holder.press(holder.el('pay-look'));
    assert.equal(holder.el('msg').textContent, 'Open your wallet first. The payment request waits here.');
    assert.equal(holder.view(), 'unlock');
    assert.equal((await call(w.port, 'GET', '/api/state', { ...w.h, 'x-wallet-poll': '1' })).body.unlocked, false);
    holder.submit(holder.el('f-unlock'));
    await until('the main view', () => holder.view() === 'main', 15000);
    await sleep(500);
    assert.equal(holder.view(), 'main', 'the review opened by itself after the unlock');
    await look(holder);
    assert.equal(holder.el('r-to').textContent, VAULT);
    assert.equal(w.node.received.length, 0);
  } finally {
    await closeAll(w);
  }
});

test('a lock puts an open review of a request back on the line', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    openTab(w.port, payHash());
    await look(holder);
    holder.press(holder.el('lock'));
    await until('the unlock view', () => holder.view() === 'unlock');
    assert.equal(lineShown(holder), true);
    holder.submit(holder.el('f-unlock'));
    await until('the main view', () => holder.view() === 'main', 15000);
    await sleep(500);
    assert.equal(holder.view(), 'main');
    assert.equal(lineShown(holder), true);
  } finally {
    await closeAll(w);
  }
});

test('while a payment waits and the wallet window is not in front, its title says so', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    holder.setShown(false);
    assert.equal(holder.title(), 'LMEOW wallet');
    openTab(w.port, payHash());
    await until('the waiting line', () => lineShown(holder));
    assert.equal(holder.title(), 'A payment is waiting. LMEOW wallet');
    holder.setShown(true);
    assert.equal(holder.title(), 'LMEOW wallet');
    await look(holder);
    holder.setShown(false);
    assert.equal(holder.title(), 'A payment is waiting. LMEOW wallet');
    holder.setShown(true);
    assert.equal(holder.title(), 'LMEOW wallet');
    // A window behind another window is still shown, but has no focus.
    holder.setFocus(false);
    assert.equal(holder.title(), 'A payment is waiting. LMEOW wallet');
    holder.setFocus(true);
    assert.equal(holder.title(), 'LMEOW wallet');
    holder.setShown(false);
    holder.press(holder.el('r-back'));
    assert.equal(holder.title(), 'LMEOW wallet');
  } finally {
    await closeAll(w);
  }
});

test('the hold: Send now waits for 1.5 seconds shown, focused and with no click or key press, and each break starts it again', async () => {
  const w = await wallet();
  const clock = new Clock();
  const holder = await holderAtMain(w, clock);
  try {
    const send = holder.el('r-send');
    openTab(w.port, payHash());
    await until('the waiting line', () => lineShown(holder));
    holder.setShown(false);
    holder.press(holder.el('pay-look'));
    await until('the review', () => holder.view() === 'review');
    clock.advance(5000);
    assert.equal(send.disabled, true, 'not while hidden');
    holder.setShown(true);
    clock.advance(1499);
    assert.equal(send.disabled, true);
    holder.press(holder.el('r-amount'));
    clock.advance(1000);
    assert.equal(send.disabled, true);
    holder.key(holder.el('r-amount'));
    clock.advance(1499);
    assert.equal(send.disabled, true);
    holder.setFocus(false);
    clock.advance(3000);
    assert.equal(send.disabled, true, 'not without focus');
    holder.setFocus(true);
    clock.advance(1499);
    assert.equal(send.disabled, true);
    clock.advance(1);
    assert.equal(send.disabled, false);
    holder.press(holder.el('r-to'));
    assert.equal(send.disabled, true);
    assert.equal(holder.press(send), false);
    clock.advance(1500);
    assert.equal(w.node.received.length, 0, 'nothing sent before the press');
    assert.equal(holder.press(send), true);
    await until('sent', () => holder.view() === 'sent');
    assert.equal(w.node.received.length, 1);
  } finally {
    await closeAll(w);
  }
});

test('FIXED K1: while the check of a request is on its way, a send typed by hand starts nothing, and a late answer draws no review', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    openTab(w.port, payHash());
    await until('the waiting line', () => lineShown(holder));
    w.gate.open = false;
    holder.press(holder.el('pay-look'));
    await until('the check of the request at the node', () => w.gate.queue.length >= 1);
    handSend(holder);
    await sleep(300);
    assert.equal(checks(holder), 1, 'a hand check started beside the check of the request');
    holder.press(holder.el('lock'));
    await until('the unlock view', () => holder.view() === 'unlock');
    w.gate.open = true;
    for (const q of w.gate.queue.splice(0)) q.go();
    await sleep(1500);
    assert.equal(holder.view(), 'unlock', 'a late answer drew a review');
  } finally {
    await closeAll(w);
  }
});

test('a pay link opened in the tab with the key while a hand check is on its way blocks nothing', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    w.gate.open = false;
    handSend(holder);
    await until('the hand check at the node', () => w.gate.queue.length >= 1);
    holder.hashchange(payHash());
    w.gate.open = true;
    for (const q of w.gate.queue.splice(0)) q.go();
    await until('the review of the hand send', () => holder.view() === 'review');
    await sleep(1000);
    assert.equal(holder.el('r-to').textContent, STRANGER);
    holder.press(holder.el('r-back'));
    // The page still asks for requests afterwards.
    openTab(w.port, payHash({ amount: '7' }));
    await look(holder);
    assert.equal(holder.el('r-amount').textContent, '7 LMEOW');
  } finally {
    await closeAll(w);
  }
});

// Round 3 (reader M, docs/SPEC.md 13.8 key section points 16 to 22).

const pageBodyM = () => ({ to: VAULT, amount: '1002', memo: MEMO, network: 'regtest', expires: String(Math.floor(Date.now() / 1000) + 600) });
const LINE_RAN_OUT = 'A payment request ran out before you looked at it. Nothing was sent.';
const atHandReview = (t: Tab, amount = '5 LMEOW') => t.view() === 'review' && t.el('r-to').textContent === STRANGER && t.el('r-amount').textContent === amount;

// Lets every node call through except the transfer itself, until that one waits at the gate.
async function holdTransfer(w: Wallet): Promise<void> {
  const end = Date.now() + 15000;
  while (!w.gate.queue.some((q) => q.path === '/tx')) {
    assert.ok(Date.now() < end, 'the signed transfer never reached the node');
    for (let i = w.gate.queue.length - 1; i >= 0; i--) if (w.gate.queue[i].path !== '/tx') w.gate.queue.splice(i, 1)[0].go();
    await sleep(20);
  }
}

function openGate(w: Wallet): void {
  w.gate.open = true;
  for (const q of w.gate.queue.splice(0)) q.go();
}

test('FIXED M1: a lock while Send now is on its way: the paid request never comes back on the line, and the page stays on the unlock view', async () => {
  const w = await wallet();
  const clock = new Clock();
  const holder = await holderAtMain(w, clock);
  try {
    openTab(w.port, payHash());
    await look(holder);
    clock.advance(1500);
    w.gate.open = false;
    assert.equal(holder.press(holder.el('r-send')), true);
    await holdTransfer(w);
    holder.press(holder.el('lock'));
    await until('the unlock view', () => holder.view() === 'unlock');
    assert.equal(lineShown(holder), false, 'the request being sent came back on the line');
    openGate(w);
    await until('the node took the transfer', () => w.node.received.length === 1);
    await until('the line about the send', () => /went out\. Its id is/.test(holder.el('msg').textContent));
    await sleep(1500);
    assert.equal(holder.view(), 'unlock');
    assert.equal(lineShown(holder), false);
    assert.match(holder.el('msg').textContent, /Your transfer of 1,002 LMEOW to \S+ went out\. Its id is [0-9a-f]+\./);
  } finally {
    await closeAll(w);
  }
});

test('FIXED M1: the way back from the Sent screen goes by the state the program reports', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    handSend(holder);
    await until('the review of the hand send', () => atHandReview(holder));
    holder.press(holder.el('r-send'));
    await until('sent', () => holder.view() === 'sent');
    // The wallet locks itself in the program while the Sent screen shows.
    assert.equal((await call(w.port, 'POST', '/api/lock', w.h, {})).body.unlocked, false);
    holder.press(holder.el('sent-ok'));
    await until('the unlock view', () => holder.view() === 'unlock');
  } finally {
    await closeAll(w);
  }
});

test('FIXED M1: going back from a review of a wallet that locked itself in the program leads to the unlock view', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    handSend(holder);
    await until('the review of the hand send', () => atHandReview(holder));
    assert.equal((await call(w.port, 'POST', '/api/lock', w.h, {})).body.unlocked, false);
    holder.press(holder.el('r-back'));
    await until('the unlock view', () => holder.view() === 'unlock');
  } finally {
    await closeAll(w);
  }
});

test('FIXED M2: the late answer of a Send now the holder went back from does not replace the review the holder reads, and one line says it went out', async () => {
  const w = await wallet();
  const clock = new Clock();
  const holder = await holderAtMain(w, clock);
  try {
    openTab(w.port, payHash());
    await look(holder);
    clock.advance(1500);
    const stall = holder.stall('/api/send/confirm');
    assert.equal(holder.press(holder.el('r-send')), true);
    await until('the Send now call', () => stall.waiting() >= 1);
    holder.press(holder.el('r-back'));
    assert.equal(holder.view(), 'main');
    handSend(holder);
    await until('the review of the hand send', () => atHandReview(holder));
    stall.release();
    await until('the request was sent', () => w.node.received.length === 1);
    await until('the line about the send', () => /went out/.test(holder.el('msg').textContent));
    assert.ok(atHandReview(holder), 'the Sent screen replaced the review the holder reads');
    assert.match(holder.el('msg').textContent, /^Your transfer of 1,002 LMEOW to \S+ went out\. Its id is [0-9a-f]+\.$/);
    // The line stays when the view changes right after.
    holder.press(holder.el('lock'));
    await until('the unlock view', () => holder.view() === 'unlock');
    assert.match(holder.el('msg').textContent, /^Your transfer of 1,002 LMEOW to \S+ went out\. Its id is [0-9a-f]+\. Wallet locked\./);
  } finally {
    await closeAll(w);
  }
});

test('FIXED M2: the same for a send typed by hand, and a send that did not go out says so and why', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    // A send typed by hand goes out while the holder reads the review of a request.
    handSend(holder);
    await until('the review of the hand send', () => atHandReview(holder));
    const stall = holder.stall('/api/send/confirm');
    holder.press(holder.el('r-send'));
    await until('the Send now call', () => stall.waiting() >= 1);
    holder.press(holder.el('r-back'));
    openTab(w.port, payHash());
    await look(holder);
    stall.release();
    await until('the line about the hand send', () => /went out/.test(holder.el('msg').textContent));
    assert.equal(holder.view(), 'review');
    assert.equal(holder.el('r-amount').textContent, '1,002 LMEOW');
    assert.match(holder.el('msg').textContent, /^Your transfer of 5 LMEOW to \S+ went out\. Its id is [0-9a-f]+\.$/);
    holder.press(holder.el('r-back'));
    // A send typed by hand that the program refuses after the holder moved on: the line says so and why.
    Object.assign(holder.form, { to: STRANGER, amount: '6', fee: '', memo: '' });
    holder.submit(holder.el('f-send'));
    await until('the review of 6', () => atHandReview(holder, '6 LMEOW'));
    const stall2 = holder.stall('/api/send/confirm');
    holder.press(holder.el('r-send'));
    await until('the second Send now call', () => stall2.waiting() >= 1);
    holder.press(holder.el('r-back'));
    Object.assign(holder.form, { to: STRANGER, amount: '7', fee: '', memo: '' });
    holder.submit(holder.el('f-send'));
    await until('the review of 7', () => atHandReview(holder, '7 LMEOW'));
    stall2.release();
    await until('the line about the second send', () => /did not go out/.test(holder.el('msg').textContent));
    assert.ok(atHandReview(holder, '7 LMEOW'));
    assert.match(holder.el('msg').textContent, /^The transfer of 6 LMEOW to \S+ did not go out\. This send was not checked/);
    assert.equal(w.node.received.length, 1);
  } finally {
    await closeAll(w);
  }
});

test('FIXED M4: every lock empties both places, the idle lock and a new unlock included', async () => {
  const w = await wallet({ idleMs: 600 });
  try {
    const hand = await call(w.port, 'POST', '/api/send/check', w.h, { to: STRANGER, amount: '5' });
    const page = await call(w.port, 'POST', '/api/send/check', w.h, pageBodyM());
    const end = Date.now() + 10000;
    while ((await call(w.port, 'GET', '/api/state', { ...w.h, 'x-wallet-poll': '1' })).body.unlocked !== false) {
      assert.ok(Date.now() < end, 'the wallet never locked itself');
      await sleep(100);
    }
    assert.equal((await call(w.port, 'POST', '/api/unlock', w.h, { password: PASSWORD })).body.unlocked, true);
    for (const c of [hand, page]) assert.match(String((await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: c.body.checkId })).body.error), /not checked/);
    // A new unlock without a lock in between empties them too.
    const hand2 = await call(w.port, 'POST', '/api/send/check', w.h, { to: STRANGER, amount: '5' });
    assert.equal((await call(w.port, 'POST', '/api/unlock', w.h, { password: PASSWORD })).body.unlocked, true);
    assert.match(String((await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: hand2.body.checkId })).body.error), /not checked/);
    assert.equal(w.node.received.length, 0);
  } finally {
    await w.close();
  }
});

test('FIXED M5: a check that is at the node when the lock comes takes no place', async () => {
  const w = await wallet();
  try {
    for (const body of [pageBodyM(), { to: STRANGER, amount: '5' }]) {
      w.gate.open = false;
      const pending = call(w.port, 'POST', '/api/send/check', w.h, body);
      await until('the check at the node', () => w.gate.queue.length >= 1);
      assert.equal((await call(w.port, 'POST', '/api/lock', w.h, {})).body.unlocked, false);
      openGate(w);
      const check = await pending;
      assert.equal((await call(w.port, 'POST', '/api/unlock', w.h, { password: PASSWORD })).body.unlocked, true);
      if (check.status === 200) {
        const c = await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: check.body.checkId });
        assert.equal(c.status, 400);
        assert.match(String(c.body.error), /not checked/);
      }
    }
    // The holder opens the wallet again while the check is still at the node. Its answer still takes no place.
    for (const body of [pageBodyM(), { to: STRANGER, amount: '5' }]) {
      w.gate.open = false;
      const pending = call(w.port, 'POST', '/api/send/check', w.h, body);
      await until('the check at the node', () => w.gate.queue.length >= 1);
      assert.equal((await call(w.port, 'POST', '/api/lock', w.h, {})).body.unlocked, false);
      assert.equal((await call(w.port, 'POST', '/api/unlock', w.h, { password: PASSWORD })).body.unlocked, true);
      openGate(w);
      const check = await pending;
      assert.equal(check.status, 200, String(check.body.error));
      const c = await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: check.body.checkId });
      assert.equal(c.status, 400, 'a check from before the lock was sent after the unlock');
      assert.match(String(c.body.error), /not checked/);
    }
    assert.equal(w.node.received.length, 0);
  } finally {
    await w.close();
  }
});

test('FIXED M6: a request the window refuses leaves the tab saying only what is true', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    const payTab = openTab(w.port, payHash({ network: 'testnet', to: encodeAddress(getParams('testnet'), new Uint8Array(32).fill(5)) }));
    await until('the window refused it', () => /testnet network and this wallet is on regtest/.test(holder.el('msg').textContent));
    await until('the tab learned the state', () => payTab.el('pay-wait').textContent === HANDED);
    assert.equal(HANDED, 'Your LMEOW Wallet window has picked this up. Switch to that window. It shows the payment, or it says why it cannot take it. You can close this tab.');
    assert.equal(lineShown(holder), false);
  } finally {
    await closeAll(w);
  }
});

test('FIXED M3: a window with no wallet shows the line on its first screen, and the review needs the wallet and a press', async () => {
  const w = await wallet({ noFile: true });
  const holder = openTab(w.port, '#k=' + w.token);
  try {
    await until('the first screen', () => holder.view() === 'start');
    openTab(w.port, payHash());
    await until('the waiting line', () => lineShown(holder));
    holder.press(holder.el('pay-look'));
    assert.equal(holder.el('msg').textContent, 'Make or restore your wallet first. The payment request waits here.');
    assert.equal(holder.view(), 'start');
    // While a wallet is being made the line does not show.
    holder.press(holder.el('go-restore'));
    assert.equal(holder.view(), 'restore');
    assert.equal(lineShown(holder), false);
  } finally {
    await closeAll(w);
  }
});

test('FIXED L1: a lock that comes while Send now waits for the node signs nothing, and the wallet says so', async () => {
  const w = await wallet();
  try {
    const c = await call(w.port, 'POST', '/api/send/check', w.h, { to: STRANGER, amount: '5' });
    assert.equal(c.status, 200);
    w.gate.open = false;
    const pending = call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: c.body.checkId });
    await until('Send now reads the node', () => w.gate.queue.length >= 1);
    assert.equal((await call(w.port, 'POST', '/api/lock', w.h, {})).body.unlocked, false);
    openGate(w);
    const r = await pending;
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'The wallet was locked. Nothing was sent.');
    assert.equal(w.node.posts, 0, 'a transfer went to the node after the lock');
    assert.equal(w.node.received.length, 0);
  } finally {
    await w.close();
  }
});

test('FIXED L1: a lock keeps the transfer the wallet has to send again, and it goes out again without a new signature', async () => {
  const w = await wallet({ submit: { attempts: 1, retryMs: 0 } });
  try {
    const c = await call(w.port, 'POST', '/api/send/check', w.h, { to: STRANGER, amount: '5' });
    w.node.dropReplies = 1;
    const lost = await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: c.body.checkId });
    assert.match(String(lost.body.error), /did not answer clearly/);
    const firstTxid = /id is ([0-9a-f]+)/.exec(String(lost.body.error))?.[1];
    assert.ok(firstTxid, String(lost.body.error));
    assert.equal((await call(w.port, 'POST', '/api/lock', w.h, {})).body.unlocked, false);
    assert.equal((await call(w.port, 'POST', '/api/unlock', w.h, { password: PASSWORD })).body.unlocked, true);
    const posts = w.node.posts;
    // Pressing Send now on the same check again after the unlock sends the kept bytes.
    const again = await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: c.body.checkId });
    assert.equal(again.status, 200, String(again.body.error));
    assert.equal(w.node.posts, posts + 1);
    assert.equal(again.body.txid, firstTxid, 'the kept transfer was signed anew');
  } finally {
    await w.close();
  }
});

test('FIXED L2: a request on the line runs out there, the page says so once and asks again', async () => {
  for (const locked of [false, true]) {
    const w = await wallet({ locked });
    const holder = openTab(w.port, '#k=' + w.token);
    try {
      await until('the wallet page', () => holder.view() === (locked ? 'unlock' : 'main'));
      openTab(w.port, payHash({ expires: String(Math.floor(Date.now() / 1000) + 3) }));
      await until('the waiting line', () => lineShown(holder));
      await until('the line ran out', () => !lineShown(holder), 10000);
      assert.equal(holder.el('msg').textContent, LINE_RAN_OUT);
      openTab(w.port, payHash({ amount: '7' }));
      await until('the next line', () => lineShown(holder));
    } finally {
      await closeAll(w);
    }
  }
});

test('FIXED L2: two requests the wallet refuses after Look at it count like two put aside', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    for (const amount of ['3', '4']) {
      // A door note to an address that is not the vault: the reader takes it, the wallet refuses it.
      openTab(w.port, payHash({ to: STRANGER, amount }));
      await until('the waiting line', () => lineShown(holder));
      holder.press(holder.el('pay-look'));
      await until('the refusal', () => /would not count this payment|keeps sending/.test(holder.el('msg').textContent));
    }
    assert.equal(holder.el('msg').textContent, QUIET);
    const asked = asks(holder);
    await sleep(2500);
    assert.equal(asks(holder), asked, 'the page asked again');
  } finally {
    await closeAll(w);
  }
});

test('FIXED L3: a pay link in the tab with the key, then Lock while its check is at the node: no review opens over the unlock view (guard G14)', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    w.gate.open = false;
    holder.hashchange(payHash());
    await until('the check of the request at the node', () => w.gate.queue.length >= 1);
    holder.press(holder.el('lock'));
    await until('the unlock view', () => holder.view() === 'unlock');
    openGate(w);
    await sleep(3000);
    assert.equal(holder.view(), 'unlock', 'a review opened over the unlock view of a locked wallet');
  } finally {
    await closeAll(w);
  }
});

// Reader dr2, 2026-12-24.

const PAID = /^This payment request was already paid from this wallet\. Nothing was sent now\./;
const DECLINED = /^You turned this payment request down, so the wallet does not take it again\./;
const memoryOf = (w: Wallet) => `${w.file}.requests.json`;
const other = (over: Record<string, string>) => ({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', referer: 'https://evil.example/', ...over });

async function checkText(w: Wallet, text: string): Promise<Answer> {
  const q = Object.fromEntries(new URLSearchParams(text));
  return call(w.port, 'POST', '/api/send/check', w.h, { to: q.to, amount: q.amount, memo: q.memo, network: q.network, expires: q.expires });
}

async function payIt(w: Wallet, text: string): Promise<Answer> {
  const c = await checkText(w, text);
  assert.equal(c.status, 200, c.text);
  return call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: c.body.checkId });
}

test('FIXED WP1: a page of another site cannot load a file of the wallet, a pay link still opens its tab, and every answer keeps other sites out', async () => {
  const w = await wallet();
  try {
    for (const [path, dest] of [['/logo.jpg', 'image'], ['/pay-request.js', 'script'], ['/app.js', 'script'], ['/style.css', 'style'], ['/skin/icon.png', 'image'], ['/', 'empty']]) {
      for (const site of ['cross-site', 'same-site']) {
        assert.equal((await raw(w.port, 'GET', path, other({ 'sec-fetch-site': site, 'sec-fetch-dest': dest }))).status, 403, `${site} ${path}`);
      }
      assert.equal((await raw(w.port, 'GET', path, { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': dest })).status, 200, path);
    }
    // A frame is no top level page.
    assert.equal((await raw(w.port, 'GET', '/', other({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }))).status, 403);
    for (const site of ['cross-site', 'same-site', 'none']) {
      assert.equal((await raw(w.port, 'GET', '/', { 'sec-fetch-site': site, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' })).status, 200, site);
    }
    const answers = [
      await raw(w.port, 'GET', '/', {}),
      await raw(w.port, 'GET', '/logo.jpg', other({ 'sec-fetch-dest': 'image' })),
      await raw(w.port, 'GET', '/no-such-file', {}),
      await raw(w.port, 'GET', '/', { host: 'evil.example' }),
      await raw(w.port, 'GET', '//x', {}),
      await call(w.port, 'GET', '/api/state', w.h),
      await call(w.port, 'GET', '/api/state', {}),
      await offer(w.port, payText()),
      await stateOf(w.port, 1),
      await raw(w.port, 'POST', '/reopen', {}),
    ];
    for (const [i, r] of answers.entries()) assert.equal(r.headers?.['cross-origin-resource-policy'], 'same-origin', `answer ${i}`);
  } finally {
    await w.close();
  }
});

test('FIXED WP2: the line and the review say that the wallet cannot tell which page asks, and the Solana wallet stands in full below the amount', async () => {
  const html = readFileSync(join(UI, 'index.html'), 'utf8');
  const line = html.slice(html.indexOf('id="pay-ask"'), html.indexOf('id="pay-look"'));
  const web = html.slice(html.indexOf('id="r-web"'), html.indexOf('id="r-to"'));
  for (const part of [line, web]) {
    assert.match(part, /[Aa] web page asks for/);
    assert.match(part, /the wallet cannot tell which page\. Go on only if you asked for this yourself a moment ago\./);
  }
  assert.match(html, /id="r-amount"><\/dd><\/div>\s*<div><dt id="r-sol-t" hidden>Solana wallet that gets the tokens<\/dt>/);
  assert.match(html, /The tokens go to this Solana wallet\. It must be your own\./);
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    const thief = base58.encode(ed25519.getPublicKey(new Uint8Array(32).fill(2)));
    openTab(w.port, payHash({ memo: `lmeow-door:1:${thief}` }));
    await look(holder);
    const groups = (holder.el('r-sol').children as El[]).map((c) => c.textContent);
    assert.equal(groups.join(''), thief);
    assert.ok(groups.length > 7 && groups.slice(0, -1).every((g) => g.length === 4), groups.join(' '));
    assert.equal(holder.el('r-sol-t').hidden, false);
    assert.equal(holder.el('r-sol-d').hidden, false);
    // A send that is no door payment shows no Solana wallet.
    holder.press(holder.el('r-back'));
    handSend(holder);
    await until('the review of the hand send', () => atHandReview(holder));
    assert.equal(holder.el('r-sol-t').hidden, true);
    assert.equal(holder.el('r-sol').children.length, 0);
  } finally {
    await closeAll(w);
  }
});

test('FIXED WP2: a request the holder turned down does not come back, from the line or from the review, and its tab is told', async () => {
  for (const fromReview of [false, true]) {
    const w = await wallet();
    const holder = await holderAtMain(w);
    try {
      const hash = payHash();
      openTab(w.port, hash);
      await until('the waiting line', () => lineShown(holder));
      if (fromReview) await look(holder);
      holder.press(holder.el(fromReview ? 'r-back' : 'pay-aside'));
      await until('the memory', () => existsSync(memoryOf(w)));
      const again = openTab(w.port, hash);
      await until('the tab is told', () => DECLINED.test(again.el('msg').textContent));
      // The same request written another way is the same request.
      const q = new URLSearchParams(hash.slice(1));
      const turned = new URLSearchParams([...q].reverse().map(([k, v]) => [k, k === 'amount' ? '1002.00' : v])).toString();
      assert.equal((await offer(w.port, turned)).status, 410);
      await sleep(1500);
      assert.equal(lineShown(holder), false);
      // In the wallet's own tab the check refuses it.
      holder.hashchange(hash);
      await until('the wallet tab says so', () => DECLINED.test(holder.el('msg').textContent));
      assert.equal(holder.view(), 'main');
      // Another request is taken.
      openTab(w.port, payHash({ amount: '7' }));
      await look(holder);
    } finally {
      await closeAll(w);
    }
  }
});

test('FIXED WP3: a pay tab that asks late still learns that its request was taken', async () => {
  const w = await wallet();
  try {
    assert.equal((await offer(w.port, payText())).body.offer, 1);
    await next(w);
    for (let i = 0; i < 100; i++) {
      assert.equal((await offer(w.port, payText({ network: 'testnet' }))).status, 200);
      await next(w);
    }
    assert.equal((await stateOf(w.port, 1)).body.state, 'taken');
  } finally {
    await w.close();
  }
});

test('FIXED WP4: a paid request is not taken again, also after a restart, and the file next to the wallet holds no address, amount or note', async () => {
  const w = await wallet();
  try {
    const text = payText({ amount: '3' });
    const early = await checkText(w, text);
    assert.equal(early.status, 200);
    assert.equal(existsSync(memoryOf(w)), false, 'a check alone writes nothing');
    assert.equal((await payIt(w, text)).status, 200);
    const again = await offer(w.port, text);
    assert.equal(again.status, 410);
    assert.match(String(again.body.error), PAID);
    assert.match(String((await checkText(w, text)).body.error), PAID);
    // Putting a paid request aside does not change that it was paid.
    await call(w.port, 'POST', '/api/pay/aside', w.h, { request: text });
    assert.match(String((await offer(w.port, text)).body.error), PAID);
    // Two requests of the same amount made at different moments are two requests.
    const q = new URLSearchParams(text);
    q.set('expires', String(Number(q.get('expires')) - 1));
    assert.equal((await payIt(w, q.toString())).status, 200);
    assert.equal(w.node.received.length, 2);
    const kept = JSON.parse(readFileSync(memoryOf(w), 'utf8'));
    assert.deepEqual(Object.keys(kept), ['version', 'requests']);
    assert.equal(kept.requests.length, 2);
    for (const e of kept.requests) {
      assert.deepEqual(Object.keys(e), ['id', 'expires', 'outcome']);
      assert.match(e.id, /^[0-9a-f]{64}$/);
      assert.equal(e.outcome, 'paid');
    }
    // A second start of the wallet on the same file.
    const ui = await startUiServer({ params, walletFile: w.file, nodeUrl: w.gate.url, port: 0, scrypt: FAST, doorVault: VAULT });
    try {
      const r = await offer(ui.port, text);
      assert.equal(r.status, 410);
      assert.match(String(r.body.error), PAID);
    } finally {
      await ui.close();
    }
  } finally {
    await w.close();
  }
});

test('FIXED WP4: a tab with a paid request is told, and a copy that waited in the program is dropped', async () => {
  const w = await wallet();
  const clock = new Clock();
  const holder = await holderAtMain(w, clock);
  try {
    const hash = payHash();
    openTab(w.port, hash);
    await look(holder);
    const second = openTab(w.port, hash);
    await until('the second tab waits', () => second.el('pay-wait').textContent === WAITING);
    clock.advance(1500);
    assert.equal(holder.press(holder.el('r-send')), true);
    await until('sent', () => holder.view() === 'sent');
    await until('the second tab is told', () => PAID.test(second.el('msg').textContent));
    holder.press(holder.el('sent-ok'));
    await until('the main view', () => holder.view() === 'main');
    await sleep(1500);
    assert.equal(lineShown(holder), false);
    assert.equal(w.node.received.length, 1);
  } finally {
    await closeAll(w);
  }
});

test('FIXED WP4: a send with no clear answer is remembered, a send the node clearly refused can be tried again, and entries go when their time is over', async () => {
  let skew = 0;
  const w = await wallet({ submit: { attempts: 1, retryMs: 0 }, clock: () => Date.now() + skew });
  try {
    const lost = payText({ amount: '3' });
    const c = await checkText(w, lost);
    w.node.dropReplies = 1;
    assert.match(String((await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: c.body.checkId })).body.error), /did not answer clearly/);
    assert.match(String((await offer(w.port, lost)).body.error), /^This payment request was already sent from this wallet, and the wallet does not know yet if it arrived\./);
    // The same press again sends the kept bytes, and now it is paid.
    assert.equal((await call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: c.body.checkId })).status, 200);
    assert.match(String((await offer(w.port, lost)).body.error), PAID);
    // The node cannot be read at Send now: nothing was sent, so the request stays good.
    const text = payText({ amount: '4' });
    const d = await checkText(w, text);
    w.gate.open = false;
    const pending = call(w.port, 'POST', '/api/send/confirm', w.h, { checkId: d.body.checkId });
    await until('Send now reads the node', () => w.gate.queue.length >= 1);
    // The same request again while it is on its way.
    assert.equal((await offer(w.port, text)).status, 410);
    w.gate.open = true;
    for (const q of w.gate.queue.splice(0)) q.fail();
    assert.equal((await pending).status, 400);
    assert.equal((await payIt(w, text)).status, 200);
    skew = 901_000;
    assert.equal((await payIt(w, payText({ amount: '5', expires: String(Math.floor((Date.now() + skew) / 1000) + 900) }))).status, 200);
    assert.equal(JSON.parse(readFileSync(memoryOf(w), 'utf8')).requests.length, 1);
  } finally {
    await w.close();
  }
});

test('FIXED WP4: a damaged memory file does not stop the wallet', async () => {
  const w = await wallet();
  try {
    for (const bad of ['', '{', 'null', '[]', '{"version":1,"requests":[null,{"id":"x"},{"id":"' + 'a'.repeat(64) + '","expires":"1","outcome":"paid"}]}']) {
      writeFileSync(memoryOf(w), bad);
      const ui = await startUiServer({ params, walletFile: w.file, nodeUrl: w.gate.url, port: 0, scrypt: FAST, doorVault: VAULT });
      try {
        assert.equal((await offer(ui.port, payText())).status, 200, bad);
      } finally {
        await ui.close();
      }
    }
  } finally {
    await w.close();
  }
});

test('FIXED dr2 small 1: a pay link that comes before the first state answer opens its review', async () => {
  const w = await wallet();
  try {
    const holder = openTab(w.port, '#k=' + w.token);
    // The first answer about the wallet has not come yet.
    holder.hashchange(payHash());
    await until('the review', () => holder.view() === 'review');
    assert.equal(holder.el('r-to').textContent, VAULT);
    assert.ok(!holder.sent.some((s) => s.path === PAY_OFFER_PATH));
  } finally {
    await closeAll(w);
  }
});

test('FIXED dr2 small 1: a pay link in a tab whose key is of an earlier start goes to the wallet the way without a key', async () => {
  const w = await wallet();
  try {
    const stale = openTab(w.port, '#k=old-key');
    stale.hashchange(payHash());
    await until('the tab waits', () => stale.el('pay-wait').textContent === WAITING);
    assert.equal(stale.view(), 'nokey');
    const holder = await holderAtMain(w);
    await look(holder);
    assert.equal(holder.el('r-to').textContent, VAULT);
  } finally {
    await closeAll(w);
  }
});

test('FIXED dr2 small 2: a pay link that comes while another request is open is named, and the open one stays', async () => {
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    openTab(w.port, payHash());
    await look(holder);
    holder.hashchange(payHash({ amount: '7' }));
    assert.match(holder.el('msg').textContent, /^Another payment request came while one is open\. The wallet did not take the new one\./);
    assert.equal(holder.el('r-amount').textContent, '1,002 LMEOW');
    assert.equal(holder.view(), 'review');
  } finally {
    await closeAll(w);
  }
});

test('FIXED dr2 small 3: the Sent screen names the fee that was paid', async () => {
  assert.match(readFileSync(join(UI, 'index.html'), 'utf8'), /<dt>Fee paid<\/dt><dd id="sent-fee">/);
  const w = await wallet();
  const holder = await holderAtMain(w);
  try {
    handSend(holder);
    await until('the review of the hand send', () => atHandReview(holder));
    holder.press(holder.el('r-send'));
    await until('sent', () => holder.view() === 'sent');
    assert.match(holder.el('sent-fee').textContent, /^\d[\d,.]* LMEOW$/);
    const paid = (w.node.received[0] as { fee: bigint }).fee;
    const [a, b = ''] = holder.el('sent-fee').textContent.replace(' LMEOW', '').replace(/,/g, '').split('.');
    assert.equal(BigInt(a) * COIN + BigInt(b.padEnd(8, '0')), paid);
  } finally {
    await closeAll(w);
  }
});

// 7. Nothing of the old channel, no new randomness.

test('the wallet has no channel between pages, no Math.random and the page makes no random numbers', () => {
  const dir = import.meta.dirname;
  const files = [
    ...readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => join(dir, f)),
    ...readdirSync(UI).filter((f) => f.endsWith('.js') || f.endsWith('.html')).map((f) => join(UI, f)),
  ];
  assert.ok(files.length > 10);
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    // This file names the words it looks for, so it is read without its own last test.
    const body = f.endsWith('pay-tabs.test.ts') ? text.slice(0, text.indexOf('// 7. Nothing of the old channel')) : text;
    assert.doesNotMatch(body, /Broadcast\u0043hannel/, f);
    assert.doesNotMatch(body, /Math\.rand\u006fm/, f);
  }
  const app = readFileSync(join(UI, 'app.js'), 'utf8');
  assert.doesNotMatch(app, /random/i);
  assert.doesNotMatch(app, /'lmeow-wallet'/);
});
