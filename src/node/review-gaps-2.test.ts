// Second review of the far fork work (2026-12-20, evening). The reviewer wrote
// the FIXED tests here so that each passed while its defect existed. The
// defects are fixed, and each test now asserts the right behaviour. The test
// without a label is the orchestrator's: it lets a sender have many races in a
// row and then checks every adopted block the way a node that saw the chain in
// order checks it. Report: docs/reviews/node-gaps-review-2.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { ConsensusError, blockId, devSecretKeys, merkleRoot, nextDifficulty, serializeBlock, signCert, signCheckpoint, signTransfer, tagged, toHex, txId, validateHeader, walletKeyFromSeed } from '../core/index.ts';
import type { Block, BlockHeader } from '../core/index.ts';
import { ChainState } from './chain.ts';
import { STATUS_INVALID, STATUS_VALID } from './store.ts';
import type { AcceptResult, ChainOptions, ForkSlot } from './chain.ts';
import { P2P } from './p2p.ts';
import type { P2POptions } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, extra, feed, grind, mine, mineOne, openChain, regtest } from './testkit.ts';

function started(r: AcceptResult): boolean {
  return r.status === 'weighed' && r.started === true;
}

// A block on an explicit ancestry (oldest first, ending with the parent), with
// no transactions. The difficulty is the in order one unless given.
function build(anc: BlockHeader[], ts: number, tag: number, difficulty?: bigint): Block {
  const parent = anc[anc.length - 1];
  const header: BlockHeader = {
    version: 1,
    height: parent.height + 1,
    prevId: blockId(parent),
    txRoot: merkleRoot([]),
    timestamp: ts,
    difficulty: difficulty ?? nextDifficulty(regtest, anc.slice(-91)),
    miner: addr('m'),
    extra: extra(tag),
    nonce: 0n,
  };
  return { header: grind(regtest, header), txs: [] };
}

function badDifficulty(header: BlockHeader, prevHeaders: BlockHeader[], now: number): boolean {
  try {
    validateHeader(regtest, header, { prevHeaders, now });
    return false;
  } catch (err) {
    return err instanceof ConsensusError && err.code === 'bad-difficulty';
  }
}

// A node with 160 blocks of its own, two seconds apart after the first five.
// Dogecoin's rule on regtest (T 2) never raises the difficulty, and five slow
// blocks bring it from 20,000 to 2,633, so it stays above the minimum. Block 25
// is stamped 400 s ahead. The windows of the blocks up to 116 still see that
// stamp, so the time a block reads depends on whether its window reaches back
// to block 25. That is what makes the full 91 headers differ from 82 below.
const HIGH_AT = 25;
function busyChain(farFork?: ChainOptions['farFork']) {
  const clock = new Clock();
  clock.t = regtest.genesisTimestamp + 100_000;
  const a = ChainState.open({ params: regtest, dataDir: ':memory:', now: clock.now, farFork });
  const path: BlockHeader[] = [a.headerAt(0)!];
  for (let h = 1; h <= 160; h++) {
    const before = h === HIGH_AT + 1 ? path[h - 2].timestamp + 2 : path[h - 1].timestamp;
    const blk = build(path, before + (h <= 5 ? 12 : h === HIGH_AT ? 402 : 2), 1);
    const r = a.acceptBlock(blk);
    assert.ok(r.status === 'accepted' && r.newTip, JSON.stringify(r));
    path.push(blk.header);
  }
  return { clock, a, path };
}

