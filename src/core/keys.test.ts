import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_shake_192s } from '@noble/post-quantum/slh-dsa.js';
import { mnemonicToSeedSync } from '@scure/bip39';
import { backupSign, backupVerify, isValidMnemonic, keyFromMnemonic, keyFromSeed, newMnemonic, sign, verify, walletKeyFromSeed } from './keys.ts';
import { BACKUP_PUBKEY_BYTES, BACKUP_SECKEY_BYTES, BACKUP_SIG_BYTES, PUBKEY_BYTES, SIG_BYTES } from './params.ts';
import { sha3 } from './hash.ts';
import { toHex, utf8 } from './bytes.ts';

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon '
  + 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';

// RULES_FORMAT.md F1 by hand, with the hash library called directly.
function byHand(tag: string, ...parts: Uint8Array[]): Uint8Array {
  const out: number[] = [tag.length, ...utf8(tag)];
  for (const p of parts) out.push(p.length & 0xff, (p.length >> 8) & 0xff, (p.length >> 16) & 0xff, p.length >>> 24, ...p);
  return sha3_256(Uint8Array.from(out));
}

// Made once and reused: a wallet key takes about 0.35 s.
const phraseKey = keyFromMnemonic(PHRASE, 0);

test('newMnemonic gives a valid 24 word phrase', () => {
  const m = newMnemonic();
  assert.equal(m.split(' ').length, 24);
  assert.ok(isValidMnemonic(m));
  assert.notEqual(newMnemonic(), m);
});

test('isValidMnemonic rejects wrong checksums, word counts and unknown words', () => {
  assert.ok(isValidMnemonic(PHRASE));
  assert.ok(!isValidMnemonic(PHRASE.replace(/art$/, 'abandon')));
  assert.ok(!isValidMnemonic('abandon '.repeat(11) + 'about'));
  assert.ok(!isValidMnemonic(PHRASE.replace(/art$/, 'meow')));
  assert.ok(!isValidMnemonic(''));
});

test('keyFromMnemonic is deterministic and differs by index', () => {
  const a = phraseKey;
  const b = keyFromMnemonic(PHRASE, 0);
  const c = keyFromMnemonic(PHRASE, 1);
  assert.deepEqual(a.publicKey, b.publicKey);
  assert.deepEqual(a.secretKey, b.secretKey);
  assert.deepEqual(a.backupPublicKey, b.backupPublicKey);
  assert.deepEqual(a.backupSecretKey, b.backupSecretKey);
  assert.deepEqual(a.address, b.address);
  assert.notDeepEqual(a.publicKey, c.publicKey);
  assert.notDeepEqual(a.backupPublicKey, c.backupPublicKey);
  assert.notDeepEqual(a.address, c.address);
  assert.equal(a.publicKey.length, PUBKEY_BYTES);
  assert.equal(a.backupPublicKey.length, BACKUP_PUBKEY_BYTES);
  assert.equal(a.backupSecretKey.length, BACKUP_SECKEY_BYTES);
  assert.deepEqual(keyFromMnemonic(`  ${PHRASE.replaceAll(' ', '   ')} `).address, a.address);
  assert.throws(() => keyFromMnemonic('not a phrase'));
});

test('keyFromSeed is deterministic and needs 32 bytes', () => {
  const seed = sha3(utf8('cat'));
  assert.deepEqual(keyFromSeed(seed).publicKey, keyFromSeed(seed).publicKey);
  assert.throws(() => keyFromSeed(new Uint8Array(31)));
  assert.throws(() => walletKeyFromSeed(new Uint8Array(33)));
});

// RULES_FORMAT.md F3: keySeed = TAGGED("LMEOW-KEY-v1", S, u32(i)), then
// b_n = TAGGED("LMEOW-BACKUP-KEY-v1", keySeed, u8(n)) for n = 0, 1, 2, and the
// backup key is SLH-DSA-SHAKE-192s key generation from the first 72 bytes of b0 || b1 || b2.
test('the backup key by hand from the key seed', () => {
  const S = mnemonicToSeedSync(PHRASE);
  const keySeed = byHand('LMEOW-KEY-v1', S, new Uint8Array([0, 0, 0, 0]));
  const b = [0, 1, 2].map((n) => byHand('LMEOW-BACKUP-KEY-v1', keySeed, new Uint8Array([n])));
  const material = new Uint8Array(96);
  b.forEach((part, n) => material.set(part, 32 * n));
  const backup = slh_dsa_shake_192s.keygen(material.slice(0, 72));
  assert.equal(toHex(phraseKey.backupPublicKey), toHex(backup.publicKey));
  assert.equal(toHex(phraseKey.backupSecretKey), toHex(backup.secretKey));
  // The everyday key comes from the same key seed, and the address covers both (F4).
  assert.deepEqual(phraseKey.publicKey, keyFromSeed(keySeed).publicKey);
  const address = byHand('LMEOW-ADDR-v1', byHand('LMEOW-PK-ML-DSA-65', phraseKey.publicKey), byHand('LMEOW-PK-SLH-DSA-SHAKE-192s', backup.publicKey));
  assert.deepEqual(phraseKey.address, address);
  // The value the owner's helper computed by hand with the libraries alone.
  assert.equal(toHex(address), '671d068b0554966946400b28f399dd00b0157916230d6ab7dfed5e45356fce94');
  assert.deepEqual(walletKeyFromSeed(keySeed).address, address);
});

