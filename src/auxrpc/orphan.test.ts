// Round 6, point E: a block this bridge submitted stays answerable for ever, against the real
// node of src/node (regtest, 127.0.0.1, temporary folders). The Go pool asks getblock and then
// gettransaction(tx[0]) for every pending block on every round, and any error stops its payouts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyFromMnemonic, newMnemonic } from '../core/index.ts';
import type { Params } from '../core/index.ts';
import { ChainState } from '../node/chain.ts';
import { startApi } from '../node/api.ts';
import type { ApiServer, NetControl } from '../node/api.ts';
import { Clock, addr, feed, mine, openChain, regtest } from '../node/testkit.ts';
import { NodeClient } from './node.ts';
import { Records } from './records.ts';
import { startBridge } from './rpc.ts';
import { PASSWORD, USER, basic, poolProof, raw } from './testing/harness.ts';

const params: Params = { ...regtest, auxSwitchHeight: 3 };

// A failed case could leave a socket of the real node open. The file then still ends.
test.after(() => {
  setTimeout(() => process.exit(), 3000).unref();
});
const key = keyFromMnemonic(newMnemonic());

// One peer, so the bridge hands out work (no peers is -9). Nothing else of the network is used.
const net: NetControl = {
  peers: () => [{ host: '127.0.0.1', port: 1, direction: 'out', listenPort: null, height: 0, tipId: null, syncing: false }],
  knownAddresses: () => [],
  bannedAddresses: () => [],
  connect: () => undefined,
  relayCheckpoint: () => undefined,
  relayCert: () => undefined,
  syncing: () => false,
};

function folder(): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'mm_wp5-orphan-'));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

async function call(port: number, method: string, ...p: unknown[]): Promise<{ result: any; error: any }> {
  const res = await raw(port, JSON.stringify({ id: 1, method, params: p }), { authorization: basic() });
  return JSON.parse(res.text);
}

// Both calls the pool makes, with the rule for a block of this bridge in every state.
// Round 7: 'orphan' only once the other block at that height is settled, else 'waiting'.
async function poolAsks(port: number, id: string, where: string, expect: 'orphan' | 'waiting' = 'orphan'): Promise<void> {
  const b = await call(port, 'getblock', id);
  assert.equal(b.error, null, `${where}: getblock ${JSON.stringify(b.error)}`);
  assert.equal(b.result.hash, id);
  assert.equal(b.result.confirmations, expect === 'orphan' ? -1 : 0, `${where}: getblock confirmations`);
  assert.equal(b.result.tx[0], id, `${where}: tx[0] is the block id`);
  const t = await call(port, 'gettransaction', b.result.tx[0]);
  assert.equal(t.error, null, `${where}: gettransaction ${JSON.stringify(t.error)}`);
  assert.equal(t.result.confirmations, 0, `${where}: never below 0`);
  assert.equal(t.result.details.length, 1, `${where}: exactly one details entry`);
  assert.equal(t.result.details[0].category, expect === 'orphan' ? 'orphan' : 'immature', where);
  assert.ok(t.result.details[0].amount > 0, where);
  assert.equal(t.result.amount, 0, `${where}: an orphan counts nothing at the top level`);
}

