import test from 'node:test';
import assert from 'node:assert/strict';
import { getParams } from './params.ts';
import type { Params } from './params.ts';
import { medianTimePast, nextDifficulty, readBlockTime } from './difficulty.ts';
import type { BlockHeader } from './types.ts';

const regtest = getParams('regtest');
const main = getParams('main');

function headers(times: number[], difficulty: bigint | ((i: number) => bigint)): BlockHeader[] {
  return times.map((timestamp, i) => ({
    version: 1,
    height: i,
    prevId: new Uint8Array(32),
    txRoot: new Uint8Array(32),
    timestamp,
    difficulty: typeof difficulty === 'bigint' ? difficulty : difficulty(i),
    miner: new Uint8Array(32),
    extra: new Uint8Array(32),
    nonce: 0n,
  }));
}

function spaced(count: number, gap: number): number[] {
  return Array.from({ length: count }, (_, i) => 1_000_000 + i * gap);
}

// A small seeded generator (mulberry32), so every run sees the same cases.
function generator(seed: number) {
  let s = seed >>> 0;
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number): number => lo + Math.floor(next() * (hi - lo + 1));
  const big = (bits: number): bigint => {
    let x = 0n;
    for (let i = 0; i < bits; i += 16) x = (x << 16n) | BigInt(int(0, 0xffff));
    return x & ((1n << BigInt(bits)) - 1n);
  };
  return { next, int, big };
}

// Part E as written in rattle/RULES.md, a second time and on its own, for the tests to compare with.
function stepE(T: bigint, time: bigint): bigint {
  const raw = time >= T ? T + (time - T) / 8n : T - (T - time) / 8n;
  const lo = T - T / 4n;
  const hi = T + T / 2n;
  return raw < lo ? lo : raw > hi ? hi : raw;
}

type Gen = ReturnType<typeof generator>;

// A random setting and a random header list of at least two headers. Timestamps run forward,
// back, jump far ahead and repeat, so every case of the reading of the time comes up.
function randomCase(g: Gen): { p: Params; hs: BlockHeader[] } {
  const T = [1, 2, 3, 4, 7, 8, 9, 60, 61, 600][g.int(0, 9)] ?? 60;
  const W = g.int(0, 3) === 0 ? 90 : g.int(1, 100);
  const M = g.int(0, 2) === 0 ? 1n : g.big(g.int(1, 40));
  const p: Params = { ...main, targetBlockTime: T, difficultyWindow: W, minDifficulty: M, genesisDifficulty: 1n + g.big(40) };
  const length = g.int(2, 200);
  let ts = g.int(0, 2_000_000_000);
  const times: number[] = [];
  for (let i = 0; i < length; i++) {
    const kind = g.int(0, 9);
    if (kind < 5) ts += g.int(0, 3 * T);
    else if (kind < 7) ts -= g.int(0, 20 * T);
    else if (kind < 8) ts += g.int(0, 100_000);
    times.push(ts);
  }
  const hs = headers(times, () => 1n + g.big(g.int(1, 90)));
  return { p, hs };
}

function windowOf(p: Params, hs: BlockHeader[]): BlockHeader[] {
  const n = Math.min(p.difficultyWindow, hs.length - 1);
  return hs.slice(hs.length - n - 1);
}

const CASES = 4000;

test('short histories', () => {
  assert.equal(nextDifficulty(main, []), main.genesisDifficulty);
  assert.equal(nextDifficulty(main, headers([5], 777n)), 777n);
  assert.equal(nextDifficulty(regtest, headers([5], 3n)), 3n);
});

test('flat at exact target times, and the next difficulty follows the last block only', () => {
  for (const p of [main, regtest]) {
    const T = p.targetBlockTime;
    for (const count of [2, 10, 91, 200]) {
      assert.equal(nextDifficulty(p, headers(spaced(count, T), 50_000_000n)), 50_000_000n);
    }
    const mixed = headers(spaced(91, T), (i) => 40_000_000n + BigInt(i) * 100n);
    assert.equal(nextDifficulty(p, mixed), mixed[90].difficulty);
  }
});

