// Rebuilds src/core/vectors.json, the fixed known answers that
// src/core/vectors.test.ts checks. Run: node scripts/make-vectors.ts
// A changed value in the output means a consensus or wallet rule changed.
// Never rebuild the file to make a failing test pass without finding out why.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_shake_192s } from '@noble/post-quantum/slh-dsa.js';
import { mnemonicToSeedSync } from '@scure/bip39';
import {
  Writer,
  backupKeyHash,
  devSecretKeys,
  encodeAddress,
  everydayKeyHash,
  fromHex,
  genesisBlock,
  genesisId,
  getParams,
  keyFromMnemonic,
  serializeTx,
  sha3,
  tagged,
  toHex,
  txId,
  txSigningHash,
  utf8,
} from '../src/core/index.ts';
import type { Bytes, NetworkName, Tx, WalletKey } from '../src/core/index.ts';

// The public BIP39 test phrase. It holds no value on any network.
const PHRASE = Array(23).fill('abandon').concat('art').join(' ');
const NETWORKS: NetworkName[] = ['main', 'testnet', 'regtest'];
// main has no founder keys yet, so it has no first block and no signing hash.
// Transactions are pinned on the two test networks.
const TX_NETWORKS: NetworkName[] = ['testnet', 'regtest'];

// Signing with extraEntropy false is deterministic, so this file can be rebuilt.
// The wallet and the node keep signing with fresh randomness.
function signFixed(hash: Bytes, secretKey: Bytes): Bytes {
  return ml_dsa65.sign(hash, secretKey, { extraEntropy: false });
}

// The deterministic form of SLH-DSA (FIPS 205 uses PK.seed in place of fresh randomness).
function backupSignFixed(hash: Bytes, backupSecretKey: Bytes): Bytes {
  return slh_dsa_shake_192s.sign(hash, backupSecretKey, { extraEntropy: false });
}

function fill(n: number, b: number): Bytes {
  return new Uint8Array(n).fill(b);
}

const phraseKeys: WalletKey[] = [0, 1].map((index) => keyFromMnemonic(PHRASE, index));

function keyVectors() {
  const seed = mnemonicToSeedSync(PHRASE);
  return [0, 1].map((index) => {
    const keySeed = tagged('LMEOW-KEY-v1', seed, new Writer().u32(index).finish());
    const key = phraseKeys[index];
    const address: Record<string, string> = {};
    for (const n of NETWORKS) address[n] = encodeAddress(getParams(n), key.address);
    return {
      index,
      keySeed: toHex(keySeed),
      everydayKeyHash: toHex(everydayKeyHash(key.publicKey)),
      backupPublicKey: toHex(key.backupPublicKey),
      backupKeyHash: toHex(backupKeyHash(key.backupPublicKey)),
      addressHash: toHex(key.address),
      address,
    };
  });
}

function genesisVectors() {
  const out: Record<string, { extra: string; id: string }> = {};
  for (const n of TX_NETWORKS) {
    const params = getParams(n);
    out[n] = { extra: toHex(genesisBlock(params).header.extra), id: toHex(genesisId(params)) };
  }
  return out;
}

function txVectors() {
  const key = phraseKeys[0];
  const to = phraseKeys[1].address;
  const out = [];
  for (const network of TX_NETWORKS) {
    const params = getParams(network);
    const inputs = [
      { type: 0, nonce: 7, amount: '123456789', fee: '5359000', memo: toHex(utf8('meow')) },
      { type: 1, nonce: 3, amount: '100000000', burnId: toHex(fill(64, 0xab)), burnTickets: '2000000' },
      { type: 2, nonce: 8, amount: '987654321', fee: '3403000', memo: '' },
    ];
    for (const f of inputs) {
      let tx: Tx;
      if (f.type === 0) {
        tx = { version: 1, type: 0, nonce: f.nonce, fromPubKey: key.publicKey, fromBackupHash: backupKeyHash(key.backupPublicKey), to, amount: BigInt(f.amount), fee: BigInt(f.fee!), memo: fromHex(f.memo!), signature: new Uint8Array(0) };
      } else if (f.type === 1) {
        tx = { version: 1, type: 1, nonce: f.nonce, fromPubKey: key.publicKey, fromBackupHash: backupKeyHash(key.backupPublicKey), to, amount: BigInt(f.amount), burnId: fromHex(f.burnId!), burnTickets: BigInt(f.burnTickets!), signature: new Uint8Array(0) };
      } else {
        tx = { version: 1, type: 2, nonce: f.nonce, from: key.address, to, amount: BigInt(f.amount), fee: BigInt(f.fee!), memo: fromHex(f.memo!), signature: new Uint8Array(0) };
      }
      const signingHash = txSigningHash(params, tx);
      tx.signature = signFixed(signingHash, key.secretKey);
      out.push({
        network,
        ...f,
        to: toHex(to),
        unsigned: toHex(serializeTx(tx, false)),
        signingHash: toHex(signingHash),
        signature: toHex(tx.signature),
        txid: toHex(txId(tx)),
      });
    }
  }
  return out;
}

