import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Reader, Writer, concat, equal, fromHex, toHex, utf8 } from './bytes.ts';
import { ConsensusError } from './errors.ts';

test('hex round trip', () => {
  const b = new Uint8Array([0, 1, 0x7f, 0x80, 0xab, 0xff]);
  assert.equal(toHex(b), '00017f80abff');
  assert.deepEqual(fromHex('00017f80abff'), b);
  assert.deepEqual(fromHex('00017F80ABFF'), b);
  assert.deepEqual(fromHex(''), new Uint8Array(0));
});

test('fromHex rejects bad input', () => {
  assert.throws(() => fromHex('abc'), ConsensusError);
  assert.throws(() => fromHex('zz'), ConsensusError);
  assert.throws(() => fromHex('0x00'), ConsensusError);
});

test('concat, equal, utf8', () => {
  assert.deepEqual(concat(new Uint8Array([1]), new Uint8Array(0), new Uint8Array([2, 3])), new Uint8Array([1, 2, 3]));
  assert.ok(equal(new Uint8Array([1, 2]), new Uint8Array([1, 2])));
  assert.ok(!equal(new Uint8Array([1, 2]), new Uint8Array([1, 3])));
  assert.ok(!equal(new Uint8Array([1]), new Uint8Array([1, 0])));
  assert.equal(toHex(utf8('mew')), '6d6577');
});

test('Writer and Reader round trip at edge values', () => {
  const u64s = [0n, 1n, 0xffff_ffffn, 1n << 32n, (1n << 63n), (1n << 64n) - 1n];
  const u128s = [0n, 1n, (1n << 64n) - 1n, 1n << 64n, (1n << 127n) + 5n, (1n << 128n) - 1n];
  const w = new Writer().u8(0).u8(255).u32(0).u32(0xffff_ffff);
  for (const v of u64s) w.u64(v);
  w.u64(Number.MAX_SAFE_INTEGER);
  for (const v of u128s) w.u128(v);
  const raw = new Uint8Array(300).fill(7);
  w.bytes(new Uint8Array([9, 9])).varBytes(raw).varBytes(new Uint8Array(0));
  const out = w.finish();

  const r = new Reader(out);
  assert.equal(r.u8(), 0);
  assert.equal(r.u8(), 255);
  assert.equal(r.u32(), 0);
  assert.equal(r.u32(), 0xffff_ffff);
  for (const v of u64s) assert.equal(r.u64(), v);
  assert.equal(r.u64n(), Number.MAX_SAFE_INTEGER);
  for (const v of u128s) assert.equal(r.u128(), v);
  assert.deepEqual(r.bytes(2), new Uint8Array([9, 9]));
  assert.deepEqual(r.varBytes(300), raw);
  assert.deepEqual(r.varBytes(0), new Uint8Array(0));
  assert.ok(r.done());
  r.assertDone();
});

test('little endian layout', () => {
  assert.equal(toHex(new Writer().u32(1).u64(2n).finish()), '010000000200000000000000');
  assert.equal(toHex(new Writer().u128(1n << 64n).finish()), '00000000000000000100000000000000');
});

test('Writer rejects out of range values', () => {
  assert.throws(() => new Writer().u8(256));
  assert.throws(() => new Writer().u8(-1));
  assert.throws(() => new Writer().u32(2 ** 32));
  assert.throws(() => new Writer().u32(1.5));
  assert.throws(() => new Writer().u64(-1n));
  assert.throws(() => new Writer().u64(1n << 64n));
  assert.throws(() => new Writer().u64(2 ** 53));
  assert.throws(() => new Writer().u128(1n << 128n));
  assert.throws(() => new Writer().u128(-1n));
});

test('Reader rejects overruns, oversize lengths and big u64n', () => {
  assert.throws(() => new Reader(new Uint8Array(3)).u32(), ConsensusError);
  assert.throws(() => new Reader(new Writer().u64(1n << 53n).finish()).u64n(), ConsensusError);
  assert.throws(() => new Reader(new Writer().varBytes(new Uint8Array(5)).finish()).varBytes(4), ConsensusError);
  assert.throws(() => new Reader(new Writer().u32(10).finish()).varBytes(100), ConsensusError);
  const r = new Reader(new Uint8Array(2));
  r.u8();
  assert.ok(!r.done());
  assert.throws(() => r.assertDone(), (e: unknown) => e instanceof ConsensusError && e.code === 'trailing-bytes');
});

test('Reader works on a subarray view', () => {
  const big = new Uint8Array([0xee, 0x01, 0x00, 0x00, 0x00, 0xee]);
  assert.equal(new Reader(big.subarray(1, 5)).u32(), 1);
});
