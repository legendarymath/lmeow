// Round 7, D6. A known payout address never gets a new block within one tip because of a cap,
// and a block handed out on the current tip is never pushed out by the count of blocks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeAddress, fromHex, keyFromMnemonic, newMnemonic, signPayment, toHex } from '../core/index.ts';
import { buildAuxProof } from '../core/testing/auxbuild.ts';
import { MAX_CACHED_ADDRESSES, PAYOUT_ADDRESS_LIMIT } from './auxblocks.ts';
import { rig, RpcFault } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';

// A payout address per number, without a key: the bridge only reads the hash.
function address(r: Rig, n: number): string {
  const h = new Uint8Array(32);
  new DataView(h.buffer).setUint32(0, n + 1);
  h[31] = 7;
  return encodeAddress(r.params, h);
}

function proofFor(r: Rig, hash: string): string {
  return toHex(buildAuxProof(r.params, fromHex(hash), r.node.difficulty, {}));
}

// Calls the addresses in turn, as pool rigs do, `calls` times in all. Returns the first block
// handed out and how many templates the node built meanwhile.
async function inTurn(r: Rig, n: number, calls: number): Promise<{ first: string; built: number }> {
  const before = r.node.templates.size;
  let first = '';
  const seen = new Map<string, string>();
  for (let i = 0; i < calls; i++) {
    const a = address(r, i % n);
    const b = await r.rpcNow('createauxblock', a);
    if (i === 0) first = b.hash;
    const had = seen.get(a);
    if (had !== undefined) assert.equal(b.hash, had, `address ${i % n} got a new block on the same tip`);
    seen.set(a, b.hash);
  }
  return { first, built: r.node.templates.size - before };
}

for (const [n, calls] of [[64, 1089], [65, 1089], [1000, 2000]] as const) {
  test(`cache cap: ${n} payout addresses called in turn ${calls} times build ${n} templates, and the first block is still taken`, async () => {
    const r = await rig();
    try {
      const { first, built } = await inTurn(r, n, calls);
      assert.equal(built, n);
      const s = r.bridge.cache.size();
      assert.equal(s.addresses, n);
      assert.equal(s.tipBlocks, n);
      assert.equal(await r.rpcNow('submitauxblock', first, proofFor(r, first)), true);
      assert.equal(r.node.tip().id, first);
    } finally {
      await r.close();
    }
  });
}

test('cache cap: at the cap of 4,096 addresses a new one is refused with one line a minute, and every block handed out stays', async () => {
  assert.equal(MAX_CACHED_ADDRESSES, 4096);
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    const { first } = await inTurn(r, MAX_CACHED_ADDRESSES, MAX_CACHED_ADDRESSES);
    const limit = () => lines.filter((l) => l.startsWith('PAYOUT ADDRESS LIMIT')).length;
    for (let i = 0; i < 3; i++) {
      await assert.rejects(r.rpcNow('createauxblock', address(r, MAX_CACHED_ADDRESSES + i)), (e: unknown) => e instanceof RpcFault && e.code === -1 && e.message === `-1: ${PAYOUT_ADDRESS_LIMIT}`);
    }
    assert.equal(limit(), 1, 'once a minute');
    r.clock.ms += 60_000;
    await assert.rejects(r.rpcNow('createauxblock', address(r, MAX_CACHED_ADDRESSES + 9)), (e: unknown) => e instanceof RpcFault);
    assert.equal(limit(), 2);
    // A known address still gets its block.
    const again = await r.rpcNow('createauxblock', address(r, 5));
    assert.equal(r.bridge.cache.size().tipBlocks, MAX_CACHED_ADDRESSES);
    assert.equal(await r.rpcNow('submitauxblock', first, proofFor(r, first)), true);
    // A new tip frees the cap.
    assert.ok((await r.rpcNow('createauxblock', address(r, MAX_CACHED_ADDRESSES + 20))).hash);
    assert.notEqual(again.hash, first);
  } finally {
    await r.close();
  }
});

function mempoolTx(r: Rig): void {
  const k = keyFromMnemonic(newMnemonic());
  r.node.fund(k.address, 10n ** 12n);
  const tx = signPayment(r.params, k, { height: 1, keyKnown: false }, { nonce: 0, to: k.address, amount: 1n, fee: 10n ** 9n });
  assert.ok(r.node.addTx(tx).ok);
}

test('cache cap: the byte cap of the current tip refuses a new address and keeps the block handed out', async () => {
  const r = await rig({ cache: { maxTipBytes: 1 } });
  try {
    const first = await r.rpcNow('createauxblock', address(r, 0));
    await assert.rejects(r.rpcNow('createauxblock', address(r, 1)), (e: unknown) => e instanceof RpcFault && e.code === -1);
    assert.equal((await r.rpcNow('createauxblock', address(r, 0))).hash, first.hash);
    assert.equal(await r.rpcNow('submitauxblock', first.hash, proofFor(r, first.hash)), true);
  } finally {
    await r.close();
  }
});

test('cache cap: at the block cap of the current tip a known address keeps its block over a mempool rebuild, and a new address is refused', async () => {
  const r = await rig({ cache: { maxTipBlocks: 3 } });
  try {
    const { first } = await inTurn(r, 3, 3);
    // A mempool change and 61 s: below the cap this would build a new block for address 0.
    mempoolTx(r);
    r.clock.ms += 61_000;
    const kept = await r.rpcNow('createauxblock', address(r, 0));
    assert.equal(kept.hash, first);
    await assert.rejects(r.rpcNow('createauxblock', address(r, 3)), (e: unknown) => e instanceof RpcFault && e.code === -1);
    assert.equal(await r.rpcNow('submitauxblock', first, proofFor(r, first)), true);
  } finally {
    await r.close();
  }
});
