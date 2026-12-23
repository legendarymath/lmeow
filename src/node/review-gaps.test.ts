// Review of the far fork and junk sender change (2026-12-20). The reviewer
// wrote the FIXED tests here so that each passed while its defect existed. The
// defects are fixed, and each test now asserts the right behaviour. The tests
// without a label cover what the fixes added: a weighed fork that steps back
// over a race, and a bill for far forks that is kept by address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { blockId, serializeBlock, toHex } from '../core/index.ts';
import type { Block } from '../core/index.ts';
import { ChainState } from './chain.ts';
import type { AcceptResult, ChainOptions, ForkSlot } from './chain.ts';
import { P2P, farBanMs, farBillOver } from './p2p.ts';
import type { P2POptions } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, feed, mine, mineOne, openChain, regtest } from './testkit.ts';

function open(clock: Clock, farFork?: ChainOptions['farFork']): ChainState {
  return ChainState.open({ params: regtest, dataDir: ':memory:', now: clock.now, farFork });
}

// A node with `own` blocks, and a chain from genesis that ends at the block
// which brings it to twice the work of those blocks.
function heavyFork(own: number, farFork?: ChainOptions['farFork']) {
  const clock = new Clock();
  const a = open(clock, farFork);
  const f = openChain(clock);
  const g0 = a.tip().chainWork;
  mine(a, clock, addr('a'), own, 1);
  const fork: Block[] = [];
  while (f.tip().chainWork - g0 < 2n * (a.tip().chainWork - g0)) fork.push(mineOne(f, clock, addr('f'), 9).block);
  return { clock, a, f, fork };
}

function started(r: AcceptResult): boolean {
  return r.status === 'weighed' && r.started === true;
}

// Control: fed in order, the heavy fork is adopted.
test('control: the heavy far fork fed in order is adopted', () => {
  const { a, f, fork } = heavyFork(20);
  try {
    for (const b of fork) a.acceptBlock(b);
    assert.equal(toHex(a.tip().id), toHex(f.tip().id));
  } finally {
    a.close();
    f.close();
  }
});

// Control: depth exactly 10 is stored, depth 11 is weighed (spec section 6 rule 1).
test('control: a fork from 10 below the top is stored, one from 11 below is weighed', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const f = openChain(clock);
  for (const b of own.slice(0, 29)) f.acceptBlock(b);
  const at29 = mineOne(f, clock, addr('f'), 9).block;
  f.acceptBlock(own[29]);
  const g = openChain(clock);
  for (const b of own.slice(0, 30)) g.acceptBlock(b);
  const at30 = mineOne(g, clock, addr('g'), 9).block;
  try {
    assert.equal(at29.header.height, 30);
    assert.equal(a.acceptBlock(at29).status, 'weighed');
    const r = a.acceptBlock(at30);
    assert.ok(r.status === 'accepted' && !r.newTip, JSON.stringify(r));
    assert.ok(a.hasBlock(blockId(at30.header)));
  } finally {
    a.close();
    f.close();
    g.close();
  }
});

// Finding 1. A block of a far fork that arrived early waits as an orphan. It
// used to stop the fork for good: the node answered 'orphan' for it before it
// looked at the fork, and blocks that waited were never looked at after a
// weighed block. In the network this is the usual order: a peer announces its
// newest block, the node starts a sync, and the sync reaches that block.
test('FIXED a far fork block that waited as an orphan is weighed when the fork reaches it', () => {
  const { a, f, fork } = heavyFork(20);
  try {
    assert.equal(a.acceptBlock(fork[1]).status, 'orphan');
    // The first block of the fork takes the waiting block with it.
    assert.equal(a.acceptBlock(fork[0]).status, 'weighed');
    assert.equal(a.acceptBlock(fork[1]).status, 'weighed', 'the block that waited is part of the weighed fork now');
    for (const b of fork.slice(2)) a.acceptBlock(b);
    assert.equal(toHex(a.tip().id), toHex(f.tip().id));
    assert.equal(a.tip().chainWork, f.tip().chainWork);
  } finally {
    a.close();
    f.close();
  }
});

