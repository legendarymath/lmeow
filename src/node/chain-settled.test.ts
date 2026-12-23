// Spec section 6 rule 1, revised 2026-12-19: the rewrite limit counts from the
// highest tip the node has had (highWater), not from the current tip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import {
  blockId,
  devSecretKeys,
  medianTimePast,
  merkleRoot,
  nextDifficulty,
  signCert,
  signCheckpoint,
  toHex,
} from '../core/index.ts';
import type { Block, BlockHeader, Bytes } from '../core/index.ts';
import { ChainState } from './chain.ts';
import type { AcceptResult } from './chain.ts';
import { Clock, addr, extra, grind, openChain, regtest, tempDir } from './testkit.ts';

const L = regtest.maxReorgDepth;
const T = regtest.targetBlockTime;

// Far ahead of every block stamp below, so the future limit never bites.
function farClock(): Clock {
  const c = new Clock();
  c.t = regtest.genesisTimestamp + 10_000_000;
  return c;
}

function checkInvariant(chain: ChainState): void {
  const h = chain.tip().height;
  const hw = chain.highWater();
  assert.ok(h <= hw && hw <= h + L, `invariant broken: tip ${h}, highWater ${hw}`);
}

function feedChecked(chain: ChainState, blocks: Block[]): AcceptResult[] {
  return blocks.map((b) => {
    const r = chain.acceptBlock(b);
    if (r.status === 'accepted') checkInvariant(chain);
    return r;
  });
}

// One block on top of ctx (oldest first). stamp 0 means median time past + 1.
function makeBlock(ctx: BlockHeader[], stamp: number, tag: number): Block {
  const prev = ctx.slice(-91);
  const parent = prev[prev.length - 1];
  const header: BlockHeader = {
    version: 1,
    height: parent.height + 1,
    prevId: blockId(parent),
    txRoot: merkleRoot([]),
    timestamp: Math.max(stamp, medianTimePast(regtest, prev) + 1),
    difficulty: nextDifficulty(regtest, prev),
    miner: addr('settled'),
    extra: extra(tag),
    nonce: 0n,
  };
  return { header: grind(regtest, header), txs: [] };
}

// `count` blocks spaced `step` seconds apart (0 means as fast as allowed).
function grow(ctx: BlockHeader[], count: number, step: number, tag: number): Block[] {
  const c = ctx.slice();
  const out: Block[] = [];
  for (let i = 0; i < count; i++) {
    const b = makeBlock(c, step === 0 ? 0 : c[c.length - 1].timestamp + step, tag);
    out.push(b);
    c.push(b.header);
  }
  return out;
}

// Fast stamped blocks until their work is above `atLeastAbove`.
function fastUntil(ctx: BlockHeader[], atLeastAbove: bigint, tag: number): { blocks: Block[]; work: bigint } {
  const c = ctx.slice();
  const blocks: Block[] = [];
  let work = 0n;
  while (work <= atLeastAbove) {
    const b = makeBlock(c, 0, tag);
    blocks.push(b);
    c.push(b.header);
    work += b.header.difficulty;
  }
  return { blocks, work };
}

function bestHeaders(chain: ChainState, upTo = chain.tip().height): BlockHeader[] {
  const out: BlockHeader[] = [];
  for (let h = 0; h <= upTo; h++) out.push(chain.headerAt(h)!);
  return out;
}

// Work of the best chain blocks above `fork` up to the tip.
function workAbove(chain: ChainState, fork: number): bigint {
  let w = 0n;
  for (let h = fork + 1; h <= chain.tip().height; h++) w += chain.headerAt(h)!.difficulty;
  return w;
}

function events(chain: ChainState, name: string): any[] {
  const seen: any[] = [];
  chain.on(name, (e) => seen.push(e));
  return seen;
}

// The scenario of rattle/findings/c2_two_step.ts: 95 blocks at the target
// spacing, 11 slow blocks at 6x, then step 1: a fork 10 below the tip with
// fewer but heavier fast blocks, which lowers the tip.
function twoStepSetup(dataDir = ':memory:') {
  const clock = farClock();
  const node = openChain(clock, regtest, dataDir);
  const honest = [...grow([node.headerAt(0)!], 95, T, 1)];
  honest.push(...grow([node.headerAt(0)!, ...honest.map((b) => b.header)], 11, 6 * T, 2));
  for (const r of feedChecked(node, honest)) assert.ok(r.status === 'accepted' && r.newTip);
  const H0 = node.tip().height;
  const originalIds = [toHex(blockId(node.headerAt(0)!)), ...honest.map((b) => toHex(blockId(b.header)))];
  const f1 = H0 - L;
  const s1 = fastUntil(bestHeaders(node, f1), workAbove(node, f1), 3);
  const step1 = feedChecked(node, s1.blocks);
  const last = step1[step1.length - 1];
  assert.equal(last.status === 'accepted' && last.newTip && last.reorgDepth, L, 'step 1 switches at depth 10');
  return { clock, node, H0, originalIds };
}

