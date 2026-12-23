import test from 'node:test';
import assert from 'node:assert/strict';
import { COIN, getParams } from './params.ts';
import { applyBlock, checkTxAgainstState, checkTxEra, checkTxStateless } from './state.ts';
import { devSecretKeys, founderKeys, genesisState } from './genesis.ts';
import { backupSign, sign, walletKeyFromSeed } from './keys.ts';
import { backupKeyHash, everydayKeyHash } from './address.ts';
import {
  signBackupRelease, signBackupTransfer, signKnownKeyTransfer, signReserveRelease, signTransfer, txSender, txSigningHash, verifyTxSignature,
} from './tx.ts';
import { blockSubsidy } from './reward.ts';
import { equal, toHex } from './bytes.ts';
import { ConsensusError } from './errors.ts';
import type { Account, Block, Bytes, StateDelta, StateReader, Tx } from './types.ts';

const params = getParams('regtest');
const { reserve } = devSecretKeys(params);
const reserveAddr = founderKeys(params).reserveAddress;
// Wallet keys take about 0.35 s each, so they are made once here.
const alice = walletKeyFromSeed(new Uint8Array(32).fill(1));
const bob = walletKeyFromSeed(new Uint8Array(32).fill(2));
const aliceAddr = alice.address;
const bobAddr = bob.address;
const minerAddr = new Uint8Array(32).fill(0x77);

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
}

function freshState(): MemState {
  const s = new MemState();
  s.commit(genesisState(params));
  s.accounts.set(toHex(aliceAddr), { balance: 100n * COIN, nonce: 0 });
  return s;
}

function block(height: number, txs: Tx[], miner: Bytes = minerAddr): Block {
  return {
    header: {
      version: 1,
      height,
      prevId: new Uint8Array(32),
      txRoot: new Uint8Array(32),
      timestamp: 0,
      difficulty: 1n,
      miner,
      extra: new Uint8Array(32),
      nonce: 0n,
    },
    txs,
  };
}

function burnId(n: number): Bytes {
  const b = new Uint8Array(64);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

function release(nonce: number, tickets: bigint, id: Bytes, amount = tickets * 50n): Tx {
  return signReserveRelease(params, reserve, { nonce, to: bobAddr, amount, burnId: id, burnTickets: tickets });
}

function rejects(code: string, fn: () => unknown) {
  assert.throws(fn, (e: unknown) => e instanceof ConsensusError && e.code === code, `expected ${code}`);
}

test('a valid transfer and release move coins and pay the miner', () => {
  const s = freshState();
  const t = signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: 10n * COIN, fee: COIN / 100n });
  const r = release(0, 2_000_000n, burnId(1));
  const d = applyBlock(params, block(5, [t, r]), s);
  assert.equal(d.subsidy, blockSubsidy(params, 5));
  assert.equal(d.fees, COIN / 100n);
  assert.equal(d.released, 100_000_000n);
  assert.deepEqual(d.burns, [toHex(burnId(1))]);
  assert.deepEqual([...d.accounts.keys()].sort(), [aliceAddr, bobAddr, minerAddr, reserveAddr].map(toHex).sort());
  assert.deepEqual(d.accounts.get(toHex(aliceAddr)), { balance: 90n * COIN - COIN / 100n, nonce: 1 });
  assert.deepEqual(d.accounts.get(toHex(bobAddr)), { balance: 10n * COIN + 100_000_000n, nonce: 0 });
  assert.deepEqual(d.accounts.get(toHex(minerAddr)), { balance: d.subsidy + d.fees, nonce: 0 });
  assert.deepEqual(d.accounts.get(toHex(reserveAddr)), { balance: params.premine - 100_000_000n, nonce: 1 });
  assert.equal(s.getAccount(aliceAddr)?.nonce, 0, 'input state is untouched');
});

test('bad nonce', () => {
  const t = signTransfer(params, alice, { nonce: 1, to: bobAddr, amount: COIN, fee: 0n });
  rejects('bad-nonce', () => applyBlock(params, block(5, [t]), freshState()));
  rejects('bad-nonce', () => checkTxAgainstState(params, t, freshState(), 5));
});

