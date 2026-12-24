// Round 8. The list calls ask the node about at most OPEN_ENTRY_READS open transfers, and
// listsinceblock says when it left older rewards out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COIN, encodeAddress, sha3 } from '../core/index.ts';
import { OPEN_ENTRY_READS } from './rpc.ts';
import { rig } from './testing/harness.ts';

test('lists: 100 open transfers cost at most 64 reads of the node per call, and all 100 are listed', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, 1000n * COIN);
    r.node.failPaths.set('POST /tx', { status: 503, body: { error: 'full', code: 'mempool-full' } });
    for (let i = 0; i < 100; i++) await r.rpc('sendtoaddress', encodeAddress(r.params, sha3(new TextEncoder().encode(`lists ${i}`))), 0.01);
    for (const call of [['listtransactions', '*', 200], ['listsinceblock']] as const) {
      const before = r.node.seen.length;
      const out = (await r.rpc(call[0], ...call.slice(1))) as unknown;
      const reads = r.node.seen.slice(before).filter((x) => x.startsWith('GET /tx/')).length;
      assert.ok(reads <= OPEN_ENTRY_READS, `${call[0]}: ${reads} reads`);
      const txs = (Array.isArray(out) ? out : (out as { transactions: unknown[] }).transactions) as { category: string }[];
      assert.equal(txs.filter((t) => t.category === 'send').length, 100, call[0]);
    }
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});
