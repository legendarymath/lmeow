import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha3_256 } from '@noble/hashes/sha3.js';
import {
  isBackupTx, isRelease, minFeeForTx, parseTx, readTx, serializeTx, signKnownKeyTransfer, signPayment, signRelease,
  signReserveRelease, signTransfer, txFee, txId, txSender, txSignatureBytes, txSigningHash, txSize, txToJson, verifyTxSignature,
} from './tx.ts';
import type { BackupReleaseTx, BackupTransferTx, KnownKeyTransferTx, ReserveReleaseTx, TransferTx, Tx } from './types.ts';
import { BACKUP_PUBKEY_BYTES, BACKUP_SIG_BYTES, COIN, PUBKEY_BYTES, SIG_BYTES, getParams, minFee } from './params.ts';
import { Reader, Writer, concat, toHex, utf8 } from './bytes.ts';
import { keyFromSeed, walletKeyFromSeed } from './keys.ts';
import { backupKeyHash, decodeAddress, everydayKeyHash } from './address.ts';
import { sha3 } from './hash.ts';
import { genesisBlock, genesisId } from './genesis.ts';
import { serializeHeader } from './header.ts';
import { ConsensusError } from './errors.ts';

const reg = getParams('regtest');
const testnet = getParams('testnet');
const SWITCH = 1000;
// The switch height is not part of the first block, so this network shares regtest's genesis id.
const regSwitch = { ...reg, backupSwitchHeight: SWITCH };

// RULES_FORMAT.md F1 by hand, with the hash library called directly.
function byHand(tag: string, ...parts: Uint8Array[]): Uint8Array {
  const out: number[] = [tag.length, ...utf8(tag)];
  for (const p of parts) out.push(p.length & 0xff, (p.length >> 8) & 0xff, (p.length >> 16) & 0xff, p.length >>> 24, ...p);
  return sha3_256(Uint8Array.from(out));
}
const HA = (pk: Uint8Array) => byHand('LMEOW-PK-ML-DSA-65', pk);
const HB = (bpk: Uint8Array) => byHand('LMEOW-PK-SLH-DSA-SHAKE-192s', bpk);
const AH = (x: Uint8Array, y: Uint8Array) => byHand('LMEOW-ADDR-v1', x, y);

// Wallet keys take about 0.35 s each, so they are made once here.
const alice = walletKeyFromSeed(sha3(utf8('alice')));
const reserve = walletKeyFromSeed(sha3(utf8('reserve')));
const bob = walletKeyFromSeed(sha3(utf8('bob'))).address;

const transfer = signTransfer(reg, alice, { nonce: 7, to: bob, amount: 12n * COIN, fee: COIN / 100n, memo: utf8('for the cat') });
const release = signReserveRelease(reg, reserve, {
  nonce: 0,
  to: bob,
  amount: 2_000_000n * 50n,
  burnId: new Uint8Array(64).fill(9),
  burnTickets: 2_000_000n,
});
const known = signKnownKeyTransfer(reg, alice, { nonce: 9, to: bob, amount: 3n * COIN, fee: 34_030n, memo: utf8('again') });
// Each backup signature takes about 3 s, so the file makes only these two.
// signPayment and signRelease pick types 3 and 4 at the switch height.
const backupTransfer = signPayment(regSwitch, alice, { height: SWITCH, keyKnown: true }, {
  nonce: 4, to: bob, amount: 5n * COIN, fee: 20_000_000n, memo: utf8('after the switch'),
}) as BackupTransferTx;
const backupRelease = signRelease(regSwitch, reserve, SWITCH, {
  nonce: 2, to: bob, amount: 1_000n * 50n, burnId: new Uint8Array(64).fill(0xcd), burnTickets: 1_000n,
}) as BackupReleaseTx;
const all: Tx[] = [transfer, release, known, backupTransfer, backupRelease];

const isCode = (code: string) => (e: unknown) => e instanceof ConsensusError && e.code === code;

function flipped(b: Uint8Array, i = 0): Uint8Array {
  const c = b.slice();
  c[i] ^= 1;
  return c;
}

