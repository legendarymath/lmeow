// The consensus rule for merged mining (WP3): checkVersion, checkWork, workOk, isProofFault and
// validateHeader with a proof. Below auxSwitchHeight nothing may move, so a frozen copy of the
// validateHeader of launch day is kept here and compared with the new one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, sep } from 'node:path';
import type { BlockHeader, Bytes, HeaderContext } from './types.ts';
import type { Params } from './params.ts';
import { checkAuxSwitchHeight, getParams } from './params.ts';
import { ConsensusError } from './errors.ts';
import { equal } from './bytes.ts';
import { blockId, blockSize, parseBlock, serializeBlock } from './block.ts';
import { auxVersion, soloVersion } from './header.ts';
import { medianTimePast, nextDifficulty, requiredDifficulty } from './difficulty.ts';
import { checkVersion, checkWork, isProofFault, powHash, powMeetsTarget, workHeader, workOk } from './pow.ts';
import { validateHeader } from './consensus.ts';
import { genesisBlock } from './genesis.ts';
import { buildAuxProof } from './testing/auxbuild.ts';
import type { AuxBuildOptions } from './testing/auxbuild.ts';

const regtest = getParams('regtest');
const T = regtest.targetBlockTime;
const GENESIS = genesisBlock(regtest).header;

// The validateHeader of 2026-12-22, copied byte for byte. It is the oracle. Never edit it.
const U32_LIMIT = 2 ** 32;
function fail(code: string, message: string): never {
  throw new ConsensusError(code, message);
}
function oracleValidateHeader(params: Params, header: BlockHeader, ctx: HeaderContext): void {
  if (header.version !== 1) fail('bad-version', `header version must be 1, got ${header.version}`);
  if (header.timestamp >= U32_LIMIT) fail('time-over-u32', `timestamp ${header.timestamp} is not below 2^32`);
  if (header.nonce >= BigInt(U32_LIMIT)) fail('nonce-over-u32', `nonce ${header.nonce} is not below 2^32`);
  const prev = ctx.prevHeaders[ctx.prevHeaders.length - 1];
  if (!prev) fail('no-parent', 'header validation needs at least the parent header');
  if (header.height !== prev.height + 1) fail('bad-height', `height ${header.height} does not follow ${prev.height}`);
  if (!equal(header.prevId, blockId(prev))) fail('bad-prev', 'prevId is not the id of the parent block');

  const mtp = medianTimePast(params, ctx.prevHeaders);
  if (header.timestamp <= mtp) fail('time-too-old', `timestamp ${header.timestamp} is not above median time past ${mtp}`);
  if (header.timestamp > ctx.now + params.futureTimeLimit) {
    fail('time-too-new', `timestamp ${header.timestamp} is more than ${params.futureTimeLimit} s ahead of ${ctx.now}`);
  }

  const expected = nextDifficulty(params, ctx.prevHeaders);
  if (header.difficulty !== expected) fail('bad-difficulty', `difficulty ${header.difficulty} should be ${expected}`);

  if (!powMeetsTarget(powHash(params, header), header.difficulty)) {
    fail('bad-pow', 'proof of work does not meet the target');
  }
}

// 'ok', or the code and the message of the refusal, or the kind and message of any other error.
function verdict(f: () => void): string {
  try {
    f();
    return 'ok';
  } catch (e) {
    if (e instanceof ConsensusError) return `${e.code}|${e.message}`;
    return `throw:${(e as Error).name}|${(e as Error).message}`;
  }
}
const codeOf = (v: string): string => v.split('|')[0];

function rejects(code: string, f: () => unknown, label = code): void {
  assert.throws(f, (e: unknown) => e instanceof ConsensusError && e.code === code, `expected ${label}`);
}

// A seeded generator for the random cases (mulberry32). Not a source of randomness, a counter.
function rng(seed: number) {
  let s = seed >>> 0;
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (n: number): number => Math.floor(next() * n);
  const pick = <X>(xs: readonly X[]): X => xs[int(xs.length)];
  const u32 = (): number => int(2 ** 32);
  return { next, int, pick, u32 };
}
type Rng = ReturnType<typeof rng>;

function mine(params: Params, h: BlockHeader): BlockHeader {
  const out = { ...h };
  while (!powMeetsTarget(powHash(params, out), out.difficulty)) out.nonce++;
  return out;
}

// A chain of version 1 blocks. gaps[i] is the time block i + 1 took.
function buildChain(params: Params, gaps: number[]): BlockHeader[] {
  const chain: BlockHeader[] = [{ ...GENESIS, difficulty: params.genesisDifficulty }];
  for (let i = 0; i < gaps.length; i++) {
    const prev = chain[chain.length - 1];
    chain.push(
      mine(params, {
        version: 1,
        height: prev.height + 1,
        prevId: blockId(prev),
        txRoot: new Uint8Array(32).fill(i & 0xff),
        timestamp: prev.timestamp + gaps[i],
        difficulty: nextDifficulty(params, chain.slice(-91)),
        miner: new Uint8Array(32).fill(0x77),
        extra: new Uint8Array(32).fill((i * 7) & 0xff),
        nonce: 0n,
      }),
    );
  }
  return chain;
}

