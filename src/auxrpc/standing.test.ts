// Round 7, G1 and G2 against the fake node. A block off the node's best chain is orphan only when
// it cannot come back: the best chain holds a different block at its height and the node calls
// that block settled. Every other case is "still waiting": immature with 0 confirmations.
// G2: once the node took a block, the submit answers true whatever the journal does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { blockId, serializeHeader, toHex } from '../core/index.ts';
import { NodeClient } from './node.ts';
import { Records } from './records.ts';
import { startBridge } from './rpc.ts';
import { FakeNode } from './testing/fakeNode.ts';
import { PASSWORD, USER, poolProof, rig, RpcFault } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';

// What the Go pool reads (unlock.go:55-96): getblock(hash).tx[0], then gettransaction of it, and
// the category of details[0]. It crashes on empty details and stops on any error.
async function pool(r: Rig, id: string): Promise<{ category: string; confirmations: number; amount: number; getblock: number }> {
  const b = await r.rpcNow('getblock', id);
  assert.equal(b.tx[0], id);
  const t = await r.rpcNow('gettransaction', b.tx[0]);
  assert.equal(t.details.length, 1, 'exactly one details entry');
  assert.ok(t.confirmations >= 0, 'never below 0');
  return { category: t.details[0].category, confirmations: t.confirmations, amount: t.amount, getblock: b.confirmations };
}

const WAITING = { category: 'immature', confirmations: 0, amount: 0, getblock: 0 };

async function ours(r: Rig): Promise<string> {
  const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
  assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
  return b.hash;
}

async function pointAt(r: Rig, node: FakeNode, log?: (l: string) => void): Promise<void> {
  await r.bridge.close();
  r.bridge = await startBridge({
    params: r.params, key: r.key, records: r.records, node: new NodeClient(node.url),
    rpcUser: USER, rpcPassword: PASSWORD, now: () => r.clock.ms, resendEveryMs: 0, authDelayMs: 5, watchRetryMs: 50, log,
  });
}

test('standing: the reader\'s D1, a node that is behind answers a good block as still waiting, then the real count once it caught up', async () => {
  const r = await rig();
  const behind = new FakeNode(r.params, () => r.clock.ms);
  await behind.start();
  try {
    const id = await ours(r);
    r.node.mine(2);
    assert.equal((await pool(r, id)).category, 'immature');
    behind.mine(1);
    behind.syncing = true;
    await pointAt(r, behind);
    assert.deepEqual(await pool(r, id), WAITING, 'syncing and below the height');
    behind.syncing = false;
    assert.deepEqual(await pool(r, id), WAITING, 'below the height');
    // A restart of the bridge in this state answers the same.
    await pointAt(r, behind);
    assert.deepEqual(await pool(r, id), WAITING);
    await pointAt(r, r.node);
    const back = await pool(r, id);
    assert.equal(back.category, 'immature');
    assert.equal(back.confirmations, 3);
  } finally {
    await r.bridge.close();
    await behind.stop();
    await r.close();
  }
});

