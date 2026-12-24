import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { BACKUP_PUBKEY_BYTES, COIN, PUBKEY_BYTES, decodeAddress, getParams, isValidMnemonic, keyFromMnemonic } from '../core/index.ts';
import { WrongPasswordError, readKeystore, unlockKeystore, validateKeystoreShape } from '../wallet/keystore.ts';
import type { KeystoreFile } from '../wallet/keystore.ts';
import { askPassword } from '../signer/password.ts';
import { payoutFee } from './payout-tx.ts';
import type { NetworkName, Params, WalletKey } from '../core/index.ts';

export interface PoolConfig {
  params: Params;
  nodeUrl: string;
  bindHost: string;
  minerPort: number;
  statusPort: number;
  // Only the derived key is kept. The phrase and the password are not stored.
  key: WalletKey;
  feeBps: number;
  // Round 9 (F4): the PPLNS window is an amount of work, this many blocks' work at the found block's difficulty.
  pplnsBlocks: number;
  payoutThreshold: bigint;
  confirmations: number;
  dataDir: string;
  startDifficulty: number;
  minDifficulty: number;
  shareTargetSeconds: number;
  maxConnectionsPerIp: number;
  maxInvalidStreak: number;
  pollMs: number;
}

export const HELP = `Usage: node src/pool/main.ts --config <file.json> [--check]

Runs an LMEOW mining pool against one node.

--new-ledger            only for the first start of a fresh key: lets the pool make a new
                        ledger when dataDir holds none. Read from the command line only.
--new-ledger-for <addr> with --new-ledger, for a key the chain has seen: names the pool
                        address to confirm a new empty ledger on purpose.

--check reads the config as a real start would, reads the node and runs the ledger
check on a copy of the ledger. It asks for no password, opens no port and writes
nothing. It exits 0 only when a real start would get past every point it prints.

Config file fields (JSON). Only network, nodeUrl and a key are required.
  network               main, testnet or regtest
  nodeUrl               node HTTP API, for example http://127.0.0.1:29332
  keyFile               the pool's payout key. On main this must be an encrypted
                        LMEOW wallet file. Make one with the wallet:
                          node src/wallet/main.ts restore --network main --wallet pool-key.json
                        or "new" instead of "restore" for a fresh key. On testnet and
                        regtest it may also be a text file with the 24 word phrase.
  devMnemonic           the phrase inline instead of keyFile. Refused on main.
  bindHost              address to listen on. Default 127.0.0.1
  minerPort             Stratum port for miners. Default 9340
  statusPort            status page and /stats. Default 9341
  feePercent            pool fee. Default 1. Two decimals at most.
  pplnsBlocks           the reward of a block is split over the newest shares whose work sums
                        to this many times the work of that block. Default 2. Replaces
                        pplnsWindow, which counted shares and is refused
  payoutThreshold       LMEOW balance that triggers a payout. Default "10"
  confirmations         block depth before credits and payouts. Default 20
  dataDir               folder for pool.sqlite. Default ./pool-data next to the config
  startDifficulty       Stratum share difficulty a new connection starts at, in the
                        Scrypt convention where 1 is about 65,536 hashes. Fractions allowed.
                        Default 0.01 on regtest, 16 otherwise. Set it near your
                        machines' rate: hashes per second * 10 / 65536.
  minDifficulty         vardiff floor. Default 0.0001 on regtest, 0.01 otherwise
  shareTargetSeconds    vardiff aims for one share per this many seconds. Default 10
  maxConnectionsPerIp   Default 16
  maxInvalidStreak      invalid shares in a row before a connection is dropped. Default 25
  pollMs                how often the node tip is checked. Default 1000
  auxSwitchHeight       testnet and regtest only, refused on main: the merged mining
                        switch height for a rehearsal. Give the node the same value
                        with --aux-switch-height. The pool checks every template's
                        version against it. Default: the network's own value.

The pool key is a hot wallet. It pays miners, so whoever copies a plain phrase
file takes the pool's balance. With an encrypted wallet file the pool asks for
its password once at start, with hidden input on the terminal, and keeps only
the key in memory. The password is never read from an argument, the config
file or an environment variable. Without a terminal the pool reads one line
from standard input. A password piped in with echo stays in shell history, so
use a terminal for a real pool.
`;

function fail(msg: string): never {
  throw new Error(`config: ${msg}`);
}

function int(v: unknown, name: string, def: number, min: number, max: number): number {
  if (v === undefined) return def;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) fail(`${name} must be a whole number from ${min} to ${max}`);
  return v;
}

function diff(v: unknown, name: string, def: number): number {
  if (v === undefined) return def;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 1e-8 || v > 1e15) fail(`${name} must be a number from 0.00000001 to 10^15`);
  return v;
}

