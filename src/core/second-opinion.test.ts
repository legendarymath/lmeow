// A second opinion on both signature schemes. LMEOW signs and verifies with
// the noble library. Node carries its own, separate implementation of ML-DSA-65
// and SLH-DSA-SHAKE-192s inside OpenSSL. These tests make the two check each
// other: what one signs the other must accept, and both must make the same
// public key from the same secret. Nothing here is downloaded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as osslSign, verify as osslVerify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import {
  backupSign,
  backupVerify,
  keyFromMnemonic,
  keyFromSeed,
  sign,
  tagged,
  toHex,
  utf8,
  verify,
} from './index.ts';

const PHRASE = `${'abandon '.repeat(23)}art`;
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');

// True when this Node can make a key of the scheme, so it has the scheme built in.
function supported(alg: string): boolean {
  try {
    generateKeyPairSync(alg.toLowerCase() as 'ml-dsa-65');
    return true;
  } catch {
    return false;
  }
}

function publicKeyObject(alg: string, pub: Uint8Array): KeyObject {
  return createPublicKey({ key: { kty: 'AKP', alg, pub: b64(pub) } as never, format: 'jwk' });
}

function privateKeyObject(alg: string, pub: Uint8Array, priv: Uint8Array): KeyObject {
  return createPrivateKey({ key: { kty: 'AKP', alg, pub: b64(pub), priv: b64(priv) } as never, format: 'jwk' });
}

// An ML-DSA-65 private key given to OpenSSL as its 32 byte seed and nothing
// else, in the standard private key wrapping. OpenSSL then has to make the
// whole key pair from the seed on its own.
const ML_DSA_65_SEED_HEAD = Buffer.from('3034020100300b06096086480165030403120422' + '8020', 'hex');
function mlDsaFromSeedOnly(seed: Uint8Array): KeyObject {
  return createPrivateKey({ key: Buffer.concat([ML_DSA_65_SEED_HEAD, seed]), format: 'der', type: 'pkcs8' });
}

function exportedPub(key: KeyObject): Uint8Array {
  const jwk = createPublicKey(key).export({ format: 'jwk' }) as { pub: string };
  return new Uint8Array(Buffer.from(jwk.pub, 'base64url'));
}

const message = tagged('LMEOW-SECOND-OPINION', utf8('one message'));
const other = tagged('LMEOW-SECOND-OPINION', utf8('another message'));

test('ML-DSA-65: OpenSSL makes the same public key from the same 32 byte seed', { skip: !supported('ML-DSA-65') }, () => {
  for (const name of ['a', 'b', 'c']) {
    const seed = tagged('LMEOW-SECOND-OPINION-SEED', utf8(name));
    assert.equal(toHex(exportedPub(mlDsaFromSeedOnly(seed))), toHex(keyFromSeed(seed).publicKey));
  }
});

test('ML-DSA-65: OpenSSL accepts what LMEOW signs, and LMEOW accepts what OpenSSL signs', { skip: !supported('ML-DSA-65') }, () => {
  const seed = tagged('LMEOW-SECOND-OPINION-SEED', utf8('a'));
  const ours = keyFromSeed(seed);
  const pub = publicKeyObject('ML-DSA-65', ours.publicKey);
  // OpenSSL signs with the key pair it made from the seed on its own.
  const priv = mlDsaFromSeedOnly(seed);

  const sigOurs = sign(message, ours.secretKey);
  assert.equal(osslVerify(null, message, pub, sigOurs), true);
  assert.equal(osslVerify(null, other, pub, sigOurs), false);

  const sigTheirs = new Uint8Array(osslSign(null, message, priv));
  assert.equal(sigTheirs.length, 3309);
  assert.equal(verify(sigTheirs, message, ours.publicKey), true);
  assert.equal(verify(sigTheirs, other, ours.publicKey), false);
});

test('ML-DSA-65: the wallet key of the public test phrase passes the same check', { skip: !supported('ML-DSA-65') }, () => {
  const key = keyFromMnemonic(PHRASE, 0);
  const pub = publicKeyObject('ML-DSA-65', key.publicKey);
  assert.equal(osslVerify(null, message, pub, sign(message, key.secretKey)), true);
});

test('SLH-DSA-SHAKE-192s: OpenSSL accepts what LMEOW signs, and LMEOW accepts what OpenSSL signs', { skip: !supported('SLH-DSA-SHAKE-192s') }, () => {
  const key = keyFromMnemonic(PHRASE, 0);
  const pub = publicKeyObject('SLH-DSA-SHAKE-192s', key.backupPublicKey);
  // In this key format the private part of an SLH-DSA key is the whole 96 byte
  // secret key. OpenSSL takes its last 24 bytes as the public root without
  // working it out again, so the proof that our root is right is the pair of
  // signature checks below: a wrong root fails both.
  const priv = privateKeyObject('SLH-DSA-SHAKE-192s', key.backupPublicKey, key.backupSecretKey);

  const sigOurs = backupSign(message, key.backupSecretKey);
  assert.equal(sigOurs.length, 16224);
  assert.equal(osslVerify(null, message, pub, sigOurs), true);
  assert.equal(osslVerify(null, other, pub, sigOurs), false);

  const sigTheirs = new Uint8Array(osslSign(null, message, priv));
  assert.equal(sigTheirs.length, 16224);
  assert.equal(backupVerify(sigTheirs, message, key.backupPublicKey), true);
  assert.equal(backupVerify(sigTheirs, other, key.backupPublicKey), false);
});

test('this Node has both schemes built in, so none of the checks above was skipped', () => {
  assert.equal(supported('ML-DSA-65'), true, 'Node has no ML-DSA-65. The second opinion tests were skipped.');
  assert.equal(supported('SLH-DSA-SHAKE-192s'), true, 'Node has no SLH-DSA-SHAKE-192s. The second opinion tests were skipped.');
});
