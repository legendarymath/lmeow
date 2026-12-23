import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAddress, founderKeys, getParams, tagged, toHex, utf8, verifyCert } from '../core/index.ts';
import { encryptSeed, readKeyInfo } from './keyfile.ts';
import { readCertFile } from './certfile.ts';

const TOOL = join(import.meta.dirname, 'keytool.ts');

function keytool(args: string[], input = ''): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [TOOL, ...args], { input, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('keytool makes a key, a certificate that core accepts, and refuses another network', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-keytool-'));
  try {
    const regtest = getParams('regtest');
    const pw = 'correct horse battery';

    const ckpt = join(dir, 'checkpoint.key');
    const made = keytool(['new-key', '--role', 'checkpoint', '--out', ckpt, '--network', 'regtest'], `${pw}\n${pw}\n`);
    assert.equal(made.code, 0, made.err);
    const pubHex = toHex(readKeyInfo(ckpt).publicKey);
    assert.match(made.out, new RegExp(`public key: ${pubHex}`));
    // A checkpoint key never owns coins, so it has no address.
    assert.doesNotMatch(made.out, /address/i);
    assert.match(made.out, /signs checkpoints only/);

    const again = keytool(['new-key', '--role', 'checkpoint', '--out', ckpt], `${pw}\n${pw}\n`);
    assert.notEqual(again.code, 0);
    assert.match(again.err, /already exists/);

    const mismatch = keytool(['new-key', '--role', 'master', '--out', join(dir, 'x.key')], `${pw}\nsomething else\n`);
    assert.notEqual(mismatch.code, 0);
    assert.match(mismatch.err, /do not match/);

    const shown = keytool(['pubkey', '--key', ckpt]);
    assert.equal(shown.out.trim(), pubHex);

    // The regtest master is the public dev key, stored here the way the owner would store a real one.
    const master = join(dir, 'master.key');
    writeFileSync(master, encryptSeed('master', tagged('LMEOW-DEV-master', utf8(regtest.magic)), pw, { N: 2 ** 14, r: 8, p: 1 }));

    const certPath = join(dir, 'cert.json');
    const cert = keytool(
      ['make-cert', '--master', master, '--checkpoint-pubkey', ckpt, '--serial', '3', '--valid-from', '100', '--network', 'regtest', '--out', certPath],
      `${pw}\n`,
    );
    assert.equal(cert.code, 0, cert.err);

    const { network, cert: c } = readCertFile(certPath);
    assert.equal(network, 'regtest');
    assert.equal(c.serial, 3);
    assert.equal(c.validFromHeight, 100);
    assert.equal(toHex(c.checkpointPubKey), pubHex);
    assert.equal(verifyCert(regtest, c, founderKeys(regtest).masterPubKey), true);
    const testnet = getParams('testnet');
    assert.equal(verifyCert(testnet, c, founderKeys(testnet).masterPubKey), false);

    const ok = keytool(['verify-cert', '--cert', certPath, '--network', 'regtest']);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /^valid: network regtest, serial 3/);

    const wrong = keytool(['verify-cert', '--cert', certPath, '--network', 'testnet']);
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, /INVALID/);

    const wrongMaster = keytool(
      ['make-cert', '--master', master, '--checkpoint-pubkey', pubHex, '--serial', '1', '--valid-from', '0', '--network', 'testnet', '--out', join(dir, 'c2.json')],
      `${pw}\n`,
    );
    assert.notEqual(wrongMaster.code, 0);
    assert.match(wrongMaster.err, /not the testnet master key/);

    const badPw = keytool(
      ['make-cert', '--master', master, '--checkpoint-pubkey', pubHex, '--serial', '1', '--valid-from', '0', '--network', 'regtest', '--out', join(dir, 'c3.json')],
      'not the password\n',
    );
    assert.notEqual(badPw.code, 0);
    assert.match(badPw.err, /wrong password/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('keytool shows what goes into params.ts: the master public key and the reserve address of each network', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-keytool-'));
  try {
    const regtest = getParams('regtest');
    const pw = 'correct horse battery';
    const master = join(dir, 'master.key');
    const madeMaster = keytool(['new-key', '--role', 'master', '--out', master, '--network', 'regtest'], `${pw}\n${pw}\n`);
    assert.equal(madeMaster.code, 0, madeMaster.err);
    assert.match(madeMaster.out, new RegExp(`public key: ${toHex(readKeyInfo(master).publicKey)}`));
    assert.match(madeMaster.out, /masterPubKeyHex/);
    assert.doesNotMatch(madeMaster.out, /reserveAddress/);

    // The regtest reserve is the public dev key, so its address is known.
    const reserve = join(dir, 'reserve.key');
    writeFileSync(reserve, encryptSeed('reserve', tagged('LMEOW-DEV-reserve', utf8(regtest.magic)), pw, { N: 2 ** 14, r: 8, p: 1 }));
    const address = founderKeys(regtest).reserveAddress;
    const info = keytool(['info', '--key', reserve]);
    assert.equal(info.code, 0, info.err);
    for (const name of ['main', 'testnet', 'regtest'] as const) {
      assert.match(info.out, new RegExp(`reserveAddress \\(${name}\\): ${encodeAddress(getParams(name), address)}`));
    }
    const one = keytool(['info', '--key', reserve, '--network', 'regtest']);
    assert.match(one.out, new RegExp(`reserveAddress \\(regtest\\): ${encodeAddress(regtest, address)}`));
    assert.doesNotMatch(one.out, /\(main\)/);

    const madeReserve = keytool(['new-key', '--role', 'reserve', '--out', join(dir, 'r2.key'), '--network', 'testnet'], `${pw}\n${pw}\n`);
    assert.equal(madeReserve.code, 0, madeReserve.err);
    assert.match(madeReserve.out, /reserveAddress \(testnet\): tlmeow1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('keytool makes a vault key, prints the vault address, says it never goes into params.ts, and check-settings compares nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-keytool-'));
  try {
    const pw = 'correct horse battery';
    const path = join(dir, 'vault.key');
    const made = keytool(['new-key', '--role', 'vault', '--out', path, '--network', 'testnet'], `${pw}\n${pw}\n`);
    assert.equal(made.code, 0, made.err);
    const info = readKeyInfo(path);
    assert.equal(info.role, 'vault');
    assert.match(made.out, new RegExp(`vault address \\(testnet\\): ${encodeAddress(getParams('testnet'), info.address!)}`));
    assert.match(made.out, /vault of the door/);
    assert.match(made.out, /Do NOT put it into params\.ts/);
    assert.match(made.out, /--vault/);
    assert.match(made.out, /vaultAddress/);
    assert.doesNotMatch(made.out, /reserveAddress/);
    assert.doesNotMatch(made.out, /\(main\)/);
    const all = keytool(['info', '--key', path]);
    for (const name of ['main', 'testnet', 'regtest'] as const) assert.match(all.out, new RegExp(`vault address \\(${name}\\)`));
    const check = keytool(['check-settings', '--key', path, '--network', 'regtest']);
    assert.equal(check.code, 0, check.err);
    assert.match(check.out, /This is a vault key file/);
    assert.match(check.out, /nothing was compared/);
    assert.doesNotMatch(check.out, /match/i);
    const help = keytool(['help']);
    assert.match(help.out, /master\|checkpoint\|reserve\|vault/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
