// The difficulty guard, docs/design/MERGED_MINING.md section 8 (work package 1).
// requiredDifficulty and difficultyStepEnd in src/core/difficulty.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getParams, GUARD_GRACE_T, GUARD_STEP_T } from './params.ts';
import type { Params } from './params.ts';
import { difficultyStepEnd, medianTimePast, nextDifficulty, requiredDifficulty } from './difficulty.ts';
import type { BlockHeader } from './types.ts';

const regtest = getParams('regtest');
const main = getParams('main');
// The guard's numbers, from params.ts only. FIRST is the silence of the first halving.
const GRACE = GUARD_GRACE_T;
const STEP = GUARD_STEP_T;
const FIRST = GRACE + STEP;
// The silence, in target times, at which the k-th halving begins.
const border = (k: number): number => GRACE + STEP * k;
const Z = new Uint8Array(32);

function header(height: number, timestamp: number, difficulty: bigint): BlockHeader {
  return { version: 1, height, prevId: Z, txRoot: Z, timestamp, difficulty, miner: Z, extra: Z, nonce: 0n };
}

function headers(times: number[], difficulty: bigint | ((i: number) => bigint)): BlockHeader[] {
  return times.map((t, i) => header(i, t, typeof difficulty === 'bigint' ? difficulty : difficulty(i)));
}

function spaced(count: number, gap: number): number[] {
  return Array.from({ length: count }, (_, i) => 1_000_000 + i * gap);
}

// The same seeded generator as difficulty.test.ts (mulberry32). No Math.random.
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
type Gen = ReturnType<typeof generator>;

// randomCase of difficulty.test.ts, copied without change, so the same seeds give the same lists.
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

// A random history for the guard: 0 to 120 headers, the settings of randomCase, timestamps that
// run forward, back, jump and repeat. Difficulties sometimes sit at or below the minimum.
function randomHistory(g: Gen): { p: Params; hs: BlockHeader[] } {
  const T = [1, 2, 3, 4, 7, 8, 9, 60, 61, 600][g.int(0, 9)] ?? 60;
  const W = g.int(0, 3) === 0 ? 90 : g.int(0, 100);
  const M = g.int(0, 2) === 0 ? 1n : g.big(g.int(1, 40));
  const p: Params = { ...main, targetBlockTime: T, difficultyWindow: W, minDifficulty: M, genesisDifficulty: 1n + g.big(g.int(1, 60)) };
  const length = g.int(0, 5) === 0 ? g.int(0, 2) : g.int(2, 120);
  let ts = g.int(0, 2_000_000_000);
  const hs: BlockHeader[] = [];
  for (let i = 0; i < length; i++) {
    const kind = g.int(0, 9);
    if (kind < 5) ts += g.int(0, 3 * T);
    else if (kind < 7) ts = Math.max(0, ts - g.int(0, 20 * T));
    else if (kind < 8) ts += g.int(0, 100_000);
    hs.push(header(i, ts, g.int(0, 9) === 0 ? M : 1n + g.big(g.int(1, 100))));
  }
  return { p, hs };
}

// The rule as written in section 8, a second time and on its own, for the tests to compare with.
function refTop(p: Params, hs: BlockHeader[]): number {
  const n = Math.min(p.difficultyWindow, hs.length - 1);
  return Math.max(...hs.slice(hs.length - n - 1).map((h) => h.timestamp));
}
function refRequired(p: Params, hs: BlockHeader[], height: number, ts: number): bigint {
  const base = nextDifficulty(p, hs);
  if (p.auxSwitchHeight === null || height < p.auxSwitchHeight || hs.length === 0) return base;
  const T = BigInt(p.targetBlockTime);
  let gap = BigInt(ts) - BigInt(refTop(p, hs));
  if (gap < 0n) gap = 0n;
  if (gap < BigInt(FIRST) * T) return base;
  const k = (gap - BigInt(GRACE) * T) / (BigInt(STEP) * T);
  if (base <= p.minDifficulty) return base;
  if (k >= 128n) return p.minDifficulty;
  const d = base / 2n ** k;
  return d < p.minDifficulty ? p.minDifficulty : d;
}

function timestampsAround(g: Gen, p: Params, hs: BlockHeader[]): number[] {
  const T = p.targetBlockTime;
  if (hs.length === 0) return [0, g.int(0, 2 ** 32 - 1), 2 ** 32 - 1];
  const top = refTop(p, hs);
  return [
    0,
    Math.max(0, top - g.int(0, 10_000_000)),
    Math.max(0, top - 1),
    top,
    top + 1,
    top + g.int(0, FIRST * T - 1),
    top + FIRST * T - 1,
    top + FIRST * T,
    top + g.int(FIRST * T, border(130) * T),
    top + g.int(0, 50_000_000),
    2 ** 32 - 1,
  ];
}