test('signPayment and signRelease pick the type for the era of the height', () => {
  assert.equal(backupTransfer.type, 3);
  assert.equal(backupRelease.type, 4);
  const before = SWITCH - 1;
  assert.equal(signPayment(regSwitch, alice, { height: before, keyKnown: false }, { nonce: 0, to: bob, amount: 1n, fee: 0n }).type, 0);
  assert.equal(signPayment(regSwitch, alice, { height: before, keyKnown: true }, { nonce: 0, to: bob, amount: 1n, fee: 0n }).type, 2);
  assert.equal(signPayment(reg, alice, { height: 10 ** 9, keyKnown: false }, { nonce: 0, to: bob, amount: 1n, fee: 0n }).type, 0);
  assert.equal(signRelease(regSwitch, reserve, before, { nonce: 0, to: bob, amount: 50n, burnId: new Uint8Array(64), burnTickets: 1n }).type, 1);
});

test('isRelease, isBackupTx and txSignatureBytes by type', () => {
  assert.deepEqual(all.map(isRelease), [false, true, false, false, true]);
  assert.deepEqual(all.map(isBackupTx), [false, false, false, true, true]);
  assert.deepEqual([0, 1, 2, 3, 4].map(txSignatureBytes), [SIG_BYTES, SIG_BYTES, SIG_BYTES, BACKUP_SIG_BYTES, BACKUP_SIG_BYTES]);
});

// Sizes from RULES_FORMAT.md F2 and F5. The fixed part is version 1 + type 1 + nonce 8.
//   type 0: 10 + PK 1952 + backup hash 32 + to 32 + amount 8 + fee 8 + memo length 4 + SIG 3309 = 5355 + memo
//   type 1: 10 + PK 1952 + backup hash 32 + to 32 + amount 8 + burn id 64 + tickets 8 + SIG 3309 = 5415
//   type 2: 10 + from 32 + to 32 + amount 8 + fee 8 + memo length 4 + SIG 3309 = 3403 + memo
//   type 3: 10 + key hash 32 + BPK 48 + to 32 + amount 8 + fee 8 + memo length 4 + BSIG 16224 = 16366 + memo
//   type 4: 10 + key hash 32 + BPK 48 + to 32 + amount 8 + burn id 64 + tickets 8 + BSIG 16224 = 16426
// Before format 2, type 0 was 5323 + memo and type 1 was 5383. Each grew by the 32 byte backup hash.
test('all five types round trip at their exact sizes', () => {
  const sizes = [5355 + 11, 5415, 3403 + 5, 16366 + 16, 16426];
  all.forEach((tx, i) => {
    const bytes = serializeTx(tx);
    assert.equal(bytes.length, sizes[i], `type ${tx.type}`);
    assert.equal(bytes[0], 1);
    assert.equal(bytes[1], tx.type);
    assert.equal(txSize(tx), bytes.length);
    assert.deepEqual(parseTx(bytes), tx, `type ${tx.type}`);
    assert.deepEqual(serializeTx(parseTx(bytes)), bytes);
    assert.equal(serializeTx(tx, false).length, bytes.length - txSignatureBytes(tx.type));
  });
  assert.equal(1 + 1 + 8 + PUBKEY_BYTES + 32 + 32 + 8 + 8 + 4 + SIG_BYTES, 5355);
  assert.equal(1 + 1 + 8 + 32 + BACKUP_PUBKEY_BYTES + 32 + 8 + 64 + 8 + BACKUP_SIG_BYTES, 16426);
});

test('the field order of types 0, 1, 3 and 4 matches F5', () => {
  const t0 = serializeTx(transfer);
  assert.deepEqual(t0.subarray(10, 10 + 1952), alice.publicKey);
  assert.deepEqual(t0.subarray(1962, 1994), transfer.fromBackupHash);
  assert.deepEqual(t0.subarray(1994, 2026), bob);
  const t1 = serializeTx(release);
  assert.deepEqual(t1.subarray(1962, 1994), release.fromBackupHash);
  assert.deepEqual(t1.subarray(2034, 2098), release.burnId);
  const t3 = serializeTx(backupTransfer);
  assert.deepEqual(t3.subarray(10, 42), backupTransfer.fromKeyHash);
  assert.deepEqual(t3.subarray(42, 90), alice.backupPublicKey);
  assert.deepEqual(t3.subarray(90, 122), bob);
  assert.deepEqual(t3.subarray(t3.length - BACKUP_SIG_BYTES), backupTransfer.signature);
  const t4 = serializeTx(backupRelease);
  assert.deepEqual(t4.subarray(42, 90), reserve.backupPublicKey);
  assert.deepEqual(t4.subarray(130, 194), backupRelease.burnId);
});

