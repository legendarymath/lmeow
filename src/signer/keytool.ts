import { existsSync, readFileSync } from 'node:fs';
import { base58 } from '@scure/base';
import { encodeAddress, equal, findPreload, founderKeys, fromHex, getParams, signCert, toHex, verifyCert } from '../core/index.ts';
import type { Bytes, NetworkName, Params } from '../core/index.ts';
import { KEY_ROLES, createKeyFile, readKeyInfo, unlockKeyFile, unlockReserveKeyFile, writeNewFile } from './keyfile.ts';
import { checkSettings } from './settings-check.ts';
import type { KeyFileInfo, KeyRole } from './keyfile.ts';
import { askNewPassword, askPassword } from './password.ts';
import { checkCertForNetwork, certFileText, readCertFile } from './certfile.ts';
import { need, networkParams, nonNegativeInt, parseArgs } from './args.ts';

const HELP = `LMEOW key tool

  node src/signer/keytool.ts new-key --role master|checkpoint|reserve|vault|pool --out <file> [--network <name>]
      Makes a key and saves it encrypted with a password you type twice. Then prints what
      goes into params.ts: masterPubKeyHex for a master key, reserveAddress for a reserve key
      (for --network only, or for every network). A reserve key also has a backup key.
      A vault key is the owner's address of the door between the coin and the token. It has a
      backup key too. It never goes into params.ts. The tools take it as --vault and the
      site as vaultAddress.
      A pool key is a Solana key for the automated door. Its token account pays the way in.
      The tool prints its Solana address. Only the keeper opens the file.

  node src/signer/keytool.ts info --key <file> [--network <name>]
      Prints the same lines for an existing key file. No password needed.

  node src/signer/keytool.ts check-settings --key <file> --network <name>
      Opens a master or reserve key file with its password and compares it with that
      network's founder settings in params.ts. For a vault key file it says what the file is
      and compares nothing. Run it for both files before a network's
      first block is made. A wrong reserve address would lock the premine for good.

  node src/signer/keytool.ts pubkey --key <file>
      Prints the public key hex. No password needed.

  node src/signer/keytool.ts make-cert --master <file> --checkpoint-pubkey <hex or file>
      --serial <n> --valid-from <height> --network <name> --out <file>
      Writes a checkpoint key certificate signed by the master key.

  node src/signer/keytool.ts verify-cert --cert <file> --network <name>
      Checks a certificate against the network's master key.

Secret keys are never printed. Existing files are never overwritten.
`;

const out = (line: string) => process.stdout.write(line + '\n');

// The public key comes from a key file, a file holding hex, or hex typed inline.
function readPubKeyArg(arg: string): Bytes {
  let text = arg;
  if (existsSync(arg)) {
    const raw = readFileSync(arg, 'utf8');
    if (raw.trimStart().startsWith('{')) return readKeyInfo(arg).publicKey;
    text = raw;
  }
  const pk = fromHex(text.trim());
  if (pk.length !== 1952) throw new Error(`checkpoint public key must be 1952 bytes, got ${pk.length}`);
  return pk;
}

function masterOf(params: Params): Bytes | null {
  try {
    return founderKeys(params).masterPubKey;
  } catch {
    return null;
  }
}

const NETWORKS: NetworkName[] = ['main', 'testnet', 'regtest'];

// What the owner copies into params.ts for this key.
function printSettings(info: KeyFileInfo, only?: Params): void {
  out(`role: ${info.role}`);
  out(`public key: ${toHex(info.publicKey)}`);
  if (info.role === 'master') out('put the public key into params.ts as masterPubKeyHex');
  if (info.role === 'checkpoint') out('this key signs checkpoints only. Give its public key to make-cert.');
  if (info.role === 'reserve') {
    if (!info.address) throw new Error('this reserve key file names no address. Make a new reserve key file with this tool.');
    out('put the address of your network into params.ts as reserveAddress');
    for (const params of only ? [only] : NETWORKS.map(getParams)) {
      out(`reserveAddress (${params.name}): ${encodeAddress(params, info.address)}`);
    }
  }
  if (info.role === 'vault') {
    if (!info.address) throw new Error('this vault key file names no address. Make a new vault key file with this tool.');
    out('this is the vault of the door between the coin and the token.');
    out('Do NOT put it into params.ts. It is not the reserve.');
    out('Give the address to the tools as --vault and to the site as vaultAddress.');
    for (const params of only ? [only] : NETWORKS.map(getParams)) {
      out(`vault address (${params.name}): ${encodeAddress(params, info.address)}`);
    }
  }
  if (info.role === 'pool') {
    out('this is the pool key of the automated door. It is a Solana key, the same on every network.');
    out('Send the pool tokens to its token account and give that account to the keeper and the runner.');
    out(`pool Solana address: ${base58.encode(info.publicKey)}`);
  }
}

