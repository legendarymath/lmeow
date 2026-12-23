// Demonstration tests for docs/reviews/node-review.md.
// FINDING tests pass today and assert behaviour the review calls wrong.
// FIXED tests were FINDING tests and now assert the behaviour after the fix.
// CHECKED tests pass today and record an attack the code stops.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import {
  COIN,
  blockId,
  devSecretKeys,
  encodeAddress,
  founderKeys,
  keyFromSeed,
  parseHeader,
  serializeBlock,
  serializeCheckpoint,
  serializeHeader,
  signCert,
  signCheckpoint,
  signReserveRelease,
  signTransfer,
  tagged,
  toHex,
  utf8,
} from '../core/index.ts';
import type { Block, BlockHeader, Bytes, Tx } from '../core/index.ts';
import { ChainState } from './chain.ts';
import { Mempool } from './mempool.ts';
import { startApi } from './api.ts';
import { P2P } from './p2p.ts';
import { FakeChain, waitFor } from './net_testkit.ts';
import { Clock, STEP, addr, feed, forgeBlock, grind, mine, mineOne, openChain, regtest, tempDir, testKey } from './testkit.ts';

const FEE = COIN / 10n;
const dev = devSecretKeys(regtest);
const cert1 = signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0);
const key2 = keyFromSeed(tagged('node-review-ckpt', utf8('2')));

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Every table that holds consensus state or an index derived from the best chain.
function dump(chain: ChainState): string {
  const db = (chain as any).store.db;
  const q = (sql: string) => db.prepare(sql).all();
  return JSON.stringify({
    accounts: q('SELECT hex(addr) a, balance b, nonce n FROM accounts ORDER BY addr'),
    burns: q('SELECT hex(id) i FROM burns ORDER BY id'),
    pubkeys: q('SELECT hex(addr) a, hex(pubkey) k FROM pubkeys ORDER BY addr'),
    released: q("SELECT v FROM meta WHERE k = 'released'"),
    best: q('SELECT height h, hex(id) i FROM best ORDER BY height'),
    undo: q('SELECT hex(id) i FROM undo ORDER BY id'),
    txindex: q('SELECT hex(txid) t, height h FROM txindex ORDER BY txid'),
    history: q('SELECT hex(addr) a, height h, hex(txid) t FROM history ORDER BY addr, height, txid'),
  });
}

function pathTo(chain: ChainState, id: Bytes): Block[] {
  const out: Block[] = [];
  let cur = chain.blockById(id);
  while (cur && cur.height > 0) {
    out.push(cur.block);
    cur = chain.blockById(cur.block.header.prevId);
  }
  return out.reverse();
}

function replay(chain: ChainState, clock: Clock): ChainState {
  const fresh = openChain(clock);
  const r = feed(fresh, chain.blocksFrom(1, chain.tip().height), { initialSync: true });
  assert.ok(r.every((x) => x.status === 'accepted'), JSON.stringify(r.find((x) => x.status !== 'accepted')));
  return fresh;
}

function events(chain: { on(e: string, f: (p: any) => void): unknown }, name: string): any[] {
  const seen: any[] = [];
  chain.on(name, (e) => seen.push(e));
  return seen;
}