test('standing: a block on a side branch waits while the best block at its height is not settled, then is orphan for good', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    const id = await ours(r);
    r.node.orphanTip();
    r.node.mine(1);
    assert.deepEqual(await pool(r, id), WAITING, 'the other block is 1 deep');
    r.node.mine(9);
    assert.deepEqual(await pool(r, id), WAITING, 'the other block is 10 deep, not settled');
    r.node.mine(1);
    const gone = await pool(r, id);
    assert.equal(gone.category, 'orphan');
    assert.equal(gone.getblock, -1);
    assert.equal(gone.confirmations, 0);
    // Edge 1: a node of another network, or one that says it is syncing, is never believed.
    r.node.network = 'elsewhere';
    assert.deepEqual(await pool(r, id), WAITING);
    assert.deepEqual(await pool(r, id), WAITING);
    // Round 9: one line, WRONG NODE, with one clock, at most hourly.
    const wrong = () => lines.filter((l) => l.startsWith('WRONG NODE')).length;
    assert.equal(wrong(), 1, 'at most once an hour');
    r.clock.ms += 3600_000;
    await pool(r, id);
    assert.equal(wrong(), 2);
    r.node.network = null;
    r.node.syncing = true;
    assert.deepEqual(await pool(r, id), WAITING);
    r.node.syncing = false;
    // Edge 4: the read by height fails, the read by id went through: still waiting, no error.
    const h = (await r.rpcNow('getblock', id)).height;
    r.node.failPaths.set(`GET /block/${h}`, { status: 500, body: { error: 'down', code: 'internal' } });
    if (!id.startsWith(String(h))) assert.deepEqual(await pool(r, id), WAITING);
    r.node.failPaths.clear();
    // And a node that is down fails the first read, and the call errors.
    r.node.failPaths.set('GET /block/', { status: 503, body: { error: 'down', code: 'unreachable' } });
    await assert.rejects(r.rpcNow('gettransaction', id), (e: unknown) => e instanceof RpcFault);
    r.node.failPaths.clear();
    // Orphan stays orphan, also after a restart of the bridge.
    await r.restart();
    r.node.mine(5);
    assert.equal((await pool(r, id)).category, 'orphan');
  } finally {
    await r.close();
  }
});

test('standing: a side branch that returns to the best chain shows its real count again', async () => {
  const r = await rig();
  try {
    let settled = false;
    r.node.settledHook = () => settled;
    const id = await ours(r);
    const side = r.node.orphanTip();
    assert.equal(side, id);
    r.node.mine(1);
    assert.deepEqual(await pool(r, id), WAITING);
    // Its branch wins: the fake node swaps the two tips back.
    const other = r.node.orphanTip();
    const s = r.node.side.get(id)!;
    r.node.side.delete(id);
    r.node.chain.push(s);
    r.node.mine(2);
    const back = await pool(r, id);
    assert.equal(back.category, 'immature');
    assert.equal(back.confirmations, 3);
    assert.ok(other !== id);
    settled = true;
    r.node.mine(20);
    assert.equal((await pool(r, id)).category, 'generate');
  } finally {
    await r.close();
  }
});

// A block of this bridge that the node never saw, as the journal holds it.
function journalOnly(r: Rig, height: number, withHeader = true): string {
  const tip = r.node.tip().block.header;
  const header = { ...tip, height, nonce: tip.nonce + 7n, miner: r.key.address };
  const id = toHex(blockId(header));
  r.records.addReward(id, height, r.bridge.wallet.address, 1, withHeader ? '1000' : null, withHeader ? toHex(serializeHeader(header)) : null);
  return id;
}

test('standing: a block that stays waiting is loud after 100 blocks of the tip or two hours, then at most once an hour', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    const loud = () => lines.filter((l) => l.startsWith('BLOCK STILL WAITING')).length;
    const a = journalOnly(r, r.node.tip().block.header.height + 5);
    assert.deepEqual(await pool(r, a), WAITING);
    assert.equal(loud(), 0);
    r.clock.ms += 2 * 3600_000 + 1000;
    await pool(r, a);
    assert.equal(loud(), 1);
    assert.match(lines.find((l) => l.startsWith('BLOCK STILL WAITING'))!, new RegExp(`block ${a} at height`));
    await pool(r, a);
    assert.equal(loud(), 1, 'once an hour');
    r.clock.ms += 3600_000;
    await pool(r, a);
    assert.equal(loud(), 2);
    // The tip moving more than 100 blocks past the first answer.
    const b = journalOnly(r, r.node.tip().block.header.height + 500);
    await pool(r, b);
    r.node.mine(100);
    await pool(r, b);
    assert.equal(loud(), 2);
    r.node.mine(2);
    await pool(r, b);
    assert.equal(loud(), 3);
  } finally {
    await r.close();
  }
});

