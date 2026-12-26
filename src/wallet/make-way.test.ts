// A newer wallet takes the place of an older one. What the person reads in each case, and how short the gap on the port is.
// Every folder is a temp folder and every port is a free one.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getParams } from '../core/index.ts';
import * as desktop from './desktop.ts';
import * as proofs from './proof.ts';
import { startUiServer } from './server.ts';
import * as update from './update.ts';

const params = getParams('regtest');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TITLE = '<title>LMEOW wallet</title>';
const BUSY = 'The older LMEOW Wallet is busy. Look at its window first. Wait for a transfer that is still being sent. If it shows 24 new words, write them on paper and finish there. When it is done, the new wallet opens here by itself. If you close the older window before that, look at the history in the new wallet before you send anything again.';
const PUBLISHED = 'If it is sending a transfer, wait until that is done.';
const STILL = 'Still waiting.';

const children = new Set<ChildProcess>();
after(() => {
  for (const c of children) c.kill();
});

async function until<T>(what: string, f: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out: ' + what);
    await sleep(25);
  }
}

async function withHome(f: (home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'lmeow-way-'));
  try {
    await f(home);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

// An older wallet that answers /quit as the test says. build null is the published wallet.
async function older(home: string, build: number | null, quit: () => 'yes' | 'busy' = () => 'busy') {
  const secret = proofs.makeSecret();
  if (build !== null) proofs.writeSecret(home, secret);
  const given = new WeakMap<Socket, string>();
  let port = 0;
  let said: () => void = () => {};
  const yes = new Promise<void>((r) => (said = r));
  const s = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    if (build === null) return void (req.url === '/' ? res.end(TITLE) : res.writeHead(404).end('{}'));
    if (req.url === '/hello') {
      given.set(req.socket, proofs.freshNumber());
      return void res.end(JSON.stringify({ nonce: given.get(req.socket) }));
    }
    const q = { port, route: req.url!, value: String(req.headers['x-lmeow-program']), asker: String(req.headers['x-lmeow-proof']).split('.')[0], answerer: given.get(req.socket)! };
    const answer = req.url === '/quit' ? quit() : null;
    const body = JSON.stringify({ wallet: 'lmeow', ...(answer === null ? { build } : answer === 'yes' ? { quitting: true } : { quitting: false, busy: true }) });
    res.setHeader('x-lmeow-proof', proofs.answerProof(secret, q, body));
    res.statusCode = answer === 'busy' ? 409 : 200;
    res.end(body, () => { if (answer === 'yes') said(); });
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  port = (s.address() as AddressInfo).port;
  const close = () => { s.closeAllConnections(); return new Promise<void>((r) => s.close(() => r())); };
  return { port, yes, close };
}

// A newer start in this process. The port is never free for it, so it never becomes the wallet.
function newer(home: string, port: number, more: object) {
  const notices: string[] = [];
  const pages: string[] = [];
  const done = desktop.runDesktop({
    params, walletFile: join(home, 'w.json'), nodeUrl: 'http://127.0.0.1:1', home, open: true, port, build: 2, reopenMs: 300, ...more,
    screen: { page: (f) => { pages.push(f); return 'window' as const; }, browser() {}, notice: (t) => void notices.push(t) },
  });
  const text = () => (pages[0] && existsSync(pages[0]) ? readFileSync(pages[0], 'utf8') : '');
  return { notices, pages, done, text };
}

test('a proven older wallet that is busy: the window says so, and says something else when it is not', () => withHome(async (home) => {
  const w = await older(home, 1);
  try {
    const n = newer(home, w.port, { takeoverMs: 4000, stillMs: 1500 });
    const first = await until('the waiting window', n.text);
    assert.ok(first.includes(BUSY), first);
    assert.ok(!first.includes(STILL));
    await until('the line after a while', () => n.text().includes(STILL) && n.text().includes(BUSY));
    await n.done;
    assert.equal(n.pages.length, 1);
  } finally {
    await w.close();
  }
}));

test('the published wallet: wait for a transfer first, then close it, and a plain line after a while', () => withHome(async (home) => {
  assert.equal(desktop.STILL_MS, 60_000);
  const w = await older(home, null);
  try {
    const n = newer(home, w.port, { takeoverMs: 4000, stillMs: 1500 });
    const first = await until('the waiting window', n.text);
    assert.ok(first.includes(desktop.CLOSE_OLDER) && first.includes(PUBLISHED), first);
    assert.ok(first.indexOf(PUBLISHED) < first.indexOf('close'), 'the sentence comes before the advice to close');
    assert.ok(!first.includes(STILL) && !first.includes('is busy'));
    await until('the line after a while', () => n.text().includes(STILL));
    await n.done;
  } finally {
    await w.close();
  }
}));

test('a stranger that wins the port after the yes: the warning, and no window that says a wallet opens', () => withHome(async (home) => {
  const w = await older(home, 1, () => 'yes');
  const stranger = createServer((_q, res) => void res.end('{"wallet":"lmeow","build":9}'));
  try {
    const n = newer(home, w.port, {});
    await w.yes;
    void w.close();
    await new Promise<void>((r) => stranger.listen(w.port, '127.0.0.1', r));
    await n.done;
    assert.deepEqual(n.notices, [desktop.portTaken(w.port)]);
    assert.deepEqual(n.pages, []);
  } finally {
    stranger.closeAllConnections();
    stranger.close();
  }
}));

test('the wallet says with a proof that it is busy while new 24 words are not saved, and yes after that', () => withHome(async (home) => {
  const secret = proofs.makeSecret();
  let quits = 0;
  const ui = await startUiServer({ params, walletFile: join(home, 'w.json'), nodeUrl: 'http://127.0.0.1:1', port: 0, secret, build: 1, onQuit: () => quits++ });
  const post = (path: string) => new Promise<number>((done, fail) => {
    const req = request({ host: '127.0.0.1', port: ui.port, method: 'POST', path, agent: false, headers: { 'x-wallet-token': ui.token, 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => done(res.statusCode!)); });
    req.on('error', fail);
    req.end('{}');
  });
  try {
    assert.equal(await post('/api/create/start'), 200);
    assert.equal(await update.askToEnd(ui.port, 2, 1500, secret), 'busy');
    assert.equal(await update.askToEnd(ui.port, 2, 1500, proofs.makeSecret()), 'no', 'nobody else learns it');
    assert.equal(quits, 0);
  } finally {
    await ui.close();
  }
  const idle = await startUiServer({ params, walletFile: join(home, 'w.json'), nodeUrl: 'http://127.0.0.1:1', port: 0, secret, build: 1, onQuit: () => quits++ });
  try {
    assert.equal(await update.askToEnd(idle.port, 2, 1500, secret), 'yes');
  } finally {
    await idle.close();
  }
}));

// A wallet in a process of its own, as after a double click.
const PROGRAM = "const o = JSON.parse(process.env.T_OPTS);" +
  "const { runDesktop } = await import(o.dir + '/desktop.ts');" +
  "const { getParams } = await import(o.dir + '/../core/index.ts');" +
  "const tell = (what) => (arg) => { process.stdout.write('@' + JSON.stringify({ what, arg }) + '\\n'); return 'window'; };" +
  "await runDesktop({ params: getParams('regtest'), walletFile: o.home + '/w.json', nodeUrl: 'http://127.0.0.1:1', home: o.home, open: true, port: o.port, build: o.build, windowWaitMs: 60000, stillMs: 60000, screen: { page: tell('page'), browser: tell('browser'), notice: tell('notice') } });";

function program(home: string, port: number, build: number) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', PROGRAM], { env: { ...process.env, T_OPTS: JSON.stringify({ dir: pathToFileURL(import.meta.dirname).href, home, port, build }) }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  children.add(child);
  const p = { shown: [] as { what: string; arg: string }[], at: 0, on: true };
  let rest = '';
  child.stdout!.on('data', (c) => {
    rest += c;
    const lines = rest.split('\n');
    rest = lines.pop()!;
    for (const l of lines) if (l[0] === '@') {
      p.at ||= performance.now();
      p.shown.push(JSON.parse(l.slice(1)));
    }
  });
  child.on('close', () => {
    p.on = false;
    children.delete(child);
  });
  return p;
}

