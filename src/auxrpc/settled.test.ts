// Round 6, point F: the bridge never reports more than maxReorgDepth (10) confirmations for
// anything the node does not call settled. After a long silence blocks come many a second at a
// cut difficulty, and a run of dozens of them can still be dropped by most work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COIN, encodeAddress, keyFromMnemonic, newMnemonic, sha3 } from '../core/index.ts';
import type { Params } from '../core/index.ts';
import { ChainState } from '../node/chain.ts';
import { startApi } from '../node/api.ts';
import type { NetControl } from '../node/api.ts';
import { Clock, addr, extra, grind, mine, regtest } from '../node/testkit.ts';
import { NodeClient } from './node.ts';
import { Records } from './records.ts';
import { startBridge } from './rpc.ts';
import { PASSWORD, USER, basic, poolProof, raw, rig } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';

const FUND = 1000n * COIN;
let people = 0;
function someone(r: Rig): string {
  return encodeAddress(r.params, sha3(new TextEncoder().encode(`settled ${++people}`)));
}

// A failed case could leave a socket of the real node open. The file then still ends.
test.after(() => {
  setTimeout(() => process.exit(), 3000).unref();
});

test('settled: with the node calling nothing settled, every answer shows at most 10, then the full count once it is settled', async () => {
  let settled = false;
  const r = await rig();
  try {
    r.node.settledHook = () => settled;
    r.node.fund(r.key.address, FUND);
    const one = await r.rpc('sendtoaddress', someone(r), 1);
    const many = await r.rpc('sendmany', '', { [someone(r)]: 1, [someone(r)]: 2 });
    const b = await r.rpc('createauxblock', r.bridge.wallet.address);
    assert.equal(await r.rpc('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    r.node.mine(30);
    const show = async () => ({
      block: (await r.rpc('getblock', b.hash)).confirmations,
      reward: await r.rpc('gettransaction', b.hash),
      one: (await r.rpc('gettransaction', one)).confirmations,
      many: (await r.rpc('gettransaction', many)).confirmations,
      list: (await r.rpc('listtransactions', '*', 10)).map((e: { confirmations: number }) => e.confirmations),
    });
    const before = await show();
    assert.equal(before.block, 10);
    assert.equal(before.reward.confirmations, 10);
    assert.equal(before.reward.details[0].category, 'immature', 'never generate on an unsettled count');
    assert.equal(before.one, 10);
    assert.equal(before.many, 10);
    assert.ok(before.list.every((c: number) => c <= 10), JSON.stringify(before.list));
    // The transfers stay sent, not confirmed, while the node does not call them settled.
    await r.bridge.wallet.resend();
    assert.ok(r.records.allPayments().every((p) => p.status === 'sent'));
    settled = true;
    const after = await show();
    assert.equal(after.block, 31);
    assert.equal(after.reward.confirmations, 31);
    assert.equal(after.reward.details[0].category, 'generate');
    assert.ok(after.one > 10 && after.many > 10, JSON.stringify(after));
    await r.bridge.wallet.resend();
    assert.ok(r.records.allPayments().every((p) => p.status === 'done'));
  } finally {
    await r.close();
  }
});

test('settled: a node without the field falls back to the launch day rule and the bridge says so once at start', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    assert.equal(lines.filter((l) => l.startsWith('the node does not serve the settled field')).length, 0, 'a node with the field');
  } finally {
    await r.close();
  }
  const old: string[] = [];
  const o = await rig({ log: (l) => old.push(l), height: 1 });
  try {
    o.node.servesSettled = false;
    await o.restart();
    assert.equal(old.filter((l) => l.startsWith('the node does not serve the settled field')).length, 1);
    o.node.mine(5);
    const h5 = await o.rpc('getblockhash', 2);
    assert.equal((await o.rpc('getblock', h5)).confirmations, 5);
    o.node.mine(20);
    assert.equal((await o.rpc('getblock', h5)).confirmations, 25, 'above maxReorgDepth counts as settled');
    assert.equal(old.filter((l) => l.startsWith('the node does not serve the settled field')).length, 1, 'once');
  } finally {
    await o.close();
  }
});

// Round 9b. A launch day node (no settled field): a payout is done by the count rule, more
// than maxReorgDepth (10) confirmations, never at 10.
test('settled: a node without the field, a payout is done at 11 confirmations and not at 10', async () => {
  const o = await rig({ height: 1 });
  try {
    o.node.servesSettled = false;
    await o.restart();
    o.node.fund(o.key.address, 1000n * COIN);
    const to = encodeAddress(o.params, sha3(new TextEncoder().encode('settled launch day payout')));
    const txid = await o.rpc('sendtoaddress', to, 1);
    o.node.mine(10);
    await o.bridge.wallet.resend();
    assert.equal(o.records.payment(txid)!.status, 'sent', '10 confirmations is not settled');
    assert.equal(o.records.payment(txid)!.mined, 1);
    o.node.mine(1);
    await o.bridge.wallet.resend();
    assert.equal(o.records.payment(txid)!.status, 'done', '11 confirmations counts as settled on a launch day node');
  } finally {
    await o.close();
  }
});

// The real node, with one fake peer so the bridge hands out work.
const net: NetControl = {
  peers: () => [{ host: '127.0.0.1', port: 1, direction: 'out', listenPort: null, height: 0, tipId: null, syncing: false }],
  knownAddresses: () => [],
  bannedAddresses: () => [],
  connect: () => undefined,
  relayCheckpoint: () => undefined,
  relayCert: () => undefined,
  syncing: () => false,
};

