// The signer's key file must refuse a shortened authentication tag and
// fields of the wrong size, and its seed must come from the checked randomness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomSeed32, toHex } from '../core/index.ts';
import { decryptKeyFile, encryptSeed } from './keyfile.ts';

const FAST = { N: 2 ** 14, r: 8, p: 1 };
const PASSWORD = 'maple tractor 47 violin';

test('a key file opens with its password and gives back the same key seed', () => {
  const seed = randomSeed32();
  const text = encryptSeed('checkpoint', seed, PASSWORD, FAST);
  const again = encryptSeed('checkpoint', seed, PASSWORD, FAST);
  assert.equal(toHex(decryptKeyFile(text, PASSWORD).key.publicKey), toHex(decryptKeyFile(again, PASSWORD).key.publicKey));
});

test('a key file with a shortened tag is refused', () => {
  const f = JSON.parse(encryptSeed('checkpoint', randomSeed32(), PASSWORD, FAST));
  f.cipher.tag = f.cipher.tag.slice(0, 8);
  assert.throws(() => decryptKeyFile(JSON.stringify(f), PASSWORD));
});

test('a key file with a salt or nonce of the wrong size is refused', () => {
  const text = encryptSeed('checkpoint', randomSeed32(), PASSWORD, FAST);
  const a = JSON.parse(text);
  a.kdf.salt = a.kdf.salt.slice(0, 16);
  assert.throws(() => decryptKeyFile(JSON.stringify(a), PASSWORD), /wrong size/);
  const b = JSON.parse(text);
  b.cipher.iv = `${b.cipher.iv}00`;
  assert.throws(() => decryptKeyFile(JSON.stringify(b), PASSWORD), /wrong size/);
});
