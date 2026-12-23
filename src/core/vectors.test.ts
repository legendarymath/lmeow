// Fixed known answers. Every value in vectors.json was made once by
// scripts/make-vectors.ts and is now part of the rules. A changed value here
// means key derivation, addresses, transaction bytes, signing hashes or ids
// changed, which moves every address or splits the chain. It is a rule change,
// never a value to update casually. Find the cause before rebuilding the file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_shake_192s } from '@noble/post-quantum/slh-dsa.js';
import { mnemonicToSeedSync } from '@scure/bip39';
import {
  Writer,
  addressOf,
  backupKeyHash,
  backupVerify,
  decodeAddress,
  devSecretKeys,
  encodeAddress,
  everydayKeyHash,
  fromHex,
  genesisBlock,
  genesisId,
  getParams,
  keyFromMnemonic,
  keyFromSeed,
  parseTx,
  serializeTx,
  sha3,
  tagged,
  toHex,
  txId,
  txSender,
  txSigningHash,
  utf8,
  verify,
  verifyCert,
  verifyCheckpoint,
  verifyTxSignature,
  walletKeyFromSeed,
  founderKeys,
} from './index.ts';
import type { NetworkName, Tx, WalletKey } from './index.ts';

const v = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8'));
const NETWORKS: NetworkName[] = ['main', 'testnet', 'regtest'];
// main has no founder keys yet, so it has no first block, no signing hash and no transaction vectors.
const TX_NETWORKS: NetworkName[] = ['testnet', 'regtest'];

// A wallet key takes about 0.35 s, so the two phrase keys are made once.
const phraseKeys: WalletKey[] = [0, 1].map((i) => keyFromMnemonic(v.phrase, i));
const key = phraseKeys[0];

test('the fixture uses the public BIP39 test phrase', () => {
  assert.equal(v.phrase, Array(23).fill('abandon').concat('art').join(' '));
});

test('key seeds, both key hashes, backup keys, address hashes and address texts match the fixed answers', () => {
  const seed = mnemonicToSeedSync(v.phrase);
  assert.equal(v.keys.length, 2);
  // Computed by hand with the libraries alone, before the core code was changed.
  assert.equal(v.keys[0].addressHash, '671d068b0554966946400b28f399dd00b0157916230d6ab7dfed5e45356fce94');
  for (const k of v.keys) {
    const keySeed = tagged('LMEOW-KEY-v1', seed, new Writer().u32(k.index).finish());
    assert.equal(toHex(keySeed), k.keySeed, `key seed at index ${k.index}`);
    const kp = phraseKeys[k.index];
    assert.equal(toHex(kp.publicKey), toHex(keyFromSeed(keySeed).publicKey));
    assert.equal(toHex(kp.backupPublicKey), k.backupPublicKey, `backup key at index ${k.index}`);
    assert.equal(toHex(everydayKeyHash(kp.publicKey)), k.everydayKeyHash, `everyday key hash at index ${k.index}`);
    assert.equal(toHex(backupKeyHash(kp.backupPublicKey)), k.backupKeyHash, `backup key hash at index ${k.index}`);
    assert.equal(toHex(kp.address), k.addressHash, `address hash at index ${k.index}`);
    assert.equal(toHex(addressOf(kp.publicKey, fromHex(k.backupPublicKey))), k.addressHash);
    for (const n of NETWORKS) {
      const params = getParams(n);
      assert.equal(encodeAddress(params, fromHex(k.addressHash)), k.address[n], `${n} address at index ${k.index}`);
      assert.equal(toHex(decodeAddress(params, k.address[n])), k.addressHash);
    }
  }
  assert.equal(toHex(walletKeyFromSeed(fromHex(v.keys[1].keySeed)).address), v.keys[1].addressHash);
});

