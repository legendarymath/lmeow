import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  COIN,
  blockId,
  blockSubsidy,
  devSecretKeys,
  founderKeys,
  keyFromSeed,
  minFee,
  minFeeForTx,
  minedSupplyAt,
  powHash,
  powMeetsTarget,
  signCert,
  signCheckpoint,
  signReserveRelease,
  signKnownKeyTransfer,
  signTransfer,
  txToJson,
  tagged,
  serializeTx,
  toHex,
  txId,
  utf8,
} from '../core/index.ts';
import type { Block, Bytes, Tx } from '../core/index.ts';
import { ChainState } from './chain.ts';
import { Mempool } from './mempool.ts';
import { Clock, STEP, addr, feed, forgeBlock, grind, mine, mineOne, openChain, regtest, tempDir, testKey } from './testkit.ts';

// 0.1 LMEOW, above the per byte minimum of a type 0 transfer (0.05355).
const FEE = COIN / 10n;

function events(chain: ChainState, name: string): unknown[] {
  const seen: unknown[] = [];
  chain.on(name, (e) => seen.push(e));
  return seen;
}

function blocksOf(chain: ChainState, from: number, to: number): Block[] {
  return chain.blocksFrom(from, to - from + 1);
}

function snapshot(chain: ChainState, addrs: Bytes[]): string {
  const accounts = addrs.map((a) => {
    const x = chain.account(a);
    return `${toHex(a)}=${x.balance}/${x.nonce}`;
  });
  const s = chain.supply();
  const t = chain.tip();
  return [...accounts, `tip=${t.height}:${toHex(t.id)}:${t.chainWork}`, `supply=${s.mined}/${s.reserveRemaining}/${s.released}`].join('\n');
}

test('mines 40 blocks with correct balances and supply, and reopens identically from disk', () => {
  const clock = new Clock();
  const tmp = tempDir();
  try {
    const miner = addr('miner');
    let chain = openChain(clock, regtest, tmp.dir);
    const seen = events(chain, 'block');
    mine(chain, clock, miner, 40);
    assert.equal(seen.length, 40);
    assert.equal(chain.tip().height, 40);

    let expected = 0n;
    for (let h = 1; h <= 40; h++) expected += blockSubsidy(regtest, h);
    assert.equal(chain.account(miner).balance, expected);
    const supply = chain.supply();
    assert.equal(supply.mined, minedSupplyAt(regtest, 40));
    assert.equal(supply.mined, expected);
    assert.equal(supply.reserveRemaining, regtest.premine);
    assert.equal(supply.released, 0n);
    assert.ok(chain.hashrateEstimate() > 0);

    const reserve = founderKeys(regtest).reserveAddress;
    const before = snapshot(chain, [miner, reserve]);
    const tipBefore = chain.tip();
    chain.close();

    chain = openChain(clock, regtest, tmp.dir);
    assert.equal(snapshot(chain, [miner, reserve]), before);
    assert.deepEqual(chain.tip().header, tipBefore.header);
    assert.equal(toHex(chain.blockAt(17)!.header.prevId), toHex(blockId(chain.headerAt(16)!)));
    mine(chain, clock, miner, 1);
    assert.equal(chain.tip().height, 41);
    chain.close();
  } finally {
    tmp.remove();
  }
});

