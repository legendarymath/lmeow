import test from 'node:test';
import assert from 'node:assert/strict';
import { getParams, HEADER_BYTES } from './params.ts';
import { blockId, headerToJson, parseBlock, parseHeader, serializeBlock, serializeHeader, targetFromDifficulty } from './block.ts';
import { genesisBlock, devSecretKeys } from './genesis.ts';
import { walletKeyFromSeed } from './keys.ts';
import { signBackupRelease, signReserveRelease, signTransfer, txId } from './tx.ts';
import { merkleRoot } from './hash.ts';
import { equal, toHex } from './bytes.ts';
import type { BlockHeader } from './types.ts';

const params = getParams('regtest');

function sampleHeader(): BlockHeader {
  return {
    version: 1,
    height: 123_456,
    prevId: new Uint8Array(32).fill(1),
    txRoot: new Uint8Array(32).fill(2),
    timestamp: 1_797_552_123,
    difficulty: (1n << 100n) + 7n,
    miner: new Uint8Array(32).fill(3),
    extra: new Uint8Array(32).fill(4),
    nonce: (1n << 63n) + 5n,
  };
}

test('header round trip is exactly 172 bytes', () => {
  const h = sampleHeader();
  const bytes = serializeHeader(h);
  assert.equal(bytes.length, HEADER_BYTES);
  assert.equal(HEADER_BYTES, 172);
  assert.deepEqual(parseHeader(bytes), h);
  assert.ok(equal(serializeHeader(parseHeader(bytes)), bytes));
  assert.throws(() => parseHeader(bytes.subarray(0, 171)));
  assert.throws(() => parseHeader(new Uint8Array(173)));
});

test('block round trip with an everyday transfer, a release and a backup release', () => {
  const alice = walletKeyFromSeed(new Uint8Array(32).fill(9));
  const { reserve } = devSecretKeys(params);
  const transfer = signTransfer(params, alice, {
    nonce: 3,
    to: new Uint8Array(32).fill(7),
    amount: 12_345n,
    fee: 1_000_000n,
    memo: new TextEncoder().encode('for the cat'),
  });
  const release = signReserveRelease(params, reserve, {
    nonce: 0,
    to: alice.address,
    amount: 2_000_000n * 50n,
    burnId: new Uint8Array(64).fill(0xab),
    burnTickets: 2_000_000n,
  });
  // One backup signature (about 3 s) so the block format is checked with a 16,224 byte signature inside.
  const backupRelease = signBackupRelease(params, reserve, {
    nonce: 1,
    to: alice.address,
    amount: 1_000n * 50n,
    burnId: new Uint8Array(64).fill(0xac),
    burnTickets: 1_000n,
  });
  const txs = [transfer, release, backupRelease];
  const header = { ...sampleHeader(), txRoot: merkleRoot(txs.map(txId)) };
  const block = { header, txs };
  const bytes = serializeBlock(block);
  const back = parseBlock(bytes);
  assert.deepEqual(back, block);
  assert.ok(equal(serializeBlock(back), bytes));
  assert.throws(() => parseBlock(bytes.subarray(0, bytes.length - 1)));
  const extra = new Uint8Array(bytes.length + 1);
  extra.set(bytes);
  assert.throws(() => parseBlock(extra));
});

test('target and json', () => {
  assert.equal(targetFromDifficulty(1n), (1n << 256n) - 1n);
  assert.equal(targetFromDifficulty(2n), ((1n << 256n) - 1n) / 2n);
  assert.throws(() => targetFromDifficulty(0n));
  const g = genesisBlock(params);
  const j = headerToJson(g.header);
  assert.equal(j.id, toHex(blockId(g.header)));
  assert.equal(j.difficulty, '20000');
  assert.equal(j.nonce, '0');
});
