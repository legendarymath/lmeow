// Demonstration tests for docs/reviews/core-review.md.
// Tests named "FINDING" pass today while asserting the behaviour the review calls wrong.
// Tests named "CHECKED" pass today and record an attack that the code stops.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getParams } from './params.ts';
import type { Params } from './params.ts';
import { nextDifficulty, medianTimePast } from './difficulty.ts';
import { validateBlockBody, validateHeader } from './consensus.ts';
import { applyBlock, checkTxStateless } from './state.ts';
import { blockId, parseBlock, serializeBlock, serializeHeader } from './block.ts';
import { parseCert, parseCheckpoint, serializeCert, serializeCheckpoint, signCert, signCheckpoint, verifyCheckpoint } from './checkpoint.ts';
import { devSecretKeys, founderKeys, genesisBlock, genesisState } from './genesis.ts';
import { encodeAddress } from './address.ts';
import { keyFromSeed, sign, verify, walletKeyFromSeed } from './keys.ts';
import { parseTx, serializeTx, signReserveRelease, signTransfer, txId } from './tx.ts';
import { merkleRoot, sha3, tagged } from './hash.ts';
import { maxSupply } from './reward.ts';
import { toHex, utf8 } from './bytes.ts';
import { ConsensusError } from './errors.ts';
import type { Account, BlockHeader, Bytes, StateReader, Tx } from './types.ts';

const regtest = getParams('regtest');
const testnet = getParams('testnet');
const main = getParams('main');

function header(p: Params, height: number, timestamp: number, difficulty: bigint, prev?: BlockHeader): BlockHeader {
  return {
    version: 1,
    height,
    prevId: prev ? blockId(prev) : new Uint8Array(32),
    txRoot: new Uint8Array(32),
    timestamp,
    difficulty,
    miner: new Uint8Array(32).fill(0x77),
    extra: new Uint8Array(32),
    nonce: 0n,
  };
}

function chainFromTimes(p: Params, times: number[], d: bigint): BlockHeader[] {
  const out: BlockHeader[] = [];
  times.forEach((t, i) => out.push(header(p, i, t, d, out[i - 1])));
  return out;
}

// Dogecoin's own reading of the time: the last stamp minus the one before it, which may be negative.
// rattle/RULES.md Part E, last paragraph. This chain reads the time against the highest stamp seen.
function dogecoinOwnReading(p: Params, prev: BlockHeader[]): bigint {
  if (prev.length < 2) return prev.length === 0 ? p.genesisDifficulty : prev[0].difficulty;
  const T = BigInt(p.targetBlockTime);
  const last = prev[prev.length - 1];
  const time = BigInt(last.timestamp - prev[prev.length - 2].timestamp);
  let m = time >= T ? T + (time - T) / 8n : T - (T - time) / 8n;
  if (m < 0n) m = 0n;
  const lo = T - T / 4n;
  const hi = T + T / 2n;
  m = m < lo ? lo : m > hi ? hi : m;
  const next = (last.difficulty * T) / m;
  return next < p.minDifficulty ? p.minDifficulty : next;
}

// A short form of the lead's simulation (scratchpad diff_lie.ts): main settings, constant hash rate,
// expected block times without luck. A share of the blocks is found by a liar who stamps by one
// trick. Every stamp is clamped to what a node accepts: above the median of the last 11 and at
// most futureTimeLimit ahead of the real clock. Returns the average real seconds per block over
// the last two thirds.
type Trick = (k: number, now: number, mtp: number, lastTs: number) => number;
const TRICKS: Record<string, Trick> = {
  'ahead, then as low as allowed': (k, now, mtp) => (k % 2 === 0 ? now + main.futureTimeLimit : mtp + 1),
  'two ahead steps, then low': (k, now, mtp, lastTs) => (k % 3 === 2 ? mtp + 1 : Math.min(now + main.futureTimeLimit, lastTs + 300)),
  'always ahead': (_k, now) => now + main.futureTimeLimit,
  'always as low as allowed': (_k, _now, mtp) => mtp + 1,
};

