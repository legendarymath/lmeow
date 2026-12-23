// Fifth review of the far fork work (2026-12-20, late night). Scope: the fix of
// model finding F1 (tipEpoch, Probe.seen and Probe.first, lead, settle, and the
// new farWork branch). Each FINDING test passes while its defect exists; the
// comment above it says what the right behaviour would be. The other tests pin
// down what was checked and found right. Report: docs/reviews/node-gaps-review-5.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockId, serializeBlock } from '../core/index.ts';
import type { Block } from '../core/index.ts';
import { ChainState } from './chain.ts';
import type { AcceptResult, ForkSlot } from './chain.ts';
import { Clock, addr, feed, mine, openChain, regtest } from './testkit.ts';

// Mines `count` blocks on a fresh chain that first takes `prefix`.
function branch(clock: Clock, prefix: Block[], name: string, count: number, tag: number): Block[] {
  const c = openChain(clock);
  try {
    const r = feed(c, prefix);
    assert.ok(r.every((x) => x.status === 'accepted'), 'set up: prefix accepted');
    return mine(c, clock, addr(name), count, tag);
  } finally {
    c.close();
  }
}

// What the tests read from inside a probe. Only for checks, never to change it.
interface ProbeView {
  dead: boolean;
  count: number;
  firstHeight: number;
  gain: bigint;
  anchorId: Uint8Array;
}
const view = (s: ForkSlot): ProbeView | null => s.probe as unknown as ProbeView | null;
const probeBlocks = (a: ChainState): number => (a as unknown as { probeBlocks: number }).probeBlocks;
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

// Main chain `own` of 40 blocks. g: 22 blocks on block 29 (heights 30 to 51),
// exactly twice the 11 blocks it replaces, so it is weighed in ids and fetched
// again. x: 4 blocks on g45 (heights 46 to 49). z: one block on x47 (a step
// back over x48). y: 30 blocks on block 10 (heights 11 to 40), a far fork far
// short of the work it needs. The node keeps far fork bodies up to five blocks
// and holds the ids of at most `cap` weighed blocks over all forks.
function scene(cap: number) {
  const clock = new Clock();
  const own = branch(clock, [], 'a', 40, 1);
  const prefix = own.slice(0, 29);
  const g = branch(clock, prefix, 'g', 22, 2);
  const g45 = g.slice(0, 16);
  assert.equal(g45[15].header.height, 45);
  const x = branch(clock, [...prefix, ...g45], 'x', 4, 3);
  const z = branch(clock, [...prefix, ...g45, x[0], x[1]], 'z', 1, 4)[0];
  const y = branch(clock, own.slice(0, 10), 'y', 30, 5);
  const size = Math.max(...[...g, ...x, z, ...y].map((b) => serializeBlock(b).length));
  const a = ChainState.open({ params: regtest, dataDir: ':memory:', now: clock.now, farFork: { bodyBytes: 5 * size, blocks: cap } });
  assert.ok(feed(a, own).every((r) => r.status === 'accepted'));
  return { a, own, g, x, z, y };
}

// Slot t shows all of g, is asked to send it again, and does. The node adopts
// g at g51 and the high water mark falls to 51. Blocks on g45 or above are then
// a near fork. `before` runs before t shows g, `between` after the weighing
// and before the refetch. Blocks of g sent in `between` are stored, because
// the node lists them as admitted, so a slot that is to weigh blocks of g
// does it in `before`.
function adoptG(a: ChainState, g: Block[], before: () => void, between: () => void = () => {}): void {
  const t: ForkSlot = { probe: null };
  before();
  const held = probeBlocks(a);
  const rs = g.map((b) => a.acceptBlock(b, { slot: t }));
  const last = rs[rs.length - 1];
  assert.ok(last.status === 'weighed' && last.refetchFrom === 30, JSON.stringify(last));
  assert.equal(probeBlocks(a), held, 'set up: the weighed fork of t gave its room back');
  between();
  let r: AcceptResult = { status: 'known' };
  for (const b of g) r = a.acceptBlock(b, { slot: t });
  assert.ok(r.status === 'accepted' && r.newTip, `set up: g adopted: ${JSON.stringify(r)}`);
  assert.equal(a.tip().height, 51);
  assert.equal(a.highWater(), 51);
}

