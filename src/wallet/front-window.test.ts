// A second start opens the window itself, because Windows puts a window in front only for the program the click led to.
// The running wallet writes the opening file for it (REOPEN_HEADER with 2 in server.ts).
// Every folder is a temp folder, every port is a free one, and no window opens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import { COIN, encodeAddress, getParams } from '../core/index.ts';
import * as desktop from './desktop.ts';
import type { DesktopOptions, MacWindow, Screen } from './desktop.ts';
import { startFakeNode } from './fake-node.ts';
import { encryptKeystore, writeKeystore } from './keystore.ts';
import * as proofs from './proof.ts';
import { REOPEN_GAP_MS, REOPEN_HEADER, REOPEN_PATH, UI_PORT, startUiServer } from './server.ts';
import type { UiOptions } from './server.ts';

const params = getParams('regtest');
const PHRASE = Array(23).fill('abandon').join(' ') + ' art';
const PASSWORD = 'correct horse 9';
const VAULT = encodeAddress(params, new Uint8Array(32).fill(9));
const MEMO = `lmeow-door:1:${base58.encode(ed25519.getPublicKey(new Uint8Array(32).fill(1)))}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function payText(): string {
  return new URLSearchParams({ pay: '1', network: 'regtest', to: VAULT, amount: '1002', memo: MEMO, expires: String(Math.floor(Date.now() / 1000) + 900) }).toString();
}

async function until<T>(what: string, f: () => T | Promise<T>, ms = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out: ' + what);
    await sleep(25);
  }
}

async function withHome(f: (home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'lmeow-front-'));
  const log = console.log;
  console.log = () => {};
  try {
    await f(home);
  } finally {
    console.log = log;
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

// A screen that writes down what it was asked to show, and the address in each page file at that moment.
function fakeScreen(where: 'window' | 'browser' | 'nowhere' = 'window') {
  const s = { pages: [] as string[], urls: [] as URL[], browsers: [] as string[], notices: [] as string[] };
  const screen: Screen = {
    page: (f) => {
      s.pages.push(f);
      s.urls.push(new URL(/url=([^"]+)"/.exec(readFileSync(f, 'utf8'))![1]));
      return where;
    },
    browser: (f) => void s.browsers.push(f),
    notice: (t) => void s.notices.push(t),
  };
  return { ...s, screen };
}

const keyOf = (u: URL) => u.hash.slice('#k='.length);
const options = (home: string, port: number, screen: Screen, more: Partial<DesktopOptions> = {}): DesktopOptions =>
  ({ params, walletFile: join(home, 'w.json'), nodeUrl: 'http://127.0.0.1:1', home, open: true, windowWaitMs: 60_000, doorVault: VAULT, build: 2, port, screen, ...more });

// The running wallet, on a free port.
async function wallet(home: string, more: Partial<DesktopOptions> = {}) {
  const s = fakeScreen();
  const d = (await desktop.startDesktop(options(home, 0, s.screen, more)))!;
  const port = Number(s.urls[0].port);
  assert.notEqual(port, UI_PORT);
  return { ...s, d, port };
}

// A second start in this process. The port is taken, so it never becomes the wallet.
async function second(home: string, port: number, more: Partial<DesktopOptions> = {}, s = fakeScreen()) {
  assert.equal(await desktop.runDesktop(options(home, port, s.screen, more)), false);
  return s;
}

const NONE = { pages: [], browsers: [], notices: [] };
const did = (s: { pages: string[]; browsers: string[]; notices: string[] }) => ({ pages: s.pages, browsers: s.browsers, notices: s.notices });

// The wallet's own server with counters behind it. values holds what each /reopen question said.
async function server(home: string, more: Partial<UiOptions> = {}) {
  const got = { shows: 0, files: 0, values: [] as unknown[] };
  const secret = proofs.makeSecret();
  proofs.writeSecret(home, secret);
  const ui = await startUiServer({ params, walletFile: join(home, 'w.json'), nodeUrl: 'http://127.0.0.1:1', port: 0, build: 2, secret, onReopen: () => got.shows++, onOpenFile: () => got.files++, ...more });
  ui.server.on('request', (req) => { if (req.url === REOPEN_PATH) got.values.push(req.headers[REOPEN_HEADER]); });
  return { got, secret, ui, port: ui.port };
}

// One question to /reopen as a program asks it, with a proof. The test may bend each part.
async function reopen(port: number, secret: Buffer, value: string, bend: { method?: string; headers?: Record<string, string>; without?: string; signed?: string } = {}) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const call = (method: string, path: string, headers: Record<string, string>) => new Promise<{ status: number; body: any; proof: unknown; text: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, agent, headers: { ...(method === 'POST' ? { 'content-length': '0' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null, proof: res.headers[proofs.PROOF_HEADER], text }));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    const q = { port, route: REOPEN_PATH, value: bend.signed ?? value, asker: proofs.freshNumber(), answerer: (await call('GET', '/hello', { 'x-lmeow-program': '1' })).body.nonce };
    const headers: Record<string, string> = { [REOPEN_HEADER]: value, [proofs.PROOF_HEADER]: `${q.asker}.${proofs.askProof(secret, q)}`, ...bend.headers };
    if (bend.without) delete headers[bend.without];
    const a = await call(bend.method ?? 'POST', REOPEN_PATH, headers);
    return { status: a.status, body: a.body, right: proofs.sameProof(a.proof, proofs.answerProof(secret, q, a.text)) };
  } finally {
    agent.destroy();
  }
}

// The page's own scripts with a small pretend page, on the real wallet program.
function openTab(port: number, key: string) {
  const els = new Map<string, any>();
  const make = (id: string): any => ({
    id, hidden: true, textContent: '', disabled: false, children: [] as unknown[], dataset: {}, parentElement: { dataset: {} }, on: {} as Record<string, (e: unknown) => void>,
    addEventListener(t: string, f: (e: unknown) => void) { this.on[t] = f; },
    querySelector: () => make('part'), querySelectorAll: () => [], contains: () => false, replaceChildren(...c: unknown[]) { this.children = c; }, append() {}, reset() {}, focus() {},
  });
  const el = (id: string) => els.get(id) ?? els.set(id, make(id)).get(id);
  const timers = new Set<NodeJS.Timeout>();
  const cut = new AbortController();
  const document = { getElementById: el, body: { dataset: {} as Record<string, string> }, title: '', visibilityState: 'visible', hasFocus: () => true, querySelectorAll: () => [], createElement: () => make('new'), addEventListener() {} };
  const ctx: Record<string, unknown> = {
    document, location: { hash: '#k=' + key, pathname: '/' }, history: { replaceState() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    addEventListener() {}, scrollTo() {}, close() {}, URLSearchParams, console, Date, navigator: {},
    setInterval: (f: () => void, ms: number) => { const t = setInterval(f, ms); timers.add(t); return t; },
    setTimeout: (f: () => void, ms: number) => { const t = setTimeout(f, ms); timers.add(t); return t; },
    clearTimeout,
    FormData: class { entries() { return [['password', PASSWORD]][Symbol.iterator](); } },
    fetch: (path: string, init: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, signal: cut.signal }),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['pay-request.js', 'app.js']) vm.runInContext(readFileSync(join(import.meta.dirname, 'ui', f), 'utf8'), ctx);
  const fire = (id: string, type: string) => el(id).on[type]({ target: el(id), currentTarget: el(id), preventDefault() {} });
  return { el, fire, view: () => document.body.dataset.view, close: () => { for (const t of timers) clearTimeout(t); cut.abort(); } };
}

// Holds a connection open the way the wallet page does while it is shown.
function holdPage(port: number, key: string): Promise<() => void> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/alive', agent: false, headers: { 'x-wallet-token': key } }, (res) => {
      res.on('error', () => {});
      res.resume();
      assert.equal(res.statusCode, 200);
      resolve(() => req.destroy());
    });
    req.on('error', reject);
    req.end();
  });
}

test('a second start opens the one new window itself, from the opening file in the home, and its page gets the wallet', () => withHome(async (home) => {
  for (const build of [2, 3]) {
    const w = await wallet(home, { build });
    const first = await holdPage(w.port, keyOf(w.urls[0]));
    const s = await second(home, w.port);
    const tab = openTab(w.port, keyOf(s.urls[0]));
    try {
      assert.deepEqual(did(s), { ...NONE, pages: [join(home, desktop.OPEN_FILE)] });
      assert.equal(s.urls[0].href, w.urls[0].href, 'the file leads to the running wallet');
      assert.equal(w.pages.length, 1, 'the running wallet opened a window too');
      await until('the first view', () => tab.view() === 'start');
      await until('the file is gone', () => !existsSync(s.pages[0]));
      assert.deepEqual([w.pages.length, w.browsers, w.notices], [1, [], []]);
    } finally {
      tab.close();
      first();
      await w.d.close();
    }
  }
}));

test('with a pay link the page that the second start opened shows the offer for review', () => withHome(async (home) => {
  writeKeystore(join(home, 'w.json'), encryptKeystore(params, PHRASE, PASSWORD, { N: 1 << 12, r: 8, p: 1 }));
  const node = await startFakeNode(params, 2000n * COIN, 0);
  const w = await wallet(home, { nodeUrl: node.url });
  const s = await second(home, w.port, { payOffer: payText() });
  // The offer waits for the page of each window that was asked for.
  const first = await holdPage(w.port, keyOf(w.urls[0]));
  const tab = openTab(w.port, keyOf(s.urls[0]));
  try {
    assert.deepEqual(did(s), { ...NONE, pages: [join(home, desktop.OPEN_FILE)] });
    assert.equal(w.pages.length, 1);
    await until('the waiting line', () => tab.view() === 'unlock' && tab.el('pay-ask').hidden === false);
    tab.fire('f-unlock', 'submit');
    await until('the main view', () => tab.view() === 'main');
    tab.fire('pay-look', 'click');
    await until('the review', () => tab.view() === 'review');
    assert.equal(tab.el('r-to').textContent, VAULT);
    assert.equal(tab.el('r-amount').textContent, '1,002 LMEOW');
    assert.equal(node.posts, 0, 'a link sent something');
  } finally {
    tab.close();
    first();
    await w.d.close();
    await node.close();
  }
}));

test('of two second starts inside the gap only the first opens a window, when a page came for its file', () => withHome(async (home) => {
  const w = await wallet(home);
  const first = await holdPage(w.port, keyOf(w.urls[0]));
  const one = await second(home, w.port);
  // The window of the first comes up. Its page takes the key, and the file goes.
  const tab = openTab(w.port, keyOf(one.urls[0]));
  try {
    assert.equal(one.pages.length, 1);
    const two = await second(home, w.port, { settleMs: 20_000 });
    assert.deepEqual(did(two), NONE);
    assert.equal(existsSync(one.pages[0]), false, 'the second ended before a page came for the file');
    assert.equal(w.pages.length, 1);
    await sleep(REOPEN_GAP_MS);
    assert.equal((await second(home, w.port)).pages.length, 1, 'after the gap a start opens a window again');
  } finally {
    tab.close();
    first();
    await w.d.close();
  }
}));

test('a second start inside the gap opens the file itself when nobody came for it, as after a lost answer', () => withHome(async (home) => {
  const w = await wallet(home);
  try {
    // The wallet wrote the file and began the gap, and the one who asked opened nothing.
    assert.equal(await desktop.askOpenFile(w.port, 1500, proofs.readSecret(home)), true);
    const file = join(home, desktop.OPEN_FILE);
    assert.ok(existsSync(file));
    const began = Date.now();
    const s = await second(home, w.port, { settleMs: 400 });
    assert.ok(Date.now() - began >= 350, 'it did not wait for a page first');
    assert.deepEqual(did(s), { ...NONE, pages: [file] });
    assert.equal(s.urls[0].href, w.urls[0].href, 'the file leads to the running wallet');
    assert.equal(w.pages.length, 1, 'the running wallet opened a window');
  } finally {
    await w.d.close();
  }
}));

test('a file that went away between the answer and the look is asked for once more after the gap', () => withHome(async (home) => {
  // The stand-in says that it wrote the file, as the wallet does. The first time no file is there, which is what a
  // file that was dropped at once looks like to the one who asked. The second time the file is there.
  let asked = 0;
  let at = 0;
  const file = join(home, desktop.OPEN_FILE);
  const { got, ui, port } = await server(home, { onOpenFile: () => { if (++asked === 2) desktop.writeOpenFile(home, `http://127.0.0.1:${at}/#k=abc`); } });
  at = port;
  try {
    const s = await second(home, port);
    assert.deepEqual(got.values, ['2', '2']);
    assert.deepEqual(did(s), { ...NONE, pages: [file] });
    assert.equal(got.shows, 0, 'the running wallet was asked to open a window itself');
  } finally {
    await ui.close();
  }
}));

