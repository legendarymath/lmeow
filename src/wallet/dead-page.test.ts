// A page that outlives its wallet is dead. Another program may hold the port by then, and it gets nothing from the page.
// The page's own scripts run in a node:vm with a small stand in for the browser. No port is used here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const UI = join(import.meta.dirname, 'ui');
const read = (f: string) => readFileSync(join(UI, f), 'utf8').replace(/\r\n/g, '\n');
const HTML = read('index.html');
const APP_AT = HTML.indexOf('<div class="app" id="app">');
const APP_END = HTML.indexOf('<div class="diagram"');
const PASSWORD = 'maple tractor 47 violin';
const WORDS = Array.from({ length: 24 }, (_, i) => `word${i}`).join(' ');
const LOCKED = { network: 'regtest', prefix: 'rlmeow', node: 'http://n', hasWallet: true, address: 'rlmeow1x', unlocked: false, idleMinutes: 10, build: 3, update: false };
const CLOSED = 'The wallet has closed. Open it again from its icon.';

interface Field { name: string; value: string }
interface Sent { path: string; body: string; key: string; signal?: AbortSignal }
type Reply = (s: Sent) => unknown;

class El {
  id: string;
  hidden: boolean;
  textContent: string;
  className = '';
  disabled = false;
  checked = false;
  placeholder = '';
  dataset: Record<string, string> = {};
  fields: Field[] = [];
  children: unknown[] = [];
  on: Record<string, (e: unknown) => unknown> = {};
  parentElement = { dataset: {} as Record<string, string> };
  constructor(id: string, hidden = false, text = '') {
    this.id = id;
    this.hidden = hidden;
    this.textContent = text;
  }
  addEventListener(t: string, f: (e: unknown) => unknown) { this.on[t] = f; }
  querySelector() { return new El('part'); }
  querySelectorAll() { return []; }
  contains(o: unknown) { return o === this; }
  replaceChildren(...c: unknown[]) { this.children = c; }
  append(...c: unknown[]) { this.children.push(...c); }
  reset() { for (const f of this.fields) f.value = ''; }
}

// Lets every step that is ready run, without moving the clock.
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

const ok = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => structuredClone(body) });
const noNetwork = () => Promise.reject(new TypeError('Failed to fetch'));
const never = () => new Promise(() => {});

// The one stream of a page. The test breaks it, ends it or says something on it.
function stream() {
  const parts: Uint8Array[] = [Buffer.from(': open\n\n')];
  let state: 'open' | 'broken' | 'ended' = 'open';
  let wake = () => {};
  const reader = {
    read: async () => {
      for (;;) {
        if (parts.length) return { done: false, value: parts.shift() };
        if (state === 'broken') throw new TypeError('network error');
        if (state === 'ended') return { done: true };
        await new Promise<void>((r) => (wake = r));
      }
    },
  };
  return {
    answer: { ok: true, status: 200, body: { getReader: () => reader } },
    say: (t: string) => { parts.push(Buffer.from(t)); wake(); },
    break: () => { state = 'broken'; wake(); },
    end: () => { state = 'ended'; wake(); },
  };
}

