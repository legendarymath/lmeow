import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { devSecretKeys, equal, signCert } from '../core/index.ts';
import type { CheckpointKeyCert, KeyPair, Params } from '../core/index.ts';
import { need, networkParams, parseArgs } from './args.ts';
import { checkCertForNetwork, readCertFile } from './certfile.ts';
import { NodeClient } from './client.ts';
import { unlockKeyFile } from './keyfile.ts';
import { askPassword } from './password.ts';
import { STOP_FILE, Signer } from './signer.ts';

const HELP = `LMEOW checkpoint signer

  node src/signer/main.ts --network <name> --node <url> --key <file> --cert <file> --state <folder>
  node src/signer/main.ts --network testnet|regtest --node <url> --dev --state <folder>
      Signs a checkpoint at every height that is a multiple of 10, once 2 blocks are on top.
      --dev uses the public dev keys from core genesis.ts and makes its own certificate.

  node src/signer/main.ts stop --state <folder>     create the STOP file, signing halts
  node src/signer/main.ts resume --state <folder>   remove the STOP file, signing continues
`;

function log(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

// One signer per state folder. Two signers on one record could each sign a
// different block at the same height.
function takeLock(stateDir: string): () => void {
  const path = join(stateDir, 'LOCK');
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, 'utf8').trim());
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {}
    if (alive) throw new Error(`another signer (process ${pid}) is using ${stateDir}`);
    rmSync(path);
  }
  const fd = openSync(path, 'wx');
  writeSync(fd, String(process.pid));
  closeSync(fd);
  return () => rmSync(path, { force: true });
}

async function loadKeys(params: Params, flags: Map<string, string | true>): Promise<{ key: KeyPair; cert: CheckpointKeyCert }> {
  if (flags.has('dev')) {
    if (!params.devKeys) throw new Error(`--dev only works on testnet and regtest`);
    const dev = devSecretKeys(params);
    return { key: dev.checkpoint, cert: signCert(params, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0) };
  }
  const { network, cert } = readCertFile(need(flags, 'cert'));
  const problem = checkCertForNetwork(params, network, cert);
  if (problem) throw new Error(problem);
  const keyPath = need(flags, 'key');
  const { role, key } = unlockKeyFile(keyPath, await askPassword(`Password for ${keyPath}: `));
  if (role !== 'checkpoint') throw new Error(`${keyPath} holds a ${role} key. The signer only runs with a checkpoint key.`);
  if (!equal(key.publicKey, cert.checkpointPubKey)) throw new Error(`the certificate is for a different checkpoint key than ${keyPath}`);
  return { key, cert };
}

async function run(flags: Map<string, string | true>): Promise<void> {
  const params = networkParams(need(flags, 'network'));
  const stateDir = resolve(need(flags, 'state'));
  const client = new NodeClient(need(flags, 'node'));
  const { key, cert } = await loadKeys(params, flags);
  mkdirSync(stateDir, { recursive: true });
  const unlock = takeLock(stateDir);

  const signer = new Signer({ params, client, stateDir, key, cert, log, pollMs: Math.min(5000, params.targetBlockTime * 500) });
  log(`signer started: network ${params.name}, node ${client.base}, certificate serial ${cert.serial}, state ${stateDir}`);
  const last = signer.signedHeights().at(-1);
  log(last === undefined ? 'no checkpoints signed yet' : `last signed height ${last}`);
  if (signer.alarmed) log(`ALARM from an earlier run: ${signer.alarmed}`);

  let stopping = false;
  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    log('stopping');
    signer.stop();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    await signer.run();
  } finally {
    key.secretKey.fill(0);
    unlock();
  }
  log('stopped');
}

async function main(argv: string[]): Promise<void> {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0];
  if (cmd === 'stop' || cmd === 'resume') {
    const stateDir = resolve(need(flags, 'state'));
    const path = join(stateDir, STOP_FILE);
    if (cmd === 'stop') {
      mkdirSync(stateDir, { recursive: true });
      if (!existsSync(path)) closeSync(openSync(path, 'w'));
      console.log(`created ${path}. The signer signs nothing until "resume".`);
    } else {
      rmSync(path, { force: true });
      console.log(`removed ${path}. The signer will continue on its next pass.`);
    }
    return;
  }
  if (cmd !== undefined || flags.has('help') || !flags.has('network')) {
    process.stdout.write(HELP);
    if (cmd !== undefined && cmd !== 'help') process.exitCode = 1;
    return;
  }
  await run(flags);
}

main(process.argv.slice(2)).catch((err: Error) => {
  process.stderr.write(`error: ${err.message}\n`);
  process.exitCode = 1;
});