test('overspend', () => {
  const t = signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: 100n * COIN, fee: 1n });
  rejects('insufficient-balance', () => applyBlock(params, block(5, [t]), freshState()));
  const a = signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: 60n * COIN, fee: 0n });
  const b = signTransfer(params, alice, { nonce: 1, to: bobAddr, amount: 60n * COIN, fee: 0n });
  rejects('insufficient-balance', () => applyBlock(params, block(5, [a, b]), freshState()));
});

test('zero amount and bad signature', () => {
  const z = signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: 0n, fee: 0n });
  rejects('zero-amount', () => checkTxStateless(params, z));
  const t = signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n });
  rejects('bad-signature', () => applyBlock(params, block(5, [{ ...t, amount: 2n * COIN }]), freshState()));
});

test('the reserve cannot send a transfer', () => {
  const t = signTransfer(params, reserve, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n });
  rejects('reserve-transfer', () => applyBlock(params, block(5, [t]), freshState()));
});

test('nobody can pay the reserve', () => {
  const t = signTransfer(params, alice, { nonce: 0, to: reserveAddr, amount: COIN, fee: 0n });
  rejects('to-reserve', () => applyBlock(params, block(5, [t]), freshState()));
});

test('the reserve cannot mine', () => {
  rejects('miner-is-reserve', () => applyBlock(params, block(5, [], reserveAddr), freshState()));
});

test('wrong release amount', () => {
  rejects('bad-release-amount', () => applyBlock(params, block(5, [release(0, 1000n, burnId(1), 1000n * 50n + 1n)]), freshState()));
  rejects('zero-amount', () => applyBlock(params, block(5, [release(0, 0n, burnId(1), 0n)]), freshState()));
});

test('reused burn id in a later block and inside one block', () => {
  const s = freshState();
  s.commit(applyBlock(params, block(5, [release(0, 1000n, burnId(1))]), s));
  rejects('burn-reused', () => applyBlock(params, block(6, [release(1, 1000n, burnId(1))]), s));
  const same = [release(1, 1000n, burnId(2)), release(2, 1000n, burnId(2))];
  rejects('burn-reused', () => applyBlock(params, block(6, same), s));
});

test('release signed by a non reserve key', () => {
  const fake = signReserveRelease(params, alice, { nonce: 0, to: bobAddr, amount: 50_000n, burnId: burnId(1), burnTickets: 1000n });
  rejects('release-not-reserve', () => applyBlock(params, block(5, [fake]), freshState()));
});

test('too many releases in one block', () => {
  const txs = Array.from({ length: 51 }, (_, i) => release(i, 1000n, burnId(100 + i)));
  rejects('too-many-releases', () => applyBlock(params, block(5, txs), freshState()));
  const d = applyBlock(params, block(5, txs.slice(0, 50)), freshState());
  assert.equal(d.released, 50n * 1000n * 50n);
  assert.equal(d.burns.length, 50);
});

function commitWithUndo(s: MemState, d: StateDelta): () => void {
  const before = new Map<string, Account | undefined>();
  for (const k of d.accounts.keys()) before.set(k, s.accounts.get(k));
  s.commit(d);
  return () => {
    for (const [k, v] of before) {
      if (v) s.accounts.set(k, v);
      else s.accounts.delete(k);
    }
    for (const b of d.burns) s.burns.delete(b);
    for (const k of d.keys.keys()) s.keys.delete(k);
  };
}

function snapshot(s: MemState): string {
  const accounts = [...s.accounts].map(([k, v]) => `${k}:${v.balance}:${v.nonce}`).sort();
  const keys = [...s.keys].map(([k, v]) => `${k}:${toHex(v)}`).sort();
  return JSON.stringify({ accounts, burns: [...s.burns].sort(), keys });
}

test('type 2 with no stored key is rejected', () => {
  const t = signKnownKeyTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n });
  rejects('unknown-key', () => applyBlock(params, block(5, [t]), freshState()));
  rejects('unknown-key', () => checkTxAgainstState(params, t, freshState(), 5));
});

test('type 0 stores the key and a type 2 after it in the same block is valid', () => {
  const s = freshState();
  const t0 = signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 1n });
  const t2 = signKnownKeyTransfer(params, alice, { nonce: 1, to: bobAddr, amount: COIN, fee: 2n });
  const d = applyBlock(params, block(5, [t0, t2]), s);
  assert.deepEqual([...d.keys.keys()], [toHex(aliceAddr)]);
  assert.ok(equal(d.keys.get(toHex(aliceAddr))!, alice.publicKey));
  assert.deepEqual(d.accounts.get(toHex(aliceAddr)), { balance: 98n * COIN - 3n, nonce: 2 });
  assert.equal(d.fees, 3n);
  rejects('unknown-key', () => applyBlock(params, block(5, [t2, t0]), s));
});