const ctxAt = (chain: BlockHeader[], j: number, now = chain[j].timestamp): HeaderContext => ({
  prevHeaders: chain.slice(Math.max(0, j - 91), j),
  now,
});

function flipByte(b: Bytes, r: Rng): Bytes {
  const c = b.slice();
  c[r.int(c.length)] ^= 1 + r.int(255);
  return c;
}

// One or two fields of a header or its context changed. Returns whether the nonce was touched.
function mutate(chain: BlockHeader[], j: number, r: Rng): { h: BlockHeader; ctx: HeaderContext; nonceTouched: boolean } {
  let h = { ...chain[j] };
  let ctx = ctxAt(chain, j, chain[j].timestamp + r.int(5));
  let nonceTouched = false;
  const times = r.int(2) + 1;
  for (let n = 0; n < times; n++) {
    switch (r.int(11)) {
      case 0:
        h.version = r.pick([0, 2, 3, 0x100, 0x101, soloVersion(regtest), auxVersion(regtest), 0x004d_0002, 0x8000_0001, r.u32()]);
        break;
      case 1:
        h.height = Math.max(0, h.height + r.pick([-2, -1, 1, 2, 1000]));
        break;
      case 2:
        h.prevId = r.int(3) === 0 ? blockId(chain[r.int(chain.length)]) : flipByte(h.prevId, r);
        break;
      case 3:
        h.txRoot = flipByte(h.txRoot, r);
        break;
      case 4: {
        const mtp = medianTimePast(regtest, ctx.prevHeaders.length ? ctx.prevHeaders : [chain[0]]);
        h.timestamp = r.pick([
          h.timestamp + r.int(41) - 20,
          mtp,
          mtp + 1,
          ctx.now + regtest.futureTimeLimit,
          ctx.now + regtest.futureTimeLimit + 1,
          h.timestamp + 16 * T + r.int(4 * T),
          2 ** 32 - 1,
          2 ** 32,
        ]);
        break;
      }
      case 5: {
        const d = h.difficulty;
        h.difficulty = r.pick([d - 1n, d + 1n, d * 2n, d / 2n, d >> 1n, 0n, 1n]);
        break;
      }
      case 6:
        h.miner = flipByte(h.miner, r);
        break;
      case 7:
        h.extra = flipByte(h.extra, r);
        break;
      case 8:
        h.nonce = r.pick([h.nonce + 1n, BigInt(r.u32()), 2n ** 32n - 1n, 2n ** 32n, 0n]);
        nonceTouched = true;
        break;
      case 9:
        ctx = { ...ctx, now: ctx.now + r.int(41) - 30 };
        break;
      default: {
        const p = ctx.prevHeaders;
        ctx = { ...ctx, prevHeaders: r.pick([p.slice(0, -1), [], p.slice(-1), p.slice(-11), p.slice(1)]) };
        break;
      }
    }
  }
  return { h, ctx, nonceTouched };
}

// A fresh nonce for a changed header, so that it gets past the work check and the earlier checks
// are the ones compared. Headers the work code cannot write keep their nonce.
function remine(params: Params, h: BlockHeader): BlockHeader {
  try {
    for (let n = 0n; n < 4000n; n++) {
      const c = { ...h, nonce: n };
      if (powMeetsTarget(powHash(params, c), c.difficulty)) return c;
    }
  } catch {
    // Fields the work header cannot hold. The header is refused before the work check anyway.
  }
  return h;
}

const SOME_PROOF = Uint8Array.of(1, 2, 3);

// The new rule against the oracle for one header: three arguments, a fourth undefined, and a
// proof handed in, which must give bad-block where the work is checked and nothing else.
function compare(params: Params, h: BlockHeader, ctx: HeaderContext, label: string): string {
  const want = verdict(() => oracleValidateHeader(params, h, ctx));
  assert.equal(verdict(() => validateHeader(params, h, ctx)), want, label);
  assert.equal(verdict(() => validateHeader(params, h, ctx, undefined)), want, `${label} undefined`);
  const withProof = verdict(() => validateHeader(params, h, ctx, SOME_PROOF));
  if (want === 'ok' || codeOf(want) === 'bad-pow') assert.equal(codeOf(withProof), 'bad-block', `${label} proof`);
  else assert.equal(withProof, want, `${label} proof`);
  return codeOf(want);
}

// A header placed below S that claims a height of S or more. The code may move against launch
// day, because the version rule reads the claimed height. The verdict may not: both refuse.
function bothRefuse(params: Params, h: BlockHeader, ctx: HeaderContext, label: string): void {
  assert.notEqual(verdict(() => oracleValidateHeader(params, h, ctx)), 'ok', `${label} oracle`);
  for (const proof of [undefined, SOME_PROOF]) {
    const v = verdict(() => validateHeader(params, h, ctx, proof));
    assert.notEqual(v, 'ok', label);
    assert.ok(!v.startsWith('throw:'), `${label} ${v}`);
  }
}