function openPage(first: Reply, key = '#k=thekey') {
  const all = new Map<string, El>();
  const inApp = new Set<string>();
  for (const m of HTML.matchAll(/<(\w+)([^>]*?) id="([^"]+)"([^>]*)>([^<]*)/g)) {
    const attrs = m[2] + m[4];
    all.set(m[3], new El(m[3], /\shidden\b/.test(attrs), m[5]));
    if (m.index > APP_AT && m.index < APP_END) inApp.add(m[3]);
  }
  const fields: Field[] = [];
  for (const m of HTML.matchAll(/<form id="([^"]+)"[\s\S]*?<\/form>/g)) {
    for (const f of m[0].matchAll(/<(?:input|textarea)[^>]* name="([^"]+)"/g)) {
      const field = { name: f[1], value: '' };
      all.get(m[1])!.fields.push(field);
      fields.push(field);
    }
  }
  const app = all.get('app')!;
  let gone = false;
  app.replaceChildren = (...c: unknown[]) => {
    gone = true;
    app.children = c;
  };
  const inDocument = (id: string) => !gone || !inApp.has(id) || app.children.some((c) => c === all.get(id));

  let now = 0;
  let next = 1;
  const jobs = new Map<number, { at: number; every: number; f: () => void }>();
  const add = (every: boolean) => (f: () => void, ms: number) => {
    jobs.set(next, { at: now + ms, every: every ? ms : 0, f });
    return next++;
  };
  const clear = (id: number) => void jobs.delete(id);

  const sent: Sent[] = [];
  let reply = first;
  const store = new Map<string, string>();
  const win: Record<string, ((e: unknown) => unknown)[]> = {};
  const docOn: Record<string, (e: unknown) => unknown> = {};
  let closes = 0;
  const body = { dataset: {} as Record<string, string> };
  const location = { hash: key, pathname: '/' };
  const ctx: Record<string, unknown> = {
    document: {
      getElementById: (id: string) => (all.has(id) && inDocument(id) ? all.get(id) : null),
      body, title: '', visibilityState: 'visible', hasFocus: () => true,
      querySelectorAll: (q: string) => (q === 'input, textarea' && !gone ? fields : []),
      createElement: () => new El('new'),
      addEventListener: (t: string, f: (e: unknown) => unknown) => { docOn[t] = f; },
    },
    location,
    history: { replaceState: () => { location.hash = ''; } },
    sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    addEventListener: (t: string, f: (e: unknown) => unknown) => void (win[t] ??= []).push(f),
    scrollTo() {},
    close: () => closes++,
    setTimeout: add(false), setInterval: add(true), clearTimeout: clear, clearInterval: clear,
    fetch: (path: string, init: { body?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}) => {
      const s = { path, body: init.body ?? '', key: init.headers?.['x-wallet-token'] ?? '', signal: init.signal };
      sent.push(s);
      return Promise.resolve().then(() => reply(s));
    },
    FormData: class {
      form: El;
      constructor(f: El) { this.form = f; }
      entries() { return this.form.fields.map((f) => [f.name, f.value] as const)[Symbol.iterator](); }
    },
    Date: class extends Date {
      static now() { return 1_800_000_000_000 + now; }
    },
    AbortController, URLSearchParams, navigator: {}, console,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['pay-request.js', 'app.js']) vm.runInContext(read(f), ctx);

  const page = {
    sent, fields, jobs, app, store,
    el: (id: string) => all.get(id)!,
    view: () => body.dataset.view,
    closes: () => closes,
    holds: (r: Reply) => { reply = r; },
    fill: (form: string, values: Record<string, string>) => { for (const f of all.get(form)!.fields) if (f.name in values) f.value = values[f.name]; },
    submit: (form: string) => void all.get(form)!.on.submit({ currentTarget: all.get(form), preventDefault() {} }),
    press: (id: string) => void all.get(id)!.on.click({ currentTarget: all.get(id), target: all.get(id) }),
    hash: (h: string) => { location.hash = h; for (const f of win.hashchange) f({}); },
    window: (t: string) => { for (const f of win[t] ?? []) f({ type: t, target: null }); },
    doc: (t: string) => void docOn[t]?.({ type: t, preventDefault() {} }),
    // Moves the clock and lets the page work after every timer.
    pass: async (ms: number) => {
      const end = now + ms;
      for (;;) {
        const due = [...jobs].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, j] = due;
        now = j.at;
        if (j.every) j.at += j.every;
        else jobs.delete(id);
        j.f();
        await settle();
      }
      now = end;
    },
  };
  return page;
}
type Page = ReturnType<typeof openPage>;

// The wallet, locked, with its stream open.
function wallet(state: object = LOCKED) {
  const line = stream();
  const reply: Reply = (s) => (s.path === '/api/alive' ? line.answer : s.path === '/api/state' ? ok(state) : s.path === '/api/pay/next' ? ok({ request: null }) : ok({}));
  return { line, reply };
}

// Another program that took the port. It writes down what it gets, says the wallet is locked, and keeps every stream open.
function stranger(p: Page) {
  const from = p.sent.length;
  p.holds((s) => (s.path === '/api/alive' ? stream().answer : ok(s.path === '/api/state' ? LOCKED : { ...LOCKED, unlocked: true, request: null, balance: '1', items: [] })));
  return () => p.sent.slice(from).map((s) => `${s.path} ${s.key} ${s.body}`.trim());
}

