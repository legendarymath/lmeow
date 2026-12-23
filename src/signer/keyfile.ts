import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, randomBytes, scryptSync, sign as edSign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { base58 } from '@scure/base';
import { equal, fromHex, keyFromSeed, randomSeed32, toHex, walletKeyFromSeed } from '../core/index.ts';
import type { Bytes, KeyPair, WalletKey } from '../core/index.ts';

// A vault key (docs/SPEC.md section 13.4) holds the same kind of key as the reserve: one wallet
// key with an address. It is the owner's address of the door, never the reserve.
// A pool key (docs/SPEC.md section 14.2) is an Ed25519 key for Solana. It owns the pool's token account,
// which pays the way in. Its file holds the 32 byte seed and names the 32 byte public key.
export type KeyRole = 'master' | 'checkpoint' | 'reserve' | 'vault' | 'pool';
export const KEY_ROLES: readonly KeyRole[] = ['master', 'checkpoint', 'reserve', 'vault', 'pool'];

// The DER prefix of a PKCS#8 Ed25519 private key. The 32 byte seed follows it.
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export interface PoolKey {
  // The Ed25519 public key, which is the pool's Solana address as bytes.
  publicKey: Bytes;
  // The same in base58, as Solana writes it.
  address: string;
  // An Ed25519 signature over the message, 64 bytes.
  sign(message: Bytes): Bytes;
}

// Node's own Ed25519. The seed is not kept: node holds the key inside its key object.
export function poolKeyFromSeed(seed: Bytes): PoolKey {
  if (seed.length !== 32) throw new Error('key seed must be 32 bytes');
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed)]);
  let priv: KeyObject;
  try {
    priv = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  } finally {
    der.fill(0);
  }
  const spki = createPublicKey(priv).export({ format: 'der', type: 'spki' });
  const publicKey = new Uint8Array(spki.subarray(spki.length - 32));
  return {
    publicKey,
    address: base58.encode(publicKey),
    sign: (message: Bytes) => new Uint8Array(edSign(null, message, priv)),
  };
}

// The roles whose file holds a wallet key and names its address.
function ownsCoins(role: KeyRole): boolean {
  return role === 'reserve' || role === 'vault';
}

const FORMAT = 'lmeow-key';
const VERSION = 1;

export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

// About 128 MiB of memory and half a second per unlock on a laptop.
export const DEFAULT_SCRYPT: ScryptParams = { N: 2 ** 17, r: 8, p: 1 };

interface KeyFileJson {
  format: string;
  version: number;
  role: KeyRole;
  publicKey: string;
  // Reserve and vault files only: the 32 byte address in hex. It commits to both keys, so it
  // can only be computed from the seed. Stored here so readKeyInfo can show it without the password.
  address?: string;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  cipher: { name: 'aes-256-gcm'; iv: string; tag: string; ciphertext: string };
}

export interface KeyFileInfo {
  role: KeyRole;
  publicKey: Bytes;
  // Set for a reserve or vault key file.
  address?: Bytes;
}

// Everything outside the ciphertext is bound to it as associated data, so a
// changed role, public key, address or KDF parameter makes decryption fail.
// Files without an address keep the associated data they always had.
function associatedData(f: KeyFileJson): Buffer {
  const { N, r, p, salt } = f.kdf;
  const fields: unknown[] = [f.format, f.version, f.role, f.publicKey, 'scrypt', N, r, p, salt, f.cipher.name, f.cipher.iv];
  if (f.address !== undefined) fields.push('address', f.address);
  return Buffer.from(JSON.stringify(fields));
}

function deriveKey(password: string, salt: Buffer, s: ScryptParams): Buffer {
  return scryptSync(password.normalize('NFKC'), salt, 32, { N: s.N, r: s.r, p: s.p, maxmem: 256 * s.N * s.r + 32 * 1024 * 1024 });
}

