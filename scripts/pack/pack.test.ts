// Packs the program and runs it. Heavy: it writes a file of about 93 MB to dist.
// Runs only with LMEOW_PACK_TEST=1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COIN, getParams, keyFromMnemonic } from '../../src/core/index.ts';
import { SKIN_FILES } from '../../src/skin/skin.ts';
import { ALREADY_RUNNING } from '../../src/wallet/desktop.ts';
import { startFakeNode } from '../../src/wallet/fake-node.ts';
import { walletAddress } from '../../src/wallet/keystore.ts';
import { UI_FILES, UI_PORT } from '../../src/wallet/server.ts';
import { ICON_SIZES, LANG_EN_US } from './icon.ts';
import { RESOURCE_NAME } from './inject.ts';
import { VERSION_TEXT, pack } from './pack.ts';
import { RT_GROUP_ICON, RT_ICON, RT_RCDATA, RT_VERSION, SUBSYSTEM_WINDOW, listResources, subsystemOf } from './pe.ts';

const params = getParams('regtest');
const PHRASE = Array(23).fill('abandon').join(' ') + ' art';
const PASSWORD = 'correct horse 9';
const SRC = join(import.meta.dirname, '..', '..', 'src');

function portFree(port: number): Promise<boolean> {
  return new Promise((r) => {
    const s = createServer();
    s.once('error', () => r(false));
    s.listen(port, '127.0.0.1', () => s.close(() => r(true)));
  });
}