test('CHECKED randomized forks, reorgs, refused reorgs and invalid blocks leave state equal to a replay of the best chain', () => {
  const clock = new Clock();
  const tmp = tempDir();
  const alice = testKey('alice');
  const bob = testKey('bob');
  const aliceAddr = alice.address;
  const bobAddr = bob.address;
  const carol = addr('carol');
  const reserveAddr = founderKeys(regtest).reserveAddress;
  const burns = [0, 1, 2, 3].map(() => randomBytes(64));
  const rand = rng(20261219);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
  let main = openChain(clock, regtest, tmp.dir);
  try {
    mine(main, clock, aliceAddr, 6, 0);
    mine(main, clock, bobAddr, 6, 0);
    const fed: Bytes[] = [];
    let reorgs = 0;
    let refused = 0;
    let invalid = 0;
    let failedApply = 0;
    const listen = (c: ChainState) => {
      c.on('reorg', () => reorgs++);
      c.on('reorg-refused', () => refused++);
    };
    listen(main);

    for (let step = 0; step < 14; step++) {
      const tip = main.tip().height;
      const candidates: Bytes[] = [...fed.slice(-12)];
      for (let h = Math.max(1, tip - 13); h <= tip; h++) candidates.push(blockId(main.headerAt(h)!));
      const deep = step === 10;
      // Step 3 puts an invalid block on the tip. Step 8 makes a 2 block branch heavier only
      // through an invalid third block, so the failure happens in the middle of a reorg.
      // Steps 5 and 12 build a 4 block branch from 2 below the tip, a sure reorg.
      const forceBad = step === 3 || step === 8;
      const parent = deep ? blockId(main.headerAt(tip - 11)!) : step === 3 ? main.tip().id : step === 8 ? blockId(main.headerAt(tip - 2)!) : step === 5 || step === 12 ? blockId(main.headerAt(tip - 2)!) : pick(candidates);
      const builder = openChain(clock);
      feed(builder, pathTo(main, parent), { initialSync: true });

      const ntx = Math.floor(rand() * 4);
      for (let i = 0; i < ntx; i++) {
        const kind = rand();
        let tx: Tx;
        if (kind < 0.4) {
          tx = signTransfer(regtest, alice, { nonce: builder.pendingNonce(aliceAddr), to: pick([carol, bobAddr]), amount: BigInt(1 + Math.floor(rand() * 5)) * COIN, fee: FEE });
        } else if (kind < 0.7) {
          tx = signTransfer(regtest, bob, { nonce: builder.pendingNonce(bobAddr), to: pick([carol, aliceAddr]), amount: BigInt(1 + Math.floor(rand() * 5)) * COIN, fee: 2n * FEE });
        } else {
          const tickets = BigInt(1 + Math.floor(rand() * 9)) * 1_000_000n;
          tx = signReserveRelease(regtest, dev.reserve, { nonce: builder.pendingNonce(reserveAddr), to: pick([carol, aliceAddr]), amount: tickets * regtest.pawsPerTicketUnit, burnId: pick(burns), burnTickets: tickets });
        }
        builder.addTx(tx);
      }
      const made: Block[] = [];
      const n = deep ? 13 : step === 8 ? 2 : step === 5 || step === 12 ? 4 : 1 + Math.floor(rand() * 3);
      for (let i = 0; i < n; i++) {
        const { block, result } = mineOne(builder, clock, pick([aliceAddr, bobAddr, carol]), 1 + Math.floor(rand() * 200));
        assert.equal(result.status, 'accepted');
        made.push(block);
      }
      if (forceBad || rand() < 0.15) {
        // A block whose transfer skips a nonce: stateless checks pass, applying it fails.
        const t = builder.tip().height;
        const prev: BlockHeader[] = [];
        for (let h = Math.max(0, t - 90); h <= t; h++) prev.push(builder.headerAt(h)!);
        clock.t += STEP;
        const bad = signTransfer(regtest, alice, { nonce: builder.account(aliceAddr).nonce + 5, to: carol, amount: COIN, fee: FEE });
        made.push(forgeBlock(regtest, prev, carol, [bad], clock.t));
        invalid++;
      }
      builder.close();
      for (const r of feed(main, made)) if (r.status === 'rejected') failedApply++;
      for (const b of made) fed.push(blockId(b.header));

      if (step % 6 === 5) {
        main.close();
        main = openChain(clock, regtest, tmp.dir);
        listen(main);
      }
      const fresh = replay(main, clock);
      assert.equal(dump(main), dump(fresh), `state differs from replay after step ${step}`);
      fresh.close();
    }
    assert.ok(reorgs > 0, 'the run exercised at least one reorg');
    assert.ok(refused > 0, 'the run exercised at least one refused reorg');
    assert.ok(invalid > 0, 'the run fed at least one invalid block');
    assert.ok(failedApply > 0, 'at least one invalid block failed while being applied, inside a reorg or on the tip');
  } finally {
    main.close();
    tmp.remove();
  }
});

test('FIXED H1 a bogus checkpoint only steps the node back, and key rotation brings it back to the honest chain', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const b = openChain(clock);
  try {
    const honest = mine(a, clock, addr('m'), 20, 1);
    feed(b, honest);
    assert.equal(a.addCert(cert1), 'accepted');

    // The thief signs height 15 for a block id that does not exist.
    const bogus = randomBytes(32);
    assert.equal(a.addCheckpoint(signCheckpoint(regtest, dev.checkpoint.secretKey, 1, 15, bogus)), 'pending');
    assert.equal(a.tip().height, 14, 'node a steps back below the named height and waits');
    assert.ok(a.hasBlock(blockId(honest[14].header)), 'its own blocks stay stored');

    // While the checkpoint exists, no chain through another block 15 is followed.
    const more = mine(b, clock, addr('m'), 3, 1);
    const r1 = feed(a, more);
    assert.equal(r1[0].status === 'rejected' && r1[0].code, 'checkpoint-conflict');
    const own = mineOne(a, clock, addr('m'), 2);
    assert.equal(own.result.status === 'rejected' && own.result.code, 'checkpoint-conflict');

    // The owner rotates the key from height 1. The bad checkpoint is deleted
    // and the node picks the honest chain again from its stored blocks.
    const cert2 = signCert(regtest, dev.master.secretKey, 2, key2.publicKey, 1);
    assert.equal(a.addCert(cert2), 'accepted');
    assert.equal(a.latestCheckpoint(), undefined);
    assert.equal(toHex(a.tip().id), toHex(b.tip().id));
    assert.equal(a.tip().height, 23);

    // New honest blocks are accepted as usual.
    const next = mine(b, clock, addr('m'), 1, 1);
    assert.equal(a.acceptBlock(next[0]).status, 'accepted');
    assert.equal(toHex(a.tip().id), toHex(b.tip().id));
  } finally {
    a.close();
    b.close();
  }
});