test('standing: a journal of the older version, rows without reward and header: the height comes from the row, an unknown block stays -5', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mm_wp5-oldjournal-'));
  try {
    // The rewards table as round 5 wrote it.
    const db = new DatabaseSync(join(dir, 'auxrpc.sqlite'));
    db.exec('CREATE TABLE rewards (block_id TEXT PRIMARY KEY, height INTEGER NOT NULL, miner TEXT NOT NULL, created INTEGER NOT NULL);');
    db.close();
    const r = await rig({ onDisk: true });
    try {
      const old = new Records(dir);
      const id = await ours(r);
      const row = r.records.reward(id)!;
      old.addReward(id, row.height, row.miner, row.created);
      const kept = old.reward(id)!;
      assert.equal(kept.header, null, 'the older journal took the new columns empty');
      assert.equal(kept.height, row.height);
      old.close();
      r.records.db.exec(`UPDATE rewards SET reward = NULL, header = NULL WHERE block_id = '${id}'`);
      r.node.orphanTip();
      r.node.mine(1);
      assert.deepEqual(await pool(r, id), WAITING);
      r.node.mine(10);
      assert.equal((await pool(r, id)).category, 'orphan');
      // A row without a header for a block the node never saw stays -5.
      const unknown = journalOnly(r, 3, false);
      await assert.rejects(r.rpcNow('getblock', unknown), (e: unknown) => e instanceof RpcFault && e.code === -5);
      await assert.rejects(r.rpcNow('gettransaction', unknown), (e: unknown) => e instanceof RpcFault && e.code === -5);
    } finally {
      await r.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('submit: the reader\'s D2, a reward row the journal cannot write still answers true, enters the fault state and is written later', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l), wallet: { log: (l) => lines.push(l) } });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    const real = r.records.addReward.bind(r.records);
    r.records.addReward = () => {
      throw new Error('disk I/O error');
    };
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    assert.equal(r.node.tip().id, b.hash);
    assert.equal(r.bridge.wallet.faulted, true);
    assert.equal(lines.filter((l) => l.startsWith('BLOCK REWARD NOT SAVED')).length, 1);
    assert.equal(lines.filter((l) => l.startsWith('JOURNAL FAULT')).length, 1);
    // gettransaction answers from the node's block meanwhile.
    assert.equal((await pool(r, b.hash)).category, 'immature');
    await assert.rejects(r.rpcNow('sendtoaddress', r.bridge.wallet.address, 1), (e: unknown) => e instanceof RpcFault);
    // The disk is back: the next submit writes the row first.
    r.records.addReward = real;
    const c = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    assert.equal(await r.rpcNow('submitauxblock', c.hash, poolProof(r.params, c.hash, r.node.difficulty)), true);
    assert.ok(r.records.reward(b.hash) && r.records.reward(c.hash));
  } finally {
    await r.close();
  }
});

test('submit: an unclear answer after the node took the block is true, and a duplicate of a block whose answer was lost is true', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    r.node.submitAnswer = { status: 500, body: { error: 'lost', code: 'internal' } };
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    assert.ok(r.records.reward(b.hash));
    // The node did not take it: an unclear answer stays an error.
    const c = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    r.node.submitAnswer = undefined;
    r.node.failPaths.set('POST /mining/submit', { status: 500, body: { error: 'down', code: 'internal' } });
    await assert.rejects(r.rpcNow('submitauxblock', c.hash, poolProof(r.params, c.hash, r.node.difficulty)), (e: unknown) => e instanceof RpcFault);
    r.node.failPaths.clear();
    // The node took it, and the bridge could not see that: the pool sends it again.
    r.node.submitAnswer = { status: 500, body: { error: 'lost', code: 'internal' } };
    r.node.failPaths.set('GET /block/', { status: 500, body: { error: 'down', code: 'internal' } });
    await assert.rejects(r.rpcNow('submitauxblock', c.hash, poolProof(r.params, c.hash, r.node.difficulty)), (e: unknown) => e instanceof RpcFault);
    // Round 7, D4 gap: held, then the error, a line naming the block, and its reward row.
    const unknown = lines.filter((l) => l.startsWith('BLOCK OUTCOME UNKNOWN'));
    assert.equal(unknown.length, 1);
    assert.match(unknown[0], new RegExp(`block ${c.hash} at height`));
    assert.ok(r.records.reward(c.hash), 'the row is written');
    r.node.submitAnswer = undefined;
    r.node.failPaths.clear();
    assert.equal((await r.rpcNow('gettransaction', c.hash)).details[0].category, 'immature');
    assert.equal(r.node.tip().id, c.hash);
    assert.equal(await r.rpcNow('submitauxblock', c.hash, poolProof(r.params, c.hash, r.node.difficulty)), true);
    assert.ok(r.records.reward(c.hash));
    // A third submit is -8, as in Dogecoin.
    await assert.rejects(r.rpcNow('submitauxblock', c.hash, poolProof(r.params, c.hash, r.node.difficulty)), (e: unknown) => e instanceof RpcFault && e.code === -8);
  } finally {
    await r.close();
  }
});

