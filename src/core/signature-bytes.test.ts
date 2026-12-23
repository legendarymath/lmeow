// A full byte test of one ML-DSA-65 signature. Every other value of each of
// the first 48 bytes (the challenge hash) and the last 61 bytes (the hint) is
// tried, then 2,000 random changes of two bytes anywhere. Every one must be
// refused. About 30,000 checks. Run alone with:
// node --test src/core/signature-bytes.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyFromSeed, sha3, sign, verify } from './index.ts';
import { SIG_BYTES } from './params.ts';

const k = keyFromSeed(new Uint8Array(32).fill(11));
const m = sha3(new Uint8Array([4, 5, 6]));
const s = sign(m, k.secretKey);

test('the signature under test is valid and has the expected length', () => {
  assert.equal(s.length, SIG_BYTES);
  assert.equal(verify(s, m, k.publicKey), true);
});

function tryEveryValue(from: number, to: number): number {
  let checked = 0;
  for (let pos = from; pos < to; pos++) {
    const t = s.slice();
    for (let d = 1; d < 256; d++) {
      t[pos] = s[pos] ^ d;
      assert.equal(verify(t, m, k.publicKey), false, `byte ${pos} xor ${d}`);
      checked++;
    }
  }
  return checked;
}

test('every other value in each of the first 48 bytes is refused', () => {
  assert.equal(tryEveryValue(0, 48), 48 * 255);
});

test('every other value in each of the last 61 bytes is refused', () => {
  assert.equal(tryEveryValue(SIG_BYTES - 61, SIG_BYTES), 61 * 255);
});

test('2,000 random two byte changes anywhere are refused', () => {
  // A fixed seed keeps the run repeatable. xorshift32 is enough to pick places.
  let x = 0x4c4d454f;
  const next = () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 0;
  };
  for (let i = 0; i < 2000; i++) {
    const a = next() % SIG_BYTES;
    let b = next() % SIG_BYTES;
    if (b === a) b = (a + 1) % SIG_BYTES;
    const t = s.slice();
    t[a] ^= 1 + (next() % 255);
    t[b] ^= 1 + (next() % 255);
    assert.equal(verify(t, m, k.publicKey), false, `change ${i} at bytes ${a} and ${b}`);
  }
});