// Finding 1. A retired fork (fork-too-long) whose fork stops being far without
// the best chain taking its first block stays retired. Slot p starts a far fork
// with x46 on g45 while g is being fetched again. A third fork y pushes the
// node over its limit and p's fork, the lightest per block (a tie, and p is the
// oldest), is retired. Then g is adopted: g45 is 6 blocks below the top, so x
// is a near fork. A live probe in p's place would store x47 at once (review 4
// finding 1, the FIXED test there). The retired one answers fork-too-long for
// x47 and every later block of x, after a full check each, and farWork says
// true for them. settle ends a retired probe only when the best chain holds its
// first block. Right behaviour: a retired fork that is no longer far is ended
// (or judged by weigh's far test before the dead answer), so x47 is kept as an
// orphan, p's sync walks back to g45 and x is stored like any near branch; and
// farWork(x47, p) is false.
// FIXED on 2026-12-20: settle now ends a retired fork that is no longer a far
// one (over in chain.ts). The test below was turned around.
test('FIXED a retired fork that stopped being far is given up, and its blocks are stored when shown from the stored chain', () => {
  const { a, g, x, y } = scene(22);
  const p: ForkSlot = { probe: null };
  const q: ForkSlot = { probe: null };
  try {
    adoptG(a, g, () => {}, () => {
      for (const b of g.slice(0, 16)) assert.equal(a.acceptBlock(b, { slot: { probe: null } }).status, 'accepted');
      assert.equal(a.acceptBlock(x[0], { slot: p }).status, 'weighed');
      // y in slot q: at its 22nd block the node holds 23 weighed blocks.
      const ry = y.slice(0, 22).map((b) => a.acceptBlock(b, { slot: q }));
      assert.ok(ry.slice(0, 21).every((r) => r.status === 'weighed'));
      assert.equal(view(p)!.dead, true, 'set up: the fork in p was retired');
      assert.equal(view(q)!.dead, false);
    });
    const said = a.farWork(x[1].header, p);
    assert.equal(a.extendsFork(x[1].header, p), false, 'a sync of p walks back from here');
    const r = a.acceptBlock(x[1], { slot: p });
    // The retired fork is given up, and x47 waits for its parent.
    assert.equal(r.status, 'orphan', JSON.stringify(r));
    assert.equal(said, false);
    assert.equal(p.probe, null);
    // p's sync walks back to g45 and shows x from there: a near branch, stored.
    const r0 = a.acceptBlock(x[0], { slot: p });
    assert.ok(r0.status === 'accepted' && !r0.newTip, JSON.stringify(r0));
    assert.ok(a.hasBlock(blockId(x[1].header)), 'x47 waited and is stored with x46');
    const r2 = a.acceptBlock(x[2], { slot: p });
    assert.ok(r2.status === 'accepted' && !r2.newTip, JSON.stringify(r2));
    assert.equal(p.probe, null);
  } finally {
    a.close();
  }
});

// Finding 2. A probe of another slot is never settled until its own sender
// sends again. Slot u weighed 21 blocks of g before t got g adopted. All 21 are
// on the best chain now, yet u's probe still counts them in probeBlocks. The
// node holds at most 44 weighed blocks (room for u, v and t's 22 at once).
// v, an honest weighed fork that is older in the set, goes on to its 24th
// block: 21 + 24 = 45 and the node retires the lightest fork. With equal work
// per block the oldest goes, which is v. Right behaviour: blocks the best
// chain took hold no room, so v's 24th block is plainly weighed (for example:
// settle every probe before choosing one to retire, or on each change of the tip).
// FIXED on 2026-12-20: before the node retires a fork for room, forks of
// other senders give back the room of blocks the best chain took (weigh in
// chain.ts). The test below was turned around.
test('FIXED a stale fork of another slot gives its room back before any fork is retired', () => {
  const { a, g, y } = scene(44);
  const u: ForkSlot = { probe: null };
  const v: ForkSlot = { probe: null };
  try {
    adoptG(a, g, () => {
      assert.equal(a.acceptBlock(y[0], { slot: v }).status, 'weighed');
      for (const b of g.slice(0, 21)) assert.equal(a.acceptBlock(b, { slot: u }).status, 'weighed');
      assert.equal(probeBlocks(a), 22);
    });
    assert.equal(view(u)!.count, 21, 'u still counts the 21 blocks the best chain took');
    assert.equal(probeBlocks(a), 22);
    for (const b of y.slice(1, 23)) assert.equal(a.acceptBlock(b, { slot: v }).status, 'weighed');
    assert.equal(probeBlocks(a), 44);
    const r = a.acceptBlock(y[23], { slot: v });
    // u's fork is all on the best chain. It is over, and v is weighed on.
    assert.equal(r.status, 'weighed', JSON.stringify(r));
    assert.equal(view(v)!.dead, false);
    assert.equal(u.probe, null);
    assert.equal(probeBlocks(a), 24);
    assert.equal(a.acceptBlock(g[21], { slot: u }).status, 'known');
    assert.equal(u.probe, null);
  } finally {
    a.close();
  }
});

