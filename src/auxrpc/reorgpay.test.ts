// Round 8, K1. A payout that a reorg took off the chain. The mark that the chain applied it is
// taken back only on proof of the place: the node answers for this network, is not syncing, its
// tip reaches the height the transfer was mined at, and its best chain holds a different block
// there. Never on an unknown alone, which a node behind says too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COIN, encodeAddress, sha3, toHex, txId } from '../core/index.ts';
import { rig, RpcFault } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';
import { NODE_BEHIND, NOT_TAKEN_LINE_MS, PRUNING_NODE, STOPPED_AFTER_MS } from './wallet.ts';

let people = 0;
function someone(r: Rig): string {
  return encodeAddress(r.params, sha3(new TextEncoder().encode(`reorgpay recipient ${++people}`)));
}

// The tip block with our transfer leaves the best chain. The node undoes the transfer and does not
// put it back in its mempool.
function reorgOut(r: Rig, nonceBack: number, balanceBack: bigint, replace = true): void {
  r.node.orphanTip();
  const a = r.node.account(toHex(r.key.address));
  a.nonce = nonceBack;
  a.balance = balanceBack;
  // The other branch's block at that height, without our transfer (the mempool is empty).
  if (replace) r.node.mine(1);
}

async function minedPayout(lines: string[]) {
  const log = (l: string) => lines.push(l);
  const r = await rig({ log, wallet: { log, holdMs: 300, holdStepMs: 50 }, holdMs: 300 });
  r.node.fund(r.key.address, 1000n * COIN);
  const before = r.node.account(toHex(r.key.address)).balance;
  await r.rpc('sendtoaddress', someone(r), 1);
  r.node.mine(1);
  await r.bridge.wallet.resend();
  assert.equal(r.records.allPayments()[0].mined, 1);
  return { r, before };
}

const MEMPOOL_FULL = { status: 400, body: { error: 'mempool full', code: 'mempool-full' } };

test('reorgpay: the reader\'s K1, a payout that left the chain is unmarked with one line, new payments are not held, and all are mined in order', async () => {
  const lines: string[] = [];
  const { r, before } = await minedPayout(lines);
  try {
    reorgOut(r, 0, before);
    r.node.failPaths.set('POST /tx', MEMPOOL_FULL);
    await r.bridge.wallet.resend();
    const row = r.records.allPayments()[0];
    assert.equal(row.status, 'signed');
    assert.equal(row.mined, 0);
    assert.equal(r.records.appliedNonce(), null);
    const left = lines.filter((l) => l.startsWith('PAYOUT LEFT THE CHAIN'));
    assert.equal(left.length, 1);
    assert.match(left[0], new RegExp(`${row.txid} at nonce 0`));
    // No hold: new payments go into the journal behind it and are answered with their ids.
    const started = Date.now();
    assert.equal(typeof (await r.rpc('sendtoaddress', someone(r), 1)), 'string');
    assert.equal(typeof (await r.rpc('sendmany', '', { [someone(r)]: 1, [someone(r)]: 2 })), 'string');
    assert.ok(Date.now() - started < 250, 'not held');
    assert.equal(lines.filter((l) => l.startsWith('NODE BEHIND')).length, 0);
    assert.deepEqual(r.records.allPayments().map((p) => p.nonce), [0, 1, 2, 3]);
    // The node takes the bytes again: everything goes in, in nonce order, and is mined.
    r.node.failPaths.clear();
    await r.bridge.wallet.resend();
    r.node.mine(1);
    await r.bridge.wallet.resend();
    assert.deepEqual(r.records.allPayments().map((p) => [p.nonce, p.status, p.mined]), [[0, 'sent', 1], [1, 'sent', 1], [2, 'sent', 1], [3, 'sent', 1]]);
    assert.equal(r.node.account(toHex(r.key.address)).nonce, 4);
  } finally {
    await r.close();
  }
});