function lyingRun(rule: (p: Params, prev: BlockHeader[]) => bigint, trick: Trick, share: number, blocks: number): number {
  const p: Params = { ...main, genesisDifficulty: 72_000_000_000n };
  const hash = 1.2e9;
  let seed = 12345;
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 4294967296;
  };
  let now = 0;
  let k = 0;
  const hs: BlockHeader[] = [header(p, 0, 0, p.genesisDifficulty)];
  let startNow = 0;
  const start = Math.floor(blocks / 3);
  for (let b = 1; b <= blocks; b++) {
    const prev = hs.slice(-91);
    const d = rule(p, prev);
    now += Number(d) / hash;
    // The difficulty can run away when most of the power stamps low. The chain then stalls.
    if (now > blocks * 3600) return Infinity;
    const mtp = medianTimePast(p, prev);
    const lastTs = prev[prev.length - 1].timestamp;
    const wanted = rnd() < share ? trick(k++, now, mtp, lastTs) : now;
    const ts = Math.round(Math.max(mtp + 1, Math.min(now + p.futureTimeLimit, wanted)));
    hs.push(header(p, b, ts, d));
    if (hs.length > 200) hs.shift();
    if (b === start) startNow = now;
  }
  return (now - startNow) / (blocks - start);
}

const LIE_BLOCKS = 9000;

test('CHECKED M1 (Dogecoin rule): lying timestamps do not pay under the rule as written', () => {
  const lines: string[] = [];
  for (const share of [1, 0.9, 0.5, 0.3]) {
    for (const [name, trick] of Object.entries(TRICKS)) {
      const avg = lyingRun(nextDifficulty, trick, share, LIE_BLOCKS);
      lines.push(`${share * 100}% ${name}: ${avg === Infinity ? 'stalls' : avg.toFixed(1) + ' s'}`);
      assert.ok(avg >= 50, `rule as written, liar ${share * 100}%, ${name}: average block ${avg.toFixed(1)} s`);
    }
  }
  console.log('rule as written: ' + lines.join(' | '));
});

test('FINDING M1 (Dogecoin rule): the same tricks pay under Dogecoin\'s own reading of the time, which is why step 3 differs', () => {
  const lines: string[] = [];
  const worst: Record<string, number> = {};
  for (const share of [1, 0.9, 0.5, 0.3]) {
    let best = 60;
    for (const [name, trick] of Object.entries(TRICKS)) {
      const avg = lyingRun(dogecoinOwnReading, trick, share, LIE_BLOCKS);
      lines.push(`${share * 100}% ${name}: ${avg === Infinity ? 'stalls' : avg.toFixed(1) + ' s'}`);
      best = Math.min(best, avg);
    }
    worst[share] = best;
  }
  console.log("Dogecoin's own reading: " + lines.join(' | '));
  assert.ok(worst[1] < 30, `all of the power: ${worst[1].toFixed(1)} s`);
  assert.ok(worst[0.5] < 45, `half of the power: ${worst[0.5].toFixed(1)} s`);
  assert.ok(worst[0.3] < 50, `30% of the power: ${worst[0.3].toFixed(1)} s`);
  // The two readings agree on honest stamps.
  const honest = chainFromTimes(main, Array.from({ length: 120 }, (_, i) => 1_000_000 + i * 61), 72_000_000_000n);
  assert.equal(nextDifficulty(main, honest), dogecoinOwnReading(main, honest));
});

test('FINDING L1: median time past on an even count picks the upper middle value, SPEC.md does not say which', () => {
  const p = regtest;
  // Genesis plus 9 blocks: 10 headers, so the "median of the previous 11" has an even count.
  const prev = chainFromTimes(p, [100, 101, 102, 103, 104, 105, 106, 107, 108, 109], p.genesisDifficulty);
  assert.equal(medianTimePast(p, prev), 105);
  // Timestamp 105 is above the lower middle (104) and above the mean of the middle pair (104.5),
  // so an implementation using either reading accepts it. This code refuses it.
  const h = header(p, 10, 105, nextDifficulty(p, prev), prev[prev.length - 1]);
  assert.throws(
    () => validateHeader(p, h, { prevHeaders: prev, now: 200 }),
    (e: unknown) => e instanceof ConsensusError && e.code === 'time-too-old',
  );
});

