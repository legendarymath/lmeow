import { bech32m } from '@scure/base';
import type { Bytes } from './types.ts';
import type { Params } from './params.ts';
import { BACKUP_PUBKEY_BYTES, HASH_BYTES, PUBKEY_BYTES } from './params.ts';
import { tagged } from './hash.ts';
import { ConsensusError } from './errors.ts';

const ADDRESS_VERSION = 0x00;

function need(name: string, b: Bytes, size: number): void {
  if (!(b instanceof Uint8Array) || b.length !== size) throw new ConsensusError('bad-key', `${name} must be ${size} bytes`);
}

// An address commits to two keys. Each key hash carries the name of its
// signature scheme, so a key of one scheme can never stand in for the other.

// The hash of an everyday public key (ML-DSA-65).
export function everydayKeyHash(publicKey: Bytes): Bytes {
  need('everyday public key', publicKey, PUBKEY_BYTES);
  return tagged('LMEOW-PK-ML-DSA-65', publicKey);
}

// The hash of a backup public key (SLH-DSA-SHAKE-192s).
export function backupKeyHash(backupPublicKey: Bytes): Bytes {
  need('backup public key', backupPublicKey, BACKUP_PUBKEY_BYTES);
  return tagged('LMEOW-PK-SLH-DSA-SHAKE-192s', backupPublicKey);
}

// The 32 byte address made from the two key hashes.
export function addressFromHashes(everydayHash: Bytes, backupHash: Bytes): Bytes {
  need('everyday key hash', everydayHash, HASH_BYTES);
  need('backup key hash', backupHash, HASH_BYTES);
  return tagged('LMEOW-ADDR-v1', everydayHash, backupHash);
}

export function addressOf(publicKey: Bytes, backupPublicKey: Bytes): Bytes {
  return addressFromHashes(everydayKeyHash(publicKey), backupKeyHash(backupPublicKey));
}

export function encodeAddress(params: Params, hash: Bytes): string {
  if (hash.length !== HASH_BYTES) throw new ConsensusError('bad-address', `address hash must be ${HASH_BYTES} bytes`);
  const payload = new Uint8Array(1 + HASH_BYTES);
  payload[0] = ADDRESS_VERSION;
  payload.set(hash, 1);
  return bech32m.encode(params.addressPrefix, bech32m.toWords(payload));
}

export function decodeAddress(params: Params, text: string): Bytes {
  let prefix: string;
  let payload: Uint8Array;
  try {
    const d = bech32m.decode(text);
    prefix = d.prefix;
    payload = bech32m.fromWords(d.words);
  } catch (e) {
    throw new ConsensusError('bad-address', `not a valid bech32m address: ${(e as Error).message}`);
  }
  if (prefix !== params.addressPrefix) {
    throw new ConsensusError('wrong-network', `address prefix ${prefix} is not ${params.addressPrefix}`);
  }
  if (payload.length !== 1 + HASH_BYTES || payload[0] !== ADDRESS_VERSION) {
    throw new ConsensusError('bad-address', 'address payload must be version 0 and a 32 byte hash');
  }
  return payload.slice(1);
}

export function isValidAddress(params: Params, text: string): boolean {
  try {
    decodeAddress(params, text);
    return true;
  } catch {
    return false;
  }
}