export function encryptSeed(role: KeyRole, seed: Bytes, password: string, s: ScryptParams = DEFAULT_SCRYPT): string {
  if (seed.length !== 32) throw new Error('key seed must be 32 bytes');
  // The reserve and the vault own coins, so their files name the address. Making the backup key takes half a second.
  const reserve = ownsCoins(role) ? walletKeyFromSeed(seed) : null;
  const pair = reserve ?? (role === 'pool' ? null : keyFromSeed(seed));
  const publicKey = pair ? pair.publicKey : poolKeyFromSeed(seed).publicKey;
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const f: KeyFileJson = {
    format: FORMAT,
    version: VERSION,
    role,
    publicKey: toHex(publicKey),
    ...(reserve ? { address: toHex(reserve.address) } : {}),
    kdf: { name: 'scrypt', N: s.N, r: s.r, p: s.p, salt: salt.toString('hex') },
    cipher: { name: 'aes-256-gcm', iv: iv.toString('hex'), tag: '', ciphertext: '' },
  };
  const key = deriveKey(password, salt, s);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(associatedData(f));
  f.cipher.ciphertext = Buffer.concat([c.update(seed), c.final()]).toString('hex');
  f.cipher.tag = c.getAuthTag().toString('hex');
  key.fill(0);
  pair?.secretKey.fill(0);
  reserve?.backupSecretKey.fill(0);
  return JSON.stringify(f, null, 2) + '\n';
}

function parseKeyFile(text: string): KeyFileJson {
  let f: KeyFileJson;
  try {
    f = JSON.parse(text) as KeyFileJson;
  } catch {
    throw new Error('not a LMEOW key file (invalid JSON)');
  }
  if (f?.format !== FORMAT) throw new Error('not a LMEOW key file');
  if (f.version !== VERSION) throw new Error(`key file version ${f.version} is not supported, this tool reads version ${VERSION}`);
  if (!KEY_ROLES.includes(f.role)) throw new Error(`key file has unknown role ${String(f.role)}`);
  if (f.kdf?.name !== 'scrypt' || f.cipher?.name !== 'aes-256-gcm') throw new Error('key file uses an unknown KDF or cipher');
  const { N, r, p } = f.kdf;
  if (!Number.isInteger(N) || N < 2 ** 14 || N > 2 ** 22 || (N & (N - 1)) !== 0 || r !== 8 || !(p >= 1 && p <= 4)) {
    throw new Error('key file has KDF parameters outside the accepted range');
  }
  const hex = (v: unknown, bytes: number): boolean => typeof v === 'string' && v.length === bytes * 2 && /^[0-9a-f]*$/.test(v);
  if (!hex(f.kdf.salt, 16) || !hex(f.cipher.iv, 12) || !hex(f.cipher.tag, 16)) {
    throw new Error('key file has a salt, nonce or tag of the wrong size');
  }
  if (f.address !== undefined && (!ownsCoins(f.role) || !hex(f.address, 32))) {
    throw new Error('key file has an address field that is not a reserve address');
  }
  if (f.role === 'vault' && f.address === undefined) throw new Error('vault key file names no address');
  if (f.role === 'pool' && !hex(f.publicKey, 32)) throw new Error('pool key file has a public key that is not 32 bytes');
  return f;
}

export function readKeyInfo(path: string): KeyFileInfo {
  const f = parseKeyFile(readFileSync(path, 'utf8'));
  return { role: f.role, publicKey: fromHex(f.publicKey), ...(f.address === undefined ? {} : { address: fromHex(f.address) }) };
}

// The 32 byte key seed of a key file. The caller wipes it after use.
function decryptSeed(text: string, password: string): { role: KeyRole; seed: Buffer; publicKey: Bytes; address?: Bytes } {
  const f = parseKeyFile(text);
  const key = deriveKey(password, Buffer.from(f.kdf.salt, 'hex'), f.kdf);
  let seed: Buffer;
  try {
    // The tag length is fixed. Without it a shortened tag would be accepted.
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(f.cipher.iv, 'hex'), { authTagLength: 16 });
    d.setAAD(associatedData(f));
    d.setAuthTag(Buffer.from(f.cipher.tag, 'hex'));
    seed = Buffer.concat([d.update(Buffer.from(f.cipher.ciphertext, 'hex')), d.final()]);
  } catch {
    throw new Error('wrong password, or the key file has been changed');
  } finally {
    key.fill(0);
  }
  return { role: f.role, seed, publicKey: fromHex(f.publicKey), ...(f.address === undefined ? {} : { address: fromHex(f.address) }) };
}