// Below the switch height, every network setting gives the same answers as the oracle.
// The random cases use a low difficulty, so that a changed header can be solved again quickly.
const lowDifficulty: Params = { ...regtest, genesisDifficulty: 64n, minDifficulty: 1n };
const realGaps = Array.from({ length: 30 }, (_, i) => ((i + 1) % 3 === 0 ? 1 : (i + 1) % 3 === 1 ? T + 1 : T));
const lowGaps = Array.from({ length: 120 }, (_, i) => (i % 30 === 29 ? 40 * T : [T, 1, T + 1, 3 * T][i % 4]));

test('below the switch height the chain blocks get the oracle verdicts, with S null and S above them', () => {
  const chain = buildChain(regtest, realGaps);
  for (const S of [null, chain.length, chain.length + 1000]) {
    const p: Params = { ...regtest, auxSwitchHeight: S };
    for (let j = 1; j < chain.length; j++) assert.equal(compare(p, chain[j], ctxAt(chain, j), `S ${S} height ${j}`), 'ok');
    const r = rng(1234);
    let compared = 0;
    for (let i = 0; i < 3000; i++) {
      const j = 1 + r.int(chain.length - 1);
      const { h, ctx } = mutate(chain, j, r);
      if (S !== null && h.height >= S) {
        bothRefuse(p, h, ctx, `S ${S} case ${i}`);
        continue;
      }
      compare(p, h, ctx, `S ${S} case ${i}`);
      compared++;
    }
    assert.ok(compared > 2500, `compared ${compared}`);
  }
});

for (const setting of ['null', 'above'] as const) {
  test(`below the switch height 20,000 changed headers get the oracle verdicts (S ${setting})`, () => {
    const chain = buildChain(lowDifficulty, lowGaps);
    const S = setting === 'null' ? null : chain.length;
    const p: Params = { ...lowDifficulty, auxSwitchHeight: S };
    const r = rng(setting === 'null' ? 77 : 78);
    const seen = new Map<string, number>();
    let compared = 0;
    let lies = 0;
    for (let i = 0; compared < 20_000; i++) {
      const j = 1 + r.int(chain.length - 1);
      const m = mutate(chain, j, r);
      const { ctx } = m;
      let { h } = m;
      if (S !== null && h.height >= S) {
        bothRefuse(p, h, ctx, `S ${setting} case ${i}`);
        lies++;
        continue;
      }
      // Half of the headers that only miss the work are solved again, so the cases also reach 'ok'.
      if (!m.nonceTouched && r.int(2) === 0 && codeOf(verdict(() => oracleValidateHeader(p, h, ctx))) === 'bad-pow') h = remine(p, h);
      const code = compare(p, h, ctx, `S ${setting} case ${i}`);
      seen.set(code, (seen.get(code) ?? 0) + 1);
      compared++;
    }
    for (const code of ['ok', 'bad-version', 'time-over-u32', 'nonce-over-u32', 'no-parent', 'bad-height', 'bad-prev', 'time-too-old', 'time-too-new', 'bad-difficulty', 'bad-pow']) {
      assert.ok((seen.get(code) ?? 0) > 20, `${code} seen ${seen.get(code) ?? 0} times`);
    }
    if (S !== null) assert.ok(lies > 100, `headers lying into the era ${lies}`);
  });
}

test('checkVersion and checkWork give the old answers for a version 1 header below the switch height', () => {
  const chain = buildChain(regtest, realGaps.slice(0, 4));
  for (const S of [null, 100]) {
    const p: Params = { ...regtest, auxSwitchHeight: S };
    for (const h of chain.slice(1)) {
      checkVersion(p, h);
      checkWork(p, h);
      assert.equal(workOk(p, h), true);
      assert.equal(workOk(p, h, SOME_PROOF), false);
      const weak = { ...h, nonce: h.nonce + 1n };
      const old = powMeetsTarget(powHash(p, weak), weak.difficulty);
      assert.equal(workOk(p, weak), old);
      for (const v of [0, 2, soloVersion(p), auxVersion(p)]) {
        assert.equal(verdict(() => checkVersion(p, { ...h, version: v })), `bad-version|header version must be 1, got ${v}`);
      }
    }
  }
});

// From here on the switch height is 3. Blocks 1 and 2 are version 1.
const S = 3;
const atS: Params = { ...regtest, auxSwitchHeight: S };
const pre = buildChain(atS, [T, T]);
const prev3 = pre.slice();
const base3 = nextDifficulty(atS, prev3);
const top3 = pre[2].timestamp;

function header3(change: Partial<BlockHeader> = {}): BlockHeader {
  return {
    version: soloVersion(atS),
    height: S,
    prevId: blockId(pre[2]),
    txRoot: new Uint8Array(32).fill(3),
    timestamp: top3 + T,
    difficulty: base3,
    miner: new Uint8Array(32).fill(0x55),
    extra: new Uint8Array(32).fill(0x66),
    nonce: 0n,
    ...change,
  };
}
const ctx3 = (h: BlockHeader): HeaderContext => ({ prevHeaders: prev3, now: h.timestamp });

