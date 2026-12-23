// A look at the pay button's wallet side. Starts the wallet page against the pretend
// node with a funded test wallet in a temp folder that is already open, and a known
// vault. Prints pay links to try. Ctrl+C stops it all and removes the temp folder.
//   node src/wallet/dev/pay-preview.ts [--network regtest|testnet] [--vault <address>] [--port <n>]
// On regtest the wallet is the public test phrase of the wallet tests. On testnet that
// phrase is refused, so a fresh wallet is made with the wallet's own generator. Its
// phrase and password are never printed. The coins on the pretend node have no value.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import { COIN, encodeAddress, getParams, newMnemonic } from '../../core/index.ts';
import { InputError } from '../amount.ts';
import { doorVaultFor } from '../door-note.ts';
import { startFakeNode } from '../fake-node.ts';
import type { KeystoreFile } from '../keystore.ts';
import { MIN_SCRYPT_N, encryptKeystore, unlockKeystore, writeKeystore } from '../keystore.ts';
import { startUiServer } from '../server.ts';

function flags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, '');
    if (!['network', 'vault', 'port'].includes(name) || argv[i + 1] === undefined) {
      throw new InputError('Usage: node src/wallet/dev/pay-preview.ts [--network regtest|testnet] [--vault <address>] [--port <n>]');
    }
    out[name] = argv[i + 1];
  }
  return out;
}

const f = flags(process.argv.slice(2));
const network = f.network ?? 'regtest';
if (network !== 'regtest' && network !== 'testnet') throw new InputError('The preview runs on regtest or testnet only.');
const params = getParams(network);
const port = f.port === undefined ? 9349 : Number(f.port);
const vault = doorVaultFor(params, f.vault ?? encodeAddress(params, new Uint8Array(32).fill(9)));
const notVault = encodeAddress(params, new Uint8Array(32).fill(7));
const solana = base58.encode(ed25519.getPublicKey(new Uint8Array(32).fill(1)));
// The public test phrase the wallet tests use. Regtest only.
const TEST_PHRASE = Array(23).fill('abandon').join(' ') + ' art';
const TEST_PASSWORD = 'preview tabby 9349';

function testnetWallet(): { ks: KeystoreFile; password: string } {
  for (let i = 0; ; i++) {
    const phrase = newMnemonic();
    const password = newMnemonic().split(' ').slice(0, 5).join(' ');
    try {
      return { ks: encryptKeystore(params, phrase, password, { N: MIN_SCRYPT_N, r: 8, p: 1 }), password };
    } catch (e) {
      if (!(e instanceof InputError) || i >= 5) throw e;
    }
  }
}

const dir = mkdtempSync(join(tmpdir(), 'lmeow-pay-preview-'));
const file = join(dir, 'wallet.json');
const { ks, password } = network === 'regtest'
  ? { ks: encryptKeystore(params, TEST_PHRASE, TEST_PASSWORD, { N: 1 << 12, r: 8, p: 1 }), password: TEST_PASSWORD }
  : testnetWallet();
writeKeystore(file, ks);
const node = await startFakeNode(params, 5000n * COIN, 0);
const ui = await startUiServer({ params, walletFile: file, nodeUrl: node.url, port, doorVault: vault });
ui.session.set(unlockKeystore(params, ks, password));

let stopping = false;
async function stop(): Promise<void> {
  // A second Ctrl+C ends the program at once.
  if (stopping) process.exit(130);
  stopping = true;
  await ui.close();
  await node.close();
  rmSync(dir, { recursive: true, force: true });
  console.log('\nStopped. The temp wallet folder is removed.');
  // No process.exit here. On Windows it can crash while a connection to the node is still closing.
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());

const base = `http://127.0.0.1:${ui.port}/`;
const now = Math.floor(Date.now() / 1000);
function payLink(over: Record<string, string>): string {
  const q = { pay: '1', network, to: vault, amount: '1002', memo: `lmeow-door:1:${solana}`, expires: String(now + 900), ...over };
  return base + '#' + new URLSearchParams(q).toString();
}
const otherNetwork = network === 'regtest' ? 'testnet' : 'regtest';

console.log(`Wallet page for the pay button, ${network}, pretend node. Test coins only.\n`);
console.log('1. Open the wallet first. It is already open with 5,000 test LMEOW.');
console.log(
  network === 'regtest'
    ? '   If it locks itself, its password is in src/wallet/dev/pay-preview.ts.'
    : '   Its password is not shown. If it locks itself, stop this script and start it again.',
);
console.log(`   ${ui.url}\n`);
console.log(`Wallet address: ${ks.address}`);
console.log(`Vault: ${vault}`);
console.log(`Solana wallet in the note: ${solana}`);
console.log(`Temp wallet folder: ${dir}\n`);
console.log('2. Then open these in new tabs. The links run out 15 minutes after this start.\n');
console.log('Should be accepted:');
console.log(`   ${payLink({})}\n`);
console.log('Should be refused, wrong network:');
console.log(`   ${payLink({ network: otherNetwork, to: encodeAddress(getParams(otherNetwork), new Uint8Array(32).fill(9)) })}\n`);
console.log('Should be refused, run out:');
console.log(`   ${payLink({ expires: String(now - 60) })}\n`);
console.log('Should be refused, door note to an address that is not the vault:');
console.log(`   ${payLink({ to: notVault })}\n`);
console.log('Press Ctrl+C to stop.');