test('type 2 in a later block uses the key stored earlier, and a repeat type 0 stores nothing', () => {
  const s = freshState();
  s.commit(applyBlock(params, block(5, [signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n })]), s));
  assert.ok(s.getPubKey(aliceAddr));
  const t2 = signKnownKeyTransfer(params, alice, { nonce: 1, to: bobAddr, amount: COIN, fee: 0n });
  const d = applyBlock(params, block(6, [t2]), s);
  assert.equal(d.keys.size, 0);
  assert.deepEqual(d.accounts.get(toHex(bobAddr)), { balance: 2n * COIN, nonce: 0 });
  checkTxAgainstState(params, t2, s, 6);
  const again = signTransfer(params, alice, { nonce: 1, to: bobAddr, amount: COIN, fee: 0n });
  assert.equal(applyBlock(params, block(6, [again]), s).keys.size, 0);
});

test('type 2 follows the nonce and balance rules of type 0', () => {
  const s = freshState();
  s.keys.set(toHex(aliceAddr), alice.publicKey);
  const wrongNonce = signKnownKeyTransfer(params, alice, { nonce: 3, to: bobAddr, amount: COIN, fee: 0n });
  rejects('bad-nonce', () => applyBlock(params, block(5, [wrongNonce]), s));
  const tooMuch = signKnownKeyTransfer(params, alice, { nonce: 0, to: bobAddr, amount: 100n * COIN, fee: 1n });
  rejects('insufficient-balance', () => applyBlock(params, block(5, [tooMuch]), s));
  const zero = signKnownKeyTransfer(params, alice, { nonce: 0, to: bobAddr, amount: 0n, fee: 0n });
  rejects('zero-amount', () => applyBlock(params, block(5, [zero]), s));
  const toReserve = signKnownKeyTransfer(params, alice, { nonce: 0, to: reserveAddr, amount: COIN, fee: 0n });
  rejects('to-reserve', () => applyBlock(params, block(5, [toReserve]), s));
});

test('type 2 signed by a different key is rejected', () => {
  const s = freshState();
  s.keys.set(toHex(aliceAddr), alice.publicKey);
  const forged = signKnownKeyTransfer(params, bob, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n });
  forged.from = aliceAddr;
  forged.signature = sign(txSigningHash(params, forged), bob.secretKey);
  rejects('bad-signature', () => applyBlock(params, block(5, [forged]), s));
  const changed = signKnownKeyTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n });
  rejects('bad-signature', () => applyBlock(params, block(5, [{ ...changed, amount: 2n * COIN }]), s));
});

test('a type 0 signature cannot pass as type 2 and the other way round', () => {
  const s = freshState();
  s.keys.set(toHex(aliceAddr), alice.publicKey);
  const t0 = signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n });
  const t2 = signKnownKeyTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n });
  const t0as2 = { ...t2, signature: t0.signature };
  const t2as0 = { ...t0, signature: t2.signature };
  rejects('bad-signature', () => applyBlock(params, block(5, [t0as2]), s));
  rejects('bad-signature', () => applyBlock(params, block(5, [t2as0]), s));
  applyBlock(params, block(5, [t0]), s);
  applyBlock(params, block(5, [t2]), s);
});

test('the reserve cannot send a type 2 transfer', () => {
  const s = freshState();
  s.keys.set(toHex(reserveAddr), reserve.publicKey);
  const t = signKnownKeyTransfer(params, reserve, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n });
  rejects('reserve-transfer', () => checkTxStateless(params, t));
  rejects('reserve-transfer', () => applyBlock(params, block(5, [t]), s));
});