// Finding 1. The weighed fork keeps 101 headers. One step back of 10 uses the
// 10 spare ones. A second step back before they are filled again left 82, and
// the block was checked against a shorter window than a node that sees the
// chain in order uses. The node then refused a valid block and weighed one
// with the wrong difficulty, and a fork held in memory was stored and adopted
// with that block in it. Now the node checks a block only against the full 91
// headers. When it no longer holds them it gives the fork up, and the fork is
// weighed again from its start, in order, when the sender shows it again.
test('FIXED a step back the node cannot check exactly ends the fork, and the block with the wrong difficulty is refused', () => {
  const { clock, a, path } = busyChain();
  const s: ForkSlot = { probe: null };
  try {
    // A far fork from height 100: 30 blocks, all weighed.
    const fork = path.slice(0, 101);
    const blocks: Block[] = [];
    for (let i = 0; i < 30; i++) {
      // Block 111 takes 12 s. A window that starts above block 25 reads that, the full one reads 1.
      const blk = build(fork, fork[fork.length - 1].timestamp + (i === 10 ? 12 : 2), 2);
      assert.equal(a.acceptBlock(blk, { slot: s }).status, 'weighed');
      fork.push(blk.header);
      blocks.push(blk);
    }
    // The sender's side moves to another block 121: the fork steps back 10.
    const x1 = build(fork.slice(0, 121), fork[120].timestamp + 2, 3);
    const r1 = a.acceptBlock(x1, { slot: s });
    assert.ok(r1.status === 'weighed' && !started(r1), JSON.stringify(r1));
    // Then to another block 112: 10 back from x1, a second step back of 10.
    const anc = fork.slice(0, 112);
    const full = nextDifficulty(regtest, anc.slice(-91));
    const short = nextDifficulty(regtest, anc.slice(-82));
    assert.notEqual(full, short, 'set up: the two windows give different difficulties');
    const valid = build(anc, anc[111].timestamp + 2, 4, full);
    const forged = build(anc, anc[111].timestamp + 2, 4, short);
    assert.ok(!badDifficulty(valid.header, anc.slice(-91), clock.t), 'control: the in order check takes the valid block');
    assert.ok(badDifficulty(forged.header, anc.slice(-91), clock.t), 'control: the in order check refuses the forged block');

    // The node cannot check either block exactly, so it weighs neither and gives the fork up.
    assert.equal(a.acceptBlock(valid, { slot: s }).status, 'orphan');
    assert.equal(a.weighing(s), false);
    assert.equal(a.acceptBlock(forged, { slot: s }).status, 'orphan');
    assert.equal(a.weighing(s), false);

    // The sender shows the fork again from its start. Every block is checked in order now.
    for (const blk of blocks.slice(0, 11)) assert.equal(a.acceptBlock(blk, { slot: s }).status, 'weighed');
    // Both blocks waited. The valid one was weighed with the fork, the forged one was refused.
    assert.equal(a.acceptBlock(valid, { slot: s }).status, 'weighed');
    const rf = a.acceptBlock(forged, { slot: s });
    assert.ok(rf.status === 'rejected' && rf.code === 'bad-difficulty', JSON.stringify(rf));
    // The refusal changed nothing: the fork still ends at the valid block.
    const next = build([...anc, valid.header], valid.header.timestamp + 2, 6);
    assert.equal(a.acceptBlock(next, { slot: s }).status, 'weighed');
    assert.ok(!a.hasBlock(blockId(forged.header)));
    assert.equal(a.tip().height, 160);
  } finally {
    a.close();
  }
});

