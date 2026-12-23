// Node review M3. A fork that leaves the best chain more than maxReorgDepth
// below the top is weighed in memory. It reaches the disk only once it has
// shown twice the work of the blocks it would replace. A block with no known
// parent has to carry its own proof of work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import { blockId, powHash, powMeetsTarget, serializeBlock, toHex } from '../core/index.ts';
import type { Block, Params } from '../core/index.ts';
import { ChainState } from './chain.ts';
import type { AcceptResult, ChainOptions, ForkSlot } from './chain.ts';
import { P2P } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, feed, mine, mineOne, openChain, regtest } from './testkit.ts';

function open(clock: Clock, farFork?: ChainOptions['farFork'], params: Params = regtest): ChainState {
  return ChainState.open({ params, dataDir: ':memory:', now: clock.now, farFork });
}

function stored(chain: ChainState): number {
  return Number((chain as any).store.db.prepare('SELECT COUNT(*) AS n FROM blocks').get().n);
}

function events(chain: ChainState, name: string): any[] {
  const seen: any[] = [];
  chain.on(name, (e) => seen.push(e));
  return seen;
}

function codeOf(r: AcceptResult): string {
  return r.status === 'rejected' ? r.code : r.status;
}

// A node with `own` blocks, and a second chain from genesis with at least twice its work.
function heavyFork(own: number, farFork?: ChainOptions['farFork']) {
  const clock = new Clock();
  const a = open(clock, farFork);
  const f = openChain(clock);
  mine(a, clock, addr('a'), own, 1);
  const fork: Block[] = [];
  while (f.tip().chainWork < 2n * a.tip().chainWork) fork.push(mineOne(f, clock, addr('f'), 9).block);
  return { clock, a, f, fork };
}

test('a far fork with twice the work: nothing is stored while it is weighed, then all of it is stored and adopted', () => {
  const { a, f, fork } = heavyFork(20);
  try {
    const before = stored(a);
    let at = -1;
    for (let i = 0; i < fork.length && at < 0; i++) {
      const r = a.acceptBlock(fork[i]);
      if (r.status === 'weighed') {
        assert.equal(r.refetchFrom, undefined);
        assert.equal(stored(a), before, `block ${i + 1} of the fork was weighed, not stored`);
        assert.equal(a.tip().height, 20);
      } else {
        assert.ok(r.status === 'accepted' && r.newTip && r.reorgDepth === 20, JSON.stringify(r));
        at = i;
      }
    }
    assert.ok(at > 20, 'the switch came, and it took more blocks than the chain it replaced');
    assert.equal(stored(a), before + at + 1);
    assert.ok(feed(a, fork.slice(at + 1)).every((r) => r.status === 'accepted' && r.newTip));
    assert.equal(toHex(a.tip().id), toHex(f.tip().id));
    assert.ok(fork.every((b) => a.hasBlock(blockId(b.header))));
  } finally {
    a.close();
    f.close();
  }
});

test('a far fork too large to wait in memory is weighed by its ids, then asked for again and stored', () => {
  const { a, f, fork } = heavyFork(20, { bodyBytes: 0 });
  try {
    const before = stored(a);
    let at = -1;
    for (let i = 0; i < fork.length && at < 0; i++) {
      const r = a.acceptBlock(fork[i]);
      assert.equal(r.status, 'weighed', `block ${i + 1}: ${JSON.stringify(r)}`);
      assert.equal(stored(a), before);
      if (r.status === 'weighed' && r.refetchFrom !== undefined) {
        assert.equal(r.refetchFrom, 1);
        at = i;
      }
    }
    assert.ok(at > 20, 'the fork showed its work');
    assert.equal(a.tip().height, 20, 'the tip has not moved yet');

    // The second pass. The blocks the node weighed are stored this time.
    const again = feed(a, fork.slice(0, at + 1));
    assert.ok(again.every((r) => r.status === 'accepted'), JSON.stringify(again.find((r) => r.status !== 'accepted')));
    const last = again[at];
    assert.ok(last.status === 'accepted' && last.newTip && last.reorgDepth === 20);
    assert.ok(feed(a, fork.slice(at + 1)).every((r) => r.status === 'accepted' && r.newTip));
    assert.equal(toHex(a.tip().id), toHex(f.tip().id));
  } finally {
    a.close();
    f.close();
  }
});

test('other blocks at the heights of a weighed fork are not stored on the second pass', () => {
  const { clock, a, fork } = heavyFork(20, { bodyBytes: 0 });
  const g = openChain(clock);
  try {
    let at = -1;
    for (let i = 0; i < fork.length && at < 0; i++) {
      const r = a.acceptBlock(fork[i]);
      if (r.status === 'weighed' && r.refetchFrom !== undefined) at = i;
    }
    assert.ok(at > 0);
    const before = stored(a);
    // A different fork from genesis, never weighed.
    const other = mine(g, clock, addr('g'), 5, 3);
    assert.ok(feed(a, other).every((r) => r.status === 'weighed' && r.refetchFrom === undefined));
    assert.equal(stored(a), before);
  } finally {
    a.close();
    g.close();
  }
});

