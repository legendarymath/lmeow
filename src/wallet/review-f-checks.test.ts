// Two CHECK tests of review F (review_pay_f/findings.test.ts), ported to the flow of
// docs/SPEC.md 13.8 after that review: the pay tab hands its request to the wallet program, the
// page that holds the key fetches it there, the review opens in that page on the holder's press, and the hold needs the
// page shown, the window focused and no click or key press. What the tests assert about outcomes
// is the reviewer's.
// The pretend tab is the one of src/wallet/pay-tabs.test.ts.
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
after(async () => {
  for (const t of openTabs) t.close();
  for (const w of openWallets) await w.close();
});

async function wallet(opts: { doorVault?: string; idleMs?: number; clock?: () => number } = { doorVault: VAULT }): Promise<Wallet> {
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

function openTab(port: number, hash: string): Tab {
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
  const ctx: Record<string, unknown> = {
    document: doc,
    location,
    history: { replaceState: (_s: unknown, _t: unknown, path: string) => { location.hash = ''; location.pathname = path; } },
    sessionStorage: (() => {
      const m = new Map<string, string>();
      return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v), removeItem: (k: string) => m.delete(k) };
    })(),
    window: { addEventListener: (t: string, f: (e: unknown) => unknown, capture?: boolean) => (win[t] ??= []).push({ f, capture: !!capture }), scrollTo() {} },
    setTimeout: (f: () => void, ms: number) => { const t = setTimeout(() => { timers.delete(t); f(); }, ms); timers.add(t); return t; },
    clearTimeout: (t: NodeJS.Timeout) => { clearTimeout(t); timers.delete(t); },
    setInterval: (f: () => void, ms: number) => { const t = setInterval(f, ms); intervals.add(t); return t; },
    // A browser adds these to every fetch of the page. Origin goes with all but GET and HEAD.
    fetch: (path: string, init: RequestInit = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const headers: Record<string, string> = { ...(init.headers as Record<string, string>), 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' };
      if (method !== 'GET' && method !== 'HEAD') headers.origin = `http://127.0.0.1:${port}`;
      return fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers });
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
    },
  };
  openTabs.add(tab);
  return tab;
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


test('CHECK ported: a pay tab gets to the review, Send now is disabled for 1.5 s, nothing is sent without a press, a second request is ignored', async () => {
  const w = await wallet();
  const holder = openTab(w.port, '#k=' + w.token);
  let payTab: Tab | null = null;
  let second: Tab | null = null;
  try {
    await until('holder tab', () => holder.view() === 'main');
    payTab = openTab(w.port, payHash());
    // The request waits on one line until the holder presses to look at it (13.8, key section point 7).
    await until('the waiting line', () => holder.el('pay-ask').hidden === false);
    assert.equal(holder.press(holder.el('pay-look')), true);
    await until('review', () => holder.view() === 'review');
    const send = holder.el('r-send');
    assert.equal(send.disabled, true);
    assert.equal(holder.el('r-web').hidden, false);
    assert.equal(holder.el('r-to').textContent, VAULT);
    assert.equal(holder.el('r-amount').textContent, '1,002 LMEOW');
    assert.equal(holder.el('r-door').hidden, false);
    assert.equal(holder.press(send), false);
    // A second request while the review is open changes nothing, from a link in the wallet page or from another pay tab.
    // The second tab's request waits in the program, and the page does not ask for it while the review is open.
    holder.hashchange(payHash({ to: STRANGER, memo: 'hello', amount: '1999' }));
    second = openTab(w.port, payHash({ amount: '1999' }));
    await until('the second tab waits in the program', () => /waits for its window/.test(second!.el('pay-wait').textContent));
    await sleep(300);
    assert.equal(holder.el('r-to').textContent, VAULT);
    assert.equal(holder.el('r-amount').textContent, '1,002 LMEOW');
    assert.equal(send.disabled, true);
    await sleep(1400);
    assert.equal(send.disabled, false);
    assert.equal(w.node.received.length, 0, 'nothing sent before the press');
    assert.equal(holder.press(send), true);
    await until('sent', () => holder.view() === 'sent');
    assert.equal(w.node.received.length, 1);
    assert.equal(w.node.received[0].amount, 1002n * COIN);
  } finally {
    second?.close();
    payTab?.close();
    holder.close();
    await w.close();
  }
});

test('CHECK ported: a pay review left open past its time sends nothing when Send now is pressed', async () => {
  // The wallet's clock is moved by the test, so the link runs out at a time the test sets (as in FIXED K8).
  let skew = 0;
  const w = await wallet({ doorVault: VAULT, clock: () => Date.now() + skew });
  const holder = openTab(w.port, '#k=' + w.token);
  let payTab: Tab | null = null;
  try {
    await until('holder tab', () => holder.view() === 'main');
    payTab = openTab(w.port, payHash());
    // The request waits on one line until the holder presses to look at it (13.8, key section point 7).
    await until('the waiting line', () => holder.el('pay-ask').hidden === false);
    assert.equal(holder.press(holder.el('pay-look')), true);
    await until('review', () => holder.view() === 'review');
    // Past the 1.5 second hold, then the wallet's clock goes past the link's time of 15 minutes.
    await sleep(1600);
    skew = 16 * 60_000;
    assert.equal(holder.press(holder.el('r-send')), true);
    await until('refusal', () => /ran out/.test(holder.el('msg').textContent));
    assert.equal(w.node.received.length, 0);
    assert.equal(w.node.posts, 0);
  } finally {
    payTab?.close();
    holder.close();
    await w.close();
  }
});