// Everything a person or the browser can still do to a page.
async function everything(p: Page): Promise<void> {
  await p.pass(60_000);
  for (const form of ['f-unlock', 'f-restore', 'f-send']) {
    p.fill(form, { password: PASSWORD, password2: PASSWORD, phrase: WORDS, to: 'x', amount: '1' });
    p.submit(form);
    await settle();
  }
  p.hash('#k=anotherkey');
  p.hash('#pay=1&network=regtest&to=x&amount=1&expires=1800000900');
  for (const t of ['focus', 'blur', 'click', 'keydown']) p.window(t);
  for (const t of ['visibilitychange', 'copy', 'cut', 'dragstart']) p.doc(t);
  await p.pass(60_000);
}

function isDead(p: Page, rest = 'closed'): void {
  assert.deepEqual(p.app.children, [p.el(rest)], 'every form and view is out of the document');
  assert.equal(p.el(rest).hidden, false);
  assert.equal(p.jobs.size, 0, 'no timer is left');
  assert.equal(p.store.size, 0, 'the session key is dropped');
  assert.equal(p.closes(), 1, 'the page tried to close its window');
  assert.ok(p.sent.every((s) => s.signal?.aborted), 'every call is cut off');
}

async function atUnlock() {
  const w = wallet();
  const p = openPage(w.reply);
  await settle();
  assert.equal(p.view(), 'unlock');
  p.fill('f-unlock', { password: PASSWORD });
  p.fill('f-restore', { phrase: WORDS, password: PASSWORD });
  return { w, p };
}

for (const how of ['break', 'end'] as const) {
  test(`the stream comes to its ${how} first: a stranger on the port gets not one request and no password`, async () => {
    const { w, p } = await atUnlock();
    w.line[how]();
    const got = stranger(p);
    await settle();
    const typed = p.fields.map((f) => f.value).join('');
    await everything(p);
    assert.deepEqual(got(), []);
    assert.equal(typed, '', 'what was typed is gone at once');
    isDead(p);
  });
}

test('a call fails first, with the stream still open: the same', async () => {
  const { w, p } = await atUnlock();
  p.holds(noNetwork);
  p.submit('f-unlock');
  await settle();
  const got = stranger(p);
  w.line.say('event: newer\ndata: 1\n\n');
  await everything(p);
  assert.deepEqual(got(), []);
  isDead(p);
});

test('the stream and a call break in the same tick: the same', async () => {
  const { w, p } = await atUnlock();
  p.holds(noNetwork);
  p.submit('f-unlock');
  w.line.break();
  const from = p.sent.length;
  await settle();
  const got = stranger(p);
  await everything(p);
  assert.equal(p.sent.length, from);
  assert.deepEqual(got(), []);
  isDead(p);
});

test('a call is on its way when the stream breaks: it is cut off, and an answer that still comes is not read', async () => {
  const { w, p } = await atUnlock();
  let answer: (v: unknown) => void = () => {};
  p.holds(() => new Promise((r) => (answer = r)));
  p.submit('f-unlock');
  await settle();
  w.line.break();
  await settle();
  const got = stranger(p);
  let opened = 0;
  answer({ ok: true, status: 200, json: async () => { opened++; return { ...LOCKED, hasWallet: false }; } });
  await settle();
  await everything(p);
  assert.equal(opened, 0, 'the answer was not read');
  assert.deepEqual(got(), []);
  isDead(p);
});

test('the newer event and then the break: a text that promises nothing, and dead in every other way', async () => {
  const { w, p } = await atUnlock();
  w.line.say('event: ne');
  await settle();
  w.line.say('wer\ndata: 1\n\n');
  await settle();
  const got = stranger(p);
  w.line.break();
  await everything(p);
  assert.deepEqual(got(), []);
  assert.equal(p.el('pay-wait').textContent, 'This window has stopped. A newer LMEOW Wallet is starting. If it does not open, start the wallet again from its icon.');
  isDead(p, 'pay-wait');
});

test('an answer that breaks off in the middle is a broken connection. An error status and an answer that is no JSON are not', async () => {
  const { w, p } = await atUnlock();
  p.holds((s) => (s.path === '/api/unlock' ? ok({ error: 'That password does not open this wallet. Check it and try again.' }, 400) : w.reply(s)));
  p.submit('f-unlock');
  await settle();
  assert.match(p.el('msg').textContent, /That password does not open this wallet/);
  p.holds((s) => (s.path === '/api/unlock' ? { ok: false, status: 500, json: async () => JSON.parse('<') } : w.reply(s)));
  p.submit('f-unlock');
  await settle();
  assert.equal(p.view(), 'unlock');
  assert.equal(p.closes(), 0);
  assert.equal(p.app.children.length, 0);
  p.holds(() => ({ ok: true, status: 200, json: () => noNetwork() }));
  p.submit('f-unlock');
  await settle();
  const got = stranger(p);
  await everything(p);
  assert.deepEqual(got(), []);
  isDead(p);
});

