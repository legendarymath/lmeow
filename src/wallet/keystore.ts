import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { NetworkName, Params, WalletKey } from '../core/index.ts';
import { MIN_DISTINCT_WORDS, assertKeySelfCheck, distinctWords, encodeAddress, isValidMnemonic, keyFromMnemonic, sha3, toHex, utf8 } from '../core/index.ts';
import { InputError } from './amount.ts';

export const KEYSTORE_FORMAT = 'lmeow-wallet';
export const KEYSTORE_VERSION = 1;
// A stolen wallet file can be attacked with any number of password guesses,
// and the file shows its address, so a thief knows which files are worth it.
export const MIN_PASSWORD = 12;
const MIN_PASSWORD_DISTINCT = 6;
// Outside regtest a wallet file must use at least this much key stretching.
export const MIN_SCRYPT_N = 1 << 15;
// Compared in lower case with spaces removed.
const COMMON_PASSWORDS = new Set([
  'password1234', 'password12345', 'passwordpassword', 'mypassword123', 'qwertyuiop12', 'qwertyuiop123', 'qwertyuiopas',
  'qwertyuiopasdf', '1q2w3e4r5t6y', 'iloveyou1234', 'letmein12345', 'adminadmin12', 'administrator', 'welcome12345',
  'changeme1234', 'abc123abc123', 'abcdefghijkl', 'abcdefghijklmnop', 'correcthorsebatterystaple', 'trustno1trustno1',
  'lmeowlmeowlmeow', 'lmeow1234567', 'satoshinakamoto', 'tothemoon1234', 'cryptowallet1',
]);
// SHA3-256 of the test phrases printed in the BIP39 standard. Coins sent to
// their addresses are taken at once by programs that watch for them.
const PUBLIC_PHRASE_HASHES = new Set([
  'bc3ec0d592e8189f68701117ca1542734984e3d048621b11557712322d5f9318',
  '5591a894bc9a010d5fcb44af8be20858e62a31ee393e6b1e07ca751fb6c0a7f4',
  '4a8e9abea27aa0821ce0d622e6a61421e66c0807512e575fa76d28fcdbf876e7',
  '6fc0ffac32a06e12883a575f68daedbef080f84c66c6209d41b76d737c9e3605',
  '95fa90eba3a94c81563fc3774f139feec245c6a84f041b3be5b58123fb2c6b20',
  '2eec22ef0ddfe65a9fb6e9e48fb981210fa8f3ddae0538fdf91b88e095b03130',
  'de01eb32a860aa9c8a777bebe30089377b34241942391e79492d6840eae907cc',
  'd65d2c0ef7ab90c59dec9ac4d6e4888e6cf0a8e1ee0c8035bcbc9b161c29a42b',
]);

export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

export const DEFAULT_SCRYPT: ScryptParams = { N: 1 << 17, r: 8, p: 1 };

export interface KeystoreFile {
  format: string;
  version: number;
  network: NetworkName;
  address: string;
  accountIndex: number;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; dkLen: 32; salt: string };
  cipher: { name: 'aes-256-gcm'; iv: string; tag: string };
  ciphertext: string;
}

export class WrongPasswordError extends Error {
  constructor() {
    super('Wrong password, or the wallet file was changed.');
    this.name = 'WrongPasswordError';
  }
}

// The password was right, because decryption checks the stored address too,
// but the phrase now derives another address. That points at a changed key
// library or address rule, never at the password.
export class AddressMismatchError extends Error {
  readonly stored: string;
  readonly derived: string;
  constructor(stored: string, derived: string) {
    super(
      `The password is right, but the recovery phrase in this wallet file now gives address ${derived} instead of ${stored}. ` +
        'The key or address code of this program differs from the one that made the file. Send nothing. ' +
        'Open the file with the wallet version that made it, and report this.',
    );
    this.name = 'AddressMismatchError';
    this.stored = stored;
    this.derived = derived;
  }
}

