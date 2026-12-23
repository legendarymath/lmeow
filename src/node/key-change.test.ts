// Node review L4: what a node that joins after a checkpoint key change sees.
// The review asked to send the old certificate too. The node rule added for
// M5 forbids that on purpose: a node accepts nothing new from a retired key,
// because it cannot tell a checkpoint signed before the change from one a
// thief signs after it. These tests pin down what happens instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockId, devSecretKeys, keyFromSeed, signCert, signCheckpoint, tagged, toHex } from '../core/index.ts';
import type { Checkpoint, CheckpointKeyCert } from '../core/index.ts';
import { decide } from '../signer/signer.ts';
import type { CheckpointResult } from './api.ts';
import type { ChainState } from './chain.ts';
import { P2P } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, feed, mine, openChain, regtest } from './testkit.ts';

const dev = devSecretKeys(regtest);
const oldKey = dev.checkpoint;
const newKey = keyFromSeed(tagged('key-change-test-second-key', new Uint8Array(1)));
const thirdKey = keyFromSeed(tagged('key-change-test-third-key', new Uint8Array(1)));

function cert(serial: number, key: typeof oldKey, validFrom: number): CheckpointKeyCert {
  return signCert(regtest, dev.master.secretKey, serial, key.publicKey, validFrom);
}

// A checkpoint for the block this chain holds at the height.
function sign(chain: ChainState, height: number, serial: number, key: typeof oldKey): Checkpoint {
  return signCheckpoint(regtest, key.secretKey, serial, height, blockId(chain.headerAt(height)!));
}

function node(chain: ChainState) {
  const lines: string[] = [];
  const results: CheckpointResult[] = [];
  const addCheckpoint = chain.addCheckpoint.bind(chain);
  chain.addCheckpoint = (cp) => {
    const r = addCheckpoint(cp);
    results.push(r);
    return r;
  };
  const p2p = new P2P({ chain, port: 0, retryMs: 100, log: (l) => lines.push(l) });
  return { p2p, lines, results, count: (word: string) => lines.filter((l) => l.startsWith(word)).length };
}

// A node 35 blocks high whose first key signed heights 10 and 20.
function oldNode() {
  const clock = new Clock();
  const chain = openChain(clock);
  mine(chain, clock, addr('miner'), 35);
  assert.equal(chain.addCert(cert(1, oldKey, 0)), 'accepted');
  assert.equal(chain.addCheckpoint(sign(chain, 10, 1, oldKey)), 'accepted');
  assert.equal(chain.addCheckpoint(sign(chain, 20, 1, oldKey)), 'accepted');
  return { clock, chain };
}

test('key change for a later height: a new node refuses the old key, keeps the peer, and is covered by the new key\'s first checkpoint', async () => {
  const { clock, chain: a } = oldNode();
  assert.equal(a.addCert(cert(2, newKey, 30)), 'accepted');
  assert.equal(a.latestCheckpoint()?.height, 20, 'the old node keeps what the first key signed below 30');

  const b = openChain(clock);
  const an = node(a);
  const bn = node(b);
  await an.p2p.start();
  await bn.p2p.start();
  try {
    bn.p2p.connect('127.0.0.1', an.p2p.port);
    await waitFor(() => toHex(b.tip().id) === toHex(a.tip().id), 20_000, 'the new node to sync');
    await waitFor(() => bn.results.length > 0, 2000, 'the new node to hear the old checkpoint');

    assert.equal(b.currentCert()?.serial, 2);
    assert.deepEqual(bn.results, ['rejected'], 'the first key is unknown to the new node');
    assert.equal(b.latestCheckpoint(), undefined, 'no checkpoint until the new key signs');
    assert.equal(bn.count('peer-dropped'), 0, bn.lines.join('\n'));
    assert.equal(bn.p2p.peers().length, 1);
    assert.deepEqual(bn.p2p.bannedAddresses(), []);

    // The signer's own rule: the new key starts at 30, and 35 blocks are enough for it.
    assert.deepEqual(decide(regtest, 20, 30, a.tip().height), { kind: 'sign', height: 30 });
    const cp = sign(a, 30, 2, newKey);
    assert.equal(a.addCheckpoint(cp), 'accepted');
    an.p2p.relayCheckpoint(cp);
    await waitFor(() => b.latestCheckpoint()?.height === 30, 5000, 'the new node to take the new key\'s checkpoint');
    assert.equal(bn.results.at(-1), 'accepted');
    assert.equal(b.alarm(), null);
  } finally {
    await an.p2p.stop();
    await bn.p2p.stop();
    a.close();
    b.close();
  }
});

