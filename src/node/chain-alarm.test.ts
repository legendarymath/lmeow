// Spec section 6 rules 2 and 3, revised 2026-12-19: a checkpoint naming a block
// the node cannot follow raises the alarm, and clearing the alarm makes the
// node choose its best chain again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { blockId, devSecretKeys, signCert, signCheckpoint, signTransfer, toHex } from '../core/index.ts';
import type { Block, BlockHeader, Bytes } from '../core/index.ts';
import { ChainState } from './chain.ts';
import { Clock, STEP, addr, feed, forgeBlock, mine, openChain, regtest, tempDir, testKey } from './testkit.ts';

const dev = devSecretKeys(regtest);
const cert = signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0);
const sign = (height: number, id: Bytes) => signCheckpoint(regtest, dev.checkpoint.secretKey, 1, height, id);

function headersTo(chain: ChainState, height: number): BlockHeader[] {
  const out: BlockHeader[] = [];
  for (let h = 0; h <= height; h++) out.push(chain.headerAt(h)!);
  return out;
}

function invalidNamedSetup(dir: string) {
  const clock = new Clock();
  const node = openChain(clock, regtest, dir);
  assert.equal(node.addCert(cert), 'accepted');
  mine(node, clock, addr('minerA'), 20, 1);
  return { clock, node };
}

test('a checkpoint naming a block already found invalid raises the alarm and the tip stays', () => {
  const tmp = tempDir();
  try {
    const { clock, node } = invalidNamedSetup(tmp.dir);
    // A side branch from 16 whose first block spends from an empty key.
    const ctx = headersTo(node, 16);
    const empty = signTransfer(regtest, testKey('empty'), { nonce: 0, to: addr('x'), amount: 1n, fee: 10_000_000n });
    const side: Block[] = [];
    for (let i = 0; i < 5; i++) {
      clock.t += STEP;
      const b = forgeBlock(regtest, ctx.slice(-91), addr('attacker'), i === 0 ? [empty] : [], clock.t);
      side.push(b);
      ctx.push(b.header);
    }
    feed(node, side);
    const bad = side[0];
    const answer = node.acceptBlock(bad);
    assert.equal(answer.status === 'rejected' && answer.code, 'invalid-block');

    const tipBefore = toHex(node.tip().id);
    const alarms: unknown[] = [];
    node.on('alarm', (e) => alarms.push(e));
    assert.equal(node.addCheckpoint(sign(17, blockId(bad.header))), 'alarm');
    assert.equal(toHex(node.tip().id), tipBefore);
    assert.equal(node.alarmHeight(), 17);
    assert.match(node.alarm()!, /height 17 names a block this node found invalid/);
    assert.equal(alarms.length, 1);
    node.close();

    const again = openChain(clock, regtest, tmp.dir);
    assert.equal(again.alarmHeight(), 17, 'the alarm is stored with that height');
    assert.equal(toHex(again.tip().id), tipBefore);
    again.close();
  } finally {
    tmp.remove();
  }
});

test('a checkpoint naming a block stored at another height raises the alarm and the tip stays', () => {
  const tmp = tempDir();
  try {
    const { clock, node } = invalidNamedSetup(tmp.dir);
    const tipBefore = toHex(node.tip().id);
    const own15 = blockId(node.headerAt(15)!);
    assert.equal(node.addCheckpoint(sign(17, own15)), 'alarm');
    assert.equal(toHex(node.tip().id), tipBefore);
    assert.equal(node.alarmHeight(), 17);
    assert.match(node.alarm()!, /height 17 names a block this node holds at height 15/);
    node.close();

    const again = openChain(clock, regtest, tmp.dir);
    assert.equal(again.alarmHeight(), 17, 'the alarm is stored with that height');
    assert.equal(toHex(again.tip().id), tipBefore);
    again.close();
  } finally {
    tmp.remove();
  }
});

test('clearing the alarm makes the node choose again: it moves to the heavier fork refused under the alarm', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const b = openChain(clock);
  assert.equal(a.addCert(cert), 'accepted');
  feed(b, mine(a, clock, addr('minerA'), 15, 1));
  mine(a, clock, addr('minerA'), 15, 2);
  const bBlocks = mine(b, clock, addr('minerB'), 40, 3);
  // The step back from 30 to 15 is refused, alarm at 16.
  assert.equal(a.addCheckpoint(sign(16, blockId(bBlocks[0].header))), 'alarm');
  assert.equal(a.alarmHeight(), 16);
  feed(a, bBlocks);
  assert.equal(a.tip().height, 30);

  a.clearAlarm();
  assert.equal(a.alarm(), null);
  assert.equal(toHex(a.tip().id), toHex(b.tip().id), 'on the heavier fork without another block');
  assert.equal(a.tip().height, 55);
  assert.equal(a.highWater(), 55);
  a.close();
  b.close();
});

test('clearing the alarm when no heavier valid fork exists changes nothing', () => {
  const clock = new Clock();
  const a = openChain(clock);
  const b = openChain(clock);
  assert.equal(a.addCert(cert), 'accepted');
  feed(b, mine(a, clock, addr('minerA'), 5, 1));
  mine(a, clock, addr('minerA'), 11, 1);
  feed(a, mine(b, clock, addr('minerB'), 3, 2));
  const tipBefore = toHex(a.tip().id);
  const highBefore = a.highWater();
  const reorgs: unknown[] = [];
  a.on('reorg', (e) => reorgs.push(e));
  assert.equal(a.addCheckpoint(sign(5, randomBytes(32))), 'alarm');
  a.clearAlarm();
  assert.equal(a.alarm(), null);
  assert.equal(toHex(a.tip().id), tipBefore);
  assert.equal(a.highWater(), highBefore);
  assert.equal(reorgs.length, 0);
  a.close();
  b.close();
});