test('C2: a second fork below the earlier tip needs twice the work, the block 12 below the old tip stays', () => {
  const { node, H0, originalIds } = twoStepSetup();
  const H1 = node.tip().height;
  assert.ok(H1 < H0, 'step 1 lowered the tip');
  assert.equal(node.highWater(), H0);

  const f2 = H1 - L;
  assert.ok(H0 - f2 > L);
  const s2 = fastUntil(bestHeaders(node, f2), workAbove(node, f2), 4);
  assert.ok(s2.work < 2n * workAbove(node, f2), 'the branch has more work but less than twice');
  const refused = events(node, 'reorg-refused');
  const tipBefore = toHex(node.tip().id);
  const r = feedChecked(node, s2.blocks);
  // A far fork short of twice the work is weighed and not stored (node review M3).
  assert.ok(r.every((x) => x.status === 'weighed'));
  assert.ok(s2.blocks.every((b) => !node.hasBlock(blockId(b.header))));
  assert.ok(refused.length > 0);
  const ev = refused[refused.length - 1];
  assert.equal(ev.reason, 'rewrite-limit');
  assert.equal(ev.depth, H1 - f2);
  assert.equal(ev.settledDepth, H0 - f2);
  assert.equal(toHex(node.tip().id), tipBefore);
  // The original block 12 below the original tip is still on the best chain.
  assert.equal(toHex(blockId(node.headerAt(H0 - 12)!)), originalIds[H0 - 12]);
  assert.equal(node.highWater(), H0);
  node.close();
});

test('C2: the same second branch with twice the replaced work switches and resets highWater to the new tip', () => {
  const { node, H0 } = twoStepSetup();
  const H1 = node.tip().height;
  const f2 = H1 - L;
  const replaced = workAbove(node, f2);
  const s2 = fastUntil(bestHeaders(node, f2), 2n * replaced - 1n, 5);
  assert.ok(s2.work >= 2n * replaced);
  const reorgs = events(node, 'reorg');
  const r = feedChecked(node, s2.blocks);
  const last = r[r.length - 1];
  assert.ok(last.status === 'accepted' && last.newTip);
  assert.equal(reorgs.length, 1);
  assert.equal(reorgs[0].depth, H1 - f2);
  assert.equal(node.tip().height, f2 + s2.blocks.length);
  assert.equal(node.highWater(), node.tip().height);
  assert.ok(H0 - f2 > L);
  node.close();
});

test('no lasting strictness: after a deep switch to a shorter chain with twice the work, plain most work reorgs of 3 against 2 and of 10 deep switch', () => {
  const clock = farClock();
  const node = openChain(clock);
  const prefix = grow([node.headerAt(0)!], 20, T, 1);
  feedChecked(node, prefix);
  const base = bestHeaders(node);
  // A tall cheap chain at 6x the target spacing.
  const cheap = grow(base, 40, 6 * T, 2);
  feedChecked(node, cheap);
  assert.equal(node.tip().height, 60);
  assert.equal(node.highWater(), 60);
  // The real chain: shorter, at least twice the work of the cheap blocks.
  const replaced = workAbove(node, 20);
  const real = fastUntil(base, 2n * replaced - 1n, 3);
  assert.ok(real.blocks.length < 40, `real chain has ${real.blocks.length} blocks`);
  const r = feedChecked(node, real.blocks);
  const last = r[r.length - 1];
  assert.ok(last.status === 'accepted' && last.newTip);
  const tip = node.tip().height;
  assert.equal(tip, 20 + real.blocks.length);
  assert.ok(60 - 20 > L);
  assert.equal(node.highWater(), tip, 'the deep switch reset highWater');
  // Without the reset the old height 60 would make the forks below count as deeper than 10.
  assert.ok(60 - (tip + 2) > L, `tip ${tip} is far enough below 60 for this test to mean something`);

  // 3 blocks against 2 by plain most work.
  const own = grow(bestHeaders(node), 2, T, 4);
  feedChecked(node, own);
  const other = grow(bestHeaders(node, tip), 3, T, 5);
  const ro = feedChecked(node, other);
  const lo = ro[ro.length - 1];
  assert.equal(lo.status === 'accepted' && lo.newTip && lo.reorgDepth, 2);
  assert.equal(toHex(node.tip().id), toHex(blockId(other[2].header)));

  // A plain most work reorg 10 deep: 11 blocks against 10, under twice the work.
  feedChecked(node, grow(bestHeaders(node), 10, T, 6));
  const fork = node.tip().height - L;
  const replaced10 = workAbove(node, fork);
  const deep = grow(bestHeaders(node, fork), 11, T, 7);
  let deepWork = 0n;
  for (const b of deep) deepWork += b.header.difficulty;
  assert.ok(deepWork > replaced10 && deepWork < 2n * replaced10);
  const rd = feedChecked(node, deep);
  const ld = rd[rd.length - 1];
  assert.equal(ld.status === 'accepted' && ld.newTip && ld.reorgDepth, L);
  assert.equal(toHex(node.tip().id), toHex(blockId(deep[10].header)));
  node.close();
});

