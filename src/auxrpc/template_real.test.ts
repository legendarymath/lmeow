// Round 8, K2 against the real node of src/node and its template store. 300 payout addresses
// ask for work over 300 seconds of test clock on one tip, with new transfers reaching the node's
// mempool between the asks. Then the FIRST address's block is solved and must be taken.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAddress, keyFromMnemonic, newMnemonic, sha3, toHex } from '../core/index.ts';
import type { Params } from '../core/index.ts';
import { ChainState } from '../node/chain.ts';
import { startApi } from '../node/api.ts';
import type { NetControl } from '../node/api.ts';
import { Clock, extra, grind, regtest } from '../node/testkit.ts';
import { NodeClient } from './node.ts';
import { Records } from './records.ts';
import { startBridge } from './rpc.ts';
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
const params: Params = { ...regtest, targetBlockTime: 60, futureTimeLimit: 180, genesisDifficulty: 20_000n, minDifficulty: 10n, auxSwitchHeight: 2 };

async function call(port: number, method: string, ...p: unknown[]): Promise<{ result: any; error: any }> {
  const res = await raw(port, JSON.stringify({ id: 1, method, params: p }), { authorization: basic() });
  return JSON.parse(res.text);
}

test('template, real node: 300 addresses over 300 s on one tip with transfers arriving, then the first address\'s block is taken', async () => {
  const clock = new Clock();
  const a = mkdtempSync(join(tmpdir(), 'mm_wp5-tpl-'));
  const j = mkdtempSync(join(tmpdir(), 'mm_wp5-tpl-j-'));
  const node = ChainState.open({ params, dataDir: a, now: clock.now });
  const api = await startApi({ chain: node, net, port: 0 });
  const records = new Records(j);
  const bridge = await startBridge({ params, key, records, node: new NodeClient(`http://127.0.0.1:${api.port}`), rpcUser: USER, rpcPassword: PASSWORD, now: () => clock.t * 1000, watchRetryMs: 50 });
  try {
    // The bridge's key earns three blocks, so it can pay. No reward is held back.
    let t = params.genesisTimestamp;
    for (let i = 0; i < 3; i++) {
      clock.t = t += 60;
      const tp = node.buildTemplate(key.address, extra(i));
      assert.equal(node.submitTemplate(tp.templateId, grind(params, tp.header)).status, 'accepted');
    }
    const tip = toHex(node.tip().id);
    const who = (i: number) => encodeAddress(params, sha3(new TextEncoder().encode(`template real ${i}`)));
    const first: { hash: string }[] = [];
    let transfers = 0;
    for (let i = 0; i < 300; i++) {
      clock.t = ++t;
      const blk = await call(bridge.port, 'createauxblock', who(i));
      assert.equal(blk.error, null, `ask ${i}: ${JSON.stringify(blk.error)}`);
      if (i === 0) first.push(blk.result);
      // A new transfer reaches the node's mempool between the asks, every third second.
      if (i % 3 === 1) {
        const paid = await call(bridge.port, 'sendtoaddress', who(1000 + i), 0.001);
        assert.equal(paid.error, null, `transfer ${i}: ${JSON.stringify(paid.error)}`);
        transfers++;
      }
    }
    assert.equal(toHex(node.tip().id), tip, 'one tip all along');
    assert.ok(node.mempool().length > 0, 'the transfers are in the mempool');
    assert.equal(transfers, 100);
    const b = first[0];
    const ok = await call(bridge.port, 'submitauxblock', b.hash, poolProof(params, b.hash, 2n * params.genesisDifficulty));
    assert.equal(ok.error, null, JSON.stringify(ok.error));
    assert.equal(ok.result, true);
    assert.equal(toHex(node.tip().id), b.hash, 'the first address\'s block is the tip');
  } finally {
    await bridge.close();
    await api.close();
    node.close();
    records.close();
    rmSync(a, { recursive: true, force: true });
    rmSync(j, { recursive: true, force: true });
  }
});