const keyIn = (file: string) => /#k=([A-Za-z0-9_-]+)"/.exec(readFileSync(file, 'utf8'))![1];

// The page of a wallet. closed settles with the time at which the wallet cut its stream, right before it lets go of the port.
async function openPage(port: number, key: string): Promise<{ closed: Promise<number> }> {
  let end: (t: number) => void;
  const closed = new Promise<number>((r) => (end = r));
  await new Promise<void>((open, fail) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/alive', agent: false, headers: { 'x-wallet-token': key } }, (res) => {
      res.once('data', () => open());
      res.on('error', () => {});
      res.on('close', () => end(performance.now()));
    });
    req.on('error', fail);
    req.end();
  });
  return { closed };
}

test('after the yes the new wallet has the port within a moment, and one that was busy is asked again until it says yes', async (t) => {
  await withHome(async (home) => {
    const s = createServer().listen(0, '127.0.0.1');
    await new Promise((r) => s.once('listening', r));
    const { port } = s.address() as AddressInfo;
    await new Promise((r) => s.close(r));
    try {
      let old = program(home, port, 1);
      await until('the first wallet', () => old.shown[0]);
      const key = keyIn(old.shown[0].arg);
      // New 24 words are on its screen for a while.
      const make = (body: string, path: string) => new Promise<string>((done, fail) => {
        const req = request({ host: '127.0.0.1', port, method: 'POST', path, agent: false, headers: { 'x-wallet-token': key, 'content-type': 'application/json' } }, (res) => { let text = ''; res.on('data', (c) => (text += c)); res.on('end', () => done(text)); });
        req.on('error', fail);
        req.end(body);
      });
      const { words, ask } = JSON.parse(await make('{}', '/api/create/start')) as { words: string[]; ask: number[] };
      let next = program(home, port, 2);
      const wait = (await until('the waiting window', () => next.shown[0], 20_000)).arg;
      assert.ok(readFileSync(wait, 'utf8').includes(BUSY));
      assert.equal(old.on, true);
      const password = 'maple tractor 47 violin';
      await make(JSON.stringify({ words: Object.fromEntries(ask.map((n) => [n, words[n - 1]])), password, password2: password }), '/api/create/finish');
      await until('the busy wallet ends by itself once the words are saved', () => !old.on);
      await until('the window goes on to the new wallet', () => /content="0;url=/.test(readFileSync(wait, 'utf8')));
      let page = await openPage(port, keyIn(join(home, desktop.OPEN_FILE)));
      const gaps: number[] = [];
      for (const build of [3, 4, 5]) {
        old = next;
        next = program(home, port, build);
        const file = (await until('the next wallet shows its page', () => next.shown[0])).arg;
        // The new wallet has the port a moment before it shows its page, so this is a little more than the gap.
        gaps.push(Math.round(next.at - (await page.closed)));
        page = await openPage(port, keyIn(file));
        await until('the older one ended', () => !old.on);
      }
      t.diagnostic('the gap on the port in ms: ' + gaps.join(', '));
      assert.ok(gaps.sort((a, b) => a - b)[1] < 300, gaps.join(', '));
    } finally {
      for (const c of children) c.kill();
      await until('the test programs ended', () => children.size === 0);
    }
  });
});