function formatPaws(p: bigint): string {
  return `${p / COIN}.${(p % COIN).toString().padStart(8, '0')}`.replace(/\.?0+$/, '');
}

export function parseLmeow(text: string, name: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d{1,8}))?$/.exec(text);
  if (!m) fail(`${name} must be an LMEOW amount like "10" or "2.5"`);
  return BigInt(m[1]) * COIN + BigInt((m[2] ?? '').padEnd(8, '0'));
}

export type PoolKeyFile = { kind: 'wallet'; file: KeystoreFile } | { kind: 'phrase'; words: string };

// A wallet file is JSON. Anything else is taken as a plain phrase file.
// The phrase never goes into an error message.
export function readKeyFile(path: string): PoolKeyFile {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    fail(`cannot read keyFile ${path}: ${(e as NodeJS.ErrnoException).code ?? 'read error'}`);
  }
  if (text.trimStart().startsWith('{')) {
    try {
      return { kind: 'wallet', file: readKeystore(path) };
    } catch (e) {
      fail(`keyFile ${path}: ${(e as Error).message}`);
    }
  }
  return { kind: 'phrase', words: text.trim().split(/\s+/).join(' ') };
}

function plainRefusedOnMain(path: string): string {
  return (
    `keyFile ${path} holds a plain recovery phrase. On main the pool key must be an encrypted wallet file. ` +
    'Make one with "node src/wallet/main.ts restore --network main --wallet pool-key.json" and type the phrase when asked, ' +
    'or use "new" instead of "restore" for a fresh key. Point keyFile at the new file. Then delete the plain file and any copies of it.'
  );
}

function wrongNetwork(file: KeystoreFile, params: Params, path: string): string {
  return `keyFile ${path} is a wallet file for the ${file.network} network, but this pool runs on ${params.name}.`;
}

function phraseKey(words: string): WalletKey {
  if (!isValidMnemonic(words)) fail('the pool key is not a valid 24 word phrase');
  return keyFromMnemonic(words, 0);
}

function unlockWallet(params: Params, file: KeystoreFile, path: string, password: string | undefined): WalletKey {
  if (file.network !== params.name) fail(wrongNetwork(file, params, path));
  if (password === undefined) fail(`keyFile ${path} is an encrypted wallet file and no password was given`);
  try {
    return unlockKeystore(params, file, password);
  } catch (e) {
    if (e instanceof WrongPasswordError) fail(`wrong password for keyFile ${path}, or the file was changed`);
    fail(`keyFile ${path}: ${(e as Error).message}`);
  }
}

// A rehearsal switch height, as the node takes it from --aux-switch-height. Main always keeps its own.
function withSwitch(params: Params, v: unknown): Params {
  if (v === undefined) return params;
  if (params.name === 'main') fail('auxSwitchHeight is refused on main. Main takes its switch height from the release.');
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) fail('auxSwitchHeight must be a whole number of at least 1');
  return { ...params, auxSwitchHeight: v };
}

