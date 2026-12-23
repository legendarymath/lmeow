// The owner's story on main: one 1.2 GH/s machine at difficulty 72,000,000,000, a big machine
// joins for three hours and leaves. How slow are the blocks afterwards, and for how long.
// Main's timing settings with a fixed first difficulty, so the real launch values do not move it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getParams } from './params.ts';
import type { Params } from './params.ts';
import { medianTimePast, nextDifficulty } from './difficulty.ts';
import type { BlockHeader } from './types.ts';

const D0 = 72_000_000_000n;
const OURS = 1.2e9;
const p: Params = { ...getParams('main'), genesisDifficulty: D0, minDifficulty: 1_000_000n };

function header(timestamp: number, difficulty: bigint): BlockHeader {
  const z = new Uint8Array(32);
  return { version: 1, height: 0, prevId: z, txRoot: z, timestamp, difficulty, miner: z, extra: z, nonce: 0n };
}

function generator(seed: number) {
  let s = seed >>> 0;
  return (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Story {
  leaveMultiple: number; // difficulty of the first block after the big machine left, over 72 billion
  firstBlock: number; // seconds of that block on 1.2 GH/s
  slowBlocks: number; // blocks over 2 minutes from leaving until blocks are expected at 67 s or less
  worst: number; // seconds of the slowest of them
  underTwoMinutes: number; // seconds from leaving to the end of the last of those slow blocks
  inBand: number; // seconds from leaving until a block is expected to take 67 s or less
  blocksWhileIn: number;
}

// join: hash rate of the machine that joins. lowStamps: it stamps every block it finds as low
// as a node accepts (median of the last 11 plus 1). luck: null for expected block times.
function story(join: number, seconds: number, lowStamps: boolean, luck: (() => number) | null): Story {
  const hs: BlockHeader[] = [header(1_000_000, D0)];
  let now = 1_000_000;
  for (let i = 0; i < 100; i++) {
    now += 60;
    hs.push(header(now, D0));
  }
  const joinedAt = now;
  let acc = 0;
  let blocksWhileIn = 0;
  const add = (hash: number, liar: boolean) => {
    const prev = hs.slice(-91);
    const d = nextDifficulty(p, prev);
    const expected = Number(d) / hash;
    const took = luck ? -Math.log(1 - luck()) * expected : expected;
    now += took;
    const mtp = medianTimePast(p, prev);
    const ts = Math.round(Math.max(mtp + 1, liar ? mtp + 1 : now));
    hs.push(header(ts, d));
    if (hs.length > 200) hs.shift();
    return took;
  };
  while (now - joinedAt < seconds) {
    const share = join / (join + OURS);
    let bigFound: boolean;
    if (luck) bigFound = luck() < share;
    else {
      acc += share;
      bigFound = acc >= 1;
      if (bigFound) acc -= 1;
    }
    add(join + OURS, lowStamps && bigFound);
    blocksWhileIn++;
  }
  const leftAt = now;
  const first = nextDifficulty(p, hs.slice(-91));
  let slowBlocks = 0;
  let worst = 0;
  let firstBlock = 0;
  let underTwoMinutes = 0;
  let inBand = -1;
  // Until a block is expected to take 67 s or less again. Slow blocks after that are luck.
  for (let b = 0; inBand < 0; b++) {
    if (Number(nextDifficulty(p, hs.slice(-91))) / OURS <= 67) {
      inBand = now - leftAt;
      break;
    }
    const took = add(OURS, false);
    if (b === 0) firstBlock = took;
    if (took > 120) {
      slowBlocks++;
      worst = Math.max(worst, took);
      underTwoMinutes = now - leftAt;
    }
  }
  return { leaveMultiple: Number(first) / Number(D0), firstBlock, slowBlocks, worst, underTwoMinutes, inBand, blocksWhileIn };
}

function show(name: string, s: Story): string {
  const h = (x: number) => (x / 3600).toFixed(2) + ' h';
  return `${name}: ${s.blocksWhileIn} blocks while in, difficulty when it left ${s.leaveMultiple.toFixed(2)} x 72e9, first block after ${s.firstBlock.toFixed(0)} s, ` +
    `${s.slowBlocks} blocks over 2 min before normal, worst ${s.worst.toFixed(0)} s, last slow block over ${h(s.underTwoMinutes)} after leaving, expected 67 s or less after ${h(s.inBand)}`;
}

const THREE_HOURS = 3 * 3600;

test('owner story: a 17 GH/s machine for three hours, honest stamps', () => {
  const s = story(17e9, THREE_HOURS, false, null);
  console.log(show('17 GH/s, expected times', s));
  console.log(show('17 GH/s, with luck (seed 1)', story(17e9, THREE_HOURS, false, generator(1))));
  // At the end the difficulty follows the hash rate, 18.2 / 1.2 of the start, within the band of 53 to 67 s.
  assert.ok(s.leaveMultiple > 13 && s.leaveMultiple < 17.5, `multiple ${s.leaveMultiple}`);
  // Each slow block lowers the difficulty by a third, so ln(15.2) / ln(1.5) is about 6.7 slow blocks.
  assert.ok(s.slowBlocks >= 5 && s.slowBlocks <= 8, `slow blocks ${s.slowBlocks}`);
});

test('owner story: a 200 GH/s machine for three hours, honest stamps', () => {
  const s = story(200e9, THREE_HOURS, false, null);
  console.log(show('200 GH/s, expected times', s));
  console.log(show('200 GH/s, with luck (seed 1)', story(200e9, THREE_HOURS, false, generator(1))));
  assert.ok(s.leaveMultiple > 140 && s.leaveMultiple < 190, `multiple ${s.leaveMultiple}`);
  assert.ok(s.slowBlocks >= 11 && s.slowBlocks <= 14, `slow blocks ${s.slowBlocks}`);
});

// Not a gain for anyone. A miner with most of the power who stamps every block as low as a node
// accepts makes every block read 1 second, so the difficulty climbs by 60/53, about 13%, a block
// for as long as they go on mining. Their own blocks get slower too. When they leave, the small
// miner that stays faces that difficulty and the chain waits for it. RULES.md Part E says no
// proof covers the long run. This test pins the size of the damage.
test('STALL, not a gain: a 200 GH/s miner who stamps as low as allowed for three hours lifts the difficulty about 13% a block', () => {
  const low = story(200e9, THREE_HOURS, true, null);
  const honest = story(200e9, THREE_HOURS, false, null);
  console.log(show('200 GH/s stamping low, expected times', low));
  console.log(show('200 GH/s honest, expected times', honest));
  assert.ok(low.leaveMultiple > 10 * honest.leaveMultiple, `low ${low.leaveMultiple} honest ${honest.leaveMultiple}`);
  assert.ok(low.firstBlock > 24 * 3600, `first block ${low.firstBlock} s`);
  // One climbing step is the most one block allows, 60/53.
  const hs = [header(1000, D0), header(1001, D0)];
  assert.equal(nextDifficulty(p, hs), (D0 * 60n) / 53n);
});
