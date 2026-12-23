// Review of the node-wide far fork budget, honest node angle (review a).
// Each test was a FINDING test that passed while its defect existed. Since
// the fixes of 2026-12-20 night each one asserts the right behaviour and is
// named FIXED. Real ChainState, P2P on port 0 and raw TCP sockets on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { serializeBlock, toHex } from '../core/index.ts';
import type { Block } from '../core/index.ts';
import { P2P } from './p2p.ts';
import type { P2POptions } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, mine, openChain, regtest } from './testkit.ts';

// A node with 40 blocks and a far fork of 45 blocks from genesis without twice the work.
function shortFork() {
  const clock = new Clock();
  const a = openChain(clock);
  const f = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const fork = mine(f, clock, addr('f'), 45, 9);
  return { clock, a, f, own, fork };
}

function node(chain: P2POptions['chain'], opts: Partial<P2POptions> = {}) {
  const lines: string[] = [];
  const o: P2POptions = { chain, port: 0, retryMs: 100, log: (l) => lines.push(l), ...opts };
  return { p2p: new P2P(o), opts: o, lines, text: () => lines.join('\n') };
}

async function rawPeer(port: number, height: number, chain: Block[] = [], seen?: string[], name = '') {
  const sock: Socket = tcpConnect({ host: '127.0.0.1', port });
  sock.setEncoding('utf8');
  sock.on('error', () => {});
  const first = chain.length > 0 ? chain[0].header.height : 1;
  let buf = '';
  let empties = 0;
  sock.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (msg.type !== 'getblocks') continue;
      seen?.push(name);
      const at = msg.fromHeight - first;
      const blocks = at < 0 ? [] : chain.slice(at, at + msg.count).map((b) => toHex(serializeBlock(b)));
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

// The right behaviour: while a far peer waits for its turn, the tokens it
// waits for are kept for it. A block with no known parent from another peer is
// then not checked (it is fetched by a sync later, as when the bucket is
// empty). Now an orphan goes whenever the bucket holds more than zero, and a
// turn needs FAR_TURN_MS (50 ms). A steady stream of orphans that costs about
// the refill rate keeps the bucket between 0 and 50 ms for good, and the far
// fork (which may have twice the work) is never fetched.
//
// The state set up here (a waiter, no turn, no sync, 0 < tokens < 50) is the
// one every waiter passes through while the bucket refills: with the default
// share it lasts 250 ms after each deferral. The test sets the tokens
// directly and stops the refill so the moment can be looked at.
// FIXED by fix 1: gate checks no orphan from a peer without the turn while another peer waits.
test('FIXED a block with no known parent is not checked with tokens a waiting far peer needs, and its sender is still asked', async () => {
  const { clock, a, f, fork } = shortFork();
  const z = openChain(clock);
  const orphan = mine(z, clock, addr('z'), 3, 5)[2];
  z.close();
  const an = node(a, { farBurstMs: 60, farShare: 1e-9 });
  await an.p2p.start();
  const seen: string[] = [];
  const far = await rawPeer(an.p2p.port, 0, fork, seen, 'far');
  const other = await rawPeer(an.p2p.port, 0);
  try {
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peers ready');
    (an.p2p as any).farTokens = -1;
    far.send(fork[0]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the far peer to wait');
    (an.p2p as any).farTokens = 20;
    const spent = an.p2p.farStats().spentMs;
    const starts = an.lines.filter((l) => l.startsWith('sync-start')).length;
    other.send(orphan);
    // The orphan is not checked, but its sender is asked for what we lack.
    await waitFor(() => an.lines.filter((l) => l.startsWith('sync-start')).length === starts + 1, 2000, 'a sync with the sender');
    assert.equal(an.p2p.farStats().spentMs, spent, 'the orphan was not checked');
    assert.ok(an.p2p.farStats().tokensMs >= 20, 'the tokens are kept for the waiting peer');
    assert.equal((a as any).orphans.size, 0);
    assert.equal((a as any).passedOrphans.size, 0);
    assert.equal(an.p2p.farStats().waiting, 1);
  } finally {
    far.sock.destroy();
    other.sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

// The right behaviour (rule B): a new connection from the address of a peer
// that hung up while its far fork was weighed goes on with that fork. When
// the old connection dies without a clean close (a home router drops it, the
// laptop sleeps), the node only learns of it at the sync timeout or later,
// so the peer has usually dialed again and said hello by then. Parking
// happens at the close and unparking only at hello, so the new connection
// never gets the slot: the fork is weighed again from its start in a fresh
// slot, and the parked slot sits unused for 30 minutes.
// FIXED by fix 8, now through P6: the fork is parked at the close, and the live connection claims it with the first block it shows of that fork.
test('FIXED a peer that dials again before its old connection closes gets the weighed fork', async () => {
  const { a, f, fork } = shortFork();
  const an = node(a, { banLoopback: true, farFreeMs: 1e9 });
  await an.p2p.start();
  const one = await rawPeer(an.p2p.port, 45, fork);
  let two: Awaited<ReturnType<typeof rawPeer>> | null = null;
  try {
    await waitFor(() => one.empties() === 1 && !an.p2p.syncing(), 10_000, 'the first sync to end');
    // The same host dials again and says hello while the old connection is still open.
    two = await rawPeer(an.p2p.port, 0);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'the second connection to be ready');
    one.sock.destroy();
    await one.closed;
    await waitFor(() => an.p2p.peers().length === 1, 2000, 'the first connection to end');
    const parked = (an.p2p as any).parked as Map<string, unknown>;
    assert.equal(parked.size, 1, 'the weighed fork is parked');
    const live = [...(an.p2p as any).peerSet][0];
    // The first block of the fork it showed before: the live connection claims the fork, and the block costs nothing.
    const spent = an.p2p.farStats().spentMs;
    two.send(fork[0]);
    await waitFor(() => parked.size === 0, 2000, 'the fork to be claimed');
    assert.notEqual(live.slot.probe, null, 'the live connection from the same address has the weighed fork');
    assert.ok(an.lines.some((l) => l.startsWith('fork-claimed')), an.text());
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(an.p2p.farStats().spentMs, spent, 'the block was not checked again');
    assert.equal(an.lines.filter((l) => l.startsWith('peer-dropped')).length, 0, an.text());
  } finally {
    one.sock.destroy();
    two?.sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});