// A merge mined header and a proof built for its own id.
function aux3(change: Partial<BlockHeader> = {}, opts: AuxBuildOptions = {}): { h: BlockHeader; proof: Bytes } {
  const h = header3({ version: auxVersion(atS), nonce: 0n, ...change });
  return { h, proof: buildAuxProof(atS, blockId(h), h.difficulty, opts) };
}

const solo = mine(atS, header3());
const good = aux3();

test('a block mined alone at the switch height is accepted and its work header starts with its version', () => {
  validateHeader(atS, solo, ctx3(solo));
  checkWork(atS, solo);
  assert.equal(workOk(atS, solo), true);
  assert.deepEqual([...workHeader(solo).subarray(0, 4)], [0x01, 0x00, 0x4d, 0x00]);
  assert.equal(soloVersion(atS), 0x004d_0001);
  // The next block may be merge mined and the one after it mined alone again.
  const chain = [...prev3, solo];
  const h4 = { ...header3({ version: auxVersion(atS), height: 4, prevId: blockId(solo), timestamp: solo.timestamp + T }) };
  const d4 = requiredDifficulty(atS, chain, 4, h4.timestamp);
  const a4 = { ...h4, difficulty: d4 };
  const p4 = buildAuxProof(atS, blockId(a4), d4);
  validateHeader(atS, a4, { prevHeaders: chain, now: a4.timestamp }, p4);
  const s5 = mine(atS, { ...header3({ height: 5, prevId: blockId(a4), timestamp: a4.timestamp + T }), difficulty: requiredDifficulty(atS, [...chain, a4], 5, a4.timestamp + T) });
  validateHeader(atS, s5, { prevHeaders: [...chain, a4], now: s5.timestamp });
});

test('a merge mined block with a good proof is accepted', () => {
  validateHeader(atS, good.h, ctx3(good.h), good.proof);
  checkWork(atS, good.h, good.proof);
  assert.equal(workOk(atS, good.h, good.proof), true);
  // Trees of one slot and of 2^30 slots, a second proof for the same block, and an empty coinbase branch.
  for (const opts of [{ treeHeight: 0 }, { treeHeight: 30 }, { tag: 'second' }, { coinbaseBranchLength: 0 }, { treeNonce: 0xffff_ffff }]) {
    const proof = buildAuxProof(atS, blockId(good.h), good.h.difficulty, opts);
    validateHeader(atS, good.h, ctx3(good.h), proof);
  }
});

test('version 1 at the switch height is late-legacy-block', () => {
  const h = mine(atS, header3({ version: 1 }));
  rejects('late-legacy-block', () => validateHeader(atS, h, ctx3(h)));
  rejects('late-legacy-block', () => checkWork(atS, h));
  rejects('late-legacy-block', () => checkVersion(atS, h));
  assert.equal(workOk(atS, h), false);
});

test('any other version at the switch height is bad-chain-id', () => {
  for (const v of [0, 2, 0x101, 0x004d_0002, 0x004d_0100, 0x004e_0001, 0x004e_0101, 0x004d_0301, 0x804d_0001, 0xffff_ffff]) {
    const h = header3({ version: v });
    rejects('bad-chain-id', () => validateHeader(atS, h, ctx3(h), good.proof), `bad-chain-id for ${v}`);
    rejects('bad-chain-id', () => checkWork(atS, h, good.proof), `bad-chain-id for ${v}`);
  }
});

test('both new versions below the switch height are bad-version', () => {
  const below = { ...pre[2] };
  for (const v of [soloVersion(atS), auxVersion(atS)]) {
    const h = { ...below, version: v, nonce: 0n };
    const v1 = verdict(() => validateHeader(atS, h, ctxAt(pre, 2), good.proof));
    assert.equal(v1, `bad-version|header version must be 1, got ${v}`);
    rejects('bad-version', () => checkWork(atS, h, good.proof));
  }
});

test('time-over-u32 and nonce-over-u32 at the switch height', () => {
  rejects('time-over-u32', () => validateHeader(atS, header3({ timestamp: 2 ** 32 }), { prevHeaders: prev3, now: 2 ** 32 }));
  rejects('time-over-u32', () => validateHeader(atS, header3({ version: auxVersion(atS), timestamp: 2 ** 32 }), { prevHeaders: prev3, now: 2 ** 32 }, good.proof));
  rejects('nonce-over-u32', () => validateHeader(atS, header3({ nonce: 2n ** 32n }), ctx3(solo)));
  rejects('nonce-over-u32', () => validateHeader(atS, header3({ version: auxVersion(atS), nonce: 2n ** 32n }), ctx3(solo), good.proof));
});