async function newKey(flags: Map<string, string | true>): Promise<void> {
  const role = need(flags, 'role') as KeyRole;
  if (!KEY_ROLES.includes(role)) throw new Error(`--role must be master, checkpoint, reserve, vault or pool`);
  const path = need(flags, 'out');
  const only = flags.has('network') ? networkParams(need(flags, 'network')) : undefined;
  const params = only ?? getParams('main');
  if (existsSync(path)) throw new Error(`${path} already exists. Refusing to overwrite a key file.`);
  // A key for a network with real coins is only made in a plain program.
  const preload = params.name === 'regtest' ? undefined : findPreload();
  if (preload) throw new Error(`this program was started with ${preload}, which loads other code into it. Start it from a plain terminal, with NODE_OPTIONS not set.`);
  const password = await askNewPassword();
  const info = createKeyFile(path, role, password);
  out(`saved ${role} key to ${path}`);
  printSettings(info, only);
}

async function makeCert(flags: Map<string, string | true>): Promise<void> {
  const params = networkParams(need(flags, 'network'));
  const masterPath = need(flags, 'master');
  const pubkey = readPubKeyArg(need(flags, 'checkpoint-pubkey'));
  const serial = nonNegativeInt(need(flags, 'serial'), '--serial');
  if (serial > 0xffffffff) throw new Error('--serial must fit in 32 bits');
  const validFrom = nonNegativeInt(need(flags, 'valid-from'), '--valid-from');
  const path = need(flags, 'out');
  if (existsSync(path)) throw new Error(`${path} already exists. Refusing to overwrite it.`);

  const info = readKeyInfo(masterPath);
  if (info.role !== 'master') throw new Error(`${masterPath} holds a ${info.role} key, not the master key`);
  const expected = masterOf(params);
  if (expected && !equal(expected, info.publicKey)) {
    throw new Error(`${masterPath} is not the ${params.name} master key. Nodes on ${params.name} would reject this certificate.`);
  }
  const { key } = unlockKeyFile(masterPath, await askPassword('Master key password: '));
  const cert = signCert(params, key.secretKey, serial, pubkey, validFrom);
  key.secretKey.fill(0);
  if (!verifyCert(params, cert, info.publicKey)) throw new Error('the new certificate does not verify. Nothing was written.');
  writeNewFile(path, certFileText(params, cert));
  out(`wrote certificate to ${path}: network ${params.name}, serial ${serial}, valid from height ${validFrom}`);
  if (!expected) out(`note: ${params.name} has no master key in params.ts yet, so it was checked only against ${masterPath}`);
}

function verifyCertCmd(flags: Map<string, string | true>): void {
  const params = networkParams(need(flags, 'network'));
  const { network, cert } = readCertFile(need(flags, 'cert'));
  if (!masterOf(params)) throw new Error(`${params.name} has no master key in params.ts yet, so no certificate can verify on it`);
  const problem = checkCertForNetwork(params, network, cert);
  if (problem) {
    out(`INVALID: ${problem}`);
    process.exitCode = 1;
    return;
  }
  out(`valid: network ${params.name}, serial ${cert.serial}, valid from height ${cert.validFromHeight}`);
  out(`checkpoint public key: ${toHex(cert.checkpointPubKey)}`);
}

// Opens the file with its password, so the comparison uses the keys the seed
// really makes and not only what the file says about itself.
async function checkSettingsCmd(flags: Map<string, string | true>): Promise<void> {
  const params = networkParams(need(flags, 'network'));
  const path = need(flags, 'key');
  const info = readKeyInfo(path);
  if (info.role === 'pool') {
    out('This is a pool key file of the automated door. A pool key has no setting in params.ts, so nothing was compared.');
    out(`pool Solana address: ${base58.encode(info.publicKey)}`);
    return;
  }
  if (info.role === 'vault') {
    out('This is a vault key file, the vault of the door between the coin and the token.');
    out('A vault key has no setting in params.ts, so nothing was compared. Never put its address there.');
    if (info.address) out(`vault address (${params.name}): ${encodeAddress(params, info.address)}`);
    return;
  }
  let verdict;
  if (info.role === 'reserve') {
    const key = unlockReserveKeyFile(path, await askPassword('Reserve key password: '));
    key.secretKey.fill(0);
    key.backupSecretKey.fill(0);
    verdict = checkSettings(params, 'reserve', key.publicKey, key.address);
  } else if (info.role === 'master') {
    const { key } = unlockKeyFile(path, await askPassword('Master key password: '));
    key.secretKey.fill(0);
    verdict = checkSettings(params, 'master', key.publicKey);
  } else {
    verdict = checkSettings(params, info.role, info.publicKey);
  }
  for (const line of verdict.lines) out(line);
  if (verdict.result === 'mismatch') process.exitCode = 1;
}

async function main(argv: string[]): Promise<void> {
  const { positional, flags } = parseArgs(argv);
  switch (positional[0]) {
    case 'new-key':
      return newKey(flags);
    case 'info':
      printSettings(readKeyInfo(need(flags, 'key')), flags.has('network') ? networkParams(need(flags, 'network')) : undefined);
      return;
    case 'check-settings':
      return checkSettingsCmd(flags);
    case 'pubkey':
      out(toHex(readKeyInfo(need(flags, 'key')).publicKey));
      return;
    case 'make-cert':
      return makeCert(flags);
    case 'verify-cert':
      return verifyCertCmd(flags);
    default:
      process.stdout.write(HELP);
      if (positional[0] !== undefined && positional[0] !== 'help') process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch((err: Error) => {
  process.stderr.write(`error: ${err.message}\n`);
  process.exitCode = 1;
});