test('transfers and a reserve release flow through mempool, template, block and state', () => {
  const clock = new Clock();
  const chain = openChain(clock);
  const alice = testKey('alice');
  const bob = testKey('bob');
  const carol = addr('carol');
  const aliceAddr = alice.address;
  const bobAddr = bob.address;
  mine(chain, clock, aliceAddr, 20);
  mine(chain, clock, bobAddr, 5);
  const aliceStart = chain.account(aliceAddr).balance;
  const bobStart = chain.account(bobAddr).balance;

  const a0 = signTransfer(regtest, alice, { nonce: 0, to: carol, amount: COIN, fee: FEE });
  const a1 = signTransfer(regtest, alice, { nonce: 1, to: carol, amount: 2n * COIN, fee: 5n * FEE });
  const b0 = signTransfer(regtest, bob, { nonce: 0, to: carol, amount: COIN, fee: 10n * FEE });
  assert.equal(chain.addTx(a0).status, 'accepted');
  assert.equal(chain.addTx(a1).status, 'accepted');
  assert.equal(chain.addTx(b0).status, 'accepted');
  assert.equal(chain.pendingNonce(aliceAddr), 2);

  const badNonce = chain.addTx(signTransfer(regtest, alice, { nonce: 5, to: carol, amount: COIN, fee: FEE }));
  assert.equal(badNonce.status, 'rejected');
  assert.equal(badNonce.status === 'rejected' && badNonce.code, 'bad-nonce');

  // a0 and a1 already spend 3 LMEOW plus fees, so the full start balance no longer fits.
  const over = chain.addTx(signTransfer(regtest, alice, { nonce: 2, to: carol, amount: aliceStart - 3n * COIN, fee: FEE }));
  assert.equal(over.status === 'rejected' && over.code, 'insufficient-balance');

  const lowFee = chain.addTx(signTransfer(regtest, alice, { nonce: 2, to: carol, amount: COIN, fee: minFee(regtest, 5355) - 1n }));
  assert.equal(lowFee.status === 'rejected' && lowFee.code, 'low-fee');

  assert.equal(chain.addTx(a0).status, 'known');

  const reserveKey = devSecretKeys(regtest).reserve;
  const burnId = randomBytes(64);
  const tickets = 4_000_000n;
  const release = signReserveRelease(regtest, reserveKey, { nonce: 0, to: carol, amount: tickets * regtest.pawsPerTicketUnit, burnId, burnTickets: tickets });
  assert.equal(chain.addTx(release).status, 'accepted');
  const reuse = signReserveRelease(regtest, reserveKey, { nonce: 1, to: carol, amount: tickets * regtest.pawsPerTicketUnit, burnId, burnTickets: tickets });
  const reused = chain.addTx(reuse);
  assert.equal(reused.status === 'rejected' && reused.code, 'burn-reused');
  assert.equal(chain.mempool().length, 4);

  const miner = addr('pool');
  clock.t += STEP;
  const t = chain.buildTemplate(miner, new Uint8Array(32));
  const order = t.txs.map((tx) => toHex(txId(tx)));
  const at = (tx: Tx) => order.indexOf(toHex(txId(tx)));
  assert.equal(order.length, 4);
  assert.equal(at(b0), 0, 'highest fee first');
  assert.ok(at(a0) < at(a1), 'alice keeps nonce order even though a1 pays more');
  assert.equal(t.reward, blockSubsidy(regtest, t.header.height) + 16n * FEE);

  const { result } = mineOne(chain, clock, miner);
  assert.equal(result.status, 'accepted');
  const mined = chain.blockAt(chain.tip().height)!;
  assert.equal(mined.txs.length, 4);

  assert.equal(chain.mempool().length, 0);
  assert.equal(chain.account(aliceAddr).balance, aliceStart - 3n * COIN - 6n * FEE);
  assert.equal(chain.account(aliceAddr).nonce, 2);
  assert.equal(chain.account(bobAddr).balance, bobStart - COIN - 10n * FEE);
  const releasedAmount = tickets * regtest.pawsPerTicketUnit;
  assert.equal(chain.account(carol).balance, 4n * COIN + releasedAmount);
  assert.ok(chain.account(miner).balance > 0n);

  const supply = chain.supply();
  assert.equal(supply.released, releasedAmount);
  assert.equal(supply.reserveRemaining, regtest.premine - releasedAmount);

  const found = chain.tx(txId(a1))!;
  assert.equal(found.height, chain.tip().height);
  assert.equal(found.confirmations, 1);
  const hist = chain.history(carol, 10);
  assert.equal(hist.length, 4);
  assert.equal(chain.addTx(a0).status, 'known');
  chain.close();
});

test('a heavier side chain of depth 3 reorgs, matches a fresh replay, and returns losing transactions to the mempool', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const b = openChain(clock);
  const kate = testKey('kate');
  const kateAddr = kate.address;
  const dave = addr('dave');
  const prefix = mine(a, clock, kateAddr, 12);
  feed(b, prefix);

  const lost = signTransfer(regtest, kate, { nonce: 0, to: dave, amount: COIN, fee: FEE });
  assert.equal(a.addTx(lost).status, 'accepted');
  const aBlocks = mine(a, clock, addr('minerA'), 3, 1);
  assert.equal(a.blockAt(13)!.txs.length, 1);
  const bBlocks = mine(b, clock, addr('minerB'), 4, 2);

  const reorgs = events(a, 'reorg');
  const results = feed(a, bBlocks);
  assert.deepEqual(results.slice(0, 3).map((r) => r.status === 'accepted' && r.newTip), [false, false, false]);
  const last = results[3];
  assert.equal(last.status, 'accepted');
  assert.equal(last.status === 'accepted' && last.reorgDepth, 3);
  assert.equal(reorgs.length, 1);
  assert.equal((reorgs[0] as { depth: number }).depth, 3);
  assert.equal(toHex(a.tip().id), toHex(b.tip().id));

  assert.deepEqual(a.mempool().map((tx) => toHex(txId(tx))), [toHex(txId(lost))]);
  assert.equal(a.tx(txId(lost))!.height, null);
  assert.equal(a.blockById(blockId(aBlocks[0].header))!.onBestChain, false);

  const fresh = openChain(clock);
  feed(fresh, blocksOf(b, 1, b.tip().height));
  const watch = [kateAddr, dave, addr('minerA'), addr('minerB'), founderKeys(regtest).reserveAddress];
  assert.equal(snapshot(a, watch), snapshot(fresh, watch));
  assert.equal(a.account(addr('minerA')).balance, 0n);

  // the returned transaction is mined again on the new chain
  mine(a, clock, addr('minerA'), 1, 1);
  assert.equal(a.tx(txId(lost))!.height, a.tip().height);
  for (const c of [a, b, fresh]) c.close();
});