test('reorgpay: a node that is syncing and does not know a mined payout leaves the mark alone, and the hold stays', async () => {
  const lines: string[] = [];
  const { r, before } = await minedPayout(lines);
  try {
    reorgOut(r, 0, before);
    r.node.failPaths.set('POST /tx', MEMPOOL_FULL);
    r.node.syncing = true;
    await r.bridge.wallet.resend();
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].mined, 1, 'an unknown is never a no');
    assert.equal(lines.filter((l) => l.startsWith('PAYOUT LEFT THE CHAIN')).length, 0);
    r.node.syncing = false;
    // A node of another network proves nothing either.
    r.node.network = 'elsewhere';
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].mined, 1);
    r.node.network = null;
    // Its status read fails: nothing changes.
    r.node.failPaths.set('GET /status', { status: 500, body: { error: 'down', code: 'internal' } });
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].mined, 1);
    r.node.failPaths.delete('GET /status');
    r.node.syncing = true;
    await assert.rejects(r.rpc('sendtoaddress', someone(r), 1), (e: unknown) => e instanceof RpcFault && e.message === `-4: ${NODE_BEHIND}`);
    // Synced: the row is already signed, the question is asked again, and the mark goes.
    r.node.syncing = false;
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].mined, 0);
    assert.equal(typeof (await r.rpc('sendtoaddress', someone(r), 1)), 'string');
  } finally {
    await r.close();
  }
});

test('reorgpay: a reorg that puts the same transfer back in a later block: one row, mined again, then done', async () => {
  const lines: string[] = [];
  const { r, before } = await minedPayout(lines);
  try {
    reorgOut(r, 0, before);
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].mined, 0);
    r.node.mine(1);
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].mined, 1);
    r.node.mine(11);
    await r.bridge.wallet.resend();
    assert.deepEqual(r.records.allPayments().map((p) => p.status), ['done']);
    assert.equal(lines.filter((l) => l.startsWith('PAYMENT NEVER MADE')).length, 0);
  } finally {
    await r.close();
  }
});

test('reorgpay: the nonce taken by another transfer after the reorg: watched, then failed with PAYMENT NEVER MADE once the noted block is settled, no longer counted', async () => {
  const lines: string[] = [];
  const { r, before } = await minedPayout(lines);
  try {
    reorgOut(r, 1, before);
    await r.bridge.wallet.resend();
    assert.notEqual(r.records.allPayments()[0].status, 'failed', 'rule B: watched first');
    assert.equal(lines.filter((l) => l.startsWith('PAYMENT WATCHED')).length, 1);
    r.node.mine(12);
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].status, 'failed');
    assert.equal(lines.filter((l) => l.startsWith('PAYMENT NEVER MADE')).length, 1);
    assert.equal(lines.filter((l) => l.startsWith('PAYOUT LEFT THE CHAIN')).length, 0);
    assert.equal(r.records.appliedNonce(), null);
  } finally {
    await r.close();
  }
});

test('reorgpay: a payout the node does not take gives SEND QUEUE STOPPED after 10 minutes, then at most hourly, with the reason and the count behind', async () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  const r = await rig({ log, wallet: { log } });
  try {
    r.node.fund(r.key.address, 1000n * COIN);
    r.node.failPaths.set('POST /tx', MEMPOOL_FULL);
    await r.rpc('sendtoaddress', someone(r), 1);
    await r.rpc('sendtoaddress', someone(r), 1);
    const loud = () => lines.filter((l) => l.startsWith('SEND QUEUE STOPPED')).length;
    await r.bridge.wallet.resend();
    assert.equal(loud(), 0);
    r.clock.ms += STOPPED_AFTER_MS - 1;
    await r.bridge.wallet.resend();
    assert.equal(loud(), 0);
    r.clock.ms += 1;
    await r.bridge.wallet.resend();
    assert.equal(loud(), 1);
    assert.match(lines.find((l) => l.startsWith('SEND QUEUE STOPPED'))!, /at nonce 0 .*for 10 minutes\. The reason: .*Payments waiting behind it: 1\./);
    await r.bridge.wallet.resend();
    assert.equal(loud(), 1);
    r.clock.ms += NOT_TAKEN_LINE_MS;
    await r.bridge.wallet.resend();
    assert.equal(loud(), 2);
    r.node.failPaths.clear();
    await r.bridge.wallet.resend();
    r.clock.ms += NOT_TAKEN_LINE_MS;
    await r.bridge.wallet.resend();
    assert.equal(loud(), 2, 'taken: quiet');
  } finally {
    await r.close();
  }
});

