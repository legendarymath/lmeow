// Sixth review of the far fork work (2026-12-20, night). Scope: the fix of
// review 5 findings 1 and 2 (over, settle using it, extendsFork and farWork for
// a fork the next call ends, and the settle loop in weigh before a fork is
// retired). Each FINDING test passes while its defect exists; the comment above
// it says what the right behaviour would be. The other tests pin down what was
// checked and found right. Report: docs/reviews/node-gaps-review-6.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockId, serializeBlock } from '../core/index.ts';
import type { Block } from '../core/index.ts';
import { ChainState } from './chain.ts';
import type { AcceptResult, ForkSlot } from './chain.ts';
import { Clock, addr, feed, mine, openChain, regtest } from './testkit.ts';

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

interface ProbeView {
  dead: boolean;
  count: number;
  firstHeight: number;
  seen: number;
}
const view = (s: ForkSlot): ProbeView | null => s.probe as unknown as ProbeView | null;
const probeBlocks = (a: ChainState): number => (a as unknown as { probeBlocks: number }).probeBlocks;

// The scene of review 5: main chain `own` of 40 blocks; g: 22 blocks on block
// 29 (heights 30 to 51), weighed in ids and fetched again; x: 4 blocks on g45;
// y: 30 blocks on block 10, a far fork short of its work. h: one block on g51,
// a new tip after g is adopted. m: one block on own40.
function scene(cap: number) {
  const clock = new Clock();
  const own = branch(clock, [], 'a', 40, 1);
  const prefix = own.slice(0, 29);
  const g = branch(clock, prefix, 'g', 22, 2);
  const g45 = g.slice(0, 16);
  const x = branch(clock, [...prefix, ...g45], 'x', 4, 3);
  const y = branch(clock, own.slice(0, 10), 'y', 30, 5);
  const h = branch(clock, [...prefix, ...g], 'h', 1, 6)[0];
  const m = branch(clock, own, 'm', 1, 7)[0];
  const size = Math.max(...[...g, ...x, ...y].map((b) => serializeBlock(b).length));
  const a = ChainState.open({ params: regtest, dataDir: ':memory:', now: clock.now, farFork: { bodyBytes: 5 * size, blocks: cap } });
  assert.ok(feed(a, own).every((r) => r.status === 'accepted'));
  return { a, own, g, x, y, h, m };
}

// As in review 5: slot t shows g, is asked for it again, and g is adopted.
function adoptG(a: ChainState, g: Block[], between: () => void = () => {}): void {
  const t: ForkSlot = { probe: null };
  const rs = g.map((b) => a.acceptBlock(b, { slot: t }));
  const last = rs[rs.length - 1];
  assert.ok(last.status === 'weighed' && last.refetchFrom === 30, JSON.stringify(last));
  between();
  let r: AcceptResult = { status: 'known' };
  for (const b of g) r = a.acceptBlock(b, { slot: t });
  assert.ok(r.status === 'accepted' && r.newTip, `set up: g adopted: ${JSON.stringify(r)}`);
  assert.equal(a.tip().height, 51);
  assert.equal(a.highWater(), 51);
}

// p weighs x46 while g45 is stored and far. Afterwards g is adopted and x is a
// near fork, while p's probe is still live.
function nearLiveProbe(a: ChainState, g: Block[], x: Block[], p: ForkSlot, more: () => void = () => {}): void {
  adoptG(a, g, () => {
    for (const b of g.slice(0, 16)) assert.equal(a.acceptBlock(b, { slot: { probe: null } }).status, 'accepted');
    assert.equal(a.acceptBlock(x[0], { slot: p }).status, 'weighed');
    more();
  });
  assert.equal(view(p)!.dead, false, 'set up: p is live and x is near now');
}

