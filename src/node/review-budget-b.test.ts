// Review of the node-wide far fork budget (attacker angle). Each test was a
// FINDING test that passed while its defect existed. Since the fixes of
// 2026-12-20 night each one asserts the right behaviour and is named FIXED.
// Real ChainState, P2P on port 0, raw TCP on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { powHash, powMeetsTarget, serializeBlock, signTransfer, toHex } from '../core/index.ts';
import type { Block } from '../core/index.ts';
import { ChainState } from './chain.ts';
import { P2P } from './p2p.ts';
import type { P2POptions } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, feed, mine, openChain, regtest, testKey } from './testkit.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A bucket that stays empty once a far block has been checked (see far-budget.test.ts).
const EMPTY = { farBurstMs: 1e-9, farShare: 1e-6 };

// A node with 40 blocks and a far fork of 45 blocks from genesis without twice the work.
function shortFork() {
  const clock = new Clock();
  const a = openChain(clock);
  const f = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  return { clock, a, f, own };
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

type OnGetBlocks = (from: number, count: number, reply: (blocks: Block[]) => void, sock: Socket) => void;

// A raw peer. It says hello with `height` (and lowestBlock when given). Each
// getblocks it gets is written to `seen` under `name` and handed to onGetBlocks.
// Without onGetBlocks it never answers.
async function peer(port: number, height: number, o: { onGetBlocks?: OnGetBlocks; lowest?: number; seen?: string[]; name?: string } = {}) {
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
      o.onGetBlocks?.(msg.fromHeight, msg.count, reply, sock);
    }
  });
  const closed = new Promise<void>((r) => sock.once('close', () => r()));
  await new Promise<void>((r) => sock.once('connect', () => r()));
  const hello: Record<string, unknown> = { type: 'hello', magic: regtest.magic, version: 1, height, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'peer-' + Math.random() };
  if (o.lowest !== undefined) hello.lowestBlock = o.lowest;
  sock.write(JSON.stringify(hello) + '\n');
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

// Takes the bucket below zero with one far block from a peer of its own.
async function drain(n: ReturnType<typeof node>, clock: Clock): Promise<void> {
  const d = openChain(clock);
  const block = mine(d, clock, addr('d'), 1, 5)[0];
  d.close();
  const p = await peer(n.p2p.port, 0);
  await waitFor(() => n.p2p.peers().length >= 1, 2000, 'the drain peer to be ready');
  p.send(block);
  await waitFor(() => n.p2p.farStats().spentMs > 0, 2000, 'the drain block to be checked');
  assert.ok(n.p2p.farStats().tokensMs < 0, 'the bucket is empty');
}

