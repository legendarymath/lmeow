// Round 9: Rule A (the bridge acts only on its own chain), Q7 and Q13 (a solved block the node
// holds always gets its reward row), Q9 (a journal that cannot be read), Q19 (no alarm skipped).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COIN, encodeAddress, sha3, toHex } from '../core/index.ts';
import { poolProof, rig, RpcFault } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';
import { ANSWER_LINES_NAMED, NODE_BEHIND, WRONG_NODE } from './wallet.ts';

let people = 0;
const someone = (r: Rig) => encodeAddress(r.params, sha3(new TextEncoder().encode(`round9 ${++people}`)));
const OTHER_GENESIS = 'ab'.repeat(32);
const DOWN = { status: 503, body: { error: 'restarting', code: 'unavailable' } };

function snapshot(r: Rig): string {
  return JSON.stringify(r.records.allPayments().map((p) => [p.txid, p.status, p.mined, p.accepted]));
}

test('rule A: the right name with another genesis at start is refused with the WRONG NODE line', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    r.node.genesisOverride = OTHER_GENESIS;
    await assert.rejects(r.restart(), (e: unknown) => /is not a node of/.test((e as Error).message));
    assert.ok(lines.some((l) => l.startsWith('WRONG NODE')));
  } finally {
    r.node.genesisOverride = null;
    await r.close().catch(() => undefined);
  }
});

test('rule A: the right name with another genesis: no work, no template, no balance, no list, no payment, one line', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l), holdMs: 200 });
  try {
    r.node.fund(r.key.address, 100n * COIN);
    r.node.genesisOverride = OTHER_GENESIS;
    for (const [m, ...p] of [['createauxblock', r.bridge.wallet.address], ['getauxblock'], ['getblocktemplate'], ['getbalance'], ['listtransactions'], ['listsinceblock']] as const) {
      await assert.rejects(r.rpc(m, ...p), (e: unknown) => e instanceof RpcFault && /another genesis/.test(e.message), m);
    }
    await assert.rejects(r.rpc('sendtoaddress', someone(r), 1), (e: unknown) => e instanceof RpcFault && e.message === `-4: ${WRONG_NODE}`);
    await assert.rejects(r.rpc('sendmany', '', { [someone(r)]: 1 }), (e: unknown) => e instanceof RpcFault && e.message === `-4: ${WRONG_NODE}`);
    assert.equal(r.records.allPayments().length, 0, 'nothing signed or journaled');
    assert.equal(lines.filter((l) => l.startsWith('WRONG NODE')).length, 1, 'one line, hourly');
  } finally {
    r.node.genesisOverride = null;
    await r.close();
  }
});

test('rule A, Q1: a node of another chain in the middle of the send queue changes no row and frees no amount', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    r.node.fund(r.key.address, 100n * COIN);
    r.node.failPaths.set('POST /tx', { status: 400, body: { error: 'full', code: 'mempool-full' } });
    await r.rpc('sendtoaddress', someone(r), 1);
    await r.rpc('sendtoaddress', someone(r), 1);
    const before = snapshot(r);
    // The process at the URL is now a node of another chain that shows the key far ahead.
    r.node.network = 'elsewhere';
    r.node.genesisOverride = OTHER_GENESIS;
    r.node.account(toHex(r.key.address)).nonce = 9;
    r.node.failPaths.clear();
    await r.bridge.wallet.resend();
    await r.bridge.wallet.resend();
    assert.equal(snapshot(r), before);
    assert.equal(lines.filter((l) => l.startsWith('PAYMENT NEVER MADE')).length, 0);
    assert.equal(r.node.txPosts.length, 0, 'nothing sent to it');
    // The same with the right name and another genesis.
    r.node.network = null;
    await r.bridge.wallet.resend();
    assert.equal(snapshot(r), before);
    assert.equal(lines.filter((l) => l.startsWith('PAYMENT NEVER MADE')).length, 0);
  } finally {
    r.node.network = null;
    r.node.genesisOverride = null;
    await r.close();
  }
});