// Hand computed on main, T = 60, so lo = 45 and hi = 90. D = 72,000,000,000.
// time 1: m = 60 - 59/8 = 53. time 30: 60 - 30/8 = 57. time 52: 60 - 8/8 = 59.
// time 53 to 67: m = 60. time 68: 60 + 8/8 = 61. time 180: 60 + 120/8 = 75.
// time 299: 60 + 239/8 = 89. time 300 and up: 90 = hi.
test('main: hand computed values', () => {
  const D = 72_000_000_000n;
  const cases: [number, bigint][] = [
    [1, 81_509_433_962n],
    [30, 75_789_473_684n],
    [52, 73_220_338_983n],
    [53, 72_000_000_000n],
    [60, 72_000_000_000n],
    [67, 72_000_000_000n],
    [68, 70_819_672_131n],
    [180, 57_600_000_000n],
    [299, 48_539_325_842n],
    [300, 48_000_000_000n],
    [301, 48_000_000_000n],
    [100_000, 48_000_000_000n],
  ];
  for (const [time, want] of cases) {
    const t = spaced(50, 60);
    t.push(t[49] + time);
    assert.equal(nextDifficulty(main, headers(t, D)), want, `time ${time}`);
    assert.equal(nextDifficulty(main, headers([1_000_000, 1_000_000 + time], D)), want, `two headers, time ${time}`);
  }
  for (const below of [1, 1000]) {
    const t = spaced(50, 60);
    t.push(t[49] - below);
    assert.equal(nextDifficulty(main, headers(t, D)), 81_509_433_962n, `last stamp ${below} below seen`);
  }
  // The stamp equal to seen reads 1 as well.
  assert.equal(nextDifficulty(main, headers([1_000_000, 1_000_000], D)), 81_509_433_962n);
});

test('rises when blocks come fast, falls when slow, and the fall stops at hi', () => {
  assert.ok(nextDifficulty(main, headers(spaced(91, 1), 50_000_000n)) > 50_000_000n);
  assert.ok(nextDifficulty(main, headers(spaced(91, 4 * 60), 50_000_000n)) < 50_000_000n);
  const gapAt = (gap: number) => {
    const t = spaced(91, 60);
    t[90] = t[89] + gap;
    return nextDifficulty(main, headers(t, 50_000_000n));
  };
  assert.equal(gapAt(300), gapAt(100_000));
  assert.ok(gapAt(299) > gapAt(300));
});

test('regtest: T = 2 gives lo = 2 and hi = 3, so the difficulty can fall and never rise', () => {
  const D = 90_000n;
  for (const gap of [0, 1, 2, 9]) assert.equal(nextDifficulty(regtest, headers(spaced(91, gap), D)), D, `gap ${gap}`);
  assert.equal(nextDifficulty(regtest, headers(spaced(91, 10), D)), 60_000n);
  assert.equal(nextDifficulty(regtest, headers(spaced(91, 12), D)), 60_000n);
});

test('never below the minimum', () => {
  assert.equal(nextDifficulty(main, headers(spaced(91, 1000 * 60), main.minDifficulty)), main.minDifficulty);
  assert.equal(nextDifficulty(main, headers(spaced(10, 10 * 60), 1n)), main.minDifficulty);
  assert.equal(nextDifficulty(regtest, headers(spaced(91, 12), regtest.minDifficulty + 1n)), regtest.minDifficulty);
});

test('survives out of order timestamps', () => {
  const t = spaced(91, 60);
  t[40] = t[30];
  t[41] = t[20];
  t[60] = t[59] + 50 * 60;
  t[61] = t[59] - 10;
  const d = nextDifficulty(main, headers(t, 50_000_000n));
  assert.equal(typeof d, 'bigint');
  assert.ok(d >= main.minDifficulty);
  const backwards = spaced(91, 60).reverse();
  assert.equal(nextDifficulty(main, headers(backwards, 53_000_000n)), 60_000_000n);
});