// Finding 1. Retired after the tip changed, from another slot's call. The
// settle loop in weigh settles p first: a live probe that is not all on the best
// chain is kept, and p.seen becomes tipEpoch. Then p is retired. over has a
// shortcut for a retired fork with seen === tipEpoch and answers false without
// asking farFork, so p is not ended although x is a near fork. x47 from p gets a
// full check and fork-too-long (a refusal code in p2p.ts: the sync ends and the
// peer is marked refused), farWork says true (billed), and extendsFork says
// true. This lasts until the tip changes again. Right behaviour: as for a fork
// retired before the change (review 5 FIXED test 1): extendsFork and farWork
// false, x47 an orphan, the walk back stores x. Smallest fix: in retire, set
// probe.seen = -1, so the next over looks at the anchor. (Or drop the shortcut
// in over for retired forks.)
// FIXED on 2026-12-20: retire now leaves the fork unseen (seen = -1), so the
// next call asks whether it is still far. The test below was turned around.
test('FIXED a fork retired from another slot after the tip moved is given up when it is near, and the walk back stores it', () => {
  const { a, g, x, y } = scene(22);
  const p: ForkSlot = { probe: null };
  const q: ForkSlot = { probe: null };
  try {
    nearLiveProbe(a, g, x, p);
    // y in slot q: at its 22nd block the node holds 23 weighed blocks.
    const ry = y.slice(0, 22).map((b) => a.acceptBlock(b, { slot: q }));
    assert.ok(ry.every((r) => r.status === 'weighed'), JSON.stringify(ry));
    assert.equal(view(p)!.dead, true, 'set up: p was retired after the tip moved');
    // The fork is near: it is given up, not billed, and its sync walks back.
    assert.equal(a.extendsFork(x[1].header, p), false);
    assert.equal(a.farWork(x[1].header, p), false);
    const r = a.acceptBlock(x[1], { slot: p });
    assert.equal(r.status, 'orphan', JSON.stringify(r));
    assert.equal(p.probe, null);
    // The walk back shows x46 on g45, a near block. It is stored, and x47 with it.
    const r0 = a.acceptBlock(x[0], { slot: p });
    assert.ok(r0.status === 'accepted', JSON.stringify(r0));
    assert.ok(a.hasBlock(blockId(x[1].header)), 'x47 waited and is stored');
  } finally {
    a.close();
  }
});

// Finding 1, second form. The current fork is near and is the lightest. weigh
// retires it before its far test runs, so the block that would be stored at
// once gets fork-too-long. Its seen equals tipEpoch (acceptBlock settled it at
// the start of the call), so the next block also gets fork-too-long until the
// tip changes. A near block takes no room, so the limit on weighed blocks has
// nothing to protect here. Right behaviour: x47 is stored with x46 (as with room
// to spare). Smallest fix: in weigh, run the far test before the room check, or
// leave a fork that is not far out of retire (store it as weigh's tail does).
// The seen fix of the first test alone makes x48 an orphan and the walk back
// store x, but x47 is still refused and the sync of p ends as refused.
// FIXED on 2026-12-20: weigh retires nothing for a fork that is no longer a
// far one. The test below was turned around.
test('FIXED a near fork that is the lightest is stored at its next block, also when the node is out of room', () => {
  const { a, g, x, y } = scene(22);
  const p: ForkSlot = { probe: null };
  const q: ForkSlot = { probe: null };
  try {
    nearLiveProbe(a, g, x, p, () => {
      for (const b of y.slice(0, 21)) assert.equal(a.acceptBlock(b, { slot: q }).status, 'weighed');
    });
    assert.equal(probeBlocks(a), 22);
    const r = a.acceptBlock(x[1], { slot: p });
    assert.ok(r.status === 'accepted' && !r.newTip, JSON.stringify(r));
    assert.ok(a.hasBlock(blockId(x[0].header)) && a.hasBlock(blockId(x[1].header)));
    assert.equal(p.probe, null);
    assert.equal(view(q)!.dead, false, 'the far fork in q is still weighed');
    assert.equal(probeBlocks(a), 21);
    assert.equal(a.farWork(x[2].header, p), false);
    const r2 = a.acceptBlock(x[2], { slot: p });
    assert.ok(r2.status === 'accepted' && !r2.newTip, JSON.stringify(r2));
  } finally {
    a.close();
  }
});

// Control for the second form: with room to spare the same block is stored.
test('control: with room, a near fork in a live probe is stored at its next block', () => {
  const { a, g, x, y } = scene(1000);
  const p: ForkSlot = { probe: null };
  const q: ForkSlot = { probe: null };
  try {
    nearLiveProbe(a, g, x, p, () => {
      for (const b of y.slice(0, 21)) assert.equal(a.acceptBlock(b, { slot: q }).status, 'weighed');
    });
    const r = a.acceptBlock(x[1], { slot: p });
    assert.ok(r.status === 'accepted' && !r.newTip, JSON.stringify(r));
    assert.ok(a.hasBlock(blockId(x[0].header)) && a.hasBlock(blockId(x[1].header)));
    assert.equal(p.probe, null);
  } finally {
    a.close();
  }
});