test('key change for the last signed height: the new key signs that height again, and a new node is covered as soon as it joins', async () => {
  const { clock, chain: a } = oldNode();
  assert.equal(a.addCert(cert(2, newKey, 20)), 'accepted');
  assert.equal(a.latestCheckpoint()?.height, 10, 'the first key\'s checkpoint at 20 is gone');
  // The signer continues above the highest checkpoint the node still holds.
  assert.deepEqual(decide(regtest, 10, 20, a.tip().height), { kind: 'sign', height: 20 });
  assert.equal(a.addCheckpoint(sign(a, 20, 2, newKey)), 'accepted');

  const b = openChain(clock);
  const an = node(a);
  const bn = node(b);
  await an.p2p.start();
  await bn.p2p.start();
  try {
    bn.p2p.connect('127.0.0.1', an.p2p.port);
    await waitFor(() => b.latestCheckpoint()?.height === 20, 5000, 'the new node to take the checkpoint');
    await waitFor(() => toHex(b.tip().id) === toHex(a.tip().id), 20_000, 'the new node to sync');
    assert.equal(toHex(blockId(b.headerAt(20)!)), toHex(blockId(a.headerAt(20)!)));
    assert.equal(b.alarm(), null);
    assert.equal(bn.count('peer-dropped'), 0, bn.lines.join('\n'));
  } finally {
    await an.p2p.stop();
    await bn.p2p.stop();
    a.close();
    b.close();
  }
});

test('LIMIT stolen key: a false checkpoint below the new certificate\'s start height stays on a node that met the thief first, a certificate from height 0 removes it', () => {
  // One clock for all three nodes. The honest chain, 35 blocks.
  const clock = new Clock();
  const honest = openChain(clock);
  const blocks = mine(honest, clock, addr('miner'), 35);

  // The thief's branch: the same first 12 blocks, then 4 of its own.
  const thief = openChain(clock);
  for (const r of feed(thief, blocks.slice(0, 12))) assert.equal(r.status, 'accepted');
  const own = mine(thief, clock, addr('thief'), 4, 7);
  assert.notEqual(toHex(blockId(own[2].header)), toHex(blockId(blocks[14].header)));

  // A new node meets the thief first. The thief still holds the first key.
  const victim = openChain(clock);
  for (const r of feed(victim, [...blocks.slice(0, 12), ...own])) assert.equal(r.status, 'accepted');
  assert.equal(victim.addCert(cert(1, oldKey, 0)), 'accepted');
  assert.equal(victim.addCheckpoint(sign(thief, 15, 1, oldKey)), 'accepted');

  // Then it hears the honest network: the new certificate, valid from 20, and the honest blocks.
  assert.equal(victim.addCert(cert(2, newKey, 20)), 'accepted');
  assert.equal(victim.latestCheckpoint()?.height, 15, 'the false checkpoint is below 20 and stays');
  const refused = feed(victim, blocks.slice(12));
  assert.ok(refused.some((r) => r.status === 'rejected' && r.code === 'checkpoint-conflict'), JSON.stringify(refused.map((r) => r.status)));
  assert.equal(toHex(victim.tip().id), toHex(thief.tip().id), 'the node stays on the thief\'s branch');

  // A certificate valid from 0 leaves no checkpoint of the stolen key behind.
  assert.equal(victim.addCert(cert(3, thirdKey, 0)), 'accepted');
  assert.equal(victim.latestCheckpoint(), undefined);
  feed(victim, blocks.slice(12));
  assert.equal(toHex(victim.tip().id), toHex(honest.tip().id), 'the node follows the honest chain again');
  assert.equal(victim.alarm(), null);

  honest.close();
  thief.close();
  victim.close();
});
