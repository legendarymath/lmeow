// Each start of the desktop wallet opens a window, and only the newest one goes on (oneWindow in server.ts).
// The page's own scripts run in a node:vm on the real wallet program. No browser opens. Every folder is a temp folder
// and every port is a free one. What a real window does with window.close() is not shown here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import { COIN, encodeAddress, getParams } from '../core/index.ts';
import * as desktop from './desktop.ts';
import type { DesktopOptions, Screen } from './desktop.ts';
import { startFakeNode } from './fake-node.ts';
import { encryptKeystore, writeKeystore } from './keystore.ts';
import { readSecret } from './proof.ts';
import { PAY_HOLD_MS, UI_PORT, startUiServer } from './server.ts';
import { askToEnd } from './update.ts';

const params = getParams('regtest');
const PHRASE = Array(23).fill('abandon').join(' ') + ' art';
const PASSWORD = 'correct horse 9';
const VAULT = encodeAddress(params, new Uint8Array(32).fill(9));
const TO = encodeAddress(params, new Uint8Array(32).fill(7));
const MEMO = `lmeow-door:1:${base58.encode(ed25519.getPublicKey(new Uint8Array(32).fill(1)))}`;
const OLDER = 'This window has stopped. Your wallet is still open in the newest LMEOW Wallet window. If you see none, start the wallet again from its icon.';
const SAVED = 'Your wallet is saved. Go on in the newest LMEOW Wallet window.';
const FINISHES = 'A newer window is open. This window finishes its transfer and then closes.';
const FINISHES_SAVE = 'A newer window is open. This window finishes saving your wallet and then closes.';
const SENDING = 'A transfer is still being sent.';
const WAITS = SENDING + ' The payment request waits until it is done.';
const ONE_SEND = 'Another transfer is being sent right now. Nothing new was signed.';
const BUTTONS = [...readFileSync(join(import.meta.dirname, 'ui', 'index.html'), 'utf8').matchAll(/<button[^>]* id="([^"]+)"/g)].map((m) => m[1]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const payText = (amount: string) =>
  new URLSearchParams({ pay: '1', network: 'regtest', to: VAULT, amount, memo: MEMO, expires: String(Math.floor(Date.now() / 1000) + 900) }).toString();

async function until<T>(what: string, f: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out: ' + what);
    await sleep(20);
  }
}

type Tab = ReturnType<typeof openTab>;

