import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, scryptSync } from 'node:crypto';
import { getParams } from './params.ts';
import { commitBlob, compactBits, powHash, powHashOfWorkHeader, powMeetsTarget, workHeader } from './pow.ts';
import { targetFromDifficulty } from './block.ts';
import { sha3 } from './hash.ts';
import { Reader, Writer, concat, equal, fromHex, toHex } from './bytes.ts';
import type { BlockHeader } from './types.ts';

const testnet = getParams('testnet');
const regtest = getParams('regtest');

function sha256d(b: Uint8Array): Uint8Array {
  return createHash('sha256').update(createHash('sha256').update(b).digest()).digest();
}

function targetFromBits(bits: number): bigint {
  const size = bits >>> 24;
  const mantissa = BigInt(bits & 0x7fffff);
  return size <= 3 ? mantissa >> BigInt(8 * (3 - size)) : mantissa << BigInt(8 * (size - 3));
}

function leInt(b: Uint8Array): bigint {
  return BigInt('0x' + (toHex(Uint8Array.from(b).reverse()) || '0'));
}

// Block ids and merkle roots are shown byte reversed by block explorers.
const reversed = (hex: string) => fromHex(hex).reverse();

// Genesis blocks of Dogecoin and Litecoin, the two networks that use these Scrypt settings.
const realBlocks = [
  {
    name: 'Dogecoin genesis',
    root: '5b2a3f53f605d62c53e62932dac6925e3d74afa5a4b459745c36d42d0ed26a69',
    time: 1386325540,
    bits: 0x1e0ffff0,
    nonce: 99943,
    id: '1a91e3dace36e2be3bf030a65679fe821aa1d6ef92e7c9902eb318182c355691',
  },
  {
    name: 'Litecoin genesis',
    root: '97ddfbbae6be97fd6cdf3e7ca13232a3afff2353e29badfab7f73011edd4ced9',
    time: 1317972665,
    bits: 0x1e0ffff0,
    nonce: 2084524493,
    id: '12a765e31ffd4059bada1e25190f6e98c99d9714d334efa41a195a7e7e04bfe2',
  },
];

for (const blk of realBlocks) {
  test(`${blk.name}: sha256d gives the known id and the scrypt hash meets its target`, () => {
    const header80 = new Writer()
      .u32(1)
      .bytes(new Uint8Array(32))
      .bytes(reversed(blk.root))
      .u32(blk.time)
      .u32(blk.bits)
      .u32(blk.nonce)
      .finish();
    assert.equal(header80.length, 80);
    assert.equal(toHex(sha256d(header80).reverse()), blk.id);

    const hash = powHashOfWorkHeader(testnet, header80);
    assert.ok(equal(hash, scryptSync(header80, header80, 32, { N: 1024, r: 1, p: 1 })));
    const target = targetFromBits(blk.bits);
    assert.ok(leInt(hash) <= target);
    assert.equal(compactBits(target), blk.bits);

    const wrongNonce = header80.slice();
    wrongNonce[76] ^= 1;
    assert.ok(leInt(powHashOfWorkHeader(testnet, wrongNonce)) > target);
  });
}

test('compactBits matches known pairs', () => {
  assert.equal(compactBits(0xffffn << BigInt(8 * (0x1d - 3))), 0x1d00ffff);
  assert.equal(compactBits(0x0ffff0n << BigInt(8 * (0x1e - 3))), 0x1e0ffff0);
  assert.equal(compactBits(0x1bc330n << BigInt(8 * (0x1b - 3))), 0x1b1bc330);
  assert.equal(compactBits(0x80n), 0x02008000);
  assert.equal(compactBits(0x7fn), 0x017f0000);
  assert.equal(compactBits(0x1234n), 0x02123400);
  assert.equal(compactBits(0n), 0);
  assert.equal(compactBits((1n << 256n) - 1n), 0x2100ffff);
  for (const d of [1n, 2n, 3n, 1000n, 150_000n, 4_000_000_000n, 123_456_789_012_345n]) {
    const t = targetFromDifficulty(d);
    const back = targetFromBits(compactBits(t));
    assert.ok(back <= t && t - back < (t >> 15n) + 1n, `bits round trip for difficulty ${d}`);
  }
});

