// The wallet page's tabs and the pay button (docs/SPEC.md 13.8), after review F.
// The page's own scripts run in a node:vm "tab" with a small pretend page, as in
// review_pay_f/findings.test.ts. Node's BroadcastChannel joins every channel of one name in
// this process, as a browser joins every page of one origin, so a listener made here stands
// for any page of the wallet's address and port.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import { COIN, encodeAddress, getParams } from '../core/index.ts';
import { startFakeNode } from './fake-node.ts';
import { encryptKeystore, writeKeystore } from './keystore.ts';
import { startUiServer } from './server.ts';

const params = getParams('regtest');
const PHRASE = Array(23).fill('abandon').join(' ') + ' art';
const FAST = { N: 1 << 12, r: 8, p: 1 };
const PASSWORD = 'correct horse 9';
const VAULT = encodeAddress(params, new Uint8Array(32).fill(9));
const STRANGER = encodeAddress(params, new Uint8Array(32).fill(7));
const W = base58.encode(ed25519.getPublicKey(new Uint8Array(32).fill(1)));
const MEMO = `lmeow-door:1:${W}`;
const UI = join(import.meta.dirname, 'ui');
const CHANNEL = 'lmeow-wallet';

function call(port: number, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text.startsWith('{') ? JSON.parse(text) : {} }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

type Wallet = { port: number; token: string; h: Record<string, string>; node: Awaited<ReturnType<typeof startFakeNode>>; close(): Promise<void> };
const openWallets = new Set<Wallet>();
const openTabs = new Set<Tab>();
const channels: BroadcastChannel[] = [];
after(async () => {
  for (const t of openTabs) t.close();
  for (const c of channels.splice(0)) c.close();
  for (const w of openWallets) await w.close();
});

async function wallet(opts: { doorVault?: string; idleMs?: number } = { doorVault: VAULT }): Promise<Wallet> {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-pay-tabs-'));
  const file = join(dir, 'w.json');
  writeKeystore(file, encryptKeystore(params, PHRASE, PASSWORD, FAST));
  const node = await startFakeNode(params, 2000n * COIN, 0);
  const ui = await startUiServer({ params, walletFile: file, nodeUrl: node.url, port: 0, scrypt: FAST, ...opts });
  const h = { 'x-wallet-token': ui.token };
  assert.equal((await call(ui.port, 'POST', '/api/unlock', h, { password: PASSWORD })).body.unlocked, true);
  const w: Wallet = {
    port: ui.port,
    token: ui.token,
    h,
    node,
    close: async () => {
      if (!openWallets.delete(w)) return;
      await ui.close();
      await node.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  openWallets.add(w);
  return w;
}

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
  hashchange(hash: string): void;
  // A press of a user: pointerdown, mousedown and click on an element, or a key press.
  press(target: El): boolean;
  key(target: El): void;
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
  const mine: BroadcastChannel[] = [];
  const win: Record<string, { f: (e: unknown) => unknown; capture: boolean }[]> = {};
  const docListeners: Record<string, ((e: unknown) => unknown)[]> = {};
  const location = { hash, pathname: '/' };
  const body = { dataset: {} as Record<string, string> };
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
  class TabChannel extends BroadcastChannel {
    constructor(n: string) {
      super(n);
      mine.push(this);
    }
  }
  const fire = (t: string, e: unknown) => {
    for (const l of win[t] ?? []) l.f(e);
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
    fetch: (path: string, init: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init),
    BroadcastChannel: TabChannel,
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
      for (const c of mine) c.close();
    },
  };
  openTabs.add(tab);
  return tab;
}

function listen(onData: (d: Record<string, unknown>, ch: BroadcastChannel) => void): BroadcastChannel {
  const ch = new BroadcastChannel(CHANNEL);
  ch.onmessage = (ev: MessageEvent) => onData(ev.data as Record<string, unknown>, ch);
  channels.push(ch);
  return ch;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, cond: () => boolean, ms = 6000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for ' + what + ' | ' + [...openTabs].map((t) => t.view() + ': ' + t.el('msg').textContent + ' / ' + t.el('pay-wait').textContent).join(' | '));
    await sleep(20);
  }
}

function payHash(over: Record<string, string> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return '#' + new URLSearchParams({ pay: '1', network: 'regtest', to: VAULT, amount: '1002', memo: MEMO, expires: String(now + 900), ...over }).toString();
}

const HANDED = 'The payment is now in your wallet tab. Switch to that tab to check it and send it. You can close this tab.';
const NONE = 'A page asks for a payment. Open the address the wallet printed in the terminal when it started. This tab passes the payment on as soon as that page is open.';
const BUSY = 'Your wallet tab already shows a payment. Finish that one first, then press the button on the door page again.';

// Job 1. Review F finding 1: the key went over the channel.