test('only a program with a proof can ask with 2, no other value counts, and 1 is as it was', () => withHome(async (home) => {
  let now = 1_000_000;
  const { got, secret, ui, port } = await server(home, { clock: () => now });
  try {
    const pages: Record<string, string>[] = [{ origin: `http://127.0.0.1:${port}` }, { origin: 'https://example.com' }, { 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'cross-site' }, { host: 'evil.example' }];
    for (const headers of pages) {
      assert.equal((await reopen(port, secret, '2', { headers })).status, 403, JSON.stringify(headers));
    }
    assert.equal((await reopen(port, secret, '2', { without: REOPEN_HEADER })).status, 403, 'no program header');
    assert.equal((await reopen(port, secret, '2', { without: proofs.PROOF_HEADER })).status, 403, 'no proof');
    assert.equal((await reopen(port, proofs.makeSecret(), '2')).status, 403, 'another secret');
    assert.equal((await reopen(port, secret, '2', { signed: '1' })).status, 403, 'the proof of the other value');
    assert.equal((await reopen(port, secret, '1', { signed: '2' })).status, 403, 'and the other way round');
    for (const method of ['GET', 'PUT']) assert.equal((await reopen(port, secret, '2', { method })).status, 404, method);
    for (const value of ['0', '3', '22', '', '12', '1, 2']) assert.equal((await reopen(port, secret, value)).status, 403, `the value "${value}"`);
    assert.deepEqual([got.shows, got.files], [0, 0]);

    // None of those started the gap. The two values share it.
    assert.deepEqual(await reopen(port, secret, '2'), { status: 200, body: { wallet: 'lmeow', file: true }, right: true });
    assert.deepEqual(await reopen(port, secret, '2'), { status: 200, body: { wallet: 'lmeow', file: false }, right: true });
    assert.deepEqual(await reopen(port, secret, '1'), { status: 200, body: { wallet: 'lmeow' }, right: true });
    assert.deepEqual([got.shows, got.files], [0, 1]);
    now += REOPEN_GAP_MS;
    assert.deepEqual(await reopen(port, secret, '1'), { status: 200, body: { wallet: 'lmeow' }, right: true });
    assert.deepEqual(await reopen(port, secret, '2'), { status: 200, body: { wallet: 'lmeow', file: false }, right: true });
    assert.deepEqual([got.shows, got.files], [1, 1]);
  } finally {
    await ui.close();
  }
}));

