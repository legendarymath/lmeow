import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { concat, toHex, utf8 } from './bytes.ts';
import { merkleRoot, sha3, tagged, taggedInput } from './hash.ts';

test('sha3 matches the FIPS 202 empty input vector', () => {
  assert.equal(toHex(sha3(new Uint8Array(0))), 'a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a');
});

// RULES_FORMAT.md F1, written out byte by byte:
// u8(len(tag)) || tag || u32le(len(p1)) || p1 || ... || u32le(len(pk)) || pk
test('tagged input is the tag length, the tag, then each part with its u32 length in front', () => {
  const a = new Uint8Array([1, 2]);
  const b = new Uint8Array([3]);
  const expected = new Uint8Array([
    1, 0x54, // tag "T", 1 byte
    2, 0, 0, 0, 1, 2, // part a, 2 bytes
    1, 0, 0, 0, 3, // part b, 1 byte
  ]);
  assert.deepEqual(taggedInput('T', a, b), expected);
  assert.deepEqual(tagged('T', a, b), sha3_256(expected));
  assert.notDeepEqual(tagged('T', a), tagged('U', a));
});

test('tagged input with no parts and with an empty part', () => {
  assert.deepEqual(taggedInput('AB'), new Uint8Array([2, 0x41, 0x42]));
  assert.deepEqual(taggedInput('AB', new Uint8Array(0)), new Uint8Array([2, 0x41, 0x42, 0, 0, 0, 0]));
  assert.notDeepEqual(tagged('AB'), tagged('AB', new Uint8Array(0)));
  const tag = 'LMEOW-TX-v1';
  assert.deepEqual(taggedInput(tag, utf8('x')), concat(new Uint8Array([11]), utf8(tag), new Uint8Array([1, 0, 0, 0]), utf8('x')));
});

test('two different splits of the same bytes give different hashes', () => {
  const ab = utf8('ab');
  const c = utf8('c');
  const a = utf8('a');
  const bc = utf8('bc');
  assert.deepEqual(concat(ab, c), concat(a, bc));
  assert.notDeepEqual(taggedInput('T', ab, c), taggedInput('T', a, bc));
  assert.notDeepEqual(tagged('T', ab, c), tagged('T', a, bc));
  assert.notDeepEqual(tagged('T', utf8('abc')), tagged('T', ab, c));
  // The tag and the first part cannot trade bytes either.
  assert.notDeepEqual(tagged('TA', utf8('b')), tagged('T', utf8('Ab')));
});

test('a bad tag is refused', () => {
  assert.throws(() => tagged(''));
  assert.throws(() => tagged('x'.repeat(256)));
  assert.throws(() => tagged('caf\u00e9'));
  assert.equal(taggedInput('x'.repeat(255))[0], 255);
});

const id = (n: number) => sha3(new Uint8Array([n]));
const pair = (a: Uint8Array, b: Uint8Array) => sha3(concat(a, b));

test('merkleRoot of 0 ids is 32 zero bytes', () => {
  assert.deepEqual(merkleRoot([]), new Uint8Array(32));
});

test('merkleRoot of 1 id is the id', () => {
  assert.deepEqual(merkleRoot([id(1)]), id(1));
});

test('merkleRoot of 2 ids', () => {
  assert.deepEqual(merkleRoot([id(1), id(2)]), pair(id(1), id(2)));
});

test('merkleRoot of 3 ids pairs the odd one with itself', () => {
  const expected = pair(pair(id(1), id(2)), pair(id(3), id(3)));
  assert.deepEqual(merkleRoot([id(1), id(2), id(3)]), expected);
});

test('merkleRoot of 5 ids', () => {
  const ids = [1, 2, 3, 4, 5].map(id);
  const l1 = [pair(ids[0], ids[1]), pair(ids[2], ids[3]), pair(ids[4], ids[4])];
  const l2 = [pair(l1[0], l1[1]), pair(l1[2], l1[2])];
  assert.deepEqual(merkleRoot(ids), pair(l2[0], l2[1]));
});

test('merkleRoot depends on order and rejects wrong id sizes', () => {
  assert.notDeepEqual(merkleRoot([id(1), id(2)]), merkleRoot([id(2), id(1)]));
  assert.throws(() => merkleRoot([new Uint8Array(31)]));
});