test('undo removes only the keys that block stored, and apply again gives identical state', () => {
  const s = freshState();
  s.accounts.set(toHex(bobAddr), { balance: 10n * COIN, nonce: 0 });
  s.commit(applyBlock(params, block(5, [signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n })]), s));
  const beforeB = snapshot(s);

  const b = block(6, [
    signTransfer(params, alice, { nonce: 1, to: bobAddr, amount: COIN, fee: 0n }),
    signTransfer(params, bob, { nonce: 0, to: aliceAddr, amount: COIN, fee: 0n }),
    signKnownKeyTransfer(params, bob, { nonce: 1, to: aliceAddr, amount: COIN, fee: 0n }),
  ]);
  const d1 = applyBlock(params, b, s);
  assert.deepEqual([...d1.keys.keys()], [toHex(bobAddr)]);
  const undo = commitWithUndo(s, d1);
  const afterB = snapshot(s);
  assert.ok(s.getPubKey(bobAddr));

  undo();
  assert.equal(snapshot(s), beforeB);
  assert.equal(s.getPubKey(bobAddr), undefined);
  assert.ok(equal(s.getPubKey(aliceAddr)!, alice.publicKey));

  commitWithUndo(s, applyBlock(params, b, s));
  assert.equal(snapshot(s), afterB);
});

function countingSigCheck() {
  const c = {
    calls: 0,
    check: (p: typeof params, tx: Tx, key?: Bytes) => {
      c.calls++;
      return verifyTxSignature(p, tx, key);
    },
  };
  return c;
}

function junkSig(tx: Tx): Tx {
  return { ...tx, signature: new Uint8Array(tx.signature.length).fill(0xab) };
}

test('relay path: a junk signature with a wrong nonce is refused as bad-nonce and no signature check runs', () => {
  const s = freshState();
  s.keys.set(toHex(aliceAddr), alice.publicKey);
  const txs = [
    signTransfer(params, alice, { nonce: 5, to: bobAddr, amount: COIN, fee: 0n }),
    signKnownKeyTransfer(params, alice, { nonce: 5, to: bobAddr, amount: COIN, fee: 0n }),
    release(5, 1000n, burnId(1)),
  ];
  for (const t of txs) {
    const c = countingSigCheck();
    rejects('bad-nonce', () => checkTxAgainstState(params, junkSig(t), s, 5, c.check));
    assert.equal(c.calls, 0, `type ${t.type}`);
  }
});

test('relay path: a junk signature with too little balance is refused as insufficient-balance and no signature check runs', () => {
  const s = freshState();
  s.keys.set(toHex(aliceAddr), alice.publicKey);
  const before = snapshot(s);
  const txs = [
    signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: 100n * COIN, fee: 1n }),
    signKnownKeyTransfer(params, alice, { nonce: 0, to: bobAddr, amount: 100n * COIN, fee: 1n }),
    signTransfer(params, bob, { nonce: 0, to: aliceAddr, amount: COIN, fee: 0n }),
  ];
  for (const t of txs) {
    const c = countingSigCheck();
    rejects('insufficient-balance', () => checkTxAgainstState(params, junkSig(t), s, 5, c.check));
    assert.equal(c.calls, 0, `type ${t.type}`);
  }
  assert.equal(snapshot(s), before, 'state is untouched');
});

test('relay path: a junk burn id reuse and a junk unknown key are refused before any signature check', () => {
  const s = freshState();
  s.burns.add(toHex(burnId(1)));
  const c = countingSigCheck();
  rejects('burn-reused', () => checkTxAgainstState(params, junkSig(release(0, 1000n, burnId(1))), s, 5, c.check));
  rejects('unknown-key', () => checkTxAgainstState(params, junkSig(signKnownKeyTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n })), s, 5, c.check));
  assert.equal(c.calls, 0);
});

test('relay path: everything right except the signature is refused as bad-signature after exactly one check', () => {
  const s = freshState();
  s.keys.set(toHex(aliceAddr), alice.publicKey);
  const before = snapshot(s);
  const txs = [
    signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n }),
    signKnownKeyTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 0n }),
    release(0, 1000n, burnId(1)),
  ];
  for (const t of txs) {
    const c = countingSigCheck();
    checkTxAgainstState(params, t, s, 5, c.check);
    assert.equal(c.calls, 1, `valid type ${t.type}`);
    const bad = countingSigCheck();
    rejects('bad-signature', () => checkTxAgainstState(params, junkSig(t), s, 5, bad.check));
    assert.equal(bad.calls, 1, `junk type ${t.type}`);
  }
  assert.equal(snapshot(s), before, 'state is untouched');
});

