// Guards for the wallet's memory of pay requests (docs/SPEC.md 13.8), after reader dr3 of 2026-12-24.
// Server level only, on regtest, with a throwaway wallet file and the pretend node.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, createServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import { COIN, encodeAddress, getParams } from '../core/index.ts';
import { startFakeNode } from './fake-node.ts';
import type { FakeNode } from './fake-node.ts';
import { encryptKeystore, writeKeystore } from './keystore.ts';
import { PayMemory, payTextId } from './pay-memory.ts';
import { PAY_OFFER_PATH, startUiServer } from './server.ts';

const params = getParams('regtest');
const PHRASE = Array(23).fill('abandon').join(' ') + ' art';
const FAST = { N: 1 << 12, r: 8, p: 1 };
const PASSWORD = 'correct horse 9';
const VAULT = encodeAddress(params, new Uint8Array(32).fill(9));
const STRANGER = encodeAddress(params, new Uint8Array(32).fill(7));
const MEMO = `lmeow-door:1:${base58.encode(ed25519.getPublicKey(new Uint8Array(32).fill(1)))}`;
const agent = new Agent({ keepAlive: true, maxSockets: 16 });
const PAID = /^This payment request was already paid from this wallet\. Nothing was sent now\./;
const OPEN = /^This payment request was already sent from this wallet, and the wallet does not know yet if it arrived\./;
const NOT_KEPT =
  'The wallet cannot write its file next to the wallet file, so it cannot keep track of this payment. Nothing was signed and nothing was sent. Check the folder of the wallet file, the space on the disk and your rights to write there. Then go back to the door page and press the button again.';

type Answer = { status: number; body: Record<string, unknown>; text: string };

function call(port: number, method: string, path: string, headers: Record<string, string>, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, agent, headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text.startsWith('{') ? JSON.parse(text) : {}, text }));
    });
    req.setTimeout(30_000, () => req.destroy(new Error('no answer in 30 s')));
    req.on('error', reject);
    req.end(body);
  });
}

// Stands between the wallet and the pretend node. A test can rewrite the answer to GET /account and
// script the answers to POST /tx. pass: the node still gets the transfer before the scripted answer goes back.
interface Middle {
  url: string;
  account: ((b: Record<string, unknown>) => Record<string, unknown>) | null;
  tx: { status: number; body: unknown; pass: boolean }[];
  posts: number;
  close(): Promise<void>;
}
async function startMiddle(target: string): Promise<Middle> {
  const m: Middle = { url: '', account: null, tx: [], posts: 0, close: async () => {} };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const isTx = req.method === 'POST' && req.url === '/tx';
    if (isTx) m.posts++;
    const said = isTx ? m.tx.shift() : undefined;
    const reply = (status: number, text: string) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(text);
    };
    if (said && !said.pass) return reply(said.status, JSON.stringify(said.body));
    const up = request(target + (req.url ?? '/'), { method: req.method, headers: { 'content-type': 'application/json' }, agent: false }, (u) => {
      let text = '';
      u.on('data', (c) => (text += c));
      u.on('end', () => {
        if (said) return reply(said.status, JSON.stringify(said.body));
        if (m.account && (req.url ?? '').startsWith('/account/')) text = JSON.stringify(m.account(JSON.parse(text)));
        reply(u.statusCode ?? 502, text);
      });
    });
    up.on('error', () => res.destroy());
    up.end(chunks.length ? Buffer.concat(chunks) : undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  m.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  m.close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return m;
}

interface Ui { port: number; h: Record<string, string>; close(): Promise<void> }
interface Home { memory: string; tmp: string; dir: string; node: FakeNode; middle: Middle; start(): Promise<Ui> }
const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const f of cleanups.reverse()) await f();
  agent.destroy();
});

async function home(): Promise<Home> {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-dr3-fix-'));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'w.json');
  writeKeystore(file, encryptKeystore(params, PHRASE, PASSWORD, FAST));
  const node = await startFakeNode(params, 100_000n * COIN, 0);
  cleanups.push(node.close);
  const middle = await startMiddle(node.url);
  cleanups.push(middle.close);
  const memory = `${file}.requests.json`;
  const start = async (): Promise<Ui> => {
    const ui = await startUiServer({ params, walletFile: file, nodeUrl: middle.url, port: 0, scrypt: FAST, doorVault: VAULT, submit: { attempts: 2, retryMs: 0 } });
    cleanups.push(ui.close);
    const h = { 'x-wallet-token': ui.token };
    assert.equal((await call(ui.port, 'POST', '/api/unlock', h, JSON.stringify({ password: PASSWORD }))).body.unlocked, true);
    return { port: ui.port, h, close: ui.close };
  };
  return { memory, tmp: `${memory}.${process.pid}.tmp`, dir, node, middle, start };
}