test('reorgpay: a stale node that does not say syncing, with no block at that height, leaves the mark alone', async () => {
  const lines: string[] = [];
  const { r, before } = await minedPayout(lines);
  try {
    // The block is gone and nothing replaced it: the node's tip is below the height.
    reorgOut(r, 0, before, false);
    r.node.failPaths.set('POST /tx', MEMPOOL_FULL);
    assert.equal(r.node.syncing, false);
    await r.bridge.wallet.resend();
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].mined, 1);
    assert.equal(lines.filter((l) => l.startsWith('PAYOUT LEFT THE CHAIN')).length, 0);
    await assert.rejects(r.rpc('sendtoaddress', someone(r), 1), (e: unknown) => e instanceof RpcFault && e.message === `-4: ${NODE_BEHIND}`);
    // The same block again at that height is no proof either.
    r.node.failPaths.clear();
  } finally {
    await r.close();
  }
});

test('reorgpay: the place is kept: the height and the block id the transfer was mined in', async () => {
  const { r } = await minedPayout([]);
  try {
    const row = r.records.allPayments()[0];
    assert.equal(row.mined_height, r.node.tip().block.header.height);
    assert.equal(row.mined_block, r.node.tip().id);
  } finally {
    await r.close();
  }
});

// Round 8, K6. The bridge does not work with a pruning node, and the send queue never stops silently.
test('prune: a node that turns to pruning while the bridge runs: payments get the error, nothing is signed, PRUNING NODE', async () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  const r = await rig({ log, wallet: { log } });
  try {
    r.node.fund(r.key.address, 1000n * COIN);
    r.node.pruned = true;
    await assert.rejects(r.rpc('sendtoaddress', someone(r), 1), (e: unknown) => e instanceof RpcFault && e.message === `-4: ${PRUNING_NODE}`);
    await assert.rejects(r.rpc('sendmany', '', { [someone(r)]: 1 }), (e: unknown) => e instanceof RpcFault && e.message === `-4: ${PRUNING_NODE}`);
    assert.equal(r.records.allPayments().length, 0);
    assert.equal(lines.filter((l) => l.startsWith('PRUNING NODE')).length, 1, 'once a minute');
    r.node.pruned = false;
    await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(r.records.allPayments().length, 1);
  } finally {
    r.node.pruned = false;
    await r.close();
  }
});

test('prune: a sent transfer the node answers pruned for, from a node that says it does not prune, stops the queue loudly after 10 minutes', async () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  const r = await rig({ log, wallet: { log } });
  try {
    r.node.fund(r.key.address, 1000n * COIN);
    const first = await r.rpc('sendtoaddress', someone(r), 1);
    await r.bridge.wallet.idle();
    // Gone from the mempool and answered pruned, as K6 builds it.
    r.node.mempool.length = 0;
    r.node.prunedTxs.add(first);
    await r.rpc('sendtoaddress', someone(r), 1);
    await r.rpc('sendtoaddress', someone(r), 1);
    const loud = () => lines.filter((l) => l.startsWith('SEND QUEUE STOPPED'));
    await r.bridge.wallet.resend();
    assert.equal(loud().length, 0);
    r.clock.ms += STOPPED_AFTER_MS;
    await r.bridge.wallet.resend();
    assert.equal(loud().length, 1);
    assert.ok(loud()[0].includes(first));
    assert.match(loud()[0], /at nonce 0 .*Payments waiting behind it: 2\./);
    assert.match(loud()[0], /The reason: .*pruned/);
    assert.equal(r.records.payment(first)!.status, 'sent', 'unclear, never lost');
  } finally {
    await r.close();
  }
});

