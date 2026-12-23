import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { addressFromHashes, addressOf, backupKeyHash, decodeAddress, encodeAddress, everydayKeyHash, isValidAddress } from './address.ts';
import { getParams } from './params.ts';
import { sha3 } from './hash.ts';
import { utf8 } from './bytes.ts';
import { ConsensusError } from './errors.ts';

const reg = getParams('regtest');
const test1 = getParams('testnet');
const main = getParams('main');
const hash = sha3(utf8('whiskers'));

// RULES_FORMAT.md F1 by hand, with the hash library called directly.
function byHand(tag: string, ...parts: Uint8Array[]): Uint8Array {
  const out: number[] = [tag.length, ...utf8(tag)];
  for (const p of parts) out.push(p.length & 0xff, (p.length >> 8) & 0xff, (p.length >> 16) & 0xff, p.length >>> 24, ...p);
  return sha3_256(Uint8Array.from(out));
}

const isBadKey = (e: unknown) => e instanceof ConsensusError && e.code === 'bad-key';
const pk = new Uint8Array(1952).fill(3);
const bpk = new Uint8Array(48).fill(5);

test('HA, HB and AH match RULES_FORMAT.md F4 by hand', () => {
  const hA = byHand('LMEOW-PK-ML-DSA-65', pk);
  const kB = byHand('LMEOW-PK-SLH-DSA-SHAKE-192s', bpk);
  assert.deepEqual(everydayKeyHash(pk), hA);
  assert.deepEqual(backupKeyHash(bpk), kB);
  assert.deepEqual(addressFromHashes(hA, kB), byHand('LMEOW-ADDR-v1', hA, kB));
  assert.deepEqual(addressOf(pk, bpk), byHand('LMEOW-ADDR-v1', hA, kB));
  // The key hash is no longer the plain SHA3 of the key.
  assert.notDeepEqual(everydayKeyHash(pk), sha3(pk));
  // The two halves are not interchangeable.
  assert.notDeepEqual(addressFromHashes(hA, kB), addressFromHashes(kB, hA));
});

test('changing either key changes the address', () => {
  const base = addressOf(pk, bpk);
  for (const i of [0, 1000, 1951]) {
    const other = pk.slice();
    other[i] ^= 1;
    assert.notDeepEqual(addressOf(other, bpk), base, `everyday byte ${i}`);
  }
  for (const i of [0, 20, 47]) {
    const other = bpk.slice();
    other[i] ^= 1;
    assert.notDeepEqual(addressOf(pk, other), base, `backup byte ${i}`);
  }
});

test('keys and key hashes of the wrong length are refused', () => {
  assert.throws(() => backupKeyHash(new Uint8Array(47)), isBadKey);
  assert.throws(() => backupKeyHash(new Uint8Array(49)), isBadKey);
  assert.throws(() => addressOf(pk, new Uint8Array(47)), isBadKey);
  assert.throws(() => addressOf(pk, pk), isBadKey);
  assert.throws(() => everydayKeyHash(new Uint8Array(1951)), isBadKey);
  assert.throws(() => everydayKeyHash(bpk), isBadKey);
  assert.throws(() => addressFromHashes(new Uint8Array(31), hash), isBadKey);
  assert.throws(() => addressFromHashes(hash, bpk), isBadKey);
});

test('address round trip on every network', () => {
  for (const p of [main, test1, reg]) {
    const text = encodeAddress(p, hash);
    assert.ok(text.startsWith(p.addressPrefix + '1'));
    assert.deepEqual(decodeAddress(p, text), hash);
    assert.ok(isValidAddress(p, text));
  }
});

test('wrong network prefix is rejected', () => {
  const text = encodeAddress(reg, hash);
  assert.throws(() => decodeAddress(main, text), (e: unknown) => e instanceof ConsensusError && e.code === 'wrong-network');
  assert.ok(!isValidAddress(test1, text));
  assert.ok(!isValidAddress(reg, encodeAddress(test1, hash)));
});

test('corrupted checksum is rejected', () => {
  const text = encodeAddress(reg, hash);
  const last = text[text.length - 1];
  const bad = text.slice(0, -1) + (last === 'q' ? 'p' : 'q');
  assert.throws(() => decodeAddress(reg, bad), ConsensusError);
  const mid = Math.floor(text.length / 2);
  const bad2 = text.slice(0, mid) + (text[mid] === 'q' ? 'p' : 'q') + text.slice(mid + 1);
  assert.ok(!isValidAddress(reg, bad2));
});

test('bad lengths and garbage are rejected', () => {
  assert.throws(() => encodeAddress(reg, new Uint8Array(31)));
  assert.ok(!isValidAddress(reg, ''));
  assert.ok(!isValidAddress(reg, 'rlmeow1'));
  assert.ok(!isValidAddress(reg, 'hello'));
  assert.ok(!isValidAddress(reg, encodeAddress(reg, hash).toUpperCase().slice(0, -1) + 'q'));
});

test('valid bech32m with the wrong payload is rejected', async () => {
  const { bech32m } = await import('@scure/base');
  const noVersion = bech32m.encode('rlmeow', bech32m.toWords(hash));
  assert.ok(!isValidAddress(reg, noVersion));
  const v1 = new Uint8Array(33);
  v1[0] = 1;
  v1.set(hash, 1);
  assert.ok(!isValidAddress(reg, bech32m.encode('rlmeow', bech32m.toWords(v1))));
});
