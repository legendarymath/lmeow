import type {
  BackupReleaseTx,
  BackupTransferTx,
  Bytes,
  KnownKeyTransferTx,
  ReserveReleaseTx,
  TransferTx,
  Tx,
  WalletKey,
} from './types.ts';
import type { Params } from './params.ts';
import {
  BACKUP_PUBKEY_BYTES,
  BACKUP_SIG_BYTES,
  BURN_ID_BYTES,
  HASH_BYTES,
  PUBKEY_BYTES,
  SIG_BYTES,
  backupEraAt,
  getParams,
  minFee,
} from './params.ts';
import { Reader, Writer, toHex, utf8 } from './bytes.ts';
import { sha3, tagged } from './hash.ts';
import { backupSign, backupVerify, sign, verify } from './keys.ts';
import { addressFromHashes, backupKeyHash, encodeAddress, everydayKeyHash } from './address.ts';
import { ConsensusError } from './errors.ts';
import { genesisId } from './genesis.ts';

// The five transaction types. See rattle/RULES_FORMAT.md, F5.
//   0  first transfer        everyday era   shows the everyday key and the backup key's hash
//   1  release               everyday era   from the reserve, same two fields
//   2  known key transfer    everyday era   the chain already stores the sender's everyday key
//   3  backup transfer       backup era     shows the everyday key's hash and the backup key
//   4  backup release        backup era     from the reserve, same two fields
const TX_VERSION = 1;
const TYPE_TRANSFER = 0;
const TYPE_RESERVE_RELEASE = 1;
const TYPE_KNOWN_KEY_TRANSFER = 2;
const TYPE_BACKUP_TRANSFER = 3;
const TYPE_BACKUP_RELEASE = 4;
// parseTx takes no params, and every network shares this limit.
const MEMO_LIMIT = getParams('main').maxMemoBytes;

function checkSize(name: string, b: Bytes, size: number): void {
  if (!(b instanceof Uint8Array) || b.length !== size) {
    throw new ConsensusError('bad-tx-field', `${name} must be ${size} bytes`);
  }
}

// A release moves coins out of the reserve. Everything else is a transfer.
export function isRelease(tx: Tx): tx is ReserveReleaseTx | BackupReleaseTx {
  return tx.type === TYPE_RESERVE_RELEASE || tx.type === TYPE_BACKUP_RELEASE;
}

// True for the two types that are signed with the backup key.
export function isBackupTx(tx: Tx): tx is BackupTransferTx | BackupReleaseTx {
  return tx.type === TYPE_BACKUP_TRANSFER || tx.type === TYPE_BACKUP_RELEASE;
}

// The exact length of the signature a transaction of this type carries.
export function txSignatureBytes(type: number): number {
  return type === TYPE_BACKUP_TRANSFER || type === TYPE_BACKUP_RELEASE ? BACKUP_SIG_BYTES : SIG_BYTES;
}

export function serializeTx(tx: Tx, withSignature = true): Bytes {
  if (tx.version !== TX_VERSION) throw new ConsensusError('bad-tx-version', `unknown tx version ${tx.version}`);
  const w = new Writer().u8(tx.version).u8(tx.type).u64(tx.nonce);
  if (tx.type === TYPE_KNOWN_KEY_TRANSFER) {
    checkSize('from', tx.from, HASH_BYTES);
    w.bytes(tx.from);
  } else if (tx.type === TYPE_TRANSFER || tx.type === TYPE_RESERVE_RELEASE) {
    checkSize('fromPubKey', tx.fromPubKey, PUBKEY_BYTES);
    checkSize('fromBackupHash', tx.fromBackupHash, HASH_BYTES);
    w.bytes(tx.fromPubKey).bytes(tx.fromBackupHash);
  } else if (tx.type === TYPE_BACKUP_TRANSFER || tx.type === TYPE_BACKUP_RELEASE) {
    checkSize('fromKeyHash', tx.fromKeyHash, HASH_BYTES);
    checkSize('fromBackupPubKey', tx.fromBackupPubKey, BACKUP_PUBKEY_BYTES);
    w.bytes(tx.fromKeyHash).bytes(tx.fromBackupPubKey);
  } else {
    throw new ConsensusError('bad-tx-type', `unknown tx type ${(tx as { type: unknown }).type}`);
  }
  checkSize('to', tx.to, HASH_BYTES);
  w.bytes(tx.to).u64(tx.amount);
  if (tx.type === TYPE_RESERVE_RELEASE || tx.type === TYPE_BACKUP_RELEASE) {
    checkSize('burnId', tx.burnId, BURN_ID_BYTES);
    w.bytes(tx.burnId).u64(tx.burnTickets);
  } else {
    if (tx.memo.length > MEMO_LIMIT) throw new ConsensusError('bad-tx-field', `memo over ${MEMO_LIMIT} bytes`);
    w.u64(tx.fee).varBytes(tx.memo);
  }
  if (withSignature) {
    checkSize('signature', tx.signature, txSignatureBytes(tx.type));
    w.bytes(tx.signature);
  }
  return w.finish();
}

