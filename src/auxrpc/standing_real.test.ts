// Round 7, G1 against the real node of src/node. A block of this bridge off the best chain is
// orphan only when the best chain holds a settled different block at its height.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockId, keyFromMnemonic, newMnemonic, toHex } from '../core/index.ts';
import type { Params } from '../core/index.ts';
import { ChainState } from '../node/chain.ts';
import { startApi } from '../node/api.ts';
import type { ApiServer, NetControl } from '../node/api.ts';
import { Clock, addr, extra, grind, openChain, regtest } from '../node/testkit.ts';
import { NodeClient } from './node.ts';
import { Records } from './records.ts';
import { startBridge } from './rpc.ts';
import type { Bridge } from './rpc.ts';
import { PASSWORD, USER, basic, poolProof, raw } from './testing/harness.ts';

test.after(() => {
  setTimeout(() => process.exit(), 3000).unref();
});

const net: NetControl = {
  peers: () => [{ host: '127.0.0.1', port: 1, direction: 'out', listenPort: null, height: 0, tipId: null, syncing: false }],
  knownAddresses: () => [],
  bannedAddresses: () => [],
  connect: () => undefined,
  relayCheckpoint: () => undefined,
  relayCert: () => undefined,
  syncing: () => false,
};
const key = keyFromMnemonic(newMnemonic());

// The node's own climb setup (src/node/aux-r6.test.ts).
const params: Params = { ...regtest, targetBlockTime: 60, futureTimeLimit: 180, genesisDifficulty: 20_000n, minDifficulty: 10n, auxSwitchHeight: 2 };

async function call(port: number, method: string, ...p: unknown[]): Promise<{ result: any; error: any }> {
  const res = await raw(port, JSON.stringify({ id: 1, method, params: p }), { authorization: basic() });
  return JSON.parse(res.text);
}

// The Go pool's two reads (unlock.go:55-96), with the rule that it never crashes or stops.
async function pool(port: number, id: string): Promise<{ category: string; confirmations: number; getblock: number }> {
  const b = await call(port, 'getblock', id);
  assert.equal(b.error, null, JSON.stringify(b.error));
  assert.equal(b.result.tx[0], id);
  const t = await call(port, 'gettransaction', b.result.tx[0]);
  assert.equal(t.error, null, JSON.stringify(t.error));
  assert.equal(t.result.details.length, 1);
  assert.ok(t.result.confirmations >= 0);
  return { category: t.result.details[0].category, confirmations: t.result.confirmations, getblock: b.result.confirmations };
}

const WAITING = { category: 'immature', confirmations: 0, getblock: 0 };

function mineAt(chain: ChainState, clock: Clock, t: number, who: string, tag: number) {
  clock.t = t;
  const tp = chain.buildTemplate(addr(who), extra(tag % 256));
  const header = grind(chain.params, tp.header);
  const r = chain.submitTemplate(tp.templateId, header);
  assert.equal(r.status, 'accepted', JSON.stringify(r));
  return { header, txs: tp.txs };
}

interface World {
  clock: Clock;
  node: ChainState;
  api: ApiServer;
  records: Records;
  bridge: Bridge;
  restart(): Promise<void>;
  close(): Promise<void>;
}

async function world(): Promise<World> {
  const clock = new Clock();
  const a = mkdtempSync(join(tmpdir(), 'mm_wp5-stand-'));
  const j = mkdtempSync(join(tmpdir(), 'mm_wp5-stand-j-'));
  const node = ChainState.open({ params, dataDir: a, now: clock.now });
  const api = await startApi({ chain: node, net, port: 0 });
  const records = new Records(j);
  const open = () => startBridge({ params, key, records, node: new NodeClient(`http://127.0.0.1:${api.port}`), rpcUser: USER, rpcPassword: PASSWORD, now: () => clock.t * 1000, watchRetryMs: 50 });
  const w: World = {
    clock, node, api, records, bridge: await open(),
    async restart() {
      await w.bridge.close();
      w.bridge = await open();
    },
    async close() {
      await w.bridge.close();
      await api.close();
      node.close();
      records.close();
      rmSync(a, { recursive: true, force: true });
      rmSync(j, { recursive: true, force: true });
    },
  };
  return w;
}

async function submitOurs(w: World): Promise<string> {
  const blk = (await call(w.bridge.port, 'createauxblock', w.bridge.wallet.address)).result;
  const ok = await call(w.bridge.port, 'submitauxblock', blk.hash, poolProof(params, blk.hash, 2n * params.genesisDifficulty));
  assert.equal(ok.result, true, JSON.stringify(ok));
  return blk.hash;
}

// True when the node's best chain holds this block at height h.
function onBest(w: World, id: string, h: number): boolean {
  const b = w.node.blocksFrom(h, 1)[0];
  return b !== undefined && toHex(blockId(b.header)) === id;
}