// Every header list difficulty.test.ts builds, with the same seeds and the same use of each generator.
function existingLists(): { p: Params; hs: BlockHeader[] }[] {
  const out: { p: Params; hs: BlockHeader[] }[] = [];
  const add = (p: Params, hs: BlockHeader[]) => out.push({ p, hs });
  add(main, []);
  add(main, headers([5], 777n));
  add(regtest, headers([5], 3n));
  for (const p of [main, regtest]) {
    for (const count of [2, 10, 91, 200]) add(p, headers(spaced(count, p.targetBlockTime), 50_000_000n));
    add(p, headers(spaced(91, p.targetBlockTime), (i) => 40_000_000n + BigInt(i) * 100n));
  }
  for (const time of [1, 30, 52, 53, 60, 67, 68, 180, 299, 300, 301, 100_000]) {
    const t = spaced(50, 60);
    t.push(t[49] + time);
    add(main, headers(t, 72_000_000_000n));
    add(main, headers([1_000_000, 1_000_000 + time], 72_000_000_000n));
  }
  for (const below of [1, 1000]) {
    const t = spaced(50, 60);
    t.push(t[49] - below);
    add(main, headers(t, 72_000_000_000n));
  }
  add(main, headers([1_000_000, 1_000_000], 72_000_000_000n));
  add(main, headers(spaced(91, 1), 50_000_000n));
  add(main, headers(spaced(91, 240), 50_000_000n));
  for (const gap of [299, 300, 100_000]) {
    const t = spaced(91, 60);
    t[90] = t[89] + gap;
    add(main, headers(t, 50_000_000n));
  }
  for (const gap of [0, 1, 2, 9, 10, 12]) add(regtest, headers(spaced(91, gap), 90_000n));
  add(main, headers(spaced(91, 60_000), main.minDifficulty));
  add(main, headers(spaced(10, 600), 1n));
  add(regtest, headers(spaced(91, 12), regtest.minDifficulty + 1n));
  {
    const t = spaced(91, 60);
    t[40] = t[30];
    t[41] = t[20];
    t[60] = t[59] + 3000;
    t[61] = t[59] - 10;
    add(main, headers(t, 50_000_000n));
    add(main, headers(spaced(91, 60).reverse(), 53_000_000n));
  }
  for (const back of [5, 90, 91, 150]) {
    const t = spaced(200, 60);
    t[199 - back] += 100_000;
    add(main, headers(t, 53_000_000n));
  }
  add(main, headers([0, 0], 53_000_000n));
  for (const seed of [1, 3, 4, 9]) {
    const g = generator(seed);
    for (let c = 0; c < 4000; c++) {
      const r = randomCase(g);
      add(r.p, r.hs);
      if (seed === 4) add({ ...r.p, minDifficulty: 1n }, r.hs);
    }
  }
  {
    const g = generator(2);
    for (let T = 1n; T <= 2000n; T++) {
      for (let k = 0; k < 20; k++) {
        const time = k < 2 ? BigInt(k) : BigInt(g.int(0, 4000));
        add({ ...main, targetBlockTime: Number(T), minDifficulty: 1n }, headers([1000, 1000 + Number(time)], 10n ** 30n));
      }
    }
  }
  {
    const g = generator(5);
    for (let c = 0; c < 4000; c++) {
      const { p: q, hs } = randomCase(g);
      const p: Params = { ...q, minDifficulty: 1n };
      const n = Math.min(p.difficultyWindow, hs.length - 1);
      const w = hs.slice(hs.length - n - 1);
      let seen = w[0].timestamp;
      for (let i = 1; i < w.length - 1; i++) seen = Math.max(seen, w[i].timestamp);
      const time = Math.max(1, q.targetBlockTime + g.int(-7, 7));
      add(p, [...hs.slice(0, -1), { ...hs[hs.length - 1], timestamp: seen + time }]);
    }
  }
  {
    const g = generator(6);
    for (let c = 0; c < 4000; c++) {
      const { p, hs } = randomCase(g);
      g.int(0, 2000);
      g.int(0, 2000);
      const lastA = hs[hs.length - 1];
      add(p, hs);
      add(p, [...hs.slice(0, -1), { ...lastA, timestamp: lastA.timestamp + g.int(0, 5000) }]);
    }
  }
  {
    const g = generator(7);
    for (let c = 0; c < 4000; c++) {
      const { p: q, hs } = randomCase(g);
      const p: Params = { ...q, minDifficulty: 1n };
      const n = Math.min(p.difficultyWindow, hs.length - 1);
      const w = hs.slice(hs.length - n - 1);
      let seen = w[0].timestamp;
      for (let i = 1; i < w.length - 1; i++) seen = Math.max(seen, w[i].timestamp);
      add(p, [...hs.slice(0, -1), { ...hs[hs.length - 1], timestamp: seen - g.int(0, 1_000_000) }]);
    }
  }
  {
    const g = generator(8);
    for (let c = 0; c < 1000; c++) {
      const { p, hs: all } = randomCase(g);
      const k = Math.min(all.length - 1, g.int(1, p.difficultyWindow));
      for (let i = 1; i <= k; i++) add(p, all.slice(0, i + 1));
    }
  }
  return out;
}