// Right behaviour: orphan checks from a peer that does not wait should not take
// tokens while another peer waits for its turn (or should leave FAR_TURN_MS in
// the bucket). Rule D says cheap junk cannot keep a fork of real difficulty
// waiting. Here a stream of valid cheap orphans keeps the bucket just above
// zero, below a turn, so the waiting far fork never gets one. The numbers are
// scaled down: share 0.0002, turn 0.05 ms, one orphan each 4 ms.
// FIXED by fix 1: gate checks no orphan from a peer without the turn while another peer waits.
test('FIXED orphan checks from a peer that does not wait no longer keep a waiting far fork from its turn', async () => {
  const { clock, a, f } = shortFork();
  const hc = openChain(clock);
  const high = mine(hc, clock, addr('h'), 3, 9);
  hc.close();
  // 300 orphans: more than the orphan pool holds, so each replay is checked again.
  const z = openChain(clock);
  const orphans = mine(z, clock, addr('z'), 301, 5).slice(1);
  z.close();
  const an = node(a, { ...EMPTY });
  await an.p2p.start();
  const seen: string[] = [];
  let timer: NodeJS.Timeout | null = null;
  const socks: Socket[] = [];
  try {
    await drain(an, clock);
    const hp = await peer(an.p2p.port, 0, { onGetBlocks: serve(high), seen, name: 'high' });
    socks.push(hp.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'the honest peer to be ready');
    hp.send(high[0]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the honest far peer to wait');
    // The attacker says it is pruned, so the node never syncs from it.
    const ap = await peer(an.p2p.port, 0, { lowest: 1e9 });
    socks.push(ap.sock);
    await waitFor(() => an.p2p.peers().length === 3, 2000, 'the attacker to be ready');
    let i = 0;
    timer = setInterval(() => ap.send(orphans[i++ % orphans.length]), 4);
    an.opts.farShare = 0.0002;
    an.opts.farBurstMs = 0.05;
    // The bucket has just been emptied, as by the drain block, but without its debt.
    (an.p2p as any).farTokens = 0;
    // The waiting far fork gets its turn while the orphans still stream in.
    await waitFor(() => seen.length >= 1, 5000, 'the turn while the orphans stream in');
    assert.ok(timer !== null && i > 10, `the stream runs: ${i} orphans sent`);
    assert.equal(seen[0], 'high');
    // No orphan was checked: the chain keeps every orphan it checked.
    assert.equal((a as any).orphans.size, 0);
    assert.equal((a as any).passedOrphans.size, 0);
  } finally {
    if (timer) clearInterval(timer);
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

// Right behaviour: a waiting peer should be ranked by a difficulty the node has
// checked (the header's own proof of work, about 1 ms), or the block's header
// should be checked before it is put off. Here a header that claims difficulty
// 2^100 with no work at all is put off unchecked, outranks a real fork, gets the
// turn, then never answers: it holds the turn and the single sync place until
// the sync timer, is let go without a ban, and can do it again.
// FIXED by fix 2: defer checks the header's own puzzle before a wait begins, and refuses a header that fails.
test('FIXED a peer cannot jump the line with a difficulty it never proved: it is dropped and banned, and the honest peer goes first', async () => {
  const { clock, a, f, own } = shortFork();
  const low = lowFork(clock, own, 'l', 1);
  const hc = openChain(clock);
  const high = mine(hc, clock, addr('h'), 3, 9);
  hc.close();
  const fake: Block = { header: { ...low[0].header, difficulty: 2n ** 100n }, txs: low[0].txs };
  const an = node(a, { ...EMPTY, banLoopback: true });
  await an.p2p.start();
  const seen: string[] = [];
  const socks: Socket[] = [];
  try {
    await drain(an, clock);
    const hp = await peer(an.p2p.port, 0, { onGetBlocks: serve(high), seen, name: 'high' });
    const fp = await peer(an.p2p.port, 0, { seen, name: 'fake' });
    socks.push(hp.sock, fp.sock);
    await waitFor(() => an.p2p.peers().length === 3, 2000, 'peers ready');
    hp.send(high[0]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the honest peer to wait');
    const spent = an.p2p.farStats().spentMs;
    fp.send(fake);
    await fp.closed;
    assert.ok(an.has('bad-pow'), an.text());
    assert.equal(an.p2p.farStats().waiting, 1, 'the fake peer never waited');
    assert.equal(an.p2p.farStats().spentMs, spent, 'the puzzle check is not paid from the budget');
    assert.deepEqual(an.p2p.bannedAddresses(), ['127.0.0.1'], 'the sender is banned');
    an.opts.farShare = 0.01;
    await waitFor(() => seen.length >= 1, 5000, 'the first turn');
    // The honest peer may have been asked for its next blocks already, so more than one entry is fine.
    assert.equal(seen[0], 'high', 'the honest peer has the first turn');
    assert.ok(seen.every((s) => s === 'high'), `the fake peer is never asked: ${seen.join(',')}`);
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

// Right behaviour: a peer with the turn should keep it only while it spends
// tokens (or for a bounded time). Here the turn holder answers each getblocks
// with one block the node already holds, slowly. It spends nothing, the bucket
// fills, yet every other peer's far block is put off and the single sync place
// stays taken. On main each answer may take up to 20 s and the walk runs from
// the height the peer chose up to the tip.
// FIXED by fix 4 (c): an answer from the turn holder that costs the budget nothing ends the turn in onBlocks.
test('FIXED the turn holder loses the turn once it walks blocks the node holds, so another peer\'s far block is checked', async () => {
  const { clock, a, f, own } = shortFork();
  const low = lowFork(clock, own, 'w', 1);
  const hc = openChain(clock);
  const high = mine(hc, clock, addr('h'), 3, 9);
  hc.close();
  const an = node(a, { ...EMPTY });
  await an.p2p.start();
  const walked: number[] = [];
  const seen: string[] = [];
  const socks: Socket[] = [];
  try {
    await drain(an, clock);
    const wp = await peer(an.p2p.port, 0, {
      onGetBlocks: (from, _count, reply) => {
        walked.push(from);
        setTimeout(() => reply(from <= 40 ? [own[from - 1]] : []), 250);
      },
    });
    socks.push(wp.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'the walker to be ready');
    wp.send(low[0]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'the walker to wait');
    an.opts.farShare = 0.5;
    an.opts.farBurstMs = 1000;
    await waitFor(() => walked.length >= 2, 5000, 'the walker to have the turn');
    assert.equal(an.p2p.farStats().waiting, 0);
    const spent = an.p2p.farStats().spentMs;
    assert.equal((an.p2p as any).turn, null, 'the first answer cost nothing and ended the turn');
    const hp = await peer(an.p2p.port, 0, { onGetBlocks: serve(high), seen, name: 'high' });
    socks.push(hp.sock);
    await waitFor(() => an.p2p.peers().length === 3, 2000, 'the honest peer to be ready');
    await sleep(300);
    hp.send(high[0]);
    await waitFor(() => an.p2p.farStats().spentMs > spent, 2000, 'the honest far block to be checked');
    assert.equal(an.p2p.farStats().waiting, 0, 'the honest far block was not put off');
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

// Right behaviour: a far fork start should count on the bill when the start is
// weighed (or when the sync that made it ends in any way: hang up, timeout,
// deferral). Here each connection weighs a new far fork in full and hangs up
// at the request after its last block. No start is ever counted, so even with
// farPasses 1 and no free time the address is never banned. The author's
// control test shows two finished syncs of one fork end in a ban.
// FIXED by fix 5: offer counts a far fork start when the chain answers started, not at the end of the sync.
test('FIXED a peer that hangs up before its sync ends is billed each start, so its second far fork ends in a ban', async () => {
  const { clock, a, f, own } = shortFork();
  const forks = ['e1', 'e2', 'e3'].map((n) => lowFork(clock, own, n, 30));
  const an = node(a, { banLoopback: true, farFreeMs: 0, farPasses: 1 });
  await an.p2p.start();
  try {
    let tried = 0;
    for (const fk of forks) {
      if (an.p2p.bannedAddresses().length > 0) break;
      tried++;
      const chain = own.slice(0, 20).concat(fk);
      const before = an.p2p.farStats().spentMs;
      const p = await peer(an.p2p.port, 50, {
        onGetBlocks: (from, count, reply, sock) => {
          if (from > 50) sock.destroy();
          else reply(chain.slice(from - 1, from - 1 + count));
        },
      });
      await p.closed;
      await waitFor(() => an.p2p.peers().length === 0 && !an.p2p.syncing(), 5000, 'the connection to end');
      assert.ok(an.p2p.farStats().spentMs > before, 'the fork was weighed');
    }
    await sleep(100);
    assert.ok(an.has('far fork again'), an.text());
    assert.deepEqual(an.p2p.bannedAddresses(), ['127.0.0.1'], an.text());
    assert.equal(tried, 2, 'the second fork brought the ban');
  } finally {
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

// Right behaviour: every block the gate let through as far work or as an
// orphan should be debited, whatever acceptBlock answers. Here a far block with
// a valid header and a body that does not match it is checked (puzzle, context
// and Merkle root over the whole body) and never debited. The peer is dropped,
// but on loopback (and on main for one check per address key per ban) it comes
// back and does it again. The bucket never sees it.
// FIXED by fix 6: offer debits every block gate called far or orphan, whatever the chain answers.
test('FIXED a far block that fails its check is debited', async () => {
  const { clock, a, f, own } = shortFork();
  const low = lowFork(clock, own, 'b', 1);
  // Blocks of these tests carry no transactions, so one signed transfer is a body the header does not name.
  const tx = signTransfer(regtest, testKey('x'), { nonce: 0, to: addr('y'), amount: 1n, fee: 10_000_000n });
  const bad: Block = { header: low[0].header, txs: [tx] };
  const an = node(a);
  await an.p2p.start();
  try {
    for (let i = 0; i < 10; i++) {
      const p = await peer(an.p2p.port, 0);
      await waitFor(() => an.p2p.peers().length === 1, 2000, 'peer ready');
      p.send(bad);
      await Promise.race([p.closed, sleep(3000)]);
      p.sock.destroy();
      await waitFor(() => an.p2p.peers().length === 0, 2000, 'the peer to be gone');
    }
    assert.equal(an.lines.filter((l) => l.includes('bad-txroot')).length, 10, an.text());
    assert.ok(an.p2p.farStats().spentMs > 0, 'ten full checks, all debited');
  } finally {
    await an.p2p.stop();
    a.close();
    f.close();
  }
});

// Right behaviour: a block that is not checked should not buy anything a
// checked block buys. Before the change an orphan with no valid proof of work
// was a fault (drop and ban). Now, with the bucket empty or a turn held, it is
// not checked, its claimed height is taken, and the node starts a sync with
// the sender. A silent sender then holds the single sync place until the sync
// timer, and is let go without a ban.
// FIXED by fix 7: onBlockMsg checks the header puzzle of a block the budget does not let through, before it buys a height or a sync.
test('FIXED an orphan with no proof of work is refused and its sender banned when the bucket is empty', async () => {
  const { clock, a, f } = shortFork();
  const z = openChain(clock);
  const orphan = mine(z, clock, addr('z'), 3, 5)[2];
  z.close();
  let header = { ...orphan.header, height: 1_000_000 };
  while (powMeetsTarget(powHash(regtest, header), header.difficulty)) header = { ...header, nonce: header.nonce + 1n };
  const fake: Block = { header, txs: orphan.txs };
  const an = node(a, { ...EMPTY, banLoopback: true });
  await an.p2p.start();
  const seen: string[] = [];
  const socks: Socket[] = [];
  try {
    await drain(an, clock);
    const p = await peer(an.p2p.port, 0, { seen, name: 'fake' });
    socks.push(p.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peer ready');
    p.send(fake);
    await p.closed;
    assert.deepEqual(seen, [], 'no sync with the sender');
    assert.ok(!an.p2p.syncing());
    assert.ok(!an.p2p.peers().some((x) => x.height === 1_000_000), 'the claimed height was not taken');
    assert.ok(an.has('bad-pow'), an.text());
    assert.equal(an.count('peer-dropped'), 1, an.text());
    assert.deepEqual(an.p2p.bannedAddresses(), ['127.0.0.1']);
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
    f.close();
  }
});