test('standing: a node without the settled field, one rule: the other block 10 deep waits, 11 deep is orphan', async () => {
  const r = await rig();
  try {
    r.node.servesSettled = false;
    const id = await ours(r);
    r.node.orphanTip();
    r.node.mine(10);
    assert.deepEqual(await pool(r, id), WAITING, 'the other block 10 deep');
    r.node.mine(1);
    const gone = await pool(r, id);
    assert.equal(gone.category, 'orphan');
    assert.equal(gone.getblock, -1);
  } finally {
    await r.close();
  }
});

test('standing: 5,000 getblock calls for side blocks without a journal row keep nothing and write no line', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    const tip = r.node.tip();
    const ids: string[] = [];
    for (let i = 0; i < 5000; i++) {
      const header = { ...tip.block.header, nonce: tip.block.header.nonce + BigInt(i + 1) };
      const id = toHex(blockId(header));
      r.node.side.set(id, { block: { header, txs: [] }, id });
      ids.push(id);
    }
    for (const id of ids) assert.equal((await r.rpcNow('getblock', id)).confirmations, 0);
    assert.equal(r.bridge.watched(), 0);
    r.clock.ms += 3 * 3600_000;
    r.node.mine(150);
    for (const id of ids.slice(0, 50)) await r.rpcNow('getblock', id);
    assert.equal(r.bridge.watched(), 0);
    assert.equal(lines.filter((l) => l.startsWith('BLOCK STILL WAITING')).length, 0);
  } finally {
    await r.close();
  }
});

test('submit: an unclear answer, and the node answers again within the hold: the outcome is known, no line', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l), holdMs: 3000 });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    r.node.submitAnswer = { status: 500, body: { error: 'lost', code: 'internal' } };
    r.node.failPaths.set('GET /block/', { status: 500, body: { error: 'down', code: 'internal' } });
    setTimeout(() => r.node.failPaths.clear(), 500);
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    assert.equal(lines.filter((l) => l.startsWith('BLOCK OUTCOME UNKNOWN')).length, 0);
  } finally {
    await r.close();
  }
});

test('listsinceblock: at most 1,000 reward rows, the newest first', async () => {
  const r = await rig();
  try {
    // listsinceblock reads rows up to the tip, so the tip is above all of them.
    r.node.mine(1210);
    const base = 5;
    const ids: string[] = [];
    for (let i = 0; i < 1200; i++) ids.push(journalOnly(r, base + i));
    const mine = new Set(ids);
    const got = await r.rpcNow('listsinceblock');
    const rewards = got.transactions.filter((t: any) => mine.has(t.txid));
    assert.equal(rewards.length, 1000);
    assert.deepEqual(new Set(rewards.map((t: any) => t.txid)), new Set(ids.slice(200)), 'the 1,000 newest');
    assert.match(got.rewardsCut, /Only the newest 1000 rewards/);
    // A range within the limit carries no such field.
    const later = await r.rpcNow('listsinceblock', r.node.chain[base + 300].id);
    assert.equal(later.rewardsCut, undefined);
  } finally {
    await r.close();
  }
});
