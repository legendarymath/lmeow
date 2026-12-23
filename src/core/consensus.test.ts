import test from 'node:test';
import assert from 'node:assert/strict';
import { COIN, getParams } from './params.ts';
import { validateBlockBody, validateHeader } from './consensus.ts';
import { applyBlock } from './state.ts';
import { blockId, parseBlock, serializeBlock, serializeHeader } from './block.ts';
import { nextDifficulty } from './difficulty.ts';
import { powHash, powMeetsTarget } from './pow.ts';
import { minedSupplyAt } from './reward.ts';
import { devSecretKeys, genesisBlock, genesisState } from './genesis.ts';
import { walletKeyFromSeed } from './keys.ts';
import { serializeTx, signReserveRelease, signTransfer, txId } from './tx.ts';
import { merkleRoot } from './hash.ts';
import { toHex } from './bytes.ts';
import { ConsensusError } from './errors.ts';
import type { Account, BackupTransferTx, Block, BlockHeader, Bytes, KnownKeyTransferTx, StateDelta, StateReader, Tx } from './types.ts';

const params = getParams('regtest');
const T = params.targetBlockTime;

class MemState implements StateReader {
  accounts = new Map<string, Account>();
  burns = new Set<string>();
  keys = new Map<string, Bytes>();
  getAccount(a: Bytes) {
    return this.accounts.get(toHex(a));
  }
  hasBurn(b: Bytes) {
    return this.burns.has(toHex(b));
  }
  getPubKey(a: Bytes) {
    return this.keys.get(toHex(a));
  }
  commit(d: StateDelta) {
    for (const [k, v] of d.accounts) this.accounts.set(k, v);
    for (const b of d.burns) this.burns.add(b);
    for (const [k, v] of d.keys) this.keys.set(k, v);
  }
  total(): bigint {
    let sum = 0n;
    for (const a of this.accounts.values()) sum += a.balance;
    return sum;
  }
}

function mine(header: BlockHeader): BlockHeader {
  const h = { ...header };
  while (!powMeetsTarget(powHash(params, h), h.difficulty)) h.nonce++;
  return h;
}

function nextBlock(chain: BlockHeader[], txs: Tx[], miner: Bytes, gap = T): Block {
  const prev = chain[chain.length - 1];
  const prevHeaders = chain.slice(-91);
  const header = mine({
    version: 1,
    height: prev.height + 1,
    prevId: blockId(prev),
    txRoot: merkleRoot(txs.map(txId)),
    timestamp: prev.timestamp + gap,
    difficulty: nextDifficulty(params, prevHeaders),
    miner,
    extra: new Uint8Array(32),
    nonce: 0n,
  });
  return { header, txs };
}

function rejects(code: string, fn: () => unknown) {
  assert.throws(fn, (e: unknown) => e instanceof ConsensusError && e.code === code, `expected ${code}`);
}

const { reserve } = devSecretKeys(params);
const alice = walletKeyFromSeed(new Uint8Array(32).fill(1));
const aliceAddr = alice.address;
const bobAddr = walletKeyFromSeed(new Uint8Array(32).fill(2)).address;
const minerAddr = new Uint8Array(32).fill(0x77);

test('genesis block', () => {
  const g = genesisBlock(params);
  assert.equal(g.header.height, 0);
  assert.equal(g.txs.length, 0);
  assert.equal(serializeHeader(g.header).length, 172);
  const s = genesisState(params);
  assert.equal(s.accounts.size, 1);
  assert.equal([...s.accounts.values()][0].balance, params.premine);
});

test('a mined regtest chain of 30 blocks validates end to end and conserves supply', () => {
  const chain: BlockHeader[] = [genesisBlock(params).header];
  const state = new MemState();
  state.commit(genesisState(params));
  assert.equal(state.total(), params.premine);

  let reserveNonce = 0;
  let aliceNonce = 0;
  for (let h = 1; h <= 30; h++) {
    const txs: Tx[] = [];
    if (h % 5 === 1) {
      txs.push(
        signReserveRelease(params, reserve, {
          nonce: reserveNonce++,
          to: aliceAddr,
          amount: 2_000_000n * 50n,
          burnId: new Uint8Array(64).fill(h),
          burnTickets: 2_000_000n,
        }),
      );
    }
    if (h % 5 === 3) {
      txs.push(signTransfer(params, alice, { nonce: aliceNonce++, to: bobAddr, amount: COIN / 4n, fee: COIN / 100n }));
    }
    // Every third block is a little fast or slow so difficulty moves.
    const gap = h % 3 === 0 ? 1 : h % 3 === 1 ? T + 1 : T;
    const block = parseBlock(serializeBlock(nextBlock(chain, txs, minerAddr, gap)));

    validateHeader(params, block.header, { prevHeaders: chain.slice(-91), now: block.header.timestamp });
    validateBlockBody(params, block);
    const delta = applyBlock(params, block, state);
    state.commit(delta);
    chain.push(block.header);

    assert.equal(state.total(), params.premine + minedSupplyAt(params, h), `conservation at height ${h}`);
  }
  assert.equal(state.getAccount(bobAddr)?.balance, 6n * (COIN / 4n));
  assert.equal(state.getAccount(aliceAddr)?.nonce, 6);
  assert.equal(state.burns.size, 6);
});