test('a merge mined header with nonce 1 is bad-nonce, even with a proof made for it', () => {
  const { h, proof } = aux3({ nonce: 1n });
  rejects('bad-nonce', () => validateHeader(atS, h, ctx3(h), proof));
  rejects('bad-nonce', () => checkWork(atS, h, proof));
  assert.equal(workOk(atS, h, proof), false);
  // The nonce is checked before the parent: no parent at all still gives bad-nonce.
  rejects('bad-nonce', () => validateHeader(atS, h, { prevHeaders: [], now: h.timestamp }, proof));
});

test('header faults at the switch height: no-parent, bad-height, bad-prev, time-too-old, time-too-new', () => {
  rejects('no-parent', () => validateHeader(atS, good.h, { prevHeaders: [], now: good.h.timestamp }, good.proof));
  const height = aux3({ height: 4 });
  rejects('bad-height', () => validateHeader(atS, height.h, ctx3(height.h), height.proof));
  const prevId = aux3({ prevId: new Uint8Array(32) });
  rejects('bad-prev', () => validateHeader(atS, prevId.h, ctx3(prevId.h), prevId.proof));
  const old = aux3({ timestamp: medianTimePast(atS, prev3) });
  rejects('time-too-old', () => validateHeader(atS, old.h, ctx3(old.h), old.proof));
  rejects('time-too-new', () => validateHeader(atS, good.h, { prevHeaders: prev3, now: good.h.timestamp - atS.futureTimeLimit - 1 }, good.proof));
  validateHeader(atS, good.h, { prevHeaders: prev3, now: good.h.timestamp - atS.futureTimeLimit }, good.proof);
  // The same faults for a block mined alone.
  rejects('bad-height', () => validateHeader(atS, mine(atS, header3({ height: 4 })), ctx3(solo)));
  rejects('bad-prev', () => validateHeader(atS, mine(atS, header3({ prevId: new Uint8Array(32) })), ctx3(solo)));
});

test('a wrong difficulty at the switch height is bad-difficulty', () => {
  const wrong = aux3({ difficulty: base3 + 1n });
  rejects('bad-difficulty', () => validateHeader(atS, wrong.h, ctx3(wrong.h), wrong.proof));
  rejects('bad-difficulty', () => validateHeader(atS, mine(atS, header3({ difficulty: base3 - 1n })), ctx3(solo)));
});

test('a fault of the header wins over a fault of the proof', () => {
  const other = aux3({ extra: new Uint8Array(32).fill(0x99) });
  const wrong = header3({ version: auxVersion(atS), difficulty: base3 + 1n });
  rejects('bad-difficulty', () => validateHeader(atS, wrong, ctx3(wrong), other.proof));
  rejects('bad-difficulty', () => validateHeader(atS, wrong, ctx3(wrong)));
  rejects('bad-difficulty', () => validateHeader(atS, wrong, ctx3(wrong), Uint8Array.of(0)));
  const prevId = header3({ version: auxVersion(atS), prevId: new Uint8Array(32) });
  rejects('bad-prev', () => validateHeader(atS, prevId, ctx3(prevId)));
  rejects('time-too-new', () => validateHeader(atS, good.h, { prevHeaders: prev3, now: 0 }, other.proof));
});

// A block mined alone whose work meets the lower difficulty and misses the higher one.
function soloBetween(h: BlockHeader, lower: bigint, higher: bigint): BlockHeader {
  let s = { ...h, nonce: 0n };
  for (;;) {
    const hash = powHash(atS, s);
    if (powMeetsTarget(hash, lower) && !powMeetsTarget(hash, higher)) return s;
    s = { ...s, nonce: s.nonce + 1n };
  }
}

// Each weak case meets a chosen lower target and misses the header's own, so the test shows that
// the header's difficulty is the target used, not the lowest one or any other.
test('bad-pow: work that meets a lower target and misses the header difficulty, merge mined and alone', () => {
  const d = good.h.difficulty;
  assert.ok(d > atS.minDifficulty * 4n);
  for (const lower of [atS.minDifficulty, d / 2n, d - d / 16n]) {
    const weak = buildAuxProof(atS, blockId(good.h), lower, { miss: d });
    rejects('bad-pow', () => validateHeader(atS, good.h, ctx3(good.h), weak), `parent between ${lower} and ${d}`);
    rejects('bad-pow', () => checkWork(atS, good.h, weak), `parent between ${lower} and ${d}`);
    assert.equal(workOk(atS, good.h, weak), false);
    const s = soloBetween(solo, lower, d);
    rejects('bad-pow', () => validateHeader(atS, s, ctx3(s)), `solo between ${lower} and ${d}`);
    assert.equal(workOk(atS, s), false);
  }
  // A parent that meets the header difficulty and misses twice it is accepted.
  const enough = buildAuxProof(atS, blockId(good.h), d, { miss: d * 2n });
  validateHeader(atS, good.h, ctx3(good.h), enough);
  // The weak option misses the header's own target.
  const weak = buildAuxProof(atS, blockId(good.h), d, { weak: true });
  rejects('bad-pow', () => checkWork(atS, good.h, weak));
});