const S_NULL = (p: Params): Params => ({ ...p, auxSwitchHeight: null });
const S_AT = (p: Params, s: number): Params => ({ ...p, auxSwitchHeight: s });

test('G1 below the switch: equal to nextDifficulty on every header list of difficulty.test.ts', () => {
  const g = generator(101);
  let checked = 0;
  for (const { p, hs } of existingLists()) {
    const height = hs.length === 0 ? 0 : hs[hs.length - 1].height + 1;
    const want = nextDifficulty(p, hs);
    for (const q of [S_NULL(p), S_AT(p, height + 1), S_AT(p, height + 1 + g.int(0, 1_000_000))]) {
      for (const ts of timestampsAround(g, q, hs)) {
        assert.equal(requiredDifficulty(q, hs, height, ts), want, `S ${q.auxSwitchHeight} height ${height} ts ${ts}`);
        checked++;
      }
      assert.equal(difficultyStepEnd(q, hs, height, 0), null);
    }
  }
  assert.ok(checked > 1_000_000, `only ${checked} checks`);
});

test('G1 below the switch: equal to nextDifficulty on 100,000 random histories', () => {
  const g = generator(102);
  for (let c = 0; c < 100_000; c++) {
    const { p, hs } = randomHistory(g);
    const height = hs.length;
    const want = nextDifficulty(p, hs);
    for (const q of [S_NULL(p), S_AT(p, height + 1 + (c % 3 === 0 ? 0 : g.int(0, 1_000_000)))]) {
      for (const ts of timestampsAround(g, q, hs)) {
        assert.equal(requiredDifficulty(q, hs, height, ts), want, `case ${c} S ${q.auxSwitchHeight} ts ${ts}`);
      }
      assert.equal(difficultyStepEnd(q, hs, height, hs.length ? refTop(q, hs) : 0), null, `case ${c}`);
    }
  }
});

test('G2 G3 at and above the switch: equal to the rule as written on 100,000 random histories', () => {
  const g = generator(103);
  let shifted = 0;
  for (let c = 0; c < 100_000; c++) {
    const { p, hs } = randomHistory(g);
    const height = hs.length;
    const q = S_AT(p, c % 2 === 0 ? height : g.int(0, height));
    const base = nextDifficulty(q, hs);
    for (const ts of timestampsAround(g, q, hs)) {
      const got = requiredDifficulty(q, hs, height, ts);
      assert.equal(got, refRequired(q, hs, height, ts), `case ${c} ts ${ts}`);
      assert.ok(got <= base, `case ${c} above base`);
      if (base >= q.minDifficulty) assert.ok(got >= q.minDifficulty, `case ${c} below the minimum`);
      if (hs.length > 0 && ts < refTop(q, hs) + FIRST * q.targetBlockTime) assert.equal(got, base, `case ${c} gap under GRACE + STEP`);
      if (got !== base) shifted++;
    }
  }
  assert.ok(shifted > 50_000, `only ${shifted} shifted answers`);
});

test('the guard numbers as they stand: first halving at 960 s on main, then every 360 s, regtest 32 s and 12 s', () => {
  // If one of these fails, GUARD_GRACE_T or GUARD_STEP_T in params.ts changed. Change this test on purpose.
  assert.equal(GUARD_GRACE_T, 10);
  assert.equal(GUARD_STEP_T, 6);
  assert.equal(FIRST * main.targetBlockTime, 960, 'main: the first halving after 16 minutes');
  assert.equal(border(2) * main.targetBlockTime, 1320, 'main: the second halving after 22 minutes');
  assert.equal(STEP * main.targetBlockTime, 360, 'main: each further halving 6 minutes later');
  assert.equal(FIRST * regtest.targetBlockTime, 32);
  assert.equal(border(2) * regtest.targetBlockTime, 44);
  assert.equal(STEP * regtest.targetBlockTime, 12);
  // The same borders seen through the code.
  const p = S_AT(main, 0);
  const hs = headers(spaced(91, 60), 72_000_000_000n);
  const top = hs[90].timestamp;
  assert.equal(requiredDifficulty(p, hs, 91, top + 959), 72_000_000_000n);
  assert.equal(requiredDifficulty(p, hs, 91, top + 960), 36_000_000_000n);
  assert.equal(requiredDifficulty(p, hs, 91, top + 1319), 36_000_000_000n);
  assert.equal(requiredDifficulty(p, hs, 91, top + 1320), 18_000_000_000n);
  assert.equal(requiredDifficulty(p, hs, 91, top + 1680), 9_000_000_000n);
  assert.equal(difficultyStepEnd(p, hs, 91, top), top + 960);
  assert.equal(difficultyStepEnd(p, hs, 91, top + 960), top + 1320);
  assert.equal(difficultyStepEnd(p, hs, 91, top + 1320), top + 1680);
});

