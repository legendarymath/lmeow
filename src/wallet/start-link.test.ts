// A start from a pay link: Windows starts the packed wallet with "lmeow:pay=1&..." as an argument (docs/SPEC.md 13.8).
// The link is untrusted, other arguments may stand beside it, and all it can ever do is offer a request for a review.
// Every folder is a temp folder, every port is a free one, and no window opens.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import { COIN, encodeAddress, getParams } from '../core/index.ts';
import * as desktop from './desktop.ts';
import type { DesktopOptions, Screen } from './desktop.ts';
import { startFakeNode } from './fake-node.ts';
import { encryptKeystore, writeKeystore } from './keystore.ts';
import * as proofs from './proof.ts';
import { PAY_NEXT_PATH, PAY_OFFER_MAX, PAY_OFFER_PATH, UI_PORT } from './server.ts';
import { readStart } from './start-link.ts';
import * as update from './update.ts';

const params = getParams('regtest');
const PHRASE = Array(23).fill('abandon').join(' ') + ' art';
const PASSWORD = 'correct horse 9';
const VAULT = encodeAddress(params, new Uint8Array(32).fill(9));
const MEMO = `lmeow-door:1:${base58.encode(ed25519.getPublicKey(new Uint8Array(32).fill(1)))}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function payText(over: Record<string, string> = {}): string {
  return new URLSearchParams({ pay: '1', network: 'regtest', to: VAULT, amount: '1002', memo: MEMO, expires: String(Math.floor(Date.now() / 1000) + 900), ...over }).toString();
}

const children = new Set<ChildProcess>();
after(() => {
  for (const c of children) c.kill();
});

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
  const home = mkdtempSync(join(tmpdir(), 'lmeow-link-'));
  const log = console.log;
  console.log = () => {};
  try {
    await f(home);
  } finally {
    console.log = log;
    const mine = [...children];
    for (const c of mine) c.kill();
    await until('the test programs ended', () => mine.every((c) => !children.has(c)));
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const portOf = (s: Server) => (s.address() as AddressInfo).port;
const listen = (s: Server, port = 0) => new Promise<void>((r) => s.listen(port, '127.0.0.1', r));
const shut = (s: Server) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); });

async function freePort(): Promise<number> {
  const s = createServer();
  await listen(s);
  const port = portOf(s);
  await shut(s);
  assert.notEqual(port, UI_PORT);
  return port;
}

function call(port: number, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, agent: false, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers } }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: t.startsWith('{') ? JSON.parse(t) : {} }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const keyIn = (file: string) => /#k=([A-Za-z0-9_-]+)"/.exec(readFileSync(file, 'utf8'))![1];
const next = async (port: number, key: string) => (await call(port, 'GET', PAY_NEXT_PATH, { 'x-wallet-token': key, 'x-wallet-poll': '1' })).body.request;

// The page of a window: it holds its stream open. An offer of a second start waits until the page of its window does that.
function holdPage(port: number, key: string): Promise<() => void> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/alive', agent: false, headers: { 'x-wallet-token': key } }, (res) => {
      res.on('error', () => {});
      res.resume();
      resolve(() => req.destroy());
    });
    req.on('error', reject);
    req.end();
  });
}

// A wallet in this process. shown holds the key of each window it opened.
async function wallet(home: string, more: Partial<DesktopOptions> = {}) {
  const shown: string[] = [];
  const screen: Screen = { page: (f) => { shown.push(keyIn(f)); return 'window'; }, browser() {}, notice() {} };
  const port = more.port ?? await freePort();
  const d = await desktop.startDesktop({ params, walletFile: join(home, 'w.json'), nodeUrl: 'http://127.0.0.1:1', home, open: true, windowWaitMs: 60_000, doorVault: VAULT, build: 2, screen, ...more, port });
  assert.ok(d, 'the test wallet has its port');
  return { d, port, shown };
}

// A start in a process of its own, as Windows makes it. It writes down what it showed.
const PROGRAM = `
const o = JSON.parse(process.env.T_OPTS);
const { runDesktop } = await import(o.dir + '/desktop.ts');
const { getParams } = await import(o.dir + '/../core/index.ts');
console.log = () => {};
const tell = (what) => (arg) => { process.stdout.write(JSON.stringify({ what, arg }) + '\\n'); return 'window'; };
await runDesktop({ params: getParams('regtest'), walletFile: o.home + '/w.json', nodeUrl: 'http://127.0.0.1:1', home: o.home, open: true, port: o.port, windowWaitMs: 60000, build: 2, ...o.more, screen: { page: tell('page'), browser: tell('browser'), notice: tell('notice') } });
`;

function run(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.add(child);
  const p = { shown: [] as { what: string; arg: any }[], code: null as number | null, on: true, err: '' };
  let rest = '';
  child.stderr!.on('data', (c) => (p.err += c));
  child.stdout!.on('data', (c) => {
    const lines = (rest + c).split('\n');
    rest = lines.pop()!;
    for (const l of lines) if (l[0] === '{') p.shown.push(JSON.parse(l));
  });
  child.on('close', (code) => {
    p.code = code;
    p.on = false;
    children.delete(child);
  });
  return p;
}

const program = (home: string, port: number, more: object) =>
  run(['--input-type=module', '-e', PROGRAM], { T_OPTS: JSON.stringify({ dir: pathToFileURL(import.meta.dirname).href, home, port, more: { doorVault: VAULT, ...more } }) });

// 1. The arguments.

const BESIDE: string[][] = [
  ['--network', 'regtest'], ['--node', 'http://evil.example'], ['--wallet', 'C:\\evil.json'], ['--door-vault', VAULT], ['--fee', '5'], ['--memo', 'x'],
  ['--no-open'], ['--help'], ['-h'], ['--dice'], ['--no-such-flag', '1'], ['--node'], ['ui'], ['send', VAULT, '5'], ['new'], ['lmeow:pay=1&second=1'],
];

test('with a link every other argument is ignored, before it and after it', () => {
  const text = payText();
  const want = { linked: true, offer: text, args: [] };
  assert.deepEqual(readStart([`lmeow:${text}`], true), want);
  for (const more of BESIDE) {
    assert.deepEqual(readStart([`lmeow:${text}`, ...more], true), want, `after: ${more.join(' ')}`);
    if (!more[0].startsWith('lmeow:')) assert.deepEqual(readStart([...more, `lmeow:${text}`], true), want, `before: ${more.join(' ')}`);
  }
  assert.deepEqual(readStart([...BESIDE.slice(0, -1).flat(), `lmeow:${text}`, ...BESIDE.flat()], true), want);
  for (const s of ['LMEOW:', 'Lmeow:', 'lMeOw:']) assert.deepEqual(readStart([s + text], true), want, s);
});

test('an argument with lmeow: in the middle is no link, and from source there is no link start', () => {
  for (const a of ['x lmeow:pay=1', ' lmeow:pay=1', '--memo=lmeow:pay=1', 'lmeow', 'lmeow-door:1:x', 'tlmeow:pay=1', '\u017flmeow:', '"lmeow:pay=1']) {
    assert.deepEqual(readStart([a, '--no-open'], true), { linked: false, offer: null, args: [a, '--no-open'] }, a);
  }
  assert.deepEqual(readStart([], true), { linked: false, offer: null, args: [] });
  assert.deepEqual(readStart(['lmeow:pay=1', '--help'], false), { linked: false, offer: null, args: ['lmeow:pay=1', '--help'] });
});

test('a link that is too long offers nothing, and the other arguments still do not count', () => {
  const most = 'a'.repeat(PAY_OFFER_MAX);
  assert.deepEqual(readStart(['lmeow:' + most, '--no-open'], true), { linked: true, offer: most, args: [] });
  assert.deepEqual(readStart(['lmeow:' + most + 'b', '--no-open'], true), { linked: true, offer: null, args: [] });
  // The first link counts, also when it is a bad one.
  assert.deepEqual(readStart(['lmeow:' + most + 'b', 'lmeow:pay=1'], true), { linked: true, offer: null, args: [] });
});

// main.ts itself, told that it is packed. What would open a port, a window or the installed copy is replaced, and it is
// told that it is packed only when all three are, so it can never start a real wallet.
const HERE = (f: string) => pathToFileURL(join(import.meta.dirname, f)).href;
const TELL = "const tell = (what, arg) => process.stdout.write(JSON.stringify({ what, arg }) + '\\n'); globalThis.T_SAFE = (globalThis.T_SAFE ?? 0) + 1;";
const STUBS: Record<string, string> = {
  'node:sea': "export const isSea = () => globalThis.T_SAFE === 3 && process.env.T_PACKED === '1';",
  './server.ts': `${TELL} export const UI_PORT = 0; export const startUiServer = async () => { tell('server'); throw new Error('no server here'); };`,
  './install.ts': `${TELL} export const installSelf = async () => tell('install');`,
  './desktop.ts': `${TELL} export * from ${JSON.stringify(HERE('desktop.ts'))};
    export const buildSettings = () => ({ network: 'regtest', node: 'http://127.0.0.1:1', build: 7 });
    export const holdWindow = async () => tell('hold');
    export const realScreen = () => ({ page: (f) => tell('page', f), browser: (f) => tell('browser', f), notice: (t) => tell('notice', t) });
    export const runDesktop = async ({ params, ...o }) => { tell('run', { ...o, network: params.name }); return false; };`,
};
const HOOK = `data:text/javascript,${encodeURIComponent(`import { registerHooks } from 'node:module';
const stubs = ${JSON.stringify(STUBS)};
registerHooks({
  resolve: (s, c, n) => (c.parentURL === ${JSON.stringify(HERE('main.ts'))} && s in stubs ? { url: 'stub:' + encodeURIComponent(s), shortCircuit: true } : n(s, c)),
  load: (u, c, n) => (u.startsWith('stub:') ? { format: 'module', source: stubs[decodeURIComponent(u.slice(5))], shortCircuit: true } : n(u, c)),
});`)}`;

async function mainWith(home: string, args: string[], packed = true) {
  const p = run(['--import', HOOK, join(import.meta.dirname, 'main.ts'), ...args], { T_PACKED: packed ? '1' : '0', LMEOW_WALLET_HOME: home, NODE_OPTIONS: '' });
  await until('main ends', () => !p.on);
  return p;
}

test('the packed program with a link starts exactly as with no arguments, and carries the offer', () => withHome(async (home) => {
  const text = payText();
  const plain = await mainWith(home, []);
  assert.equal(plain.shown.length, 1, plain.err);
  assert.equal(plain.shown[0].arg.build, 7);
  assert.equal(plain.shown[0].arg.open, true);
  assert.equal(plain.shown[0].arg.network, 'regtest');
  const evil = ['--network', 'main', '--node', 'http://evil.example', '--wallet', join(home, 'evil.json'), '--door-vault', VAULT, '--fee', '1', '--memo', 'x', '--no-open', '--help'];
  for (const args of [[`lmeow:${text}`], [`lmeow:${text}`, ...evil, 'lmeow:pay=2'], [...evil, `LMEOW:${text}`]]) {
    const p = await mainWith(home, args);
    assert.equal(p.code, 0, p.err);
    assert.deepEqual(p.shown, [{ what: 'run', arg: { ...plain.shown[0].arg, payOffer: text } }], args.join(' '));
  }
  // Too long: the plain start.
  assert.deepEqual((await mainWith(home, ['lmeow:' + 'a'.repeat(PAY_OFFER_MAX + 1), ...evil])).shown, plain.shown);
  // settings.json counts as on a plain start.
  writeFileSync(join(home, 'settings.json'), '{"node":"http://127.0.0.1:2"}');
  const set = await mainWith(home, [`lmeow:${text}`, '--node', 'http://evil.example']);
  assert.equal(set.shown[0].arg.nodeUrl, 'http://127.0.0.1:2');
  // A start that fails says so in a window, as a double click does.
  writeFileSync(join(home, 'settings.json'), '{');
  const bad = await mainWith(home, [`lmeow:${text}`]);
  assert.deepEqual(bad.shown.map((s) => s.what), ['notice', 'hold']);
  assert.match(bad.shown[0].arg, /settings\.json is not valid/);
}));

test('the program from source takes a link for an unknown command', () => withHome(async (home) => {
  const p = await mainWith(home, ['lmeow:pay=1'], false);
  assert.equal(p.code, 1);
  assert.deepEqual(p.shown, []);
  assert.match(p.err, /Unknown command "lmeow:pay=1"/);
}));

// 2. No wallet runs.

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

test('no wallet runs: the offer is in its place when the window opens, the first view shows the line, and the review comes after the unlock and a press', () => withHome(async (home) => {
  writeKeystore(join(home, 'w.json'), encryptKeystore(params, PHRASE, PASSWORD, { N: 1 << 12, r: 8, p: 1 }));
  const node = await startFakeNode(params, 2000n * COIN, 0);
  const w = await wallet(home, { nodeUrl: node.url, payOffer: payText() });
  const tab = openTab(w.port, w.shown[0]);
  try {
    assert.equal(w.shown.length, 1);
    await until('the waiting line on the unlock view', () => tab.view() === 'unlock' && tab.el('pay-ask').hidden === false);
    tab.fire('pay-look', 'click');
    assert.equal(tab.view(), 'unlock', 'a link opens no review of a locked wallet');
    assert.equal((await call(w.port, 'GET', '/api/state', { 'x-wallet-token': w.shown[0], 'x-wallet-poll': '1' })).body.unlocked, false, 'a link unlocks nothing');
    tab.fire('f-unlock', 'submit');
    await until('the main view', () => tab.view() === 'main');
    await sleep(300);
    assert.equal(tab.view(), 'main', 'the review opened by itself');
    tab.fire('pay-look', 'click');
    await until('the review', () => tab.view() === 'review');
    assert.equal(tab.el('r-to').textContent, VAULT);
    assert.equal(tab.el('r-amount').textContent, '1,002 LMEOW');
    assert.equal(tab.el('r-web').hidden, false);
    assert.equal(tab.el('r-send').disabled, true);
    assert.equal(node.posts, 0, 'a link sent something');
  } finally {
    tab.close();
    await w.d.close();
    await node.close();
  }
}));

test('no wallet runs: a link the check refuses is dropped and the wallet opens as always', () => withHome(async (home) => {
  for (const bad of ['', 'pay=1\n', 'pay=1&memo=caf\u00e9', 'pay=1\u0000', 'a'.repeat(PAY_OFFER_MAX + 1)]) {
    const w = await wallet(home, { payOffer: bad });
    try {
      assert.equal(w.shown.length, 1);
      assert.equal(await next(w.port, w.shown[0]), null, JSON.stringify(bad.slice(0, 20)));
      // The place is free for the next one.
      assert.equal(await update.handOffer(w.port, 'pay=1', 1500, proofs.readSecret(home)), true);
      assert.equal(await next(w.port, w.shown[0]), 'pay=1');
    } finally {
      await w.d.close();
    }
  }
}));

test('a link that is no payment request reaches the page, which says why it does not take it', () => withHome(async (home) => {
  const w = await wallet(home, { payOffer: 'pay=2&k=abc' });
  const tab = openTab(w.port, w.shown[0]);
  try {
    await until('the sentence', () => /^The wallet refused this payment link because /.test(tab.el('msg').textContent));
    assert.equal(tab.el('pay-ask').hidden, true);
  } finally {
    tab.close();
    await w.d.close();
  }
}));

// 3. A wallet of ours runs.

test('the same or a newer build runs: it gets the offer, and the second start opens its window and ends with 0', () => withHome(async (home) => {
  for (const build of [2, 3]) {
    const w = await wallet(home, { build });
    try {
      const text = payText({ amount: String(build) });
      const p = program(home, w.port, { payOffer: text });
      await until('the second start ends', () => !p.on);
      assert.equal(p.code, 0, p.err);
      assert.deepEqual(p.shown, [{ what: 'page', arg: join(home, desktop.OPEN_FILE) }], 'the second start opens the window');
      assert.equal(p.err, '');
      assert.equal(w.shown.length, 1, 'the running wallet opened a window too');
      await holdPage(w.port, w.shown[0]);
      assert.equal(await next(w.port, w.shown[0]), null, 'the older window gets no offer while the new one is on its way');
      await holdPage(w.port, w.shown[0]);
      assert.equal(await next(w.port, w.shown[0]), text);
      assert.equal(await next(w.port, w.shown[0]), null);
    } finally {
      await w.d.close();
    }
  }
}));

test('the offer of a newer start replaces the one no page fetched, a bad one is dropped and replaces nothing, and the window opens', () => withHome(async (home) => {
  const [first, second] = [payText({ amount: '3' }), payText({ amount: '4' })];
  for (const [held, link, want] of [[first, second, second], [first, 'caf\u00e9', first], [first, undefined, first], [undefined, 'caf\u00e9', null], [undefined, undefined, null]] as const) {
    const w = await wallet(home, { payOffer: held });
    try {
      const p = program(home, w.port, link === undefined ? {} : { payOffer: link });
      await until('the second start ends', () => !p.on);
      assert.equal(p.code, 0, p.err);
      assert.deepEqual(p.shown, [{ what: 'page', arg: join(home, desktop.OPEN_FILE) }]);
      assert.equal(w.shown.length, 1);
      for (let i = 0; i < 2; i++) await holdPage(w.port, w.shown[0]);
      assert.equal(await next(w.port, w.shown[0]), want);
    } finally {
      await w.d.close();
    }
  }
}));

test('an older build runs: the takeover keeps the offer', () => withHome(async (home) => {
  const port = await freePort();
  const old = program(home, port, { build: 1 });
  await until('the older wallet', () => old.shown[0]);
  const text = payText();
  const p = program(home, port, { payOffer: text });
  const page = await until('the new wallet shows its page', () => p.shown[0]);
  await until('the older one ended', () => !old.on);
  assert.equal(page.what, 'page');
  assert.equal(await next(port, keyIn(page.arg)), text);
}));

// The published wallet knows no hello and no offer. It writes down every request.
function published(seen: string[]): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${body}`.trim());
      if (req.url === '/') res.end('<title>LMEOW wallet</title>');
      else res.writeHead(404).end('{}');
    });
  });
}

