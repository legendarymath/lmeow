// Round 7, D7. The bridge never believes a node that knows less than its own journal: a node
// that says it is syncing, or shows the key at a nonce below the next one after every transfer
// the chain applied, gets no payment signed and nothing journaled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COIN, encodeAddress, serializeTx, sha3, signPayment, toHex } from '../core/index.ts';
import { payoutFee } from '../pool/payout-tx.ts';
import { NodeClient } from './node.ts';
import { startBridge } from './rpc.ts';
import { FakeNode } from './testing/fakeNode.ts';
import { PASSWORD, USER, rig, RpcFault } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';
import { NODE_BEHIND } from './wallet.ts';

let people = 0;
function someone(r: Rig): string {
  return encodeAddress(r.params, sha3(new TextEncoder().encode(`payguard recipient ${++people}`)));
}

async function pointAt(r: Rig, node: FakeNode, log: (l: string) => void): Promise<void> {
  await r.bridge.close();
  r.bridge = await startBridge({
    params: r.params, key: r.key, records: r.records, node: new NodeClient(node.url),
    rpcUser: USER, rpcPassword: PASSWORD, now: () => r.clock.ms, resendEveryMs: 0, authDelayMs: 5, watchRetryMs: 50, log,
    wallet: { log, now: () => r.clock.ms, holdMs: 300, holdStepMs: 50 },
  });
}

async function refused(r: Rig): Promise<void> {
  await assert.rejects(r.rpc('sendtoaddress', someone(r), 1), (e: unknown) => e instanceof RpcFault && e.code === -4 && e.message === `-4: ${NODE_BEHIND}`);
}

test('payguard: the reader\'s D7, a node behind the journal is refused, also after a restart, then the payment is made once at the right nonce', async () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  const r = await rig({ log, wallet: { log, holdMs: 300, holdStepMs: 50 } });
  const behind = new FakeNode(r.params, () => r.clock.ms);
  await behind.start();
  try {
    r.node.fund(r.key.address, 1000n * COIN);
    for (let i = 0; i < 3; i++) await r.rpc('sendtoaddress', someone(r), 1);
    r.node.mine(12);
    await r.bridge.wallet.resend();
    assert.deepEqual(r.records.allPayments().map((p) => [p.nonce, p.status]), [[0, 'done'], [1, 'done'], [2, 'done']]);
    assert.equal(r.records.appliedNonce(), 2);
    assert.equal(r.records.open().length, 0, 'open() sees none of them');
    // A fresh node, still syncing, that shows the key at nonce 0.
    behind.syncing = true;
    await pointAt(r, behind, log);
    await refused(r);
    await assert.rejects(r.rpc('sendmany', '', { [someone(r)]: 1, [someone(r)]: 2 }), (e: unknown) => e instanceof RpcFault && e.code === -4);
    const behindLines = () => lines.filter((l) => l.startsWith('NODE BEHIND THE JOURNAL'));
    assert.equal(behindLines().length, 1, 'once a minute');
    assert.match(behindLines()[0], /nonce 0, .* up to nonce 2, so the next nonce is 3/);
    behind.syncing = false;
    await refused(r);
    r.clock.ms += 60_000;
    await refused(r);
    assert.equal(behindLines().length, 2);
    // A restart in this state is refused the same.
    await pointAt(r, behind, log);
    await refused(r);
    assert.equal(r.records.allPayments().length, 3, 'nothing journaled for a refused call');
    // Back on a node that caught up: refused while it says it is syncing, then paid once, at nonce 3.
    await pointAt(r, r.node, log);
    r.node.syncing = true;
    await refused(r);
    r.node.syncing = false;
    await r.rpc('sendtoaddress', someone(r), 1);
    assert.deepEqual(r.records.allPayments().map((p) => p.nonce), [0, 1, 2, 3]);
    // A node ahead of the journal (another spender used nonce 4) keeps its old answer: paid above it.
    r.node.mine(1);
    const fee = payoutFee(r.params, r.key, 2);
    const other = signPayment(r.params, r.key, { height: r.node.tip().block.header.height + 1, keyKnown: true }, { nonce: 4, to: sha3(new TextEncoder().encode('other')), amount: COIN, fee });
    assert.ok(r.node.addTx(other).ok, toHex(serializeTx(other, true)).slice(0, 8));
    r.node.mine(1);
    await r.rpc('sendtoaddress', someone(r), 1);
    assert.deepEqual(r.records.allPayments().map((p) => p.nonce), [0, 1, 2, 3, 5]);
  } finally {
    await r.close();
    await behind.stop();
  }
});

test('payguard: a transfer seen in a block counts as applied before it is done', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, 1000n * COIN);
    await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(r.records.appliedNonce(), null);
    r.node.mine(1);
    await r.bridge.wallet.resend();
    assert.equal(r.records.appliedNonce(), 0, 'seen mined');
    assert.equal(r.records.allPayments()[0].status, 'sent');
  } finally {
    await r.close();
  }
});

test('payguard: a payment is held while the node syncs and goes on normally once it caught up, with no line', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l), wallet: { log: (l) => lines.push(l), holdMs: 5000, holdStepMs: 50 } });
  try {
    r.node.fund(r.key.address, 1000n * COIN);
    r.node.syncing = true;
    const started = Date.now();
    setTimeout(() => {
      r.node.syncing = false;
    }, 400);
    const txid = await r.rpc('sendmany', '', { [someone(r)]: 1, [someone(r)]: 2 });
    assert.ok(Date.now() - started >= 350, 'held');
    assert.equal(typeof txid, 'string');
    assert.equal(r.records.allPayments().length, 2);
    assert.equal(lines.filter((l) => l.startsWith('NODE BEHIND')).length, 0);
  } finally {
    await r.close();
  }
});
