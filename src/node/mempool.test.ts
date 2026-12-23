import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COIN,
  devSecretKeys,
  genesisState,
  getParams,
  isRelease,
  walletKeyFromSeed,
  minFeeForTx,
  signKnownKeyTransfer,
  signReserveRelease,
  signTransfer,
  toHex,
  txId,
} from '../core/index.ts';
import type { Account, Bytes, StateReader, Tx } from '../core/index.ts';
import { MEMPOOL_MAX_BYTES, MEMPOOL_MAX_TXS, Mempool } from './mempool.ts';

const params = getParams('regtest');
const { reserve } = devSecretKeys(params);
const alice = walletKeyFromSeed(new Uint8Array(32).fill(1));
const bobAddr = walletKeyFromSeed(new Uint8Array(32).fill(2)).address;

function state(): StateReader {
  const g = genesisState(params);
  const accounts = new Map<string, Account>(g.accounts);
  accounts.set(toHex(alice.address), { balance: 100n * COIN, nonce: 0 });
  const keys = new Map<string, Bytes>([[toHex(alice.address), alice.publicKey]]);
  return {
    getAccount: (a) => accounts.get(toHex(a)),
    hasBurn: () => false,
    getPubKey: (a) => keys.get(toHex(a)),
  };
}

function burnId(n: number): Bytes {
  const b = new Uint8Array(64);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

function add(pool: Mempool, tx: Tx, s: StateReader): void {
  const r = pool.add(tx, txId(tx), s, 1);
  assert.equal(r.status, 'accepted', JSON.stringify(r));
}

test('a template at the release limit still takes type 2 transfers', () => {
  const s = state();
  const pool = new Mempool(params);
  const t2s: Tx[] = [];
  for (let nonce = 0; nonce < 2; nonce++) {
    const probe = signKnownKeyTransfer(params, alice, { nonce, to: bobAddr, amount: COIN, fee: 0n });
    const t = signKnownKeyTransfer(params, alice, { nonce, to: bobAddr, amount: COIN, fee: minFeeForTx(params, probe) });
    add(pool, t, s);
    t2s.push(t);
  }
  for (let i = 0; i < 2; i++) {
    add(pool, signReserveRelease(params, reserve, { nonce: i, to: bobAddr, amount: 50_000n, burnId: burnId(i + 1), burnTickets: 1000n }), s);
  }

  for (const maxReleases of [0, 1]) {
    const picked = pool.select(1_000_000, maxReleases, 1);
    assert.equal(picked.filter(isRelease).length, maxReleases);
    assert.deepEqual(picked.filter((t) => t.type === 2).map((t) => toHex(txId(t))), t2s.map((t) => toHex(txId(t))));
  }
});

test('the pool has a byte limit beside its count limit, and a large entry pushes out enough cheap ones', () => {
  assert.equal(MEMPOOL_MAX_BYTES, MEMPOOL_MAX_TXS * 5355);
  const bob = walletKeyFromSeed(new Uint8Array(32).fill(3));
  const base = state();
  const s: StateReader = {
    getAccount: (a) => (toHex(a) === toHex(bob.address) ? { balance: 100n * COIN, nonce: 0 } : base.getAccount(a)),
    hasBurn: () => false,
    getPubKey: base.getPubKey,
  };
  // Room for three type 2 transfers (3,403 bytes each) but not for a type 0 (5,355 bytes) beside them.
  const limit = 12_000;
  const pool = new Mempool(params, 100, limit);
  const cheap: Tx[] = [];
  for (let nonce = 0; nonce < 3; nonce++) {
    const probe = signKnownKeyTransfer(params, alice, { nonce, to: bobAddr, amount: COIN, fee: 0n });
    const t = signKnownKeyTransfer(params, alice, { nonce, to: bobAddr, amount: COIN, fee: minFeeForTx(params, probe) });
    add(pool, t, s);
    cheap.push(t);
  }
  assert.equal(pool.bytes, 3 * 3403);

  // Paying only the minimum per byte, the type 0 does not beat the cheap entries and is refused.
  const draft = { nonce: 0, to: alice.address, amount: COIN, fee: 0n };
  const min = minFeeForTx(params, signTransfer(params, bob, draft));
  const plain = signTransfer(params, bob, { ...draft, fee: min });
  const refused = pool.add(plain, txId(plain), s, 1);
  assert.equal(refused.status === 'rejected' && refused.code, 'mempool-full');

  // Paying more, it pushes out the two newest cheap entries, the fewest that make room.
  const rich = signTransfer(params, bob, { ...draft, fee: 10n * min });
  add(pool, rich, s);
  assert.equal(pool.size, 2);
  assert.ok(pool.bytes <= limit);
  assert.deepEqual(pool.all().map((t) => toHex(txId(t))).sort(), [cheap[0], rich].map((t) => toHex(txId(t))).sort());

  // A rebuild keeps the pool under the byte limit too.
  const small = new Mempool(params, 100, 2 * 3403);
  small.rebuild(s, cheap, 1);
  assert.equal(small.size, 2);
});
