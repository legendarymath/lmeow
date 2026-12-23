import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAddress, equal, getParams, tagged, utf8, walletKeyFromSeed } from '../core/index.ts';
import { createKeyFile, decryptKeyFile, decryptReserveKeyFile, decryptVaultKeyFile, encryptSeed, readKeyInfo, unlockKeyFile, unlockReserveKeyFile, unlockVaultKeyFile } from './keyfile.ts';

// Smallest accepted cost so the tests stay quick. Real keys use DEFAULT_SCRYPT.
const FAST = { N: 2 ** 14, r: 8, p: 1 };

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-keyfile-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('key file round trip gives back the same key', () => {
  withDir((dir) => {
    const path = join(dir, 'ckpt.key');
    const info = createKeyFile(path, 'checkpoint', 'correct horse battery', FAST);
    assert.equal(readKeyInfo(path).role, 'checkpoint');
    const { role, key } = unlockKeyFile(path, 'correct horse battery');
    assert.equal(role, 'checkpoint');
    assert.ok(equal(key.publicKey, info.publicKey));
    assert.equal(key.secretKey.length, 4032);
    assert.ok(!readFileSync(path, 'utf8').includes(Buffer.from(key.secretKey.subarray(32, 64)).toString('hex')));
  });
});

test('wrong password fails', () => {
  withDir((dir) => {
    const path = join(dir, 'm.key');
    createKeyFile(path, 'master', 'correct horse battery', FAST);
    assert.throws(() => unlockKeyFile(path, 'correct horse batterz'), /wrong password/);
  });
});

test('a tampered key file fails', () => {
  withDir((dir) => {
    const path = join(dir, 'm.key');
    createKeyFile(path, 'master', 'correct horse battery', FAST);
    const original = JSON.parse(readFileSync(path, 'utf8'));

    const flipCipher = structuredClone(original);
    const c: string = flipCipher.cipher.ciphertext;
    flipCipher.cipher.ciphertext = (c[0] === '0' ? '1' : '0') + c.slice(1);
    writeFileSync(path + '.a', JSON.stringify(flipCipher));
    assert.throws(() => unlockKeyFile(path + '.a', 'correct horse battery'), /wrong password, or the key file has been changed/);

    const swapRole = structuredClone(original);
    swapRole.role = 'checkpoint';
    writeFileSync(path + '.b', JSON.stringify(swapRole));
    assert.throws(() => unlockKeyFile(path + '.b', 'correct horse battery'), /has been changed/);

    const weakKdf = structuredClone(original);
    weakKdf.kdf.N = 2 ** 10;
    writeFileSync(path + '.c', JSON.stringify(weakKdf));
    assert.throws(() => unlockKeyFile(path + '.c', 'correct horse battery'), /outside the accepted range/);
  });
});

test('an existing key file is never overwritten', () => {
  withDir((dir) => {
    const path = join(dir, 'm.key');
    createKeyFile(path, 'master', 'correct horse battery', FAST);
    const before = readFileSync(path, 'utf8');
    assert.throws(() => createKeyFile(path, 'master', 'another password here', FAST), /EEXIST/);
    assert.equal(readFileSync(path, 'utf8'), before);
  });
});

test('a reserve key file names the reserve address, readable without the password, and opens to the same wallet key', () => {
  withDir((dir) => {
    const regtest = getParams('regtest');
    const seed = tagged('LMEOW-DEV-reserve', utf8(regtest.magic));
    const want = walletKeyFromSeed(seed);
    const path = join(dir, 'reserve.key');
    writeFileSync(path, encryptSeed('reserve', seed, 'correct horse battery', FAST));
    const info = readKeyInfo(path);
    assert.equal(info.role, 'reserve');
    assert.ok(info.address && equal(info.address, want.address));
    const key = unlockReserveKeyFile(path, 'correct horse battery');
    assert.ok(equal(key.address, want.address));
    assert.ok(equal(key.backupPublicKey, want.backupPublicKey));
    // Master and checkpoint files name no address.
    const m = join(dir, 'm.key');
    createKeyFile(m, 'master', 'correct horse battery', FAST);
    assert.equal(readKeyInfo(m).address, undefined);
    assert.equal(encodeAddress(regtest, info.address!).startsWith('rlmeow1'), true);
  });
});