test('after a shallow switch that lowered the tip, extensions are accepted, and above the old highest height a 10 deep most work reorg switches again', () => {
  const { node, H0 } = twoStepSetup();
  const H1 = node.tip().height;
  assert.equal(node.highWater(), H0);
  // Plain extensions, one at a time, up to two above the old highest height.
  for (let h = H1 + 1; h <= H0 + 2; h++) {
    const [b] = grow(bestHeaders(node), 1, T, 8);
    const r = feedChecked(node, [b])[0];
    assert.ok(r.status === 'accepted' && r.newTip && r.reorgDepth === 0, `extension to ${h}`);
    assert.equal(node.highWater(), Math.max(H0, h));
  }
  assert.equal(node.tip().height, H0 + 2);
  const fork = node.tip().height - L;
  const replaced = workAbove(node, fork);
  const branch = fastUntil(bestHeaders(node, fork), replaced, 9);
  assert.ok(branch.work < 2n * replaced, 'plain most work, under twice');
  const r = feedChecked(node, branch.blocks);
  const last = r[r.length - 1];
  assert.equal(last.status === 'accepted' && last.newTip && last.reorgDepth, L);
  assert.equal(toHex(node.tip().id), toHex(blockId(branch.blocks[branch.blocks.length - 1].header)));
  node.close();
});

function setMeta(dir: string, value: string | null): void {
  const db = new DatabaseSync(join(dir, 'chain.sqlite'));
  if (value === null) db.prepare('DELETE FROM meta WHERE k = ?').run('highWater');
  else db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run('highWater', value);
  db.close();
}

function getMeta(dir: string): string | undefined {
  const db = new DatabaseSync(join(dir, 'chain.sqlite'));
  const row = db.prepare('SELECT v FROM meta WHERE k = ?').get('highWater');
  db.close();
  return row ? String(row.v) : undefined;
}

test('highWater survives a restart, and the open clamps a missing key and a value that is too high', () => {
  const tmp = tempDir();
  try {
    const { clock, node, H0 } = twoStepSetup(tmp.dir);
    const H1 = node.tip().height;
    const tipId = toHex(node.tip().id);
    node.close();
    assert.equal(getMeta(tmp.dir), String(H0));

    let again = openChain(clock, regtest, tmp.dir);
    assert.equal(toHex(again.tip().id), tipId);
    assert.equal(again.highWater(), H0);
    checkInvariant(again);
    // The second step is still refused after the restart.
    const f2 = H1 - L;
    const s2 = fastUntil(bestHeaders(again, f2), workAbove(again, f2), 4);
    const refused = events(again, 'reorg-refused');
    feedChecked(again, s2.blocks);
    assert.equal(toHex(again.tip().id), tipId);
    assert.equal(refused[refused.length - 1].reason, 'rewrite-limit');
    again.close();

    setMeta(tmp.dir, null);
    again = openChain(clock, regtest, tmp.dir);
    assert.equal(again.highWater(), H1, 'a missing key means the tip height');
    again.close();
    assert.equal(getMeta(tmp.dir), String(H1));

    setMeta(tmp.dir, String(H1 + 500));
    again = openChain(clock, regtest, tmp.dir);
    assert.equal(again.highWater(), H1 + L, 'a value too high is clamped to tip + maxReorgDepth');
    again.close();

    setMeta(tmp.dir, String(3));
    again = openChain(clock, regtest, tmp.dir);
    assert.equal(again.highWater(), H1, 'a value below the tip is raised to the tip');
    again.close();
  } finally {
    tmp.remove();
  }
});

test('a checkpoint step back counted from highWater: at most 10 undone steps back, more raises the alarm', () => {
  const dev = devSecretKeys(regtest);
  const cert = signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0);
  const sign = (height: number, id: Bytes) => signCheckpoint(regtest, dev.checkpoint.secretKey, 1, height, id);

  // 10 counted from highWater: steps back.
  {
    const { node, H0 } = twoStepSetup();
    assert.equal(node.addCert(cert), 'accepted');
    const h = H0 - L + 1;
    assert.equal(node.addCheckpoint(sign(h, randomBytes(32))), 'pending');
    assert.equal(node.tip().height, h - 1);
    assert.equal(node.alarm(), null);
    checkInvariant(node);
    node.close();
  }
  // 11 counted from highWater (only 8 from the current tip): alarm, tip stays.
  {
    const { node, H0 } = twoStepSetup();
    assert.equal(node.addCert(cert), 'accepted');
    const h = H0 - L;
    const tipBefore = toHex(node.tip().id);
    assert.ok(node.tip().height - (h - 1) <= L, 'counted from the current tip it would be allowed');
    const refused = events(node, 'reorg-refused');
    assert.equal(node.addCheckpoint(sign(h, randomBytes(32))), 'alarm');
    assert.equal(toHex(node.tip().id), tipBefore);
    assert.equal(node.alarmHeight(), h);
    assert.equal(refused[refused.length - 1].reason, 'rewrite-limit');
    assert.equal(refused[refused.length - 1].settledDepth, L + 1);
    checkInvariant(node);
    node.close();
  }
});