test('rewrite rule: 11 deep needs twice the replaced work, initialSync changes nothing', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const b = openChain(clock);
  const prefix = mine(a, clock, addr('minerA'), 9, 1);
  feed(b, prefix);
  mine(a, clock, addr('minerA'), 11, 1);
  const fork = mine(b, clock, addr('minerB'), 22, 2);
  assert.equal(a.tip().height, 20);

  const refused = events(a, 'reorg-refused');
  const tipBefore = toHex(a.tip().id);
  // 12 blocks replace 11: more work, under twice.
  const first = feed(a, fork.slice(0, 21), { initialSync: true });
  // A far fork short of twice the work is weighed and not stored (node review M3).
  assert.ok(first.every((r) => r.status === 'weighed'));
  assert.ok(fork.slice(0, 21).every((b) => !a.hasBlock(blockId(b.header))));
  assert.equal(refused.length, 10);
  const ev = refused[0] as { depth: number; reason: string; forkTip: { height: number } };
  assert.equal(ev.depth, 11);
  assert.equal(ev.reason, 'rewrite-limit');
  assert.equal(ev.forkTip.height, 21);
  assert.equal(toHex(a.tip().id), tipBefore);

  // 22 blocks replace 11: exactly twice the work, the switch happens.
  const last = a.acceptBlock(fork[21]);
  assert.equal(last.status === 'accepted' && last.reorgDepth, 11);
  assert.equal(toHex(a.tip().id), toHex(b.tip().id));
  a.close();
  b.close();
});

test('rewrite rule: 10 deep with a little more work switches', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const b = openChain(clock);
  feed(b, mine(a, clock, addr('minerA'), 9, 1));
  mine(a, clock, addr('minerA'), 10, 1);
  const fork = mine(b, clock, addr('minerB'), 11, 2);
  const r = feed(a, fork);
  const last = r[r.length - 1];
  assert.equal(last.status === 'accepted' && last.reorgDepth, 10);
  assert.equal(toHex(a.tip().id), toHex(b.tip().id));
  a.close();
  b.close();
});

test('rewrite rule: a node reopened from its data folder refuses the same 11 deep fork', () => {
  const clock = new Clock();
  const tmp = tempDir();
  try {
    let a = openChain(clock, regtest, tmp.dir);
    const b = openChain(clock);
    feed(b, mine(a, clock, addr('minerA'), 9, 1));
    mine(a, clock, addr('minerA'), 11, 1);
    const fork = mine(b, clock, addr('minerB'), 12, 2);
    const tipBefore = toHex(a.tip().id);
    a.close();
    a = openChain(clock, regtest, tmp.dir);
    const refused = events(a, 'reorg-refused');
    feed(a, fork, { initialSync: true });
    assert.equal(refused.length, 1);
    assert.equal(toHex(a.tip().id), tipBefore);
    a.close();
    b.close();
  } finally {
    tmp.remove();
  }
});