test('a changed address in a reserve key file makes opening fail', () => {
  const seed = tagged('LMEOW-DEV-reserve', utf8(getParams('regtest').magic));
  const text = encryptSeed('reserve', seed, 'correct horse battery', FAST);
  const f = JSON.parse(text);
  const flipped = (f.address[0] === '0' ? '1' : '0') + f.address.slice(1);
  const changed = JSON.stringify({ ...f, address: flipped });
  assert.throws(() => decryptReserveKeyFile(changed, 'correct horse battery'), /wrong password, or the key file has been changed/);
  assert.throws(() => decryptKeyFile(changed, 'correct horse battery'), /wrong password, or the key file has been changed/);
  const dropped = JSON.stringify({ ...f, address: undefined });
  assert.throws(() => decryptReserveKeyFile(dropped, 'correct horse battery'), /wrong password, or the key file has been changed/);
  const onMaster = JSON.stringify({ ...f, role: 'master' });
  assert.throws(() => decryptKeyFile(onMaster, 'correct horse battery'), /not a reserve address/);
});

// docs/SPEC.md section 13.4: the vault of the door has its own role, so it can never be taken for the reserve.

test('a vault key file names its address and opens only as the vault key', () => {
  withDir((dir) => {
    const seed = tagged('LMEOW-TEST-vault', utf8(getParams('regtest').magic));
    const want = walletKeyFromSeed(seed);
    const path = join(dir, 'vault.key');
    writeFileSync(path, encryptSeed('vault', seed, 'correct horse battery', FAST));
    const info = readKeyInfo(path);
    assert.equal(info.role, 'vault');
    assert.ok(info.address && equal(info.address, want.address));
    const key = unlockVaultKeyFile(path, 'correct horse battery');
    assert.ok(equal(key.address, want.address));
    assert.ok(equal(key.backupPublicKey, want.backupPublicKey));
    assert.throws(() => unlockReserveKeyFile(path, 'correct horse battery'), /holds a vault key, not the reserve key/);
    const reserve = join(dir, 'reserve.key');
    writeFileSync(reserve, encryptSeed('reserve', seed, 'correct horse battery', FAST));
    assert.throws(() => unlockVaultKeyFile(reserve, 'correct horse battery'), /holds a reserve key, not the vault key/);
    const master = join(dir, 'm.key');
    createKeyFile(master, 'master', 'correct horse battery', FAST);
    assert.throws(() => unlockVaultKeyFile(master, 'correct horse battery'), /holds a master key, not the vault key/);
    const made = join(dir, 'made.key');
    const madeInfo = createKeyFile(made, 'vault', 'correct horse battery', FAST);
    assert.equal(madeInfo.role, 'vault');
    assert.ok(madeInfo.address);
    assert.ok(equal(unlockVaultKeyFile(made, 'correct horse battery').address, madeInfo.address!));
  });
});

test('changing the role text between reserve and vault makes the file fail to open, both ways', () => {
  const seed = tagged('LMEOW-TEST-vault', utf8(getParams('regtest').magic));
  const reserve = JSON.parse(encryptSeed('reserve', seed, 'correct horse battery', FAST));
  const vault = JSON.parse(encryptSeed('vault', seed, 'correct horse battery', FAST));
  const asVault = JSON.stringify({ ...reserve, role: 'vault' });
  const asReserve = JSON.stringify({ ...vault, role: 'reserve' });
  assert.throws(() => decryptVaultKeyFile(asVault, 'correct horse battery'), /wrong password, or the key file has been changed/);
  assert.throws(() => decryptKeyFile(asVault, 'correct horse battery'), /wrong password, or the key file has been changed/);
  assert.throws(() => decryptReserveKeyFile(asReserve, 'correct horse battery'), /wrong password, or the key file has been changed/);
  assert.throws(() => decryptKeyFile(asReserve, 'correct horse battery'), /wrong password, or the key file has been changed/);
  const noAddress = JSON.stringify({ ...vault, address: undefined });
  assert.throws(() => decryptVaultKeyFile(noAddress, 'correct horse battery'), /vault key file names no address/);
});
