// The dev script src/wallet/dev/pay-preview.ts and the page without a key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { encodeAddress, getParams } from '../core/index.ts';

const SCRIPT = join(import.meta.dirname, 'dev', 'pay-preview.ts');
// Stands in for Ctrl+C, which a test cannot send on Windows: a line on stdin makes the process
// emit SIGINT, which runs the script's own handler. stdin is closed first, as a terminal leaves it.
const CTRL_C = 'data:text/javascript,' + encodeURIComponent("process.stdin.once('data', () => { process.stdin.destroy(); process.emit('SIGINT'); });");

function get(url: string, token: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const u = new URL(url);
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      { host: u.hostname, port: u.port, path: u.pathname, method: data ? 'POST' : 'GET', headers: { 'x-wallet-token': token, ...(data ? { 'content-type': 'application/json' } : {}) } },
      (res) => {
        let t = '';
        res.on('data', (c) => (t += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(t) }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

async function preview(args: string[], look: (out: string) => Promise<void>): Promise<{ out: string; code: number | null }> {
  const child = spawn(process.execPath, ['--import', CTRL_C, SCRIPT, ...args, '--port', '0'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const killer = setTimeout(() => child.kill(), 90_000);
  let out = '';
  let err = '';
  child.stderr.on('data', (c) => (err += c));
  const closed = new Promise<number | null>((r) => child.on('close', r));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (c) => {
      out += c;
      if (out.includes('Press Ctrl+C to stop.')) resolve();
    });
    child.on('close', () => reject(new Error(`the script ended early: ${err}`)));
  });
  try {
    await look(out);
  } finally {
    child.stdin.write('stop\n');
  }
  const code = await closed;
  clearTimeout(killer);
  child.stdout.removeAllListeners();
  return { out: out + '', code };
}

function line(out: string, label: string): string {
  const m = new RegExp(`^${label}: (.+)$`, 'm').exec(out);
  assert.ok(m, label);
  return m[1].trim();
}

// Every line the script may print. Anything else, a phrase or a password, fails the test.
const ALLOWED = [
  /^$/,
  /^Wallet page for the pay button, (regtest|testnet), pretend node\. Test coins only\.$/,
  /^1\. Open the wallet first\. It is already open with 5,000 test LMEOW\.$/,
  /^ {3}If it locks itself, its password is in src\/wallet\/dev\/pay-preview\.ts\.$/,
  /^ {3}Its password is not shown\. If it locks itself, stop this script and start it again\.$/,
  /^ {3}http:\/\/127\.0\.0\.1:\d+\/#k=[A-Za-z0-9_-]+$/,
  /^ {3}http:\/\/127\.0\.0\.1:\d+\/#pay=1&[A-Za-z0-9=&%.-]+$/,
  /^Wallet address: [rt]lmeow1[a-z0-9]+$/,
  /^Vault: [rt]lmeow1[a-z0-9]+$/,
  /^Solana wallet in the note: [1-9A-HJ-NP-Za-km-z]+$/,
  /^Temp wallet folder: .+lmeow-pay-preview-.+$/,
  /^2\. Then open these in new tabs\. The links run out 15 minutes after this start\.$/,
  /^Should be accepted:$/,
  /^Should be refused, (wrong network|run out|door note to an address that is not the vault):$/,
  /^Press Ctrl\+C to stop\.$/,
  /^Stopped\. The temp wallet folder is removed\.$/,
];

test('dev script on testnet: a fresh funded wallet, its own vault, nothing secret printed, and Ctrl+C removes the temp folder', async () => {
  const testnet = getParams('testnet');
  const vault = encodeAddress(testnet, new Uint8Array(32).fill(42));
  let dir = '';
  const { out, code } = await preview(['--network', 'testnet', '--vault', vault], async (out) => {
    dir = line(out, 'Temp wallet folder');
    assert.equal(line(out, 'Vault'), vault);
    const address = line(out, 'Wallet address');
    assert.ok(address.startsWith('tlmeow1'));
    assert.ok(existsSync(join(dir, 'wallet.json')));
    assert.equal(JSON.parse(readFileSync(join(dir, 'wallet.json'), 'utf8')).address, address);
    const url = /http:\/\/127\.0\.0\.1:\d+\/#k=([A-Za-z0-9_-]+)/.exec(out)!;
    const origin = url[0].split('/#')[0];
    const state = await get(origin + '/api/state', url[1]);
    assert.equal(state.body.network, 'testnet');
    assert.equal(state.body.unlocked, true);
    assert.equal((await get(origin + '/api/balance', url[1])).body.balance, '5,000');
    const good = new URLSearchParams(/#(pay=1&[^\s]+)/.exec(out.split('Should be accepted:')[1])![1]);
    const check = await get(origin + '/api/send/check', url[1], { to: good.get('to'), amount: good.get('amount'), memo: good.get('memo'), network: good.get('network'), expires: good.get('expires') });
    assert.equal(check.status, 200, String(check.body.error));
    assert.equal(check.body.to, vault);
  });
  assert.equal(code, 0);
  assert.match(out, /Stopped\. The temp wallet folder is removed\./);
  assert.ok(dir && !existsSync(dir), dir);
  for (const l of out.split(/\r?\n/)) assert.ok(ALLOWED.some((r) => r.test(l)), `unexpected line: ${l}`);
});

test('dev script on regtest by default: the test wallet, the default vault, and Ctrl+C removes the temp folder', async () => {
  let dir = '';
  const { out, code } = await preview([], async (out) => {
    dir = line(out, 'Temp wallet folder');
    assert.ok(line(out, 'Wallet address').startsWith('rlmeow1'));
    assert.equal(line(out, 'Vault'), encodeAddress(getParams('regtest'), new Uint8Array(32).fill(9)));
  });
  assert.equal(code, 0);
  assert.ok(dir && !existsSync(dir));
  for (const l of out.split(/\r?\n/)) assert.ok(ALLOWED.some((r) => r.test(l)), `unexpected line: ${l}`);
});

test('the page without a key: a tab from a pay link shows the wait note and where the address is, a tab that lost its key keeps the old text', () => {
  const html = readFileSync(join(import.meta.dirname, 'ui', 'index.html'), 'utf8');
  const app = readFileSync(join(import.meta.dirname, 'ui', 'app.js'), 'utf8');
  const nokey = /<section id="v-nokey" hidden>([\s\S]*?)<\/section>/.exec(html)![1];
  assert.match(nokey, /<div id="nokey-lost">\s*<h2>This page lost its <em>session key<\/em><\/h2>/);
  // True for the desktop window and for a wallet started in a terminal.
  assert.match(nokey, /<p id="nokey-pay" hidden>Your LMEOW Wallet window picks it up\. To open that window, start the wallet from its shortcut\. If you started the wallet in a terminal, open the full address it printed there\.<\/p>/);
  assert.match(app, /\$\('nokey-lost'\)\.hidden = fromPayLink;/);
  assert.match(app, /\$\('nokey-pay'\)\.hidden = !where;/);
  // Every way to the no key view goes through the one function that picks the text.
  assert.equal(app.match(/show\('nokey'\)/g)?.length, 1);
});
