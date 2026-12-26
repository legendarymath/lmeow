import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getParams } from '../core/index.ts';
import { loadSkin } from '../skin/skin.ts';
import { InputError } from './amount.ts';
import { request } from 'node:http';
import { ALREADY_RUNNING, HOME_ENV, OPEN_FILE, askReopen, chooseNetwork, chooseNode, dataHome, makeDataHome, noticePage, openPage, openerFor, portTaken, readSettings, runDesktop, startDesktop, writeOpenFile } from './desktop.ts';
import type { Screen } from './desktop.ts';
import { shippedFile } from './files.ts';
import { readSecret } from './proof.ts';
import { ALIVE_PATH, REOPEN_HEADER, REOPEN_PATH, UI_FILES } from './server.ts';

const params = getParams('regtest');
const BUILD = { network: 'regtest', node: 'http://127.0.0.1:29332' };

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'lmeow-desktop-'));
}

async function quiet<T>(f: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(' '));
  try {
    return { value: await f(), lines };
  } finally {
    console.log = log;
  }
}

test('from source the page files come from disk, byte for byte', () => {
  for (const f of UI_FILES) assert.deepEqual(shippedFile(`wallet/ui/${f}`), readFileSync(join(import.meta.dirname, 'ui', f)), f);
  const skin = loadSkin();
  assert.deepEqual(skin.get('skin.css')!.body, readFileSync(join(import.meta.dirname, '..', 'skin', 'skin.css')));
  assert.deepEqual(skin.get('fonts/tomorrow-latin-700-italic.woff2')!.body, readFileSync(join(import.meta.dirname, '..', 'skin', 'fonts', 'tomorrow-latin-700-italic.woff2')));
});

test('the data folder on each system', () => {
  assert.equal(dataHome('win32', { APPDATA: 'C:\\Users\\cat\\AppData\\Roaming' }, 'C:\\Users\\cat'), 'C:\\Users\\cat\\AppData\\Roaming\\LMEOW');
  assert.equal(dataHome('win32', {}, 'C:\\Users\\cat'), 'C:\\Users\\cat\\AppData\\Roaming\\LMEOW');
  assert.equal(dataHome('darwin', {}, '/Users/cat'), '/Users/cat/Library/Application Support/LMEOW');
  assert.equal(dataHome('linux', {}, '/home/cat'), '/home/cat/.config/lmeow');
  assert.equal(dataHome('linux', { XDG_CONFIG_HOME: '/home/cat/conf' }, '/home/cat'), '/home/cat/conf/lmeow');
  assert.equal(dataHome('linux', { XDG_CONFIG_HOME: 'relative/conf' }, '/home/cat'), '/home/cat/.config/lmeow');
  for (const p of ['win32', 'darwin', 'linux']) assert.equal(dataHome(p, { [HOME_ENV]: '/tmp/x', APPDATA: 'C:\\A', XDG_CONFIG_HOME: '/c' }, '/h'), '/tmp/x');
});