test('checkpoints: conflict, pending, alarm, end height and key rotation', () => {
  const clock = new Clock();
  const dev = devSecretKeys(regtest);
  const cert1 = signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0);
  const cp = (height: number, id: Bytes, key = dev.checkpoint.secretKey, serial = 1) => signCheckpoint(regtest, key, serial, height, id);

  // A valid checkpoint blocks a heavier conflicting fork.
  const a = openChain(clock);
  const fb = openChain(clock);
  const prefix = mine(a, clock, addr('minerA'), 8, 1);
  feed(fb, prefix);
  mine(a, clock, addr('minerA'), 7, 1);
  assert.equal(a.addCert(cert1), 'accepted');
  assert.equal(a.addCert(cert1), 'known');
  assert.equal(a.addCheckpoint(cp(10, blockId(a.headerAt(10)!))), 'accepted');
  const fork = mine(fb, clock, addr('minerB'), 9, 2);
  const r = feed(a, fork);
  assert.equal(r[0].status, 'accepted');
  assert.equal(r[1].status === 'rejected' && r[1].code, 'checkpoint-conflict');
  assert.equal(a.tip().height, 15);

  // A checkpoint for an unseen block is pending, then enforced when it arrives.
  mine(a, clock, addr('minerA'), 7, 1);
  const n = openChain(clock);
  const side = openChain(clock);
  feed(n, blocksOf(a, 1, 15));
  feed(side, blocksOf(a, 1, 15));
  assert.equal(n.addCert(cert1), 'accepted');
  const a20 = blockId(a.headerAt(20)!);
  assert.equal(n.addCheckpoint(cp(20, a20)), 'pending');
  const sideBlocks = mine(side, clock, addr('minerS'), 6, 3);
  const sr = feed(n, sideBlocks);
  assert.ok(sr.slice(0, 4).every((x) => x.status === 'accepted'));
  assert.equal(sr[4].status === 'rejected' && sr[4].code, 'checkpoint-conflict');
  assert.equal(n.tip().height, 19);
  const ar = feed(n, blocksOf(a, 16, 22));
  assert.ok(ar.every((x) => x.status === 'accepted'));
  assert.equal(toHex(n.tip().id), toHex(a.tip().id));
  assert.equal(toHex(n.latestCheckpoint()!.blockId), toHex(a20));

  // Two valid checkpoints at one height raise the alarm with that disputed
  // height. Fork choice above the disputed height goes on.
  const alarms = events(n, 'alarm');
  assert.equal(n.addCheckpoint(cp(20, blockId(sideBlocks[4].header))), 'alarm');
  assert.equal(alarms.length, 1);
  assert.ok(n.alarm());
  assert.equal(n.alarmHeight(), 20);
  const f = openChain(clock);
  feed(f, blocksOf(a, 1, 20));
  const heavier = mine(f, clock, addr('minerF'), 3, 4);
  const r2 = feed(n, heavier);
  assert.equal(r2[2].status === 'accepted' && r2[2].reorgDepth, 2);
  assert.equal(toHex(n.tip().id), toHex(f.tip().id));
  n.clearAlarm();
  assert.equal(n.alarm(), null);
  assert.equal(n.alarmHeight(), null);

  // A newer certificate retires the old key: its stored checkpoints from
  // validFromHeight on are dropped, and it signs nothing new at any height.
  const key2 = keyFromSeed(tagged('node-chain-test-ckpt', utf8('2')));
  const cert2 = signCert(regtest, dev.master.secretKey, 2, key2.publicKey, 12);
  assert.equal(a.addCert(cert2), 'accepted');
  assert.equal(a.currentCert()!.serial, 2);
  assert.equal(a.addCheckpoint(cp(20, a20)), 'rejected');
  assert.equal(a.addCheckpoint(cp(20, a20, key2.secretKey, 2)), 'accepted');
  assert.equal(a.addCheckpoint(cp(10, blockId(a.headerAt(10)!))), 'rejected');
  assert.equal(a.addCheckpoint(cp(11, blockId(a.headerAt(11)!))), 'rejected');
  assert.equal(a.addCert(cert1), 'known');
  // The old key's checkpoint at 10, below validFromHeight, is still enforced.
  const again = a.acceptBlock(fork[1]);
  assert.equal(again.status === 'rejected' && again.code, 'checkpoint-conflict');

  // Heights above checkpointEndHeight are ignored.
  const short = { ...regtest, checkpointEndHeight: 5 };
  const s = openChain(clock, short);
  mine(s, clock, addr('minerA'), 8, 1);
  assert.equal(s.addCert(signCert(short, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0)), 'accepted');
  assert.equal(s.addCheckpoint(signCheckpoint(short, dev.checkpoint.secretKey, 1, 6, blockId(s.headerAt(6)!))), 'rejected');
  assert.equal(s.latestCheckpoint(), undefined);
  assert.equal(s.addCheckpoint(signCheckpoint(short, dev.checkpoint.secretKey, 1, 5, blockId(s.headerAt(5)!))), 'accepted');

  for (const x of [a, fb, n, side, f, s]) x.close();
});

test('a checkpoint that conflicts with the best chain rolls back and waits for the named block', () => {
  const clock = new Clock();
  const dev = devSecretKeys(regtest);
  const a = openChain(clock);
  const b = openChain(clock);
  const prefix = mine(a, clock, addr('minerA'), 6, 1);
  feed(b, prefix);
  mine(a, clock, addr('minerA'), 6, 1);
  const right = mine(b, clock, addr('minerB'), 5, 2);
  assert.equal(a.addCert(signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0)), 'accepted');
  const named = blockId(b.headerAt(10)!);
  assert.equal(a.addCheckpoint(signCheckpoint(regtest, dev.checkpoint.secretKey, 1, 10, named)), 'pending');
  assert.equal(a.tip().height, 9);
  const r = feed(a, right);
  assert.ok(r.every((x) => x.status === 'accepted'));
  assert.equal(toHex(a.tip().id), toHex(b.tip().id));
  a.close();
  b.close();
});