test('relay path and block path accept and refuse the same single transactions', () => {
  const s = freshState();
  s.keys.set(toHex(aliceAddr), alice.publicKey);
  s.burns.add(toHex(burnId(9)));
  const t0 = signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 1n });
  const t2 = signKnownKeyTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 1n });
  const r = release(0, 1000n, burnId(1));
  const cases: Tx[] = [t0, t2, r];
  for (const t of [t0, t2, r]) {
    cases.push(junkSig(t), { ...t, nonce: 1 }, junkSig({ ...t, nonce: 1 }), { ...t, amount: 1000n * COIN }, junkSig({ ...t, amount: 1000n * COIN }));
    cases.push({ ...t, to: reserveAddr }, junkSig({ ...t, to: reserveAddr }), { ...t, amount: 0n }, junkSig({ ...t, amount: 0n }));
  }
  cases.push(release(0, 1000n, burnId(9)), junkSig(release(0, 1000n, burnId(9))), junkSig(release(0, 1000n, burnId(1), 7n)));
  cases.push(signKnownKeyTransfer(params, bob, { nonce: 0, to: aliceAddr, amount: COIN, fee: 0n }));
  cases.push(junkSig(signTransfer(params, bob, { nonce: 0, to: aliceAddr, amount: COIN, fee: 0n })));
  for (const [i, t] of cases.entries()) {
    const accepts = (fn: () => unknown) => {
      try {
        fn();
        return true;
      } catch (e) {
        if (e instanceof ConsensusError) return false;
        throw e;
      }
    };
    assert.equal(accepts(() => checkTxAgainstState(params, t, s, 5)), accepts(() => applyBlock(params, block(5, [t]), s)), `case ${i}`);
  }
});

// A type 1 must come from the reserve's address, which covers the backup key hash too.
test('a type 1 with the reserve everyday key but another backup hash is not from the reserve', () => {
  const r = signReserveRelease(params, reserve, { nonce: 0, to: bobAddr, amount: 50_000n, burnId: burnId(1), burnTickets: 1000n });
  r.fromBackupHash = backupKeyHash(alice.backupPublicKey);
  r.signature = sign(txSigningHash(params, r), reserve.secretKey);
  assert.ok(verifyTxSignature(params, r));
  assert.ok(!equal(txSender(r), reserveAddr));
  rejects('release-not-reserve', () => applyBlock(params, block(5, [r]), freshState()));
});

// The backup era. The switch is set on a copy of regtest. The switch height is
// not part of the first block, so signatures made under regtest verify here too.
const SWITCH = 10;
const pS = { ...params, backupSwitchHeight: SWITCH };
const mallory = walletKeyFromSeed(new Uint8Array(32).fill(3));

// Each backup signature takes about 3 s, so the file makes only these four.
const b3 = signBackupTransfer(params, alice, { nonce: 0, to: bobAddr, amount: 10n * COIN, fee: COIN / 100n });
const b4 = signBackupRelease(params, reserve, { nonce: 0, to: bobAddr, amount: 1000n * 50n, burnId: burnId(40), burnTickets: 1000n });
// Alice's backup key, but the everyday key hash of another key.
const b3OtherKeyHash = { ...b3, fromKeyHash: everydayKeyHash(bob.publicKey) };
b3OtherKeyHash.signature = backupSign(txSigningHash(params, b3OtherKeyHash), alice.backupSecretKey);
// Alice's everyday key hash, but mallory's backup key.
const b3Mallory = { ...b3, fromBackupPubKey: mallory.backupPublicKey };
b3Mallory.signature = backupSign(txSigningHash(params, b3Mallory), mallory.backupSecretKey);

// Everyday era transactions that are valid on freshState() with alice's key stored.
const t0 = signTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 1n });
const t1 = release(0, 1000n, burnId(41));
const t2 = signKnownKeyTransfer(params, alice, { nonce: 0, to: bobAddr, amount: COIN, fee: 1n });
const everyday: Tx[] = [t0, t1, t2];
const backup: Tx[] = [b3, b4];

function stateWithKey(): MemState {
  const s = freshState();
  s.keys.set(toHex(aliceAddr), alice.publicKey);
  return s;
}

test('era: checkTxEra splits the types at the switch height', () => {
  for (const h of [0, 1, SWITCH - 1]) {
    for (const t of everyday) checkTxEra(pS, t, h);
    for (const t of backup) rejects('wrong-era', () => checkTxEra(pS, t, h));
  }
  for (const h of [SWITCH, SWITCH + 1, 10 ** 9]) {
    for (const t of everyday) rejects('wrong-era', () => checkTxEra(pS, t, h));
    for (const t of backup) checkTxEra(pS, t, h);
  }
});

