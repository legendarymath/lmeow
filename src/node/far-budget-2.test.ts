// The fixes of 2026-12-20 night to the node-wide far fork budget that the
// turned review tests do not cover: the order of turns (work and age turns),
// the time limit of a turn, the hand over of a fork to a peer that dialed
// again, hostKey for link local and NAT64 addresses, and a sync that stops
// moving. Real ChainState, P2P on port 0, raw TCP on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { blockId, serializeBlock, toHex } from '../core/index.ts';
import type { Block } from '../core/index.ts';
import { ChainState } from './chain.ts';
import { P2P, hostKey } from './p2p.ts';
import type { P2POptions } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, feed, mine, openChain, regtest } from './testkit.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A bucket that stays empty once a far block has been checked (see far-budget.test.ts).
const EMPTY = { farBurstMs: 1e-9, farShare: 1e-6 };

// A node with 40 blocks, and a fork of 30 blocks from genesis with a higher difficulty.
function setup() {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const hc = openChain(clock);
  const real = mine(hc, clock, addr('r'), 30, 9);
  hc.close();
  return { clock, a, own, real };
}

// A fork of n blocks that leaves `own` at height 20, at the lowest difficulty.
function lowFork(clock: Clock, own: Block[], name: string, n: number): Block[] {
  const c = openChain(clock);
  feed(c, own.slice(0, 20));
  const out = mine(c, clock, addr(name), n, 7);
  c.close();
  return out;
}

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