test('orphan blocks connect when their parent arrives', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const blocks = mine(a, clock, addr('minerA'), 5);
  const c = openChain(clock);
  assert.deepEqual(feed(c, [blocks[2], blocks[3], blocks[4]]).map((r) => r.status), ['orphan', 'orphan', 'orphan']);
  assert.equal(c.acceptBlock(blocks[3]).status, 'orphan');
  assert.equal(c.acceptBlock(blocks[0]).status, 'accepted');
  assert.equal(c.tip().height, 1);
  assert.equal(c.acceptBlock(blocks[1]).status, 'accepted');
  assert.equal(toHex(c.tip().id), toHex(a.tip().id));
  a.close();
  c.close();
});

test('a failed block in the middle of a reorg leaves the old chain and state untouched', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const b = openChain(clock);
  const kate = testKey('kate');
  const kateAddr = kate.address;
  const prefix = mine(a, clock, kateAddr, 10);
  feed(b, prefix);

  const spend = signTransfer(regtest, kate, { nonce: 0, to: addr('dave'), amount: COIN, fee: FEE });
  a.addTx(spend);
  mine(a, clock, addr('minerA'), 2, 1);

  const [b11] = mine(b, clock, addr('minerB'), 1, 2);
  const overspend = signTransfer(regtest, kate, { nonce: 0, to: addr('dave'), amount: b.account(kateAddr).balance + 1n, fee: FEE });
  const headers = blocksOf(b, 0, 11).map((x) => x.header);
  clock.t += STEP;
  const bad = forgeBlock(regtest, headers, addr('minerB'), [overspend], clock.t);
  clock.t += STEP;
  const after = forgeBlock(regtest, [...headers, bad.header], addr('minerB'), [], clock.t);

  const watch = [kateAddr, addr('dave'), addr('minerA'), addr('minerB'), founderKeys(regtest).reserveAddress];
  const before = snapshot(a, watch);
  const reorgs = events(a, 'reorg');
  const r = feed(a, [b11, bad, after]);
  assert.equal(r[0].status, 'accepted');
  assert.equal(r[1].status, 'accepted');
  assert.equal(r[2].status === 'rejected' && r[2].code, 'insufficient-balance');
  assert.equal(snapshot(a, watch), before);
  assert.equal(reorgs.length, 0);
  assert.equal(a.tx(txId(spend))!.height, 11);
  assert.equal(a.history(addr('dave'), 10).length, 1);
  assert.equal(a.acceptBlock(after).status, 'rejected');

  // the node keeps working on its own chain afterwards
  mine(a, clock, addr('minerA'), 1, 1);
  assert.equal(a.tip().height, 13);
  a.close();
  b.close();
});

// Sets up node `a` with a 5 block prefix plus `ahead` own blocks, and a side
// chain of `sideLen` blocks forking at height 5 that `a` holds but does not follow.
function checkpointFork(ahead: number, sideLen: number) {
  const clock = new Clock();
  const dev = devSecretKeys(regtest);
  const a = openChain(clock);
  const b = openChain(clock);
  const prefix = mine(a, clock, addr('minerA'), 5, 1);
  feed(b, prefix);
  mine(a, clock, addr('minerA'), ahead, 1);
  const side = mine(b, clock, addr('minerB'), sideLen, 2);
  assert.equal(a.addCert(signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0)), 'accepted');
  const sign = (height: number, id: Bytes) => signCheckpoint(regtest, dev.checkpoint.secretKey, 1, height, id);
  return { a, b, clock, side, sign, close: () => { a.close(); b.close(); } };
}

test('a checkpoint on a side chain forking 11 blocks below the tip raises the alarm and the tip stays', () => {
  const { a, side, sign, close } = checkpointFork(11, 2);
  feed(a, side);
  const tipBefore = toHex(a.tip().id);
  const alarms = events(a, 'alarm');
  assert.equal(a.addCheckpoint(sign(6, blockId(side[0].header))), 'alarm');
  assert.equal(alarms.length, 1);
  assert.match(a.alarm()!, /conflicts with settled history/);
  assert.equal(toHex(a.tip().id), tipBefore);
  close();
});

test('a checkpoint on a side chain forking 10 blocks below the tip still switches', () => {
  const { a, b, side, sign, close } = checkpointFork(10, 2);
  feed(a, side);
  assert.equal(a.addCheckpoint(sign(6, blockId(side[0].header))), 'accepted');
  assert.equal(a.alarm(), null);
  assert.equal(toHex(a.tip().id), toHex(b.tip().id));
  close();
});

test('a checkpoint for an unseen block that conflicts with the block 11 below the tip raises the alarm', () => {
  const { a, sign, close } = checkpointFork(11, 0);
  const tipBefore = toHex(a.tip().id);
  const own = toHex(blockId(a.headerAt(5)!));
  assert.equal(a.tip().height, 16);
  assert.equal(a.addCheckpoint(sign(5, randomBytes(32))), 'alarm');
  assert.ok(a.alarm());
  assert.equal(toHex(a.tip().id), tipBefore);
  assert.equal(toHex(blockId(a.headerAt(5)!)), own);
  assert.equal(a.acceptBlock(a.blockAt(5)!).status, 'known');
  close();
});