// One type 3 and one type 4 on regtest, signed with the backup key of the phrase at index 0.
// bytes holds the whole transaction, signature included.
function backupTxVectors() {
  const key = phraseKeys[0];
  const to = phraseKeys[1].address;
  const network: NetworkName = 'regtest';
  const params = getParams(network);
  const inputs = [
    { type: 3, nonce: 11, amount: '555555555', fee: '16370000', memo: toHex(utf8('meow')) },
    { type: 4, nonce: 12, amount: '50000000', burnId: toHex(fill(64, 0xcd)), burnTickets: '1000000' },
  ];
  return inputs.map((f) => {
    const tx: Tx = f.type === 3
      ? { version: 1, type: 3, nonce: f.nonce, fromKeyHash: everydayKeyHash(key.publicKey), fromBackupPubKey: key.backupPublicKey, to, amount: BigInt(f.amount), fee: BigInt(f.fee!), memo: fromHex(f.memo!), signature: new Uint8Array(0) }
      : { version: 1, type: 4, nonce: f.nonce, fromKeyHash: everydayKeyHash(key.publicKey), fromBackupPubKey: key.backupPublicKey, to, amount: BigInt(f.amount), burnId: fromHex(f.burnId!), burnTickets: BigInt(f.burnTickets!), signature: new Uint8Array(0) };
    const signingHash = txSigningHash(params, tx);
    tx.signature = backupSignFixed(signingHash, key.backupSecretKey);
    return {
      network,
      ...f,
      to: toHex(to),
      unsigned: toHex(serializeTx(tx, false)),
      signingHash: toHex(signingHash),
      signatureSha3: toHex(sha3(tx.signature)),
      txid: toHex(txId(tx)),
      bytes: toHex(serializeTx(tx)),
    };
  });
}

// Both hashes are built here from the text of docs/SPEC.md section 6. The
// test also checks them through verifyCheckpoint and verifyCert in core.
function checkpointVectors() {
  const params = getParams('regtest');
  const dev = devSecretKeys(params);
  const magic = utf8(params.magic);
  const height = 1230;
  const blockId = fill(32, 0x5a);
  const keySerial = 4;
  const cpHash = tagged('LMEOW-CHECKPOINT-v1', magic, new Writer().u64(height).finish(), blockId, new Writer().u32(keySerial).finish());
  const serial = 4;
  const validFromHeight = 1000;
  const certHash = tagged('LMEOW-CKPT-KEY-v1', magic, new Writer().u32(serial).finish(), dev.checkpoint.publicKey, new Writer().u64(validFromHeight).finish());
  return {
    checkpoint: {
      network: 'regtest',
      height,
      blockId: toHex(blockId),
      keySerial,
      signingHash: toHex(cpHash),
      signature: toHex(signFixed(cpHash, dev.checkpoint.secretKey)),
    },
    cert: {
      network: 'regtest',
      serial,
      checkpointPubKeyHash: toHex(sha3(dev.checkpoint.publicKey)),
      validFromHeight,
      signingHash: toHex(certHash),
      signature: toHex(signFixed(certHash, dev.master.secretKey)),
    },
  };
}

const vectors = {
  note: 'Fixed known answers for LMEOW. Rebuild with node scripts/make-vectors.ts. A changed value is a rule change.',
  phrase: PHRASE,
  keys: keyVectors(),
  genesis: genesisVectors(),
  txs: txVectors(),
  backupTxs: backupTxVectors(),
  ...checkpointVectors(),
};

const path = fileURLToPath(new URL('../src/core/vectors.json', import.meta.url));
writeFileSync(path, JSON.stringify(vectors, null, 1) + '\n');
console.log(`wrote ${path}`);
