// The macOS side of the wallet, tested as functions that get the system and the folders as input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COIN, getParams, keyFromMnemonic, newMnemonic } from '../core/index.ts';
import { InputError } from './amount.ts';
import { WINDOW_PREFS } from './appwindow.ts';
import { NodeClient } from './client.ts';
import { NOTICE_FILE, dataHome, noticePage } from './desktop.ts';
import { startFakeNode } from './fake-node.ts';
import { decryptKeystore, encryptKeystore, readKeystore, walletAddress, writeKeystore } from './keystore.ts';
import { DIR_MODE, FILE_MODE, bundleOf, checkOutsideBundle, makePrivate, modePlan } from './mac-files.ts';
import type { Found } from './mac-files.ts';
import { browserProof } from './mac-codesign.ts';
import { NOT_STARTED, OSASCRIPT } from './mac-notice.ts';
import { MAC_PATH, NOT_CLEAN, SLEEP_CHECK_MS, SLEEP_GAP_MS, STARTED_ENV, cleanEnv, isClean, lockAfterSleep, startOnItsOwn } from './mac-start.ts';
import { NEEDS_BROWSER, OPEN, findMacBrowser, macBrowserPaths, macScreen, macWindowArgs } from './mac-window.ts';
import { KeySession } from './server.ts';
import { sendNow } from './wallet.ts';

const APP = '/Applications/LMEOW Wallet.app/Contents/MacOS/LMEOW Wallet';
const HOME = '/Users/cat/Library/Application Support/LMEOW';

// Stands in for the signature check and finds every app in order.
const good = () => browserProof(() => ({ status: 0, signal: null }));

function fakeChild(pid: number | undefined = 5): ChildProcess & { signals: string[] } {
  const c = new EventEmitter() as unknown as ChildProcess & { signals: string[] };
  c.signals = [];
  Object.assign(c, { pid, unref: () => {}, kill: (s: string) => c.signals.push(s) });
  return c;
}

test('mac: the wallet knows its own bundle and keeps every file out of it', () => {
  assert.equal(bundleOf(APP), '/Applications/LMEOW Wallet.app');
  assert.equal(bundleOf('/usr/local/bin/node'), null);
  for (const inside of ['/Applications/LMEOW Wallet.app', '/Applications/LMEOW Wallet.app/Contents/Resources/x', '/applications/lmeow wallet.APP/x', '/Applications/x/../LMEOW Wallet.app/w.json']) {
    assert.throws(() => checkOutsideBundle('darwin', APP, inside), InputError, inside);
  }
  for (const outside of [HOME, '/Applications/LMEOW Wallet.app.json', '/Applications']) checkOutsideBundle('darwin', APP, outside);
  checkOutsideBundle('win32', APP, '/Applications/LMEOW Wallet.app/x');
  checkOutsideBundle('darwin', '/usr/local/bin/node', '/usr/local/bin/x');
});

test('mac: the folder becomes 0700 and its files 0600, links and files of others stay', () => {
  const dir = (path: string, mode: number, uid = 501): Found => ({ path, kind: 'dir', mode: 0o040000 | mode, uid });
  const file = (path: string, mode: number, uid = 501): Found => ({ path, kind: 'file', mode: 0o100000 | mode, uid });
  assert.deepEqual(
    modePlan(dir('/h', 0o755), [file('/h/w.json', 0o644), file('/h/ok.json', 0o600), dir('/h/window', 0o755), { path: '/h/link', kind: 'other', mode: 0o777, uid: 501 }, file('/h/root', 0o644, 0)], 501),
    [{ path: '/h', mode: DIR_MODE }, { path: '/h/w.json', mode: FILE_MODE }, { path: '/h/window', mode: DIR_MODE }],
  );
  assert.deepEqual(modePlan(dir('/h', 0o700), [], 501), []);
  assert.throws(() => modePlan(dir('/h', 0o700, 0), [], 501), /another user/);
  assert.throws(() => modePlan(file('/h', 0o600), [], 501), /not a plain folder/);
  assert.throws(() => modePlan({ path: '/h', kind: 'other', mode: 0o777, uid: 501 }, [], 501), /not a plain folder/);
});

