import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isSea } from 'node:sea';
import type { Params } from '../core/index.ts';
import { findPreload, isValidMnemonic, newMnemonic, utf8 } from '../core/index.ts';
import { InputError, formatAmount } from './amount.ts';
import { NodeClient } from './client.ts';
import { WrongPasswordError, checkPassword, encryptKeystore, normalizePhrase, readKeystore, unlockKeystore, writeKeystore } from './keystore.ts';
import { ask, stopInput } from './prompt.ts';
import { UI_PORT, startUiServer } from './server.ts';
import { doorVaultFor } from './door-note.ts';
import { buildSettings, chooseNetwork, chooseNode, dataHome, holdWindow, makeDataHome, readSettings, realScreen, runDesktop } from './desktop.ts';
import { installSelf } from './install.ts';
import { checkOutsideBundle, makePrivate } from './mac-files.ts';
import { earlyNoticeHome, failureText } from './mac-notice.ts';
import { startOnItsOwn, withoutFinderArgs } from './mac-start.ts';
import { readStart } from './start-link.ts';
import { latestUrl } from './update.ts';
import { DOOR_VAULT_CHECKED, DOOR_WALLET_LINE, SLOW_SIGNING_NOTE, TWO_KEYS_NOTE, UnclearSendError, describeError, planSend, sendContext, sendNow, submitSigned, walletParams, wipeKey } from './wallet.ts';

const PACKED = isSea();
const ARGV = process.platform === 'darwin' ? withoutFinderArgs(process.argv.slice(2), PACKED) : process.argv.slice(2);
// With a pay link among them no other argument counts (start-link.ts).
const START = readStart(ARGV, PACKED);
// A double click, or a start from a pay link.
const PLAIN = PACKED && START.args.length === 0;
// The packed program has no black window to print to. A plain start tells the person in a window of its own.
let windowed = PLAIN;
let noticeHome = process.platform === 'darwin' ? earlyNoticeHome(process.env) : join(tmpdir(), 'lmeow-wallet');
const RUN = PACKED ? basename(process.execPath) : 'node src/wallet/main.ts';
const WALLET_DEFAULT = PACKED ? 'in your LMEOW data folder' : 'in this folder';

const USAGE = `LMEOW wallet.

  ${RUN} <command> [options]

Commands
  new                      make a new wallet and show its 24 word recovery phrase once.
                           With --dice the program first asks for dice rolls or random
                           typing and mixes them into the computer's own randomness
  restore                  rebuild a wallet from a recovery phrase you wrote down
  address                  print your address and what protects it
  balance                  ask the node for your balance
  send <to> <amount>       send LMEOW. Options: --fee <amount> --memo <text>
  history                  list your recent transfers
  ui                       open the wallet page on http://127.0.0.1:${UI_PORT}

Options
  --network <name>         main, testnet or regtest (default regtest)
  --node <url>             node address (default http://127.0.0.1:<network RPC port>)
  --wallet <file>          wallet file (default lmeow-wallet-<network>.json ${WALLET_DEFAULT})
  --door-vault <address>   the door's vault on a test network, for send and ui
${PACKED ? '  --no-open                with no command, start the wallet page without opening the browser\n\nWith no command the wallet starts and opens in its own window.\n' : ''}`;

interface Args {
  command: string;
  positional: string[];
  flags: Record<string, string>;
}

function parseArgs(argv: string[]): Args {
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      flags.help = '1';
    } else if (a === '--dice') {
      flags.dice = '1';
    } else if (a.startsWith('--')) {
      const name = a.slice(2);
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new InputError(`--${name} needs a value.`);
      flags[name] = v;
      i++;
    } else {
      positional.push(a);
    }
  }
  const known = ['help', 'network', 'node', 'wallet', 'fee', 'memo', 'dice', 'door-vault'];
  for (const k of Object.keys(flags)) if (!known.includes(k)) throw new InputError(`Unknown option --${k}.`);
  return { command: positional.shift() ?? '', positional, flags };
}