const payText = (amount: string): string =>
  new URLSearchParams({ pay: '1', network: 'regtest', to: VAULT, amount, memo: MEMO, expires: String(Math.floor(Date.now() / 1000) + 900) }).toString();
const offer = (u: Ui, text: string) =>
  call(u.port, 'POST', PAY_OFFER_PATH, { origin: `http://127.0.0.1:${u.port}`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'content-type': 'text/plain' }, text);
function check(u: Ui, text: string): Promise<Answer> {
  const { pay: _pay, ...q } = Object.fromEntries(new URLSearchParams(text));
  return call(u.port, 'POST', '/api/send/check', u.h, JSON.stringify(q));
}
const confirm = (u: Ui, c: Answer) => call(u.port, 'POST', '/api/send/confirm', u.h, JSON.stringify({ checkId: c.body.checkId }));
async function pay(u: Ui, text: string): Promise<Answer> {
  const c = await check(u, text);
  assert.equal(c.status, 200, c.text);
  return confirm(u, c);
}
const words = (hm: Home): string[] => JSON.parse(readFileSync(hm.memory, 'utf8')).requests.map((e: { outcome: string }) => e.outcome);

test('FIXED DR3-1: a pay link is not paid when the wallet cannot write the open entry, the holder reads why, and a send typed by hand goes out', async () => {
  const hm = await home();
  const u = await hm.start();
  // Something that is no file stands where the memory belongs.
  mkdirSync(hm.memory);
  const text = payText('3');
  const r = await pay(u, text);
  assert.equal(r.status, 400, r.text);
  assert.equal(r.body.error, NOT_KEPT);
  assert.equal(hm.middle.posts, 0);
  const byHand = await call(u.port, 'POST', '/api/send/check', u.h, JSON.stringify({ to: STRANGER, amount: '2' }));
  assert.equal((await confirm(u, byHand)).status, 200);
  assert.equal(hm.middle.posts, 1);
  // The refusal left nothing behind. With the folder in order the same request is paid.
  rmSync(hm.memory, { recursive: true });
  assert.equal((await offer(u, text)).status, 200);
  assert.equal((await pay(u, text)).status, 200);
  // Now the file can be read and the write itself fails.
  mkdirSync(hm.tmp);
  const second = payText('4');
  assert.equal((await pay(u, second)).body.error, NOT_KEPT);
  assert.equal(hm.middle.posts, 2);
  assert.deepEqual(words(hm), ['paid']);
  rmSync(hm.tmp, { recursive: true });
  assert.equal((await pay(u, second)).status, 200);
  assert.deepEqual(readdirSync(hm.dir).filter((f) => f.endsWith('.tmp')), []);
});

test('FIXED DR3-1: when only the write of paid fails, the answer is still Sent, and the open entry refuses the request after a restart', async () => {
  const hm = await home();
  const u = await hm.start();
  hm.node.beforeSubmit = () => mkdirSync(hm.tmp);
  const text = payText('3');
  const r = await pay(u, text);
  assert.equal(r.status, 200, r.text);
  assert.match(String(r.body.txid), /^[0-9a-f]{64}$/);
  assert.deepEqual(words(hm), ['open']);
  assert.match(String((await offer(u, text)).body.error), PAID);
  await u.close();
  const again = await hm.start();
  assert.match(String((await offer(again, text)).body.error), OPEN);
  assert.match(String((await check(again, text)).body.error), OPEN);
  assert.equal(hm.node.received.length, 1);
});

test('FIXED DR3-2: an unexpected error before anything was posted takes the open entry away', async () => {
  const hm = await home();
  const u = await hm.start();
  const text = payText('5');
  const c = await check(u, text);
  // A nonce the wallet cannot encode. Signing throws an error that is no input error and no node error.
  hm.middle.account = (b) => ({ ...b, pendingNonce: '18446744073709551616' });
  const r = await confirm(u, c);
  hm.middle.account = null;
  assert.equal(r.status, 500, r.text);
  assert.match(String(r.body.error), /Nothing was sent\./);
  assert.equal(hm.middle.posts, 0);
  assert.deepEqual(words(hm), []);
  assert.equal((await offer(u, text)).status, 200);
  assert.equal((await pay(u, text)).status, 200);
});

test('FIXED DR3-2: when the file cannot be written at that moment either, the program still knows that nothing went out', async () => {
  const hm = await home();
  const u = await hm.start();
  const text = payText('5');
  const c = await check(u, text);
  hm.middle.account = (b) => {
    mkdirSync(hm.tmp, { recursive: true });
    return { ...b, pendingNonce: '18446744073709551616' };
  };
  assert.equal((await confirm(u, c)).status, 500);
  hm.middle.account = null;
  assert.deepEqual(words(hm), ['open']);
  assert.equal((await offer(u, text)).status, 200);
  rmSync(hm.tmp, { recursive: true });
  assert.equal((await pay(u, text)).status, 200);
  assert.deepEqual(words(hm), ['paid']);
});