// The orchestrator's own test for the same rule. A sender has races of 1 to 10
// blocks again and again, often two in a row, while the node weighs its fork.
// Every block it sends is valid, so the node must never refuse one. When the
// fork is adopted, a second node that sees the adopted chain in order must
// accept every block of it. Run once with the fork held in memory and once
// with only its ids held.
for (const mode of ['held in memory', 'held by its ids'] as const) {
  test(`whatever races the sender has, the adopted fork passes an in order check block by block (${mode})`, (t) => {
    const { clock, a, path } = busyChain(mode === 'held by its ids' ? { bodyBytes: 0 } : undefined);
    const b = openChain(clock);
    const s: ForkSlot = { probe: null };
    let seed = 20261220;
    const rnd = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >>> 8) % n;
    };
    try {
      // The sender's chain: the node's first 100 blocks, then its own.
      const fork = path.slice(0, 101);
      const blocks: Block[] = [];
      let tag = 10;
      let adopted = false;
      let stepsBack = 0;
      let givenUp = 0;
      const ok = (r: AcceptResult) => r.status === 'weighed' || r.status === 'accepted' || r.status === 'known';
      const done = (r: AcceptResult) => r.status === 'accepted' && r.newTip;
      // Sends the sender's whole fork again, as a sync from its start does.
      const resend = (from: number): AcceptResult => {
        let last: AcceptResult = { status: 'known' };
        for (const blk of blocks.slice(from)) {
          last = a.acceptBlock(blk, { slot: s });
          assert.ok(ok(last), `a valid block was not taken on the second pass: ${JSON.stringify(last)}`);
          if (done(last)) adopted = true;
        }
        return last;
      };
      const send = (blk: Block): void => {
        fork.push(blk.header);
        blocks.push(blk);
        let r = a.acceptBlock(blk, { slot: s });
        if (r.status === 'orphan') {
          // The node gave the fork up. The sender shows it again from its start.
          givenUp++;
          r = resend(0);
        }
        assert.ok(ok(r), `a valid block was refused: ${JSON.stringify(r)}`);
        if (r.status === 'weighed' && r.refetchFrom !== undefined) r = resend(r.refetchFrom - 101);
        if (done(r)) adopted = true;
      };
      const stepBack = (): void => {
        const own = blocks.length;
        if (own < 2) return;
        const d = 1 + rnd(Math.min(10, own - 1));
        fork.length -= d;
        blocks.length -= d;
        stepsBack++;
        send(build(fork, fork[fork.length - 1].timestamp + 2, tag++));
      };
      for (let i = 0; i < 3000 && !adopted; i++) {
        if (rnd(10) === 0) {
          stepBack();
          if (!adopted && rnd(2) === 0) stepBack();
        } else {
          send(build(fork, fork[fork.length - 1].timestamp + 2, tag++));
        }
      }
      assert.ok(adopted, `the fork was adopted (it has ${blocks.length} blocks after ${stepsBack} steps back, given up ${givenUp} times, work ${a.tip().chainWork})`);
      assert.ok(stepsBack >= 10, `the sender stepped back ${stepsBack} times`);
      assert.equal(toHex(a.tip().id), toHex(blockId(fork[fork.length - 1])), 'the node is on the sender\'s chain');
      // A node that sees the adopted chain in order takes every block of it.
      for (let h = 1; h <= a.tip().height; h++) {
        const r = b.acceptBlock(a.blockAt(h)!);
        assert.equal(r.status, 'accepted', `block ${h} of the adopted chain fails the in order check: ${JSON.stringify(r)}`);
      }
      assert.equal(toHex(b.tip().id), toHex(a.tip().id));
      assert.equal(b.tip().chainWork, a.tip().chainWork);
      t.diagnostic(`${blocks.length} blocks adopted after ${stepsBack} steps back. The node gave the fork up ${givenUp} times and weighed it again from its start.`);
    } finally {
      a.close();
      b.close();
    }
  });
}

// A node with 40 blocks, a far fork block x at height 30, two blocks a1 and b1
// that both build on x, two blocks c1 and c2 that both build on b1, and a
// second far fork block x2 at height 30. Every call of the clock is one full
// block check (connect reads the clock just before validateHeader).
function siblings() {
  const clock = new Clock();
  let calls = 0;
  const a = ChainState.open({ params: regtest, dataDir: ':memory:', now: () => (calls++, clock.t) });
  const own = mine(a, clock, addr('a'), 40, 1);
  const f = openChain(clock);
  feed(f, own.slice(0, 29));
  const x = mineOne(f, clock, addr('f'), 9).block;
  const a1 = mineOne(f, clock, addr('f'), 9).block;
  const g = openChain(clock);
  feed(g, [...own.slice(0, 29), x]);
  const b1 = mineOne(g, clock, addr('g'), 7).block;
  const c1 = mineOne(g, clock, addr('g'), 7).block;
  const g2 = openChain(clock);
  feed(g2, [...own.slice(0, 29), x, b1]);
  const c2 = mineOne(g2, clock, addr('k'), 3).block;
  const h = openChain(clock);
  feed(h, own.slice(0, 29));
  const x2 = mineOne(h, clock, addr('h'), 5).block;
  f.close();
  g.close();
  g2.close();
  h.close();
  return { a, x, a1, b1, c1, c2, x2, calls: () => calls };
}