// The password, when given, unlocks an encrypted keyFile. It is used once and not kept.
// opts.noKey (round 9, check mode): an encrypted wallet file is not opened. The key is a stand in
// that carries only the file's address, so nothing can be signed with it.
export function parseConfig(raw: Record<string, unknown>, baseDir: string, password?: string, opts: { noKey?: boolean } = {}): PoolConfig {
  const network = raw.network;
  if (network !== 'main' && network !== 'testnet' && network !== 'regtest') fail('network must be main, testnet or regtest');
  const params = withSwitch(getParams(network as NetworkName), raw.auxSwitchHeight);
  if (typeof raw.nodeUrl !== 'string' || !/^https?:\/\//.test(raw.nodeUrl)) fail('nodeUrl must be an http URL');

  let key: WalletKey;
  if (typeof raw.keyFile === 'string') {
    const keyPath = resolve(baseDir, raw.keyFile);
    const found = readKeyFile(keyPath);
    if (found.kind === 'wallet') {
      if (opts.noKey) {
        if (found.file.network !== params.name) fail(wrongNetwork(found.file, params, keyPath));
        let address: Uint8Array;
        try {
          address = decodeAddress(params, found.file.address);
        } catch {
          fail(`keyFile ${keyPath} holds no address for ${params.name}`);
        }
        key = { publicKey: new Uint8Array(0), secretKey: new Uint8Array(0), backupPublicKey: new Uint8Array(0), backupSecretKey: new Uint8Array(0), address };
      } else key = unlockWallet(params, found.file, keyPath, password);
    } else {
      if (network === 'main') fail(plainRefusedOnMain(keyPath));
      key = phraseKey(found.words);
    }
  } else if (typeof raw.devMnemonic === 'string') {
    if (network === 'main') fail('devMnemonic is refused on main. Use keyFile with an encrypted wallet file.');
    key = phraseKey(raw.devMnemonic.trim());
  } else {
    fail('set keyFile or devMnemonic');
  }

  const feePercent = raw.feePercent ?? 1;
  if (typeof feePercent !== 'number' || feePercent < 0 || feePercent > 50) fail('feePercent must be from 0 to 50');
  const feeBps = Math.round(feePercent * 100);
  if (Math.abs(feeBps - feePercent * 100) > 1e-6) fail('feePercent allows two decimals at most');

  const payoutThreshold = parseLmeow(String(raw.payoutThreshold ?? '10'), 'payoutThreshold');
  // The largest payout fee is a first transfer, which carries the public key. Once a switch
  // height is set it is a backup transfer, which carries the 16,224 byte backup signature.
  const shape: WalletKey = {
    publicKey: new Uint8Array(PUBKEY_BYTES),
    secretKey: new Uint8Array(0),
    backupPublicKey: new Uint8Array(BACKUP_PUBKEY_BYTES),
    backupSecretKey: new Uint8Array(0),
    address: new Uint8Array(32),
  };
  const backup = params.backupSwitchHeight !== null;
  const maxFee = payoutFee(params, shape, backup ? 3 : 0);
  if (payoutThreshold <= maxFee) {
    const what = backup ? 'a transfer signed with the backup key' : "the pool's first transfer";
    fail(`payoutThreshold must be larger than the largest payout fee, ${formatPaws(maxFee)} LMEOW for ${what}`);
  }

  const regtest = network === 'regtest';
  if ('pplnsWindow' in raw) fail('pplnsWindow counted shares and was removed: a miner could push every honest share out of a count with cheap shares. Use pplnsBlocks, the window as an amount of work in blocks of the found block (default 2). Remove pplnsWindow from the config.');
  for (const old of ['startShareDifficulty', 'minShareDifficulty', 'verifyThreads']) {
    if (old in raw) fail(`${old} was removed with the move to Scrypt and Stratum. Use startDifficulty and minDifficulty (Stratum share difficulty).`);
  }
  const minDifficulty = diff(raw.minDifficulty, 'minDifficulty', regtest ? 0.0001 : 0.01);
  const startDifficulty = diff(raw.startDifficulty, 'startDifficulty', regtest ? 0.01 : 16);
  if (startDifficulty < minDifficulty) fail('startDifficulty is below minDifficulty');

  return {
    params,
    nodeUrl: raw.nodeUrl.replace(/\/+$/, ''),
    bindHost: typeof raw.bindHost === 'string' ? raw.bindHost : '127.0.0.1',
    minerPort: int(raw.minerPort, 'minerPort', 9340, 0, 65535),
    statusPort: int(raw.statusPort, 'statusPort', 9341, 0, 65535),
    key,
    feeBps,
    pplnsBlocks: int(raw.pplnsBlocks, 'pplnsBlocks', 2, 1, 1000),
    payoutThreshold,
    confirmations: int(raw.confirmations, 'confirmations', 20, 1, 10_000),
    dataDir: resolve(baseDir, typeof raw.dataDir === 'string' ? raw.dataDir : 'pool-data'),
    startDifficulty,
    minDifficulty,
    shareTargetSeconds: int(raw.shareTargetSeconds, 'shareTargetSeconds', 10, 1, 3600),
    maxConnectionsPerIp: int(raw.maxConnectionsPerIp, 'maxConnectionsPerIp', 16, 1, 10_000),
    maxInvalidStreak: int(raw.maxInvalidStreak, 'maxInvalidStreak', 25, 1, 100_000),
    pollMs: int(raw.pollMs, 'pollMs', 1000, 50, 60_000),
  };
}

export type PasswordReader = (prompt: string) => Promise<string>;

// Reads the config file. If keyFile is an encrypted wallet file for the pool's
// network, asks for its password once. A wallet for another network is refused
// before the prompt.
export async function loadConfig(file: string, readPassword: PasswordReader = askPassword): Promise<PoolConfig> {
  const path = resolve(file);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    fail(`cannot read ${path}: ${(e as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('the file must hold one JSON object');
  const obj = raw as Record<string, unknown>;
  const baseDir = dirname(path);
  let password: string | undefined;
  const network = obj.network;
  const knownNetwork = network === 'main' || network === 'testnet' || network === 'regtest';
  if (knownNetwork && typeof obj.keyFile === 'string') {
    const keyPath = resolve(baseDir, obj.keyFile);
    const found = readKeyFile(keyPath);
    if (found.kind === 'wallet') {
      const params = getParams(network as NetworkName);
      if (found.file.network !== network) fail(wrongNetwork(found.file, params, keyPath));
      password = await readPassword(`Password for the pool wallet file ${keyPath}: `);
    }
  }
  return parseConfig(obj, baseDir, password);
}