test('FIXED the block that brings a far fork to twice the work may arrive first', () => {
  const { a, f, fork } = heavyFork(20);
  try {
    const top = fork[fork.length - 1];
    assert.equal(a.acceptBlock(top).status, 'orphan');
    const results = fork.slice(0, -1).map((b) => a.acceptBlock(b));
    // The block below the top takes the waiting top with it, and the caller is told the fork was adopted.
    const end = results[results.length - 1];
    assert.ok(end.status === 'accepted' && end.newTip && end.height === top.header.height, JSON.stringify(end));
    assert.equal(toHex(a.tip().id), toHex(f.tip().id));
    assert.equal(a.acceptBlock(top).status, 'known');
  } finally {
    a.close();
    f.close();
  }
});

// Finding 1, second trigger: two honest peers on the same far fork both relay
// its next block. The copy from the peer that is not showing the fork waits as
// an orphan. The peer that is showing the fork must still get it weighed.
test('FIXED a block relayed first by a second peer does not stall the fork the first peer is showing', () => {
  const { a, f, fork } = heavyFork(20);
  const s1: ForkSlot = { probe: null };
  const s2: ForkSlot = { probe: null };
  try {
    for (let i = 0; i < 5; i++) assert.equal(a.acceptBlock(fork[i], { slot: s1 }).status, 'weighed');
    assert.equal(a.acceptBlock(fork[5], { slot: s2 }).status, 'orphan');
    const rest = fork.slice(5).map((b) => a.acceptBlock(b, { slot: s1 }).status);
    assert.ok(rest.slice(0, -1).every((s) => s === 'weighed'), rest.join(','));
    assert.equal(rest[rest.length - 1], 'accepted');
    assert.equal(toHex(a.tip().id), toHex(f.tip().id));
  } finally {
    a.close();
    f.close();
  }
});

// Finding 3. A block the slot has weighed already is answered as weighed and
// the fork is kept. It used to be thrown away and started again.
test('FIXED sending a block of a weighed fork again keeps the weighed work', () => {
  const { a, f, fork } = heavyFork(20);
  try {
    for (let i = 0; i < 5; i++) assert.equal(a.acceptBlock(fork[i]).status, 'weighed');
    for (const again of [fork[0], fork[2], fork[4]]) {
      const r = a.acceptBlock(again);
      assert.equal(r.status, 'weighed');
      assert.ok(!started(r), 'a repeat starts no new fork');
    }
    assert.equal(a.acceptBlock(fork[5]).status, 'weighed', 'the next block still connects');
    for (const b of fork.slice(6)) a.acceptBlock(b);
    assert.equal(toHex(a.tip().id), toHex(f.tip().id));
  } finally {
    a.close();
    f.close();
  }
});

// A race on the sender's side: the sender showed block 6 of its fork, then its
// side moved to another block 6. The weighed fork steps back one block and
// follows. The result is the same chain and the same work as on a node that
// saw the winning blocks in order.
test('a race inside a weighed fork: the fork steps back and follows the block the sender moved to', () => {
  const clock = new Clock();
  const a = open(clock);
  const g0 = a.tip().chainWork;
  mine(a, clock, addr('a'), 20, 1);
  const f = openChain(clock);
  const g = openChain(clock);
  const first = mine(f, clock, addr('f'), 6, 9);
  feed(g, first.slice(0, 5));
  const rest: Block[] = [];
  while (g.tip().chainWork - g0 < 2n * (a.tip().chainWork - g0)) rest.push(mineOne(g, clock, addr('g'), 7).block);
  try {
    for (const b of first) assert.equal(a.acceptBlock(b).status, 'weighed');
    const results = rest.map((b) => a.acceptBlock(b));
    assert.ok(results.slice(0, -1).every((r) => r.status === 'weighed' && !started(r)), results.map((r) => r.status).join(','));
    const end = results[results.length - 1];
    assert.ok(end.status === 'accepted' && end.newTip, JSON.stringify(end));
    assert.equal(toHex(a.tip().id), toHex(g.tip().id));
    assert.equal(a.tip().chainWork, g.tip().chainWork);
    assert.ok(!a.hasBlock(blockId(first[5].header)), 'the block that lost the race was never stored');
    // Every block of the adopted chain is the block the sender has at that height.
    for (let h = 1; h <= g.tip().height; h++) assert.equal(toHex(blockId(a.headerAt(h)!)), toHex(blockId(g.headerAt(h)!)));
  } finally {
    a.close();
    f.close();
    g.close();
  }
});