test('G6 the steps fall on the exact second, at border(1), border(2) and on, on main and regtest', () => {
  for (const p0 of [main, regtest, { ...main, targetBlockTime: 7 }]) {
    const p = S_AT(p0, 0);
    const T = p.targetBlockTime;
    const D = p.minDifficulty << 40n;
    const hs = headers(spaced(91, T), D);
    const top = hs[90].timestamp;
    assert.equal(nextDifficulty(p, hs), D);
    assert.equal(requiredDifficulty(p, hs, 91, top + FIRST * T - 1), D, `T ${T} one second before the first halving`);
    assert.equal(requiredDifficulty(p, hs, 91, top + FIRST * T), D >> 1n, `T ${T} on the first halving`);
    for (let k = 1; k <= 40; k++) {
      const at = top + border(k) * T;
      assert.equal(requiredDifficulty(p, hs, 91, at - 1), D >> BigInt(k - 1), `T ${T} k ${k} one second before`);
      assert.equal(requiredDifficulty(p, hs, 91, at), D >> BigInt(k), `T ${T} k ${k} on the second`);
      assert.equal(difficultyStepEnd(p, hs, 91, at - 1), at, `T ${T} k ${k} step end`);
    }
    assert.equal(requiredDifficulty(p, hs, 91, top + border(41) * T), p.minDifficulty);
    assert.equal(difficultyStepEnd(p, hs, 91, top + border(40) * T), null, 'at the minimum');
  }
});

test('after a guard cut the next block starts from the cut value, falls to two thirds, then climbs at most 60/53 a block', () => {
  const p = S_AT(main, 0);
  const D = 72_000_000_000n;
  const hs = headers(spaced(91, 60), D);
  const top = hs[90].timestamp;
  // Block A comes after the first border, so it carries half the difficulty.
  const tsA = top + FIRST * 60;
  const dA = requiredDifficulty(p, hs, 91, tsA);
  assert.equal(dA, 36_000_000_000n);
  const withA = [...hs, header(91, tsA, dA)];
  // Block B: base is A's difficulty times 60 / 90, since A read a time of 960 s and the step stops at 90.
  const baseB = nextDifficulty(p, withA);
  assert.equal(baseB, (dA * 60n) / 90n);
  assert.equal(baseB, 24_000_000_000n);
  assert.equal(requiredDifficulty(p, withA, 92, tsA + 1), baseB, 'B is judged from top = A, gap 1');
  // Block C after a one second block B: base climbs by 60 / 53, the most one block allows.
  const withB = [...withA, header(92, tsA + 1, baseB)];
  assert.equal(nextDifficulty(p, withB), (baseB * 60n) / 53n);
  assert.equal(nextDifficulty(p, withB), 27_169_811_320n);
  console.log(`cut ${dA}, next base ${baseB}, after a 1 s block ${nextDifficulty(p, withB)}`);
});

test('G4 never rises when the timestamp grows, and never goes below the minimum', () => {
  const g = generator(104);
  for (let c = 0; c < 3000; c++) {
    const { p, hs } = randomHistory(g);
    if (hs.length === 0) continue;
    const q = S_AT(p, 0);
    const base = nextDifficulty(q, hs);
    const T = q.targetBlockTime;
    let ts = Math.max(0, refTop(q, hs) - 50 * T);
    let last = requiredDifficulty(q, hs, hs.length, ts);
    for (let i = 0; i < 300; i++) {
      ts += g.int(0, 3) === 0 ? 1 : g.int(0, 8 * T);
      const d = requiredDifficulty(q, hs, hs.length, ts);
      assert.ok(d <= last, `case ${c} ts ${ts} rose from ${last} to ${d}`);
      if (base >= q.minDifficulty) assert.ok(d >= q.minDifficulty, `case ${c} ts ${ts}`);
      last = d;
    }
  }
});