// One wallet window. freeze() holds back what its stream says, as a browser does with a window it put to sleep.
function openTab(port: number, hash: string, store = new Map<string, string>()) {
  const els = new Map<string, any>();
  const make = (id: string): any => ({
    id, hidden: true, textContent: '', value: '', disabled: false, checked: false, children: [] as unknown[], dataset: {}, parentElement: { dataset: {} }, on: {} as Record<string, (e: unknown) => void>,
    addEventListener(t: string, f: (e: unknown) => void) { this.on[t] = f; },
    querySelector: () => make('part'), querySelectorAll: () => [], contains: () => false, replaceChildren(...c: unknown[]) { this.children = c; }, append() {}, reset() {}, focus() {},
  });
  const el = (id: string) => els.get(id) ?? els.set(id, make(id)).get(id);
  const timers = new Set<unknown>();
  const cut = new AbortController();
  const win: Record<string, ((e: unknown) => void)[]> = {};
  const s = { closes: 0, focus: true, form: {} as Record<string, string>, frozen: null as Promise<void> | null, wake: () => {}, sent: [] as string[], said: '', words: [] as string[], ask: [] as number[], slow: '', finish: () => {} };
  const document = { getElementById: el, body: { dataset: {} as Record<string, string> }, title: '', visibilityState: 'visible', hasFocus: () => s.focus, querySelectorAll: (q: string) => (q === 'button' ? BUTTONS.map(el) : []), createElement: () => make('new'), addEventListener() {} };
  const location = { hash, pathname: '/' };
  const ctx: Record<string, unknown> = {
    document, location, history: { replaceState() { location.hash = ''; } },
    sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    addEventListener: (t: string, f: (e: unknown) => void) => void (win[t] ??= []).push(f),
    scrollTo() {}, close: () => void s.closes++, URLSearchParams, AbortController, console, Date, navigator: {},
    setInterval: (f: () => void, ms: number) => { const t = setInterval(f, ms); timers.add(t); return t; },
    setTimeout: (f: () => void, ms: number) => { const t = setTimeout(() => { timers.delete(t); f(); }, ms); timers.add(t); return t; },
    clearTimeout: (t: any) => { clearTimeout(t); timers.delete(t); },
    FormData: class { id: string; constructor(f: any) { this.id = f.id; } entries() { return Object.entries(this.id === 'f-send' ? s.form : { password: PASSWORD, password2: PASSWORD, phrase: PHRASE })[Symbol.iterator](); } },
    fetch: async (path: string, init: RequestInit) => {
      s.sent.push(path);
      const full = { ...init, signal: AbortSignal.any([cut.signal, init.signal!]) } as RequestInit & { duplex?: 'half' };
      // The slow call: the wallet has its first half, and the rest comes when the test says finish.
      if (path === s.slow) {
        const [text, go] = [init.body as string, new Promise<void>((r) => (s.finish = r))];
        full.duplex = 'half';
        full.body = new ReadableStream({ async start(c) { c.enqueue(Buffer.from(text.slice(0, 5))); await go; c.enqueue(Buffer.from(text.slice(5))); c.close(); } });
      }
      const r = await fetch(`http://127.0.0.1:${port}${path}`, full);
      if (path === '/api/create/start' && r.ok) ({ words: s.words, ask: s.ask } = await r.clone().json());
      if (path !== '/api/alive' || !r.body) return r;
      const reader = r.body.getReader();
      return { ok: r.ok, status: r.status, body: { getReader: () => ({ read: async () => {
        const got = await reader.read();
        if (got.value) s.said += Buffer.from(got.value).toString();
        if (s.frozen) await s.frozen;
        return got;
      } }) } };
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['pay-request.js', 'app.js']) vm.runInContext(readFileSync(join(import.meta.dirname, 'ui', f), 'utf8'), ctx);
  const fire = (id: string, type = 'click') => el(id).on[type]({ target: el(id), currentTarget: el(id), preventDefault() {} });
  return {
    el, fire, s, store, timers,
    view: () => document.body.dataset.view,
    text: () => el('pay-wait').textContent as string,
    // The page took everything out of itself but its last text.
    locked: () => el('app').children.length === 1,
    freeze: () => { s.frozen = new Promise((r) => (s.wake = () => { s.frozen = null; r(); })); },
    focus: (on: boolean) => { s.focus = on; for (const f of win[on ? 'focus' : 'blur'] ?? []) f({}); },
    drop: () => { for (const t of timers) clearTimeout(t as NodeJS.Timeout); cut.abort(); },
  };
}

// The node behind a gate. While it is shut, a transfer waits there.
async function gatedNode() {
  const node = await startFakeNode(params, 20_000n * COIN, 0);
  const gate = { shut: false, waiting: [] as (() => void)[], refuse: false, open() { gate.shut = false; for (const go of gate.waiting.splice(0)) go(); } };
  const s = createServer((req, res) => {
    const pass = () => {
      if (gate.refuse && req.method === 'POST') return void res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"the node said no"}');
      const on = request(node.url + req.url, { method: req.method, headers: req.headers, agent: false }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
      on.on('error', () => res.destroy());
      req.pipe(on);
    };
    if (gate.shut && req.method === 'POST') gate.waiting.push(pass);
    else pass();
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const close = async () => { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); await node.close(); };
  return { node, gate, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, close };
}

interface World { home: string; n: Awaited<ReturnType<typeof gatedNode>>; tabs: Tab[]; port: () => number; ended: () => boolean; d: desktop.Desktop; press: (offer?: string, more?: Partial<DesktopOptions>, loads?: number) => Promise<Tab> }

// The running wallet with its first window. press is one more start of the program: the click on a pay link, or the Start menu.
// loads is how long a new window takes until its page runs. A negative one never comes up.
async function world(f: (w: World) => Promise<void>, more: { mac?: boolean; saved?: boolean; comingMs?: number; first?: number } = {}): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'lmeow-one-'));
  const log = console.log;
  console.log = () => {};
  const n = await gatedNode();
  const tabs: Tab[] = [];
  const late = new Set<NodeJS.Timeout>();
  let port = 0;
  const screen = (loads: number): Screen => ({
    page: (file) => {
      const url = new URL(/url=([^"]+)"/.exec(readFileSync(file, 'utf8'))![1]);
      port = Number(url.port);
      if (loads >= 0) late.add(setTimeout(() => tabs.push(openTab(port, url.hash)), loads));
      return 'window';
    },
    browser() {}, notice() {},
    ...(more.mac ? { mac: { live: 0, end() {}, wait() {} } } : {}),
  });
  const options = (s: Screen): DesktopOptions => ({ params, walletFile: join(home, 'w.json'), nodeUrl: n.url, home, open: true, windowWaitMs: 60_000, doorVault: VAULT, build: 2, port, screen: s, comingMs: more.comingMs });
  if (more.saved !== false) writeKeystore(join(home, 'w.json'), encryptKeystore(params, PHRASE, PASSWORD, { N: 1 << 12, r: 8, p: 1 }));
  const d = (await desktop.startDesktop(options(screen(more.first ?? 0))))!;
  assert.notEqual(port, UI_PORT);
  let ended = false;
  void d.closed.then(() => (ended = true));
  try {
    if (!more.first) await until('the first page', () => tabs[0] && tabs[0].view() !== undefined);
    await f({ home, n, tabs, d, port: () => port, ended: () => ended, press: async (offer, opts = {}, loads = 0) => {
      const was = tabs.length;
      assert.equal(await desktop.runDesktop({ ...options(screen(loads)), payOffer: offer, ...opts }), false);
      if (loads < 0) return tabs[was - 1];
      await until('the new page', () => tabs.length > was && tabs[was].view() !== undefined);
      return tabs[was];
    } });
  } finally {
    for (const t of late) clearTimeout(t);
    for (const t of tabs) t.drop();
    await d.close();
    await n.close();
    console.log = log;
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const GAP = 3100;

async function unlock(t: Tab): Promise<void> {
  await until('the unlock view', () => t.view() === 'unlock');
  t.fire('f-unlock', 'submit');
  await until('the main view', () => t.view() === 'main');
}

async function review(t: Tab, amount: string): Promise<void> {
  await until('the waiting line', () => t.el('pay-ask').hidden === false);
  t.fire('pay-look');
  await until('the review', () => t.view() === 'review');
  assert.equal(t.el('r-amount').textContent, `${amount} LMEOW`);
}

async function handSend(t: Tab): Promise<void> {
  t.s.form = { to: TO, amount: '3', fee: '', memo: '' };
  t.fire('f-send', 'submit');
  await until('the review', () => t.view() === 'review');
  t.fire('r-send');
}

// The older window is over: locked with its line, no key, no timer, and it asks the wallet nothing more.
async function isOver(t: Tab, closes = 1): Promise<void> {
  await until('the older window locks', () => t.locked());
  assert.ok(t.text().endsWith(OLDER), t.text());
  assert.equal(t.s.closes, closes);
  assert.equal(t.store.size, 0, 'the key is gone from the tab');
  assert.equal(t.timers.size, 0, 'no timer is left');
  const asked = t.s.sent.length;
  for (const id of ['r-send', 'pay-look', 'refresh', 'lock']) t.fire(id);
  for (const id of ['f-unlock', 'f-send']) t.fire(id, 'submit');
  await sleep(50);
  assert.equal(t.s.sent.length, asked, 'the older window still asks');
}

function isLive(t: Tab): void {
  assert.equal(t.locked(), false);
  assert.equal(t.s.closes, 0);
  assert.equal(t.store.size, 1);
}

const live = (w: World) => w.tabs.filter((t) => !t.locked());

test('three presses with a locked wallet leave one live window, the newest, with the newest offer', () => world(async (w) => {
  for (const amount of ['1001', '1002', '1003']) {
    const t = await w.press(payText(amount));
    for (const old of w.tabs.slice(0, -1)) await isOver(old);
    isLive(t);
    assert.deepEqual(live(w), [t]);
    await until('the line', () => t.el('pay-ask').hidden === false);
    assert.equal(t.view(), 'unlock');
    if (amount === '1003') {
      await unlock(t);
      await review(t, '1,003');
    } else await sleep(GAP);
  }
  assert.equal(w.n.node.posts, 0);
}));

test('an unlocked wallet: the older window holds no key any more, and the newest one is open without a password', () => world(async (w) => {
  await unlock(w.tabs[0]);
  const t = await w.press();
  await isOver(w.tabs[0]);
  await until('the main view', () => t.view() === 'main');
  isLive(t);
}));

test('an idle older window does not fetch the offer of a new window that is slow to open', () => world(async (w) => {
  await unlock(w.tabs[0]);
  const t = await w.press(payText('1002'), {}, 2500);
  await isOver(w.tabs[0]);
  assert.equal(w.tabs[0].el('pay-ask').hidden, true);
  await until('the main view', () => t.view() === 'main');
  await review(t, '1,002');
}));

test('an offer under review in the older window is dropped there, and the newest window shows the newest offer', () => world(async (w) => {
  const a = await w.press(payText('1001'));
  await unlock(a);
  await review(a, '1,001');
  await sleep(GAP);
  const b = await w.press(payText('1002'));
  await isOver(a);
  await until('the main view', () => b.view() === 'main');
  await review(b, '1,002');
  assert.equal(w.n.node.posts, 0, 'nothing was sent');
}));

test('a start from the Start menu while another window is open: the new window goes on, with no offer', () => world(async (w) => {
  const a = await w.press(payText('1001'));
  await until('the line', () => a.el('pay-ask').hidden === false);
  await sleep(GAP);
  const b = await w.press();
  await isOver(a);
  await sleep(1500);
  isLive(b);
  assert.equal(b.el('pay-ask').hidden, true, 'nothing moves between windows');
}));

for (const how of ['taken', 'refused', 'unclear'] as const) {
  test(`a send in flight in the older window is not cut, and its result stays on the screen: ${how}`, () => world(async (w) => {
    const [a] = w.tabs;
    await unlock(a);
    w.n.gate.shut = true;
    await handSend(a);
    await until('the send is at the node', () => w.n.gate.waiting.length === 1);
    a.focus(false);
    const b = await w.press(payText('1002'));
    await until('the new window', () => b.view() === 'main');
    await until('the line in the new window', () => b.el('sending').textContent === WAITS && b.el('sending').hidden === false);
    await until('the older window heard of it', () => a.s.said.includes('event: older'));
    await sleep(300);
    assert.equal(a.locked(), false, 'it waits for the answer');
    assert.equal(a.view(), 'review');
    assert.equal(a.store.size, 0, 'a reload cannot bring it back');
    assert.doesNotMatch(a.text(), /went out/);
    assert.equal(a.el('msg').textContent, FINISHES);
    for (const id of BUTTONS) assert.equal(a.el(id).disabled, id !== 'lock', id);
    isLive(b);
    // The new window tries a send of its own. Nothing of it is signed or reaches the node.
    await handSend(b);
    await until('the refusal', () => b.el('msg').textContent === ONE_SEND);
    assert.equal(b.view(), 'review');
    assert.equal(w.n.gate.waiting.length, 1);
    b.fire('r-back');
    await sleep(2200);
    assert.equal(b.el('pay-ask').hidden, true, 'the offer waits');
    assert.equal(b.el('sending').textContent, WAITS);
    // Only the focus differs between the runs: the holder may look at the older window when the answer comes.
    a.focus(how === 'taken');
    if (how === 'refused') w.n.gate.refuse = true;
    if (how === 'unclear') w.n.node.dropReplies = 100;
    w.n.gate.open();
    await until('the older window locks', () => a.locked(), 60_000);
    await isOver(a, 0);
    const said = { taken: /^Your transfer of 3 LMEOW to \S+ went out\. Its id is [0-9a-f]{64}\. This window/, refused: /^The transfer of 3 LMEOW to \S+ did not go out\. .*the node said no/, unclear: /^The transfer of 3 LMEOW to \S+ may have gone out\. / }[how];
    assert.match(a.text(), said);
    if (how !== 'refused') assert.equal(w.n.node.received.length, 1, 'it went out once');
    isLive(b);
    await until('the line goes', () => b.el('sending').hidden === true);
    await review(b, '1,002');
  }));
}

test('a result nobody looked at stays on the screen, and one the holder saw does not keep the window', () => world(async (w) => {
  let t = w.tabs[0];
  await unlock(t);
  for (const seen of [false, true]) {
    t.focus(seen);
    await handSend(t);
    await until('sent', () => t.view() === 'sent');
    const next = await w.press();
    await isOver(t, seen ? 1 : 0);
    assert.equal(/went out/.test(t.text()), !seen);
    await until('the main view', () => next.view() === 'main');
    t = next;
    await sleep(GAP);
  }
}));

test('the first window of a fresh start hears nothing and closes nothing', () => world(async (w) => {
  await until('the stream', () => w.tabs[0].s.said.includes(': open'));
  await sleep(500);
  assert.doesNotMatch(w.tabs[0].s.said, /event/);
  isLive(w.tabs[0]);
}));

test('a frozen older window locks when it wakes, and the newest one never hears of it', () => world(async (w) => {
  const [a] = w.tabs;
  await unlock(a);
  a.freeze();
  const b = await w.press();
  await sleep(GAP);
  const c = await w.press();
  await isOver(b);
  assert.equal(a.locked(), false, 'it sleeps');
  a.s.wake();
  await isOver(a);
  await sleep(300);
  isLive(c);
  assert.doesNotMatch(c.s.said, /event/);
  assert.equal(w.ended(), false);
}));

test('a reload of an older window that still waits for its send does not close the newest one', () => world(async (w) => {
  const [a] = w.tabs;
  await unlock(a);
  w.n.gate.shut = true;
  await handSend(a);
  await until('the send is at the node', () => w.n.gate.waiting.length === 1);
  const b = await w.press();
  await until('the older window heard of it', () => a.store.size === 0);
  a.drop();
  const again = openTab(w.port(), '', a.store);
  w.tabs.push(again);
  await sleep(500);
  assert.equal(again.view(), 'nokey');
  assert.deepEqual(again.s.sent, []);
  isLive(b);
  w.n.gate.open();
  await until('the send went out whole', () => w.n.node.received.length === 1);
}));

test('a new window that never comes up locks nothing, and the offer still reaches the window that is there', () => world(async (w) => {
  const [a] = w.tabs;
  await unlock(a);
  await w.press(payText('1002'), {}, -1);
  await sleep(1200);
  assert.equal(a.el('pay-ask').hidden, true, 'the offer waits for the window first');
  isLive(a);
  await review(a, '1,002');
}, { comingMs: 2000 }));

test('the window with the 24 words goes too, and the words with it', () => world(async (w) => {
  const [a] = w.tabs;
  await until('the first view', () => a.view() === 'start');
  a.fire('go-create');
  await until('the words', () => a.view() === 'words');
  const b = await w.press();
  await isOver(a);
  assert.equal(a.el('words').textContent, '');
  assert.equal(existsSync(join(w.home, 'w.json')), false);
  await until('the first view', () => b.view() === 'start');
  isLive(b);
  // Unsaved words would make the wallet say that it is busy.
  assert.equal(await askToEnd(w.port(), 3, 1500, readSecret(w.home)), 'yes');
}, { saved: false }));

// A new wallet whose words were typed back, and whose save is on its way to the program.
async function saving(t: Tab): Promise<void> {
  await until('the first view', () => t.view() === 'start');
  t.fire('go-create');
  await until('the words', () => t.view() === 'words');
  t.fire('words-done');
  t.el('f-confirm').querySelectorAll = () => t.s.ask.map((n) => ({ dataset: { n: String(n) }, value: t.s.words[n - 1] }));
  t.s.slow = '/api/create/finish';
  t.fire('f-confirm', 'submit');
  await sleep(200);
}

for (const press of ['focus', 'go-create'] as const) {
  test(`a save of a new wallet that is on its way is not broken, its window says so, and the new window learns of it: ${press}`, () => world(async (w) => {
    const [a] = w.tabs;
    await saving(a);
    const b = await w.press();
    await until('the first view', () => b.view() === 'start');
    await until('the older window heard of it', () => a.el('msg').textContent === FINISHES_SAVE);
    assert.equal(existsSync(join(w.home, 'w.json')), false);
    a.s.finish();
    await until('the older window ends', () => a.locked());
    assert.equal(a.text(), SAVED);
    assert.equal(a.s.closes, 0, 'it stays with its word');
    assert.equal(existsSync(join(w.home, 'w.json')), true);
    if (press === 'focus') b.focus(true);
    else b.fire('go-create');
    // At once, and not only with the look every ten seconds.
    await until('the main view', () => b.view() === 'main', 3000);
    assert.equal(b.s.sent.includes('/api/create/start'), false);
    isLive(b);
  }, { saved: false }));
}

test('a save that failed after the new window came says that nothing was saved', () => world(async (w) => {
  const [a] = w.tabs;
  await saving(a);
  a.s.ask = [];
  await w.press();
  await until('the older window heard of it', () => a.el('msg').textContent === FINISHES_SAVE);
  // The other window's wallet is there first.
  writeKeystore(join(w.home, 'w.json'), encryptKeystore(params, PHRASE, PASSWORD, { N: 1 << 12, r: 8, p: 1 }));
  a.s.finish();
  await until('the older window ends', () => a.locked());
  assert.match(a.text(), /^Your wallet was not saved\. /);
  assert.ok(a.text().endsWith(OLDER));
  assert.equal(a.s.closes, 0);
}, { saved: false }));

test('Lock still works in a window that only waits for its send, and the new window goes to its unlock view', () => world(async (w) => {
  const [a] = w.tabs;
  await unlock(a);
  w.n.gate.shut = true;
  await handSend(a);
  await until('the send is at the node', () => w.n.gate.waiting.length === 1);
  const b = await w.press();
  await until('the new window', () => b.view() === 'main');
  await until('the older window heard of it', () => a.el('msg').textContent === FINISHES);
  a.fire('lock');
  await until('the lock went out', () => a.s.sent.at(-1) === '/api/lock');
  await sleep(200);
  b.focus(true);
  await until('the unlock view', () => b.view() === 'unlock');
  assert.equal(b.el('msg').textContent, 'The wallet was locked. Type your password to open it again.');
  assert.equal(a.locked(), false, 'the send goes on');
  w.n.gate.open();
  await until('the older window ends', () => a.locked());
  assert.match(a.text(), /^Your transfer of 3 LMEOW .* went out/);
  assert.equal(w.n.node.received.length, 1);
}));

test('two presses inside the gap show the second offer in one window', () => world(async (w) => {
  const one = w.press(payText('1001'), {}, 2000);
  await sleep(500);
  await Promise.all([one, w.press(payText('1002'), { settleMs: 10_000 })]);
  assert.equal(w.tabs.length, 2);
  await isOver(w.tabs[0]);
  await unlock(w.tabs[1]);
  await review(w.tabs[1], '1,002');
}));

test('a press right after a cold start: the first window does not take the offer of the second', () => world(async (w) => {
  await w.press(payText('1002'), {}, 2800);
  await until('both windows', () => w.tabs.length === 2);
  const [a, b] = w.tabs;
  await isOver(a);
  assert.equal(a.el('pay-ask').hidden, true);
  await unlock(b);
  await review(b, '1,002');
}, { first: 300 }));

test('a new offer changes nothing in a review that is open, and it shows after that one', () => world(async (w) => {
  const a = await w.press(payText('1001'));
  await unlock(a);
  await review(a, '1,001');
  await sleep(GAP);
  // The window of this press does not come up, so the review stays.
  await w.press(payText('1002'), {}, -1);
  await sleep(1500);
  assert.equal(a.view(), 'review');
  assert.equal(a.el('r-amount').textContent, '1,001 LMEOW');
  a.fire('r-back');
  await review(a, '1,002');
}, { comingMs: 500 }));

test('F5 in the newest window: the page is back with its key, once, and nothing locks it', () => world(async (w) => {
  await unlock(w.tabs[0]);
  const b = await w.press();
  await isOver(w.tabs[0]);
  await until('the main view', () => b.view() === 'main');
  assert.equal(b.s.sent.filter((p) => p === '/api/alive').length, 1, 'a page opens one stream');
  for (const cut of [true, false]) {
    const was = w.tabs.at(-1)!;
    // The wallet may still count the page that went away when the new one comes.
    const store = new Map(was.store);
    if (cut) was.drop();
    const again = openTab(w.port(), '', store);
    w.tabs.push(again);
    await until('the main view', () => again.view() === 'main');
    await sleep(500);
    isLive(again);
    assert.doesNotMatch(again.s.said, /event/);
    assert.equal(w.ended(), false);
  }
}));

// One call to the wallet as its page makes it, or as a page without the key.
async function ask(port: number, key: string, path: string, body?: object | string): Promise<{ status: number; body: any }> {
  const plain = typeof body === 'string';
  const r = await new Promise<{ status: number; text: string }>((done, fail) => {
    const headers = plain ? { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin', 'content-type': 'text/plain' } : { 'x-wallet-token': key, 'content-type': 'application/json' };
    const req = request({ host: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST', agent: false, headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => done({ status: res.statusCode!, text }));
    });
    req.on('error', fail);
    req.end(body === undefined ? undefined : plain ? body : JSON.stringify(body));
  });
  return { status: r.status, body: JSON.parse(r.text) };
}

test('an offer does not run out while a transfer is being sent, a browser tab replaces no offer, and a Mac has none of the rules', async () => {
  for (const oneWindow of [true, false]) {
    const home = mkdtempSync(join(tmpdir(), 'lmeow-one-'));
    const n = await gatedNode();
    let now = Date.now();
    writeKeystore(join(home, 'w.json'), encryptKeystore(params, PHRASE, PASSWORD, { N: 1 << 12, r: 8, p: 1 }));
    const ui = await startUiServer({ params, walletFile: join(home, 'w.json'), nodeUrl: n.url, port: 0, doorVault: VAULT, clock: () => now, oneWindow });
    const [p, k] = [ui.port, ui.token];
    try {
      await ask(p, k, '/api/unlock', { password: PASSWORD });
      const { checkId } = (await ask(p, k, '/api/send/check', { to: TO, amount: '3' })).body;
      n.gate.shut = true;
      const send = ask(p, k, '/api/send/confirm', { checkId });
      await until('the send is at the node', () => n.gate.waiting.length === 1);
      const offer = payText('1001');
      assert.equal((await ask(p, k, '/pay/offer', offer)).status, 200);
      assert.equal((await ask(p, k, '/pay/offer', payText('1002'))).status, 409);
      assert.equal((await ask(p, k, '/api/state')).body.sending, oneWindow ? true : undefined);
      now += PAY_HOLD_MS + 1000;
      if (oneWindow) assert.deepEqual((await ask(p, k, '/api/pay/next')).body, { request: null, sending: true, waits: true });
      else assert.deepEqual((await ask(p, k, '/api/pay/next')).body, { request: null });
      n.gate.open();
      assert.equal((await send).status, 200);
      assert.equal((await ask(p, k, '/api/state')).body.sending, oneWindow ? false : undefined);
      now += PAY_HOLD_MS - 1000;
      assert.deepEqual((await ask(p, k, '/api/pay/next')).body, { request: oneWindow ? offer : null });
      // The time runs as before when nothing is being sent.
      assert.equal((await ask(p, k, '/pay/offer', payText('1003'))).status, 200);
      now += PAY_HOLD_MS;
      assert.deepEqual((await ask(p, k, '/api/pay/next')).body, { request: null });
    } finally {
      await ui.close();
      await n.close();
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

test('on a Mac nothing of this happens: every window stays, no stream says it, and a second start with a link ends without waiting for a page', () => world(async (w) => {
  const [a] = w.tabs;
  await until('the unlock view', () => a.view() === 'unlock');
  const began = Date.now();
  await w.press(payText('1002'));
  assert.ok(Date.now() - began < 5000);
  await until('one of the windows shows the offer, as before', () => w.tabs.some((t) => t.el('pay-ask').hidden === false));
  assert.equal(w.tabs.length, 2);
  for (const t of w.tabs) {
    isLive(t);
    assert.doesNotMatch(t.s.said, /event/);
  }
}, { mac: true }));