test('era: with the switch not set, types 3 and 4 are refused at every height', () => {
  assert.equal(params.backupSwitchHeight, null);
  for (const h of [0, 1, SWITCH, 259_200, 10 ** 9, Number.MAX_SAFE_INTEGER]) {
    for (const t of everyday) checkTxEra(params, t, h);
    for (const t of backup) rejects('wrong-era', () => checkTxEra(params, t, h));
  }
  for (const t of backup) rejects('wrong-era', () => applyBlock(params, block(SWITCH, [t]), freshState()));
  for (const net of ['testnet', 'main'] as const) assert.equal(getParams(net).backupSwitchHeight, null);
});

test('era: applyBlock accepts types 0, 1, 2 below the switch and refuses them at and above it', () => {
  applyBlock(pS, block(SWITCH - 1, [t0, signKnownKeyTransfer(params, alice, { nonce: 1, to: bobAddr, amount: COIN, fee: 1n }), t1]), freshState());
  applyBlock(pS, block(SWITCH - 1, [t2]), stateWithKey());
  for (const h of [SWITCH, SWITCH + 5]) {
    for (const t of everyday) rejects('wrong-era', () => applyBlock(pS, block(h, [t]), stateWithKey()));
  }
});

test('era: applyBlock refuses types 3 and 4 below the switch and accepts them at and above it', () => {
  for (const t of backup) {
    rejects('wrong-era', () => applyBlock(pS, block(SWITCH - 1, [t]), freshState()));
    // The era is checked before the signature: a junk signature still gives wrong-era.
    rejects('wrong-era', () => applyBlock(pS, block(SWITCH - 1, [junkSig(t)]), freshState()));
    rejects('bad-signature', () => applyBlock(pS, block(SWITCH, [junkSig(t)]), freshState()));
  }
  applyBlock(pS, block(SWITCH, [b3, b4]), freshState());
  applyBlock(pS, block(SWITCH + 5, [b3]), freshState());
});

test('backup era: a type 3 transfer moves coins and stores no key', () => {
  const s = freshState();
  const d = applyBlock(pS, block(SWITCH, [b3]), s);
  assert.equal(d.keys.size, 0);
  assert.equal(d.fees, COIN / 100n);
  assert.deepEqual(d.accounts.get(toHex(aliceAddr)), { balance: 90n * COIN - COIN / 100n, nonce: 1 });
  assert.deepEqual(d.accounts.get(toHex(bobAddr)), { balance: 10n * COIN, nonce: 0 });
  assert.deepEqual(d.accounts.get(toHex(minerAddr)), { balance: blockSubsidy(pS, SWITCH) + COIN / 100n, nonce: 0 });
  s.commit(d);
  assert.equal(s.getPubKey(aliceAddr), undefined);
});

test('backup era: a type 4 release from the reserve works and counts against the release limit with type 1', () => {
  const d = applyBlock(pS, block(SWITCH, [b4]), freshState());
  assert.equal(d.released, 50_000n);
  assert.equal(d.fees, 0n);
  assert.deepEqual(d.burns, [toHex(burnId(40))]);
  assert.deepEqual(d.accounts.get(toHex(reserveAddr)), { balance: params.premine - 50_000n, nonce: 1 });
  assert.deepEqual(d.accounts.get(toHex(bobAddr)), { balance: 50_000n, nonce: 0 });
  assert.equal(d.keys.size, 0);

  // 50 type 1 releases alone pass (see "too many releases in one block"). One type 4 more is one too many.
  const fifty = Array.from({ length: 50 }, (_, i) => release(i, 1000n, burnId(100 + i)));
  rejects('too-many-releases', () => applyBlock(pS, block(SWITCH, [...fifty, b4]), freshState()));
  rejects('too-many-releases', () => applyBlock(pS, block(SWITCH - 1, [b4, ...fifty]), freshState()));
  // 51 type 4 releases are refused for their count before any other check.
  const many = Array.from({ length: 51 }, (_, i) => junkSig({ ...b4, nonce: i, burnId: burnId(200 + i) }));
  rejects('too-many-releases', () => applyBlock(pS, block(SWITCH, many), freshState()));
  rejects('bad-signature', () => applyBlock(pS, block(SWITCH, many.slice(0, 50)), freshState()));
  // A type 4 can also not reuse a burn id.
  const s = freshState();
  s.burns.add(toHex(burnId(40)));
  rejects('burn-reused', () => applyBlock(pS, block(SWITCH, [b4]), s));
});