test('empty memo and memo of exactly 80 bytes round trip', () => {
  const empty = signTransfer(reg, alice, { nonce: 0, to: bob, amount: 1n, fee: 0n });
  assert.deepEqual(parseTx(serializeTx(empty)), empty);
  const full = signTransfer(reg, alice, { nonce: 0, to: bob, amount: 1n, fee: 0n, memo: new Uint8Array(80).fill(1) });
  assert.deepEqual(parseTx(serializeTx(full)), full);
  assert.throws(() => signTransfer(reg, alice, { nonce: 0, to: bob, amount: 1n, fee: 0n, memo: new Uint8Array(81) }));
  // Type 3 has the same memo field. Its bytes are checked without a new signature.
  const t3 = { ...backupTransfer, memo: new Uint8Array(80).fill(2) };
  assert.deepEqual(parseTx(serializeTx(t3)), t3);
  assert.throws(() => serializeTx({ ...backupTransfer, memo: new Uint8Array(81) }), isCode('bad-tx-field'));
});

test('readTx reads several transactions of every type from one stream', () => {
  const r = new Reader(concat(...all.map((t) => serializeTx(t))));
  for (const tx of all) assert.deepEqual(readTx(r), tx);
  assert.ok(r.done());
});

test('signatures verify', () => {
  for (const tx of [transfer, release, backupTransfer, backupRelease]) assert.ok(verifyTxSignature(reg, tx), `type ${tx.type}`);
  assert.ok(verifyTxSignature(reg, known, alice.publicKey));
});

// F5: types 0, 1 send from AH(HA(fromPubKey), fromBackupHash), type 2 from `from`,
// types 3, 4 from AH(fromKeyHash, HB(fromBackupPubKey)).
test('the sender of each type by hand', () => {
  assert.deepEqual(transfer.fromBackupHash, HB(alice.backupPublicKey));
  assert.deepEqual(txSender(transfer), AH(HA(alice.publicKey), HB(alice.backupPublicKey)));
  assert.deepEqual(txSender(release), AH(HA(reserve.publicKey), release.fromBackupHash));
  assert.deepEqual(txSender(known), known.from);
  assert.deepEqual(backupTransfer.fromKeyHash, HA(alice.publicKey));
  assert.deepEqual(txSender(backupTransfer), AH(backupTransfer.fromKeyHash, HB(backupTransfer.fromBackupPubKey)));
  assert.deepEqual(txSender(backupRelease), AH(HA(reserve.publicKey), HB(reserve.backupPublicKey)));
  // One address, reached by all three shapes.
  for (const tx of [transfer, known, backupTransfer]) assert.deepEqual(txSender(tx), alice.address, `type ${tx.type}`);
  for (const tx of [release, backupRelease]) assert.deepEqual(txSender(tx), reserve.address, `type ${tx.type}`);
});

// F5: signed = TAGGED("LMEOW-TX-v1", utf8(magic), genesisId, unsigned), genesisId = SHA3-256 of the first header.
test('the signing hash by hand', () => {
  const gid = sha3_256(serializeHeader(genesisBlock(reg).header));
  assert.deepEqual(genesisId(reg), gid);
  for (const tx of all) {
    assert.deepEqual(txSigningHash(reg, tx), byHand('LMEOW-TX-v1', utf8(reg.magic), gid, serializeTx(tx, false)), `type ${tx.type}`);
  }
});