test('FIXED M6 a checkpoint for a block that fails to apply raises the alarm with that height, also after a restart', () => {
  const clock = new Clock();
  const a = openChain(clock);
  try {
    mine(a, clock, addr('m'), 20, 1);
    const prev: BlockHeader[] = [];
    for (let h = 0; h <= 14; h++) prev.push(a.headerAt(h)!);
    const bad = signTransfer(regtest, testKey('nobody'), { nonce: 0, to: addr('x'), amount: COIN, fee: FEE });
    const invalidBlock = forgeBlock(regtest, prev, addr('x'), [bad], a.headerAt(15)!.timestamp);
    assert.equal(a.acceptBlock(invalidBlock).status, 'accepted', 'stored as a side block, never applied');
    a.addCert(cert1);
    const cpBad = signCheckpoint(regtest, dev.checkpoint.secretKey, 1, 15, blockId(invalidBlock.header));
    assert.equal(a.addCheckpoint(cpBad), 'alarm');
    assert.equal(a.tip().height, 20, 'the node keeps its chain');
    assert.match(a.alarm()!, /height 15 failed/);
    assert.equal(a.alarmHeight(), 15);

    // Start up check: a stored checkpoint the best chain does not contain raises the alarm.
    const tmp = tempDir();
    try {
      let c = openChain(clock, regtest, tmp.dir);
      feed(c, a.blocksFrom(1, 20));
      c.addCert(cert1);
      (c as any).store.putCheckpoint(15, serializeCheckpoint(cpBad));
      c.close();
      c = openChain(clock, regtest, tmp.dir);
      assert.equal(c.alarmHeight(), 15);
      c.close();
    } finally {
      tmp.remove();
    }
  } finally {
    a.close();
  }
});

test('FIXED H2 and M7 a fresh node that first synced a short false fork moves to the heavier honest chain, and no sync loop follows', async () => {
  const clock = new Clock();
  const attackerChain = openChain(clock);
  mine(attackerChain, clock, addr('attacker'), 20, 7);
  const tmpH = tempDir();
  const honest = ChainState.open({ params: regtest, dataDir: tmpH.dir, now: clock.now });
  mine(honest, clock, addr('honest'), 30, 1);
  // Spec section 6 rule 1. Leaving a branch more than 10 blocks deep needs twice its work, counted from the fork point.
  while (honest.tip().chainWork < 2n * attackerChain.tip().chainWork) {
    mine(honest, clock, addr('honest'), 1, 1);
  }

  const x = ChainState.open({ params: regtest, dataDir: ':memory:', now: clock.now });
  const syncStarts: string[] = [];
  const xp = new P2P({ chain: x, port: 0, log: (l) => { if (l.startsWith('sync-start')) syncStarts.push(l); } });
  const hp = new P2P({ chain: honest, port: 0 });
  await xp.start();
  await hp.start();
  const refused = events(x, 'reorg-refused');
  const sock: Socket = tcpConnect({ host: '127.0.0.1', port: xp.port });
  try {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (msg.type === 'getblocks') {
          const blocks = attackerChain.blocksFrom(msg.fromHeight, msg.count).map((b) => toHex(serializeBlock(b)));
          sock.write(JSON.stringify({ type: 'blocks', blocks }) + '\n');
        }
      }
    });
    await new Promise<void>((r) => sock.once('connect', () => r()));
    sock.write(JSON.stringify({ type: 'hello', magic: regtest.magic, version: 1, height: 20, tipId: toHex(attackerChain.tip().id), listenPort: 0, nodeId: 'attacker' }) + '\n');
    await waitFor(() => x.tip().height === 20 && !xp.syncing(), 5000, 'sync from the attacker');

    xp.connect('127.0.0.1', hp.port);
    await waitFor(() => toHex(x.tip().id) === toHex(honest.tip().id), 10_000, 'the move to the honest chain');
    await waitFor(() => !xp.syncing(), 5000, 'sync to finish');
    const startsAfterSwitch = syncStarts.length;
    const refusalsAfterSwitch = refused.length;
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(syncStarts.length, startsAfterSwitch, 'no further sync starts');
    assert.equal(refused.length, refusalsAfterSwitch, 'no further refusals');
    assert.equal(xp.syncing(), false);
  } finally {
    sock.destroy();
    await xp.stop();
    await hp.stop();
    x.close();
    honest.close();
    attackerChain.close();
    tmpH.remove();
  }
});