test('backup era: a type 3 signed with another backup key for the same fromKeyHash has another sender and finds no coins', () => {
  assert.deepEqual(b3Mallory.fromKeyHash, everydayKeyHash(alice.publicKey));
  assert.ok(verifyTxSignature(pS, b3Mallory), 'the signature itself is good');
  assert.ok(!equal(txSender(b3Mallory), aliceAddr));
  rejects('insufficient-balance', () => applyBlock(pS, block(SWITCH, [b3Mallory]), freshState()));
  rejects('insufficient-balance', () => checkTxAgainstState(pS, b3Mallory, freshState(), SWITCH));
});

test('a type 0 with a changed fromBackupHash, or a type 3 with a changed fromKeyHash, has another sender and cannot spend the first address', () => {
  const t0x = { ...t0, fromBackupHash: backupKeyHash(bob.backupPublicKey) };
  t0x.signature = sign(txSigningHash(params, t0x), alice.secretKey);
  assert.ok(verifyTxSignature(params, t0x), 'the signature itself is good');
  assert.ok(!equal(txSender(t0x), aliceAddr));
  rejects('insufficient-balance', () => applyBlock(params, block(5, [t0x]), freshState()));
  rejects('insufficient-balance', () => checkTxAgainstState(params, t0x, freshState(), 5));

  assert.ok(verifyTxSignature(pS, b3OtherKeyHash), 'the signature itself is good');
  assert.ok(!equal(txSender(b3OtherKeyHash), aliceAddr));
  rejects('insufficient-balance', () => applyBlock(pS, block(SWITCH, [b3OtherKeyHash]), freshState()));
  rejects('insufficient-balance', () => checkTxAgainstState(pS, b3OtherKeyHash, freshState(), SWITCH));
});

test('relay path: a wrong-era transaction is refused as wrong-era and costs no signature check', () => {
  const s = stateWithKey();
  const wrong: [Tx, number][] = [
    ...everyday.map((t): [Tx, number] => [t, SWITCH]),
    ...backup.map((t): [Tx, number] => [t, SWITCH - 1]),
  ];
  for (const [t, h] of wrong) {
    for (const tx of [t, junkSig(t)]) {
      const c = countingSigCheck();
      rejects('wrong-era', () => checkTxAgainstState(pS, tx, s, h, c.check));
      assert.equal(c.calls, 0, `type ${t.type} at ${h}`);
    }
  }
  for (const t of backup) {
    const c = countingSigCheck();
    rejects('wrong-era', () => checkTxAgainstState(params, t, s, 10 ** 9, c.check));
    assert.equal(c.calls, 0, `type ${t.type} with no switch`);
    const ok = countingSigCheck();
    checkTxAgainstState(pS, t, s, SWITCH, ok.check);
    assert.equal(ok.calls, 1, `valid type ${t.type}`);
  }
});

test('relay path and block path accept the same transactions at each height', () => {
  const s = stateWithKey();
  const cases: Tx[] = [];
  for (const t of [...everyday, ...backup]) {
    cases.push(t, junkSig(t), { ...t, nonce: 1 }, { ...t, amount: 1000n * COIN });
  }
  cases.push(b3Mallory, b3OtherKeyHash);
  const accepts = (fn: () => unknown) => {
    try {
      fn();
      return true;
    } catch (e) {
      if (e instanceof ConsensusError) return false;
      throw e;
    }
  };
  let accepted = 0;
  for (const p of [params, pS]) {
    for (const h of [1, SWITCH - 1, SWITCH, SWITCH + 1]) {
      for (const [i, t] of cases.entries()) {
        const relay = accepts(() => checkTxAgainstState(p, t, s, h));
        assert.equal(relay, accepts(() => applyBlock(p, block(h, [t]), s)), `case ${i} at ${h}, switch ${p.backupSwitchHeight}`);
        if (relay) accepted++;
      }
    }
  }
  // Everyday: 3 valid types at 4 heights without a switch, and at 2 heights with it. Backup: 2 types at 2 heights.
  assert.equal(accepted, 3 * 4 + 3 * 2 + 2 * 2);
});