test('the first block extra field and the genesis id of regtest and testnet match the fixed answers', () => {
  assert.deepEqual(Object.keys(v.genesis).sort(), ['regtest', 'testnet']);
  for (const n of TX_NETWORKS) {
    const params = getParams(n);
    assert.equal(toHex(genesisBlock(params).header.extra), v.genesis[n].extra, `${n} extra`);
    assert.equal(toHex(genesisId(params)), v.genesis[n].id, `${n} genesis id`);
  }
});

function buildTx(f: any): Tx {
  const to = fromHex(f.to);
  const signature = new Uint8Array(0);
  const amount = BigInt(f.amount);
  switch (f.type) {
    case 0:
      return { version: 1, type: 0, nonce: f.nonce, fromPubKey: key.publicKey, fromBackupHash: backupKeyHash(key.backupPublicKey), to, amount, fee: BigInt(f.fee), memo: fromHex(f.memo), signature };
    case 1:
      return { version: 1, type: 1, nonce: f.nonce, fromPubKey: key.publicKey, fromBackupHash: backupKeyHash(key.backupPublicKey), to, amount, burnId: fromHex(f.burnId), burnTickets: BigInt(f.burnTickets), signature };
    case 2:
      return { version: 1, type: 2, nonce: f.nonce, from: key.address, to, amount, fee: BigInt(f.fee), memo: fromHex(f.memo), signature };
    case 3:
      return { version: 1, type: 3, nonce: f.nonce, fromKeyHash: everydayKeyHash(key.publicKey), fromBackupPubKey: key.backupPublicKey, to, amount, fee: BigInt(f.fee), memo: fromHex(f.memo), signature };
    default:
      return { version: 1, type: 4, nonce: f.nonce, fromKeyHash: everydayKeyHash(key.publicKey), fromBackupPubKey: key.backupPublicKey, to, amount, burnId: fromHex(f.burnId), burnTickets: BigInt(f.burnTickets), signature };
  }
}

test('transaction bytes, signing hashes and ids match the fixed answers for types 0, 1, 2 on both test networks', () => {
  assert.equal(v.txs.length, 6);
  for (const n of TX_NETWORKS) {
    assert.deepEqual(v.txs.filter((t: any) => t.network === n).map((t: any) => t.type), [0, 1, 2]);
  }
  for (const f of v.txs) {
    const where = `${f.network} type ${f.type}`;
    const params = getParams(f.network);
    const tx = buildTx(f);
    assert.equal(f.to, toHex(phraseKeys[1].address));
    assert.equal(toHex(serializeTx(tx, false)), f.unsigned, `unsigned bytes, ${where}`);
    assert.equal(toHex(txSigningHash(params, tx)), f.signingHash, `signing hash, ${where}`);
    tx.signature = fromHex(f.signature);
    assert.equal(toHex(txId(tx)), f.txid, `transaction id, ${where}`);
    assert.equal(toHex(txSender(tx)), v.keys[0].addressHash, `sender, ${where}`);
    assert.equal(verify(tx.signature, fromHex(f.signingHash), key.publicKey), true, `verify, ${where}`);
    assert.equal(verifyTxSignature(params, tx, key.publicKey), true, `verifyTxSignature, ${where}`);
  }
});

test('one type 3 and one type 4 match the fixed answers: unsigned bytes, signing hash, full bytes, signature hash and id', () => {
  assert.deepEqual(v.backupTxs.map((t: any) => [t.network, t.type]), [['regtest', 3], ['regtest', 4]]);
  for (const f of v.backupTxs) {
    const where = `type ${f.type}`;
    const params = getParams(f.network);
    const tx = buildTx(f);
    assert.equal(toHex(serializeTx(tx, false)), f.unsigned, `unsigned bytes, ${where}`);
    assert.equal(toHex(txSigningHash(params, tx)), f.signingHash, `signing hash, ${where}`);
    const bytes = fromHex(f.bytes);
    assert.equal(bytes.length, f.type === 3 ? 16366 + fromHex(f.memo).length : 16426);
    const parsed = parseTx(bytes);
    tx.signature = parsed.signature;
    assert.deepEqual(parsed, tx, `parsed bytes, ${where}`);
    assert.equal(toHex(serializeTx(parsed)), f.bytes);
    assert.equal(toHex(sha3(tx.signature)), f.signatureSha3, `signature hash, ${where}`);
    assert.equal(toHex(txId(tx)), f.txid, `transaction id, ${where}`);
    assert.equal(toHex(sha3(bytes)), f.txid);
    assert.equal(toHex(txSender(tx)), v.keys[0].addressHash, `sender, ${where}`);
    assert.equal(backupVerify(tx.signature, fromHex(f.signingHash), key.backupPublicKey), true, `backupVerify, ${where}`);
    assert.equal(verifyTxSignature(params, tx), true, `verifyTxSignature, ${where}`);
  }
});