test('changing any single transfer field breaks the signature', () => {
  const changes: Partial<TransferTx>[] = [
    { nonce: 8 },
    { fromPubKey: keyFromSeed(sha3(utf8('mallory'))).publicKey },
    { fromBackupHash: flipped(transfer.fromBackupHash) },
    { fromBackupHash: backupKeyHash(reserve.backupPublicKey) },
    { to: flipped(bob) },
    { amount: transfer.amount + 1n },
    { fee: transfer.fee + 1n },
    { memo: utf8('for the dog') },
    { memo: new Uint8Array(0) },
    { signature: flipped(transfer.signature, 5) },
  ];
  for (const c of changes) assert.ok(!verifyTxSignature(reg, { ...transfer, ...c }), JSON.stringify(Object.keys(c)));
});

test('changing any single reserve release field breaks the signature', () => {
  const changes: Partial<ReserveReleaseTx>[] = [
    { nonce: 1 },
    { fromPubKey: alice.publicKey },
    { fromBackupHash: flipped(release.fromBackupHash, 31) },
    { to: flipped(bob) },
    { amount: release.amount + 1n },
    { burnId: flipped(release.burnId, 63) },
    { burnTickets: release.burnTickets + 1n },
    { signature: flipped(release.signature, 9) },
  ];
  for (const c of changes) assert.ok(!verifyTxSignature(reg, { ...release, ...c }), JSON.stringify(Object.keys(c)));
});

test('changing any single backup transfer field breaks the signature', () => {
  const changes: Partial<BackupTransferTx>[] = [
    { nonce: 5 },
    { fromKeyHash: flipped(backupTransfer.fromKeyHash) },
    { fromKeyHash: everydayKeyHash(reserve.publicKey) },
    { fromBackupPubKey: flipped(backupTransfer.fromBackupPubKey, 47) },
    { fromBackupPubKey: reserve.backupPublicKey },
    { to: flipped(bob) },
    { amount: backupTransfer.amount + 1n },
    { fee: backupTransfer.fee + 1n },
    { memo: utf8('after the swatch') },
    { memo: new Uint8Array(0) },
    { signature: flipped(backupTransfer.signature, 0) },
    { signature: flipped(backupTransfer.signature, 9000) },
    { signature: flipped(backupTransfer.signature, BACKUP_SIG_BYTES - 1) },
  ];
  for (const c of changes) assert.ok(!verifyTxSignature(reg, { ...backupTransfer, ...c }), JSON.stringify(Object.keys(c)));
});

test('changing any single backup release field breaks the signature', () => {
  const changes: Partial<BackupReleaseTx>[] = [
    { nonce: 3 },
    { fromKeyHash: flipped(backupRelease.fromKeyHash, 31) },
    { fromBackupPubKey: flipped(backupRelease.fromBackupPubKey) },
    { fromBackupPubKey: alice.backupPublicKey },
    { to: flipped(bob) },
    { amount: backupRelease.amount + 1n },
    { burnId: flipped(backupRelease.burnId, 63) },
    { burnTickets: backupRelease.burnTickets + 1n },
    { signature: flipped(backupRelease.signature, 77) },
  ];
  for (const c of changes) assert.ok(!verifyTxSignature(reg, { ...backupRelease, ...c }), JSON.stringify(Object.keys(c)));
});

test('a transaction signed for one network fails on another', () => {
  assert.ok(!verifyTxSignature(testnet, transfer));
  assert.ok(!verifyTxSignature(testnet, backupTransfer));
  // main has no founder keys yet, so it has no first block and nothing verifies there.
  assert.ok(!verifyTxSignature(getParams('main'), release));
  const t = signTransfer(testnet, alice, { nonce: 0, to: bob, amount: 1n, fee: 0n });
  assert.ok(verifyTxSignature(testnet, t));
  assert.ok(!verifyTxSignature(reg, t));
});