test('a wallet that says nothing for 30 seconds with the stream open does not end the page', async () => {
  const { w, p } = await atUnlock();
  let late: (v: unknown) => void = () => {};
  p.holds((s) => (s.path === '/api/unlock' ? new Promise((r) => (late = r)) : never()));
  p.submit('f-unlock');
  await p.pass(30_000);
  assert.equal(p.view(), 'unlock');
  assert.equal(p.closes(), 0);
  assert.equal(p.app.children.length, 0);
  assert.ok(p.sent.every((s) => !s.signal?.aborted));
  p.holds((s) => (s.path === '/api/balance' ? ok({ balance: '5' }) : s.path === '/api/history' ? ok({ items: [] }) : w.reply(s)));
  late(ok({ ...LOCKED, unlocked: true }));
  await settle();
  assert.equal(p.view(), 'main', 'the late answer is taken');
});

test('a text far too long is refused in the page, because the wallet would cut the connection', async () => {
  const { p } = await atUnlock();
  p.fill('f-unlock', { password: 'a'.repeat(20_000) });
  p.submit('f-unlock');
  await settle();
  assert.equal(p.sent.filter((s) => s.path === '/api/unlock').length, 0);
  assert.equal(p.el('msg').textContent, 'That text is too long.');
  assert.equal(p.view(), 'unlock');
});

test('a tab that has no key yet gets its one stream with the key, and a reload keeps the key in the tab', async () => {
  const w = wallet();
  const p = openPage(noNetwork, '');
  await settle();
  assert.equal(p.sent.length, 0);
  p.holds(w.reply);
  p.hash('#k=thekey');
  await settle();
  assert.equal(p.view(), 'unlock');
  assert.equal(p.sent.filter((s) => s.path === '/api/alive').length, 1);
  p.window('beforeunload');
  w.line.break();
  await settle();
  assert.equal(p.store.get('lmeow-k'), 'thekey');
  const got = stranger(p);
  await everything(p);
  assert.deepEqual(got(), []);
});

test('the stream is opened once', async () => {
  const { p } = await atUnlock();
  await p.pass(120_000);
  assert.equal(p.sent.filter((s) => s.path === '/api/alive').length, 1);
});

test('the 24 words on the screen go with the page', async () => {
  const w = wallet({ ...LOCKED, hasWallet: false });
  const p = openPage((s) => (s.path === '/api/create/start' ? ok({ words: WORDS.split(' '), ask: [1, 2, 3] }) : w.reply(s)));
  await settle();
  p.press('go-create');
  await settle();
  assert.equal(p.view(), 'words');
  p.el('words').textContent = WORDS;
  w.line.break();
  await settle();
  assert.equal(p.el('words').textContent, '');
  assert.equal(p.el('words').children.length === 0 || p.app.children.length === 1, true);
  isDead(p);
});

test('a page without a stream or with a key of an earlier start never shows a form', async () => {
  // The key is old. The wallet answers 401 to both, and the page says that it lost its key.
  const old = openPage(() => ok({ error: 'This page is missing its session key.' }, 401));
  await settle();
  assert.equal(old.view(), 'nokey');
  assert.equal(old.closes(), 0);
  // No stream for any other reason: the page has no sign of life, so it does not work.
  const full = openPage((s) => (s.path === '/api/alive' ? ok({ error: 'Too many wallet pages are open.' }, 429) : wallet().reply(s)));
  await settle();
  isDead(full);
});

test('the words of the dead page stand in the page itself', () => {
  assert.match(HTML, new RegExp(`<section id="closed" role="alert" hidden>\\s*<p class="lead">${CLOSED.replaceAll('.', '\\.')}</p>\\s*<p class="hint">If you were sending a transfer, look at the history before you send it again\\.</p>\\s*<p class="hint">You can close this window\\.</p>\\s*</section>`));
  const app = read('app.js');
  assert.equal(app.match(/\bfetch\(/g)?.length, 1, 'every call goes through one place');
  assert.doesNotMatch(app, /EventSource|XMLHttpRequest|WebSocket|sendBeacon/);
});