test('G8 k of 127, 128 and 10,000', () => {
  const big = 1n << 130n;
  for (const min of [1n, 5n]) {
    const p: Params = { ...main, minDifficulty: min, auxSwitchHeight: 0 };
    const hs = headers([1000, 1060], big);
    assert.equal(nextDifficulty(p, hs), big);
    const at = (k: number) => 1060 + border(k) * 60;
    assert.equal(requiredDifficulty(p, hs, 2, at(127)), 8n > min ? 8n : min, `min ${min} k 127`);
    assert.equal(requiredDifficulty(p, hs, 2, at(127) - 1), 16n, `min ${min} k 126`);
    assert.equal(requiredDifficulty(p, hs, 2, at(128)), min, `min ${min} k 128`);
    assert.equal(requiredDifficulty(p, hs, 2, at(129)), min, `min ${min} k 129`);
    assert.equal(requiredDifficulty(p, hs, 2, at(10_000)), min, `min ${min} k 10000`);
    assert.equal(difficultyStepEnd(p, hs, 2, at(127)), at(128));
    assert.equal(difficultyStepEnd(p, hs, 2, at(128)), null);
  }
  const p = S_AT(main, 0);
  const hs = headers(spaced(91, 60), 72_000_000_000n);
  for (const k of [127, 128, 10_000]) assert.equal(requiredDifficulty(p, hs, 91, hs[90].timestamp + border(k) * 60), main.minDifficulty, `k ${k}`);
});

test('G3 a base at or below the minimum is never raised', () => {
  const p: Params = { ...main, minDifficulty: 1000n, genesisDifficulty: 5n, auxSwitchHeight: 0 };
  assert.equal(requiredDifficulty(p, headers([100], 5n), 1, 100 + 100_000 * 60), 5n);
  assert.equal(difficultyStepEnd(p, headers([100], 5n), 1, 100), null);
  assert.equal(requiredDifficulty(p, headers([100], 1000n), 1, 100 + 100_000 * 60), 1000n);
  assert.equal(requiredDifficulty(p, headers([100], 2000n), 1, 100 + FIRST * 60), 1000n);
});

test('a window that spans the switch: headers below it, the new block at or above it', () => {
  const D = 72_000_000_000n;
  const hs = headers(spaced(100, 60), D);
  const ts = hs[99].timestamp + border(2) * 60;
  for (const s of [100, 99, 60, 10, 0]) assert.equal(requiredDifficulty(S_AT(main, s), hs, 100, ts), D >> 2n, `S ${s}`);
  for (const s of [101, 102, 1_000_000]) assert.equal(requiredDifficulty(S_AT(main, s), hs, 100, ts), D, `S ${s}`);
  assert.equal(difficultyStepEnd(S_AT(main, 100), hs, 100, ts), hs[99].timestamp + border(3) * 60);
  assert.equal(difficultyStepEnd(S_AT(main, 101), hs, 100, ts), null);
});

test('a timestamp at or below top is gap 0', () => {
  const p = S_AT(main, 0);
  const D = 72_000_000_000n;
  const t = spaced(91, 60);
  t[50] += 10_000;
  const hs = headers(t, D);
  const base = nextDifficulty(p, hs);
  for (const ts of [0, 1, t[90], t[50] - 1, t[50]]) assert.equal(requiredDifficulty(p, hs, 91, ts), base, `ts ${ts}`);
  assert.equal(difficultyStepEnd(p, hs, 91, 0), t[50] + FIRST * 60);
  assert.equal(requiredDifficulty(p, hs, 91, t[50] + FIRST * 60), base >> 1n);
});

test('G7 top is the highest stamp of the window, 90 blocks back counts, 91 back does not', () => {
  const p = S_AT(main, 0);
  const D = 53_000_000n;
  // A silence of three halvings after the last stamp.
  const late = border(3) * 60 + 20;
  const at = (back: number) => {
    const t = spaced(200, 60);
    t[199 - back] += 100_000;
    const hs = headers(t, D);
    const ts = t[199] + late;
    const got = requiredDifficulty(p, hs, 200, ts);
    assert.equal(got, requiredDifficulty(p, hs.slice(-91), 200, ts), `back ${back}: only the last 91 headers count`);
    return got / nextDifficulty(p, hs);
  };
  // A higher stamp in the window puts the gap below the first border.
  assert.equal(at(5), 1n);
  assert.equal(at(90), 1n);
  assert.equal(at(91), 0n);
  const t = spaced(200, 60);
  const hs = headers(t, D);
  assert.equal(requiredDifficulty(p, hs, 200, t[199] + late), D >> 3n);
  // A shorter window reads fewer headers.
  const w10: Params = { ...p, difficultyWindow: 10 };
  const t2 = spaced(200, 60);
  t2[199 - 11] += 100_000;
  assert.equal(requiredDifficulty(w10, headers(t2, D), 200, t2[199] + late), nextDifficulty(w10, headers(t2, D)) >> 3n);
  t2[199 - 10] += 100_000;
  assert.equal(requiredDifficulty(w10, headers(t2, D), 200, t2[199] + late), nextDifficulty(w10, headers(t2, D)));
});