// Checked and right: settle in ids mode. u weighs g up to g45 and x46..x48 on
// it (19 blocks, only ids). After g is adopted, u's next block is measured from
// g45: settle moves the start to x46, drops 16 ids from probeBlocks and the
// gain to the work of x alone, and weigh finds the fork near and asks for x
// again from height 46. The refetch stores x and nothing is left weighed.
test('settle in ids mode: the fork restarts at the block the best chain left it, and is fetched from there', () => {
  const { a, g, x } = scene(1000);
  const u: ForkSlot = { probe: null };
  try {
    adoptG(a, g, () => {
      for (const b of [...g.slice(0, 16), ...x.slice(0, 3)]) assert.equal(a.acceptBlock(b, { slot: u }).status, 'weighed');
      assert.equal(view(u)!.count, 19);
      assert.equal(probeBlocks(a), 19);
    });
    assert.equal(a.farWork(x[3].header, u), false, 'the fork is near now');
    const r = a.acceptBlock(x[3], { slot: u });
    assert.ok(r.status === 'weighed' && r.refetchFrom === 46, JSON.stringify(r));
    assert.equal(u.probe, null);
    assert.equal(probeBlocks(a), 0);
    for (const b of x) {
      const rr = a.acceptBlock(b, { slot: u });
      assert.equal(rr.status, 'accepted', JSON.stringify(rr));
    }
    assert.ok(x.every((b) => a.hasBlock(blockId(b.header))));
  } finally {
    a.close();
  }
});

// Checked and right: settle numbers, read before weigh runs. farWork reads
// nothing into the probe; the first acceptBlock call settles it even when the
// block is one the node already has.
test('settle sets start, count, gain and room exactly, also when the call is for a known block', () => {
  const { a, g, x } = scene(1000);
  const u: ForkSlot = { probe: null };
  try {
    adoptG(a, g, () => {
      for (const b of [...g.slice(0, 16), ...x.slice(0, 2)]) a.acceptBlock(b, { slot: u });
    });
    const before = view(u)!;
    assert.equal(before.count, 18);
    a.farWork(x[2].header, u);
    assert.equal(view(u)!.count, 18, 'farWork changed nothing');
    assert.equal(a.acceptBlock(g[21], { slot: u }).status, 'known');
    const after = view(u)!;
    assert.equal(after.count, 2);
    assert.equal(after.firstHeight, 46);
    assert.equal(hex(after.anchorId), hex(blockId(g[15].header)));
    assert.equal(after.gain, x[0].header.difficulty + x[1].header.difficulty);
    assert.equal(probeBlocks(a), 2);
  } finally {
    a.close();
  }
});

// Checked and right: a step back right after settle. u weighed g up to g45 and
// x46..x48. After the adoption it sends z, which builds on x47: one step back
// over x48, counted against the settled ids. The fork is near and fetched
// again from 46, with z in place of x48.
test('a step back right after settle is placed on the settled ids', () => {
  const { a, g, x, z } = scene(1000);
  const u: ForkSlot = { probe: null };
  try {
    adoptG(a, g, () => {
      for (const b of [...g.slice(0, 16), ...x.slice(0, 3)]) a.acceptBlock(b, { slot: u });
    });
    assert.equal(a.extendsFork(z.header, u), true);
    const r = a.acceptBlock(z, { slot: u });
    assert.ok(r.status === 'weighed' && r.refetchFrom === 46, JSON.stringify(r));
    for (const b of [x[0], x[1], z]) assert.equal(a.acceptBlock(b, { slot: u }).status, 'accepted');
    assert.ok(a.hasBlock(blockId(z.header)));
    assert.equal(a.hasBlock(blockId(x[2].header)), false, 'x48 was stepped over and not stored');
  } finally {
    a.close();
  }
});

// Checked and right: a retired fork whose first block the best chain took is
// ended. p weighed g up to g45 and x46 (17 blocks) before g was shown in full.
// The node holds at most 39 weighed blocks. p was retired when y in slot q
// reached 23 blocks. After the adoption, x47 from p finds no
// fork: it is kept as an orphan (farWork false), and once p walks back and
// sends x46 the two are stored as a near branch.
test('a retired fork whose first block is on the best chain is ended, and the sender walks back', () => {
  const { a, g, x, y } = scene(39);
  const p: ForkSlot = { probe: null };
  const q: ForkSlot = { probe: null };
  try {
    adoptG(a, g, () => {
      for (const b of [...g.slice(0, 16), x[0]]) assert.equal(a.acceptBlock(b, { slot: p }).status, 'weighed');
    }, () => {
      for (const b of y.slice(0, 23)) a.acceptBlock(b, { slot: q });
      assert.equal(view(p)!.dead, true, 'set up: p was retired');
      assert.equal(view(q)!.dead, false);
    });
    assert.equal(a.farWork(x[1].header, p), false);
    assert.equal(a.acceptBlock(x[1], { slot: p }).status, 'orphan');
    assert.equal(p.probe, null);
    assert.equal(a.extendsFork(x[1].header, p), false, 'the sync walks back');
    const r = a.acceptBlock(x[0], { slot: p });
    assert.ok(r.status === 'accepted', JSON.stringify(r));
    assert.ok(a.hasBlock(blockId(x[1].header)), 'x47 came out of the orphan pool');
  } finally {
    a.close();
  }
});