async function newPassword(): Promise<string> {
  for (;;) {
    const p = await ask('Choose a password for this wallet file: ', true);
    try {
      checkPassword(p);
    } catch (e) {
      console.log(describeError(e));
      continue;
    }
    const p2 = await ask('Type it again: ', true);
    if (p === p2) return p;
    console.log('The two passwords are different. Try again.');
  }
}

function loadWallet(params: Params, file: string) {
  const ks = readKeystore(file);
  if (ks.network !== params.name) throw new InputError(`This wallet file is for the ${ks.network} network. Use --network ${ks.network}.`);
  return ks;
}

async function unlock(params: Params, file: string) {
  const ks = loadWallet(params, file);
  for (let tries = 0; tries < 3; tries++) {
    const p = await ask('Wallet password: ', true);
    try {
      return { key: unlockKeystore(params, ks, p), address: ks.address };
    } catch (e) {
      if (!(e instanceof WrongPasswordError)) throw e;
      console.log('That password does not open this wallet. Check it and try again.');
    }
  }
  throw new InputError('Three wrong passwords. Nothing was sent.');
}

function clearScreen(): void {
  if (process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
}

// The commands that make or restore a key run only in a plain program. On
// regtest the coins are worth nothing, so test tools may load what they like.
function refusePreloads(params: Params): void {
  const found = params.name === 'regtest' ? undefined : findPreload();
  if (found) {
    throw new InputError(`This program was started with ${found}, which loads other code into it. Start the wallet from a plain terminal, with NODE_OPTIONS not set.`);
  }
}

async function cmdNew(params: Params, file: string, dice: boolean): Promise<void> {
  if (existsSync(file)) throw new InputError(`A wallet file already exists at ${file}. Choose another file with --wallet.`);
  // The phrase is printed once. If the output goes to a file or another program it would be saved there.
  if (!process.stdout.isTTY) {
    throw new InputError('Run this command in a terminal window. Its output is going to a file or another program, and the recovery phrase would be saved there.');
  }
  refusePreloads(params);
  let typed = '';
  if (dice) {
    console.log('\nRoll a die 50 times or more and type the numbers, or type random keys for a while.');
    console.log('What you type is mixed into the computer\'s own randomness. It adds to it and never replaces it.');
    typed = await ask('Type, then press Enter: ', true);
  }
  const words = newMnemonic(utf8(typed)).split(' ');
  console.log('\nYour recovery phrase. Write these 24 words on paper, in order.');
  console.log('Anyone with these words can take your coins. Anyone without them, including you, cannot get them back.\n');
  for (let i = 0; i < 24; i += 4) {
    console.log(words.slice(i, i + 4).map((w, j) => `${String(i + j + 1).padStart(2)}. ${w.padEnd(10)}`).join(' '));
  }
  console.log('');
  await ask('Press Enter when they are written down. ');
  clearScreen();
  const picks = new Set<number>();
  while (picks.size < 3) picks.add(randomInt(24));
  console.log('Check your paper. Type the words it asks for.');
  for (const i of [...picks].sort((a, b) => a - b)) {
    for (;;) {
      const w = normalizePhrase(await ask(`Word ${i + 1}: `));
      if (w === words[i]) break;
      console.log(`That is not word ${i + 1}. Look at your paper again.`);
    }
  }
  const password = await newPassword();
  const ks = encryptKeystore(params, words.join(' '), password);
  writeKeystore(file, ks);
  console.log(`\nWallet saved to ${file}`);
  console.log(`Your address: ${ks.address}`);
}

async function cmdRestore(params: Params, file: string): Promise<void> {
  if (existsSync(file)) throw new InputError(`A wallet file already exists at ${file}. Choose another file with --wallet.`);
  refusePreloads(params);
  console.log('Only type a phrase that an LMEOW wallet made. Never type the phrase of another coin\'s wallet here.');
  let phrase = '';
  for (;;) {
    phrase = normalizePhrase(await ask('Type your 24 words, separated by spaces: ', true));
    if (isValidMnemonic(phrase)) break;
    const n = phrase ? phrase.split(' ').length : 0;
    console.log(n === 24 ? 'One of the words is wrong. Check the spelling and the order.' : `That was ${n} words. The phrase has 24.`);
  }
  const password = await newPassword();
  const ks = encryptKeystore(params, phrase, password);
  writeKeystore(file, ks);
  console.log(`\nWallet saved to ${file}`);
  console.log(`Your address: ${ks.address}`);
}

async function cmdSend(params: Params, client: NodeClient, file: string, a: Args, doorVault: string): Promise<void> {
  const [to, amount] = a.positional;
  if (!to || !amount) throw new InputError('Usage: send <address> <amount> [--fee <amount>] [--memo <text>]');
  const ks = loadWallet(params, file);
  const req = { to, amount, fee: a.flags.fee, memo: a.flags.memo };
  const plan = planSend(params, ks.address, await sendContext(params, client, ks.address), req, doorVault);
  console.log('');
  console.log(`To:      ${plan.to}`);
  console.log(`Amount:  ${formatAmount(plan.amount)} LMEOW`);
  console.log(`Fee:     ${formatAmount(plan.fee)} LMEOW`);
  console.log(`Total:   ${formatAmount(plan.total)} LMEOW`);
  if (plan.memoText) console.log(`Note:    ${plan.memoText}`);
  console.log(`Left after: ${formatAmount(plan.balanceAfter)} LMEOW`);
  if (plan.door) {
    console.log(`\n${DOOR_WALLET_LINE(plan.door.wallet)}`);
    console.log(DOOR_VAULT_CHECKED);
  }
  if (plan.txType === 0) console.log('\nA first transfer carries your public key, so it costs more than later ones.');
  if (plan.backupEra) console.log(`\n${SLOW_SIGNING_NOTE} The backup signature is larger, so the fee is higher.`);
  if (plan.toSelf) console.log('\nThis is your own address. You would pay the fee and keep the rest.');
  console.log('');
  const yes = (await ask('Type yes to send, anything else to stop: ')).trim().toLowerCase();
  if (yes !== 'yes') {
    console.log('Stopped. Nothing was sent.');
    return;
  }
  const { key } = await unlock(params, file);
  let unclear: UnclearSendError;
  try {
    if (plan.backupEra) console.log('Signing. This takes a few seconds.');
    const sent = await sendNow(params, client, key, ks.address, req, plan.fee, { doorVault });
    if (sent.fellBack) console.log(`It went as a first transfer, at the fee you set of ${formatAmount(sent.plan.fee)} LMEOW.`);
    console.log(`Sent. Transaction id: ${sent.txid}`);
    return;
  } catch (e) {
    if (!(e instanceof UnclearSendError)) throw e;
    unclear = e;
  } finally {
    wipeKey(key);
  }
  // The reply was lost. Only the same signed bytes are ever sent again.
  for (;;) {
    console.log(`\n${unclear.message}`);
    const again = (await ask('Type yes to send the same transfer again, anything else to stop: ')).trim().toLowerCase();
    if (again !== 'yes') {
      console.log('Stopped. Check your history to see whether the transfer arrived.');
      return;
    }
    try {
      console.log(`Sent. Transaction id: ${await submitSigned(client, unclear.signed)}`);
      return;
    } catch (e) {
      if (!(e instanceof UnclearSendError)) throw e;
    }
  }
}

async function cmdHistory(params: Params, client: NodeClient, file: string): Promise<void> {
  const me = loadWallet(params, file).address;
  const items = await client.history(me, 50);
  if (items.length === 0) {
    console.log('No transfers yet.');
    return;
  }
  for (const h of items) {
    const out = h.from === me;
    const where = h.height === null ? 'waiting' : `block ${h.height}`;
    const line = out ? `sent ${formatAmount(h.amount)} to ${h.to}, fee ${formatAmount(h.fee)}` : `got ${formatAmount(h.amount)} from ${h.from}`;
    console.log(`${where.padEnd(13)} ${line}${h.memo ? `  note: ${h.memo}` : ''}`);
    console.log(`${''.padEnd(13)} id ${h.txid}`);
  }
}

async function main(): Promise<void> {
  const argv = START.args;
  const noOpen = PACKED && argv.includes('--no-open');
  const a = parseArgs(PACKED ? argv.filter((x) => x !== '--no-open') : argv);
  windowed = PACKED && !a.command && !noOpen && !a.flags.help;
  if (a.flags.help || (!a.command && !PACKED)) {
    console.log(USAGE);
    return;
  }
  if (windowed && startOnItsOwn(process.platform, process.env, process.execPath, ARGV)) return;
  let params: Params;
  let file: string;
  let nodeUrl: string;
  let home = '';
  let buildNumber: number | undefined;
  if (PACKED) {
    home = resolve(dataHome(process.platform, process.env, homedir()));
    checkOutsideBundle(process.platform, process.execPath, home);
    makeDataHome(home);
    // A double click or a pay link starts the wallet in a folder that the opener chose. The wallet reads nothing from
    // that folder, and the programs it starts (the window, reg.exe, the shortcut maker) must not begin there either.
    if (PLAIN) {
      try {
        process.chdir(home);
      } catch {
        // The wallet works from any folder.
      }
    }
    makePrivate(process.platform, home);
    noticeHome = home;
    const build = buildSettings();
    buildNumber = build.build;
    const settings = readSettings(home);
    params = walletParams(chooseNetwork(a.flags, settings, build));
    file = resolve(a.flags.wallet ?? join(home, `lmeow-wallet-${params.name}.json`));
    checkOutsideBundle(process.platform, process.execPath, file);
    nodeUrl = chooseNode(params.name, params.rpcPort, a.flags, settings, build);
  } else {
    params = walletParams(a.flags.network ?? 'regtest');
    file = resolve(a.flags.wallet ?? `lmeow-wallet-${params.name}.json`);
    nodeUrl = a.flags.node ?? `http://127.0.0.1:${params.rpcPort}`;
  }
  const doorVault = doorVaultFor(params, a.flags['door-vault']);
  const client = new NodeClient(nodeUrl);
  if (!a.command) {
    const started = await runDesktop({ params, walletFile: file, nodeUrl, home, doorVault: a.flags['door-vault'], open: !noOpen, build: buildNumber, latestUrl: latestUrl(process.platform), payOffer: START.offer ?? undefined });
    // The first plain start puts the wallet in the Programs folder and makes its shortcuts.
    // It waits a moment so the window comes up first.
    if (started && !noOpen) setTimeout(() => void installSelf(process.execPath, process.platform, process.env, { build: buildNumber, tell: (text) => realScreen(home).notice(text) }), 1500).unref();
    return;
  }

  switch (a.command) {
    case 'new':
      return cmdNew(params, file, a.flags.dice === '1');
    case 'restore':
      return cmdRestore(params, file);
    case 'address':
      console.log(loadWallet(params, file).address);
      console.log(TWO_KEYS_NOTE);
      return;
    case 'balance': {
      const acct = await client.account(loadWallet(params, file).address);
      console.log(`${formatAmount(acct.balance)} LMEOW`);
      return;
    }
    case 'send':
      return cmdSend(params, client, file, a, doorVault);
    case 'history':
      return cmdHistory(params, client, file);
    case 'ui': {
      const ui = await startUiServer({ params, walletFile: file, nodeUrl, doorVault: a.flags['door-vault'] });
      console.log('Wallet page is running. Open this address in your browser:');
      console.log(`\n  ${ui.url}\n`);
      console.log('The part after # is this session\'s key. Do not share it. Press Ctrl+C to stop.');
      const stop = () => void ui.close().then(() => process.exit(0));
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return;
    }
    default:
      throw new InputError(`Unknown command "${a.command}". Run with --help to see the commands.`);
  }
}

main()
  .then(() => stopInput())
  .catch(async (e) => {
    console.error(describeError(e));
    process.exitCode = 1;
    if (windowed) realScreen(noticeHome).notice(process.platform === 'darwin' ? failureText(e) : describeError(e));
    if (PLAIN) await holdWindow();
    stopInput();
  });