export function normalizePhrase(phrase: string): string {
  return String(phrase ?? '').trim().toLowerCase().split(/\s+/).join(' ');
}

// The address commits to both keys of the wallet, the everyday key and the backup key.
export function walletAddress(params: Params, key: WalletKey): string {
  return encodeAddress(params, key.address);
}

function stretch(password: string, salt: Buffer, s: ScryptParams): Buffer {
  return scryptSync(password.normalize('NFKC'), salt, 32, { N: s.N, r: s.r, p: s.p, maxmem: 256 * s.N * s.r + 1024 * 1024 });
}

// Every field except the secret parts is bound into the GCM tag, so editing the address,
// network or key stretching settings makes decryption fail.
function headerAad(f: Pick<KeystoreFile, 'format' | 'version' | 'network' | 'address' | 'accountIndex' | 'kdf'>): Buffer {
  const { name, N, r, p, dkLen, salt } = f.kdf;
  return Buffer.from(JSON.stringify([f.format, f.version, f.network, f.address, f.accountIndex, name, N, r, p, dkLen, salt]));
}

export function checkPassword(password: string): void {
  if (typeof password !== 'string' || [...password].length < MIN_PASSWORD) {
    throw new InputError(`Use a password of at least ${MIN_PASSWORD} characters.`);
  }
  const p = password.normalize('NFKC').toLowerCase();
  if (new Set([...p]).size < MIN_PASSWORD_DISTINCT) {
    throw new InputError('That password repeats the same few characters. Use a longer mix, for example four unrelated words.');
  }
  if (/^\d+$/.test(p)) throw new InputError('A password of digits only is too easy to guess. Add words.');
  if (COMMON_PASSWORDS.has(p.replace(/\s+/g, ''))) throw new InputError('That password is on the lists that thieves try first. Choose another.');
}

// A phrase that is public or that repeats words is not a secret. Regtest keeps
// accepting them, because its coins are worth nothing and its tests use them.
export function checkPhraseIsSecret(params: Params, words: string): void {
  if (params.name === 'regtest') return;
  if (PUBLIC_PHRASE_HASHES.has(toHex(sha3(utf8(words))))) {
    throw new InputError('That phrase is public. It is printed in test files, and coins sent to it are taken at once. Make a new wallet.');
  }
  if (distinctWords(words) < MIN_DISTINCT_WORDS) {
    throw new InputError('That phrase repeats too many words to be random. It is a test phrase or was made up by hand, and others can guess it. Make a new wallet.');
  }
}

function checkPasswordAgainstPhrase(password: string, words: string): void {
  const typed = password.normalize('NFKC').trim().toLowerCase().split(/\s+/);
  const phrase = new Set(words.split(' '));
  if (typed.every((w) => phrase.has(w))) throw new InputError('Do not build the password from words of the recovery phrase.');
}

function checkStretching(params: Params, N: number): void {
  if (params.name !== 'regtest' && N < MIN_SCRYPT_N) {
    throw new InputError('This wallet file would have weak password protection. That setting is for tests only.');
  }
}