for (const pruneKeep of [undefined, 3]) {
  // The bridge refuses to start on a pruning node. Pruning here is switched on at the restart,
  // as an operator could do under a running bridge, and the restart prunes the orphan's body.
  test(`orphan: a block the bridge submitted, orphaned on the real node, then the node restarted${pruneKeep ? ' with pruning on' : ''}, then a node that never saw it`, async () => {
    const clock = new Clock();
    const a = folder();
    const j = folder();
    const c = folder();
    let chain = ChainState.open({ params, dataDir: a.dir, now: clock.now });
    mine(chain, clock, addr('orphan-others'), 12);
    // The node's and the bridge's lines, printed only when the test fails.
    const lines: string[] = [];
    const nodeLine = (l: string) => void lines.push(`node: ${l}`);
    let api: ApiServer = await startApi({ chain, net, port: 0, log: nodeLine });
    const port = api.port;
    const records = new Records(j.dir);
    const bridge = await startBridge({ params, key, records, node: new NodeClient(`http://127.0.0.1:${port}`), rpcUser: USER, rpcPassword: PASSWORD, now: () => clock.t * 1000, watchRetryMs: 50, log: (l) => lines.push(`bridge: ${l}`) });
    const other = openChain(clock, params);
    try {
      feed(other, chain.blocksFrom(1, 12));
      // The pool's block, merge mined through the bridge.
      clock.t += 60;
      const blk = (await call(bridge.port, 'createauxblock', bridge.wallet.address)).result;
      const difficulty = BigInt((await (await fetch(`http://127.0.0.1:${port}/block/12`)).json()).difficulty);
      const ok = await call(bridge.port, 'submitauxblock', blk.hash, poolProof(params, blk.hash, difficulty));
      assert.equal(ok.result, true, JSON.stringify(ok));
      assert.equal(chain.tip().height, 13);
      // A heavier branch from its parent takes the best chain away from it.
      const fork = mine(other, clock, addr('orphan-fork'), 2);
      feed(chain, fork);
      assert.notEqual(chain.tip().height, 13);
      const atNode = await (await fetch(`http://127.0.0.1:${port}/block/${blk.hash}`)).json();
      assert.equal(atNode.onBestChain, false);
      await poolAsks(bridge.port, blk.hash, 'off the best chain, the other block not settled', 'waiting');
      // The other branch grows until the node calls its block at that height settled. The node
      // decides when (its far fork rule), so the test asks it and expects waiting until then.
      for (let n = 0; ; n++) {
        const at = await (await fetch(`http://127.0.0.1:${port}/block/13`)).json();
        if (at.settled === true) break;
        assert.ok(n < 300, 'the node never called it settled');
        await poolAsks(bridge.port, blk.hash, `the other block ${n + 2} deep, not settled`, 'waiting');
        feed(chain, mine(other, clock, addr('orphan-fork'), 1));
      }
      await poolAsks(bridge.port, blk.hash, 'the other block settled');
      // The node restarts on the same folder.
      await api.close();
      chain.close();
      chain = ChainState.open({ params, dataDir: a.dir, now: clock.now, pruneKeep });
      api = await startApi({ chain, net, port, log: nodeLine });
      if (pruneKeep) {
        // One retry. Cause as read, not logged: the node was closed and started again on the same
        // port just now, and fetch can reuse a kept connection of the old one, which fails with
        // "other side closed". A `connection: close` header does not stop that reuse.
        const ask = () => fetch(`http://127.0.0.1:${port}/block/${blk.hash}`);
        const res = await ask().catch((e: Error) => {
          lines.push(`node: the first read after the restart failed: ${e.message}: ${String(e.cause)}`);
          return ask();
        });
        const pruned = await res.json();
        lines.push(`node: block after the restart: ${JSON.stringify(pruned).slice(0, 300)}`);
        assert.equal(pruned.pruned, true, 'the node pruned its transactions');
      }
      // A pruned answer at that height is never a verdict.
      await poolAsks(bridge.port, blk.hash, 'after the node restarted', pruneKeep ? 'waiting' : 'orphan');
      // A node that never saw the block: a new folder, first behind, then with the other branch.
      await api.close();
      chain.close();
      chain = ChainState.open({ params, dataDir: c.dir, now: clock.now });
      feed(chain, other.blocksFrom(1, 12));
      api = await startApi({ chain, net, port, log: nodeLine });
      await poolAsks(bridge.port, blk.hash, 'on a node that is behind', 'waiting');
      feed(chain, other.blocksFrom(13, other.tip().height - 12));
      await poolAsks(bridge.port, blk.hash, 'on a node that never saw it');
      // A block id this bridge never submitted and the node does not know stays an error.
      const none = '11'.repeat(32);
      assert.equal((await call(bridge.port, 'getblock', none)).error.code, -5);
      assert.equal((await call(bridge.port, 'gettransaction', none)).error.code, -5);
      // A block of the best chain the bridge did not mine is no wallet transaction.
      const theirs = (await call(bridge.port, 'getblockhash', 5)).result;
      assert.equal((await call(bridge.port, 'gettransaction', theirs)).error.code, -5);
    } catch (e) {
      console.log(lines.join('\n'));
      throw e;
    } finally {
      await bridge.close();
      await api.close();
      chain.close();
      other.close();
      records.close();
      a.remove();
      j.remove();
      c.remove();
    }
  });
}

test('orphan: a block of the bridge on the best chain answers its real confirmations, and gettransaction never goes below 0', async () => {
  const clock = new Clock();
  const a = folder();
  const j = folder();
  const chain = ChainState.open({ params, dataDir: a.dir, now: clock.now });
  mine(chain, clock, addr('orphan-others'), 12);
  const api = await startApi({ chain, net, port: 0 });
  const records = new Records(j.dir);
  const bridge = await startBridge({ params, key, records, node: new NodeClient(`http://127.0.0.1:${api.port}`), rpcUser: USER, rpcPassword: PASSWORD, now: () => clock.t * 1000, watchRetryMs: 50 });
  try {
    clock.t += 60;
    const blk = (await call(bridge.port, 'createauxblock', bridge.wallet.address)).result;
    const difficulty = BigInt((await (await fetch(`http://127.0.0.1:${api.port}/block/12`)).json()).difficulty);
    assert.equal((await call(bridge.port, 'submitauxblock', blk.hash, poolProof(params, blk.hash, difficulty))).result, true);
    mine(chain, clock, addr('orphan-others'), 2);
    const b = (await call(bridge.port, 'getblock', blk.hash)).result;
    assert.equal(b.confirmations, 3);
    const t = (await call(bridge.port, 'gettransaction', blk.hash)).result;
    assert.equal(t.confirmations, 3);
    assert.equal(t.details.length, 1);
    assert.equal(t.details[0].category, 'immature');
    const row = records.reward(blk.hash);
    assert.ok(row && row.reward !== null && row.header !== null, 'the journal holds the reward and the header');
  } finally {
    await bridge.close();
    await api.close();
    chain.close();
    records.close();
    a.remove();
    j.remove();
  }
});