export function readTx(r: Reader): Tx {
  const version = r.u8();
  if (version !== TX_VERSION) throw new ConsensusError('bad-tx-version', `unknown tx version ${version}`);
  const type = r.u8();
  if (type < TYPE_TRANSFER || type > TYPE_BACKUP_RELEASE) {
    throw new ConsensusError('bad-tx-type', `unknown tx type ${type}`);
  }
  const nonce = r.u64n();
  if (type === TYPE_KNOWN_KEY_TRANSFER) {
    const from = r.bytes(HASH_BYTES);
    const to = r.bytes(HASH_BYTES);
    const amount = r.u64();
    const fee = r.u64();
    const memo = r.varBytes(MEMO_LIMIT);
    const signature = r.bytes(SIG_BYTES);
    return { version: 1, type: 2, nonce, from, to, amount, fee, memo, signature };
  }
  if (type === TYPE_TRANSFER || type === TYPE_RESERVE_RELEASE) {
    const fromPubKey = r.bytes(PUBKEY_BYTES);
    const fromBackupHash = r.bytes(HASH_BYTES);
    const to = r.bytes(HASH_BYTES);
    const amount = r.u64();
    if (type === TYPE_TRANSFER) {
      const fee = r.u64();
      const memo = r.varBytes(MEMO_LIMIT);
      const signature = r.bytes(SIG_BYTES);
      return { version: 1, type: 0, nonce, fromPubKey, fromBackupHash, to, amount, fee, memo, signature };
    }
    const burnId = r.bytes(BURN_ID_BYTES);
    const burnTickets = r.u64();
    const signature = r.bytes(SIG_BYTES);
    return { version: 1, type: 1, nonce, fromPubKey, fromBackupHash, to, amount, burnId, burnTickets, signature };
  }
  const fromKeyHash = r.bytes(HASH_BYTES);
  const fromBackupPubKey = r.bytes(BACKUP_PUBKEY_BYTES);
  const to = r.bytes(HASH_BYTES);
  const amount = r.u64();
  if (type === TYPE_BACKUP_TRANSFER) {
    const fee = r.u64();
    const memo = r.varBytes(MEMO_LIMIT);
    const signature = r.bytes(BACKUP_SIG_BYTES);
    return { version: 1, type: 3, nonce, fromKeyHash, fromBackupPubKey, to, amount, fee, memo, signature };
  }
  const burnId = r.bytes(BURN_ID_BYTES);
  const burnTickets = r.u64();
  const signature = r.bytes(BACKUP_SIG_BYTES);
  return { version: 1, type: 4, nonce, fromKeyHash, fromBackupPubKey, to, amount, burnId, burnTickets, signature };
}

export function parseTx(bytes: Bytes): Tx {
  const r = new Reader(bytes);
  const tx = readTx(r);
  r.assertDone();
  return tx;
}

export function txId(tx: Tx): Bytes {
  return sha3(serializeTx(tx));
}

export function txSize(tx: Tx): number {
  return serializeTx(tx).length;
}

// The signature length is fixed per type, so this works on an unsigned transaction too.
export function minFeeForTx(params: Params, tx: Tx): bigint {
  return minFee(params, serializeTx(tx, false).length + txSignatureBytes(tx.type));
}

// The address a transaction spends from. Types 0, 1, 3 and 4 carry the two
// halves of the address, so they can only spend from the address their own
// keys hash to.
export function txSender(tx: Tx): Bytes {
  if (tx.type === TYPE_KNOWN_KEY_TRANSFER) return tx.from;
  if (tx.type === TYPE_BACKUP_TRANSFER || tx.type === TYPE_BACKUP_RELEASE) {
    return addressFromHashes(tx.fromKeyHash, backupKeyHash(tx.fromBackupPubKey));
  }
  return addressFromHashes(everydayKeyHash(tx.fromPubKey), tx.fromBackupHash);
}

// What a signature covers: the network's name, the id of its first block and
// every byte of the transaction except the signature.
export function txSigningHash(params: Params, tx: Tx): Bytes {
  return tagged('LMEOW-TX-v1', utf8(params.magic), genesisId(params), serializeTx(tx, false));
}

export interface TransferFields {
  nonce: number;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  memo?: Bytes;
}

export interface ReleaseFields {
  nonce: number;
  to: Bytes;
  amount: bigint;
  burnId: Bytes;
  burnTickets: bigint;
}

const NO_BYTES = new Uint8Array(0);