test('no previous header and one previous header, so a stall right after genesis is covered', () => {
  const p = S_AT(regtest, 0);
  for (const ts of [0, 1_797_552_000, 2 ** 32 - 1]) assert.equal(requiredDifficulty(p, [], 0, ts), p.genesisDifficulty);
  assert.equal(difficultyStepEnd(p, [], 0, 0), null);
  const g = header(0, 1_797_552_000, regtest.genesisDifficulty);
  const T = regtest.targetBlockTime;
  assert.equal(requiredDifficulty(p, [g], 1, g.timestamp + FIRST * T - 1), g.difficulty);
  assert.equal(requiredDifficulty(p, [g], 1, g.timestamp + FIRST * T), g.difficulty >> 1n);
  assert.equal(difficultyStepEnd(p, [g], 1, g.timestamp), g.timestamp + FIRST * T);
  // Block 1 on a fresh chain whose genesis stamp is days old meets the minimum at once.
  assert.equal(requiredDifficulty(p, [g], 1, g.timestamp + 86_400), regtest.minDifficulty);
  assert.equal(requiredDifficulty(S_AT(regtest, 2), [g], 1, g.timestamp + 86_400), g.difficulty);
});

test('difficultyStepEnd agrees with requiredDifficulty', () => {
  const g = generator(105);
  let steps = 0;
  let nulls = 0;
  for (let c = 0; c < 20_000; c++) {
    const { p, hs } = randomHistory(g);
    const height = hs.length;
    const q = S_AT(p, g.int(0, 3) === 0 ? height + 1 : g.int(0, height));
    const tss = timestampsAround(g, q, hs);
    const ts = tss[g.int(0, tss.length - 1)];
    const d = requiredDifficulty(q, hs, height, ts);
    const e = difficultyStepEnd(q, hs, height, ts);
    if (e === null) {
      nulls++;
      for (const later of [ts + 1, ts + g.int(0, 10_000_000), ts + 1_000_000_000]) {
        assert.equal(requiredDifficulty(q, hs, height, later), d, `case ${c} null but changes at ${later}`);
      }
      continue;
    }
    steps++;
    assert.ok(e > ts, `case ${c}`);
    assert.equal(requiredDifficulty(q, hs, height, e - 1), d, `case ${c} one second before the end`);
    assert.equal(requiredDifficulty(q, hs, height, ts + g.int(0, e - 1 - ts)), d, `case ${c} inside`);
    assert.ok(requiredDifficulty(q, hs, height, e) < d, `case ${c} at the end`);
    // Walking the ends reaches the minimum in at most 129 steps.
    let at = e;
    let walked = 0;
    for (let x = difficultyStepEnd(q, hs, height, at); x !== null; x = difficultyStepEnd(q, hs, height, at)) {
      assert.ok(x > at && requiredDifficulty(q, hs, height, x) < requiredDifficulty(q, hs, height, x - 1), `case ${c}`);
      at = x;
      assert.ok(++walked <= 129, `case ${c}`);
    }
  }
  assert.ok(steps > 5000 && nulls > 2000, `steps ${steps} nulls ${nulls}`);
});

// The stall stories of section 8. Main's timing, our 1.2 GH/s machine, difficulty 72e9 per machine.
// Expected values: the time to a block is the integral of the chance that no block came yet, with
// the rate following the required difficulty as the clock runs. The block lands at that expected
// time and carries the difficulty its stamp requires. No randomness.
const OURS = 1.2e9;
const D0 = 72_000_000_000n;

function expectedFind(p: Params, hs: BlockHeader[], start: number, hash: number, ahead: number): number {
  const height = hs[hs.length - 1].height + 1;
  const mtp = medianTimePast(p, hs);
  let t = start;
  let alive = 1;
  let e = 0;
  for (;;) {
    const ts = Math.max(Math.floor(t) + ahead, mtp + 1);
    const rate = hash / Number(requiredDifficulty(p, hs, height, ts));
    const end = difficultyStepEnd(p, hs, height, ts);
    if (end === null) return e + alive / rate;
    if (end <= ts) throw new Error(`difficultyStepEnd ${end} is not above ${ts}`);
    const len = end - ahead - t;
    const f = Math.exp(-rate * len);
    e += (alive * (1 - f)) / rate;
    alive *= f;
    t = end - ahead;
    if (alive < 1e-300) return e;
  }
}

