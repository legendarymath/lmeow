// Review D of the node-wide far fork budget, after the fix round and the
// lead's three changes (2026-12-20, night). Angle: a hostile peer. Each test
// was a FINDING test that passed while its defect existed. Since the second
// fix round each one asserts the right behaviour and is named FIXED. Real
// ChainState, P2P on port 0, raw TCP on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { serializeBlock, toHex } from '../core/index.ts';
import type { Block } from '../core/index.ts';
import { ChainState } from './chain.ts';
import { P2P } from './p2p.ts';
import type { P2POptions } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, feed, mine, openChain, regtest } from './testkit.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A bucket that stays empty once a far block has been checked (see far-budget.test.ts).
const EMPTY = { farBurstMs: 1e-9, farShare: 1e-6 };

function node(chain: ChainState, opts: Partial<P2POptions> = {}) {
  const lines: string[] = [];
  const o: P2POptions = { chain, port: 0, retryMs: 100, log: (l) => lines.push(l), ...opts };
  const p2p = new P2P(o);
  return {
    p2p,
    opts: o,
    lines,
    count: (word: string) => lines.filter((l) => l.startsWith(word)).length,
    has: (text: string) => lines.some((l) => l.includes(text)),
    text: () => lines.join('\n'),
  };
}

type OnGetBlocks = (from: number, count: number, reply: (blocks: Block[]) => void) => void;

// A raw peer. It says hello with `height`. Each getblocks is written to `seen`
// (name and time) and handed to onGetBlocks. Without onGetBlocks it never answers.
async function peer(port: number, height: number, o: { onGetBlocks?: OnGetBlocks; seen?: { name: string; at: number }[]; name?: string } = {}) {
  const sock: Socket = tcpConnect({ host: '127.0.0.1', port });
  sock.setEncoding('utf8');
  sock.on('error', () => {});
  let buf = '';
  const reply = (blocks: Block[]) => {
    if (!sock.destroyed) sock.write(JSON.stringify({ type: 'blocks', blocks: blocks.map((b) => toHex(serializeBlock(b))) }) + '\n');
  };
  sock.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type !== 'getblocks') continue;
      o.seen?.push({ name: o.name ?? '', at: Date.now() });
      o.onGetBlocks?.(msg.fromHeight, msg.count, reply);
    }
  });
  const closed = new Promise<void>((r) => sock.once('close', () => r()));
  await new Promise<void>((r) => sock.once('connect', () => r()));
  sock.write(JSON.stringify({ type: 'hello', magic: regtest.magic, version: 1, height, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'peer-' + Math.random() }) + '\n');
  return {
    sock,
    closed,
    send: (b: Block) => {
      if (!sock.destroyed) sock.write(JSON.stringify({ type: 'block', hex: toHex(serializeBlock(b)) }) + '\n');
    },
  };
}

const serve =
  (chain: Block[]): OnGetBlocks =>
  (from, count, reply) => {
    const at = from - chain[0].header.height;
    reply(at < 0 ? [] : chain.slice(at, at + count));
  };

function lowFork(clock: Clock, own: Block[], name: string, n: number): Block[] {
  const c = openChain(clock);
  feed(c, own.slice(0, 20));
  const out = mine(c, clock, addr(name), n, 7);
  c.close();
  return out;
}

// ---- D1: the single sync place is held for ever by two silent connections ----

// Right behaviour: an honest peer that is ahead gets the sync place within a
// bounded time, whatever other connections claim. Now syncFromAnotherPeer
// always picks the highest claimed height among peers that are not slow, and
// both the no answer drop (part, no ban) and the slow mark (slowUntil) belong to
// the connection. A connection that dials again starts clean. So two
// connections that claim a huge height and never answer take the place in
// turn, each for one sync timeout, and the honest peer is never asked.
// FIXED by P1: syncFromAnotherPeer asks the peer served least recently, so a new connection goes to the back of the line.
test('FIXED two silent connections that claim a huge height and dial again no longer keep an honest peer that is ahead from syncing the node', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const s = openChain(clock);
  feed(s, own);
  const more = mine(s, clock, addr('s'), 5, 2);
  s.close();
  const an = node(a, { syncTimeoutMs: 400 });
  await an.p2p.start();
  let attacking = true;
  const socks: Socket[] = [];
  // A silent attacker connection that dials again the moment it is let go.
  const silent = async (): Promise<void> => {
    const x = await peer(an.p2p.port, 1_000_000);
    socks.push(x.sock);
    x.closed.then(() => {
      if (attacking) void silent();
    });
  };
  try {
    await silent();
    await waitFor(() => an.p2p.syncing(), 2000, 'the first silent sync');
    await silent();
    const hp = await peer(an.p2p.port, 45, { onGetBlocks: serve(own.concat(more)) });
    socks.push(hp.sock);
    // The honest peer syncs the node while the silent connections go on.
    await waitFor(() => a.tip().height === 45, 4000, 'the honest peer to sync the node during the attack');
    assert.ok(attacking);
    await sleep(100);
  } finally {
    attacking = false;
    for (const x of socks) x.destroy();
    await an.p2p.stop();
    a.close();
  }
});