export function signTransfer(params: Params, key: WalletKey, f: TransferFields): TransferTx {
  const tx: TransferTx = {
    version: 1,
    type: 0,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: f.to,
    amount: f.amount,
    fee: f.fee,
    memo: f.memo ?? NO_BYTES,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signReserveRelease(params: Params, key: WalletKey, f: ReleaseFields): ReserveReleaseTx {
  const tx: ReserveReleaseTx = {
    version: 1,
    type: 1,
    nonce: f.nonce,
    fromPubKey: key.publicKey,
    fromBackupHash: backupKeyHash(key.backupPublicKey),
    to: f.to,
    amount: f.amount,
    burnId: f.burnId,
    burnTickets: f.burnTickets,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

export function signKnownKeyTransfer(params: Params, key: WalletKey, f: TransferFields): KnownKeyTransferTx {
  const tx: KnownKeyTransferTx = {
    version: 1,
    type: 2,
    nonce: f.nonce,
    from: key.address,
    to: f.to,
    amount: f.amount,
    fee: f.fee,
    memo: f.memo ?? NO_BYTES,
    signature: NO_BYTES,
  };
  tx.signature = sign(txSigningHash(params, tx), key.secretKey);
  return tx;
}

// Backup signatures take a few seconds to make.
export function signBackupTransfer(params: Params, key: WalletKey, f: TransferFields): BackupTransferTx {
  const tx: BackupTransferTx = {
    version: 1,
    type: 3,
    nonce: f.nonce,
    fromKeyHash: everydayKeyHash(key.publicKey),
    fromBackupPubKey: key.backupPublicKey,
    to: f.to,
    amount: f.amount,
    fee: f.fee,
    memo: f.memo ?? NO_BYTES,
    signature: NO_BYTES,
  };
  tx.signature = backupSign(txSigningHash(params, tx), key.backupSecretKey);
  return tx;
}

export function signBackupRelease(params: Params, key: WalletKey, f: ReleaseFields): BackupReleaseTx {
  const tx: BackupReleaseTx = {
    version: 1,
    type: 4,
    nonce: f.nonce,
    fromKeyHash: everydayKeyHash(key.publicKey),
    fromBackupPubKey: key.backupPublicKey,
    to: f.to,
    amount: f.amount,
    burnId: f.burnId,
    burnTickets: f.burnTickets,
    signature: NO_BYTES,
  };
  tx.signature = backupSign(txSigningHash(params, tx), key.backupSecretKey);
  return tx;
}

// A transfer of the right type for a block at `height`: type 3 in the backup
// era, otherwise type 2 when the chain already stores the sender's everyday
// key, otherwise type 0.
export function signPayment(
  params: Params,
  key: WalletKey,
  at: { height: number; keyKnown: boolean },
  f: TransferFields,
): TransferTx | KnownKeyTransferTx | BackupTransferTx {
  if (backupEraAt(params, at.height)) return signBackupTransfer(params, key, f);
  return at.keyKnown ? signKnownKeyTransfer(params, key, f) : signTransfer(params, key, f);
}

// A release of the right type for a block at `height`: type 4 in the backup era, otherwise type 1.
export function signRelease(params: Params, key: WalletKey, height: number, f: ReleaseFields): ReserveReleaseTx | BackupReleaseTx {
  return backupEraAt(params, height) ? signBackupRelease(params, key, f) : signReserveRelease(params, key, f);
}

// Type 2 carries no public key: pass the key the chain stores for tx.from.
// The other types carry their own key and ignore storedPubKey. This checks
// the signature only. Whether the type is allowed at a height is checkTxEra's job.
export function verifyTxSignature(params: Params, tx: Tx, storedPubKey?: Bytes): boolean {
  let hash: Bytes;
  try {
    hash = txSigningHash(params, tx);
  } catch {
    return false;
  }
  if (tx.type === TYPE_BACKUP_TRANSFER || tx.type === TYPE_BACKUP_RELEASE) {
    return backupVerify(tx.signature, hash, tx.fromBackupPubKey);
  }
  if (tx.type === TYPE_KNOWN_KEY_TRANSFER) {
    if (!storedPubKey) return false;
    return verify(tx.signature, hash, storedPubKey);
  }
  return verify(tx.signature, hash, tx.fromPubKey);
}

export function txFee(tx: Tx): bigint {
  return isRelease(tx) ? 0n : tx.fee;
}

export function txToJson(params: Params, tx: Tx): Record<string, unknown> {
  const common = {
    id: toHex(txId(tx)),
    version: tx.version,
    type: tx.type,
    nonce: tx.nonce,
    from: encodeAddress(params, txSender(tx)),
    to: encodeAddress(params, tx.to),
    amount: tx.amount.toString(),
    fee: txFee(tx).toString(),
  };
  const keys =
    tx.type === TYPE_KNOWN_KEY_TRANSFER
      ? {}
      : tx.type === TYPE_BACKUP_TRANSFER || tx.type === TYPE_BACKUP_RELEASE
        ? { fromKeyHash: toHex(tx.fromKeyHash), fromBackupPubKey: toHex(tx.fromBackupPubKey) }
        : { fromPubKey: toHex(tx.fromPubKey), fromBackupHash: toHex(tx.fromBackupHash) };
  const body = isRelease(tx) ? { burnId: toHex(tx.burnId), burnTickets: tx.burnTickets.toString() } : { memo: toHex(tx.memo) };
  return { ...common, ...keys, ...body, signature: toHex(tx.signature) };
}