test('deterministic signing reproduces the stored signatures', () => {
  for (const f of v.txs.filter((t: any) => t.network === 'regtest')) {
    assert.equal(toHex(ml_dsa65.sign(fromHex(f.signingHash), key.secretKey, { extraEntropy: false })), f.signature, `type ${f.type}`);
  }
  // About 3 s each.
  for (const f of v.backupTxs) {
    const sig = slh_dsa_shake_192s.sign(fromHex(f.signingHash), key.backupSecretKey, { extraEntropy: false });
    assert.equal(toHex(sha3(sig)), f.signatureSha3, `type ${f.type}`);
  }
});

test('a stored signature is refused under another network and under another signing hash', () => {
  const reg0 = v.txs.find((t: any) => t.network === 'regtest' && t.type === 0);
  const test0 = v.txs.find((t: any) => t.network === 'testnet' && t.type === 0);
  assert.equal(verify(fromHex(reg0.signature), fromHex(test0.signingHash), key.publicKey), false);
  const tx = buildTx(reg0);
  tx.signature = fromHex(reg0.signature);
  assert.equal(verifyTxSignature(getParams('testnet'), tx, key.publicKey), false);
  assert.equal(verifyTxSignature(getParams('main'), tx, key.publicKey), false);
  for (const f of v.backupTxs) {
    const b = parseTx(fromHex(f.bytes));
    assert.equal(verifyTxSignature(getParams('testnet'), b), false, `type ${f.type} on testnet`);
  }
});

test('the checkpoint and certificate signing hashes match the fixed answers', () => {
  const params = getParams(v.checkpoint.network);
  const dev = devSecretKeys(params);
  const magic = utf8(params.magic);
  const c = v.checkpoint;
  const cpHash = tagged('LMEOW-CHECKPOINT-v1', magic, new Writer().u64(c.height).finish(), fromHex(c.blockId), new Writer().u32(c.keySerial).finish());
  assert.equal(toHex(cpHash), c.signingHash);
  assert.equal(verify(fromHex(c.signature), cpHash, dev.checkpoint.publicKey), true);

  const k = v.cert;
  assert.equal(toHex(sha3(dev.checkpoint.publicKey)), k.checkpointPubKeyHash);
  const certHash = tagged('LMEOW-CKPT-KEY-v1', magic, new Writer().u32(k.serial).finish(), dev.checkpoint.publicKey, new Writer().u64(k.validFromHeight).finish());
  assert.equal(toHex(certHash), k.signingHash);
  assert.equal(verify(fromHex(k.signature), certHash, dev.master.publicKey), true);

  // The core builds these hashes privately. Its verifiers accepting the
  // stored signatures ties the core's hashes to the fixed answers.
  const cert = { serial: k.serial, checkpointPubKey: dev.checkpoint.publicKey, validFromHeight: k.validFromHeight, signature: fromHex(k.signature) };
  assert.equal(verifyCert(params, cert, founderKeys(params).masterPubKey), true);
  const cp = { height: c.height, blockId: fromHex(c.blockId), keySerial: c.keySerial, signature: fromHex(c.signature) };
  assert.equal(verifyCheckpoint(params, cp, cert), true);
  assert.equal(verifyCheckpoint(params, { ...cp, height: c.height + 1 }, cert), false);
});