test('a pending checkpoint whose block arrives on a fork deeper than the limit raises the alarm', () => {
  const { a, b, clock, side, sign, close } = checkpointFork(15, 17);
  assert.equal(a.tip().height, 20);
  assert.equal(a.addCheckpoint(sign(21, blockId(side[15].header))), 'pending');
  const tipBefore = toHex(a.tip().id);
  feed(a, side);
  assert.equal(toHex(a.tip().id), tipBefore);
  assert.match(a.alarm()!, /height 21 conflicts with settled history/);
  assert.equal(a.alarmHeight(), 21);

  // With twice the work the rewrite rule would allow it, but the alarm still
  // refuses any reorg that undoes blocks at or below the disputed height.
  // 16 blocks, 14 under LWMA: the first blocks after the prefix are heavier on both branches
  // now, since the difficulty falls by a third a block to the minimum, so twice takes two more.
  const more = mine(b, clock, addr('minerB'), 16, 2);
  const refused = events(a, 'reorg-refused');
  feed(a, more);
  assert.equal(toHex(a.tip().id), tipBefore);
  assert.equal((refused[refused.length - 1] as { reason: string }).reason, 'alarm');

  // After the operator clears the alarm the heavier pinned chain wins.
  a.clearAlarm();
  mine(b, clock, addr('minerB'), 1, 2);
  assert.equal(a.acceptBlock(b.blockAt(b.tip().height)!).status, 'accepted');
  assert.equal(toHex(a.tip().id), toHex(b.tip().id));
  close();
});

test('a certificate signed again with the same content is known, different content with the same serial is rejected', () => {
  const clock = new Clock();
  const dev = devSecretKeys(regtest);
  const chain = openChain(clock);
  const first = signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0);
  const again = signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0);
  assert.notEqual(toHex(first.signature), toHex(again.signature), 'ML-DSA signs with fresh randomness');
  assert.equal(chain.addCert(first), 'accepted');
  assert.equal(chain.addCert(again), 'known');
  assert.equal(toHex(chain.currentCert()!.signature), toHex(first.signature), 'the stored bytes are kept');
  assert.equal(chain.addCert(signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 5)), 'rejected');
  const otherKey = keyFromSeed(tagged('node-chain-test-ckpt', utf8('other')));
  assert.equal(chain.addCert(signCert(regtest, dev.master.secretKey, 1, otherKey.publicKey, 0)), 'rejected');
  chain.close();
});

test('a Stratum style submission with a new timestamp, extra and nonce is accepted', () => {
  const clock = new Clock();
  const chain = openChain(clock);
  mine(chain, clock, addr('minerA'), 3);
  clock.t += STEP;
  const t = chain.buildTemplate(addr('pool'), new Uint8Array(32));
  const extra = new Uint8Array(32).fill(7);
  const header = grind(regtest, { ...t.header, timestamp: t.header.timestamp + 3, extra });
  const r = chain.submitTemplate(t.templateId, header);
  assert.equal(r.status, 'accepted');
  assert.equal(toHex(chain.tip().header.extra), toHex(extra));
  assert.equal(chain.tip().header.timestamp, t.header.timestamp + 3);
  chain.close();
});

test('the node mines and checks blocks with the scrypt puzzle', () => {
  const clock = new Clock();
  const params = { ...regtest, pow: 'scrypt' as const, genesisDifficulty: 40n, minDifficulty: 10n };
  const a = openChain(clock, params);
  const blocks = mine(a, clock, addr('minerA'), 3);
  const b = openChain(clock, params);
  assert.ok(feed(b, blocks).every((r) => r.status === 'accepted'));
  for (const blk of blocks) assert.ok(powMeetsTarget(powHash(params, blk.header), blk.header.difficulty));
  // The same nonce almost never solves the header once the nonce is changed.
  const tampered = { ...blocks[0], header: { ...blocks[0].header, nonce: blocks[0].header.nonce + 1n } };
  if (!powMeetsTarget(powHash(params, tampered.header), tampered.header.difficulty)) {
    const c = openChain(clock, params);
    const r = c.acceptBlock(tampered);
    assert.equal(r.status === 'rejected' && r.code, 'bad-pow');
    c.close();
  }
  for (const c of [a, b]) c.close();
});

// Funds `name` with 20 mined blocks and returns its key and address.
function funded(chain: ChainState, clock: Clock, name: string) {
  const key = testKey(name);
  const address = key.address;
  mine(chain, clock, address, 20);
  return { key, address };
}