test('header rules reject bad headers', () => {
  const g = genesisBlock(params).header;
  const chain = [g];
  const good = nextBlock(chain, [], minerAddr).header;
  const ctx = { prevHeaders: chain, now: good.timestamp };
  validateHeader(params, good, ctx);

  const remine = (change: Partial<BlockHeader>) => mine({ ...good, ...change, nonce: 0n });
  rejects('bad-version', () => validateHeader(params, remine({ version: 2 }), ctx));
  rejects('bad-height', () => validateHeader(params, remine({ height: 2 }), ctx));
  rejects('bad-prev', () => validateHeader(params, remine({ prevId: new Uint8Array(32) }), ctx));
  rejects('time-too-old', () => validateHeader(params, remine({ timestamp: g.timestamp }), ctx));
  rejects('time-too-new', () => validateHeader(params, good, { ...ctx, now: good.timestamp - T - params.futureTimeLimit }));
  rejects('bad-difficulty', () => validateHeader(params, remine({ difficulty: good.difficulty + 1n }), ctx));
  let bad = { ...good };
  while (powMeetsTarget(powHash(params, bad), bad.difficulty)) bad = { ...bad, nonce: bad.nonce + 1n };
  rejects('bad-pow', () => validateHeader(params, bad, ctx));
  rejects('no-parent', () => validateHeader(params, good, { prevHeaders: [], now: good.timestamp }));
  rejects('time-over-u32', () => validateHeader(params, { ...good, timestamp: 2 ** 32 }, { ...ctx, now: 2 ** 32 }));
  rejects('nonce-over-u32', () => validateHeader(params, { ...good, nonce: 1n << 32n }, ctx));
  validateHeader(params, mine({ ...good, nonce: 0xfff0_0000n }), ctx);
});

test('body rules reject a wrong txRoot and duplicates', () => {
  const t = signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: 1n, fee: 0n });
  const chain = [genesisBlock(params).header];
  const b = nextBlock(chain, [t], minerAddr);
  validateBlockBody(params, b);
  rejects('bad-txroot', () => validateBlockBody(params, { ...b, txs: [] }));
  const dup = { header: { ...b.header, txRoot: merkleRoot([txId(t), txId(t)]) }, txs: [t, t] };
  rejects('duplicate-tx', () => validateBlockBody(params, dup));
});

test('a body of exactly 4,000,000 bytes passes the size rule and one byte more fails', () => {
  assert.equal(params.maxBlockBodyBytes, 4_000_000);
  const from = aliceAddr;
  const txs: Tx[] = Array.from({ length: 1175 }, (_, i) => ({
    version: 1 as const,
    type: 2 as const,
    nonce: i,
    from,
    to: bobAddr,
    amount: 1n,
    fee: 0n,
    memo: new Uint8Array(i < 18 ? 80 : i === 18 ? 31 : 0),
    signature: new Uint8Array(3309),
  }));
  const bodyOf = (list: Tx[]) => 4 + list.reduce((n, t) => n + serializeTx(t).length, 0);
  const withRoot = (list: Tx[]): Block => ({
    header: { ...genesisBlock(params).header, height: 1, txRoot: merkleRoot(list.map(txId)) },
    txs: list,
  });
  assert.equal(bodyOf(txs), 4_000_000);
  validateBlockBody(params, withRoot(txs));
  const over = [...txs];
  over[18] = { ...(over[18] as KnownKeyTransferTx), memo: new Uint8Array(32) };
  assert.equal(bodyOf(over), 4_000_001);
  rejects('body-too-large', () => validateBlockBody(params, withRoot(over)));
});

// RULES_FORMAT.md F9: in the backup era the smallest transaction is a type 3
// with an empty memo, 16366 bytes. floor((4,000,000 - 4) / 16366) = 244, so a
// block holds at most 244 backup signature checks.
test('a body holds at most 244 backup transfers', () => {
  const tx = (i: number, memo: number): BackupTransferTx => ({
    version: 1,
    type: 3,
    nonce: i,
    fromKeyHash: new Uint8Array(32).fill(1),
    fromBackupPubKey: new Uint8Array(48).fill(2),
    to: bobAddr,
    amount: 1n,
    fee: 0n,
    memo: new Uint8Array(memo),
    signature: new Uint8Array(16_224),
  });
  const bodyOf = (list: Tx[]) => 4 + list.reduce((n, t) => n + serializeTx(t).length, 0);
  const withRoot = (list: Tx[]): Block => ({
    header: { ...genesisBlock(params).header, height: 1, txRoot: merkleRoot(list.map(txId)) },
    txs: list,
  });
  assert.equal(Math.floor((params.maxBlockBodyBytes - 4) / 16366), 244);
  const most = Array.from({ length: 244 }, (_, i) => tx(i, 0));
  assert.equal(bodyOf(most), 4 + 244 * 16366);
  validateBlockBody(params, withRoot(most));
  rejects('body-too-large', () => validateBlockBody(params, withRoot([...most, tx(244, 0)])));
});