async function call(port: number, method: string, ...p: unknown[]): Promise<{ result: any; error: any }> {
  const res = await raw(port, JSON.stringify({ id: 1, method, params: p }), { authorization: basic() });
  return JSON.parse(res.text);
}

async function realNode(params: Params, run: (chain: ChainState, clock: Clock, port: number, node: number) => Promise<void>): Promise<void> {
  const clock = new Clock();
  const a = mkdtempSync(join(tmpdir(), 'mm_wp5-settled-'));
  const j = mkdtempSync(join(tmpdir(), 'mm_wp5-settled-j-'));
  const chain = ChainState.open({ params, dataDir: a, now: clock.now });
  const api = await startApi({ chain, net, port: 0 });
  const records = new Records(j);
  const bridge = await startBridge({ params, key: keyFromMnemonic(newMnemonic()), records, node: new NodeClient(`http://127.0.0.1:${api.port}`), rpcUser: USER, rpcPassword: PASSWORD, now: () => clock.t * 1000, watchRetryMs: 50 });
  try {
    await run(chain, clock, bridge.port, api.port);
  } finally {
    await bridge.close();
    await api.close();
    chain.close();
    records.close();
    rmSync(a, { recursive: true, force: true });
    rmSync(j, { recursive: true, force: true });
  }
}

async function both(port: number, node: number, height: number): Promise<{ bridge: number; count: number; settled: boolean }> {
  const n = await (await fetch(`http://127.0.0.1:${node}/block/${height}`)).json();
  const b = await call(port, 'getblock', n.id);
  return { bridge: b.result.confirmations, count: n.confirmations, settled: n.settled };
}

// The node's own climb setup (src/node/aux-r6.test.ts): a minute a block, a difficulty that can
// fall far, six blocks, an 80 minute silence, then blocks a second apart.
function climbParams(S: number | null): Params {
  return { ...regtest, targetBlockTime: 60, futureTimeLimit: 180, genesisDifficulty: 20_000n, minDifficulty: 10n, auxSwitchHeight: S };
}

function mineAt(chain: ChainState, clock: Clock, t: number, tag: number): void {
  clock.t = t;
  const tp = chain.buildTemplate(addr('settled-climb'), extra(tag % 256));
  const r = chain.submitTemplate(tp.templateId, grind(chain.params, tp.header));
  assert.equal(r.status, 'accepted', JSON.stringify(r));
}

test('settled: the real node from the switch on, a steady chain shows the count from 11 on, and a fast climb after a silence shows 10 for a block 30 deep until the node says settled', async () => {
  const params = climbParams(2);
  await realNode(params, async (chain, clock, port, node) => {
    let t = clock.t;
    // Steady blocks a minute apart: the count from 11 on.
    for (let i = 0; i < 20; i++) mineAt(chain, clock, (t += 60), i);
    const steady = chain.tip().height - 10;
    let s = await both(port, node, steady);
    assert.deepEqual(s, { bridge: 11, count: 11, settled: true });
    s = await both(port, node, steady + 1);
    assert.deepEqual(s, { bridge: 10, count: 10, settled: false });
  });
  // The node's own climb: six blocks a minute apart, an 80 minute silence, 40 blocks a second apart.
  await realNode(params, async (chain, clock, port, node) => {
    let t = params.genesisTimestamp;
    for (let i = 0; i < 6; i++) mineAt(chain, clock, (t += 60), i);
    const back = t + 80 * 60;
    for (let i = 0; i < 40; i++) mineAt(chain, clock, back + i, 100 + i);
    const first = chain.tip().height - 29;
    let s = await both(port, node, first);
    assert.equal(s.count, 30);
    assert.equal(s.settled, false, 'the real node does not call a block 30 deep in the climb settled');
    assert.equal(s.bridge, 10, 'the bridge shows 10 for a block 30 deep');
    // Blocks a minute apart again until the node calls it settled, at most 200.
    t = back + 40;
    let n = 0;
    while (!(await both(port, node, first)).settled) {
      assert.ok(++n <= 200, 'the climb never settled');
      mineAt(chain, clock, (t += 60), 200 + n);
    }
    s = await both(port, node, first);
    assert.equal(s.bridge, s.count, 'the full count once settled');
    assert.ok(s.count > 30);
    console.log(`a block 30 deep in a 40 block climb settled at ${s.count} confirmations, after ${n} more blocks`);
  });
});

test('settled: the real node below the switch height, the count from 11 on as on launch day, a fast climb too', async () => {
  const params = climbParams(null);
  await realNode(params, async (chain, clock, port, node) => {
    let t = clock.t;
    for (let i = 0; i < 20; i++) mineAt(chain, clock, (t += 60), i);
    const h = chain.tip().height - 10;
    let s = await both(port, node, h);
    assert.deepEqual(s, { bridge: 11, count: 11, settled: true });
    s = await both(port, node, h + 1);
    assert.deepEqual(s, { bridge: 10, count: 10, settled: false });
    // A silence and a fast climb below the switch change nothing: the count rule.
    const back = t + 80 * 60;
    for (let i = 0; i < 30; i++) mineAt(chain, clock, back + i, 100 + i);
    s = await both(port, node, h + 1);
    assert.equal(s.settled, true);
    assert.equal(s.bridge, s.count);
  });
});