// The fork steps back as far as the node's own chain may be rewritten: 10
// blocks. A sender that leaves its own fork deeper than that has the fork
// weighed again from its start.
test('a weighed fork steps back 10 blocks and no further', () => {
  const clock = new Clock();
  const a = open(clock);
  mine(a, clock, addr('a'), 40, 1);
  const f = openChain(clock);
  const first = mine(f, clock, addr('f'), 16, 9);
  const ten = openChain(clock);
  feed(ten, first.slice(0, 6));
  const tenBack = mineOne(ten, clock, addr('g'), 7).block;
  const eleven = openChain(clock);
  feed(eleven, first.slice(0, 5));
  const elevenBack = mineOne(eleven, clock, addr('h'), 5).block;
  const s1: ForkSlot = { probe: null };
  const s2: ForkSlot = { probe: null };
  try {
    for (const b of first) {
      assert.equal(a.acceptBlock(b, { slot: s1 }).status, 'weighed');
      assert.equal(a.acceptBlock(b, { slot: s2 }).status, 'weighed');
    }
    const r = a.acceptBlock(tenBack, { slot: s1 });
    assert.ok(r.status === 'weighed' && !started(r), JSON.stringify(r));
    // The ten blocks above its parent left the fork: the old block 7 is no repeat any more.
    assert.equal(a.acceptBlock(first[6], { slot: s1 }).status, 'weighed');
    assert.equal(a.acceptBlock(first[7], { slot: s1 }).status, 'weighed');

    assert.equal(a.acceptBlock(elevenBack, { slot: s2 }).status, 'orphan');
    assert.equal(a.weighing(s2), false, 'the fork is given up');
    assert.ok(started(a.acceptBlock(first[0], { slot: s2 })), 'and weighed from its start when it is shown again');
    assert.equal(a.tip().height, 40);
  } finally {
    a.close();
    f.close();
    ten.close();
    eleven.close();
  }
});

test('the ban for far forks weighed for nothing grows with the time they took', () => {
  const usual = 10 * 60_000;
  assert.equal(farBanMs(usual, 0), usual);
  assert.equal(farBanMs(usual, 20_000), usual, 'twenty seconds of work: 400 s, the usual ban is longer');
  assert.equal(farBanMs(usual, 40_000), 800_000);
  assert.equal(farBanMs(usual, 282_000), 5_640_000, 'a pass over a side chain of 180 days: 94 minutes');
  assert.equal(farBanMs(usual, 100_000_000), 24 * 60 * 60_000, 'never more than a day');
  assert.equal(farBanMs(1, 12.34), 247);
  assert.equal(farBanMs(0, 40_000), 0, 'bans switched off stay off');
  // The bill is forgotten when the ban it could have earned would be over.
  assert.equal(farBillOver({ starts: 1, ms: 0, since: 1000 }, 1000 + usual - 1), false);
  assert.equal(farBillOver({ starts: 1, ms: 0, since: 1000 }, 1000 + usual), true);
  assert.equal(farBillOver({ starts: 1, ms: 60_000, since: 1000 }, 1000 + usual), false);
  assert.equal(farBillOver({ starts: 1, ms: 60_000, since: 1000 }, 1000 + 1_200_000), true);
});

// ---- over the network ----

// farFreeMs 0 unless a test says otherwise: these forks cost microseconds, so
// with the real two seconds of free time no count could ever lead to a ban.
function node(chain: ChainState, opts: Partial<P2POptions> = {}) {
  const lines: string[] = [];
  const p2p = new P2P({ chain, port: 0, retryMs: 100, log: (l) => lines.push(l), farFreeMs: 0, ...opts });
  return { p2p, lines, count: (word: string) => lines.filter((l) => l.startsWith(word)).length };
}