function run(exe: string, args: string[], env: NodeJS.ProcessEnv): { child: ChildProcess; out: () => string; done: Promise<number | null> } {
  const child = spawn(exe, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  child.stdout!.on('data', (c) => (out += c));
  child.stderr!.on('data', (c) => (out += c));
  const done = new Promise<number | null>((r) => child.on('close', r));
  return { child, out: () => out, done };
}

async function waitFor(f: () => string, re: RegExp, ms = 30_000): Promise<RegExpExecArray> {
  const end = Date.now() + ms;
  for (;;) {
    const m = re.exec(f());
    if (m) return m;
    if (Date.now() > end) throw new Error(`timed out waiting for ${re} in:\n${f()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('the packed program runs the wallet page on regtest and sends once', { skip: process.env.LMEOW_PACK_TEST !== '1' && 'set LMEOW_PACK_TEST=1 to run it' }, async () => {
  assert.ok(await portFree(UI_PORT), `port ${UI_PORT} is in use. Stop the wallet that runs there first.`);
  const { exe, sha256 } = await pack(() => {});
  assert.equal(readFileSync(join(import.meta.dirname, '..', '..', 'dist', 'SHA256SUMS.txt'), 'utf8'), `${sha256} *LMEOW-Wallet-win-x64.exe\n`);
  // A window program with the wallet's own icon and name, and nothing left of Node's.
  const bytes = readFileSync(exe);
  assert.equal(subsystemOf(bytes), SUBSYSTEM_WINDOW, 'a double click opens no black window');
  const res = listResources(bytes);
  const of = (type: number) => res.filter((r) => r.type === type);
  assert.deepEqual(of(RT_ICON).map((r) => [r.name, r.lang]), ICON_SIZES.map((_, i) => [i + 1, LANG_EN_US]));
  assert.deepEqual(of(RT_GROUP_ICON).map((r) => [r.name, r.lang, r.size]), [[1, LANG_EN_US, 6 + 14 * ICON_SIZES.length]]);
  assert.equal(of(RT_VERSION).length, 1);
  assert.deepEqual(of(RT_RCDATA).map((r) => r.name), [RESOURCE_NAME]);
  const big = of(RT_ICON).at(-1)!;
  assert.equal(bytes.toString('latin1', big.offset + 1, big.offset + 4), 'PNG', 'the largest picture is a PNG');
  const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const shown = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', '$v=[System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:LMEOW_T);$v.FileDescription+"|"+$v.ProductName+"|"+$v.CompanyName+"|"+$v.FileVersion'], { env: { ...process.env, LMEOW_T: exe }, encoding: 'utf8' });
  assert.equal(shown.trim(), [VERSION_TEXT.FileDescription, VERSION_TEXT.ProductName, VERSION_TEXT.CompanyName, VERSION_TEXT.FileVersion].join('|'), 'Windows reads the name back');
  const home = mkdtempSync(join(tmpdir(), 'lmeow-packed-'));
  const node = await startFakeNode(params, 2000n * COIN, 0);
  const env: NodeJS.ProcessEnv = { ...process.env, LMEOW_WALLET_HOME: home };
  delete env.NODE_OPTIONS;
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ network: 'regtest', node: node.url }));
  let first: ReturnType<typeof run> | null = null;
  try {
    const marker = join(home, 'preload-ran');
    const pre = join(home, 'pre.cjs');
    writeFileSync(pre, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`);
    const help = run(exe, ['--help'], { ...env, NODE_OPTIONS: `--require ${pre}` });
    assert.equal(await help.done, 0);
    assert.match(help.out(), /LMEOW-Wallet-win-x64\.exe <command>/);
    assert.equal(existsSync(marker), false, 'NODE_OPTIONS loaded code into the packed program');

    first = run(exe, ['--no-open'], env);
    const [url, token] = (await waitFor(first.out, /(http:\/\/127\.0\.0\.1:9339\/)#k=([A-Za-z0-9_-]+)/)).slice(1);
    assert.match(first.out(), /The LMEOW wallet is running\./);
    assert.match(first.out(), /Ending this program stops the wallet\./);

    for (const f of UI_FILES) {
      const r = await fetch(`${url}${f === 'index.html' ? '' : f}`);
      assert.equal(r.status, 200, f);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), readFileSync(join(SRC, 'wallet', 'ui', f)), f);
    }
    for (const f of Object.keys(SKIN_FILES)) {
      const r = await fetch(`${url}skin/${f}`);
      assert.equal(r.status, 200, f);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), readFileSync(join(SRC, 'skin', ...f.split('/'))), f);
    }

    const api = async (path: string, body?: unknown) => {
      const r = await fetch(`${url}api/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-wallet-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const j = (await r.json()) as Record<string, unknown>;
      assert.equal(r.status, 200, `${path}: ${JSON.stringify(j.error)}`);
      return j;
    };
    const s0 = await api('state');
    assert.equal(s0.network, 'regtest');
    assert.equal(s0.node, node.url);
    assert.equal(s0.hasWallet, false);

    const s1 = await api('restore', { phrase: PHRASE, password: PASSWORD, password2: PASSWORD });
    assert.equal(s1.hasWallet, true);
    assert.equal(s1.unlocked, true);
    assert.ok(existsSync(join(home, 'lmeow-wallet-regtest.json')), 'the wallet file is in the data folder');
    assert.equal((await api('balance')).balance, '2,000');

    const to = walletAddress(params, keyFromMnemonic(Array(23).fill('zoo').join(' ') + ' vote'));
    const check = await api('send/check', { to, amount: '1.5' });
    const sent = await api('send/confirm', { checkId: check.checkId });
    assert.match(String(sent.txid), /^[0-9a-f]{64}$/);
    assert.equal(node.received.length, 1);
    assert.equal(node.received[0].amount, (3n * COIN) / 2n);

    const second = run(exe, ['--no-open'], env);
    assert.equal(await second.done, 0);
    assert.equal(second.out().trim(), ALREADY_RUNNING);
    assert.equal(existsSync(join(home, 'open-wallet.html')), false, 'the second start wrote no open file');
  } finally {
    if (first && first.child.exitCode === null && first.child.pid) process.kill(first.child.pid);
    if (first) await first.done;
    await node.close();
    rmSync(home, { recursive: true, force: true });
  }
});