test('the data folder is made for this person only', () => {
  const dir = tmp();
  try {
    const home = join(dir, 'a', 'LMEOW');
    makeDataHome(home);
    assert.ok(statSync(home).isDirectory());
    if (process.platform !== 'win32') assert.equal(statSync(home).mode & 0o077, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings.json: missing, good, and every kind of bad', () => {
  const dir = tmp();
  try {
    assert.deepEqual(readSettings(dir), {});
    const file = join(dir, 'settings.json');
    writeFileSync(file, '\uFEFF{"network": "testnet", "node": "http://10.0.0.2:19332"}');
    assert.deepEqual(readSettings(dir), { network: 'testnet', node: 'http://10.0.0.2:19332' });
    for (const bad of ['{', '[]', 'null', '"x"', '{"network": 5}', '{"colour": "red"}', '{"node": ""}', '{"node": "ftp://x"}', '{"node": "127.0.0.1:1"}']) {
      writeFileSync(file, bad);
      assert.throws(() => readSettings(dir), (e: unknown) => e instanceof InputError && /settings file .* is not valid/.test(e.message), bad);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('flags win over settings, settings over the build, and the build node stays on its own network', () => {
  assert.equal(chooseNetwork({}, {}, BUILD), 'regtest');
  assert.equal(chooseNetwork({}, { network: 'testnet' }, BUILD), 'testnet');
  assert.equal(chooseNetwork({ network: 'regtest' }, { network: 'testnet' }, BUILD), 'regtest');
  assert.equal(chooseNode('regtest', 29332, {}, {}, BUILD), BUILD.node);
  assert.equal(chooseNode('testnet', 19332, {}, {}, BUILD), 'http://127.0.0.1:19332');
  assert.equal(chooseNode('regtest', 29332, {}, { node: 'http://s' }, BUILD), 'http://s');
  assert.equal(chooseNode('regtest', 29332, { node: 'http://f' }, { node: 'http://s' }, BUILD), 'http://f');
});

test('the open file sends the browser on, is for this person only, and its name is the only argument', () => {
  const dir = tmp();
  try {
    const url = 'http://127.0.0.1:9339/#k=abc_DEF-123';
    const file = writeOpenFile(dir, url);
    assert.equal(file, join(dir, OPEN_FILE));
    const text = readFileSync(file, 'utf8');
    assert.equal(text, openPage(url));
    assert.match(text, /<meta http-equiv="refresh" content="0;url=http:\/\/127\.0\.0\.1:9339\/#k=abc_DEF-123">/);
    assert.match(openPage('http://x/#k="<a>&'), /url=http:\/\/x\/#k=&quot;&lt;a&gt;&amp;"/);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0);
    writeOpenFile(dir, url);
    for (const p of ['win32', 'darwin', 'linux']) {
      const [cmd, args] = openerFor(p, file);
      assert.deepEqual(args, [file], p);
      assert.ok(!cmd.includes(file));
      assert.ok(!/cmd(\.exe)?$/i.test(cmd), 'no shell reads the path');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function keyIn(file: string): { url: string; token: string } {
  const url = /url=([^"]+)"/.exec(readFileSync(file, 'utf8'))![1];
  return { url, token: url.split('#k=')[1] };
}

test('double click start: opens the file, and removes it at the first request with the right key', async () => {
  const dir = tmp();
  const opened: string[] = [];
  const { value: d, lines } = await quiet(() =>
    startDesktop({ params, walletFile: join(dir, 'w.json'), nodeUrl: 'http://127.0.0.1:1', home: dir, open: true, port: 0, opener: (f) => opened.push(f) }),
  );
  try {
    assert.ok(d);
    assert.deepEqual(opened, [join(dir, OPEN_FILE)]);
    assert.ok(existsSync(opened[0]));
    assert.ok(lines.includes('The LMEOW wallet is running.'));
    assert.ok(lines.includes('Its page opened in your browser.'));
    assert.ok(lines.includes('Closing the wallet page stops the wallet.'));
    const { url, token } = keyIn(opened[0]);
    assert.ok(!lines.join('\n').includes(token), 'the key is not printed');
    const base = url.split('#')[0];
    assert.equal((await fetch(base)).status, 200);
    assert.equal((await fetch(`${base}api/state`, { headers: { 'x-wallet-token': 'wrong' } })).status, 401);
    assert.ok(existsSync(opened[0]), 'a page without the key does not remove it');
    const r = await fetch(`${base}api/state`, { headers: { 'x-wallet-token': token } });
    assert.equal(r.status, 200);
    assert.equal(existsSync(opened[0]), false);
    assert.equal(d.openFile(), null);
  } finally {
    await d?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('double click start: the open file is gone after its time even when no page asked', async () => {
  const dir = tmp();
  const { value: d } = await quiet(() =>
    startDesktop({ params, walletFile: join(dir, 'w.json'), nodeUrl: 'http://127.0.0.1:1', home: dir, open: true, port: 0, openFileMs: 50, opener: () => {} }),
  );
  try {
    assert.ok(existsSync(join(dir, OPEN_FILE)));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(existsSync(join(dir, OPEN_FILE)), false);
  } finally {
    await d?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('with --no-open nothing is opened and no file is written', async () => {
  const dir = tmp();
  let opened = 0;
  const { value: d, lines } = await quiet(() =>
    startDesktop({ params, walletFile: join(dir, 'w.json'), nodeUrl: 'http://127.0.0.1:1', home: dir, open: false, port: 0, opener: () => opened++ }),
  );
  try {
    assert.equal(opened, 0);
    assert.equal(existsSync(join(dir, OPEN_FILE)), false);
    assert.ok(lines.some((l) => /http:\/\/127\.0\.0\.1:\d+\/#k=/.test(l)));
  } finally {
    await d?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a second start while the port is taken says so in one sentence and opens nothing', async () => {
  const dir = tmp();
  // Something else that holds the port. It reads what arrives and answers nothing.
  const holder = createServer((sock) => {
    sock.on('error', () => {});
    sock.resume();
  });
  await new Promise<void>((r) => holder.listen(0, '127.0.0.1', r));
  const port = (holder.address() as AddressInfo).port;
  let opened = 0;
  try {
    const opts = { params, walletFile: join(dir, 'w.json'), nodeUrl: 'http://127.0.0.1:1', home: dir, open: true, port, reopenMs: 200, opener: () => opened++ };
    const { value } = await quiet(() => startDesktop(opts));
    assert.equal(value, null);
    const { lines } = await quiet(() => runDesktop(opts));
    assert.deepEqual(lines, [ALREADY_RUNNING]);
    assert.equal(opened, 0);
    assert.equal(existsSync(join(dir, OPEN_FILE)), false);
  } finally {
    await new Promise<void>((r) => holder.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

// A screen that records what it was asked to show.
function fakeScreen(where: 'window' | 'browser' = 'window') {
  const pages: string[] = [];
  const browsers: string[] = [];
  const notices: string[] = [];
  const screen: Screen = {
    page: (f) => {
      pages.push(f);
      return where;
    },
    browser: (f) => void browsers.push(f),
    notice: (m) => void notices.push(m),
  };
  return { screen, pages, browsers, notices };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Holds a connection open the way the wallet page does while it is shown.
function holdAlive(base: string, token: string): Promise<{ status: number; close: () => void }> {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = request({ host: u.hostname, port: u.port, path: ALIVE_PATH, headers: { 'x-wallet-token': token } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, close: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}

function ask(port: number, method: string, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

function desktopOptions(dir: string, more: object) {
  return { params, walletFile: join(dir, 'w.json'), nodeUrl: 'http://127.0.0.1:1', home: dir, open: true, port: 0, ...more };
}

test('the wallet stops when its last page closes, and not while one is open or comes back', async () => {
  const dir = tmp();
  const s = fakeScreen('window');
  const { value: d, lines } = await quiet(() => startDesktop(desktopOptions(dir, { closeMs: 300, windowWaitMs: 60_000, screen: s.screen })));
  try {
    assert.ok(d);
    assert.ok(lines.includes('It opened in its own window.'));
    let closed = false;
    void d.closed.then(() => (closed = true));
    const { url, token } = keyIn(s.pages[0]);
    const base = url.split('#')[0];
    await sleep(500);
    assert.equal(closed, false, 'no page was open yet, so nothing stops');

    const bad = await holdAlive(base, 'wrong');
    assert.equal(bad.status, 401);
    bad.close();
    await sleep(500);
    assert.equal(closed, false, 'a page without the key does not count');

    const one = await holdAlive(base, token);
    assert.equal(one.status, 200);
    assert.equal(existsSync(s.pages[0]), false, 'the open file is gone once a page holds the key');
    const two = await holdAlive(base, token);
    one.close();
    await sleep(600);
    assert.equal(closed, false, 'a second page is still open');

    two.close();
    await sleep(100);
    const back = await holdAlive(base, token);
    await sleep(600);
    assert.equal(closed, false, 'a page that came back in time keeps the wallet running');

    back.close();
    for (let i = 0; i < 40 && !closed; i++) await sleep(50);
    assert.equal(closed, true, 'the last page closed, so the wallet stops');
    assert.deepEqual(s.browsers, []);
  } finally {
    await d?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a window that does not come up is shown in the default browser instead, and a window that did come up is not', async () => {
  const dir = tmp();
  const never = fakeScreen('window');
  const came = fakeScreen('window');
  const tab = fakeScreen('browser');
  const a = (await quiet(() => startDesktop(desktopOptions(dir, { windowWaitMs: 150, screen: never.screen })))).value;
  const dirB = tmp();
  const b = (await quiet(() => startDesktop(desktopOptions(dirB, { windowWaitMs: 400, screen: came.screen })))).value;
  // The page of this one asks at once. A third wallet used to start first, and on a busy computer that alone took
  // longer than the 400 ms.
  const { url, token } = keyIn(came.pages[0]);
  const asked = (await fetch(`${url.split('#')[0]}api/state`, { headers: { 'x-wallet-token': token } })).status;
  const dirC = tmp();
  const c = (await quiet(() => startDesktop(desktopOptions(dirC, { windowWaitMs: 150, screen: tab.screen })))).value;
  try {
    assert.equal(asked, 200);
    await sleep(800);
    assert.deepEqual(never.browsers, [never.pages[0]], 'shown once in the default browser');
    assert.deepEqual(came.browsers, [], 'the page asked with the key, so the window is up');
    assert.deepEqual(tab.browsers, [], 'a page that opened in the browser is not opened twice');
  } finally {
    await a?.close();
    await b?.close();
    await c?.close();
    for (const d of [dir, dirB, dirC]) rmSync(d, { recursive: true, force: true });
  }
});

test('a second start makes the running wallet show its window again, and only another program may ask', async () => {
  const dir = tmp();
  const s = fakeScreen('window');
  const { value: d } = await quiet(() => startDesktop(desktopOptions(dir, { build: 2, windowWaitMs: 60_000, screen: s.screen })));
  const dirQuiet = tmp();
  const q = fakeScreen('window');
  const { value: closedOne, lines: quietLines } = await quiet(() => startDesktop(desktopOptions(dirQuiet, { open: false, screen: q.screen })));
  try {
    assert.ok(d);
    const port = Number(new URL(keyIn(s.pages[0]).url).port);
    const right = { [REOPEN_HEADER]: '1' };
    assert.equal(await ask(port, 'POST', REOPEN_PATH, { ...right, origin: `http://127.0.0.1:${port}` }), 403, 'a page of the wallet itself');
    assert.equal(await ask(port, 'POST', REOPEN_PATH, { ...right, origin: 'https://example.com' }), 403, 'a page of another site');
    assert.equal(await ask(port, 'POST', REOPEN_PATH, { ...right, 'sec-fetch-site': 'same-origin' }), 403, 'a browser says where it asks from');
    assert.equal(await ask(port, 'POST', REOPEN_PATH, {}), 403, 'without the header');
    assert.equal(await ask(port, 'POST', REOPEN_PATH, { ...right, host: 'evil.example' }), 403, 'under another name');
    assert.equal(await ask(port, 'GET', REOPEN_PATH, right), 404);
    assert.equal(s.pages.length, 1, 'none of those opened anything');

    assert.equal(await askReopen(port, 1500, readSecret(dir)), true);
    assert.equal(s.pages.length, 2);
    assert.ok(existsSync(s.pages[1]), 'a fresh open file for the new window');
    assert.equal(await askReopen(port, 1500, readSecret(dir)), true);
    assert.equal(s.pages.length, 2, 'asked again at once, it opens nothing more');

    const second = fakeScreen('window');
    // The window that was asked for a moment ago has not come for its file. A second start used to end in silence
    // here. Now it waits a moment for a page, and then opens that file itself.
    const { value: started, lines } = await quiet(() => runDesktop(desktopOptions(dir, { build: 2, port, screen: second.screen, settleMs: 300 })));
    assert.equal(started, false);
    assert.deepEqual(lines, []);
    assert.deepEqual([second.pages, second.browsers, second.notices], [[s.pages[1]], [], []], 'the second start opens the file that nobody came for');

    // A wallet started with --no-open has no window to show again.
    assert.ok(closedOne);
    const quietPort = Number(/http:\/\/127\.0\.0\.1:(\d+)\//.exec(quietLines.join('\n'))![1]);
    assert.equal(await ask(quietPort, 'POST', REOPEN_PATH, right), 404);
    assert.equal(await askReopen(quietPort, 1500, readSecret(dirQuiet)), false);
    assert.deepEqual(q.pages, []);
  } finally {
    await d?.close();
    await closedOne?.close();
    for (const x of [dir, dirQuiet]) rmSync(x, { recursive: true, force: true });
  }
});

test('a second start from another data folder cannot prove itself: the window is not shown and the start ends in the notice', async () => {
  const [dir, other] = [tmp(), tmp()];
  const s = fakeScreen('window');
  const { value: d } = await quiet(() => startDesktop(desktopOptions(dir, { build: 2, windowWaitMs: 60_000, screen: s.screen })));
  try {
    assert.ok(d);
    const port = Number(new URL(keyIn(s.pages[0]).url).port);
    assert.equal(readSecret(other), null);
    assert.equal(await askReopen(port, 1500, readSecret(other)), false);
    const second = fakeScreen('window');
    const { value: started, lines } = await quiet(() => runDesktop(desktopOptions(other, { build: 2, port, screen: second.screen })));
    assert.equal(started, false);
    assert.deepEqual(lines, [ALREADY_RUNNING]);
    assert.deepEqual([second.pages, second.browsers, second.notices], [[], [], [portTaken(port)]]);
    assert.equal(s.pages.length, 1, 'the running wallet opened nothing');
  } finally {
    await d?.close();
    for (const x of [dir, other]) rmSync(x, { recursive: true, force: true });
  }
});

test('a start that finds the port taken by another program says so in a window', async () => {
  const dir = tmp();
  // Something else that holds the port. It reads what arrives and answers nothing.
  const holder = createServer((sock) => {
    sock.on('error', () => {});
    sock.resume();
  });
  await new Promise<void>((r) => holder.listen(0, '127.0.0.1', r));
  const port = (holder.address() as AddressInfo).port;
  const s = fakeScreen('window');
  try {
    assert.equal(await askReopen(port, 200), false, 'whatever holds the port is not the wallet');
    const { value: started, lines } = await quiet(() => runDesktop(desktopOptions(dir, { port, reopenMs: 200, screen: s.screen })));
    assert.equal(started, false);
    assert.deepEqual(lines, [ALREADY_RUNNING]);
    assert.deepEqual(s.notices, [portTaken(port)]);
    assert.deepEqual(s.pages, []);
    const page = noticePage('Use <this> & "that".');
    assert.ok(page.includes('Use &lt;this&gt; &amp; &quot;that&quot;.'));
    assert.ok(!page.includes('<this>'));
  } finally {
    await new Promise<void>((r) => holder.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