// A raw peer that says hello and answers getblocks from `chain`.
async function rawPeer(port: number, height: number, chain: Block[] = []) {
  const sock: Socket = tcpConnect({ host: '127.0.0.1', port });
  sock.setEncoding('utf8');
  sock.on('error', () => {});
  let buf = '';
  let empties = 0;
  sock.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (msg.type !== 'getblocks') continue;
      const blocks = chain.slice(msg.fromHeight - 1, msg.fromHeight - 1 + msg.count).map((b) => toHex(serializeBlock(b)));
      if (blocks.length === 0) empties++;
      sock.write(JSON.stringify({ type: 'blocks', blocks }) + '\n');
    }
  });
  const closed = new Promise<void>((r) => sock.once('close', () => r()));
  await new Promise<void>((r) => sock.once('connect', () => r()));
  sock.write(JSON.stringify({ type: 'hello', magic: regtest.magic, version: 1, height, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'peer-' + Math.random() }) + '\n');
  return {
    sock,
    closed,
    empties: () => empties,
    send: (b: Block) => sock.write(JSON.stringify({ type: 'block', hex: toHex(serializeBlock(b)) }) + '\n'),
  };
}

// Finding 2. An honest peer on the other side of a split saw a one block race
// at the first block of its fork. It relays the block it had first, then the
// block its side moved to. Both build on the same block of our chain. The
// second is a race, not a second far fork, and the peer stays.
test('FIXED an honest peer stays connected after a one block race at the start of its far fork', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const f = openChain(clock);
  const g = openChain(clock);
  for (const b of own.slice(0, 29)) {
    assert.equal(f.acceptBlock(b).status, 'accepted');
    assert.equal(g.acceptBlock(b).status, 'accepted');
  }
  const x = mineOne(f, clock, addr('f'), 9).block;
  const x2 = mineOne(g, clock, addr('g'), 7).block;
  const next = mineOne(g, clock, addr('g'), 7).block;
  const an = node(a, { banLoopback: true });
  await an.p2p.start();
  const peer = await rawPeer(an.p2p.port, 0);
  try {
    await waitFor(() => an.p2p.peers().length === 1, 2000, 'peer ready');
    peer.send(x);
    peer.send(x2);
    peer.send(next);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(an.count('peer-dropped'), 0, an.lines.join('\n'));
    assert.equal(an.p2p.peers().length, 1);
    assert.deepEqual(an.p2p.bannedAddresses(), []);
    assert.equal(a.tip().height, 40);
  } finally {
    peer.sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
    g.close();
  }
});

// Finding 1 end to end: the node hears the newest block of a heavier far fork
// as a loose block, then syncs from an honest node on that fork.
test('FIXED network: a node that heard the tip of a heavier far fork first adopts the fork', async () => {
  const clock = new Clock();
  const a = open(clock);
  const f = openChain(clock);
  const g0 = a.tip().chainWork;
  mine(a, clock, addr('a'), 20, 1);
  const fork: Block[] = [];
  // Stop at the first block where the fork has twice the work it replaces, so the tip is the block that tips it over.
  while (f.tip().chainWork - g0 < 2n * (a.tip().chainWork - g0)) fork.push(mineOne(f, clock, addr('f'), 9).block);
  assert.equal(a.acceptBlock(fork[fork.length - 1]).status, 'orphan');
  const an = node(a);
  const fn = node(f);
  await an.p2p.start();
  await fn.p2p.start();
  try {
    an.p2p.connect('127.0.0.1', fn.p2p.port);
    await waitFor(() => toHex(a.tip().id) === toHex(f.tip().id), 20_000, 'the node to adopt the heavier fork');
    assert.equal(an.count('peer-dropped'), 0, an.lines.join('\n'));
    // It keeps following the fork.
    mineOne(f, clock, addr('f'), 9);
    await waitFor(() => toHex(a.tip().id) === toHex(f.tip().id), 10_000, 'the next block to arrive');
  } finally {
    await an.p2p.stop();
    await fn.p2p.stop();
    a.close();
    f.close();
  }
});