test('FIXED M1 a full mempool never evicts from the incoming sender, so no nonce gap appears', () => {
  const clock = new Clock();
  const chain = openChain(clock);
  try {
    const alice = testKey('alice');
    const aliceAddr = alice.address;
    mine(chain, clock, aliceAddr, 20, 0);
    (chain as any).pool = new Mempool(regtest, 2);
    const t = (nonce: number, fee: bigint) => signTransfer(regtest, alice, { nonce, to: addr('carol'), amount: COIN, fee });
    assert.equal(chain.addTx(t(0, FEE)).status, 'accepted');
    assert.equal(chain.addTx(t(1, FEE)).status, 'accepted');
    // Full. Nonce 2 may not push out alice's own nonce 1, which it depends on.
    const third = chain.addTx(t(2, 10n * FEE));
    assert.equal(third.status === 'rejected' && third.code, 'mempool-full');
    assert.deepEqual(chain.mempool().map((x) => x.nonce), [0, 1]);

    const first = mineOne(chain, clock, addr('pool'), 1);
    assert.equal(first.result.status, 'accepted');
    assert.equal(chain.tip().height, 21);
    assert.equal(chain.account(aliceAddr).nonce, 2);
  } finally {
    chain.close();
  }
});

test('FIXED H3 every template on the current tip stays valid, so 32 more requests do not lose the found block', async () => {
  const clock = new Clock();
  const chain = openChain(clock);
  const api = await startApi({ chain, port: 0 });
  try {
    mine(chain, clock, addr('m'), 3, 0);
    const minerText = encodeAddress(regtest, addr('m'));
    const base = `http://127.0.0.1:${api.port}`;
    const mineRes = await fetch(`${base}/mining/template?miner=${minerText}`);
    const tpl = (await mineRes.json()) as any;
    for (let i = 0; i < 32; i++) {
      const r = await fetch(`${base}/mining/template?miner=${minerText}`, { headers: { origin: 'http://evil.example' } });
      assert.equal(r.headers.get('access-control-allow-origin'), '*');
      await r.text();
    }
    const header = grind(regtest, parseHeader(Buffer.from(tpl.headerHex, 'hex')));
    const sub = await fetch(`${base}/mining/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ templateId: tpl.templateId, headerHex: toHex(serializeHeader(header)) }),
    });
    const body = (await sub.json()) as any;
    assert.equal(body.accepted, true);
    assert.equal(chain.tip().height, 4);
  } finally {
    await api.close();
    chain.close();
  }
});

test('FIXED M2 a peer that answers every getblocks with an old block is dropped and the node syncs from the honest peer', async () => {
  const x = new FakeChain();
  const honest = new FakeChain();
  const hb = honest.mine(10);
  x.acceptBlock(hb[0]);
  const xp = new P2P({ chain: x, port: 0 });
  const hp = new P2P({ chain: honest, port: 0 });
  await xp.start();
  await hp.start();
  const sock: Socket = tcpConnect({ host: '127.0.0.1', port: xp.port });
  let answers = 0;
  try {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (msg.type === 'getblocks') {
          answers++;
          setTimeout(() => sock.write(JSON.stringify({ type: 'blocks', blocks: [toHex(serializeBlock(hb[0]))] }) + '\n'), 200);
        }
      }
    });
    await new Promise<void>((r) => sock.once('connect', () => r()));
    sock.write(JSON.stringify({ type: 'hello', magic: x.params.magic, version: 1, height: 1_000_000, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'liar' }) + '\n');
    const closed = new Promise<void>((r) => sock.once('close', () => r()));
    await waitFor(() => xp.syncing(), 2000, 'sync with the liar');
    xp.connect('127.0.0.1', hp.port);
    await closed;
    assert.ok(answers <= 2, `the liar was asked ${answers} times`);
    await waitFor(() => x.tip().height === 10, 3000, 'sync from the honest peer');
    assert.equal(toHex(x.tip().id), toHex(honest.tip().id));
    await waitFor(() => !xp.syncing(), 2000, 'sync to finish');
  } finally {
    sock.destroy();
    await xp.stop();
    await hp.stop();
  }
});

test('FIXED M3 a side chain forking far below the tip is weighed and not stored', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const f = openChain(clock);
  try {
    mine(a, clock, addr('m'), 40, 1);
    const fork = mine(f, clock, addr('f'), 15, 9);
    const r = feed(a, fork);
    assert.ok(r.every((x) => x.status === 'weighed' && x.refetchFrom === undefined));
    assert.ok(fork.every((b) => !a.hasBlock(blockId(b.header))), 'none of the 15 blocks of a fork from genesis is kept');
    const count = (a as any).store.db.prepare('SELECT COUNT(*) AS n FROM blocks').get().n;
    assert.equal(Number(count), 41);
    assert.equal(a.tip().height, 40);
  } finally {
    a.close();
    f.close();
  }
});

test('FIXED M5 a retired key signs nothing new, and an alarmed node still follows a 1 block race above the disputed height', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const b = openChain(clock);
  try {
    const blocks = mine(a, clock, addr('m'), 20, 1);
    feed(b, blocks);
    a.addCert(cert1);
    assert.equal(a.addCheckpoint(signCheckpoint(regtest, dev.checkpoint.secretKey, 1, 10, blockId(a.headerAt(10)!))), 'accepted');
    // The owner retires key 1 from height 15 on.
    assert.equal(a.addCert(signCert(regtest, dev.master.secretKey, 2, key2.publicKey, 15)), 'accepted');
    // The old key is refused at every height, also below 15.
    assert.equal(a.addCheckpoint(signCheckpoint(regtest, dev.checkpoint.secretKey, 1, 10, randomBytes(32))), 'rejected');
    assert.equal(a.alarm(), null);

    // The current key signs two blocks at height 16: alarm with disputed height 16.
    assert.equal(a.addCheckpoint(signCheckpoint(regtest, key2.secretKey, 2, 16, blockId(a.headerAt(16)!))), 'accepted');
    assert.equal(a.addCheckpoint(signCheckpoint(regtest, key2.secretKey, 2, 16, randomBytes(32))), 'alarm');
    assert.equal(a.alarmHeight(), 16);

    // An ordinary race above height 16: b found a different block 21 and then 22.
    mineOne(a, clock, addr('m'), 2);
    const race = mine(b, clock, addr('m2'), 2, 3);
    const r = feed(a, race);
    assert.equal(r[1].status === 'accepted' && r[1].reorgDepth, 1);
    assert.equal(toHex(a.tip().id), toHex(b.tip().id));
    a.clearAlarm();
    assert.equal(a.alarm(), null);
  } finally {
    a.close();
    b.close();
  }
});

test('FIXED L1 after a crash between storing a block and switching to it, the node adopts the block at start up', () => {
  const clock = new Clock();
  const tmp = tempDir();
  const src = openChain(clock);
  let a = openChain(clock, regtest, tmp.dir);
  try {
    const blocks = mine(src, clock, addr('m'), 6, 1);
    feed(a, blocks.slice(0, 5));
    (a as any).switchTo = () => {
      throw new Error('simulated crash');
    };
    assert.throws(() => a.acceptBlock(blocks[5]), /simulated crash/);
    a.close();
    a = openChain(clock, regtest, tmp.dir);
    assert.equal(a.tip().height, 6, 'the stored heavier block is adopted on open');
    assert.equal(a.acceptBlock(blocks[5]).status, 'known');
    assert.equal(dump(a), dump(replay(a, clock)), 'state is still consistent with the best chain');
  } finally {
    a.close();
    src.close();
    tmp.remove();
  }
});

test('CHECKED a checkpoint never moves a node by more than 10 blocks: depth is counted the same way in all three paths', () => {
  const clock = new Clock();
  for (const depth of [10, 11]) {
    const a = openChain(clock);
    const b = openChain(clock);
    try {
      const common = mine(a, clock, addr('m'), 10, 1);
      feed(b, common);
      mine(a, clock, addr('m'), depth, 1);
      const side = mine(b, clock, addr('n'), 1, 2);
      feed(a, side);
      a.addCert(cert1);
      const res = a.addCheckpoint(signCheckpoint(regtest, dev.checkpoint.secretKey, 1, 11, blockId(side[0].header)));
      if (depth === 10) {
        assert.equal(res, 'accepted');
        assert.equal(a.tip().height, 11);
      } else {
        assert.equal(res, 'alarm');
        assert.equal(a.tip().height, 21);
      }
    } finally {
      a.close();
      b.close();
    }
  }
});