// Reader V's V10: the nonce is checked before anything of the proof.
test('a merge mined header with nonce 1 gives bad-nonce from checkWork whatever the proof, and it is no proof fault', () => {
  const h = header3({ version: auxVersion(atS), nonce: 1n });
  for (const proof of [undefined, null as unknown as undefined, new Uint8Array(0), Uint8Array.of(1, 2, 3), good.proof, buildAuxProof(atS, blockId(h), h.difficulty)]) {
    let code = 'ok';
    try {
      checkWork(atS, h, proof);
    } catch (e) {
      if (e instanceof ConsensusError) code = e.code;
    }
    assert.equal(code, 'bad-nonce');
    assert.equal(isProofFault(h, code), false);
    assert.equal(workOk(atS, h, proof), false);
  }
});

test('bad-auxpow: another chain id, another leaf, a parent with our chain id, junk', () => {
  const id = blockId(good.h);
  const cases: [string, Bytes][] = [
    ['chain id 78', buildAuxProof(atS, id, good.h.difficulty, { chainId: 78 })],
    ['chain id 98', buildAuxProof(atS, id, good.h.difficulty, { chainId: 98 })],
    ['leaf not reversed', buildAuxProof(atS, id, good.h.difficulty, { leaf: id })],
    ['leaf of another block', buildAuxProof(atS, blockId(solo), good.h.difficulty)],
    ['parent with chain id 77', buildAuxProof(atS, id, good.h.difficulty, { parentVersion: 0x004d_0000 })],
    ['three junk bytes', Uint8Array.of(1, 2, 3)],
  ];
  for (const [label, proof] of cases) {
    rejects('bad-auxpow', () => validateHeader(atS, good.h, ctx3(good.h), proof), label);
    rejects('bad-auxpow', () => checkWork(atS, good.h, proof), label);
    assert.equal(workOk(atS, good.h, proof), false, label);
  }
});

test('bad-block: a merge mined header without a proof, a block mined alone with one', () => {
  for (const missing of [undefined, new Uint8Array(0)]) {
    rejects('bad-block', () => validateHeader(atS, good.h, ctx3(good.h), missing));
    rejects('bad-block', () => checkWork(atS, good.h, missing));
    assert.equal(workOk(atS, good.h, missing), false);
  }
  rejects('bad-block', () => validateHeader(atS, solo, ctx3(solo), good.proof));
  rejects('bad-block', () => validateHeader(atS, solo, ctx3(solo), new Uint8Array(0)));
  rejects('bad-block', () => checkWork(atS, solo, good.proof));
  // A store column without a proof can read as null. That is no proof.
  checkWork(atS, solo, null as unknown as undefined);
  rejects('bad-block', () => checkWork(atS, good.h, null as unknown as undefined));
});

// Reader R's F1: the work check must not accept work that commits to another block.
test('F1: a valid merge mined header with the proof of another block is refused on every path', () => {
  const a = good;
  const b = aux3({ extra: new Uint8Array(32).fill(0x99) });
  validateHeader(atS, b.h, ctx3(b.h), b.proof);
  for (const [h, proof] of [[b.h, a.proof], [a.h, b.proof]] as const) {
    rejects('bad-auxpow', () => validateHeader(atS, h, ctx3(h), proof));
    rejects('bad-auxpow', () => checkWork(atS, h, proof));
    assert.equal(workOk(atS, h, proof), false);
  }
  // b's own proof with the parent header of a's proof: the commitment fails before any hash of it.
  const mixed = b.proof.slice();
  mixed.set(a.proof.subarray(a.proof.length - 80), mixed.length - 80);
  rejects('bad-auxpow', () => checkWork(atS, b.h, mixed));
  assert.equal(workOk(atS, b.h, mixed), false);
});

test('the guard inside the rule: after a silence the header must carry the difficulty for its own timestamp', () => {
  const cut = base3 >> 1n;
  assert.ok(cut > atS.minDifficulty);
  const border = top3 + 16 * T;
  assert.equal(requiredDifficulty(atS, prev3, S, border), cut);
  assert.equal(requiredDifficulty(atS, prev3, S, border - 1), base3);

  const soloCut = mine(atS, header3({ timestamp: border, difficulty: cut }));
  validateHeader(atS, soloCut, ctx3(soloCut));
  rejects('bad-difficulty', () => validateHeader(atS, mine(atS, header3({ timestamp: border, difficulty: base3 })), ctx3(soloCut)));
  const soloEarly = mine(atS, header3({ timestamp: border - 1, difficulty: base3 }));
  validateHeader(atS, soloEarly, ctx3(soloEarly));
  rejects('bad-difficulty', () => validateHeader(atS, mine(atS, header3({ timestamp: border - 1, difficulty: cut })), ctx3(soloEarly)));

  const auxCut = aux3({ timestamp: border, difficulty: cut });
  validateHeader(atS, auxCut.h, ctx3(auxCut.h), auxCut.proof);
  const auxUncut = aux3({ timestamp: border, difficulty: base3 });
  rejects('bad-difficulty', () => validateHeader(atS, auxUncut.h, ctx3(auxUncut.h), auxUncut.proof));
  const auxEarly = aux3({ timestamp: border - 1, difficulty: base3 });
  validateHeader(atS, auxEarly.h, ctx3(auxEarly.h), auxEarly.proof);
  const auxEarlyCut = aux3({ timestamp: border - 1, difficulty: cut });
  rejects('bad-difficulty', () => validateHeader(atS, auxEarlyCut.h, ctx3(auxEarlyCut.h), auxEarlyCut.proof));

  // Below the switch height the same silence changes nothing.
  const below: Params = { ...atS, auxSwitchHeight: 4 };
  rejects('bad-difficulty', () => validateHeader(below, mine(below, header3({ version: 1, timestamp: border, difficulty: cut })), ctx3(soloCut)));
  validateHeader(below, mine(below, header3({ version: 1, timestamp: border, difficulty: base3 })), ctx3(soloCut));
});