test('a far fork ahead of the tip without twice the work raises the same warning as before, and none of it is stored', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const f = openChain(clock);
  try {
    mine(a, clock, addr('a'), 40, 1);
    const fork = mine(f, clock, addr('f'), 45, 9);
    assert.ok(f.tip().chainWork > a.tip().chainWork && f.tip().chainWork < 2n * a.tip().chainWork);
    const refused = events(a, 'reorg-refused');
    const before = stored(a);
    assert.ok(feed(a, fork).every((r) => r.status === 'weighed'));
    assert.equal(stored(a), before);
    assert.equal(a.tip().height, 40);
    assert.ok(refused.length > 0 && refused.length <= 5, `${refused.length} warnings`);
    const ev = refused[refused.length - 1];
    assert.equal(ev.reason, 'rewrite-limit');
    assert.equal(ev.depth, 40);
    assert.equal(ev.settledDepth, 40);
    assert.equal(ev.forkTip.height, 45);
  } finally {
    a.close();
    f.close();
  }
});

test('the node holds ids for a limited number of weighed blocks: a longer fork is refused and stays refused', () => {
  const clock = new Clock();
  const a = open(clock, { blocks: 10 });
  const f = openChain(clock);
  try {
    mine(a, clock, addr('a'), 40, 1);
    const fork = mine(f, clock, addr('f'), 15, 9);
    const before = stored(a);
    const r = feed(a, fork).map(codeOf);
    assert.deepEqual(r.slice(0, 10), Array(10).fill('weighed'));
    // Past the limit the same slot keeps following the fork and gives the same answer.
    assert.deepEqual(r.slice(10), Array(5).fill('fork-too-long'));
    assert.equal(stored(a), before);
    assert.equal((a as any).probeBlocks, 0, 'the ids were given back');
    assert.equal((a as any).orphans.size, 0);
  } finally {
    a.close();
    f.close();
  }
});

test('when the node is out of room, the fork with the least work per block gives way', () => {
  const clock = new Clock();
  const a = open(clock, { blocks: 10 });
  const cheap = openChain(clock);
  const heavy = openChain(clock);
  try {
    const own = mine(a, clock, addr('a'), 40, 1);
    // A fork from height 20, where the difficulty has fallen to its lowest.
    feed(cheap, own.slice(0, 20));
    const light = mine(cheap, clock, addr('c'), 9, 7);
    // A fork from genesis, whose first blocks carry the high starting difficulty.
    const dense = mine(heavy, clock, addr('h'), 6, 9);
    assert.ok(dense[0].header.difficulty > 4n * light[0].header.difficulty);

    const one: ForkSlot = { probe: null };
    const two: ForkSlot = { probe: null };
    for (const b of light.slice(0, 8)) assert.equal(a.acceptBlock(b, { slot: one }).status, 'weighed');
    assert.equal(a.acceptBlock(dense[0], { slot: two }).status, 'weighed');
    assert.equal(a.acceptBlock(dense[1], { slot: two }).status, 'weighed');
    // The eleventh weighed block. The cheap fork loses its place, the dense one goes on.
    assert.equal(a.acceptBlock(dense[2], { slot: two }).status, 'weighed');
    assert.equal(codeOf(a.acceptBlock(light[8], { slot: one })), 'fork-too-long');
    assert.equal(a.acceptBlock(dense[3], { slot: two }).status, 'weighed');
    assert.equal((a as any).probeBlocks, 4);

    // A peer that leaves gives its room back.
    a.releaseFork(two);
    assert.equal((a as any).probeBlocks, 0);
    assert.equal(two.probe, null);
  } finally {
    a.close();
    cheap.close();
    heavy.close();
  }
});

test('one caller cannot disturb the fork another caller is showing', () => {
  const { a, f, fork } = heavyFork(20);
  try {
    const one: ForkSlot = { probe: null };
    const two: ForkSlot = { probe: null };
    let adopted = false;
    for (let i = 0; i < fork.length && !adopted; i++) {
      const r = a.acceptBlock(fork[i], { slot: one });
      adopted = r.status === 'accepted';
      // A second caller starts the same fork over and over.
      if (!adopted && i % 7 === 0) assert.equal(a.acceptBlock(fork[0], { slot: two }).status, 'weighed');
    }
    assert.ok(adopted);
    assert.ok(a.tip().height > 20);
    assert.equal(toHex(blockId(a.headerAt(1)!)), toHex(blockId(fork[0].header)));
  } finally {
    a.close();
    f.close();
  }
});