// Checked and right: the stall of finding 1 ends at the next tip change. Then
// over looks at the anchor, p is ended, x48 is an orphan, and the walk back
// stores x.
test('the retired near fork of finding 1 is ended at the next tip change, and the walk back stores it', () => {
  const { a, g, x, y, h } = scene(22);
  const p: ForkSlot = { probe: null };
  const q: ForkSlot = { probe: null };
  try {
    nearLiveProbe(a, g, x, p);
    for (const b of y.slice(0, 22)) a.acceptBlock(b, { slot: q });
    assert.equal(view(p)!.dead, true);
    const hr = a.acceptBlock(h, { slot: { probe: null } });
    assert.ok(hr.status === 'accepted' && hr.newTip, JSON.stringify(hr));
    assert.equal(a.extendsFork(x[1].header, p), false);
    assert.equal(a.farWork(x[1].header, p), false);
    assert.equal(a.acceptBlock(x[1], { slot: p }).status, 'orphan');
    assert.equal(p.probe, null);
    const r0 = a.acceptBlock(x[0], { slot: p });
    assert.ok(r0.status === 'accepted', JSON.stringify(r0));
    assert.ok(a.hasBlock(blockId(x[1].header)));
  } finally {
    a.close();
  }
});

// Checked and right: over does not end a retired fork that is still far, also
// after the tip moved. q's fork y is retired at its 6th block; a new main chain
// block moves the tip; y's next block still gets fork-too-long, and farWork and
// extendsFork agree with that.
test('a retired fork that is still far stays retired after a tip change, and farWork agrees', () => {
  const { a, y, m } = scene(5);
  const q: ForkSlot = { probe: null };
  try {
    const rs = y.slice(0, 6).map((b) => a.acceptBlock(b, { slot: q }));
    assert.ok(rs.slice(0, 5).every((r) => r.status === 'weighed'));
    assert.ok(rs[5].status === 'rejected' && rs[5].code === 'fork-too-long', JSON.stringify(rs[5]));
    const mr = a.acceptBlock(m, { slot: { probe: null } });
    assert.ok(mr.status === 'accepted' && mr.newTip);
    assert.equal(a.extendsFork(y[6].header, q), true);
    assert.equal(a.farWork(y[6].header, q), true);
    const r = a.acceptBlock(y[6], { slot: q });
    assert.ok(r.status === 'rejected' && r.code === 'fork-too-long', JSON.stringify(r));
    assert.equal(view(q)!.dead, true);
    assert.equal(probeBlocks(a), 0);
  } finally {
    a.close();
  }
});

// Checked and right: the settle loop trims a fork of another slot that is only
// partly on the best chain, keeps it, and gives back exactly the room of the
// blocks the best chain took. u weighed g up to g45 and x46..x48 (19 ids). After
// the adoption v grows until the node is over its limit (19 + 24 = 43 > 42).
// u is moved to x46 with 3 ids, nothing is retired, and u's next block is
// measured from g45: near, fetched again from 46.
test('the settle loop in weigh trims a partly taken fork of another slot and retires nothing', () => {
  const { a, g, x, y } = scene(42);
  const u: ForkSlot = { probe: null };
  const v: ForkSlot = { probe: null };
  try {
    assert.equal(a.acceptBlock(y[0], { slot: v }).status, 'weighed');
    for (const b of [...g.slice(0, 16), ...x.slice(0, 3)]) assert.equal(a.acceptBlock(b, { slot: u }).status, 'weighed');
    assert.equal(probeBlocks(a), 20);
    adoptG(a, g);
    assert.equal(view(u)!.count, 19);
    for (const b of y.slice(1, 23)) assert.equal(a.acceptBlock(b, { slot: v }).status, 'weighed');
    assert.equal(probeBlocks(a), 42);
    const r = a.acceptBlock(y[23], { slot: v });
    assert.equal(r.status, 'weighed', JSON.stringify(r));
    assert.equal(view(v)!.dead, false);
    assert.equal(view(u)!.dead, false);
    assert.equal(view(u)!.count, 3);
    assert.equal(view(u)!.firstHeight, 46);
    assert.equal(probeBlocks(a), 27);
    const ru = a.acceptBlock(x[3], { slot: u });
    assert.ok(ru.status === 'weighed' && ru.refetchFrom === 46, JSON.stringify(ru));
    assert.equal(u.probe, null);
    assert.equal(probeBlocks(a), 24);
  } finally {
    a.close();
  }
});