test('standing, real node: a fast climb with two branches flipping twice is never orphan until the other branch settles, also across bridge restarts', async () => {
  const w = await world();
  const x = openChain(w.clock, params);
  const o = openChain(w.clock, params);
  try {
    let t = params.genesisTimestamp;
    for (let i = 0; i < 6; i++) {
      const b = mineAt(w.node, w.clock, (t += 60), 'pre', i);
      assert.equal(x.acceptBlock(b).status, 'accepted');
      assert.equal(o.acceptBlock(b).status, 'accepted');
    }
    // An 80 minute silence. The pool's block comes first, on the node.
    let s = t + 80 * 60;
    w.clock.t = s;
    const id = await submitOurs(w);
    const h = w.node.tip().height;
    assert.equal(x.acceptBlock(w.node.blocksFrom(h, 1)[0]).status, 'accepted');
    let tag = 0;
    // Mines on a branch, one block a second, feeding the node, until `until` holds (at most 60).
    const grow = (branch: ChainState, who: string, until: () => boolean) => {
      for (let n = 0; !until(); n++) {
        assert.ok(n < 60, `${who} never got there`);
        const b = mineAt(branch, w.clock, ++s, who, ++tag);
        w.node.acceptBlock(b);
      }
    };
    const ours = () => onBest(w, id, h);
    const answers: string[] = [];
    const check = async (where: string, on: boolean) => {
      for (const restart of [false, true]) {
        if (restart) await w.restart();
        const a = await pool(w.bridge.port, id);
        answers.push(`${where}${restart ? ' after a bridge restart' : ''}: ${a.category} ${a.confirmations}`);
        if (on) assert.equal(a.category, 'immature', where);
        else assert.deepEqual(a, WAITING, where);
        if (on) assert.ok(a.confirmations >= 1, where);
      }
    };
    await check('ours on the tip', true);
    grow(o, 'other', () => !ours());
    await check('the other branch ahead', false);
    grow(x, 'ours', () => ours());
    await check('our branch ahead again', true);
    grow(o, 'other', () => !ours());
    await check('the other branch ahead again', false);
    // The other branch goes on a minute a block until the node calls its block at h settled.
    let n = 0;
    for (;;) {
      const at = await (await fetch(`http://127.0.0.1:${w.api.port}/block/${h}`)).json();
      if (at.settled === true) break;
      assert.ok(++n <= 200, 'never settled');
      const a = await pool(w.bridge.port, id);
      assert.notEqual(a.category, 'orphan', `orphan before the other block settled, after ${n} blocks`);
      s += 60;
      const b = mineAt(o, w.clock, s, 'other', ++tag);
      w.node.acceptBlock(b);
      if (ours()) grow(o, 'other', () => !ours());
    }
    const gone = await pool(w.bridge.port, id);
    assert.equal(gone.category, 'orphan');
    assert.equal(gone.getblock, -1);
    await w.restart();
    assert.equal((await pool(w.bridge.port, id)).category, 'orphan', 'and it stays orphan');
    console.log(answers.join('\n'));
    console.log(`orphan once the other block settled, after ${n} more blocks`);
  } finally {
    x.close();
    o.close();
    await w.close();
  }
});

test('standing, real node: a node that is behind answers still waiting, then the real count once it caught up', async () => {
  const w = await world();
  const c = mkdtempSync(join(tmpdir(), 'mm_wp5-stand-c-'));
  let behind: ChainState | null = null;
  let api2: ApiServer | null = null;
  let bridge2: Bridge | null = null;
  try {
    let t = params.genesisTimestamp;
    for (let i = 0; i < 6; i++) mineAt(w.node, w.clock, (t += 60), 'pre', i);
    w.clock.t = t + 60;
    const id = await submitOurs(w);
    const h = w.node.tip().height;
    for (let i = 0; i < 3; i++) mineAt(w.node, w.clock, w.clock.t + 60, 'after', i);
    const real = await pool(w.bridge.port, id);
    assert.equal(real.confirmations, 4);
    // A second node with a new folder, three blocks below the pool's block.
    behind = ChainState.open({ params, dataDir: c, now: w.clock.now });
    for (const b of w.node.blocksFrom(1, h - 3)) behind.acceptBlock(b);
    api2 = await startApi({ chain: behind, net, port: 0 });
    bridge2 = await startBridge({ params, key, records: w.records, node: new NodeClient(`http://127.0.0.1:${api2.port}`), rpcUser: USER, rpcPassword: PASSWORD, now: () => w.clock.t * 1000, watchRetryMs: 50 });
    assert.deepEqual(await pool(bridge2.port, id), WAITING);
    for (const b of w.node.blocksFrom(h - 2, w.node.tip().height - h + 3)) behind.acceptBlock(b);
    assert.deepEqual(await pool(bridge2.port, id), real, 'caught up: the real count');
  } finally {
    await bridge2?.close();
    await api2?.close();
    behind?.close();
    rmSync(c, { recursive: true, force: true });
    await w.close();
  }
});