test('the launch day wallet runs: the waiting window keeps the offer, and the old wallet is never sent it', () => withHome(async (home) => {
  const seen: string[] = [];
  const s = published(seen);
  await listen(s);
  const port = portOf(s);
  const text = payText();
  const p = program(home, port, { payOffer: text });
  try {
    const page = await until('the waiting window', () => p.shown[0]);
    assert.ok(readFileSync(page.arg, 'utf8').includes(desktop.CLOSE_OLDER));
    await sleep(1200);
  } finally {
    await shut(s);
  }
  const open = join(home, desktop.OPEN_FILE);
  const key = await until('the new wallet', () => { try { return keyIn(open); } catch { return null; } });
  assert.equal(await next(port, key), text);
  assert.ok(seen.length > 0 && seen.every((l) => l === 'GET /hello' || l === 'GET /'), seen.join(' | '));
}));

test('of two starts that waited for the launch day wallet, the second gives its offer to the first', () => withHome(async (home) => {
  const s = published([]);
  await listen(s);
  const port = portOf(s);
  const text = payText();
  const p = program(home, port, { payOffer: text });
  await until('the waiting window', () => p.shown[0]);
  await shut(s);
  // Another start of the new file has the port first.
  const w = await wallet(home, { port });
  try {
    await until('the second start ends', () => !p.on);
    assert.equal(p.code, 0, p.err);
    assert.equal(await next(port, w.shown[0]), text);
  } finally {
    await w.d.close();
  }
}));