test('backupSign then backupVerify, and a changed message, signature byte or key is refused', () => {
  const msg = sha3(utf8('meow'));
  const sig = backupSign(msg, phraseKey.backupSecretKey);
  assert.equal(sig.length, BACKUP_SIG_BYTES);
  assert.ok(backupVerify(sig, msg, phraseKey.backupPublicKey));
  // The scheme itself, called directly, agrees: pure mode, empty context.
  assert.ok(slh_dsa_shake_192s.verify(sig, msg, phraseKey.backupPublicKey));

  const badMsg = msg.slice();
  badMsg[0] ^= 1;
  assert.ok(!backupVerify(sig, badMsg, phraseKey.backupPublicKey));

  for (const i of [0, 100, 8000, BACKUP_SIG_BYTES - 1]) {
    const badSig = sig.slice();
    badSig[i] ^= 1;
    assert.ok(!backupVerify(badSig, msg, phraseKey.backupPublicKey), `signature byte ${i}`);
  }

  const badKey = phraseKey.backupPublicKey.slice();
  badKey[10] ^= 1;
  assert.ok(!backupVerify(sig, msg, badKey));
  const other = keyFromMnemonic(PHRASE, 1);
  assert.ok(!backupVerify(sig, msg, other.backupPublicKey));

  // Garbage gives false, never a throw.
  assert.equal(backupVerify(sig.subarray(1), msg, phraseKey.backupPublicKey), false);
  assert.equal(backupVerify(sig, msg, phraseKey.backupPublicKey.subarray(1)), false);
  assert.equal(backupVerify(sig, msg, phraseKey.publicKey), false);
  assert.equal(backupVerify(null as unknown as Uint8Array, msg, phraseKey.backupPublicKey), false);
  // An everyday signature never passes as a backup signature.
  assert.equal(backupVerify(sign(msg, phraseKey.secretKey), msg, phraseKey.backupPublicKey), false);
});

test('sign then verify, and any flipped bit fails', () => {
  const key = keyFromSeed(sha3(utf8('nine lives')));
  const msg = sha3(utf8('meow'));
  const sig = sign(msg, key.secretKey);
  assert.equal(sig.length, SIG_BYTES);
  assert.ok(verify(sig, msg, key.publicKey));

  const badMsg = msg.slice();
  badMsg[0] ^= 1;
  assert.ok(!verify(sig, badMsg, key.publicKey));

  const badSig = sig.slice();
  badSig[100] ^= 1;
  assert.ok(!verify(badSig, msg, key.publicKey));

  const badKey = key.publicKey.slice();
  badKey[50] ^= 1;
  assert.ok(!verify(sig, msg, badKey));
});

test('verify returns false on garbage instead of throwing', () => {
  const key = keyFromSeed(sha3(utf8('x')));
  const msg = sha3(utf8('y'));
  const sig = sign(msg, key.secretKey);
  assert.equal(verify(sig.subarray(1), msg, key.publicKey), false);
  assert.equal(verify(sig, msg, key.publicKey.subarray(1)), false);
  assert.equal(verify(new Uint8Array(SIG_BYTES).fill(0xff), msg, key.publicKey), false);
  assert.equal(verify(sig, msg, new Uint8Array(PUBKEY_BYTES).fill(0xff)), false);
  assert.equal(verify(new Uint8Array(0), new Uint8Array(0), new Uint8Array(0)), false);
  assert.equal(verify(null as unknown as Uint8Array, msg, key.publicKey), false);
  assert.equal(verify('sig' as unknown as Uint8Array, msg, key.publicKey), false);
});

test('a signature over a message that is not 32 bytes is refused, though the scheme itself accepts it', () => {
  const key = walletKeyFromSeed(sha3(utf8('size')));
  for (const n of [0, 31, 33, 64]) {
    const msg = new Uint8Array(n).fill(7);
    const sig = ml_dsa65.sign(msg, key.secretKey);
    assert.equal(ml_dsa65.verify(sig, msg, key.publicKey), true, `scheme, ${n} bytes`);
    assert.equal(verify(sig, msg, key.publicKey), false, `everyday, ${n} bytes`);
  }
  const msg = new Uint8Array(33).fill(7);
  const sig = slh_dsa_shake_192s.sign(msg, key.backupSecretKey);
  assert.equal(slh_dsa_shake_192s.verify(sig, msg, key.backupPublicKey), true);
  assert.equal(backupVerify(sig, msg, key.backupPublicKey), false);
});
