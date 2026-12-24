// The program as an operator starts it: settings file, key file, password on standard input.
// Regtest only, the node is the fake on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getParams, newMnemonic } from '../core/index.ts';
import { encryptKeystore, writeKeystore } from '../wallet/keystore.ts';
import { FakeNode } from './testing/fakeNode.ts';
import { basic, raw } from './testing/harness.ts';

const KEY_PASSWORD = 'seven unrelated words make this key file safe';

test('main: starts from a settings file and a key file, answers a call, and stops on SIGTERM', async () => {
  const params = getParams('regtest');
  const node = new FakeNode(params, () => (params.genesisTimestamp + 100) * 1000);
  await node.start();
  const dir = mkdtempSync(join(tmpdir(), 'mm_wp5-main-'));
  try {
    const ks = encryptKeystore(params, newMnemonic(), KEY_PASSWORD, { N: 1 << 12, r: 8, p: 1 });
    writeKeystore(join(dir, 'bridge-key.json'), ks);
    writeFileSync(
      join(dir, 'auxrpc.json'),
      JSON.stringify({ network: 'regtest', nodeUrl: node.url, port: 0, rpcUser: 'pool', rpcPassword: 'p'.repeat(20), keyFile: 'bridge-key.json', dataDir: 'data' }),
    );
    const child = spawn(process.execPath, [join(import.meta.dirname, 'main.ts'), '--settings', join(dir, 'auxrpc.json')], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stderr.on('data', (c: Buffer) => (err += c.toString()));
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no start line. out: ${out} err: ${err}`)), 60_000);
      child.stdout.on('data', (c: Buffer) => {
        out += c.toString();
        const m = /bridge for regtest on 127\.0\.0\.1:(\d+), node .* payout address (\S+)/.exec(out);
        if (m) {
          clearTimeout(timer);
          assert.equal(m[2], ks.address);
          resolve(Number(m[1]));
        }
      });
      child.on('exit', (code) => reject(new Error(`exited ${code}. out: ${out} err: ${err}`)));
      child.stdin.write(KEY_PASSWORD + '\n');
    });
    const res = await raw(port, JSON.stringify({ id: 1, method: 'getaccountaddress', params: [''] }), { authorization: basic('pool', 'p'.repeat(20)) });
    assert.equal(JSON.parse(res.text).result, ks.address);
    const code = await new Promise<number | null>((resolve) => {
      child.removeAllListeners('exit');
      child.on('exit', (c) => resolve(c));
      child.kill('SIGTERM');
    });
    assert.ok(code === 0 || code === null, String(code));
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main: a wrong password starts nothing', async () => {
  const params = getParams('regtest');
  const node = new FakeNode(params, () => (params.genesisTimestamp + 100) * 1000);
  await node.start();
  const dir = mkdtempSync(join(tmpdir(), 'mm_wp5-main-'));
  try {
    writeKeystore(join(dir, 'k.json'), encryptKeystore(params, newMnemonic(), KEY_PASSWORD, { N: 1 << 12, r: 8, p: 1 }));
    writeFileSync(join(dir, 's.json'), JSON.stringify({ network: 'regtest', nodeUrl: node.url, port: 0, rpcUser: 'pool', rpcPassword: 'p'.repeat(20), keyFile: 'k.json' }));
    const child = spawn(process.execPath, [join(import.meta.dirname, 'main.ts'), '--settings', join(dir, 's.json')], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c: Buffer) => (err += c.toString()));
    child.stdin.end('not the password at all\n');
    const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
    assert.equal(code, 1);
    assert.match(err, /does not open the key file/);
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