// A raw peer. It says hello with `height`. Each getblocks it gets is written
// to `seen` under `name` and handed to onGetBlocks.
async function peer(port: number, height: number, o: { onGetBlocks?: OnGetBlocks; seen?: string[]; name?: string } = {}) {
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
      o.seen?.push(o.name ?? '');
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

// Answers getblocks from a piece of one chain.
const serve =
  (chain: Block[]): OnGetBlocks =>
  (from, count, reply) => {
    const at = from - chain[0].header.height;
    reply(at < 0 ? [] : chain.slice(at, at + count));
  };

// ---- fix 3: work turns and age turns ----

test('turns: a peer with real shown work gets every second turn while junk peers wait, and each junk peer gets an age turn', async () => {
  const { clock, a, own, real } = setup();
  const junk = ['j1', 'j2', 'j3'].map((n) => lowFork(clock, own, n, 30));
  const an = node(a, EMPTY);
  await an.p2p.start();
  const seen: string[] = [];
  const socks: Socket[] = [];
  try {
    const rp = await peer(an.p2p.port, 0, { onGetBlocks: serve(real), seen, name: 'R' });
    socks.push(rp.sock);
    const jps = [];
    for (let k = 0; k < junk.length; k++) {
      const jp = await peer(an.p2p.port, 0, { onGetBlocks: serve(junk[k]), seen, name: 'J' + (k + 1) });
      socks.push(jp.sock);
      jps.push(jp);
    }
    await waitFor(() => an.p2p.peers().length === 4, 2000, 'peers ready');
    // The first real block is checked and empties the bucket. The real peer has shown its work.
    rp.send(real[0]);
    await waitFor(() => an.p2p.farStats().spentMs > 0, 2000, 'the first real block to be checked');
    rp.send(real[1]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the real peer to wait');
    for (let k = 0; k < jps.length; k++) {
      jps[k].send(junk[k][0]);
      await waitFor(() => an.p2p.farStats().waiting === 2 + k, 2000, `junk peer ${k + 1} to wait`);
    }
    assert.deepEqual(seen, []);
    an.opts.farShare = 0.01;
    await waitFor(() => seen.length >= 8, 30_000, 'eight turns');
    const turns = seen.slice(0, 8);
    for (let i = 0; i < 8; i += 2) assert.equal(turns[i], 'R', `turn ${i} is a work turn: ${turns.join(' ')}`);
    const ages = new Set(turns.filter((_, i) => i % 2 === 1));
    assert.deepEqual([...ages].sort(), ['J1', 'J2', 'J3'], `each junk peer had an age turn: ${turns.join(' ')}`);
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
  }
});

test('turns: a peer with little work still gets every second turn while a peer with more work keeps waiting', async () => {
  const { clock, a, own, real } = setup();
  const low = lowFork(clock, own, 'l', 30);
  const an = node(a, EMPTY);
  await an.p2p.start();
  const seen: string[] = [];
  const socks: Socket[] = [];
  try {
    const hp = await peer(an.p2p.port, 0, { onGetBlocks: serve(real), seen, name: 'H' });
    const lp = await peer(an.p2p.port, 0, { onGetBlocks: serve(low), seen, name: 'L' });
    socks.push(hp.sock, lp.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peers ready');
    hp.send(real[0]);
    await waitFor(() => an.p2p.farStats().spentMs > 0, 2000, 'the first real block to be checked');
    // The low peer waits first, so it has waited longest. The high peer has more work.
    lp.send(low[0]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the low peer to wait');
    hp.send(real[1]);
    await waitFor(() => an.p2p.farStats().waiting === 2, 2000, 'the high peer to wait');
    an.opts.farShare = 0.01;
    await waitFor(() => seen.length >= 4, 20_000, 'four turns');
    // Work turn, age turn, work turn, age turn.
    assert.deepEqual(seen.slice(0, 4), ['H', 'L', 'H', 'L']);
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
  }
});

// ---- fix 4 (d): a turn has a time limit while another peer waits ----

test('turns: a turn that lasts longer than farTurnMaxMs while another peer waits is put off with its fork kept', async () => {
  const { clock, a, own, real } = setup();
  const other = lowFork(clock, own, 'w', 30);
  const an = node(a, { ...EMPTY, farTurnMaxMs: 300 });
  await an.p2p.start();
  const seen: string[] = [];
  const hFrom: number[] = [];
  const socks: Socket[] = [];
  try {
    // The holder answers each getblocks with one block, slowly. Each block is weighed and paid for.
    const hp = await peer(an.p2p.port, 0, {
      seen,
      name: 'H',
      onGetBlocks: (from, _count, reply) => {
        hFrom.push(from);
        setTimeout(() => reply(real.slice(from - 1, from)), 100);
      },
    });
    socks.push(hp.sock);
    await waitFor(() => an.p2p.peers().length === 1, 2000, 'the holder to be ready');
    hp.send(real[0]);
    await waitFor(() => an.p2p.farStats().spentMs > 0, 2000, 'the first block to be checked');
    hp.send(real[1]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the holder to wait');
    an.opts.farShare = 0.5;
    an.opts.farBurstMs = 1000;
    await waitFor(() => hFrom.length >= 2, 5000, 'the holder to have the turn');
    // The other peer answers slowly too, so the state at the start of its turn can be looked at.
    const wp = await peer(an.p2p.port, 0, { onGetBlocks: (from, count, reply) => setTimeout(() => serve(other)(from, count, reply), 500), seen, name: 'W' });
    socks.push(wp.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'the other peer to be ready');
    wp.send(other[0]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the other peer to be put off');
    await waitFor(() => seen.includes('W'), 5000, 'the other peer to get a turn');
    // The holder was put off and waits with its fork.
    const holder = [...(an.p2p as any).peerSet].find((p: any) => p.socket.remotePort === hp.sock.localPort);
    assert.ok(holder.wait !== null, 'the holder waits again');
    assert.notEqual(holder.slot.probe, null, 'the holder keeps its fork');
    assert.ok(a.forkWork(holder.slot) > 0n, 'and the work its fork holds');
    // When it goes on, it goes on from where it stood.
    const before = hFrom.length;
    await waitFor(() => hFrom.length > before, 10_000, 'the holder to go on');
    for (let i = 1; i < hFrom.length; i++) assert.ok(hFrom[i] >= hFrom[i - 1], `heights asked: ${hFrom.join(' ')}`);
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
  }
});

// ---- fix 8: hand over to a peer that dialed again ----

// A node with 40 blocks, and a peer from 127.0.0.1 that has weighed a short far fork from genesis.
async function weighedPeer(opts: Partial<P2POptions>) {
  const { clock, a } = setup();
  const f = openChain(clock);
  const fork = mine(f, clock, addr('f'), 45, 9);
  f.close();
  const an = node(a, { banLoopback: true, farFreeMs: 1e9, ...opts });
  await an.p2p.start();
  let done = 0;
  const one = await peer(an.p2p.port, 45, {
    onGetBlocks: (from, count, reply) => {
      const out = fork.slice(from - 1, from - 1 + count);
      if (out.length === 0) done++;
      reply(out);
    },
  });
  await waitFor(() => done === 1 && !an.p2p.syncing(), 10_000, 'the first sync to end');
  const two = await peer(an.p2p.port, 0);
  await waitFor(() => an.p2p.peers().length === 2, 2000, 'the second connection to be ready');
  const find = (s: Socket) => [...(an.p2p as any).peerSet].find((p: any) => p.socket.remotePort === s.localPort);
  return { a, an, one, two, find, fork };
}

// Since P6 a parked fork goes to a connection only when one of its blocks shows the fork. Its work goes with it.
test('park: the fork claimed by a peer that dialed again keeps its work', async () => {
  const { a, an, one, two, find, fork } = await weighedPeer({});
  try {
    const work = a.forkWork(find(one.sock).slot);
    assert.ok(work > 0n);
    one.sock.destroy();
    await one.closed;
    await waitFor(() => an.p2p.peers().length === 1, 2000, 'the first connection to end');
    const live = find(two.sock);
    assert.equal(live.slot.probe, null, 'nothing is handed over at the close');
    assert.equal((an.p2p as any).parked.size, 1);
    two.send(fork[0]);
    await waitFor(() => (an.p2p as any).parked.size === 0, 2000, 'the fork to be claimed');
    assert.equal(a.forkWork(live.slot), work);
  } finally {
    one.sock.destroy();
    two.sock.destroy();
    await an.p2p.stop();
    a.close();
  }
});

test('park: with parking switched off nothing is parked or claimed', async () => {
  const { a, an, one, two, find, fork } = await weighedPeer({ parkSlots: 0 });
  try {
    one.sock.destroy();
    await one.closed;
    await waitFor(() => an.p2p.peers().length === 1, 2000, 'the first connection to end');
    assert.equal((an.p2p as any).parked.size, 0);
    const spent = an.p2p.farStats().spentMs;
    two.send(fork[0]);
    await waitFor(() => an.p2p.farStats().spentMs > spent, 2000, 'the block to be weighed from the start');
    assert.equal(a.forkWork(find(two.sock).slot), fork[0].header.difficulty);
    assert.ok(!an.has('fork-claimed'), an.text());
  } finally {
    one.sock.destroy();
    two.sock.destroy();
    await an.p2p.stop();
    a.close();
  }
});

// ---- fix 9: hostKey ----

test('hostKey: a link local address keeps its whole address, a NAT64 address gives its IPv4 address', () => {
  assert.equal(hostKey('fe80::1'), 'fe80:0:0:0:0:0:0:1');
  assert.equal(hostKey('FE80::1%eth0'), 'fe80:0:0:0:0:0:0:1');
  assert.equal(hostKey('[fe80::1%25]'), 'fe80:0:0:0:0:0:0:1');
  assert.notEqual(hostKey('fe80::1'), hostKey('fe80::2'));
  // fe80::/10 runs up to febf.
  assert.equal(hostKey('febf::1'), 'febf:0:0:0:0:0:0:1');
  assert.equal(hostKey('fec0::1'), 'fec0:0:0:0::/64');
  assert.equal(hostKey('64:ff9b::1.2.3.4'), '1.2.3.4');
  assert.equal(hostKey('64:ff9b::102:304'), '1.2.3.4');
  // Since P10 a NAT64 address with an IPv4 address inside that is not global keeps its /64.
  assert.equal(hostKey('64:FF9B:0:0:0:0:7f00:1'), '64:ff9b:0:0::/64');
  // The local use prefix 64:ff9b:1::/48 is not the well known one.
  assert.equal(hostKey('64:ff9b:1::1.2.3.4'), '64:ff9b:1:0::/64');
  for (const h of ['fe80::1%eth0', 'febf::1', '64:ff9b::1.2.3.4', 'fec0::1']) assert.equal(hostKey(hostKey(h)), hostKey(h));
});

// ---- fix 10: a sync that stops moving ----

test('sync: a peer that drips blocks the node holds cannot keep a second peer from syncing the node', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const s = openChain(clock);
  feed(s, own);
  const more = mine(s, clock, addr('s'), 5, 2);
  s.close();
  const an = node(a, { syncTimeoutMs: 1500 });
  await an.p2p.start();
  const socks: Socket[] = [];
  // Made up blocks walk the node back to height 1. Then each answer is one
  // block the node holds, just inside the getblocks timer.
  let bottom = false;
  const fake = (h: number): Block => ({ header: { ...own[0].header, height: h, prevId: new Uint8Array(randomBytes(32)) }, txs: own[0].txs });
  try {
    const dp = await peer(an.p2p.port, 1000, {
      onGetBlocks: (from, _count, reply) => {
        if (from === 1) bottom = true;
        setTimeout(() => reply([bottom && from <= 40 ? own[from - 1] : fake(from)]), 400);
      },
    });
    socks.push(dp.sock);
    await waitFor(() => an.p2p.syncing(), 2000, 'the dripping sync to start');
    const sp = await peer(an.p2p.port, 45, { onGetBlocks: serve(own.concat(more)) });
    socks.push(sp.sock);
    await waitFor(() => a.tip().height === 45, 8000, 'the second peer to sync the node');
    assert.equal(toHex(a.tip().id), toHex(blockId(more[4].header)));
    assert.ok(an.has('sync-slow'), an.text());
    assert.equal(an.count('peer-dropped'), 0, an.text());
    assert.equal(an.p2p.peers().length, 2, 'the slow peer is not dropped');
  } finally {
    for (const x of socks) x.destroy();
    await an.p2p.stop();
    a.close();
  }
});

test('sync: an honest peer whose shared history takes longer than the limit still gets the node to its tip', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const h = openChain(clock);
  feed(h, own.slice(0, 32));
  mine(h, clock, addr('h'), 30, 1);
  const hAll = h.blocksFrom(1, 100);
  const hTip = toHex(h.tip().id);
  h.close();
  assert.equal(hAll.length, 62);
  const an = node(a, { syncTimeoutMs: 1500 });
  await an.p2p.start();
  // Each answer takes 600 ms, so the walk back over the shared history takes longer than the limit.
  const hp = await peer(an.p2p.port, 62, {
    onGetBlocks: (from, count, reply) => setTimeout(() => reply(hAll.slice(from - 1, from - 1 + count)), 600),
  });
  try {
    await waitFor(() => toHex(a.tip().id) === hTip, 20_000, 'the node to reach the peer tip');
    assert.ok(an.has('sync-slow'), an.text());
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    hp.sock.destroy();
    await an.p2p.stop();
    a.close();
  }
});