export function encryptKeystore(params: Params, phrase: string, password: string, scrypt: ScryptParams = DEFAULT_SCRYPT): KeystoreFile {
  const words = normalizePhrase(phrase);
  if (!isValidMnemonic(words)) throw new InputError('That recovery phrase is not valid. Check each of the 24 words.');
  checkPhraseIsSecret(params, words);
  checkPassword(password);
  checkPasswordAgainstPhrase(password, words);
  checkStretching(params, scrypt.N);
  assertKeySelfCheck();
  const accountIndex = 0;
  const address = walletAddress(params, keyFromMnemonic(words, accountIndex));
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const header = {
    format: KEYSTORE_FORMAT,
    version: KEYSTORE_VERSION,
    network: params.name,
    address,
    accountIndex,
    kdf: { name: 'scrypt' as const, N: scrypt.N, r: scrypt.r, p: scrypt.p, dkLen: 32 as const, salt: salt.toString('hex') },
  };
  const key = stretch(password, salt, scrypt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(headerAad(header));
  const ciphertext = Buffer.concat([cipher.update(words, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  key.fill(0);
  return { ...header, cipher: { name: 'aes-256-gcm', iv: iv.toString('hex'), tag: tag.toString('hex') }, ciphertext: ciphertext.toString('hex') };
}

function isHex(s: unknown, bytes?: number): s is string {
  return typeof s === 'string' && /^([0-9a-f]{2})*$/.test(s) && (bytes === undefined || s.length === bytes * 2);
}

export function validateKeystoreShape(raw: unknown): KeystoreFile {
  const bad = () => new Error('This is not an LMEOW wallet file, or it is damaged.');
  if (!raw || typeof raw !== 'object') throw bad();
  const f = raw as KeystoreFile;
  if (f.format !== KEYSTORE_FORMAT) throw bad();
  if (f.version !== KEYSTORE_VERSION) throw new Error(`This wallet file uses format version ${String(f.version)}, which this program does not know.`);
  const k = f.kdf;
  if (!k || k.name !== 'scrypt' || k.dkLen !== 32 || !isHex(k.salt, 16)) throw bad();
  if (!Number.isInteger(k.N) || k.N < 2 || (k.N & (k.N - 1)) !== 0 || k.N > 1 << 20) throw bad();
  if (!Number.isInteger(k.r) || k.r < 1 || k.r > 32 || !Number.isInteger(k.p) || k.p < 1 || k.p > 16) throw bad();
  if (!f.cipher || f.cipher.name !== 'aes-256-gcm' || !isHex(f.cipher.iv, 12) || !isHex(f.cipher.tag, 16)) throw bad();
  if (!isHex(f.ciphertext) || f.ciphertext.length === 0) throw bad();
  if (typeof f.address !== 'string' || typeof f.network !== 'string' || !Number.isInteger(f.accountIndex)) throw bad();
  return f;
}

// Returns the recovery phrase. Throws WrongPasswordError for a wrong password or any edit to the file.
export function decryptKeystore(file: KeystoreFile, password: string): string {
  const f = validateKeystoreShape(file);
  const key = stretch(String(password ?? ''), Buffer.from(f.kdf.salt, 'hex'), f.kdf);
  let words: string;
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(f.cipher.iv, 'hex'), { authTagLength: 16 });
    d.setAAD(headerAad(f));
    d.setAuthTag(Buffer.from(f.cipher.tag, 'hex'));
    words = Buffer.concat([d.update(Buffer.from(f.ciphertext, 'hex')), d.final()]).toString('utf8');
  } catch {
    throw new WrongPasswordError();
  } finally {
    key.fill(0);
  }
  if (!isValidMnemonic(words)) throw new WrongPasswordError();
  return words;
}

export function unlockKeystore(params: Params, file: KeystoreFile, password: string): WalletKey {
  if (file.network !== params.name) {
    throw new InputError(`This wallet file is for the ${file.network} network. Start the wallet with --network ${file.network}.`);
  }
  checkStretching(params, validateKeystoreShape(file).kdf.N);
  assertKeySelfCheck();
  const words = decryptKeystore(file, password);
  const key = keyFromMnemonic(words, file.accountIndex);
  const derived = walletAddress(params, key);
  if (derived !== file.address) throw new AddressMismatchError(file.address, derived);
  return key;
}

export function readKeystore(path: string): KeystoreFile {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`No wallet file at ${path}. Create one with the "new" or "restore" command.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('This is not an LMEOW wallet file, or it is damaged.');
  }
  return validateKeystoreShape(raw);
}

// Refuses to replace an existing wallet file, so a second "new" cannot wipe a funded wallet.
export function writeKeystore(path: string, file: KeystoreFile): void {
  if (existsSync(path)) throw new InputError(`A wallet file already exists at ${path}. Choose another file with --wallet.`);
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}