// Reader V's V7: the guard reads the header's timestamp. The node clock only bounds the future.
test('the guard ignores the node clock: now past the border with the stamp below it, and the other way round', () => {
  const cut = base3 >> 1n;
  const border = top3 + 16 * T;
  const early = mine(atS, header3({ timestamp: border - 1, difficulty: base3 }));
  const late = mine(atS, header3({ timestamp: border, difficulty: cut }));
  for (const now of [border, border + 6 * T, border + 1000 * T]) {
    validateHeader(atS, early, { prevHeaders: prev3, now });
    rejects('bad-difficulty', () => validateHeader(atS, { ...early, difficulty: cut }, { prevHeaders: prev3, now }));
  }
  for (const now of [border - atS.futureTimeLimit, border - 1]) {
    validateHeader(atS, late, { prevHeaders: prev3, now });
    rejects('bad-difficulty', () => validateHeader(atS, { ...late, difficulty: base3 }, { prevHeaders: prev3, now }));
  }
  const auxEarly = aux3({ timestamp: border - 1, difficulty: base3 });
  validateHeader(atS, auxEarly.h, { prevHeaders: prev3, now: border + 1000 * T }, auxEarly.proof);
  const auxLate = aux3({ timestamp: border, difficulty: cut });
  validateHeader(atS, auxLate.h, { prevHeaders: prev3, now: border - atS.futureTimeLimit }, auxLate.proof);
});

// Reader V's V-e. The order is written down in docs/design/MERGED_MINING_WP3_ORDER.md.
test('a header placed below the switch height that claims height S: the code moves, the verdict does not', () => {
  const ctx = { prevHeaders: pre.slice(0, 2), now: pre[2].timestamp };
  const legacy = mine(atS, { ...pre[2], height: S });
  assert.equal(codeOf(verdict(() => oracleValidateHeader(atS, legacy, ctx))), 'bad-height');
  assert.equal(codeOf(verdict(() => validateHeader(atS, legacy, ctx))), 'late-legacy-block');
  const soloLie = { ...legacy, version: soloVersion(atS) };
  assert.equal(codeOf(verdict(() => oracleValidateHeader(atS, soloLie, ctx))), 'bad-version');
  assert.equal(codeOf(verdict(() => validateHeader(atS, soloLie, ctx))), 'bad-height');
  const auxLie = { ...legacy, version: auxVersion(atS), nonce: 0n };
  const proof = buildAuxProof(atS, blockId(auxLie), auxLie.difficulty);
  assert.equal(codeOf(verdict(() => validateHeader(atS, auxLie, ctx, proof))), 'bad-height');
});

// Reader V's V-f: null is no proof in the block frame too.
test('a block whose proof field is null is framed as one without a proof', () => {
  const txs: never[] = [];
  const plain = { header: pre[1], txs };
  const withNull = { header: pre[1], txs, auxpow: null as unknown as undefined };
  assert.deepEqual(serializeBlock(withNull), serializeBlock(plain));
  assert.equal(blockSize(withNull), blockSize(plain));
  assert.deepEqual(parseBlock(serializeBlock(withNull)), plain);
  const auxNull = { header: good.h, txs, auxpow: null as unknown as undefined };
  rejects('bad-block', () => serializeBlock(auxNull));
  rejects('bad-block', () => blockSize(auxNull));
  const auxGood = { header: good.h, txs, auxpow: good.proof };
  assert.deepEqual(parseBlock(serializeBlock(auxGood)), auxGood);
});