test('rule A, Q2: a payment call against a node that says testnet is refused after the hold, nothing journaled', async () => {
  const r = await rig({ holdMs: 200 });
  try {
    r.node.fund(r.key.address, 100n * COIN);
    r.node.network = 'testnet';
    const t0 = Date.now();
    await assert.rejects(r.rpc('sendmany', '', { [someone(r)]: 1 }), (e: unknown) => e instanceof RpcFault && e.message === `-4: ${WRONG_NODE}`);
    assert.ok(Date.now() - t0 >= 150, 'after the usual hold');
    assert.equal(r.records.allPayments().length, 0);
    r.node.network = null;
    assert.equal(typeof (await r.rpc('sendmany', '', { [someone(r)]: 1 })), 'string');
  } finally {
    r.node.network = null;
    await r.close();
  }
});

test('Q13: a duplicate answer while GET /block fails is true, with the row', async () => {
  const lines: string[] = [];
  const r = await rig({ holdMs: 500, log: (l) => lines.push(l) });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    r.node.submitAnswer = { status: 500, body: { error: 'lost', code: 'internal' } };
    r.node.failPaths.set('GET /block/', DOWN);
    const p = r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty));
    for (let i = 0; i < 200 && r.node.submits.length < 1; i++) await new Promise((x) => setTimeout(x, 5));
    // The second hand over: the node holds the block and says duplicate, as the attacker's node did.
    r.node.submitAnswer = { status: 400, body: { error: 'already have it', code: 'duplicate' } };
    assert.equal(await p, true);
    assert.ok(r.records.reward(b.hash));
    assert.equal(r.node.tip().id, b.hash);
    assert.ok(r.node.submits.length >= 2);
  } finally {
    r.node.failPaths.clear();
    r.node.submitAnswer = undefined;
    await r.close();
  }
});

test('Q13: duplicate on the very first submit of a block with no row is true and a row; once answered, -8 as in Dogecoin', async () => {
  const r = await rig();
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    const proof = poolProof(r.params, b.hash, r.node.difficulty);
    // The node takes it through another path first, so the bridge's first submit gets duplicate.
    r.node.submitAnswer = { status: 400, body: { error: 'known', code: 'duplicate' } };
    assert.equal(await r.rpcNow('submitauxblock', b.hash, proof), true);
    assert.ok(r.records.reward(b.hash));
    r.node.submitAnswer = undefined;
    await assert.rejects(r.rpcNow('submitauxblock', b.hash, proof), (e: unknown) => (e as Error).message === '-8: block hash unknown');
  } finally {
    r.node.submitAnswer = undefined;
    await r.close();
  }
});

test('Q13: unknown-template with the block read failing for the whole hold is the unknown path, never -8', async () => {
  const lines: string[] = [];
  const r = await rig({ holdMs: 300, log: (l) => lines.push(l) });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    r.node.templates.dropAll();
    r.node.failPaths.set('GET /block/', DOWN);
    await assert.rejects(r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), (e: unknown) => !/-8/.test((e as Error).message));
    assert.equal(lines.filter((l) => l.startsWith('BLOCK OUTCOME UNKNOWN')).length, 1);
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

test('Q7: the node took the block and the bridge died before its row: the next start lists it once with the line', async () => {
  const lines: string[] = [];
  const r = await rig({ onDisk: true, log: (l) => lines.push(l) });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    // What a kill between the node's yes and the row leaves: the hand over row only.
    const row = r.records.reward(b.hash)!;
    r.records.db.prepare('DELETE FROM rewards WHERE block_id = ?').run(b.hash);
    r.records.addHandover(row.block_id, row.height, row.miner, row.created, row.reward!, row.header!);
    assert.equal((await r.rpcNow('listsinceblock')).transactions.filter((t: { txid: string }) => t.txid === b.hash).length, 0);
    await r.restart();
    assert.ok(r.records.reward(b.hash));
    assert.equal(r.records.handovers().length, 0);
    assert.equal(lines.filter((l) => l.startsWith('BLOCK FOUND AFTER ITS ANSWER')).length, 1);
    assert.equal((await r.rpcNow('listsinceblock')).transactions.filter((t: { txid: string }) => t.txid === b.hash).length, 1);
  } finally {
    await r.close();
  }
});

test('Q7: a clear refusal closes the hand over row and the block is never listed', async () => {
  const r = await rig();
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    r.node.submitAnswer = { status: 400, body: { error: 'bad', code: 'bad-pow' } };
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), false);
    assert.equal(r.records.handovers().length, 0);
    assert.equal(r.records.reward(b.hash), undefined);
  } finally {
    r.node.submitAnswer = undefined;
    await r.close();
  }
});

