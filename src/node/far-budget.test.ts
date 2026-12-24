// The node-wide budget for block checks that add nothing to the stored chain
// (far forks and blocks with no known parent), the far fork ban that needs
// several wasted passes, parked fork slots for peers that dial again, and one
// address key for a whole IPv6 /64. Real ChainState, real TCP on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { serializeBlock, toHex } from '../core/index.ts';
import type { Block } from '../core/index.ts';
import { ChainState } from './chain.ts';
import type { ChainOptions } from './chain.ts';
import { P2P, hostKey } from './p2p.ts';
import type { P2POptions } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, feed, mine, mineOne, openChain, regtest } from './testkit.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A bucket that is empty for the length of a test: it starts with a billionth
// of a millisecond, so the first far block takes it below zero, and it refills
// by a millionth of the time that passes. A test opens it later by raising
// farShare on the options object, which the node reads each time.
const EMPTY = { farBurstMs: 1e-9, farShare: 1e-6 };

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

// A node with 40 blocks and a far fork of 45 blocks from genesis without twice the work.
function shortFork() {
  const clock = new Clock();
  const a = openChain(clock);
  const f = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const fork = mine(f, clock, addr('f'), 45, 9);
  return { clock, a, f, own, fork };
}

// A fork of n blocks that leaves `own` at height 20. Its blocks have the lowest difficulty.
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
    text: () => lines.join('\n'),
  };
}

// A raw peer. It says hello with `height` and answers getblocks from `chain`,
// a piece of one chain whose first block may be at any height. Each getblocks
// it gets is written to `seen` under `name`.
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

function events(chain: ChainState, name: string): any[] {
  const seen: any[] = [];
  chain.on(name, (e) => seen.push(e));
  return seen;
}

// Takes the bucket below zero with one far block from a peer of its own.
async function drain(n: ReturnType<typeof node>, clock: Clock): Promise<number> {
  const d = openChain(clock);
  const block = mine(d, clock, addr('d'), 1, 5)[0];
  d.close();
  const peer = await rawPeer(n.p2p.port, 0);
  await waitFor(() => n.p2p.peers().length >= 1, 2000, 'the drain peer to be ready');
  peer.send(block);
  await waitFor(() => n.p2p.farStats().spentMs > 0, 2000, 'the drain block to be checked');
  assert.ok(n.p2p.farStats().tokensMs < 0, 'the bucket is empty');
  return n.p2p.farStats().spentMs;
}

// ---- D: one budget for the whole node ----

test('D: with a tiny budget a far fork with twice the work pauses, goes on, and is adopted', async () => {
  const { a, f } = heavyFork(20, { bodyBytes: 0 });
  // At most one fresh far block fits in each turn.
  const an = node(a, { farBurstMs: 1e-9, farShare: 0.05 });
  const fn = node(f);
  await an.p2p.start();
  await fn.p2p.start();
  try {
    an.p2p.connect('127.0.0.1', fn.p2p.port);
    await waitFor(() => toHex(a.tip().id) === toHex(f.tip().id), 30_000, 'the node to adopt the heavier fork');
    assert.ok(an.count('sync-wait') >= 1, an.text());
    assert.equal(an.count('sync-refetch'), 1, an.text());
    assert.equal(an.count('peer-dropped'), 0, an.text());
    await waitFor(() => !an.p2p.syncing(), 5000, 'the sync to end');
    assert.equal(an.p2p.farStats().waiting, 0);
  } finally {
    await an.p2p.stop();
    await fn.p2p.stop();
    a.close();
    f.close();
  }
});

test('D: while a far sync waits for the budget, a normal sync from another peer brings the node to that peer\'s tip', async () => {
  const { clock, a, f, own, fork } = shortFork();
  const h = openChain(clock);
  feed(h, own);
  mine(h, clock, addr('h'), 5, 2);
  const an = node(a, EMPTY);
  const hn = node(h);
  await an.p2p.start();
  await hn.p2p.start();
  const far = await rawPeer(an.p2p.port, 45, fork);
  try {
    await waitFor(() => an.p2p.farStats().waiting === 1, 10_000, 'the far sync to wait');
    an.p2p.connect('127.0.0.1', hn.p2p.port);
    await waitFor(() => toHex(a.tip().id) === toHex(h.tip().id), 10_000, 'the normal sync to reach the tip');
    assert.equal(an.p2p.farStats().waiting, 1, 'the far peer still waits');
    assert.equal(an.count('peer-dropped'), 0, an.text());
    assert.equal(an.p2p.peers().length, 2);
  } finally {
    far.sock.destroy();
    await an.p2p.stop();
    await hn.p2p.stop();
    a.close();
    f.close();
    h.close();
  }
});