test('FIXED L2: the checkpoint signature covers keySerial, so a relabelled serial no longer verifies', () => {
  const p = regtest;
  const master = keyFromSeed(tagged('LMEOW-DEV-master', utf8(p.magic)));
  const k = keyFromSeed(new Uint8Array(32).fill(9));
  const cert1 = signCert(p, master.secretKey, 1, k.publicKey, 1);
  const cert7 = signCert(p, master.secretKey, 7, k.publicKey, 1);
  const cp = signCheckpoint(p, k.secretKey, 1, 50, new Uint8Array(32).fill(3));
  const relabelled = { ...cp, keySerial: 7 };
  assert.ok(verifyCheckpoint(p, cp, cert1));
  assert.ok(!verifyCheckpoint(p, relabelled, cert7));
});

test('FINDING L3: transfers to the reserve and blocks mined to the reserve are refused, SPEC.md has no such rule', () => {
  const p = regtest;
  const alice = walletKeyFromSeed(new Uint8Array(32).fill(1));
  const tx = signTransfer(p, alice, { nonce: 0, to: founderKeys(p).reserveAddress, amount: 1n, fee: 0n });
  assert.throws(() => checkTxStateless(p, tx), (e: unknown) => e instanceof ConsensusError && e.code === 'to-reserve');
});

test('FINDING L4: anyone can rebuild the testnet reserve and master secret keys from public text', () => {
  const p = testnet;
  // Only the formula from CORE_API.md and the network magic. No access to keys-dev/.
  // Format 2: the reserve owns coins, so its dev seed gives a wallet key with both halves.
  const reserve = walletKeyFromSeed(tagged('LMEOW-DEV-reserve', utf8(p.magic)));
  const master = keyFromSeed(tagged('LMEOW-DEV-master', utf8(p.magic)));
  assert.equal(toHex(reserve.address), toHex(founderKeys(p).reserveAddress));
  assert.equal(toHex(master.publicKey), toHex(founderKeys(p).masterPubKey));
  const thief = new Uint8Array(32).fill(0x66);
  const release = signReserveRelease(p, reserve, {
    nonce: 0,
    to: thief,
    amount: p.premine,
    burnId: new Uint8Array(64).fill(1),
    burnTickets: p.premine / p.pawsPerTicketUnit,
  });
  checkTxStateless(p, release);
  const forgedCertKey = keyFromSeed(new Uint8Array(32).fill(0x66));
  const cert = signCert(p, master.secretKey, 99, forgedCertKey.publicKey, 1);
  const cp = signCheckpoint(p, forgedCertKey.secretKey, 99, 10, new Uint8Array(32).fill(0xee));
  assert.ok(verifyCheckpoint(p, cp, cert));
});

test('FINDING L5: a first block stamped 0 makes block 2 fall by the most one block allows, a third of genesis', () => {
  // The review found main with genesisTimestamp 0. Main gets its real values from another patch,
  // so this test builds its own main settings: timestamp 0, a fixed difficulty, and stand-in
  // founder settings from the regtest dev keys so that a first block can be made.
  const dev = devSecretKeys(regtest);
  const p: Params = {
    ...main,
    genesisTimestamp: 0,
    genesisDifficulty: 72_000_000_000n,
    masterPubKeyHex: toHex(dev.master.publicKey),
    reserveAddress: encodeAddress(main, dev.reserve.address),
  };
  const g = genesisBlock(p).header;
  const b1 = header(p, 1, 1_797_552_000, p.genesisDifficulty, g);
  assert.equal(g.timestamp, 0);
  assert.equal(nextDifficulty(p, [g, b1]), 48_000_000_000n);
});

test('CHECKED: a merkle duplicate body has the same txRoot but validateBlockBody refuses it as a duplicate', () => {
  const p = regtest;
  const alice = walletKeyFromSeed(new Uint8Array(32).fill(1));
  const txs = [0, 1, 2].map((n) => signTransfer(p, alice, { nonce: n, to: new Uint8Array(32).fill(2), amount: 1n, fee: 0n }));
  const ids = txs.map(txId);
  assert.equal(toHex(merkleRoot(ids)), toHex(merkleRoot([...ids, ids[2]])));
  const h = { ...genesisBlock(p).header, height: 1, txRoot: merkleRoot(ids) };
  validateBlockBody(p, { header: h, txs });
  assert.throws(
    () => validateBlockBody(p, { header: h, txs: [...txs, txs[2]] }),
    (e: unknown) => e instanceof ConsensusError && e.code === 'duplicate-tx',
  );
});