test('a block with no known parent needs its own proof of work', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const c = openChain(clock);
  try {
    const blocks = mine(a, clock, addr('a'), 6, 1);
    const orphan = blocks[3];

    let nonce = orphan.header.nonce + 1n;
    while (powMeetsTarget(powHash(regtest, { ...orphan.header, nonce }), orphan.header.difficulty)) nonce++;
    assert.equal(codeOf(c.acceptBlock({ header: { ...orphan.header, nonce }, txs: orphan.txs })), 'bad-pow');

    // A claimed difficulty below the lowest one makes the puzzle easy. No valid block has it.
    const low = { ...orphan.header, difficulty: regtest.minDifficulty - 1n };
    assert.equal(codeOf(c.acceptBlock({ header: low, txs: orphan.txs })), 'bad-difficulty');
    assert.equal((c as any).orphans.size, 0);

    assert.equal(c.acceptBlock(orphan).status, 'orphan');
    assert.equal((c as any).orphans.size, 1);
  } finally {
    a.close();
    c.close();
  }
});

test('a cheap block with no known parent is answered but not kept', () => {
  // A high starting difficulty, so the blocks a few heights up are over 64 times cheaper than the tip of a new node.
  const steep: Params = { ...regtest, genesisDifficulty: 100_000n };
  const clock = new Clock();
  const a = open(clock, undefined, steep);
  const c = open(clock, undefined, steep);
  try {
    const blocks = mine(a, clock, addr('a'), 44, 1);
    const cheapBlock = blocks[43];
    assert.ok(cheapBlock.header.difficulty * 64n < c.tip().header.difficulty);
    assert.equal(c.acceptBlock(cheapBlock).status, 'orphan');
    assert.equal((c as any).orphans.size, 0);
    // Sent again, it gets the same answer from a list of ids, without a second puzzle check.
    assert.equal((c as any).passedOrphans.size, 1);
    assert.equal(c.acceptBlock(cheapBlock).status, 'orphan');
    assert.equal((c as any).passedOrphans.size, 1);

    const dear = blocks[1];
    assert.ok(dear.header.difficulty * 64n >= c.tip().header.difficulty);
    assert.equal(c.acceptBlock(dear).status, 'orphan');
    assert.equal((c as any).orphans.size, 1);
    // The parent arrives and the kept block connects.
    assert.equal(c.acceptBlock(blocks[0]).status, 'accepted');
    assert.equal(c.tip().height, 2);
    // The list is no verdict on the cheap block. When its parents are here it connects like any other.
    for (const b of blocks.slice(2, 43)) assert.equal(c.acceptBlock(b).status, 'accepted');
    assert.equal(c.acceptBlock(cheapBlock).status, 'accepted');
    assert.equal(c.tip().height, 44);
  } finally {
    a.close();
    c.close();
  }
});

// ---- over the network ----

// farFreeMs 0: these forks cost microseconds, and the tests are about the count, not about the free time.
function node(chain: ChainState) {
  const lines: string[] = [];
  const p2p = new P2P({ chain, port: 0, retryMs: 100, log: (l) => lines.push(l), farFreeMs: 0, farPasses: 1 });
  return { p2p, lines, count: (word: string) => lines.filter((l) => l.startsWith(word)).length };
}

test('network: a node on a short chain weighs a heavier far fork, asks for it again and adopts it', async () => {
  const { a, f, fork } = heavyFork(20, { bodyBytes: 0 });
  const an = node(a);
  const fn = node(f);
  await an.p2p.start();
  await fn.p2p.start();
  try {
    const before = stored(a);
    an.p2p.connect('127.0.0.1', fn.p2p.port);
    await waitFor(() => toHex(a.tip().id) === toHex(f.tip().id), 20_000, 'the node to adopt the heavier chain');
    await waitFor(() => !an.p2p.syncing(), 5000, 'sync to finish');
    assert.equal(an.count('sync-refetch'), 1, an.lines.join('\n'));
    assert.equal(an.count('peer-dropped'), 0, an.lines.join('\n'));
    assert.equal(stored(a), before + fork.length);
    assert.equal(an.p2p.peers().length, 1);
  } finally {
    await an.p2p.stop();
    await fn.p2p.stop();
    a.close();
    f.close();
  }
});