// 4. A stranger holds the port.

test('a stranger on the port gets no offer: the warning, and only the questions of every start', () => withHome(async (home) => {
  // It claims to be the wallet, and a file of an earlier wallet still lies in the folder.
  proofs.writeSecret(home, proofs.makeSecret());
  const seen: string[] = [];
  const s = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${body}`.trim());
      res.end(req.url === '/hello' ? JSON.stringify({ nonce: 'ab'.repeat(32) }) : '{"wallet":"lmeow","build":2}');
    });
  });
  await listen(s);
  try {
    const p = program(home, portOf(s), { payOffer: payText() });
    await until('the start ends', () => !p.on);
    assert.deepEqual(p.shown, [{ what: 'notice', arg: desktop.portTaken(portOf(s)) }]);
    assert.ok(seen.length > 0 && seen.every((l) => l === 'GET /hello' || l === 'GET /build'), seen.join(' | '));
    assert.equal(await update.handOffer(portOf(s), payText(), 1500, proofs.readSecret(home)), false);
    assert.ok(!seen.some((l) => l.includes(PAY_OFFER_PATH)));
  } finally {
    await shut(s);
  }
}));

test('the offer goes only over the connection that carried the proof: when that one is gone it goes nowhere', () => withHome(async () => {
  const secret = proofs.makeSecret();
  for (const cut of [false, true]) {
    const seen: string[] = [];
    let connections = 0;
    const s = createServer((req, res) => {
      req.resume();
      seen.push(req.url!);
      if (req.url === '/hello') return void res.end(JSON.stringify({ nonce: 'cd'.repeat(32) }));
      if (req.url !== '/build') return void res.end('{"offer":1}');
      const q = { port: portOf(s), route: '/build', value: '1', asker: String(req.headers['x-lmeow-proof']).split('.')[0], answerer: 'cd'.repeat(32) };
      const body = '{"wallet":"lmeow","build":2}';
      res.setHeader('x-lmeow-proof', proofs.answerProof(secret, q, body));
      // The wallet ends right after its answer, and whatever comes next is on a new connection.
      if (cut) res.setHeader('connection', 'close');
      res.end(body);
    });
    s.on('connection', () => connections++);
    await listen(s);
    try {
      assert.equal(await update.handOffer(portOf(s), payText(), 1500, secret), !cut);
      assert.deepEqual(seen, cut ? ['/hello', '/build'] : ['/hello', '/build', PAY_OFFER_PATH]);
      assert.equal(connections, 1);
    } finally {
      await shut(s);
    }
  }
}));