test('FIXED 1: a page that listens on the channel never sees the key, on load, on asks, on a passed request, or when the waiting tab gets the key', async () => {
  const w = await wallet();
  const heard: Record<string, unknown>[] = [];
  const spy = listen((d) => heard.push(d));
  const holder = openTab(w.port, '#k=' + w.token);
  try {
    await until('the wallet tab to open', () => holder.view() === 'main');
    for (const m of [{ type: 'ask' }, { type: 'who' }, { type: 'key' }, { type: 'here', tab: 'x' }]) spy.postMessage(m);
    const payTab = openTab(w.port, payHash());
    await until('the review in the wallet tab', () => holder.view() === 'review');
    await until('the handed note', () => payTab.el('pay-wait').textContent === HANDED);
    // A waiting tab that then gets the key by the printed address.
    const late = openTab(w.port, payHash({ amount: '5' }));
    await until('the busy note', () => late.el('pay-wait').textContent === BUSY);
    late.hashchange('#k=' + w.token);
    await until('the late tab to open', () => late.view() === 'main');
    await sleep(200);
    assert.ok(heard.length > 0);
    assert.ok(!JSON.stringify(heard).includes(w.token), 'the key went over the channel');
    for (const d of heard) for (const k of Object.keys(d)) assert.ok(['type', 'tab', 'to', 'id', 'hash'].includes(k), k);
    assert.equal(w.node.received.length, 0);
  } finally {
    for (const c of channels.splice(0)) c.close();
    for (const t of [...openTabs]) t.close();
    await w.close();
  }
});

test('FIXED 1: a page that posts on the channel gets no more than a web page gets by opening a link', async () => {
  const w = await wallet();
  const heard: Record<string, unknown>[] = [];
  const spy = listen((d) => heard.push(d));
  const holder = openTab(w.port, '#k=' + w.token);
  try {
    await until('the wallet tab to open', () => holder.view() === 'main');
    spy.postMessage({ type: 'who' });
    await until('a wallet tab says it is there', () => heard.some((d) => d.type === 'here'));
    const tab = String(heard.find((d) => d.type === 'here')!.tab);
    // A request for something other than the door: refused, nothing filled in.
    spy.postMessage({ type: 'pay', to: tab, id: 'a', hash: payHash({ to: STRANGER, memo: 'hello' }).slice(1) });
    await until('an answer', () => heard.some((d) => d.id === 'a'));
    await until('the refusal', () => /only for the door/.test(holder.el('msg').textContent));
    assert.equal(holder.view(), 'main');
    // A door request: the review with the hold, as a link would give. Nothing is sent.
    spy.postMessage({ type: 'pay', to: tab, id: 'b', hash: payHash().slice(1) });
    await until('the review', () => holder.view() === 'review');
    assert.equal(holder.el('r-send').disabled, true);
    assert.equal(holder.el('r-web').hidden, false);
    assert.equal(holder.press(holder.el('r-send')), false);
    // A second request while that one is open is not taken.
    spy.postMessage({ type: 'pay', to: tab, id: 'c', hash: payHash({ amount: '7' }).slice(1) });
    await until('busy', () => heard.some((d) => d.id === 'c' && d.type === 'busy'));
    assert.equal(holder.el('r-amount').textContent, '1,002 LMEOW');
    // Requests for another tab id, or of another shape, are not answered.
    spy.postMessage({ type: 'pay', to: 'someone', id: 'd', hash: payHash().slice(1) });
    spy.postMessage({ type: 'pay', to: tab, id: 7, hash: payHash().slice(1) });
    await sleep(300);
    assert.ok(!heard.some((d) => d.id === 'd' || d.id === 7));
    assert.ok(!JSON.stringify(heard).includes(w.token));
    assert.deepEqual([...new Set(heard.map((d) => d.type))].sort(), ['busy', 'have', 'here']);
    assert.equal(w.node.received.length, 0);
  } finally {
    for (const c of channels.splice(0)) c.close();
    for (const t of [...openTabs]) t.close();
    await w.close();
  }
});

test('a waiting tab passes its request on as soon as a wallet tab opens, and says so', async () => {
  const w = await wallet();
  const payTab = openTab(w.port, payHash());
  try {
    await until('the wait note', () => payTab.el('pay-wait').textContent === NONE);
    assert.equal(payTab.view(), 'nokey');
    assert.equal(payTab.el('nokey-lost').hidden, true);
    assert.equal(payTab.el('nokey-pay').hidden, false);
    const holder = openTab(w.port, '#k=' + w.token);
    await until('the review in the wallet tab', () => holder.view() === 'review');
    await until('the handed note', () => payTab.el('pay-wait').textContent === HANDED);
    assert.equal(payTab.el('nokey-pay').hidden, true);
    assert.equal(payTab.el('nokey-lost').hidden, true);
    assert.equal(holder.el('r-to').textContent, VAULT);
    assert.equal(w.node.received.length, 0);
  } finally {
    for (const t of [...openTabs]) t.close();
    await w.close();
  }
});