// The everyday key of a key file. This is all a master or checkpoint key has.
export function decryptKeyFile(text: string, password: string): { role: KeyRole; key: KeyPair } {
  const { role, seed, publicKey, address } = decryptSeed(text, password);
  if (role === 'pool') {
    seed.fill(0);
    throw new Error('this file holds a pool key, which is a Solana key. Only the keeper opens it.');
  }
  const pair = keyFromSeed(seed);
  const derived = address === undefined ? undefined : walletKeyFromSeed(seed);
  seed.fill(0);
  if (!equal(pair.publicKey, publicKey)) throw new Error('key file is damaged: the decrypted key does not match its public key');
  if (derived) {
    derived.secretKey.fill(0);
    derived.backupSecretKey.fill(0);
    if (!equal(derived.address, address!)) throw new Error('key file is damaged: the decrypted key does not match its address');
  }
  return { role, key: pair };
}

export function unlockKeyFile(path: string, password: string): { role: KeyRole; key: KeyPair } {
  return decryptKeyFile(readFileSync(path, 'utf8'), password);
}

// The reserve owns coins, so its key file gives both keys and the reserve's address.
export function decryptReserveKeyFile(text: string, password: string): WalletKey {
  return decryptWalletKeyFile(text, password, 'reserve');
}

export function unlockReserveKeyFile(path: string, password: string): WalletKey {
  return decryptReserveKeyFile(readFileSync(path, 'utf8'), password);
}

// The vault key of the door. It refuses every other role, the reserve's too.
export function decryptVaultKeyFile(text: string, password: string): WalletKey {
  return decryptWalletKeyFile(text, password, 'vault');
}

export function unlockVaultKeyFile(path: string, password: string): WalletKey {
  return decryptVaultKeyFile(readFileSync(path, 'utf8'), password);
}

function decryptWalletKeyFile(text: string, password: string, want: 'reserve' | 'vault'): WalletKey {
  const { role, seed, publicKey, address } = decryptSeed(text, password);
  if (role !== want) {
    seed.fill(0);
    throw new Error(`this file holds a ${role} key, not the ${want} key`);
  }
  const key = walletKeyFromSeed(seed);
  seed.fill(0);
  if (!equal(key.publicKey, publicKey)) throw new Error('key file is damaged: the decrypted key does not match its public key');
  if (address !== undefined && !equal(key.address, address)) throw new Error('key file is damaged: the decrypted key does not match its address');
  return key;
}

// The pool key of the automated door (spec 14.2). It refuses every other role.
export function decryptPoolKeyFile(text: string, password: string): PoolKey {
  const { role, seed, publicKey } = decryptSeed(text, password);
  if (role !== 'pool') {
    seed.fill(0);
    throw new Error(`this file holds a ${role} key, not the pool key`);
  }
  let key: PoolKey;
  try {
    key = poolKeyFromSeed(seed);
  } finally {
    seed.fill(0);
  }
  if (!equal(key.publicKey, publicKey)) throw new Error('key file is damaged: the decrypted key does not match its public key');
  return key;
}

export function unlockPoolKeyFile(path: string, password: string): PoolKey {
  return decryptPoolKeyFile(readFileSync(path, 'utf8'), password);
}

// Fails if the file already exists. A key file is never overwritten.
export function writeNewFile(path: string, text: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function createKeyFile(path: string, role: KeyRole, password: string, s: ScryptParams = DEFAULT_SCRYPT): KeyFileInfo {
  // The same checked and mixed randomness as a wallet phrase. See core/entropy.ts.
  const seed = randomSeed32();
  const text = encryptSeed(role, seed, password, s);
  seed.fill(0);
  writeNewFile(path, text);
  return readKeyInfo(path);
}
