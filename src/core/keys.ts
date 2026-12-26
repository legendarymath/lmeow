import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_shake_192s } from '@noble/post-quantum/slh-dsa.js';
import { entropyToMnemonic, mnemonicToEntropy, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import type { Bytes, KeyPair, WalletKey } from './types.ts';
import { BACKUP_PUBKEY_BYTES, BACKUP_SECKEY_BYTES, BACKUP_SIG_BYTES, HASH_BYTES, PUBKEY_BYTES, SIG_BYTES } from './params.ts';
import { Writer, concat, equal, toHex } from './bytes.ts';
import { tagged } from './hash.ts';
import { addressOf } from './address.ts';
import { ConsensusError } from './errors.ts';
import { EntropyError, assertSystemCrypto, randomSeed32 } from './entropy.ts';

const WORDS = 24;

function normalize(phrase: string): string {
  return phrase.trim().split(/\s+/).join(' ');
}

// A random 24 word phrase has fewer than 12 different words about once in 10^21 tries.
// Public test phrases and phrases made up by hand often have fewer.
export const MIN_DISTINCT_WORDS = 12;

export function distinctWords(phrase: string): number {
  return new Set(normalize(phrase).split(' ')).size;
}

// The public BIP39 test phrase and the address it must give. The address covers
// both keys. The same answer is pinned in vectors.json. A program that derives
// another address here would make wallets that no other copy of LMEOW can restore.
const SELF_CHECK_PHRASE = `${'abandon '.repeat(23)}art`;
const SELF_CHECK_ADDRESS = '671d068b0554966946400b28f399dd00b0157916230d6ab7dfed5e45356fce94';
let selfChecked = false;

// Runs once per program, before the first wallet is made or restored.
export function assertKeySelfCheck(): void {
  if (selfChecked) return;
  const key = keyFromMnemonic(SELF_CHECK_PHRASE, 0);
  const message = tagged('LMEOW-SELF-CHECK-v1');
  const other = tagged('LMEOW-SELF-CHECK-v1', new Uint8Array(1));
  const signature = sign(message, key.secretKey);
  const good = toHex(key.address) === SELF_CHECK_ADDRESS && verify(signature, message, key.publicKey) && !verify(signature, other, key.publicKey);
  if (!good) {
    throw new Error('This program fails its own key check. Its key code is damaged or was changed. No wallet was made or opened. Do not use this copy.');
  }
  selfChecked = true;
}

// A new 24 word phrase from 256 random bits. `extra` is anything the user
// typed, such as dice rolls. It is mixed in and never replaces the system's
// randomness. See entropy.ts for where the bits come from.
export function newMnemonic(extra?: Bytes): string {
  assertKeySelfCheck();
  const entropy = randomSeed32(extra);
  const phrase = entropyToMnemonic(entropy, wordlist);
  // The phrase must give back the same 256 bits, or it would not restore this wallet.
  const back = mnemonicToEntropy(phrase, wordlist);
  const good = equal(back, entropy) && isValidMnemonic(phrase) && distinctWords(phrase) >= MIN_DISTINCT_WORDS;
  entropy.fill(0);
  back.fill(0);
  if (!good) throw new EntropyError('The new recovery phrase failed its checks.');
  return phrase;
}

export function isValidMnemonic(phrase: string): boolean {
  if (typeof phrase !== 'string') return false;
  const p = normalize(phrase);
  return p.split(' ').length === WORDS && validateMnemonic(p, wordlist);
}

// Both keys of an address come from the same 24 words.
export function keyFromMnemonic(phrase: string, index = 0): WalletKey {
  if (!isValidMnemonic(phrase)) throw new ConsensusError('bad-mnemonic', `expected a valid ${WORDS} word BIP39 phrase`);
  const seed = mnemonicToSeedSync(normalize(phrase));
  const i = new Writer().u32(index).finish();
  const keySeed = tagged('LMEOW-KEY-v1', seed, i);
  const key = walletKeyFromSeed(keySeed);
  seed.fill(0);
  keySeed.fill(0);
  return key;
}

// An everyday key alone. For keys that never own coins: the master key and the checkpoint keys.
export function keyFromSeed(seed32: Bytes): KeyPair {
  if (seed32.length !== 32) throw new ConsensusError('bad-seed', 'key seed must be 32 bytes');
  const { publicKey, secretKey } = ml_dsa65.keygen(seed32);
  return { publicKey, secretKey };
}

const BACKUP_SEED_BYTES = 72;

// The backup key of a key seed. Making it takes about half a second.
function backupKeyFromSeed(seed32: Bytes): KeyPair {
  if (seed32.length !== 32) throw new ConsensusError('bad-seed', 'key seed must be 32 bytes');
  const part = (n: number) => tagged('LMEOW-BACKUP-KEY-v1', seed32, new Uint8Array([n]));
  const material = concat(part(0), part(1), part(2));
  const backupSeed = material.slice(0, BACKUP_SEED_BYTES);
  const { publicKey, secretKey } = slh_dsa_shake_192s.keygen(backupSeed);
  material.fill(0);
  backupSeed.fill(0);
  if (publicKey.length !== BACKUP_PUBKEY_BYTES || secretKey.length !== BACKUP_SECKEY_BYTES) {
    throw new Error('the backup key has the wrong size');
  }
  return { publicKey, secretKey };
}

// A key that can own coins: the everyday key, the backup key and their address.
export function walletKeyFromSeed(seed32: Bytes): WalletKey {
  const everyday = keyFromSeed(seed32);
  const backup = backupKeyFromSeed(seed32);
  return {
    publicKey: everyday.publicKey,
    secretKey: everyday.secretKey,
    backupPublicKey: backup.publicKey,
    backupSecretKey: backup.secretKey,
    address: addressOf(everyday.publicKey, backup.publicKey),
  };
}

// The signature library takes fresh random bytes from the global crypto object for every signature,
// so the object is checked first, as before a key is made.
export function sign(messageHash: Bytes, secretKey: Bytes): Bytes {
  assertSystemCrypto();
  return ml_dsa65.sign(messageHash, secretKey);
}

export function verify(signature: Bytes, messageHash: Bytes, publicKey: Bytes): boolean {
  try {
    if (!(signature instanceof Uint8Array) || !(messageHash instanceof Uint8Array) || !(publicKey instanceof Uint8Array)) {
      return false;
    }
    if (signature.length !== SIG_BYTES || publicKey.length !== PUBKEY_BYTES) return false;
    // Every signed message in LMEOW is a 32 byte hash. The second checker checks only that size.
    if (messageHash.length !== HASH_BYTES) return false;
    return ml_dsa65.verify(signature, messageHash, publicKey);
  } catch {
    return false;
  }
}

// A backup signature. It is 16,224 bytes and takes a few seconds to make.
export function backupSign(messageHash: Bytes, backupSecretKey: Bytes): Bytes {
  assertSystemCrypto();
  return slh_dsa_shake_192s.sign(messageHash, backupSecretKey);
}

export function backupVerify(signature: Bytes, messageHash: Bytes, backupPublicKey: Bytes): boolean {
  try {
    if (!(signature instanceof Uint8Array) || !(messageHash instanceof Uint8Array) || !(backupPublicKey instanceof Uint8Array)) {
      return false;
    }
    if (signature.length !== BACKUP_SIG_BYTES || backupPublicKey.length !== BACKUP_PUBKEY_BYTES) return false;
    if (messageHash.length !== HASH_BYTES) return false;
    return slh_dsa_shake_192s.verify(signature, messageHash, backupPublicKey);
  } catch {
    return false;
  }
}