test('type 0 then type 2, in one block and across blocks, through the mempool and template', () => {
  const clock = new Clock();
  const chain = openChain(clock);
  const alice = funded(chain, clock, 'alice');
  const carol = addr('carol');
  assert.equal(chain.keyKnown(alice.address), false);

  const t0 = signTransfer(regtest, alice.key, { nonce: 0, to: carol, amount: COIN, fee: FEE });
  const k1 = signKnownKeyTransfer(regtest, alice.key, { nonce: 1, to: carol, amount: COIN, fee: FEE });
  assert.equal(chain.addTx(k1).status, 'rejected', 'nonce 1 before nonce 0 is a gap');
  assert.equal(chain.addTx(t0).status, 'accepted');
  assert.equal(chain.addTx(k1).status, 'accepted', 'its key comes from the waiting type 0');

  clock.t += STEP;
  const t = chain.buildTemplate(addr('pool'), new Uint8Array(32));
  const ids = t.txs.map((x) => toHex(txId(x)));
  assert.ok(ids.indexOf(toHex(txId(t0))) < ids.indexOf(toHex(txId(k1))));
  mineOne(chain, clock, addr('pool'));
  assert.equal(chain.blockAt(chain.tip().height)!.txs.length, 2);
  assert.equal(chain.keyKnown(alice.address), true);

  const k2 = signKnownKeyTransfer(regtest, alice.key, { nonce: 2, to: carol, amount: COIN, fee: FEE });
  assert.equal(chain.addTx(k2).status, 'accepted');
  mineOne(chain, clock, addr('pool'));
  assert.equal(chain.tx(txId(k2))!.height, chain.tip().height);
  assert.equal(chain.account(carol).balance, 3n * COIN);
  assert.equal(chain.account(alice.address).nonce, 3);

  const sent = chain.history(alice.address, 10).map((h) => toHex(h.txid));
  assert.ok(sent.includes(toHex(txId(k1))) && sent.includes(toHex(txId(k2))), 'type 2 shows in the sender history');
  assert.equal('fromPubKey' in txToJson(regtest, k2), false);
  chain.close();
});

test('a type 2 from an address with no stored key is refused with unknown-key', () => {
  const clock = new Clock();
  const chain = openChain(clock);
  const bob = funded(chain, clock, 'bob');
  const r = chain.addTx(signKnownKeyTransfer(regtest, bob.key, { nonce: 0, to: addr('carol'), amount: COIN, fee: FEE }));
  assert.equal(r.status === 'rejected' && r.code, 'unknown-key');
  chain.close();
});

test('a type 2 never goes into a block without the type 0 that stores its key', () => {
  const clock = new Clock();
  const chain = openChain(clock);
  const alice = funded(chain, clock, 'alice');
  const t0 = signTransfer(regtest, alice.key, { nonce: 0, to: addr('carol'), amount: COIN, fee: FEE });
  const k1 = signKnownKeyTransfer(regtest, alice.key, { nonce: 1, to: addr('carol'), amount: 1n, fee: FEE });
  assert.equal(chain.addTx(t0).status, 'accepted');
  assert.equal(chain.addTx(k1).status, 'accepted');
  assert.equal(chain.buildTemplate(addr('pool'), new Uint8Array(32)).txs.length, 2);

  // This cap fits the type 2 (3,403 bytes) but not the type 0 (5,355 bytes) it depends on.
  const tight = openCapped(clock, 5000);
  feed(tight, blocksOf(chain, 1, 20));
  tight.addTx(t0);
  tight.addTx(k1);
  assert.equal(tight.buildTemplate(addr('pool'), new Uint8Array(32)).txs.length, 0);
  tight.close();

  // When the type 0 leaves the mempool, the type 2 that needs its key leaves with it.
  const pool = new Mempool(regtest);
  const state = (balance: bigint) => ({
    getAccount: (a: Bytes) => (toHex(a) === toHex(alice.address) ? { balance, nonce: 0 } : undefined),
    hasBurn: () => false,
    getPubKey: () => undefined,
  });
  assert.equal(pool.add(t0, txId(t0), state(100n * COIN), 21).status, 'accepted');
  assert.equal(pool.add(k1, txId(k1), state(100n * COIN), 21).status, 'accepted');
  // Now the type 0 no longer fits the balance but the cheaper type 2 alone would.
  pool.rebuild(state(COIN), [], 21);
  assert.equal(pool.size, 0);
  chain.close();
});