test('FIXED DR3-2: a clear refusal frees the request, an answer that leaves it open keeps it, also when a later try is refused', async () => {
  const hm = await home();
  const u = await hm.start();
  const refusal = { status: 400, body: { error: 'fee too low', code: 'low-fee' }, pass: false };
  const refused = payText('5');
  hm.middle.tx = [refusal];
  assert.equal((await pay(u, refused)).body.error, 'fee too low');
  assert.deepEqual(words(hm), []);
  assert.equal((await offer(u, refused)).status, 200);
  // The node took the bytes and broke before it could say so. The next try is refused.
  const broke = { status: 500, body: { error: 'internal error', code: 'internal' }, pass: true };
  const taken = payText('6');
  hm.middle.tx = [broke, refusal];
  assert.equal((await pay(u, taken)).status, 400);
  assert.equal(hm.node.received.length, 1);
  assert.deepEqual(words(hm), ['open']);
  assert.match(String((await check(u, taken)).body.error), OPEN);
  // The same with no clear answer at all: the wallet keeps the signed bytes and says that they may have gone out.
  const lost = payText('7');
  hm.middle.tx = [broke, broke];
  assert.equal((await pay(u, lost)).body.unclear, true);
  assert.deepEqual(words(hm), ['open', 'open']);
});

test('FIXED DR3-4: two wallet programs on one wallet file know and keep what the other one paid', async () => {
  const hm = await home();
  const a = await hm.start();
  const b = await hm.start();
  const r1 = payText('6');
  const r2 = payText('7');
  const early = await check(b, r1);
  assert.equal(early.status, 200);
  assert.equal((await offer(b, r1)).status, 200);
  assert.equal((await pay(a, r1)).status, 200);
  // The copy that waits in the second program is dropped, and the check it made before is worth nothing.
  assert.equal((await call(b.port, 'GET', '/api/pay/next', b.h)).body.request, null);
  assert.match(String((await confirm(b, early)).body.error), PAID);
  assert.match(String((await offer(b, r1)).body.error), PAID);
  assert.match(String((await check(b, r1)).body.error), PAID);
  assert.equal((await pay(b, r2)).status, 200);
  assert.deepEqual(words(hm), ['paid', 'paid']);
  assert.match(String((await offer(a, r2)).body.error), PAID);
  await a.close();
  await b.close();
  const c = await hm.start();
  for (const r of [r1, r2]) assert.match(String((await offer(c, r)).body.error), PAID);
  assert.equal(hm.node.received.length, 2);
});

test('FIXED DR3-4: of two entries for one request the stronger one wins, and a write puts back what another program lost', async () => {
  const hm = await home();
  const now = Math.floor(Date.now() / 1000);
  const [x, y, z] = ['1', '2', '3'].map((n) => payTextId(payText(n))!);
  const put = (list: [{ id: string }, string][]) =>
    writeFileSync(hm.memory, JSON.stringify({ version: 1, requests: list.map(([r, outcome]) => ({ id: r.id, expires: now + 900, outcome })) }));
  const m = new PayMemory(hm.memory, () => now);
  m.set(x.id, now + 900, 'paid');
  assert.equal(m.open(y.id, now + 900), null);
  put([[x, 'open'], [y, 'declined']]);
  assert.equal(m.outcome(x.id), 'paid');
  assert.equal(m.outcome(y.id), 'open');
  put([[y, 'paid']]);
  assert.equal(m.outcome(y.id), 'paid');
  assert.equal(m.open(y.id, now + 900), 'paid');
  m.set(z.id, now + 900, 'declined');
  const kept = Object.fromEntries(JSON.parse(readFileSync(hm.memory, 'utf8')).requests.map((e: { id: string; outcome: string }) => [e.id, e.outcome]));
  assert.deepEqual(kept, { [x.id]: 'paid', [y.id]: 'paid', [z.id]: 'declined' });
  // A send that did not go out takes away only an open entry.
  m.forget(y.id);
  assert.equal(new PayMemory(hm.memory, () => now).outcome(y.id), 'paid');
  // A file that is gone or damaged while the wallet runs takes nothing out of its memory.
  writeFileSync(hm.memory, '{"version":1,"requ');
  assert.equal(m.outcome(y.id), 'paid');
  rmSync(hm.memory);
  assert.equal(m.outcome(z.id), 'declined');
});