test('the window: a high stamp 5 or 90 blocks back counts as seen, one 91 blocks back does not', () => {
  const D = 53_000_000n;
  const at = (back: number) => {
    const t = spaced(200, 60);
    t[199 - back] += 100_000;
    return nextDifficulty(main, headers(t, D));
  };
  assert.equal(at(5), 60_000_000n);
  assert.equal(at(90), 60_000_000n);
  assert.equal(at(91), D);
  assert.equal(at(150), D);
});

test('the code equals Part E over random header lists', () => {
  const g = generator(1);
  for (let c = 0; c < CASES; c++) {
    const { p, hs } = randomCase(g);
    const w = windowOf(p, hs);
    const n = w.length - 1;
    let seen = w[0].timestamp;
    for (let i = 1; i < n; i++) seen = Math.max(seen, w[i].timestamp);
    const time = Math.max(1, w[n].timestamp - seen);
    assert.equal(readBlockTime(w), time, `case ${c}`);
    const T = BigInt(p.targetBlockTime);
    const raw = (w[n].difficulty * T) / stepE(T, BigInt(time));
    assert.equal(nextDifficulty(p, hs), raw < p.minDifficulty ? p.minDifficulty : raw, `case ${c}`);
  }
});

test('E1: lo is at least 1 and step stays between lo and hi, for every T', () => {
  const g = generator(2);
  for (let T = 1n; T <= 2000n; T++) {
    const lo = T - T / 4n;
    const hi = T + T / 2n;
    assert.ok(lo >= 1n, `T ${T}`);
    for (let k = 0; k < 20; k++) {
      const time = k < 2 ? BigInt(k) : BigInt(g.int(0, 4000));
      const s = stepE(T, time);
      assert.ok(lo <= s && s <= hi, `T ${T} time ${time}`);
      const p: Params = { ...main, targetBlockTime: Number(T), minDifficulty: 1n };
      const D = 10n ** 30n;
      assert.equal(nextDifficulty(p, headers([1000, 1000 + Number(time)], D)), (D * T) / stepE(T, time > 0n ? time : 1n), `T ${T} time ${time}`);
    }
  }
});

test('E2: never below the minimum, with two headers or more', () => {
  const g = generator(3);
  for (let c = 0; c < CASES; c++) {
    const { p, hs } = randomCase(g);
    assert.ok(nextDifficulty(p, hs) >= p.minDifficulty, `case ${c}`);
  }
});

test('E3 and E3b: one step is bounded', () => {
  const g = generator(4);
  for (let c = 0; c < CASES; c++) {
    const { p: q, hs } = randomCase(g);
    const p: Params = { ...q, minDifficulty: 1n };
    const D = hs[hs.length - 1].difficulty;
    const T = BigInt(p.targetBlockTime);
    const lo = T - T / 4n;
    const hi = T + T / 2n;
    const next = nextDifficulty(p, hs);
    const why = `case ${c} T ${T} D ${D} next ${next}`;
    assert.ok((D * T) / hi <= next && next <= (D * T) / lo, why);
    assert.ok(next >= (2n * D) / 3n && next <= (4n * D) / 3n + 1n, why);
    assert.ok(next <= T * D && next >= D / 6n, why);
    assert.ok(next <= (D * T) / (T - (T - 1n) / 8n), why);
    const floored = nextDifficulty(q, hs);
    assert.equal(floored, next < q.minDifficulty ? q.minDifficulty : next, why);
  }
  const D = 53_000_000n;
  assert.equal(nextDifficulty(main, headers([0, 0], D)), (D * 60n) / 53n);
});