// Mines one block from start with this hash rate. Returns the real time it was found.
function mineOne(p: Params, hs: BlockHeader[], start: number, hash: number, ahead: number): number {
  const found = start + expectedFind(p, hs, start, hash, ahead);
  const height = hs[hs.length - 1].height + 1;
  const ts = Math.max(Math.round(found) + ahead, medianTimePast(p, hs) + 1);
  hs.push(header(height, ts, requiredDifficulty(p, hs, height, ts)));
  if (hs.length > 200) hs.shift();
  return found;
}

function steady(D: bigint): BlockHeader[] {
  return headers(spaced(101, 60), D);
}

interface Stall {
  first: number;
  back: number;
  blocks: number;
}

function stall(p: Params, F: number): Stall {
  const hs = steady(D0 * BigInt(F + 1));
  const left = hs[hs.length - 1].timestamp;
  let now = left;
  let first = 0;
  for (let b = 1; b < 5000; b++) {
    now = mineOne(p, hs, now, OURS, 0);
    if (b === 1) first = now - left;
    const next = expectedFind(p, hs, now, OURS, 0);
    if (Math.abs(next - 60) <= 9) return { first, back: now - left, blocks: b };
  }
  throw new Error('never back to normal');
}

function span(s: number): string {
  if (s < 2 * 3600) return `${(s / 60).toFixed(1)} min`;
  if (s < 3 * 86400) return `${(s / 3600).toFixed(2)} h`;
  if (s < 2 * 365 * 86400) return `${(s / 86400).toFixed(1)} days`;
  return `${(s / (365.25 * 86400)).toFixed(2)} years`;
}

test('the three stall stories of section 8, with and without the guard, against the design table', () => {
  // The design's table: first block and back within 15%, without and with the guard, in seconds.
  const table: Record<number, [number, number, number, number]> = {
    100: [100 * 60, 5 * 3600, 28 * 60, 80 * 60],
    10_000: [6.9 * 86400, 21 * 86400, 69 * 60, 113 * 60],
    500_000: [347 * 86400, 2.9 * 365.25 * 86400, 103 * 60, 159 * 60],
  };
  const withGuard = S_AT(main, 0);
  const without = S_NULL(main);
  const lines: string[] = [];
  for (const F of [100, 10_000, 500_000]) {
    const a = stall(without, F);
    const b = stall(withGuard, F);
    const got = [a.first, a.back, b.first, b.back];
    const names = ['first block, no guard', 'back to normal, no guard', 'first block, guard', 'back to normal, guard'];
    for (let i = 0; i < 4; i++) {
      const want = table[F][i];
      const off = got[i] / want - 1;
      lines.push(`F ${F} ${names[i]}: ${span(got[i])}, table ${span(want)}, ${(off * 100).toFixed(0)}%${Math.abs(off) > 0.1 ? ' DIFFERS BY MORE THAN 10%' : ''}`);
    }
    lines.push(`F ${F} blocks until back: no guard ${a.blocks}, guard ${b.blocks}`);
    // What the numbers must show whatever the table says.
    assert.ok(Math.abs(a.first / (60 * (F + 1)) - 1) < 0.01, `F ${F} no guard first block ${a.first}`);
    assert.ok(b.first < a.first && b.back < a.back, `F ${F} the guard must help`);
    assert.ok(b.first < border(40) * 60, `F ${F} guard first block ${b.first}`);
  }
  console.log(lines.join('\n'));
});

// A pool with all the power stops on purpose, then mines on at full power. Compared with mining on,
// at every block it finds it has at most as many blocks as mining on would have given by then.
function pause(p: Params, minutes: number, ahead: number): { lines: string; worst: number; back: number; count: number } {
  const P = 100 * OURS;
  const D = 60n * BigInt(P);
  const hs = steady(D);
  const stop = hs[hs.length - 1].timestamp;
  let now = stop + minutes * 60;
  let count = 0;
  let worst = -Infinity;
  for (;;) {
    now = mineOne(p, hs, now, P, count === 0 ? ahead : 0);
    count++;
    const onwards = (now - stop) / 60;
    worst = Math.max(worst, count - onwards);
    if (Number(nextDifficulty(p, hs)) / P >= 53 || count > 5000) break;
  }
  const back = now - stop;
  const settled = Number(nextDifficulty(p, hs)) / P;
  // After the climb the rule's dead band (53 to 67 s change nothing) can hold the difficulty below
  // where it was. With expected times nothing moves it again. When would the pool pass mining on?
  let overtakes = -1;
  let c = count;
  for (let t = now; t - stop < 7 * 86400; ) {
    t = mineOne(p, hs, t, P, 0);
    c++;
    if (c > (t - stop) / 60) {
      overtakes = t - stop;
      break;
    }
  }
  const later = overtakes < 0 ? 'never within 7 days' : `after ${span(overtakes)}`;
  return {
    lines: `${count} blocks in ${span(back)} against ${(back / 60).toFixed(1)} by mining on, then ${settled.toFixed(1)} s blocks, passes mining on ${later}`,
    worst,
    back,
    count,
  };
}