test('network: a far fork without twice the work is not stored, the peer is kept, and its next block starts no new sync', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const f = openChain(clock);
  mine(a, clock, addr('a'), 40, 1);
  mine(f, clock, addr('f'), 45, 9);
  const an = node(a);
  const fn = node(f);
  await an.p2p.start();
  await fn.p2p.start();
  try {
    const before = stored(a);
    const refused = events(a, 'reorg-refused');
    an.p2p.connect('127.0.0.1', fn.p2p.port);
    await waitFor(() => an.count('sync-refused') === 1, 10_000, 'the sync to end in a refusal');
    assert.equal(stored(a), before);
    assert.equal(a.tip().height, 40);
    const seen = refused.length;
    assert.ok(seen > 0);

    // The peer finds one more block on its fork. The node weighs it on top of what it has.
    mineOne(f, clock, addr('f'), 9);
    await waitFor(() => refused.length === seen + 1, 5000, 'the new block to be weighed');
    assert.equal(refused[refused.length - 1].forkTip.height, 46);
    assert.equal(an.count('sync-start'), 1, an.lines.join('\n'));
    assert.equal(an.count('peer-dropped'), 0);
    assert.equal(stored(a), before);
    assert.equal(an.p2p.peers().length, 1);
  } finally {
    await an.p2p.stop();
    await fn.p2p.stop();
    a.close();
    f.close();
  }
});

// Before the review of 2026-12-20 the second sync weighed the whole fork again
// and the peer was dropped for it. Now the node knows the blocks it has weighed,
// so the second sync costs nothing and is no fault. A peer that does make the
// node weigh a fork from its start twice is covered in review-gaps.test.ts.
test('network: a second sync over a far fork the node has weighed costs nothing and is no fault', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const f = openChain(clock);
  const z = openChain(clock);
  mine(a, clock, addr('a'), 40, 1);
  const fork = mine(f, clock, addr('f'), 45, 9);
  // A block whose parent the node does not know. It makes the node start a sync.
  const bait = mine(z, clock, addr('z'), 3, 5)[2];
  const an = node(a);
  await an.p2p.start();
  const sock = tcpConnect({ host: '127.0.0.1', port: an.p2p.port });
  try {
    const before = stored(a);
    let empties = 0;
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (msg.type !== 'getblocks') continue;
        const blocks = fork.slice(msg.fromHeight - 1, msg.fromHeight - 1 + msg.count).map((b) => toHex(serializeBlock(b)));
        if (blocks.length === 0) empties++;
        sock.write(JSON.stringify({ type: 'blocks', blocks }) + '\n');
      }
    });
    await new Promise<void>((r) => sock.once('connect', () => r()));
    sock.write(JSON.stringify({ type: 'hello', magic: regtest.magic, version: 1, height: 45, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'fork' }) + '\n');
    await waitFor(() => empties === 1 && !an.p2p.syncing(), 10_000, 'the first sync to end');
    assert.equal(an.count('peer-dropped'), 0, 'one far fork that falls short is a refusal, not a fault');

    sock.write(JSON.stringify({ type: 'block', hex: toHex(serializeBlock(bait)) }) + '\n');
    await waitFor(() => an.count('sync-start') === 2 && empties === 2 && !an.p2p.syncing(), 10_000, 'the second sync to end');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(an.count('peer-dropped'), 0, an.lines.join('\n'));
    assert.equal(an.p2p.peers().length, 1);
    assert.equal(stored(a), before);
    assert.equal(a.tip().height, 40);
  } finally {
    sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
    z.close();
  }
});

test('network: a peer that starts a second far fork with loose blocks is dropped', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const f = openChain(clock);
  const g = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const one = mine(f, clock, addr('f'), 2, 9);
  // The second fork leaves the node's chain at another block. A second start on
  // the same block would be a race, which review-gaps.test.ts covers.
  feed(g, own.slice(0, 5));
  const two = mine(g, clock, addr('g'), 1, 3);
  const an = node(a);
  await an.p2p.start();
  const sock = tcpConnect({ host: '127.0.0.1', port: an.p2p.port });
  try {
    const before = stored(a);
    sock.on('error', () => {});
    sock.resume();
    const closed = new Promise<void>((r) => sock.once('close', () => r()));
    const send = (b: Block) => sock.write(JSON.stringify({ type: 'block', hex: toHex(serializeBlock(b)) }) + '\n');
    sock.write(JSON.stringify({ type: 'hello', magic: regtest.magic, version: 1, height: 0, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'loose' }) + '\n');
    await waitFor(() => an.p2p.peers().length === 1, 2000, 'peer ready');

    // The first far fork is weighed, and so is its next block. Sending the last block again changes nothing.
    send(one[0]);
    send(one[1]);
    send(one[1]);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(an.count('peer-dropped'), 0, an.lines.join('\n'));
    assert.equal(an.p2p.peers().length, 1);

    // A second far fork from the same peer.
    send(two[0]);
    await closed;
    assert.ok(an.lines.some((l) => l.startsWith('peer-dropped') && l.includes('far fork again')), an.lines.join('\n'));
    assert.equal(stored(a), before);
  } finally {
    sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
    g.close();
  }
});