const base: BlockHeader = {
  version: 1,
  height: 1234,
  prevId: new Uint8Array(32).fill(0x11),
  txRoot: new Uint8Array(32).fill(0x22),
  timestamp: 1_797_552_060,
  difficulty: 150_000n,
  miner: new Uint8Array(32).fill(0x33),
  extra: new Uint8Array(32).fill(0x44),
  nonce: 0xdeadbeefn,
};

test('commitBlob is the header without time and nonce, miner last', () => {
  const blob = commitBlob(base);
  assert.equal(blob.length, 156);
  const expected = new Writer().u32(1).u64(1234).bytes(base.prevId).bytes(base.txRoot).u128(150_000n)
    .bytes(base.extra).bytes(base.miner).finish();
  assert.ok(equal(blob, expected));
  assert.ok(equal(commitBlob({ ...base, timestamp: 5, nonce: 6n }), blob));
});

test('workHeader has the Bitcoin layout', () => {
  const w = workHeader(base);
  assert.equal(w.length, 80);
  const r = new Reader(w);
  assert.equal(r.u32(), 1);
  assert.ok(equal(r.bytes(32), base.prevId));
  assert.ok(equal(r.bytes(32), sha256d(commitBlob(base))));
  assert.equal(r.u32(), base.timestamp);
  assert.equal(r.u32(), compactBits(targetFromDifficulty(base.difficulty)));
  assert.equal(r.u32(), 0xdeadbeef);
  r.assertDone();
});

test('workHeader changes when any header field changes', () => {
  const w = toHex(workHeader(base));
  const changes: Partial<BlockHeader>[] = [
    { version: 2 },
    { height: 1235 },
    { prevId: new Uint8Array(32).fill(0x12) },
    { txRoot: new Uint8Array(32).fill(0x23) },
    { timestamp: base.timestamp + 1 },
    { difficulty: base.difficulty * 2n },
    { miner: new Uint8Array(32).fill(0x34) },
    { extra: new Uint8Array(32).fill(0x45) },
    { nonce: base.nonce + 1n },
  ];
  for (const c of changes) assert.notEqual(toHex(workHeader({ ...base, ...c })), w, Object.keys(c)[0]);
});

test('workHeader refuses time or nonce at 2^32 and above', () => {
  assert.throws(() => workHeader({ ...base, timestamp: 2 ** 32 }));
  assert.throws(() => workHeader({ ...base, nonce: 1n << 32n }));
  assert.equal(workHeader({ ...base, timestamp: 2 ** 32 - 1, nonce: (1n << 32n) - 1n }).length, 80);
});

test('powHash uses scrypt on testnet and main, sha3 on regtest', () => {
  const w = workHeader(base);
  assert.ok(equal(powHash(regtest, base), sha3(w)));
  assert.ok(equal(powHash(testnet, base), scryptSync(w, w, 32, { N: 1024, r: 1, p: 1 })));
  assert.ok(equal(powHash(getParams('main'), base), powHash(testnet, base)));
  assert.throws(() => powHashOfWorkHeader(testnet, concat(w, new Uint8Array(1))));
});

test('powMeetsTarget reads the hash little endian', () => {
  const zero = new Uint8Array(32);
  const max = new Uint8Array(32).fill(0xff);
  assert.ok(powMeetsTarget(zero, 1_000_000n));
  assert.ok(powMeetsTarget(max, 1n));
  assert.ok(!powMeetsTarget(max, 2n));
  const half = new Uint8Array(32).fill(0xff);
  half[31] = 0x7f;
  assert.ok(powMeetsTarget(half, 2n));
  half[31] = 0x80;
  assert.ok(!powMeetsTarget(half, 2n));
  const lowFirst = new Uint8Array(32);
  lowFirst[0] = 0xff;
  assert.ok(powMeetsTarget(lowFirst, 1n << 200n));
});
