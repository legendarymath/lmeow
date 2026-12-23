// Third review of the far fork work (2026-12-20, late evening). The reviewer
// wrote the FIXED tests so that each passed while its defect existed. The
// defect is fixed, and each test now asserts the right behaviour.
// Report: docs/reviews/node-gaps-review-3.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { serializeBlock, toHex } from '../core/index.ts';
import type { Block } from '../core/index.ts';
import { ChainState } from './chain.ts';
import type { AcceptResult, ForkSlot } from './chain.ts';
import { P2P } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, feed, mine, mineOne, openChain, regtest } from './testkit.ts';

function started(r: AcceptResult): boolean {
  return r.status === 'weighed' && r.started === true;
}

// A node with 40 blocks, a far fork block x at height 30 (on block 29), and
// three blocks k1, k2, k3 that all build on x.
function threeChildren() {
  const clock = new Clock();
  const a = ChainState.open({ params: regtest, dataDir: ':memory:', now: clock.now });
  const own = mine(a, clock, addr('a'), 40, 1);
  const f = openChain(clock);
  feed(f, own.slice(0, 29));
  const x = mineOne(f, clock, addr('f'), 9).block;
  f.close();
  const kids: Block[] = [];
  for (const [i, name] of ['p', 'q', 'r'].entries()) {
    const c = openChain(clock);
    feed(c, [...own.slice(0, 29), x]);
    kids.push(mineOne(c, clock, addr(name), 20 + i).block);
    c.close();
  }
  return { a, x, k1: kids[0], k2: kids[1], k3: kids[2] };
}

// Finding 1. connectOrphans weighs orphans that any peer left in the shared
// pool inside the slot of the peer whose block was their parent. Two sibling
// orphans k1 and k2 on x, left by another peer, make the slot step back once
// while x is connected. That uses up the free step of the slot's own peer, so
// its first own step back (k3, also on x) was counted as a far fork start.
// Now a step back caused by blocks the slot's peer never sent does not use up
// its free step, so k3 is weighed without started.
test('FIXED sibling orphans left by another peer do not use up the honest peer\'s free step back', () => {
  const { a, x, k1, k2, k3 } = threeChildren();
  const other: ForkSlot = { probe: null };
  const honest: ForkSlot = { probe: null };
  try {
    assert.equal(a.acceptBlock(k1, { slot: other }).status, 'orphan');
    assert.equal(a.acceptBlock(k2, { slot: other }).status, 'orphan');
    // The honest peer starts its fork with x. Both orphans are weighed in its slot.
    assert.ok(started(a.acceptBlock(x, { slot: honest })));
    const r = a.acceptBlock(k3, { slot: honest });
    assert.ok(r.status === 'weighed' && !started(r), `the honest peer's first step back is free: ${JSON.stringify(r)}`);
    // Its second one before the fork has grown counts, as for any peer.
    assert.ok(started(a.acceptBlock(k1, { slot: honest })));
  } finally {
    a.close();
  }
});

// Control for finding 1: the same honest sequence without planted orphans.
// x, k1 from the honest peer, then k3: one step back, free.
test('control: without planted orphans the honest peer\'s first step back is free', () => {
  const { a, x, k1, k3 } = threeChildren();
  const honest: ForkSlot = { probe: null };
  try {
    assert.ok(started(a.acceptBlock(x, { slot: honest })));
    assert.equal(a.acceptBlock(k1, { slot: honest }).status, 'weighed');
    const r = a.acceptBlock(k3, { slot: honest });
    assert.ok(r.status === 'weighed' && !started(r), JSON.stringify(r));
  } finally {
    a.close();
  }
});

async function loosePeer(p2p: P2P) {
  const sock: Socket = tcpConnect({ host: '127.0.0.1', port: p2p.port });
  sock.setEncoding('utf8');
  sock.on('error', () => {});
  sock.on('data', () => {});
  const closed = new Promise<void>((r) => sock.once('close', () => r()));
  await new Promise<void>((r) => sock.once('connect', () => r()));
  sock.write(JSON.stringify({ type: 'hello', magic: regtest.magic, version: 1, height: 0, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'peer-' + Math.random() }) + '\n');
  await waitFor(() => p2p.peers().length === 1, 2000, 'peer ready');
  return { sock, closed, send: (blk: Block) => sock.write(JSON.stringify({ type: 'block', hex: toHex(serializeBlock(blk)) }) + '\n') };
}

// Finding 1 over the network, with no free processor time (farFreeMs 0, the
// state of a bill that already holds two seconds). The orphans come from
// another slot, standing in for another peer. The honest peer sends x and then
// its own k3, two blocks of one honest fork with one step back. It used to be
// dropped and banned. It stays connected and unbanned.
test('FIXED network: an honest peer that sends x then one sibling stays connected although another peer left two orphans on x', async () => {
  const { a, x, k1, k2, k3 } = threeChildren();
  const other: ForkSlot = { probe: null };
  assert.equal(a.acceptBlock(k1, { slot: other }).status, 'orphan');
  assert.equal(a.acceptBlock(k2, { slot: other }).status, 'orphan');
  const lines: string[] = [];
  const p2p = new P2P({ chain: a, port: 0, retryMs: 100, log: (l) => lines.push(l), banLoopback: true, farFreeMs: 0 });
  await p2p.start();
  const peer = await loosePeer(p2p);
  try {
    peer.send(x);
    peer.send(k3);
    await Promise.race([peer.closed, new Promise((r) => setTimeout(r, 800))]);
    assert.equal(lines.filter((l) => l.startsWith('peer-dropped')).length, 0, lines.join('\n'));
    assert.equal(p2p.peers().length, 1);
    assert.deepEqual(p2p.bannedAddresses(), []);
  } finally {
    peer.sock.destroy();
    await p2p.stop();
    a.close();
  }
});