test('a wallet that opens no window answers 404 to both values', () => withHome(async (home) => {
  const s = fakeScreen();
  const lines: string[] = [];
  console.log = (t: string) => void lines.push(t);
  const d = (await desktop.startDesktop(options(home, 0, s.screen, { open: false })))!;
  try {
    const port = Number(/http:\/\/127\.0\.0\.1:(\d+)\//.exec(lines.join('\n'))![1]);
    for (const value of ['1', '2']) assert.equal((await reopen(port, proofs.readSecret(home)!, value)).status, 404, value);
    assert.deepEqual(did(s), NONE);
  } finally {
    await d.close();
  }
}));

test('on a Mac the second start asks with 1 only, and a wallet that runs there does not know 2', () => withHome(async (home) => {
  const mac: MacWindow = { live: 0, end() {}, wait() {} };
  const { got, ui, port } = await server(home);
  try {
    const s = fakeScreen();
    s.screen.mac = mac;
    await second(home, port, {}, s);
    assert.deepEqual(got, { shows: 1, files: 0, values: ['1'] });
    assert.deepEqual(did(s), NONE);
  } finally {
    await ui.close();
  }
  const s = fakeScreen();
  s.screen.mac = mac;
  const d = (await desktop.startDesktop(options(home, 0, s.screen)))!;
  try {
    const [port, secret] = [Number(s.urls[0].port), proofs.readSecret(home)!];
    assert.equal((await reopen(port, secret, '2')).status, 403);
    assert.equal(s.pages.length, 1);
    assert.equal((await reopen(port, secret, '1')).status, 200);
    assert.equal(s.pages.length, 2);
  } finally {
    await d.close();
  }
}));

test('a running wallet that does not know 2, or cannot write the file, is asked with 1', () => withHome(async (home) => {
  // The counter only says that the question with 1 reached the wallet. What the wallet then does is its own show(),
  // which other tests cover. With a full disk that ends in the notice that no window could be shown.
  // Without onOpenFile the server refuses every value but 1, with the same check and the same answer as build 4.
  for (const onOpenFile of [undefined, () => { throw new Error('the disk is full'); }]) {
    const { got, ui, port } = await server(home, { onOpenFile });
    try {
      const s = await second(home, port);
      assert.deepEqual(got.values, ['2', '1']);
      assert.equal(got.shows, 1, 'the question with 1 did not reach the wallet');
      assert.deepEqual(did(s), NONE);
    } finally {
      await ui.close();
    }
  }
}));

test('the file for the second start goes when a page has the key, and after its time when nobody came', () => withHome(async (home) => {
  assert.equal(desktop.OPEN_FILE_MS, 60_000);
  const w = await wallet(home, { openFileMs: 700 });
  const first = await holdPage(w.port, keyOf(w.urls[0]));
  let page = () => {};
  try {
    const s = await second(home, w.port);
    assert.ok(existsSync(s.pages[0]));
    page = await holdPage(w.port, keyOf(s.urls[0]));
    assert.equal(existsSync(s.pages[0]), false, 'a page came with the key');
    await sleep(REOPEN_GAP_MS);
    const late = await second(home, w.port);
    assert.ok(existsSync(late.pages[0]));
    await sleep(1000);
    assert.equal(existsSync(late.pages[0]), false, 'nobody came in time');
  } finally {
    page();
    first();
    await w.d.close();
  }
}));

test('a page that closes takes no file from a window that is still opening. On a Mac it does, as always', () => withHome(async (home) => {
  const w = await wallet(home);
  const drops = [await holdPage(w.port, keyOf(w.urls[0])), await holdPage(w.port, keyOf(w.urls[0]))];
  try {
    const s = await second(home, w.port);
    drops[0]();
    await sleep(500);
    assert.ok(existsSync(s.pages[0]), 'the file went with a page that closed');
    drops.push(await holdPage(w.port, keyOf(s.urls[0])));
    assert.equal(existsSync(s.pages[0]), false);
  } finally {
    for (const d of drops) d();
    await w.d.close();
  }
  const m = fakeScreen();
  m.screen.mac = { live: 0, end() {}, wait() {} };
  const d = (await desktop.startDesktop(options(home, 0, m.screen)))!;
  const port = Number(m.urls[0].port);
  const open = [await holdPage(port, keyOf(m.urls[0])), await holdPage(port, keyOf(m.urls[0]))];
  try {
    assert.equal(await desktop.askReopen(port, 1500, proofs.readSecret(home)), true);
    assert.ok(existsSync(m.pages[1]));
    open[0]();
    await until('the file is gone', () => !existsSync(m.pages[1]));
  } finally {
    for (const f of open) f();
    await d.close();
  }
}));

test('a window of the second start that does not come up is shown in the everyday browser once, and one that did is not', () => withHome(async (home) => {
  for (const comes of [false, true]) {
    const w = await wallet(home, { windowWaitMs: 500 });
    const first = await holdPage(w.port, keyOf(w.urls[0]));
    let page = () => {};
    try {
      const s = await second(home, w.port);
      if (comes) page = await holdPage(w.port, keyOf(s.urls[0]));
      await sleep(1200);
      assert.deepEqual(w.browsers, comes ? [] : [join(home, desktop.OPEN_FILE)]);
      assert.equal(w.pages.length, 1);
      assert.deepEqual(s.browsers, []);
    } finally {
      page();
      first();
      await w.d.close();
    }
  }
}));

test('a second start with no window to show says so', () => withHome(async (home) => {
  const w = await wallet(home);
  try {
    const s = await second(home, w.port, {}, fakeScreen('nowhere'));
    assert.equal(s.pages.length, 1);
    assert.deepEqual(s.notices, [desktop.NO_WINDOW]);
    assert.equal(w.pages.length, 1);
  } finally {
    await w.d.close();
  }
}));