test('a signature made for a chain with another first block does not verify', () => {
  // Same name and magic, one paw more premine: another genesis id.
  const fork = { ...reg, premine: reg.premine + 1n };
  assert.notDeepEqual(genesisId(fork), genesisId(reg));
  for (const tx of [transfer, release, backupTransfer, backupRelease]) assert.ok(!verifyTxSignature(fork, tx), `type ${tx.type}`);
  assert.ok(!verifyTxSignature(fork, known, alice.publicKey));
  const onFork = signTransfer(fork, alice, { nonce: 0, to: bob, amount: 1n, fee: 0n });
  assert.ok(verifyTxSignature(fork, onFork));
  assert.ok(!verifyTxSignature(reg, onFork));
  // The switch height is a setting, not part of the first block, so it moves no signature.
  assert.ok(verifyTxSignature(regSwitch, transfer));
});

test('verifyTxSignature returns false on malformed fields', () => {
  assert.equal(verifyTxSignature(reg, { ...transfer, signature: new Uint8Array(10) }), false);
  assert.equal(verifyTxSignature(reg, { ...transfer, fromPubKey: new Uint8Array(10) }), false);
  assert.equal(verifyTxSignature(reg, { ...transfer, fromBackupHash: new Uint8Array(31) }), false);
  assert.equal(verifyTxSignature(reg, { ...transfer, amount: -1n }), false);
  assert.equal(verifyTxSignature(reg, { ...backupTransfer, fromBackupPubKey: new Uint8Array(47) }), false);
  assert.equal(verifyTxSignature(reg, { ...backupTransfer, signature: transfer.signature }), false);
  assert.equal(verifyTxSignature(reg, { ...backupRelease, fromKeyHash: new Uint8Array(33) }), false);
});

test('parseTx rejects trailing bytes for every type', () => {
  for (const tx of all) {
    const bytes = concat(serializeTx(tx), new Uint8Array([0]));
    assert.throws(() => parseTx(bytes), isCode('trailing-bytes'), `type ${tx.type}`);
  }
});

test('parseTx rejects truncation, unknown version and type, long memo', () => {
  const bytes = serializeTx(transfer);
  assert.throws(() => parseTx(bytes.subarray(0, bytes.length - 1)), isCode('bad-encoding'));
  assert.throws(() => parseTx(new Uint8Array(0)), isCode('bad-encoding'));
  for (const tx of [backupTransfer, backupRelease]) {
    const b = serializeTx(tx);
    assert.throws(() => parseTx(b.subarray(0, b.length - 1)), isCode('bad-encoding'), `type ${tx.type}`);
  }

  const v2 = bytes.slice();
  v2[0] = 2;
  assert.throws(() => parseTx(v2), isCode('bad-tx-version'));
  // Types 0 to 4 exist now, so 5 is the first unknown type.
  for (const type of [5, 255]) {
    const t = bytes.slice();
    t[1] = type;
    assert.throws(() => parseTx(t), isCode('bad-tx-type'), `type ${type}`);
  }

  const head = serializeTx(transfer, false).subarray(0, 1 + 1 + 8 + PUBKEY_BYTES + 32 + 32 + 8 + 8);
  const longMemo = concat(head, new Writer().varBytes(new Uint8Array(81)).finish(), transfer.signature);
  assert.throws(() => parseTx(longMemo), isCode('bad-encoding'));
  const head3 = serializeTx(backupTransfer, false).subarray(0, 1 + 1 + 8 + 32 + BACKUP_PUBKEY_BYTES + 32 + 8 + 8);
  const longMemo3 = concat(head3, new Writer().varBytes(new Uint8Array(81)).finish(), backupTransfer.signature);
  assert.throws(() => parseTx(longMemo3), isCode('bad-encoding'));
});

test('parseTx rejects the bytes of one type read as another', () => {
  for (const tx of all) {
    for (const type of [0, 1, 2, 3, 4]) {
      if (type === tx.type) continue;
      const b = serializeTx(tx).slice();
      b[1] = type;
      assert.throws(() => parseTx(b), `type ${tx.type} read as type ${type}`);
    }
  }
});