// ---- D2: a turn whose holder never answers lasts the whole sync timeout ----

// Right behaviour: a turn ends after farTurnMaxMs when another peer waits,
// whether or not its holder answers, and the holder waits again. Now the limit
// is only looked at when an answer comes in (onBlocks). A holder that stays
// silent keeps the turn and the sync place until the getblocks timer, 20 s on
// main, ten times the promised 2 s. During that time every other far block is
// put off and no orphan is checked. It is then let go without a ban, dials
// again with its replayed far block and waits for the next age turn.
// FIXED by P2: giveTurn arms a timer for the first answer, and a silent holder is cut when it fires while another peer waits.
test('FIXED a turn holder that never answers loses the turn after its allowance, not the whole sync timeout', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const hc = openChain(clock);
  const real = mine(hc, clock, addr('r'), 30, 9);
  hc.close();
  const junk = lowFork(clock, own, 'x', 5);
  const an = node(a, { ...EMPTY, farTurnMaxMs: 200, syncTimeoutMs: 3000 });
  await an.p2p.start();
  const seen: { name: string; at: number }[] = [];
  const socks: Socket[] = [];
  try {
    const hp = await peer(an.p2p.port, 0, { onGetBlocks: serve(real), seen, name: 'H' });
    socks.push(hp.sock);
    const xp = await peer(an.p2p.port, 0, { seen, name: 'X' });
    socks.push(xp.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peers ready');
    hp.send(real[0]);
    await waitFor(() => an.p2p.farStats().spentMs > 0, 2000, 'the first real block to be checked');
    hp.send(real[1]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the honest peer to wait');
    xp.send(junk[0]);
    await waitFor(() => an.p2p.farStats().waiting === 2, 2000, 'the silent peer to wait');
    an.opts.farShare = 0.05;
    await waitFor(() => seen.some((e) => e.name === 'X'), 10_000, 'the silent peer to get a turn');
    const xAt = seen.find((e) => e.name === 'X')!.at;
    await waitFor(() => seen.some((e) => e.at > xAt && e.name === 'H'), 10_000, 'the honest peer to get the next turn');
    const gap = seen.find((e) => e.at > xAt && e.name === 'H')!.at - xAt;
    // The silent turn lasted about farTurnMaxMs (0.2 s), not the sync timeout (3 s).
    assert.ok(gap < 1500, `gap ${gap} ms`);
    assert.ok(!an.has('no answer to getblocks'), an.text());
  } finally {
    for (const x of socks) x.destroy();
    await an.p2p.stop();
    a.close();
  }
});

// ---- D3: step backs and replays inflate `shown` ----

// Right behaviour: a waiting peer's rank counts the work its fork holds now,
// so shown equals the work of the weighed blocks over the fork's anchor. Now
// offer adds every weighed block to shown and never takes off the blocks a
// step back removes (chain.ts rewind). Each block above the fork's peak buys
// one free step back of up to maxReorgDepth blocks, and blocks weighed before
// and stepped away from count again when they come back. Here five mined
// blocks give a shown of six blocks for a fork that holds three.
// FIXED by P4: the rank uses chain.forkWork, the work the fork holds now, and peer.shown is gone.
test('FIXED a free step back and a replayed block no longer raise the rank above the work the fork holds', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  // A: three blocks from height 20. B: two blocks on A[1], beside A[2] and above it.
  const c = openChain(clock);
  feed(c, own.slice(0, 20));
  const A = mine(c, clock, addr('x'), 3, 7);
  c.close();
  const d = openChain(clock);
  feed(d, own.slice(0, 20).concat(A.slice(0, 2)));
  const B = mine(d, clock, addr('y'), 2, 8);
  d.close();
  const an = node(a, {});
  await an.p2p.start();
  let p: Awaited<ReturnType<typeof peer>> | null = null;
  try {
    p = await peer(an.p2p.port, 0);
    await waitFor(() => an.p2p.peers().length === 1, 2000, 'peer ready');
    const live = () => [...(an.p2p as any).peerSet][0];
    const order = [A[0], A[1], A[2], B[0], B[1], A[2]];
    for (const b of order) {
      p.send(b);
      await sleep(150);
    }
    await waitFor(() => live().slot.probe?.count === 3 && live().slot.probe.ids !== undefined, 3000, 'the fork to hold A[0], A[1], A[2]');
    const held = A[0].header.difficulty + A[1].header.difficulty + A[2].header.difficulty;
    const work = a.forkWork(live().slot);
    assert.equal(work, held, `the rank counts ${work}, the fork holds ${held}`);
    assert.equal(live().shown, undefined, 'there is no shown any more');
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    p?.sock.destroy();
    await an.p2p.stop();
    a.close();
  }
});