// Finding 2. Two blocks on the same weighed block, sent in turn, each made the
// fork step back and weigh the other in full again, and nothing was counted.
// Two blocks mined once bought any number of full block checks. Now one step
// back is free, because that is what a race looks like. A second one before
// the fork has grown past its highest block counts as a new start.
test('FIXED two sibling blocks sent in turn: the first swap is a race, the swap back counts as a start', () => {
  const { a, x, a1, b1, c1, c2 } = siblings();
  try {
    assert.ok(started(a.acceptBlock(x)));
    assert.equal(a.acceptBlock(a1).status, 'weighed');
    const first = a.acceptBlock(b1);
    assert.ok(first.status === 'weighed' && !started(first), JSON.stringify(first));
    assert.ok(started(a.acceptBlock(a1)), 'the swap back counts');
    assert.ok(started(a.acceptBlock(b1)), 'and so does every further one');
    // The fork grows past its highest block. The next race is free again.
    const up = a.acceptBlock(c1);
    assert.ok(up.status === 'weighed' && !started(up), JSON.stringify(up));
    const race = a.acceptBlock(c2);
    assert.ok(race.status === 'weighed' && !started(race), JSON.stringify(race));
    assert.ok(started(a.acceptBlock(c1)));
    assert.equal(a.tip().height, 40);
  } finally {
    a.close();
  }
});