// Found while fixing the above: the count of far forks was kept on the
// connection, so a peer that hung up and dialed again started clean and could
// make the node weigh the same fork without end. The count and the time are
// kept by address now, and the ban grows with the time.
test('network: an address that makes the node weigh a far fork from its start twice is banned, also when it dials again', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const f = openChain(clock);
  mine(a, clock, addr('a'), 40, 1);
  const fork = mine(f, clock, addr('f'), 45, 9);
  // A usual ban of one millisecond, so the length seen below is the part that grows with the time.
  const an = node(a, { banLoopback: true, banMs: 1, farPasses: 1, parkSlots: 0 });
  await an.p2p.start();
  const one = await rawPeer(an.p2p.port, 45, fork);
  let two: Awaited<ReturnType<typeof rawPeer>> | null = null;
  try {
    await waitFor(() => one.empties() === 1 && !an.p2p.syncing(), 10_000, 'the first sync to end');
    assert.equal(an.count('peer-dropped'), 0, 'one far fork that falls short is a refusal, not a fault');
    one.sock.destroy();
    await one.closed;
    await waitFor(() => an.p2p.peers().length === 0, 2000, 'the first connection to end');

    two = await rawPeer(an.p2p.port, 45, fork);
    await two.closed;
    const dropped = an.lines.find((l) => l.startsWith('peer-dropped') && l.includes('far fork again'));
    assert.ok(dropped, an.lines.join('\n'));
    const spent = Number(/([\d.]+) ms spent/.exec(dropped)![1]);
    const banned = an.lines.find((l) => l.startsWith('peer-banned 127.0.0.1 for '));
    assert.ok(banned, an.lines.join('\n'));
    const seconds = Number(/for ([\d.]+) s/.exec(banned)![1]);
    assert.ok(spent > 0, dropped);
    assert.ok(Math.abs(seconds * 1000 - 20 * spent) <= 3, `${banned} after ${dropped}`);
    assert.equal(a.tip().height, 40);
  } finally {
    one.sock.destroy();
    two?.sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

// Review 2, finding 3. With the count kept by address, an honest peer across a
// split that lost its connection and dialed again was banned for 10 minutes.
// Far forks that cost the node less than two seconds of processor time now
// never lead to a ban. A split of a few hours costs far less than that.
test('network: far forks that cost less than two seconds of processor time never lead to a ban, however often a peer dials again', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const f = openChain(clock);
  mine(a, clock, addr('a'), 40, 1);
  const fork = mine(f, clock, addr('f'), 45, 9);
  const an = node(a, { banLoopback: true, farFreeMs: undefined });
  await an.p2p.start();
  try {
    for (let visit = 1; visit <= 3; visit++) {
      const peer = await rawPeer(an.p2p.port, 45, fork);
      await waitFor(() => peer.empties() === 1 && !an.p2p.syncing(), 10_000, 'sync ' + visit + ' to end');
      assert.equal(an.count('peer-dropped'), 0, an.lines.join('\n'));
      peer.sock.destroy();
      await peer.closed;
      await waitFor(() => an.p2p.peers().length === 0, 2000, 'connection ' + visit + ' to end');
    }
    assert.equal(an.count('sync-start'), 3);
    assert.deepEqual(an.p2p.bannedAddresses(), []);
    assert.equal(a.tip().height, 40);
  } finally {
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

// Two honest nodes on the two sides of a split deeper than 10 blocks, with
// bans switched on for local addresses as they are for real ones. Each side is
// a far fork to the other. An everyday one block race on one side used to make
// the other side weigh that fork again and ban the address. Now the weighed
// fork steps back over the race, nobody is dropped, and the split heals the
// moment one side has twice the work.
test('network: honest nodes across a deep split stay connected through a race, and the split heals at twice the work', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const b = openChain(clock);
  const c = openChain(clock);
  const common = mine(a, clock, addr('a'), 5, 1);
  feed(b, common);
  const aSide = mine(a, clock, addr('a'), 15, 1);
  mine(b, clock, addr('b'), 14, 2);
  assert.ok(a.tip().chainWork < 2n * b.tip().chainWork && b.tip().chainWork < 2n * a.tip().chainWork);

  const an = node(a, { banLoopback: true });
  await an.p2p.start();
  // B keeps dialing A, as a node does with a peer given on its command line.
  const bn = node(b, { banLoopback: true, connect: [{ host: '127.0.0.1', port: an.p2p.port }] });
  await bn.p2p.start();
  try {
    await waitFor(() => bn.count('sync-start') >= 1 && !bn.p2p.syncing() && !an.p2p.syncing(), 10_000, 'each side to weigh the other once');
    assert.notEqual(toHex(b.tip().id), toHex(a.tip().id), 'neither side has twice the work');

    // A one block race on A's side: two other blocks replace A's last one.
    feed(c, [...common, ...aSide.slice(0, 14)]);
    const race = mine(c, clock, addr('c'), 2, 3);
    feed(a, race);
    assert.equal(toHex(a.tip().id), toHex(c.tip().id));
    await new Promise((r) => setTimeout(r, 800));
    await waitFor(() => !bn.p2p.syncing() && !an.p2p.syncing(), 10_000, 'the syncs after the race to end');
    for (const side of [an, bn]) {
      assert.equal(side.count('peer-dropped'), 0, side.lines.join('\n'));
      assert.equal(side.count('peer-banned'), 0, side.lines.join('\n'));
    }
    assert.deepEqual(bn.p2p.bannedAddresses(), []);
    assert.deepEqual(an.p2p.bannedAddresses(), []);

    // A's side grows until it has twice the work of what B would give up.
    while (a.tip().chainWork < 3n * b.tip().chainWork) mineOne(a, clock, addr('a'), 1);
    await waitFor(() => toHex(b.tip().id) === toHex(a.tip().id), 30_000, 'B to take A\'s chain');
    assert.equal(bn.count('peer-banned'), 0, bn.lines.join('\n'));
  } finally {
    await bn.p2p.stop();
    await an.p2p.stop();
    a.close();
    b.close();
    c.close();
  }
});

// Finding 4. A fork too large to wait in memory is stored on a second pass. If
// that pass is cut off, part of the fork sits beside the best chain. The next
// sync passes over that part in whole batches of blocks the node already
// holds. That used to end in "sync batch added nothing" and a ban, for every
// honest peer that tried, so the fork could never be finished.
test('FIXED network: a sync that passes over the stored part of a fork goes on to the missing blocks', async () => {
  // No room for bodies: every far fork is weighed by its ids and fetched again.
  const { a, f, fork } = heavyFork(60, { bodyBytes: 0 });
  let last: AcceptResult = { status: 'known' };
  for (const b of fork) last = a.acceptBlock(b);
  assert.ok(last.status === 'weighed' && last.refetchFrom === 1, JSON.stringify(last));
  // The second pass stops three blocks short of the end. At least one whole
  // batch of 50 stored blocks lies above the node's own tip at height 60.
  const cut = fork.length - 3;
  assert.ok(cut >= 110, `the fork has ${fork.length} blocks`);
  for (const b of fork.slice(0, cut)) assert.equal(a.acceptBlock(b).status, 'accepted');
  assert.equal(a.tip().height, 60);
  const an = node(a, { banLoopback: true });
  const fn = node(f);
  await an.p2p.start();
  await fn.p2p.start();
  try {
    an.p2p.connect('127.0.0.1', fn.p2p.port);
    await waitFor(() => toHex(a.tip().id) === toHex(f.tip().id), 20_000, 'the node to finish the fork');
    assert.equal(an.count('peer-dropped'), 0, an.lines.join('\n'));
    assert.deepEqual(an.p2p.bannedAddresses(), []);
  } finally {
    await an.p2p.stop();
    await fn.p2p.stop();
    a.close();
    f.close();
  }
});