test('serializeTx rejects wrong field sizes', () => {
  assert.throws(() => serializeTx({ ...transfer, to: new Uint8Array(31) }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...transfer, fromBackupHash: new Uint8Array(31) }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...release, fromBackupHash: new Uint8Array(33) }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...release, burnId: new Uint8Array(63) }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...transfer, signature: new Uint8Array(0) }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...transfer, signature: backupTransfer.signature }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...backupTransfer, signature: transfer.signature }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...backupTransfer, fromKeyHash: new Uint8Array(31) }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...backupTransfer, fromBackupPubKey: alice.publicKey }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...backupRelease, fromBackupPubKey: new Uint8Array(49) }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...backupRelease, burnId: new Uint8Array(65) }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...transfer, version: 2 } as unknown as Tx), isCode('bad-tx-version'));
  assert.throws(() => serializeTx({ ...transfer, type: 5 } as unknown as Tx), isCode('bad-tx-type'));
});

test('txId hashes all bytes including the signature', () => {
  for (const tx of all) {
    assert.deepEqual(txId(tx), sha3_256(serializeTx(tx)), `type ${tx.type}`);
    assert.notDeepEqual(txId(tx), txId({ ...tx, signature: flipped(tx.signature) }), `type ${tx.type}`);
  }
});

test('txFee', () => {
  assert.equal(txFee(transfer), COIN / 100n);
  assert.equal(txFee(release), 0n);
  assert.equal(txFee(backupTransfer), 20_000_000n);
  assert.equal(txFee(backupRelease), 0n);
});

test('txToJson uses hex, decimal strings and address text', () => {
  const j = txToJson(reg, transfer);
  assert.equal(j.id, toHex(txId(transfer)));
  assert.equal(j.amount, '1200000000');
  assert.equal(j.fee, '1000000');
  assert.equal(j.memo, toHex(utf8('for the cat')));
  assert.deepEqual(decodeAddress(reg, j.to as string), bob);
  assert.deepEqual(decodeAddress(reg, j.from as string), alice.address);
  assert.equal(j.fromBackupHash, toHex(transfer.fromBackupHash));
  assert.equal(j.signature, toHex(transfer.signature));
  JSON.stringify(j);

  const r = txToJson(testnet, release);
  assert.ok((r.to as string).startsWith('tlmeow1'));
  assert.equal(r.burnTickets, '2000000');
  assert.equal(r.burnId, '09'.repeat(64));
  assert.equal(r.fee, '0');
  JSON.stringify(r);
});

test('txToJson for types 3 and 4', () => {
  const j = txToJson(reg, backupTransfer);
  assert.equal(j.type, 3);
  assert.deepEqual(decodeAddress(reg, j.from as string), alice.address);
  assert.equal(j.fromKeyHash, toHex(everydayKeyHash(alice.publicKey)));
  assert.equal(j.fromBackupPubKey, toHex(alice.backupPublicKey));
  assert.equal(j.fromPubKey, undefined);
  assert.equal(j.fee, '20000000');
  const r = txToJson(reg, backupRelease);
  assert.equal(r.type, 4);
  assert.deepEqual(decodeAddress(reg, r.from as string), reserve.address);
  assert.equal(r.burnTickets, '1000');
  assert.equal(r.fee, '0');
  JSON.stringify(j);
  JSON.stringify(r);
});

test('type 2 serializes to the spec layout and parses back equal', () => {
  const bytes = serializeTx(known);
  assert.equal(bytes.length, 1 + 1 + 8 + 32 + 32 + 8 + 8 + 4 + 5 + SIG_BYTES);
  assert.equal(bytes[1], 2);
  assert.deepEqual(parseTx(bytes), known);
  assert.deepEqual(known.from, alice.address);
  assert.deepEqual(txSender(known), alice.address);
  assert.deepEqual(txSender(transfer), alice.address);
  const r = new Reader(concat(bytes, serializeTx(transfer)));
  assert.deepEqual(readTx(r), known);
  assert.deepEqual(readTx(r), transfer);
});

test('type 2 bad lengths are rejected', () => {
  const bytes = serializeTx(known);
  assert.throws(() => parseTx(bytes.subarray(0, bytes.length - 1)), isCode('bad-encoding'));
  assert.throws(() => parseTx(concat(bytes, new Uint8Array(1))), isCode('trailing-bytes'));
  assert.throws(() => serializeTx({ ...known, from: new Uint8Array(31) }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...known, from: alice.publicKey }), isCode('bad-tx-field'));
  assert.throws(() => serializeTx({ ...known, memo: new Uint8Array(81) }), isCode('bad-tx-field'));
});