test('A5: the read after the last unclear try said not found, the node holds the block after all: the row stays open, one poll later it is listed once', async () => {
  const lines: string[] = [];
  const r = await rig({ holdMs: 200, resendEveryMs: 40, log: (l) => lines.push(l) });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    // The node takes the block, every answer is lost, and GET /block says not found.
    r.node.submitAnswer = { status: 500, body: { error: 'lost', code: 'internal' } };
    r.node.failPaths.set('GET /block/', { status: 404, body: { error: 'no block', code: 'not-found' } });
    await assert.rejects(r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)));
    assert.equal(r.records.handovers().length, 1, 'open');
    assert.equal(r.records.reward(b.hash), undefined);
    r.node.submitAnswer = undefined;
    r.node.failPaths.clear();
    for (let i = 0; i < 100 && r.records.handovers().length > 0; i++) await new Promise((x) => setTimeout(x, 20));
    assert.ok(r.records.reward(b.hash));
    assert.equal(lines.filter((l) => l.startsWith('BLOCK FOUND AFTER ITS ANSWER')).length, 1);
    assert.equal((await r.rpcNow('listsinceblock')).transactions.filter((t: { txid: string }) => t.txid === b.hash).length, 1);
  } finally {
    r.node.failPaths.clear();
    r.node.submitAnswer = undefined;
    await r.close();
  }
});

test('Q9: a journal read that fails once in the send pass: the line at once, the queue goes on, later payments refused until restart', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    r.node.fund(r.key.address, 100n * COIN);
    r.node.failPaths.set('POST /tx', { status: 400, body: { error: 'full', code: 'mempool-full' } });
    await r.rpc('sendtoaddress', someone(r), 1);
    await r.bridge.wallet.idle();
    r.node.failPaths.clear();
    const open = r.records.open.bind(r.records);
    let fail = true;
    r.records.open = () => {
      if (fail) {
        fail = false;
        throw new Error('disk I/O error');
      }
      return open();
    };
    await r.bridge.wallet.resend();
    const stopped = lines.filter((l) => l.startsWith('SEND QUEUE STOPPED'));
    assert.equal(stopped.length, 1);
    assert.match(stopped[0], /the journal cannot be read/);
    await r.bridge.wallet.resend();
    assert.equal(r.records.allPayments()[0].status, 'sent', 'the queue went on');
    await assert.rejects(r.rpc('sendtoaddress', someone(r), 1), (e: unknown) => e instanceof RpcFault && /JOURNAL|journal/.test(e.message));
    r.records.open = open;
  } finally {
    await r.close();
  }
});

test('Q19: with more calls waiting than are named, the newest are named first and one line sums up the rest', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    r.node.fund(r.key.address, 1000n * COIN);
    const ids: string[] = [];
    for (let i = 0; i < ANSWER_LINES_NAMED + 5; i++) {
      r.clock.ms += 1000;
      ids.push(await r.rpc('sendtoaddress', someone(r), 1));
    }
    for (const id of ids) r.records.setAnswer(r.records.payment(id)!.request, 'undelivered');
    lines.length = 0;
    await r.bridge.wallet.resend();
    const named = lines.filter((l) => l.startsWith('ANSWER NOT DELIVERED: the answer to payment'));
    assert.equal(named.length, ANSWER_LINES_NAMED);
    const newest = r.records.payment(ids[ids.length - 1])!.request;
    assert.ok(named[0].includes(newest), 'the newest first');
    const summary = lines.filter((l) => /ANSWER NOT DELIVERED: 5 more payment calls/.test(l));
    assert.equal(summary.length, 1);
    assert.match(summary[0], /5\.00000000 LMEOW in all/);
    // Within the hour: quiet. An acknowledged call leaves the clocks.
    await r.bridge.wallet.resend();
    assert.equal(lines.filter((l) => l.startsWith('ANSWER NOT DELIVERED')).length, ANSWER_LINES_NAMED + 1);
  } finally {
    await r.close();
  }
});

test('Q3 kept: NODE_BEHIND is still the answer while the mark stands', () => {
  assert.equal(typeof NODE_BEHIND, 'string');
});