test('CHECKED: ML-DSA signatures from noble are not malleable by single byte edits', () => {
  const k = keyFromSeed(new Uint8Array(32).fill(7));
  const m = sha3(new Uint8Array([1, 2, 3]));
  const s = sign(m, k.secretKey);
  assert.ok(verify(s, m, k.publicKey));
  for (let pos = 0; pos < s.length; pos += pos >= s.length - 61 ? 1 : 4) {
    const t = s.slice();
    t[pos] ^= pos >= s.length - 61 ? 0x80 : 0x01;
    assert.equal(verify(t, m, k.publicKey), false, `byte ${pos}`);
  }
});

class MemState implements StateReader {
  accounts = new Map<string, Account>();
  burns = new Set<string>();
  keys = new Map<string, Bytes>();
  getAccount(a: Bytes) {
    return this.accounts.get(toHex(a));
  }
  hasBurn(b: Bytes) {
    return this.burns.has(toHex(b));
  }
  getPubKey(a: Bytes) {
    return this.keys.get(toHex(a));
  }
}

test('CHECKED: 4000 random mutations of block, tx, checkpoint and cert bytes only ever throw ConsensusError', () => {
  const p = regtest;
  const reserve = walletKeyFromSeed(tagged('LMEOW-DEV-reserve', utf8(p.magic)));
  const master = keyFromSeed(tagged('LMEOW-DEV-master', utf8(p.magic)));
  const alice = walletKeyFromSeed(new Uint8Array(32).fill(1));
  const txs: Tx[] = [
    signTransfer(p, alice, { nonce: 0, to: new Uint8Array(32).fill(2), amount: 5n, fee: 1n, memo: utf8('hi') }),
    signReserveRelease(p, reserve, { nonce: 0, to: alice.address, amount: 500n, burnId: new Uint8Array(64).fill(4), burnTickets: 10n }),
  ];
  const g = genesisBlock(p).header;
  const blockBytes = serializeBlock({ header: { ...header(p, 1, g.timestamp + 2, p.genesisDifficulty, g), txRoot: merkleRoot(txs.map(txId)) }, txs });
  const cert = signCert(p, master.secretKey, 1, alice.publicKey, 1);
  const samples: [string, Bytes, (b: Bytes) => void][] = [
    ['block', blockBytes, (b) => {
      const blk = parseBlock(b);
      serializeHeader(blk.header);
      validateBlockBody(p, blk);
      const s = new MemState();
      for (const [k, v] of genesisState(p).accounts) s.accounts.set(k, v);
      s.accounts.set(toHex(alice.address), { balance: 100n, nonce: 0 });
      applyBlock(p, blk, s);
    }],
    ['tx', serializeTx(txs[0]), (b) => checkTxStateless(p, parseTx(b))],
    ['cp', serializeCheckpoint(signCheckpoint(p, alice.secretKey, 1, 10, new Uint8Array(32))), (b) => void verifyCheckpoint(p, parseCheckpoint(b), cert)],
    ['cert', serializeCert(cert), (b) => void parseCert(b)],
  ];
  let seed = 12345;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  for (let i = 0; i < 4000; i++) {
    const [name, base, run] = samples[i % samples.length];
    let b = base.slice();
    const kind = rand(4);
    if (kind === 0) b[rand(b.length)] ^= 1 << rand(8);
    else if (kind === 1) b = b.slice(0, rand(b.length));
    else if (kind === 2) {
      const extra = new Uint8Array(rand(9) + 1);
      b = new Uint8Array([...b, ...extra]);
    } else {
      const at = rand(b.length - 4);
      new DataView(b.buffer).setUint32(at, 0xffffffff, true);
    }
    try {
      run(b);
    } catch (e) {
      assert.ok(e instanceof ConsensusError, `${name} mutation ${i} threw ${(e as Error).name}: ${(e as Error).message}`);
    }
  }
});

test('CHECKED: max supply fits in a signed 64 bit integer, so sqlite INTEGER columns cannot overflow', () => {
  const total = maxSupply(main);
  assert.equal(total, 9_189_501_507_858_393_146n);
  assert.ok(total < (1n << 63n));
});