test('mac: a wallet file written on this system opens from the Mac folder layout, unchanged', () => {
  const root = mkdtempSync(join(tmpdir(), 'lmeow-mac-'));
  try {
    const params = getParams('regtest');
    const phrase = newMnemonic();
    // An accent typed as one character on Windows and as two on a Mac is the same password.
    const ks = encryptKeystore(params, phrase, 'caf\u00e9 tractor violin', { N: 4096, r: 8, p: 1 });
    writeKeystore(join(root, 'win.json'), ks);
    const home = join(root, ...dataHome('darwin', {}, '/Users/cat').split('/').slice(1));
    mkdirSync(home, { recursive: true });
    const file = join(home, 'lmeow-wallet-regtest.json');
    writeFileSync(file, readFileSync(join(root, 'win.json')));
    makePrivate('darwin', home, undefined);
    assert.deepEqual(readKeystore(file), ks);
    assert.equal(decryptKeystore(readKeystore(file), 'cafe\u0301 tractor violin'), phrase);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('mac: Chrome, Edge and Brave are looked for in two fixed places', () => {
  const all = macBrowserPaths('/Users/cat');
  assert.deepEqual(all, [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Users/cat/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Users/cat/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Users/cat/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  ]);
  assert.deepEqual(findMacBrowser('/Users/cat', (p) => p === all[4], good()), { program: all[4] });
  assert.deepEqual(findMacBrowser('/Users/cat', () => false, good()), { none: NEEDS_BROWSER });
});

test('mac: the window has its own profile, and no key and no wallet address on the command line', () => {
  const args = macWindowArgs(`${HOME}/window`, `${HOME}/open-wallet.html`);
  assert.equal(args[0], '--app=file:///Users/cat/Library/Application%20Support/LMEOW/open-wallet.html');
  assert.equal(args.filter((a) => a.startsWith('--app=')).length, 1);
  assert.ok(args.includes(`--user-data-dir=${HOME}/window`));
  for (const a of ['--no-first-run', '--disable-extensions', '--disable-sync', '--use-mock-keychain']) assert.ok(args.includes(a), a);
  assert.ok(!/#|127\.0\.0\.1/.test(args.join(' ')));
});

test('mac: the wallet window ends with the wallet, a notice does not, and without a browser no program gets the file', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lmeow-mac-'));
  try {
    const runs: { cmd: string; args: string[]; child: ReturnType<typeof fakeChild> }[] = [];
    const exits: (() => void)[] = [];
    let there = true;
    const s = macScreen({
      home,
      pageFile: join(home, 'a.html'),
      againMs: 20,
      noticeFile: join(home, NOTICE_FILE),
      noticePage,
      person: '/Users/cat',
      exists: () => there,
      proof: good(),
      run: (cmd, args) => {
        const child = fakeChild();
        runs.push({ cmd, args, child });
        return child;
      },
      atExit: (f) => exits.push(f),
      end: () => {},
    });
    assert.equal(s.page(join(home, 'a.html')), 'window');
    assert.equal(s.page(join(home, 'a.html')), 'window');
    runs[1].child.emit('exit', 0);
    s.notice('Port <9339> is taken.');
    assert.equal(runs[2].cmd, macBrowserPaths('/Users/cat')[0]);
    assert.match(readFileSync(join(home, NOTICE_FILE), 'utf8'), /Port &lt;9339&gt; is taken\./);
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'window', 'Default', 'Preferences'), 'utf8')), WINDOW_PREFS);
    assert.equal(exits.length, 1);
    exits[0]();
    assert.deepEqual(runs.map((r) => r.child.signals), [['SIGTERM'], [], []]);

    // The looks after the first two starts find no file and do nothing.
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(runs.length, 3);
    writeFileSync(join(home, 'a.html'), 'x');
    assert.equal(s.page(join(home, 'a.html')), 'window');
    assert.equal(s.page(join(home, 'a.html')), 'window');
    runs[3].child.emit('exit', 0);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(runs.length, 6, 'only the window whose browser is gone is started once more');
    assert.deepEqual(runs[5].args, runs[3].args);

    there = false;
    assert.equal(s.page('/x/a b.html'), 'nowhere');
    assert.equal(runs.length, 7);
    assert.notEqual(runs[6].cmd, OPEN);
    assert.ok(!runs[6].args.join(' ').includes('a b.html'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('mac: a start from the Finder starts the wallet on its own once, and only on a Mac', () => {
  const calls: { cmd: string; args: string[]; o: SpawnOptions }[] = [];
  const run = (cmd: string, args: string[], o: SpawnOptions) => {
    calls.push({ cmd, args, o });
    return fakeChild();
  };
  assert.equal(startOnItsOwn('darwin', { HOME: '/Users/cat' }, APP, ['--wallet', '/x y'], run), true);
  assert.deepEqual([calls[0].cmd, calls[0].args], [APP, ['--wallet', '/x y']]);
  assert.equal(calls[0].o.detached, true);
  assert.equal(calls[0].o.shell, undefined);
  assert.deepEqual(calls[0].o.env, { HOME: '/Users/cat', PATH: '/usr/bin:/bin:/usr/sbin:/sbin', [STARTED_ENV]: '1' });
  assert.equal(startOnItsOwn('darwin', calls[0].o.env!, APP, [], run), false);
  assert.equal(startOnItsOwn('win32', {}, APP, [], run), false);
  assert.equal(calls.length, 1);
  // A start that failed does not go on in this program, because its settings are not clean.
  const failed: string[][] = [];
  assert.equal(startOnItsOwn('darwin', {}, APP, [], (cmd, args) => {
    failed.push([cmd, args.at(-1) ?? '']);
    return Object.assign(fakeChild(), { pid: undefined });
  }), true);
  assert.deepEqual(failed, [[APP, ''], [OSASCRIPT, NOT_STARTED]]);
  assert.equal(startOnItsOwn('darwin', {}, APP, [], () => { throw new Error('no'); }), true);
});

test('mac: the wallet that goes on by itself gets a short list of settings and nothing else', () => {
  let got: NodeJS.ProcessEnv = {};
  const run = (_cmd: string, _args: string[], o: SpawnOptions) => {
    got = o.env!;
    return fakeChild();
  };
  const kept = { HOME: '/Users/cat', USER: 'cat', LOGNAME: 'cat', TMPDIR: '/var/folders/x/T/', LANG: 'de_DE.UTF-8', LC_ALL: 'C', LC_CTYPE: 'UTF-8', __CF_USER_TEXT_ENCODING: '0x1F5:0x0:0x0', LMEOW_WALLET_HOME: '/Users/cat/w' };
  const dropped = ['NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED', 'OPENSSL_CONF', 'OPENSSL_MODULES', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'SSLKEYLOGFILE', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'HTTP_PROXY', 'https_proxy', 'ALL_PROXY', 'NO_PROXY', 'SHELL', 'LMEOW_OTHER', 'LMEOW_WALLET_OTHER', 'LMEOW_WALLET_', 'XLC_ALL', 'HOMEBREW'];
  assert.equal(startOnItsOwn('darwin', { ...kept, ...Object.fromEntries(dropped.map((k) => [k, 'x'])), PATH: '/tmp/evil:/usr/bin', USERNAME: undefined }, APP, [], run), true);
  assert.deepEqual(got, { ...kept, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', [STARTED_ENV]: '1' });
});

test('mac: the mark alone does not let a start go on, and there are never more than two starts', () => {
  let env: Record<string, string | undefined> = { HOME: '/Users/cat', LMEOW_WALLET_HOME: '/w', PATH: MAC_PATH, NODE_OPTIONS: '--require /tmp/x', [STARTED_ENV]: '1' };
  const calls: string[] = [];
  const run = (cmd: string, args: string[], o: SpawnOptions) => {
    calls.push(cmd === OSASCRIPT ? args.at(-1)! : cmd);
    env = o.env!;
    return fakeChild();
  };
  assert.equal(startOnItsOwn('darwin', env, APP, [], run), true);
  assert.deepEqual(env, { HOME: '/Users/cat', LMEOW_WALLET_HOME: '/w', PATH: MAC_PATH, [STARTED_ENV]: '2' });
  assert.equal(startOnItsOwn('darwin', env, APP, [], run), false, 'clean and marked goes on');
  assert.equal(startOnItsOwn('darwin', { ...env, PATH: `/tmp/x:${MAC_PATH}` }, APP, [], run), true);
  assert.deepEqual(calls, [APP, NOT_CLEAN], 'no third start');

  // A system that puts something back into every start.
  calls.length = 0;
  env = {};
  let rounds = 0;
  while (!calls.includes(NOT_CLEAN) && rounds++ < 10) startOnItsOwn('darwin', { ...env, EXTRA: '1' }, APP, [], run);
  assert.deepEqual(calls, [APP, APP, NOT_CLEAN]);

  // Any other mark was not written by the wallet.
  for (const mark of ['', '0', '3', '01', '1e0', ' 1', '-1', 'x', '__proto__']) {
    assert.equal(startOnItsOwn('darwin', { ...cleanEnv({}), [STARTED_ENV]: mark }, APP, [], run), true, mark);
    assert.equal(env[STARTED_ENV], '1', mark);
  }
  calls.length = 0;
  assert.equal(startOnItsOwn('win32', { [STARTED_ENV]: '2', NODE_OPTIONS: 'x' }, APP, [], run), false);
  assert.deepEqual(calls, []);
});

test('mac: what cleanEnv gives is always clean', () => {
  const names = ['HOME', 'TMPDIR', 'LANG', 'LC_', 'LC_ALL', 'LMEOW_WALLET_', 'LMEOW_WALLET_HOME', STARTED_ENV, 'PATH', 'Path', 'path', 'home', '', '__proto__', 'constructor', 'NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'A=B', 'x\ny'];
  for (const value of ['', ' ', '1', '2', '/tmp/evil:/bin', 'a\nPATH=/x', 'é'.repeat(5000), undefined]) {
    const env = Object.fromEntries(names.map((n) => [n, value]));
    for (const starts of [1, 2]) assert.equal(isClean(cleanEnv(env, starts)), true, String(value).slice(0, 20));
  }
  const huge = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`${i % 2 ? 'LC_' : 'X_'}${i}`, 'v'.repeat(50)]));
  assert.equal(isClean(cleanEnv(huge)), true);
  assert.equal(isClean(huge), false);
  // Only the wallet's own three settings and its mark pass, not every name that begins like them.
  for (const name of ['LMEOW_WALLET_HOME', 'LMEOW_WALLET_INSTALL_DIR', 'LMEOW_WALLET_SHORTCUT_DIR']) assert.equal(isClean({ PATH: MAC_PATH, [STARTED_ENV]: '1', [name]: '/x' }), true, name);
  for (const name of ['LMEOW_WALLET_ANYTHING', 'LMEOW_WALLET_', 'LMEOW_WALLET_HOME2', 'lmeow_wallet_home']) assert.equal(isClean({ PATH: MAC_PATH, [STARTED_ENV]: '1', [name]: '/x' }), false, name);
  assert.equal(isClean({}), false, 'the fixed PATH has to be there');
  assert.equal(isClean({ PATH: MAC_PATH, HTTP_PROXY: '' }), false, 'an empty value counts too');
});

test('mac: a look every second, and 20 seconds between two looks is sleep', (t) => {
  assert.deepEqual([SLEEP_CHECK_MS, SLEEP_GAP_MS], [1000, 20_000]);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let at = 0;
  let locks = 0;
  const stop = lockAfterSleep('darwin', () => locks++, () => at);
  const look = (gap: number) => {
    at += gap;
    t.mock.timers.tick(1000);
    return locks;
  };
  assert.deepEqual([look(1000), look(19_999), look(20_000), look(1000)], [0, 0, 1, 1]);
  stop();
});

test('mac: a clock that went back by more than two seconds locks too', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let at = 1_000_000;
  let locks = 0;
  const stop = lockAfterSleep('darwin', () => locks++, () => at);
  const look = (gap: number) => {
    at += gap;
    t.mock.timers.tick(1000);
    return locks;
  };
  assert.deepEqual([look(-1), look(-2000), look(-2001), look(1000), look(-3_600_000), look(1000)], [0, 0, 1, 1, 2, 2]);
  stop();
});

test('mac: the wallet locks after the Mac slept, and not while time goes by as usual', async () => {
  let at = 0;
  let locks = 0;
  const stop = lockAfterSleep('darwin', () => locks++, () => at, 10, 60_000);
  const wait = () => new Promise((r) => setTimeout(r, 60));
  at += 5000;
  await wait();
  assert.equal(locks, 0);
  at += 3_600_000;
  await wait();
  assert.equal(locks, 1);
  stop();
  at += 3_600_000;
  await wait();
  assert.equal(locks, 1);
  lockAfterSleep('win32', () => locks++, () => (at += 3_600_000), 1)();
  assert.equal(locks, 1);
});

test('mac: the sleep lock in the middle of a send leaves nothing unclear', async () => {
  const params = getParams('regtest');
  for (const when of ['before the signature', 'after the signature']) {
    const node = await startFakeNode(params, 100n * COIN, 0);
    const session = new KeySession();
    let at = 0;
    const stop = lockAfterSleep('darwin', () => session.lock(), () => at, 5);
    try {
      const key = keyFromMnemonic(newMnemonic());
      const me = walletAddress(params, key);
      session.set(key);
      const epoch = session.epoch;
      const sleepNow = async () => {
        at += 3_600_000;
        for (let i = 0; session.unlocked && i < 400; i++) await new Promise((r) => setTimeout(r, 5));
        assert.equal(session.unlocked, false);
      };
      const client = new NodeClient(node.url);
      const [account, submit] = [client.account.bind(client), client.submit.bind(client)];
      if (when === 'before the signature') {
        client.account = async (a) => {
          await sleepNow();
          return account(a);
        };
      } else {
        // The Mac sleeps with the signed bytes in hand, and the first answer is lost as well.
        node.dropReplies = 1;
        client.submit = async (hex) => {
          if (session.unlocked) await sleepNow();
          return submit(hex);
        };
      }
      const sent = sendNow(params, client, key, me, { to: walletAddress(params, keyFromMnemonic(newMnemonic())), amount: '1' }, undefined, { retryMs: 1, alive: () => session.epoch === epoch && session.unlocked });
      if (when === 'before the signature') {
        await assert.rejects(sent, /The wallet was locked\. Nothing was sent\./);
        assert.equal(node.posts, 0);
      } else {
        assert.match((await sent).txid, /^[0-9a-f]+$/);
        assert.equal(node.received.length, 1, 'one transfer, sent again with the same bytes');
      }
    } finally {
      stop();
      session.lock();
      await node.close();
    }
  }
});

test('mac: the new files use no shell and make no randomness', () => {
  for (const f of ['mac-files.ts', 'mac-window.ts', 'mac-start.ts', 'mac-codesign.ts']) {
    const text = readFileSync(join(import.meta.dirname, f), 'utf8');
    assert.ok(!/Math\.random|randomBytes|(?<!\.)\bexec\(|execSync|shell:|osascript|\/bin\/sh/.test(text), f);
  }
});