// Finding 2, second form: two one block forks from the same block of the best
// chain, sent in turn.
test('FIXED two one block far forks from the same block: the first swap is a race, the swap back counts as a start', () => {
  const { a, x, x2 } = siblings();
  try {
    assert.ok(started(a.acceptBlock(x)));
    const first = a.acceptBlock(x2);
    assert.ok(first.status === 'weighed' && !started(first), JSON.stringify(first));
    assert.ok(started(a.acceptBlock(x)));
    assert.ok(started(a.acceptBlock(x2)));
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

// Finding 2 over the network, with bans switched on for loopback as for real
// addresses and no free processor time. The peer sends a1 and b1 in turn. It
// is dropped and banned at the first swap back, after a handful of checks.
test('FIXED network: a peer that sends two sibling far fork blocks in turn is dropped and banned at the swap back', async () => {
  const { a, x, a1, b1, calls } = siblings();
  const lines: string[] = [];
  const opts: P2POptions = { chain: a, port: 0, retryMs: 100, log: (l) => lines.push(l), banLoopback: true, farFreeMs: 0, farPasses: 1 };
  const p2p = new P2P(opts);
  await p2p.start();
  const peer = await loosePeer(p2p);
  try {
    const start = calls();
    peer.send(x);
    peer.send(a1);
    await waitFor(() => calls() - start >= 2, 2000, 'the first two blocks to be weighed');
    const before = calls();
    for (let i = 0; i < 100; i++) {
      peer.send(b1);
      peer.send(a1);
    }
    await peer.closed;
    assert.ok(lines.some((l) => l.startsWith('peer-dropped') && l.includes('far fork again')), lines.join('\n'));
    assert.deepEqual(p2p.bannedAddresses(), ['127.0.0.1']);
    assert.ok(calls() - before <= 2, `the node checked ${calls() - before} of the 200 blocks`);
    assert.equal(a.tip().height, 40);
  } finally {
    peer.sock.destroy();
    await p2p.stop();
    a.close();
  }
});

// The same peer with the real setting: far forks that cost the node less than
// two seconds of processor time never lead to a ban. The swaps here cost
// microseconds each, so the peer stays. On the main network one check is a
// scrypt hash and the body check, and the ban comes when two seconds are used.
test('network: swaps that cost less than two seconds of processor time in all do not ban the peer', async () => {
  const { a, x, a1, b1 } = siblings();
  const lines: string[] = [];
  const p2p = new P2P({ chain: a, port: 0, retryMs: 100, log: (l) => lines.push(l), banLoopback: true });
  await p2p.start();
  const peer = await loosePeer(p2p);
  try {
    peer.send(x);
    peer.send(a1);
    for (let i = 0; i < 20; i++) {
      peer.send(b1);
      peer.send(a1);
    }
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(lines.filter((l) => l.startsWith('peer-dropped')).length, 0, lines.join('\n'));
    assert.equal(p2p.peers().length, 1);
    assert.deepEqual(p2p.bannedAddresses(), []);
  } finally {
    peer.sock.destroy();
    await p2p.stop();
    a.close();
  }
});

// Finding P1 (cross-check of 2026-12-21), fixed. REFUSE_WEIGHED raises the alarm when
// a checkpoint names a block of the refused fork. The node saves the answer of
// that lookup until the tip or the set of checkpoints changes, and a weighed
// block added later was not looked at. A fork refused while it was short of
// the named height kept the saved "nothing pinned" after it reached that
// height, and the alarm came only when the tip moved.
test('FIXED P1: a checkpoint that names a block the weighed fork reaches later raises the alarm at once', () => {
  const { a, path } = busyChain();
  const s: ForkSlot = { probe: null };
  try {
    const dev = devSecretKeys(regtest);
    assert.equal(a.addCert(signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0)), 'accepted');
    // A far fork from height 100, two seconds apart like the best chain.
    const fork = path.slice(0, 101);
    const blocks: Block[] = [];
    for (let i = 0; i < 90; i++) {
      const blk = build(fork, fork[fork.length - 1].timestamp + 2, 7);
      blocks.push(blk);
      fork.push(blk.header);
    }
    // The first fork block with more work than the tip: the first refusal.
    const above = (h: number) => path.slice(101, h + 1).reduce((w, x) => w + x.difficulty, 0n);
    const best = above(160);
    let work = 0n;
    let first = -1;
    for (const blk of blocks) {
      work += blk.header.difficulty;
      if (work > best) { first = blk.header.height; break; }
    }
    assert.ok(first > 160, `first refusal at ${first}`);
    // A pending checkpoint above the tip names the fork's block three above that.
    const named = first + 3;
    const namedBlock = blocks[named - 101];
    assert.equal(a.addCheckpoint(signCheckpoint(regtest, dev.checkpoint.secretKey, 1, named, blockId(namedBlock.header))), 'pending');
    const refused: number[] = [];
    a.on('reorg-refused', (e: { forkTip: { height: number }; reason: string }) => refused.push(e.forkTip.height));
    const tip = toHex(a.tip().id);
    for (const blk of blocks) {
      const h = blk.header.height;
      const r = a.acceptBlock(blk, { slot: s });
      assert.ok(r.status === 'weighed' && r.refetchFrom === undefined, `height ${h}: ${JSON.stringify(r)}`);
      if (h < named) {
        assert.equal(a.alarm(), null, `no alarm before the fork holds the named block (height ${h})`);
        continue;
      }
      assert.deepEqual(refused.slice(-1), [h], `the fork is refused at ${h}`);
      assert.equal(toHex(a.tip().id), tip, 'the tip has not moved');
      assert.equal(a.alarmHeight(), named, `the alarm is raised at ${named} when the fork reaches it`);
      break;
    }
    assert.ok(refused.length >= 3 && refused[0] === first, `refusals at ${refused.join(',')}`);
  } finally {
    a.close();
  }
});

// Finding C1 (code review of 2026-12-21), fixed. When a fork that has shown its work
// is stored, the store write keeps a row that is there already, but the cache
// got a fresh VALID entry for every block of the fork. A block another sender
// had stored meanwhile, and that a failed switch had marked INVALID, so became
// VALID again in the cache. And markInvalid skips a child whose row is INVALID
// already, so the blocks stored under it stayed VALID.
// C1_STRICT: after the first failed switch, the other sender's fork that holds
// the INVALID blocks is ended at once (the fix ends it there).
const C1_STRICT = true;
test('FIXED C1: a block two senders both show, found invalid through one of them, is not stored as valid through the other', (t) => {
  const { a, path } = busyChain();
  const B: ForkSlot = { probe: null };
  const C: ForkSlot = { probe: null };
  const status = (blk: Block): number | undefined => (a as any).store.blockRow(blockId(blk.header))?.status;
  try {
    // A transfer from a key with no coins: it passes the body checks and fails when it is applied.
    const empty = walletKeyFromSeed(tagged('review-gaps-2-c1', new Uint8Array([1])));
    const bad = signTransfer(regtest, empty, { nonce: 0, to: addr('c1-to'), amount: 1n, fee: 0n });
    // W1, W2 (with the bad transfer), W3: a far fork from height 100.
    const w = path.slice(0, 101);
    const W: Block[] = [];
    for (let i = 0; i < 3; i++) {
      const blk = build(w, w[w.length - 1].timestamp + 2, 20 + i);
      if (i === 1) {
        blk.txs = [bad];
        blk.header = grind(regtest, { ...blk.header, txRoot: merkleRoot([txId(bad)]) });
      }
      W.push(blk);
      w.push(blk.header);
    }
    const onTop = (anc: BlockHeader[], tag: number, n: number): Block[] => {
      const out: Block[] = [];
      const ctx = anc.slice();
      for (let i = 0; i < n; i++) {
        const blk = build(ctx, ctx[ctx.length - 1].timestamp + 1, tag);
        out.push(blk);
        ctx.push(blk.header);
      }
      return out;
    };
    // Step 2: B shows W1, W2, W3 and its own V4. All weighed, far and short.
    for (const blk of W) assert.equal(a.acceptBlock(blk, { slot: B }).status, 'weighed', `B W${blk.header.height - 100}`);
    const V = onTop(w, 31, 200);
    assert.equal(a.acceptBlock(V[0], { slot: B }).status, 'weighed', 'B V4');
    // Step 3: C shows W1, W2, W3 and Y4, Y5 and so on until its fork is stored and the switch fails at W2.
    for (const blk of W) assert.equal(a.acceptBlock(blk, { slot: C }).status, 'weighed', `C W${blk.header.height - 100}`);
    const Y = onTop(w, 32, 200);
    let rC: AcceptResult | undefined;
    let nY = 0;
    for (const blk of Y) {
      rC = a.acceptBlock(blk, { slot: C });
      nY++;
      if (rC.status !== 'weighed') break;
    }
    assert.ok(rC && rC.status === 'rejected', `C's fork after Y${nY + 3}: ${JSON.stringify(rC)}`);
    assert.equal(status(W[1]), STATUS_INVALID, 'W2 is INVALID after the first failed switch');
    assert.equal(status(W[2]), STATUS_INVALID, 'W3 is INVALID after the first failed switch');
    t.diagnostic(`step 3: C's fork stored and refused at Y${nY + 3} (${JSON.stringify(rC)}); slot B holds a fork: ${B.probe !== null}`);
    if (C1_STRICT) assert.equal(B.probe, null, 'after step 3 slot B holds no fork');
    // Step 4: B sends V5, V6 and so on.
    const answers: string[] = [];
    let last = 0;
    for (let i = 1; i < V.length; i++) {
      const r = a.acceptBlock(V[i], { slot: B });
      answers.push(r.status === 'rejected' ? `rejected ${r.code}` : r.status);
      last = i;
      if (r.status !== 'weighed') break;
    }
    const seen = new Map<string, number>();
    for (const x of answers) seen.set(x, (seen.get(x) ?? 0) + 1);
    t.diagnostic(`step 4: B's blocks V5 to V${last + 4}: ${[...seen].map(([k, n]) => `${k} x${n}`).join(', ')}`);
    // What a correct node does, all three read before one comparison: W3 sent again is refused as
    // invalid-block, no block of B is stored as VALID, and a block on B's last block is refused with
    // bad-parent (its parent stored INVALID) or kept as an orphan (its parent never stored).
    const say = (r: AcceptResult) => (r.status === 'rejected' ? `rejected ${r.code}` : r.status);
    const w3 = say(a.acceptBlock(W[2], { slot: B }));
    const validV = V.slice(0, last + 1).filter((blk) => status(blk) === STATUS_VALID).map((blk) => blk.header.height);
    const next = onTop([...w, ...V.slice(0, last + 1).map((x) => x.header)], 33, 1)[0];
    const rn = say(a.acceptBlock(next, { slot: B }));
    const got = { w3, validB: validV.length, nextRefused: rn === 'rejected bad-parent' || rn === 'orphan' };
    assert.deepEqual(got, { w3: 'rejected invalid-block', validB: 0, nextRefused: true }, `W3 again: ${w3}; B's blocks stored VALID at heights ${validV.join(',') || 'none'}; a block on B's last block: ${rn}`);
  } finally {
    a.close();
  }
});

// Finding G1 (code review of 2026-12-21). The sender's own block was weighed
// or stored, then a block that waited for it brought its branch to a switch,
// and the switch failed at an earlier block or at the sender's block itself.
// Everything from there on was marked INVALID, the sender's block too, but
// acceptBlock still answered accepted for it.
test('FIXED G1: a block whose fork a waiting block brought to a failed switch is not answered as accepted', (t) => {
  const empty = walletKeyFromSeed(tagged('review-gaps-2-g1', new Uint8Array([1])));
  const bad = signTransfer(regtest, empty, { nonce: 0, to: addr('g1-to'), amount: 1n, fee: 0n });
  const withBad = (blk: Block): Block => {
    blk.txs = [bad];
    blk.header = grind(regtest, { ...blk.header, txRoot: merkleRoot([txId(bad)]) });
    return blk;
  };
  const onTop = (anc: BlockHeader[], tag: number, n: number, badAt = -1): Block[] => {
    const out: Block[] = [];
    const ctx = anc.slice();
    for (let i = 0; i < n; i++) {
      const blk = build(ctx, ctx[ctx.length - 1].timestamp + 1, tag);
      if (i === badAt) withBad(blk);
      out.push(blk);
      ctx.push(blk.header);
    }
    return out;
  };
  const say = (r: AcceptResult) => (r.status === 'rejected' ? `rejected ${r.code}` : r.status);
  const got: Record<string, unknown> = {};
  const want: Record<string, unknown> = {};

  // Case 1: a far fork from height 100, W1, W2 (the bad transfer), W3, V4 and on. The fork has the
  // work it needs at block K. Slot S shows the fork up to K - 2, slot T sends K (it waits), then S sends K - 1.
  {
    const { a, path } = busyChain();
    const S: ForkSlot = { probe: null };
    const T: ForkSlot = { probe: null };
    const status = (blk: Block): number | undefined => (a as any).store.blockRow(blockId(blk.header))?.status;
    try {
      const fork = onTop(path.slice(0, 101), 41, 200, 1);
      const replaced = path.slice(101).reduce((w, x) => w + x.difficulty, 0n);
      let work = 0n;
      let k = -1;
      for (let i = 0; i < fork.length && k < 0; i++) {
        work += fork[i].header.difficulty;
        if (work >= 2n * replaced) k = i;
      }
      assert.ok(k > 5, `the fork has the work at index ${k}`);
      for (let i = 0; i <= k - 2; i++) {
        const r = a.acceptBlock(fork[i], { slot: S });
        assert.equal(r.status, 'weighed', `S block at ${fork[i].header.height}: ${JSON.stringify(r)}`);
      }
      assert.equal(a.acceptBlock(fork[k], { slot: T }).status, 'orphan', 'K waits for its parent');
      const own = fork[k - 1];
      const first = a.acceptBlock(own, { slot: S });
      const again = a.acceptBlock(own, { slot: S });
      t.diagnostic(`case 1: K at height ${fork[k].header.height}; K - 1 answered ${JSON.stringify(first)}; sent again ${JSON.stringify(again)}; W2 ${status(fork[1])}, K - 1 ${status(own)}`);
      got.case1 = { first: say(first), again: say(again), stored: status(own) };
      want.case1 = { first: 'rejected invalid-block', again: 'rejected invalid-block', stored: STATUS_INVALID };
    } finally {
      a.close();
    }
  }

  // Case 2: a short side branch from height 155 (not far). X2 to X6 wait in the pool, then X1 (the
  // bad transfer) comes, is stored, and X6 gives the branch more work than the tip: the switch fails at X1.
  {
    const { a, path } = busyChain();
    const status = (blk: Block): number | undefined => (a as any).store.blockRow(blockId(blk.header))?.status;
    try {
      const x = onTop(path.slice(0, 156), 42, 6, 0);
      for (let i = 5; i >= 1; i--) assert.equal(a.acceptBlock(x[i]).status, 'orphan', `X${i + 1} waits`);
      const tip = toHex(a.tip().id);
      const first = a.acceptBlock(x[0]);
      const again = a.acceptBlock(x[0]);
      t.diagnostic(`case 2: X1 answered ${JSON.stringify(first)}; sent again ${JSON.stringify(again)}; X1 ${status(x[0])}, X6 ${status(x[5])}; tip unchanged ${toHex(a.tip().id) === tip}`);
      got.case2 = { first: say(first), again: say(again), stored: status(x[0]) };
      want.case2 = { first: 'rejected invalid-block', again: 'rejected invalid-block', stored: STATUS_INVALID };
    } finally {
      a.close();
    }
  }
  assert.deepEqual(got, want);
});
