// The second fix round of 2026-12-20 night: the order of normal syncs (P1),
// the deadline for the first answer of a turn (P2), the slow mark kept under
// the address key (P3), a parked fork claimed only by a peer on that fork
// (P6), a slow peer asked when nothing else starts (P7), and the resume height
// used only while the slow mark lasts (P8). Real ChainState, P2P on port 0,
// raw TCP on loopback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { serializeBlock, toHex } from '../core/index.ts';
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

type OnGetBlocks = (from: number, count: number, reply: (blocks: Block[]) => void, sock: Socket) => void;

// A raw peer. It says hello with `height`. Each getblocks is written to `seen`
// under `name` and handed to onGetBlocks. Without onGetBlocks it never answers.
async function peer(port: number, height: number, o: { onGetBlocks?: OnGetBlocks; seen?: string[]; name?: string; local?: string } = {}) {
  const sock: Socket = tcpConnect({ host: '127.0.0.1', port, localAddress: o.local });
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
      o.seen?.push(o.name ?? '');
      o.onGetBlocks?.(msg.fromHeight, msg.count, reply, sock);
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
  (chain: Block[], delay = 0): OnGetBlocks =>
  (from, count, reply) => {
    const at = from - chain[0].header.height;
    const out = at < 0 ? [] : chain.slice(at, at + count);
    if (delay > 0) setTimeout(() => reply(out), delay);
    else reply(out);
  };

const find = (an: { p2p: P2P }, s: Socket) => [...(an.p2p as any).peerSet].find((p: any) => p.socket.remotePort === s.localPort);

// A node with 40 blocks, and a chain that goes on from them to 45.
function ahead() {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const s = openChain(clock);
  feed(s, own);
  const more = mine(s, clock, addr('s'), 5, 2);
  s.close();
  return { clock, a, own, more };
}

// A made up block at height h whose parent nobody has.
const fakeAt = (own: Block[], h: number): Block => ({ header: { ...own[0].header, height: h, prevId: new Uint8Array(randomBytes(32)) }, txs: own[0].txs });

// ---- P1: the peer served least recently goes first ----

test('P1: an honest peer that is ahead gets the sync place within one round while other connections stall and dial again', async () => {
  const { a, own, more } = ahead();
  const an = node(a, { syncTimeoutMs: 600 });
  await an.p2p.start();
  let attacking = true;
  const socks: Socket[] = [];
  // A connection that claims a huge height, answers twice with made up blocks
  // that move nothing, then hangs up and dials again.
  const dripper = async (): Promise<void> => {
    let n = 0;
    const x = await peer(an.p2p.port, 1_000_000, {
      onGetBlocks: (from, _c, reply, sock) => {
        if (++n > 2) return void sock.destroy();
        setTimeout(() => reply([fakeAt(own, from)]), 150);
      },
    });
    socks.push(x.sock);
    x.closed.then(() => {
      if (attacking) void dripper();
    });
  };
  try {
    await dripper();
    await waitFor(() => an.p2p.syncing(), 2000, 'the first dripping sync');
    await dripper();
    const hp = await peer(an.p2p.port, 45, { onGetBlocks: serve(own.concat(more)) });
    socks.push(hp.sock);
    const before = an.count('sync-start');
    await waitFor(() => a.tip().height === 45, 4000, 'the honest peer to sync the node during the attack');
    // The honest peer's sync came at most after the two drippers had theirs.
    const starts = an.lines.filter((l) => l.startsWith('sync-start'));
    const honest = starts.findIndex((l, i) => i >= before && l.includes('peerHeight=45'));
    assert.ok(honest !== -1 && honest - before <= 2, starts.slice(before).join('\n'));
    assert.ok(attacking);
  } finally {
    attacking = false;
    for (const x of socks) x.destroy();
    await an.p2p.stop();
    a.close();
  }
});

// ---- P2: the first answer of a turn has a deadline ----

// Since review E: the request of a turn that was cut stays open, and the next
// turn from the same height waits for that answer and sends no second request.
test('P2: a slow honest turn holder is cut, its request stays open, its allowance grows and its answer is read', async () => {
  const { clock, a, own } = ahead();
  const hc = openChain(clock);
  const real = mine(hc, clock, addr('r'), 30, 9);
  hc.close();
  const c = openChain(clock);
  feed(c, own.slice(0, 20));
  const junk = mine(c, clock, addr('x'), 30, 7);
  c.close();
  const an = node(a, { ...EMPTY, farTurnMaxMs: 200 });
  await an.p2p.start();
  const hFrom: number[] = [];
  const socks: Socket[] = [];
  try {
    // The honest peer answers each getblocks in 400 ms, twice its first allowance.
    const hp = await peer(an.p2p.port, 0, { onGetBlocks: (f, n, r, s) => (hFrom.push(f), serve(real, 400)(f, n, r, s)) });
    const jp = await peer(an.p2p.port, 0, { onGetBlocks: serve(junk, 50) });
    socks.push(hp.sock, jp.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peers ready');
    hp.send(real[0]);
    await waitFor(() => an.p2p.farStats().spentMs > 0, 2000, 'the first real block to be checked');
    hp.send(real[1]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the honest peer to wait');
    jp.send(junk[0]);
    await waitFor(() => an.p2p.farStats().waiting === 2, 2000, 'the junk peer to wait');
    an.opts.farShare = 0.5;
    an.opts.farBurstMs = 1000;
    // The honest fork is read past its first asked height.
    await waitFor(() => hFrom.some((f) => f > 2), 15_000, `the honest fork to be read: ${hFrom.join(' ')}`);
    // The open request is not sent twice. One answer is thrown away at most: the
    // one that comes while another peer has the turn. Then the allowance covers it.
    assert.ok(hFrom.filter((f) => f === 2).length <= 2, `asked from the first height twice at most: ${hFrom.join(' ')}`);
    const h = find(an, hp.sock);
    assert.ok(h.turnMs >= 600, `the allowance grew: ${h.turnMs}`);
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
  }
});

// Since review E: a second cut alone parts nobody. A peer is let go for
// silence when its request has been open for the whole getblocks timeout.
test('P2: a silent turn holder is cut after its allowance each turn, gets no second request, and is let go at the getblocks timeout', async () => {
  const { clock, a, own } = ahead();
  const hc = openChain(clock);
  const real = mine(hc, clock, addr('r'), 30, 9);
  hc.close();
  const c = openChain(clock);
  feed(c, own.slice(0, 20));
  const junk = mine(c, clock, addr('x'), 5, 7);
  c.close();
  const an = node(a, { ...EMPTY, farTurnMaxMs: 200, syncTimeoutMs: 1_500 });
  await an.p2p.start();
  const xAsked: number[] = [];
  const hAsked: number[] = [];
  const socks: Socket[] = [];
  try {
    // The honest peer shows one block per answer, so its fork takes many turns.
    const hp = await peer(an.p2p.port, 0, { onGetBlocks: (f, n, r, s) => (hAsked.push(Date.now()), serve(real)(f, 1, r, s)) });
    const xp = await peer(an.p2p.port, 0, { onGetBlocks: () => void xAsked.push(Date.now()) });
    socks.push(hp.sock, xp.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peers ready');
    hp.send(real[0]);
    await waitFor(() => an.p2p.farStats().spentMs > 0, 2000, 'the first real block to be checked');
    hp.send(real[1]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the honest peer to wait');
    xp.send(junk[0]);
    await waitFor(() => an.p2p.farStats().waiting === 2, 2000, 'the silent peer to wait');
    an.opts.farShare = 0.05;
    await xp.closed;
    assert.ok(an.has('no answer to getblocks'), an.text());
    const open = Date.now() - xAsked[0];
    assert.equal(xAsked.length, 1, 'one request, left open: a peer that has not answered gets no second one');
    // Let go when its request had been open for the getblocks timeout, not before and not long after.
    assert.ok(open >= 1_400 && open < 4_000, `${open} ms`);
    // The honest peer had turns while that request was open.
    assert.ok(hAsked.filter((t) => t > xAsked[0]).length >= 2, `honest turns meanwhile: ${hAsked.filter((t) => t > xAsked[0]).length}`);
    assert.deepEqual(an.p2p.bannedAddresses(), [], 'no ban');
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
  }
});

// ---- P3: the slow mark is kept under the address key ----

test('P3: a peer that brought nothing and dials again from the same address key is still asked last', async () => {
  const { clock, a, own } = ahead();
  // B brings one block. H goes on from it to 45.
  const bc = openChain(clock);
  feed(bc, own);
  const tail = mine(bc, clock, addr('b'), 5, 2);
  bc.close();
  // banLoopback gives loopback addresses a key. The dripper dials from 127.0.0.2, the others from 127.0.0.1.
  const an = node(a, { syncTimeoutMs: 800, banLoopback: true });
  await an.p2p.start();
  const seen: string[] = [];
  const socks: Socket[] = [];
  const drip: OnGetBlocks = (from, _c, reply) => void setTimeout(() => reply([fakeAt(own, from)]), 250);
  try {
    const d = await peer(an.p2p.port, 1_000_000, { onGetBlocks: drip, local: '127.0.0.2' });
    socks.push(d.sock);
    await waitFor(() => an.has('sync-slow'), 5000, 'the dripping sync to be cut');
    d.sock.destroy();
    await d.closed;
    // B holds the sync place for a moment with a slow, honest answer.
    const b = await peer(an.p2p.port, 41, { onGetBlocks: serve(own.concat(tail.slice(0, 1)), 400), seen, name: 'B' });
    socks.push(b.sock);
    await waitFor(() => seen.includes('B'), 2000, 'the sync with B');
    // The dripper dials again, then the honest peer H says hello after it.
    const d2 = await peer(an.p2p.port, 1_000_000, { onGetBlocks: drip, seen, name: 'D', local: '127.0.0.2' });
    socks.push(d2.sock);
    const h = await peer(an.p2p.port, 45, { onGetBlocks: serve(own.concat(tail)), seen, name: 'H' });
    socks.push(h.sock);
    await waitFor(() => a.tip().height === 45, 8000, 'H to sync the node');
    const firstD = seen.indexOf('D');
    const firstH = seen.indexOf('H');
    assert.ok(firstH !== -1 && (firstD === -1 || firstH < firstD), `order: ${seen.join(' ')}`);
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
  }
});

// ---- P6: a parked fork goes only to a peer on that fork ----

test('P6: the other node behind one address does not get the parked fork, and the node that redials with a block on it does', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const f = openChain(clock);
  const fork = mine(f, clock, addr('f'), 45, 9);
  const other = (() => {
    const c = openChain(clock);
    feed(c, own.slice(0, 20));
    const out = mine(c, clock, addr('o'), 2, 7);
    c.close();
    return out;
  })();
  const an = node(a, { banLoopback: true, farFreeMs: 1e9 });
  await an.p2p.start();
  let done = 0;
  const socks: Socket[] = [];
  try {
    const x = await peer(an.p2p.port, 45, {
      onGetBlocks: (from, count, reply) => {
        const out = fork.slice(from - 1, from - 1 + count);
        if (out.length === 0) done++;
        reply(out);
      },
    });
    socks.push(x.sock);
    await waitFor(() => done === 1 && !an.p2p.syncing(), 10_000, 'X to show its fork');
    const work = a.forkWork(find(an, x.sock).slot);
    const y = await peer(an.p2p.port, 0);
    socks.push(y.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'Y ready');
    x.sock.destroy();
    await x.closed;
    await waitFor(() => an.p2p.peers().length === 1, 2000, 'X gone');
    // Y sends a far block of a fork of its own: it weighs that, not the parked fork.
    y.send(other[0]);
    await waitFor(() => a.forkWork(find(an, y.sock).slot) > 0n, 2000, 'Y to weigh its own block');
    assert.equal(a.forkWork(find(an, y.sock).slot), other[0].header.difficulty);
    assert.equal((an.p2p as any).parked.size, 1, 'the fork is still parked');
    // X dials again and sends a new block on its fork.
    const next = mine(f, clock, addr('f'), 1, 9)[0];
    const x2 = await peer(an.p2p.port, 0);
    socks.push(x2.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'X again');
    x2.send(next);
    await waitFor(() => (an.p2p as any).parked.size === 0, 2000, 'X to claim its fork');
    await waitFor(() => a.forkWork(find(an, x2.sock).slot) === work + next.header.difficulty, 2000, 'the new block to be weighed on the fork');
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

// ---- P7: a slow peer is asked when nothing else starts ----

test('P7: a slow peer that is not taller still gets a sync when its block has no known parent and no other sync starts', async () => {
  const { clock, a, own } = ahead();
  // A side branch from height 30. Its block at 35 has a parent the node lacks.
  const c = openChain(clock);
  feed(c, own.slice(0, 30));
  const side = mine(c, clock, addr('q'), 6, 5);
  c.close();
  const an = node(a);
  await an.p2p.start();
  const seen: string[] = [];
  try {
    const s = await peer(an.p2p.port, 0, { onGetBlocks: (_f, _n, reply) => reply([]), seen, name: 'S' });
    await waitFor(() => an.p2p.peers().length === 1, 2000, 'peer ready');
    (an.p2p as any).markSlow(find(an, s.sock), null);
    s.send(side[4]);
    await waitFor(() => seen.length === 1, 2000, 'a sync with the slow peer');
    assert.ok(find(an, s.sock).height <= 40, 'it is not taller than the node');
    s.sock.destroy();
  } finally {
    await an.p2p.stop();
    a.close();
  }
});

// ---- P8: the resume height lasts only as long as the slow mark ----

test('P8: a resume height is used only while the slow mark lasts and is cleared when any sync starts', async () => {
  const { a, own, more } = ahead();
  const an = node(a, { banLoopback: true });
  await an.p2p.start();
  const asked: number[] = [];
  try {
    const s = await peer(an.p2p.port, 0, { onGetBlocks: (f, n, r, k) => (asked.push(f), serve(own.concat(more))(f, n, r, k)) });
    await waitFor(() => an.p2p.peers().length === 1, 2000, 'peer ready');
    const p = find(an, s.sock);
    const net = an.p2p as any;
    // A resume height whose slow mark is over is not used.
    net.markSlow(p, 5);
    p.slowUntil = 0;
    p.height = 45;
    // Round 7 (H6): the choice of the sync place reads the claimed height.
    p.claimed = 45;
    net.syncFromAnotherPeer();
    await waitFor(() => asked.length >= 1, 2000, 'a sync');
    assert.equal(asked[0], 41, 'from our tip, not from the old resume height');
    assert.equal(p.resumeFrom, null);
    assert.equal(net.slowKeys.get('127.0.0.1').resumeFrom, null, 'cleared under the key too');
    await waitFor(() => a.tip().height === 45 && !an.p2p.syncing(), 5000, 'the sync to end');
    // A sync with an explicit height clears a resume height that is still live.
    net.markSlow(p, 7);
    net.startSync(p, 44);
    assert.equal(p.resumeFrom, null);
    assert.equal(net.slowKeys.get('127.0.0.1').resumeFrom, null);
    await sleep(100);
    s.sock.destroy();
  } finally {
    await an.p2p.stop();
    a.close();
  }
});