test('opening the printed address in the waiting tab itself shows the request there', async () => {
  const w = await wallet();
  const payTab = openTab(w.port, payHash());
  try {
    await until('the wait note', () => payTab.el('pay-wait').textContent === NONE);
    payTab.hashchange('#k=' + w.token);
    await until('the review', () => payTab.view() === 'review');
    assert.equal(payTab.el('r-to').textContent, VAULT);
    assert.equal(payTab.el('r-send').disabled, true);
  } finally {
    for (const t of [...openTabs]) t.close();
    await w.close();
  }
});

test('a tab that lost its key keeps the old text, and a refused link in a fresh tab passes nothing on', async () => {
  const w = await wallet();
  const heard: Record<string, unknown>[] = [];
  listen((d) => heard.push(d));
  try {
    const lost = openTab(w.port, '');
    await until('no key', () => lost.view() === 'nokey');
    assert.equal(lost.el('nokey-lost').hidden, false);
    assert.equal(lost.el('nokey-pay').hidden, true);
    const refused = openTab(w.port, payHash({ pay: '2' }));
    await until('no key', () => refused.view() === 'nokey');
    assert.match(refused.el('msg').textContent, /version this wallet cannot read/);
    assert.equal(refused.el('nokey-lost').hidden, true);
    await sleep(200);
    assert.ok(!heard.some((d) => d.type === 'pay'));
  } finally {
    for (const c of channels.splice(0)) c.close();
    for (const t of [...openTabs]) t.close();
    await w.close();
  }
});

test('while a payment waits and the wallet tab is not in front, its title says so', async () => {
  const w = await wallet();
  const holder = openTab(w.port, '#k=' + w.token);
  try {
    await until('the wallet tab to open', () => holder.view() === 'main');
    holder.setShown(false);
    assert.equal(holder.title(), 'LMEOW wallet');
    openTab(w.port, payHash());
    await until('the review', () => holder.view() === 'review');
    assert.equal(holder.title(), 'A payment is waiting. LMEOW wallet');
    holder.setShown(true);
    assert.equal(holder.title(), 'LMEOW wallet');
    holder.setShown(false);
    assert.equal(holder.title(), 'A payment is waiting. LMEOW wallet');
    holder.press(holder.el('r-back'));
    assert.equal(holder.title(), 'LMEOW wallet');
  } finally {
    for (const t of [...openTabs]) t.close();
    await w.close();
  }
});

// Job 4. Review F, B1: the hold counted from the moment the review was drawn.

test('the hold: Send now waits for 1.5 seconds shown, focused and with no click or key press, and each break starts it again', async () => {
  const w = await wallet();
  const clock = new Clock();
  const holder = openTab(w.port, '#k=' + w.token, clock);
  try {
    await until('the wallet tab to open', () => holder.view() === 'main');
    const send = holder.el('r-send');
    // The review arrives while the wallet tab is behind the door page.
    holder.setShown(false);
    openTab(w.port, payHash());
    await until('the review', () => holder.view() === 'review');
    clock.advance(5000);
    assert.equal(send.disabled, true, 'not while hidden');
    holder.setShown(true);
    clock.advance(1499);
    assert.equal(send.disabled, true);
    // A click somewhere else on the page starts the time again.
    holder.press(holder.el('r-amount'));
    clock.advance(1000);
    assert.equal(send.disabled, true);
    holder.key(holder.el('r-amount'));
    clock.advance(1499);
    assert.equal(send.disabled, true);
    // The window loses the focus.
    holder.setFocus(false);
    clock.advance(3000);
    assert.equal(send.disabled, true, 'not without focus');
    holder.setFocus(true);
    clock.advance(1499);
    assert.equal(send.disabled, true);
    clock.advance(1);
    assert.equal(send.disabled, false);
    // A click elsewhere after that takes it back again.
    holder.press(holder.el('r-to'));
    assert.equal(send.disabled, true);
    assert.equal(holder.press(send), false);
    clock.advance(1500);
    assert.equal(w.node.received.length, 0, 'nothing sent before the press');
    assert.equal(holder.press(send), true);
    await until('sent', () => holder.view() === 'sent');
    assert.equal(w.node.received.length, 1);
  } finally {
    for (const t of [...openTabs]) t.close();
    await w.close();
  }
});

// Job 5. Rule 8: checks from pay requests are no use of the wallet.

test('a stream of pay requests does not keep the wallet open past its idle time, the holder\'s own checks do', async () => {
  const w = await wallet({ doorVault: VAULT, idleMs: 600 });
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
    // The same stream of the holder's own checks keeps it open.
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