// Turns alternate. A work turn goes to the waiting peer with the highest rank:
// the work it has shown in its fork plus the difficulty of its put off header.
// An age turn goes to the one that has waited longest. Here the high peer's
// header outranks the low peer's shown work plus its header, so the high peer
// goes first, and the low peer, which waited longer, goes next.
test('D: of two waiting peers the one with the higher rank goes first, and the one that waited longer goes next', async () => {
  const { clock, a, f, own } = shortFork();
  const low = lowFork(clock, own, 'l', 30);
  const hc = openChain(clock);
  const high = mine(hc, clock, addr('h'), 30, 9);
  hc.close();
  assert.ok(high[0].header.difficulty > low[1].header.difficulty, 'the fork from genesis starts at a higher difficulty');
  const an = node(a, EMPTY);
  await an.p2p.start();
  const seen: string[] = [];
  const lp = await rawPeer(an.p2p.port, 0, low, seen, 'low');
  const hp = await rawPeer(an.p2p.port, 0, high, seen, 'high');
  try {
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peers ready');
    // The first low block empties the bucket, the second waits. The high one comes later and waits too.
    lp.send(low[0]);
    lp.send(low[1]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the low peer to wait');
    hp.send(high[0]);
    await waitFor(() => an.p2p.farStats().waiting === 2, 2000, 'the high peer to wait');
    assert.deepEqual(seen, []);
    an.opts.farShare = 0.01;
    await waitFor(() => seen.length >= 2, 10_000, 'two turns');
    assert.deepEqual(seen.slice(0, 2), ['high', 'low']);
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    lp.sock.destroy();
    hp.sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

test('D: two waiting peers with the same difficulty take turns, and a fresh block waits behind one that waited', async () => {
  const { clock, a, f, own } = shortFork();
  const one = lowFork(clock, own, 'e1', 30);
  const two = lowFork(clock, own, 'e2', 30);
  assert.equal(one[1].header.difficulty, two[0].header.difficulty);
  const an = node(a, EMPTY);
  await an.p2p.start();
  const seen: string[] = [];
  const p1 = await rawPeer(an.p2p.port, 0, one, seen, 'one');
  const p2 = await rawPeer(an.p2p.port, 0, two, seen, 'two');
  try {
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peers ready');
    p1.send(one[0]);
    p1.send(one[1]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the first peer to wait');
    const spent = an.p2p.farStats().spentMs;
    // A block of the same difficulty from a peer that does not wait: the waiting peer outranks it.
    p2.send(two[0]);
    await waitFor(() => an.p2p.farStats().waiting === 2, 2000, 'the second peer to wait');
    assert.equal(an.p2p.farStats().spentMs, spent, 'the fresh block was not checked');
    an.opts.farShare = 0.01;
    await waitFor(() => seen.length >= 4, 20_000, 'four turns');
    assert.deepEqual(seen.slice(0, 4), ['one', 'two', 'one', 'two']);
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    p1.sock.destroy();
    p2.sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

test('D: a loose far block that comes with an empty bucket is not checked then, and its fork is adopted later', async () => {
  const { clock, a, f, fork } = heavyFork(20);
  const an = node(a, { ...EMPTY });
  await an.p2p.start();
  const p = await rawPeer(an.p2p.port, 0, fork);
  try {
    const spent = await drain(an, clock);
    p.send(fork[0]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the peer to wait');
    assert.equal(an.p2p.farStats().spentMs, spent, 'the loose block was not checked');
    assert.equal(a.tip().height, 20);
    an.opts.farShare = 0.05;
    await waitFor(() => toHex(a.tip().id) === toHex(f.tip().id), 30_000, 'the node to adopt the fork');
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    p.sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

test('D: many connections that replay one junk far fork stay inside burst plus share times the time', async () => {
  const { a, f, fork } = shortFork();
  const share = 0.01;
  const burst = 2;
  const t0 = performance.now();
  const an = node(a, { farShare: share, farBurstMs: burst });
  await an.p2p.start();
  let stop = false;
  // Each loop dials, lets the node weigh the fork, hangs up and dials again.
  const loops = Array.from({ length: 6 }, async () => {
    while (!stop) {
      const p = await rawPeer(an.p2p.port, 45, fork);
      while (!stop && p.empties() === 0) await sleep(20);
      p.sock.destroy();
      await p.closed;
    }
  });
  try {
    await sleep(2500);
    const s = an.p2p.farStats();
    const elapsed = performance.now() - t0;
    // One block may take the bucket below zero. A regtest block costs well under 15 ms.
    assert.ok(s.spentMs <= burst + share * elapsed + 15, `${s.spentMs.toFixed(2)} ms spent in ${elapsed.toFixed(0)} ms`);
    assert.ok(s.spentMs > burst, `the budget was used: ${s.spentMs.toFixed(2)} ms`);
    assert.ok(an.count('sync-wait') >= 1, 'the replays had to wait');
  } finally {
    stop = true;
    await Promise.all(loops);
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

test('D: a loose block with no known parent is not checked when the bucket is empty, and the peer is still asked for what we lack', async () => {
  const { clock, a, f } = shortFork();
  const z = openChain(clock);
  const orphan = mine(z, clock, addr('z'), 3, 5)[2];
  z.close();
  const an = node(a, EMPTY);
  await an.p2p.start();
  try {
    const spent = await drain(an, clock);
    const p = await rawPeer(an.p2p.port, 0);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peer ready');
    const starts = an.count('sync-start');
    p.send(orphan);
    await waitFor(() => an.count('sync-start') === starts + 1 && !an.p2p.syncing(), 5000, 'a sync with the peer');
    assert.equal(an.p2p.farStats().spentMs, spent, 'the orphan was not checked');
    assert.equal((a as any).orphans.size, 0);
    assert.equal((a as any).passedOrphans.size, 0);
    assert.equal(an.count('peer-dropped'), 0, an.text());
    p.sock.destroy();
  } finally {
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

test('D: a sync batch that is not one chain gets the peer dropped', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const x = openChain(clock);
  const y = openChain(clock);
  const xs = mine(x, clock, addr('x'), 6, 3);
  const ys = mine(y, clock, addr('y'), 6, 4);
  // Every height is right, but the second block is from another chain.
  const mixed = [xs[0], ys[1], xs[2], xs[3], xs[4], xs[5]];
  const an = node(a);
  await an.p2p.start();
  const p = await rawPeer(an.p2p.port, 6, mixed);
  try {
    await p.closed;
    assert.ok(an.lines.some((l) => l.startsWith('peer-dropped') && l.includes('not one chain')), an.text());
    assert.equal(a.tip().height, 0, 'nothing of the batch was taken');
  } finally {
    p.sock.destroy();
    await an.p2p.stop();
    a.close();
    x.close();
    y.close();
  }
});

test('D: a normal block on the tip is taken at once when the bucket is empty', async () => {
  const { clock, a, f, own } = shortFork();
  const b = openChain(clock);
  feed(b, own);
  const next = mineOne(b, clock, addr('b'), 2).block;
  b.close();
  const an = node(a, EMPTY);
  await an.p2p.start();
  try {
    const spent = await drain(an, clock);
    const p = await rawPeer(an.p2p.port, 0);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peer ready');
    p.send(next);
    await waitFor(() => a.tip().height === 41, 2000, 'the tip block to be taken');
    assert.equal(an.p2p.farStats().spentMs, spent);
    p.sock.destroy();
  } finally {
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

// ---- A: no ban before several wasted passes ----

test('A: two connections from one address that each weigh the same far fork are not banned', async () => {
  const { a, f, fork } = shortFork();
  const an = node(a, { banLoopback: true, farFreeMs: 0 });
  await an.p2p.start();
  const p1 = await rawPeer(an.p2p.port, 45, fork);
  const p2 = await rawPeer(an.p2p.port, 45, fork);
  try {
    await waitFor(() => p1.empties() >= 1 && p2.empties() >= 1 && !an.p2p.syncing(), 15_000, 'both syncs to end');
    await sleep(100);
    assert.equal(an.count('sync-refused'), 2, an.text());
    assert.equal(an.count('peer-dropped'), 0, an.text());
    assert.deepEqual(an.p2p.bannedAddresses(), []);
  } finally {
    p1.sock.destroy();
    p2.sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

test('A control: with farPasses 1, the rule as it was, the same two connections end in a ban', async () => {
  const { a, f, fork } = shortFork();
  const an = node(a, { banLoopback: true, farFreeMs: 0, farPasses: 1 });
  await an.p2p.start();
  const p1 = await rawPeer(an.p2p.port, 45, fork);
  const p2 = await rawPeer(an.p2p.port, 45, fork);
  try {
    await waitFor(() => an.lines.some((l) => l.includes('far fork again')), 15_000, 'the ban');
    assert.deepEqual(an.p2p.bannedAddresses(), ['127.0.0.1']);
  } finally {
    p1.sock.destroy();
    p2.sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

test('A: the ban comes once the wasted time reaches farPasses passes, and lasts 20 times that time', async () => {
  const { a, f, fork } = shortFork();
  // farPasses 2 so that ordinary noise in the pass times cannot keep the ban away for long.
  const an = node(a, { banLoopback: true, farFreeMs: 0, farPasses: 2, banMs: 1 });
  await an.p2p.start();
  const peers: Awaited<ReturnType<typeof rawPeer>>[] = [];
  try {
    for (let i = 0; i < 10; i++) peers.push(await rawPeer(an.p2p.port, 45, fork));
    await waitFor(() => an.lines.some((l) => l.includes('far fork again')), 30_000, 'the ban').catch((e: Error) => {
      // A time out here explains itself with the node's own lines.
      throw new Error(`${e.message}\n${an.text()}`);
    });
    const dropped = an.lines.find((l) => l.includes('far fork again'))!;
    const spent = Number(/([\d.]+) ms spent/.exec(dropped)![1]);
    const longest = Number(/longest pass ([\d.]+) ms/.exec(dropped)![1]);
    assert.ok(longest > 0 && spent >= 2 * longest - 0.1, dropped);
    const before = an.lines.slice(0, an.lines.indexOf(dropped)).filter((l) => l.startsWith('sync-refused')).length;
    assert.ok(before >= 2, `${before} passes before the ban`);
    const banned = an.lines.find((l) => l.startsWith('peer-banned 127.0.0.1 for '))!;
    assert.ok(banned, an.text());
    const seconds = Number(/for ([\d.]+) s/.exec(banned)![1]);
    assert.ok(Math.abs(seconds * 1000 - 20 * spent) <= 3, `${banned} after ${dropped}`);
  } finally {
    for (const p of peers) p.sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

// ---- B: a peer that dials again keeps its weighed fork ----

test('B: a peer that dials again goes on with the fork it showed: nothing is billed again, no start is counted, new blocks are weighed', async () => {
  const { clock, a, f, fork } = shortFork();
  // A second start would be a fault at once here, so a counted start shows as a ban.
  const an = node(a, { banLoopback: true, farFreeMs: 0, farPasses: 1 });
  await an.p2p.start();
  const refused = events(a, 'reorg-refused');
  const one = await rawPeer(an.p2p.port, 45, fork);
  let two: Awaited<ReturnType<typeof rawPeer>> | null = null;
  try {
    await waitFor(() => one.empties() === 1 && !an.p2p.syncing(), 10_000, 'the first sync to end');
    const spent = an.p2p.farStats().spentMs;
    assert.ok(spent > 0);
    one.sock.destroy();
    await one.closed;
    await waitFor(() => an.p2p.peers().length === 0, 2000, 'the first connection to end');

    two = await rawPeer(an.p2p.port, 45, fork);
    await waitFor(() => two!.empties() === 1 && !an.p2p.syncing(), 10_000, 'the second sync to end');
    await sleep(100);
    assert.equal(an.p2p.farStats().spentMs, spent, 'the blocks weighed before cost nothing');
    assert.equal(an.count('peer-dropped'), 0, an.text());
    assert.deepEqual(an.p2p.bannedAddresses(), []);

    // Two more blocks on the fork, sent loose on the new connection.
    const more = mine(f, clock, addr('f'), 2, 9);
    const seen = refused.length;
    two.send(more[0]);
    two.send(more[1]);
    await waitFor(() => refused.length === seen + 2, 5000, 'the new blocks to be weighed');
    assert.equal(refused[refused.length - 1].forkTip.height, 47);
    assert.ok(an.p2p.farStats().spentMs > spent);
    assert.equal(an.count('peer-dropped'), 0, an.text());
    assert.equal(a.tip().height, 40);
  } finally {
    one.sock.destroy();
    two?.sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

// ---- C: one key for a whole IPv6 /64 ----

test('C: hostKey gives an IPv4 address as it is and an IPv6 address as its /64', () => {
  assert.equal(hostKey('1.2.3.4'), '1.2.3.4');
  assert.equal(hostKey('127.0.0.1'), '127.0.0.1');
  assert.equal(hostKey('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(hostKey('::FFFF:1.2.3.4'), '1.2.3.4');
  assert.equal(hostKey('::ffff:7f00:1'), '127.0.0.1');
  assert.equal(hostKey('::1'), '::1');
  assert.equal(hostKey('0:0:0:0:0:0:0:1'), '::1');
  assert.equal(hostKey('[::1]'), '::1');
  assert.equal(hostKey('2001:db8:0:1::5'), '2001:db8:0:1::/64');
  assert.equal(hostKey('2001:DB8:0:1:ffff:ffff:ffff:ffff'), '2001:db8:0:1::/64');
  assert.equal(hostKey('2001:0db8:0000:0001:0000:0000:0000:0005'), '2001:db8:0:1::/64');
  assert.notEqual(hostKey('2001:db8:0:2::5'), hostKey('2001:db8:0:1::5'));
  assert.equal(hostKey('2001:db8::'), '2001:db8:0:0::/64');
  assert.equal(hostKey('::'), '0:0:0:0::/64');
  // A link local address keeps its whole address, without the zone. NAT64 gives the IPv4 address.
  assert.equal(hostKey('fe80::1%eth0'), 'fe80:0:0:0:0:0:0:1');
  assert.equal(hostKey('fe80::2%7'), 'fe80:0:0:0:0:0:0:2');
  assert.equal(hostKey('64:ff9b::1.2.3.4'), '1.2.3.4');
  assert.equal(hostKey('localhost'), 'localhost');
  assert.equal(hostKey('Node.Example'), 'node.example');
  assert.equal(hostKey('?'), '?');
  // Not addresses: kept as they are.
  assert.equal(hostKey('1:2:3'), '1:2:3');
  assert.equal(hostKey('1::2::3'), '1::2::3');
  assert.equal(hostKey('1:2:3:4:5:6:7:8:9'), '1:2:3:4:5:6:7:8:9');
  assert.equal(hostKey('::ffff:1.2.3.400'), '::ffff:1.2.3.400');
  // A key gives itself.
  for (const h of ['1.2.3.4', '::1', '2001:db8:0:1::5', '::ffff:1.2.3.4', 'localhost']) assert.equal(hostKey(hostKey(h)), hostKey(h));
});

// Review E, point E5: no test showed that the rank counts the work a fork
// holds. Both headers here have the same difficulty. The first peer's fork has
// one weighed block, the second peer's fork has none, and the second peer has
// waited longer. A work turn must still go to the first.
test('D: of two waiting peers with equal headers, the one whose fork holds weighed work goes first though it waited less', async () => {
  const { clock, a, f, own } = shortFork();
  const one = lowFork(clock, own, 'r1', 30);
  const two = lowFork(clock, own, 'r2', 30);
  assert.equal(one[1].header.difficulty, two[0].header.difficulty);
  const an = node(a, EMPTY);
  await an.p2p.start();
  const seen: string[] = [];
  const p1 = await rawPeer(an.p2p.port, 0, one, seen, 'one');
  const p2 = await rawPeer(an.p2p.port, 0, two, seen, 'two');
  try {
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peers ready');
    // The first block of the first fork is weighed and empties the bucket.
    p1.send(one[0]);
    await waitFor(() => an.p2p.farStats().spentMs > 0, 2000, 'the first block to be weighed');
    // The second peer waits first, with nothing weighed.
    p2.send(two[0]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the second peer to wait');
    p1.send(one[1]);
    await waitFor(() => an.p2p.farStats().waiting === 2, 2000, 'the first peer to wait');
    assert.deepEqual(seen, []);
    an.opts.farShare = 0.01;
    await waitFor(() => seen.length >= 1, 10_000, 'a turn');
    assert.equal(seen[0], 'one', 'the fork with weighed work goes first: ' + seen.join(' '));
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    p1.sock.destroy();
    p2.sock.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});