test('reorgpay: a pruned answer for the block at that height is no proof, the mark stays', async () => {
  const lines: string[] = [];
  const { r, before } = await minedPayout(lines);
  try {
    const h = r.records.allPayments()[0].mined_height!;
    reorgOut(r, 0, before);
    r.node.failPaths.set('POST /tx', MEMPOOL_FULL);
    // The node answers the height with a pruned block of another id.
    const other = r.node.tip();
    const body = await (await fetch(`${r.node.url}/block/${h}`)).json();
    assert.equal(body.id, other.id);
    r.node.failPaths.set(`GET /block/${h}`, { status: 200, body: { ...body, pruned: true } });
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].mined, 1);
    assert.equal(lines.filter((l) => l.startsWith('PAYOUT LEFT THE CHAIN')).length, 0);
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

// Round 9b. A row whose block could not be read when it was marked has its height and no block
// id. Its proof is the best chain block at that height listing its transactions without it. Until
// then one must act line names it, at most hourly.
async function placelessPayout(lines: string[]) {
  const log = (l: string) => lines.push(l);
  let now = 1_000_000;
  const r = await rig({ log, wallet: { log, holdMs: 300, holdStepMs: 50, now: () => now }, holdMs: 300 });
  r.node.fund(r.key.address, 1000n * COIN);
  const before = r.node.account(toHex(r.key.address)).balance;
  await r.rpc('sendtoaddress', someone(r), 1);
  r.node.mine(1);
  r.node.failPaths.set('GET /block/', { status: 503, body: { error: 'down', code: 'internal' } });
  await r.bridge.wallet.resend();
  r.node.failPaths.clear();
  const row = r.records.allPayments()[0];
  assert.equal(row.mined, 1);
  assert.equal(row.mined_height, r.node.tip().block.header.height);
  assert.equal(row.mined_block, null);
  return { r, before, row, tick: (ms: number) => (now += ms) };
}

test('reorgpay: Q3, a row without a stored place whose block at that height lists no transactions keeps its mark, and PAYOUT MARK WITHOUT PLACE names it at most hourly', async () => {
  const lines: string[] = [];
  const { r, before, row, tick } = await placelessPayout(lines);
  try {
    reorgOut(r, 0, before);
    r.node.failPaths.set('POST /tx', MEMPOOL_FULL);
    const h = row.mined_height!;
    const body = await (await fetch(`${r.node.url}/block/${h}`)).json();
    delete body.txIds;
    r.node.failPaths.set(`GET /block/${h}`, { status: 200, body });
    await r.bridge.wallet.resend();
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].mined, 1, 'no list of transactions, no proof');
    assert.equal(lines.filter((l) => l.startsWith('PAYOUT LEFT THE CHAIN')).length, 0);
    await assert.rejects(r.rpc('sendtoaddress', someone(r), 1), (e: unknown) => e instanceof RpcFault && e.message === `-4: ${NODE_BEHIND}`);
    let named = lines.filter((l) => l.startsWith('PAYOUT MARK WITHOUT PLACE'));
    assert.equal(named.length, 1, 'once in the hour');
    assert.ok(named[0].includes(row.txid) && named[0].includes(`nonce ${row.nonce}`) && named[0].includes(row.address) && named[0].includes(`height ${h}`), named[0]);
    assert.match(named[0], /payments are refused with NODE BEHIND THE JOURNAL/);
    tick(NOT_TAKEN_LINE_MS);
    await r.bridge.wallet.resend();
    named = lines.filter((l) => l.startsWith('PAYOUT MARK WITHOUT PLACE'));
    assert.equal(named.length, 2, 'again after an hour');
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

test('reorgpay: Q3, a row without a stored place whose block at that height still lists it is no proof, even when the node says it does not know the transfer', async () => {
  const lines: string[] = [];
  const { r, before, row } = await placelessPayout(lines);
  try {
    reorgOut(r, 0, before);
    r.node.failPaths.set('POST /tx', MEMPOOL_FULL);
    const h = row.mined_height!;
    const body = await (await fetch(`${r.node.url}/block/${h}`)).json();
    body.txIds = [...(body.txIds ?? []), row.txid];
    r.node.failPaths.set(`GET /block/${h}`, { status: 200, body });
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].mined, 1);
    assert.equal(lines.filter((l) => l.startsWith('PAYOUT LEFT THE CHAIN')).length, 0);
    assert.equal(lines.filter((l) => l.startsWith('PAYOUT MARK WITHOUT PLACE')).length, 1);
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

test('reorgpay: Q3, a row without a stored place is unmarked once the best chain block at its height lists its transactions without it, and the same bytes are sent again', async () => {
  const lines: string[] = [];
  const { r, before, row } = await placelessPayout(lines);
  try {
    reorgOut(r, 0, before);
    const posts = r.node.txPosts.length;
    await r.bridge.wallet.resend();
    const now = r.records.allPayments()[0];
    assert.equal(now.mined, 0);
    const left = lines.filter((l) => l.startsWith('PAYOUT LEFT THE CHAIN'));
    assert.equal(left.length, 1);
    assert.ok(left[0].includes(row.txid) && left[0].includes(`at height ${row.mined_height} whose id the journal never got`), left[0]);
    assert.equal(lines.filter((l) => l.startsWith('PAYOUT MARK WITHOUT PLACE')).length, 0);
    assert.equal(r.node.txPosts.length, posts + 1, 'the same bytes once more');
    assert.equal(r.node.txPosts.at(-1), row.hex);
    assert.equal(r.records.allPayments().length, 1, 'nothing signed again');
  } finally {
    await r.close();
  }
});

// Round 9, Q3. A transfer back in the node's waiting list is the same question as one the node no
// longer knows: the mark goes only on the place proof.
function ourTx(r: Rig, txid: string) {
  const t = r.node.tip().block.txs.find((x) => toHex(txId(x)) === txid);
  assert.ok(t, 'our transfer is in the tip block');
  return t;
}

test('reorgpay: Q3, a node back on older data with our transfer in its waiting list and its tip below the height keeps the mark and the hold', async () => {
  const lines: string[] = [];
  const { r, before } = await minedPayout(lines);
  try {
    const row = r.records.allPayments()[0];
    const tx = ourTx(r, row.txid);
    reorgOut(r, 0, before, false);
    r.node.mempool.push(tx);
    assert.equal(r.node.syncing, false);
    assert.ok(r.node.tip().block.header.height < row.mined_height!);
    await assert.rejects(r.rpc('sendtoaddress', someone(r), 1), (e: unknown) => e instanceof RpcFault && e.message === `-4: ${NODE_BEHIND}`);
    await r.bridge.wallet.resend();
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].mined, 1, 'the mark stands');
    assert.equal(r.records.appliedNonce(), 0);
    await assert.rejects(r.rpc('sendtoaddress', someone(r), 1), (e: unknown) => e instanceof RpcFault && e.message === `-4: ${NODE_BEHIND}`);
    assert.equal(lines.filter((l) => l.startsWith('PAYOUT LEFT THE CHAIN')).length, 0);
  } finally {
    await r.close();
  }
});

test('reorgpay: Q3, a real reorg that puts our transfer back in the waiting list clears the mark with its line, sends and signs nothing again, and new payments are taken', async () => {
  const lines: string[] = [];
  const { r, before } = await minedPayout(lines);
  try {
    const row = r.records.allPayments()[0];
    const tx = ourTx(r, row.txid);
    reorgOut(r, 0, before, true);
    r.node.mine(1);
    r.node.mempool.push(tx);
    assert.ok(r.node.tip().block.header.height > row.mined_height!);
    const posts = r.node.txPosts.length;
    await r.bridge.wallet.resend();
    const now = r.records.allPayments()[0];
    assert.equal(now.mined, 0);
    assert.equal(now.status, 'sent');
    const left = lines.filter((l) => l.startsWith('PAYOUT LEFT THE CHAIN'));
    assert.equal(left.length, 1);
    assert.match(left[0], /holds the transfer in its waiting list again\. Nothing is sent or signed again\./);
    assert.equal(r.node.txPosts.length, posts, 'not posted again');
    const next = await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(r.records.payment(next)!.nonce, 1);
    assert.equal(r.records.allPayments().filter((p) => p.nonce === 0).length, 1, 'nonce 0 signed once');
  } finally {
    await r.close();
  }
});

test('reorgpay: Q3, a row marked without a place whose transfer waits again and whose height holds a block that does not list it keeps the mark, and gets the place when mined again', async () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  const r = await rig({ log, wallet: { log, holdMs: 300, holdStepMs: 50 }, holdMs: 300 });
  try {
    r.node.fund(r.key.address, 1000n * COIN);
    const before = r.node.account(toHex(r.key.address)).balance;
    await r.rpc('sendtoaddress', someone(r), 1);
    r.node.mine(1);
    r.node.failPaths.set('GET /block/', { status: 503, body: { error: 'down', code: 'internal' } });
    await r.bridge.wallet.resend();
    r.node.failPaths.clear();
    const row = r.records.allPayments()[0];
    assert.equal(row.mined_block, null);
    const tx = ourTx(r, row.txid);
    reorgOut(r, 0, before, true);
    r.node.mine(1);
    r.node.mempool.push(tx);
    const h = row.mined_height!;
    const body = await (await fetch(`${r.node.url}/block/${h}`)).json();
    delete body.txIds;
    r.node.failPaths.set(`GET /block/${h}`, { status: 200, body });
    await r.bridge.wallet.resend();
    r.node.failPaths.clear();
    assert.equal(r.records.allPayments()[0].mined, 1, 'no place, no proof');
    assert.equal(lines.filter((l) => l.startsWith('PAYOUT MARK WITHOUT PLACE')).length, 1);
    await assert.rejects(r.rpc('sendtoaddress', someone(r), 1), (e: unknown) => e instanceof RpcFault && e.message === `-4: ${NODE_BEHIND}`);
    // Mined again: the place is read and stored.
    r.node.mine(1);
    await r.bridge.wallet.resend();
    const again = r.records.allPayments()[0];
    assert.equal(again.mined, 1);
    assert.equal(again.mined_height, r.node.tip().block.header.height);
    assert.equal(again.mined_block, r.node.tip().id);
    assert.equal(typeof (await r.rpc('sendtoaddress', someone(r), 1)), 'string');
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

test('reorgpay: Q3, a row back to signed with its mark, whose transfer the node holds in its waiting list again: sent, mark kept without proof, not posted again', async () => {
  const lines: string[] = [];
  const { r, before } = await minedPayout(lines);
  try {
    const row = r.records.allPayments()[0];
    const tx = ourTx(r, row.txid);
    reorgOut(r, 0, before, false);
    r.node.failPaths.set('POST /tx', MEMPOOL_FULL);
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].status, 'signed');
    assert.equal(r.records.allPayments()[0].mined, 1);
    r.node.failPaths.clear();
    r.node.mempool.push(tx);
    const posts = r.node.txPosts.length;
    await r.bridge.wallet.resend();
    const now = r.records.allPayments()[0];
    assert.equal(now.status, 'sent');
    assert.equal(now.mined, 1, 'no proof of the place: the mark stays');
    assert.equal(r.node.txPosts.length, posts, 'not posted again');
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

test('rule B: a nonce used in a block that is then reorged away leaves the row open, and the same bytes are sent again', async () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  const r = await rig({ log, wallet: { log } });
  try {
    r.node.fund(r.key.address, 100n * COIN);
    const txid = await r.rpc('sendtoaddress', someone(r), 1);
    await r.bridge.wallet.idle();
    const hex = r.records.payment(txid)!.hex;
    r.node.mempool.length = 0;
    r.node.account(toHex(r.key.address)).nonce = 1;
    await r.bridge.wallet.resend();
    assert.ok(r.records.payment(txid)!.gone_height !== null, 'noted');
    // The block with the other transaction leaves: the nonce is free again.
    r.node.account(toHex(r.key.address)).nonce = 0;
    const posts = r.node.txPosts.length;
    await r.bridge.wallet.resend();
    const row = r.records.payment(txid)!;
    assert.equal(row.status, 'sent');
    assert.equal(row.gone_height, null, 'the note goes');
    assert.ok(r.node.txPosts.length > posts);
    assert.equal(r.node.txPosts[r.node.txPosts.length - 1], hex, 'the same bytes');
    assert.equal(lines.filter((l) => l.startsWith('PAYMENT NEVER MADE')).length, 0);
  } finally {
    await r.close();
  }
});