// The same with luck: block times drawn from the seeded generator, the rate following the required
// difficulty as the clock runs. Pause and mining on share their draws block for block.
function luckyFind(p: Params, hs: BlockHeader[], start: number, hash: number, ahead: number, u: number): number {
  const height = hs[hs.length - 1].height + 1;
  const mtp = medianTimePast(p, hs);
  let need = -Math.log(1 - u);
  let t = start;
  for (;;) {
    const ts = Math.max(Math.floor(t) + ahead, mtp + 1);
    const rate = hash / Number(requiredDifficulty(p, hs, height, ts));
    const end = difficultyStepEnd(p, hs, height, ts);
    if (end !== null && end <= ts) throw new Error(`difficultyStepEnd ${end} is not above ${ts}`);
    if (end === null || rate * (end - ahead - t) >= need) return t + need / rate;
    need -= rate * (end - ahead - t);
    t = end - ahead;
  }
}

function luckyRun(p: Params, pauseMinutes: number, ahead: number, horizon: number, g: Gen): number {
  const P = 100 * OURS;
  const hs = steady(60n * BigInt(P));
  const stop = hs[hs.length - 1].timestamp;
  let now = stop + pauseMinutes * 60;
  let count = 0;
  for (;;) {
    const found = luckyFind(p, hs, now, P, count === 0 ? ahead : 0, g.next());
    if (found - stop > horizon) return count;
    const height = hs[hs.length - 1].height + 1;
    const ts = Math.max(Math.round(found) + (count === 0 ? ahead : 0), medianTimePast(p, hs) + 1);
    hs.push(header(height, ts, requiredDifficulty(p, hs, height, ts)));
    if (hs.length > 200) hs.shift();
    now = found;
    count++;
  }
}

test('with luck: stopping on purpose for 16, 22 or 40 minutes gives fewer blocks than mining on, over 2 h and 12 h', () => {
  const lines: string[] = [];
  const TRIALS = 300;
  for (const horizon of [2 * 3600, 12 * 3600]) {
    for (const [minutes, ahead] of [[0, 0], [13, 180], [16, 0], [16, 180], [22, 0], [22, 180], [40, 0], [40, 180]] as const) {
      for (const [name, p] of [['guard', S_AT(main, 0)], ['no guard', S_NULL(main)]] as const) {
        let sum = 0;
        let sumOn = 0;
        let sq = 0;
        for (let i = 0; i < TRIALS; i++) {
          const paused = luckyRun(p, minutes, ahead, horizon, generator(1000 + i));
          const on = luckyRun(p, 0, 0, horizon, generator(1000 + i));
          sum += paused;
          sumOn += on;
          sq += (paused - on) ** 2;
        }
        const diff = (sum - sumOn) / TRIALS;
        const se = Math.sqrt(Math.max(0, sq / TRIALS - diff * diff) / TRIALS);
        lines.push(`${span(horizon)}, stop ${minutes} min, first stamp ${ahead} s ahead, ${name}: ${(sum / TRIALS).toFixed(1)} blocks against ${(sumOn / TRIALS).toFixed(1)} mining on, difference ${diff.toFixed(2)} +- ${se.toFixed(2)}`);
        if (minutes > 0) assert.ok(diff + 3 * se < 0, `${name} stop ${minutes} ahead ${ahead} over ${horizon} s: ${diff.toFixed(2)} +- ${se.toFixed(2)}`);
      }
    }
  }
  console.log(lines.join('\n'));
});

test('a pool that stops on purpose for 16, 22 or 40 minutes never gains blocks against mining on', () => {
  const lines: string[] = [];
  for (const minutes of [13, 16, 22, 40]) {
    for (const ahead of [0, main.futureTimeLimit]) {
      const g = pause(S_AT(main, 0), minutes, ahead);
      const n = pause(S_NULL(main), minutes, ahead);
      lines.push(`stop ${minutes} min, first stamp ${ahead} s ahead: guard ${g.lines}, most ahead of mining on ${g.worst.toFixed(2)} | no guard ${n.lines}`);
      assert.ok(g.worst <= 0, `stop ${minutes} min ahead ${ahead}: ahead of mining on by ${g.worst}`);
      assert.ok(n.worst <= 0, `no guard, stop ${minutes} min ahead ${ahead}: ahead by ${n.worst}`);
    }
  }
  console.log(lines.join('\n'));
});