// Reader V's V-h: a switch height that is not null or a whole number of at least 1 is a setup fault.
test('a bad switch height is refused with a plain error that names it', () => {
  for (const s of [0, -1, -5, 2.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
    const p: Params = { ...regtest, auxSwitchHeight: s };
    const isSetupFault = (e: unknown) => e instanceof Error && !(e instanceof ConsensusError) && e.message.includes(String(s));
    assert.throws(() => checkAuxSwitchHeight(p), isSetupFault, `S ${s}`);
    assert.throws(() => checkVersion(p, GENESIS), isSetupFault, `S ${s}`);
    assert.throws(() => validateHeader(p, pre[1], ctxAt(pre, 1)), isSetupFault, `S ${s}`);
    assert.throws(() => workOk(p, pre[1]), isSetupFault, `S ${s}`);
  }
  for (const s of [null, 1, 3, 2 ** 53 - 1]) {
    const p: Params = { ...regtest, auxSwitchHeight: s };
    checkAuxSwitchHeight(p);
    checkVersion(p, GENESIS);
  }
  validateHeader({ ...regtest, auxSwitchHeight: 1 }, mine(atS, header3({ height: 1, prevId: blockId(GENESIS), timestamp: GENESIS.timestamp + T, difficulty: nextDifficulty(regtest, [GENESIS]) })), { prevHeaders: [GENESIS], now: GENESIS.timestamp + T });
});

// Reader V's V-g, kept as it is: isProofFault is only right after checkVersion passed.
test('isProofFault says true for a frame fault of a version that is bad for ever, checkVersion refuses that header', () => {
  for (const [version, height] of [[0x101, 2], [0x004e_0101, S + 1]] as const) {
    const h = { ...pre[1], version, height };
    assert.equal(isProofFault(h, 'bad-block'), true);
    assert.throws(() => checkVersion(atS, h), (e: unknown) => e instanceof ConsensusError && (e.code === 'bad-version' || e.code === 'bad-chain-id'));
  }
});

test('isProofFault: bad-block at any version, bad-auxpow and bad-pow only with the proof bit', () => {
  const codes = ['bad-version', 'late-legacy-block', 'bad-chain-id', 'bad-nonce', 'bad-auxpow', 'bad-block', 'bad-pow', 'bad-difficulty',
    'time-over-u32', 'nonce-over-u32', 'no-parent', 'bad-height', 'bad-prev', 'time-too-old', 'time-too-new', 'bad-header', 'bad-txroot', ''];
  for (const version of [1, soloVersion(atS), auxVersion(atS), 0x101]) {
    for (const code of codes) {
      const want = code === 'bad-block' || ((version & 0x100) !== 0 && (code === 'bad-auxpow' || code === 'bad-pow'));
      assert.equal(isProofFault(header3({ version }), code), want, `${version} ${code}`);
    }
  }
});

test('isProofFault on the codes the rule really gives', () => {
  const codeFrom = (f: () => void): string => {
    try {
      f();
    } catch (e) {
      if (e instanceof ConsensusError) return e.code;
    }
    return 'ok';
  };
  // A block mined alone with a proof handed in: bad-block, a fault of the proof.
  const withProof = codeFrom(() => validateHeader(atS, solo, ctx3(solo), good.proof));
  assert.equal(withProof, 'bad-block');
  assert.equal(isProofFault(solo, withProof), true);
  // The same below the switch height, for a version 1 block.
  const old = pre[2];
  const oldWithProof = codeFrom(() => validateHeader(atS, old, ctxAt(pre, 2), good.proof));
  assert.equal(oldWithProof, 'bad-block');
  assert.equal(isProofFault(old, oldWithProof), true);
  // A block mined alone whose work misses: bad-pow, a fault of the block id.
  const weak = soloBetween(solo, atS.minDifficulty, solo.difficulty);
  const weakCode = codeFrom(() => validateHeader(atS, weak, ctx3(weak)));
  assert.equal(weakCode, 'bad-pow');
  assert.equal(isProofFault(weak, weakCode), false);
  // A merge mined header with nonce 1: bad-nonce, a fault of the block id.
  const n1 = aux3({ nonce: 1n });
  const nonceCode = codeFrom(() => validateHeader(atS, n1.h, ctx3(n1.h), n1.proof));
  assert.equal(nonceCode, 'bad-nonce');
  assert.equal(isProofFault(n1.h, nonceCode), false);
  // A merge mined header with a weak parent: bad-pow, a fault of the proof.
  const weakParent = buildAuxProof(atS, blockId(good.h), atS.minDifficulty, { miss: good.h.difficulty });
  const parentCode = codeFrom(() => validateHeader(atS, good.h, ctx3(good.h), weakParent));
  assert.equal(parentCode, 'bad-pow');
  assert.equal(isProofFault(good.h, parentCode), true);
});

test('workOk passes through errors that are not rule faults', () => {
  // A field the work header cannot write is a rule fault (bad-encoding), so the answer is false.
  assert.equal(workOk(atS, { ...solo, timestamp: 2 ** 32 }), false);
  // A field that is not bytes at all is a fault of the caller. It passes through.
  assert.throws(() => workOk(atS, { ...solo, prevId: undefined as unknown as Bytes }), (e: unknown) => e instanceof TypeError);
});

test('the proof builder is imported by test files only', () => {
  const src = join(fileURLToPath(new URL('.', import.meta.url)), '..');
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (!name.endsWith('.ts') || name.endsWith('.test.ts') || name === 'testkit.ts') continue;
      const rel = relative(src, path).split(sep).join('/');
      if (rel.startsWith('core/testing/')) continue;
      if (/auxbuild/.test(readFileSync(path, 'utf8'))) offenders.push(rel);
    }
  };
  walk(src);
  assert.deepEqual(offenders, []);
});
