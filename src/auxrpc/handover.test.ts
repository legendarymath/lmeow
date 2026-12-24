// Round 8, K7. A solved block is always handed to the node. Nothing read before the hand over
// stops it, and inside the hold a hand over that got no clear answer is tried again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { poolProof, rig } from './testing/harness.ts';

const DOWN = { status: 503, body: { error: 'restarting', code: 'unavailable' } };

test('handover: GET /status answers 503 once at submit time: the block is taken', async () => {
  const r = await rig({ holdMs: 3000 });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    const h = r.node.tip().block.header.height;
    r.node.failPaths.set('GET /status', DOWN);
    const p = r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty));
    setTimeout(() => r.node.failPaths.delete('GET /status'), 50);
    assert.equal(await p, true);
    assert.equal(r.node.tip().block.header.height, h + 1);
    assert.equal(r.node.submits.length, 1);
  } finally {
    await r.close();
  }
});

test('handover: GET /status is down for the whole hold while submit works: taken, the pool is told true', async () => {
  const r = await rig({ holdMs: 500 });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    r.node.failPaths.set('GET /status', DOWN);
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    assert.equal(r.node.submits.length, 1);
    assert.ok(r.records.reward(b.hash), 'the reward row is written');
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

test('handover: the API refuses connections for 300 ms and comes back: taken within the hold, one block on the chain, one reward row', async () => {
  const lines: string[] = [];
  const r = await rig({ holdMs: 3000, log: (l) => lines.push(l) });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    const h = r.node.tip().block.header.height;
    r.node.up = false;
    setTimeout(() => (r.node.up = true), 300);
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    assert.equal(r.node.tip().block.header.height, h + 1);
    assert.equal(r.node.tip().id, b.hash);
    assert.ok(r.records.reward(b.hash), 'one reward row: the id is its key');
    assert.equal(lines.filter((l) => l.startsWith('BLOCK OUTCOME UNKNOWN')).length, 0);
  } finally {
    r.node.up = true;
    await r.close();
  }
});

test('handover: a hand over whose answer was lost after the node took it is sent again, the node answers duplicate, read as taken, one reward row', async () => {
  const r = await rig({ holdMs: 3000 });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    // The node takes the block and the answer is lost, and GET /block fails at first, so the
    // bridge cannot see it held and hands it over again.
    r.node.submitAnswer = { status: 500, body: { error: 'lost', code: 'internal' } };
    r.node.failPaths.set('GET /block/', DOWN);
    const p = r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty));
    for (let i = 0; i < 200 && r.node.submits.length < 1; i++) await new Promise((x) => setTimeout(x, 5));
    r.node.submitAnswer = undefined;
    setTimeout(() => r.node.failPaths.delete('GET /block/'), 30);
    assert.equal(await p, true);
    assert.ok(r.node.submits.length >= 2, `handed over ${r.node.submits.length} times`);
    assert.ok(r.records.reward(b.hash), 'one reward row: the id is its key');
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

test('handover: the node says syncing at submit time and then takes the block', async () => {
  const r = await rig({ holdMs: 500 });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    r.node.syncing = true;
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    assert.equal(r.node.tip().id, b.hash);
  } finally {
    r.node.syncing = false;
    await r.close();
  }
});

test('handover: a solution for a template of an earlier tip gets -8, the block is forgotten, no loud line', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    // Another block takes the tip, and the node's lists of the old tip go, as the node promises.
    r.node.mine(1);
    r.node.templates.dropAll();
    await assert.rejects(r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), (e: unknown) => (e as Error).message === '-8: block hash unknown');
    assert.equal(lines.filter((l) => l.startsWith('BLOCK REFUSED ON THE CURRENT TIP')).length, 0);
    await assert.rejects(r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), (e: unknown) => (e as Error).message === '-8: block hash unknown');
  } finally {
    await r.close();
  }
});

test('handover: the node refuses a template on the tip that is still current: -8 and the line quotes the node word for word', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    r.node.templates.dropAll();
    await assert.rejects(r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), (e: unknown) => (e as Error).message === '-8: block hash unknown');
    const loud = lines.filter((l) => l.startsWith('BLOCK REFUSED ON THE CURRENT TIP'));
    assert.equal(loud.length, 1);
    assert.match(loud[0], /with code unknown-template and the words "[^"]+"/);
  } finally {
    await r.close();
  }
});
