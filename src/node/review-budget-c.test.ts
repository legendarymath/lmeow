// Review C of the node-wide far fork budget (2026-12-20 night), from the side
// of an honest network. Each test was a FINDING test that passed while its
// defect existed. Since the second fix round each one asserts the right
// behaviour and is named FIXED. Real ChainState, P2P on port 0, raw TCP on
// 127.0.0.1, the same scaffolding as far-budget-2.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { blockId, serializeBlock, toHex } from '../core/index.ts';
import type { Block } from '../core/index.ts';
import { ChainState } from './chain.ts';
import { P2P } from './p2p.ts';
import type { P2POptions } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, feed, mine, openChain, regtest } from './testkit.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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

async function peer(port: number, height: number, o: { onGetBlocks?: OnGetBlocks } = {}) {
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
      if (msg.type === 'getblocks') o.onGetBlocks?.(msg.fromHeight, msg.count, reply);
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

// Answers getblocks from a piece of one chain, after `delay` milliseconds.
const serveSlow =
  (chain: Block[], delay: number, max = 50): OnGetBlocks =>
  (from, count, reply) => {
    const at = from - chain[0].header.height;
    setTimeout(() => reply(at < 0 ? [] : chain.slice(at, at + Math.min(count, max))), delay);
  };

const find = (an: { p2p: P2P }, s: Socket) => [...(an.p2p as any).peerSet].find((p: any) => p.socket.remotePort === s.localPort);

// FINDING C1 (high). The turn time limit is measured from giveTurn, and it is
// checked when the answer arrives, before the batch is read. A peer whose
// answer takes longer than farTurnMaxMs (main: 2 s; a batch near the 10 MiB
// cap on a slow link, or a far peer) loses every turn without one block being
// checked, as long as one other peer waits. Two such honest peers wait for
// each other for ever and the node never weighs either fork.
// Right behaviour: a turn reads at least the first answer it asked for. The
// limit should count from the first answer of the turn, or be checked after
// the batch, before the next getblocks.
// FIXED by P2: a turn reads the answer it asked for (the limit is checked after the batch), and a cut peer's allowance grows with its late answer.
test('FIXED C1: two waiting peers whose answers take longer than the turn limit still get their forks checked', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const mk = (name: string, tag: number) => {
    const c = openChain(clock);
    feed(c, own.slice(0, 20));
    const out = mine(c, clock, addr(name), 30, tag);
    c.close();
    return out;
  };
  const f1 = mk('x', 3);
  const f2 = mk('y', 4);
  const an = node(a, { ...EMPTY, farTurnMaxMs: 300 });
  await an.p2p.start();
  const from1: number[] = [];
  const from2: number[] = [];
  const socks: Socket[] = [];
  try {
    const p1 = await peer(an.p2p.port, 0, { onGetBlocks: (f, c, r) => (from1.push(f), serveSlow(f1, 500)(f, c, r)) });
    const p2 = await peer(an.p2p.port, 0, { onGetBlocks: (f, c, r) => (from2.push(f), serveSlow(f2, 500)(f, c, r)) });
    socks.push(p1.sock, p2.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peers ready');
    // The first block of fork 1 is checked and empties the bucket. Both peers then wait.
    p1.send(f1[0]);
    await waitFor(() => an.p2p.farStats().spentMs > 0, 2000, 'the first block to be checked');
    p1.send(f1[1]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'peer 1 to wait');
    p2.send(f2[0]);
    await waitFor(() => an.p2p.farStats().waiting === 2, 2000, 'peer 2 to wait');
    const spent = an.p2p.farStats().spentMs;
    // A roomy budget. Each peer answers in 500 ms, the turn limit is 300 ms.
    an.opts.farShare = 0.5;
    an.opts.farBurstMs = 1000;
    // Each fork is read to its end: the next request goes past its last block (height 50).
    await waitFor(() => from1.includes(51) && from2.includes(51), 20_000, `both forks read: ${from1.join(' ')} / ${from2.join(' ')}`);
    assert.ok(an.p2p.farStats().spentMs > spent, 'blocks were checked');
    assert.ok(find(an, p1.sock).turnMs > 300, 'the allowance of a slow peer grew');
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
  }
});

// FINDING C2 (medium). Once a far fork has shown its work and is stored, the
// rest of its chain is normal blocks that cost the budget nothing. The turn
// is still held after the batch that stored the fork (paid > 0), and the turn
// time limit is checked on the next answer before it is read. So while any
// other peer waits, the sync of the now best chain is put back in the waiting
// line, ranked by one header's difficulty (shown is 0 once nothing is
// weighed). The same holds for a refetch after a long fork showed its work.
// Right behaviour: the turn ends when the slot stops weighing (or on a
// refetch), so normal blocks never wait for a turn.
// FIXED by P5: the turn ends on a refetch and when the slot no longer weighs a fork, so the sync that stores the fork never waits.
test('FIXED C2: the sync of a fork that has just won is not put back in the waiting line', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const c = openChain(clock);
  feed(c, own.slice(0, 20));
  // Wins at its 40th block (twice the 20 blocks it replaces), 60 blocks in all.
  const win = mine(c, clock, addr('w'), 60, 5);
  c.close();
  const j = openChain(clock);
  // Leaves at height 5, so it needs 70 blocks to win and never does with 60.
  feed(j, own.slice(0, 5));
  const junk = mine(j, clock, addr('j'), 60, 6);
  j.close();
  const an = node(a, { ...EMPTY, farTurnMaxMs: 100 });
  await an.p2p.start();
  const fromW: number[] = [];
  const socks: Socket[] = [];
  try {
    // One block per answer, each after 60 ms, so a turn reads one answer and the next one ends it.
    const wp = await peer(an.p2p.port, 0, { onGetBlocks: (f, cnt, r) => (fromW.push(f), serveSlow(win, 60, 1)(f, cnt, r)) });
    const jp = await peer(an.p2p.port, 0, { onGetBlocks: serveSlow(junk, 60, 1) });
    socks.push(wp.sock, jp.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peers ready');
    wp.send(win[0]);
    await waitFor(() => an.p2p.farStats().spentMs > 0, 2000, 'the first block to be checked');
    wp.send(win[1]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the winning peer to wait');
    jp.send(junk[0]);
    await waitFor(() => an.p2p.farStats().waiting === 2, 2000, 'the junk peer to wait');
    an.opts.farShare = 0.5;
    an.opts.farBurstMs = 1000;
    const winTip = toHex(blockId(win[59].header));
    // Watch the winning peer: once its fork is the best chain, does it still wait for turns?
    let waitedAfterWin = 0;
    const end = Date.now() + 40_000;
    while (toHex(a.tip().id) !== winTip && Date.now() < end) {
      const w = find(an, wp.sock);
      if (w && w.wait && a.tip().height > 40 && toHex(blockId(win[a.tip().height - 21].header)) === toHex(a.tip().id)) waitedAfterWin++;
      await sleep(10);
    }
    assert.equal(toHex(a.tip().id), winTip, 'the node reaches the winning tip in the end');
    // Heights asked again after the fork was stored: each one is a normal sync put off.
    const after = fromW.filter((f, i) => f > 60 && fromW.indexOf(f) !== i);
    assert.equal(waitedAfterWin, 0, `the sync of the best chain waited: ${fromW.join(' ')}`);
    assert.deepEqual(after, [], `heights asked again after the win: ${fromW.join(' ')}`);
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
  }
});

// FINDING C3 (low). park hands a weighed fork to any live peer with the same
// address key that weighs nothing. When that peer is another honest node
// behind the same NAT, the fork goes to a node that is not on it, and the
// node that was on it finds nothing parked when it dials again: it weighs
// its fork from the start, and that start counts on the address bill.
// Right behaviour: hand over only to a connection that shows it is on the
// fork (for example a later block that extends it), or keep the slot parked
// as well, so a redial still finds it.
// FIXED by P6: no handover in park; claimParked gives the parked fork only to a connection whose block shows it is on that fork.
test('FIXED C3: the other node behind one address does not get the fork, and the node that redials does', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  mine(a, clock, addr('a'), 40, 1);
  const f = openChain(clock);
  const fork = mine(f, clock, addr('f'), 45, 9);
  f.close();
  const an = node(a, { banLoopback: true, farFreeMs: 1e9 });
  await an.p2p.start();
  let done = 0;
  const serveFork: OnGetBlocks = (from, count, reply) => {
    const out = fork.slice(from - 1, from - 1 + count);
    if (out.length === 0) done++;
    reply(out);
  };
  const socks: Socket[] = [];
  try {
    const x = await peer(an.p2p.port, 45, { onGetBlocks: serveFork });
    socks.push(x.sock);
    await waitFor(() => done === 1 && !an.p2p.syncing(), 10_000, 'the first sync to end');
    assert.notEqual(find(an, x.sock).slot.probe, null, 'node X weighs its fork');
    // Node Y behind the same address, on the node's own chain.
    const y = await peer(an.p2p.port, 0);
    socks.push(y.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'Y ready');
    x.sock.destroy();
    await x.closed;
    await waitFor(() => an.p2p.peers().length === 1, 2000, 'X gone');
    assert.equal(find(an, y.sock).slot.probe, null, 'Y, which is not on the fork, did not get it');
    assert.equal((an.p2p as any).parked.size, 1, 'the fork is parked');
    // X dials again and its sync shows the fork.
    const spent = an.p2p.farStats().spentMs;
    const x2 = await peer(an.p2p.port, 45, { onGetBlocks: serveFork });
    socks.push(x2.sock);
    await waitFor(() => done === 2 && !an.p2p.syncing(), 10_000, 'the second sync to end');
    assert.notEqual(find(an, x2.sock).slot.probe, null, 'X goes on with its fork');
    assert.equal((an.p2p as any).parked.size, 0);
    assert.equal(find(an, y.sock).slot.probe, null);
    assert.equal(an.p2p.farStats().spentMs, spent, 'the blocks weighed before cost nothing');
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
  }
});