// 5355 = the old 5323 plus the 32 byte backup hash. 16366 and 16426 are worked out above.
test('sizes with an empty memo are 5,355, 3,403 and 16,366 bytes', () => {
  assert.equal(txSize(signTransfer(reg, alice, { nonce: 0, to: bob, amount: 1n, fee: 0n })), 5355);
  assert.equal(txSize(signKnownKeyTransfer(reg, alice, { nonce: 0, to: bob, amount: 1n, fee: 0n })), 3403);
  assert.equal(txSize({ ...backupTransfer, memo: new Uint8Array(0) }), 16366);
  assert.equal(txSize(backupRelease), 16426);
  assert.equal(txSize(release), 5415);
});

test('minFee is 1,000 paws per byte: 0.05355, 0.03403 and 0.16366 LMEOW', () => {
  assert.equal(reg.minFeePerByte, 1000n);
  assert.equal(minFee(reg, 1000), COIN / 100n);
  assert.equal(minFee(reg, 5355), 5_355_000n);
  const t0 = signTransfer(reg, alice, { nonce: 0, to: bob, amount: 1n, fee: 0n });
  const t2 = signKnownKeyTransfer(reg, alice, { nonce: 0, to: bob, amount: 1n, fee: 0n });
  const t3 = { ...backupTransfer, memo: new Uint8Array(0) };
  assert.equal(minFeeForTx(reg, t0), 5_355_000n);
  assert.equal(minFeeForTx(reg, t2), 3_403_000n);
  assert.equal(minFeeForTx(reg, t3), 16_366_000n);
  assert.equal(Number(minFeeForTx(reg, t0)) / Number(COIN), 0.05355);
  assert.equal(Number(minFeeForTx(reg, t2)) / Number(COIN), 0.03403);
  assert.equal(Number(minFeeForTx(reg, t3)) / Number(COIN), 0.16366);
  assert.equal(minFeeForTx(reg, { ...t2, signature: new Uint8Array(0) }), 3_403_000n);
  assert.equal(minFeeForTx(reg, { ...t3, signature: new Uint8Array(0) }), 16_366_000n);
  assert.equal(minFeeForTx(reg, { ...t2, memo: new Uint8Array(80) }), 3_483_000n);
  assert.throws(() => minFee(reg, -1));
});

test('type 2 verifies only against the stored key for its from address', () => {
  assert.ok(verifyTxSignature(reg, known, alice.publicKey));
  assert.ok(!verifyTxSignature(reg, known));
  assert.ok(!verifyTxSignature(reg, known, reserve.publicKey));
  assert.ok(!verifyTxSignature(testnet, known, alice.publicKey));
  const changes: Partial<KnownKeyTransferTx>[] = [
    { nonce: 10 },
    { from: bob },
    { to: flipped(bob) },
    { amount: known.amount + 1n },
    { fee: known.fee + 1n },
    { memo: utf8('agaim') },
    { signature: flipped(known.signature, 7) },
  ];
  for (const c of changes) assert.ok(!verifyTxSignature(reg, { ...known, ...c }, alice.publicKey), Object.keys(c)[0]);
});

test('a signature cannot move between type 0 and type 2', () => {
  const t0 = signTransfer(reg, alice, { nonce: 1, to: bob, amount: 5n, fee: 6n });
  const t2 = signKnownKeyTransfer(reg, alice, { nonce: 1, to: bob, amount: 5n, fee: 6n });
  assert.ok(!verifyTxSignature(reg, { ...t2, signature: t0.signature }, alice.publicKey));
  assert.ok(!verifyTxSignature(reg, { ...t0, signature: t2.signature }));
});

test('txToJson for type 2', () => {
  const j = txToJson(reg, known);
  assert.equal(j.type, 2);
  assert.deepEqual(decodeAddress(reg, j.from as string), alice.address);
  assert.equal(j.fee, '34030');
  assert.equal(j.fromPubKey, undefined);
  assert.equal(txFee(known), 34_030n);
});