test('a reorg that undoes the block storing a key removes the key, and re-applying restores it', () => {
  const clock = new Clock();
  const x = openChain(clock);
  const a = openChain(clock);
  const b = openChain(clock);
  const alice = funded(x, clock, 'alice');
  const prefix = blocksOf(x, 1, 20);
  feed(a, prefix);
  feed(b, prefix);
  x.addTx(signTransfer(regtest, alice.key, { nonce: 0, to: addr('carol'), amount: COIN, fee: FEE }));
  const [keyBlock] = mine(x, clock, addr('minerX'), 1, 1);
  assert.equal(keyBlock.txs.length, 1);
  feed(a, [keyBlock]);
  assert.equal(a.keyKnown(alice.address), true);

  feed(a, mine(b, clock, addr('minerB'), 2, 2));
  assert.equal(toHex(a.tip().id), toHex(b.tip().id));
  assert.equal(a.keyKnown(alice.address), false);
  const watch = [alice.address, addr('carol'), addr('minerX'), addr('minerB')];
  assert.equal(snapshot(a, watch), snapshot(b, watch));
  const k = signKnownKeyTransfer(regtest, alice.key, { nonce: 0, to: addr('carol'), amount: COIN, fee: FEE });
  const refused = b.addTx(k);
  assert.equal(refused.status === 'rejected' && refused.code, 'unknown-key');

  feed(a, mine(x, clock, addr('minerX'), 2, 1));
  assert.equal(toHex(a.tip().id), toHex(x.tip().id));
  assert.equal(a.keyKnown(alice.address), true);
  assert.equal(snapshot(a, watch), snapshot(x, watch));
  for (const c of [x, a, b]) c.close();
});

test('the key registry survives a restart', () => {
  const clock = new Clock();
  const tmp = tempDir();
  try {
    let chain = openChain(clock, regtest, tmp.dir);
    const alice = funded(chain, clock, 'alice');
    chain.addTx(signTransfer(regtest, alice.key, { nonce: 0, to: addr('carol'), amount: COIN, fee: FEE }));
    mineOne(chain, clock, addr('pool'));
    chain.close();
    chain = openChain(clock, regtest, tmp.dir);
    assert.equal(chain.keyKnown(alice.address), true);
    const k = signKnownKeyTransfer(regtest, alice.key, { nonce: 1, to: addr('carol'), amount: COIN, fee: FEE });
    assert.equal(chain.addTx(k).status, 'accepted');
    chain.close();
  } finally {
    tmp.remove();
  }
});

test('the fee per byte: one paw below the minimum is refused, exactly the minimum is taken', () => {
  const clock = new Clock();
  const chain = openChain(clock);
  const alice = funded(chain, clock, 'alice');
  const draft = { nonce: 0, to: addr('carol'), amount: COIN, fee: 0n };
  const min0 = minFeeForTx(regtest, signTransfer(regtest, alice.key, draft));
  assert.equal(min0, 5_355_000n);
  const low0 = chain.addTx(signTransfer(regtest, alice.key, { ...draft, fee: min0 - 1n }));
  assert.equal(low0.status === 'rejected' && low0.code, 'low-fee');
  assert.equal(chain.addTx(signTransfer(regtest, alice.key, { ...draft, fee: min0 })).status, 'accepted');

  const draft2 = { nonce: 1, to: addr('carol'), amount: COIN, fee: 0n, memo: new Uint8Array(20) };
  const min2 = minFeeForTx(regtest, signKnownKeyTransfer(regtest, alice.key, draft2));
  assert.equal(min2, 3_423_000n);
  const low2 = chain.addTx(signKnownKeyTransfer(regtest, alice.key, { ...draft2, fee: min2 - 1n }));
  assert.equal(low2.status === 'rejected' && low2.code, 'low-fee');
  assert.equal(chain.addTx(signKnownKeyTransfer(regtest, alice.key, { ...draft2, fee: min2 })).status, 'accepted');
  chain.close();
});

test('the template stops at 1,000,000 bytes by default and follows blockMaxBytes', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const alice = funded(a, clock, 'alice');
  const txs: Tx[] = [signTransfer(regtest, alice.key, { nonce: 0, to: addr('carol'), amount: 1n, fee: minFee(regtest, 5355) })];
  for (let n = 1; n < 300; n++) {
    txs.push(signKnownKeyTransfer(regtest, alice.key, { nonce: n, to: addr('carol'), amount: 1n, fee: minFee(regtest, 3403) }));
  }
  for (const tx of txs) assert.equal(a.addTx(tx).status, 'accepted');
  const body = (list: Tx[]) => 4 + list.reduce((n, tx) => n + serializeTx(tx).length, 0);

  const t = a.buildTemplate(addr('pool'), new Uint8Array(32));
  assert.equal(t.txs.length, 293);
  assert.ok(body(t.txs) <= 1_000_000);
  assert.ok(body(t.txs) + 3403 > 1_000_000);

  const big = openCapped(clock, 2_000_000);
  feed(big, blocksOf(a, 1, 20));
  for (const tx of txs) big.addTx(tx);
  assert.equal(big.buildTemplate(addr('pool'), new Uint8Array(32)).txs.length, 300);
  assert.throws(() => openCapped(clock, regtest.maxBlockBodyBytes + 1), /block max bytes/);
  a.close();
  big.close();
});

function openCapped(clock: Clock, blockMaxBytes: number): ChainState {
  return ChainState.open({ params: regtest, dataDir: ':memory:', now: clock.now, blockMaxBytes });
}