test('E4: steady state, and the band where nothing changes', () => {
  const g = generator(5);
  for (let c = 0; c < CASES; c++) {
    const { p: q, hs } = randomCase(g);
    const T = q.targetBlockTime;
    const p: Params = { ...q, minDifficulty: 1n };
    const w = windowOf(p, hs);
    let seen = w[0].timestamp;
    for (let i = 1; i < w.length - 1; i++) seen = Math.max(seen, w[i].timestamp);
    const time = Math.max(1, T + g.int(-7, 7));
    const last = { ...hs[hs.length - 1], timestamp: seen + time };
    const D = last.difficulty;
    assert.equal(nextDifficulty(p, [...hs.slice(0, -1), last]), D, `case ${c} T ${T} time ${time}`);
  }
});

test('E5: slower blocks never raise it', () => {
  const g = generator(6);
  for (let c = 0; c < CASES; c++) {
    const { p, hs } = randomCase(g);
    const T = BigInt(p.targetBlockTime);
    const a = BigInt(g.int(0, 2000));
    const b = a + BigInt(g.int(0, 2000));
    assert.ok(stepE(T, b) >= stepE(T, a));
    const prev = hs.slice(0, -1);
    const lastA = hs[hs.length - 1];
    const lastB = { ...lastA, timestamp: lastA.timestamp + g.int(0, 5000) };
    assert.ok(nextDifficulty(p, [...prev, lastB]) <= nextDifficulty(p, hs), `case ${c}`);
  }
});

test('E6: one reading is at least 1 whatever the timestamps say', () => {
  const g = generator(7);
  for (let c = 0; c < CASES; c++) {
    const { p: q, hs } = randomCase(g);
    const p: Params = { ...q, minDifficulty: 1n };
    const w = windowOf(p, hs);
    assert.ok(readBlockTime(w) >= 1, `case ${c}`);
    let seen = w[0].timestamp;
    for (let i = 1; i < w.length - 1; i++) seen = Math.max(seen, w[i].timestamp);
    const last = { ...hs[hs.length - 1], timestamp: seen - g.int(0, 1_000_000) };
    const T = BigInt(p.targetBlockTime);
    assert.equal(nextDifficulty(p, [...hs.slice(0, -1), last]), (last.difficulty * T) / (T - (T - 1n) / 8n), `case ${c}`);
  }
});

test('E9: the times read add up to the rise of the highest stamp plus the count of stamps that did not rise', () => {
  const g = generator(8);
  for (let c = 0; c < CASES / 4; c++) {
    const { p, hs: all } = randomCase(g);
    const k = Math.min(all.length - 1, g.int(1, p.difficultyWindow));
    const h = all.slice(0, k + 1);
    let sum = 0;
    let notAbove = 0;
    let highest = h[0].timestamp;
    for (let i = 1; i <= k; i++) {
      const sub = h.slice(0, i + 1);
      assert.deepEqual(windowOf(p, sub), sub);
      sum += readBlockTime(sub);
      if (h[i].timestamp <= highest) notAbove++;
      else highest = h[i].timestamp;
    }
    assert.equal(sum, highest - h[0].timestamp + notAbove, `case ${c}`);
    assert.ok(sum <= highest - h[0].timestamp + k);
  }
});

test('E10: only the window counts', () => {
  const g = generator(9);
  let checked = 0;
  for (let c = 0; c < CASES; c++) {
    const { p, hs } = randomCase(g);
    if (hs.length <= p.difficultyWindow + 1) continue;
    checked++;
    assert.equal(nextDifficulty(p, hs), nextDifficulty(p, hs.slice(-(p.difficultyWindow + 1))), `case ${c}`);
    const changed = hs.map((h, i) => (i < hs.length - p.difficultyWindow - 1 ? { ...h, timestamp: h.timestamp + 10_000_000, difficulty: 1n } : h));
    assert.equal(nextDifficulty(p, changed), nextDifficulty(p, hs), `case ${c}`);
  }
  assert.ok(checked > 500, `only ${checked} cases had more headers than the window`);
});

test('median time past', () => {
  assert.equal(medianTimePast(regtest, headers([10], 1n)), 10);
  assert.equal(medianTimePast(regtest, headers([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 100], 1n)), 7);
  assert.equal(medianTimePast(regtest, headers([5, 1, 9], 1n)), 5);
});
