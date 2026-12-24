import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { getParams, toHex } from '../core/index.ts';
import type { NetworkName } from '../core/index.ts';
import { ChainState, PRUNE_KEEP_MIN } from './chain.ts';
import { startApi } from './api.ts';
import type { NodeChain } from './api.ts';
import { P2P } from './p2p.ts';
import { CheckerWatch, FINDINGS_FILE, clearCheckerFlag } from './checker-watch.ts';
import { DataDirLock } from './store.ts';

const HELP = `Usage: node src/node/main.ts [options]

  --network <name>        main, testnet or regtest (default regtest)
  --data <dir>            data folder (default ./data/<network>)
  --rpc-port <n>          HTTP API port (default from the network: 9332, 19332, 29332)
  --rpc-host <host>       HTTP API bind address (default 127.0.0.1)
  --p2p-port <n>          peer to peer port (default from the network: 9333, 19333, 29333)
  --p2p-host <host>       peer to peer bind address (default 127.0.0.1)
  --connect <host:port>   peers to keep connected to, comma separated
  --no-p2p                run without peer to peer
  --block-max-bytes <n>   body size cap for this node's block templates
                          (default 1000000, at most the 4000000 byte block limit)
  --prune                 keep full blocks only for the newest 20160 blocks
  --prune-keep <n>        keep full blocks for the newest n blocks, n at least 20160
                          (turns pruning on)
  --clear-alarm           clear a stored alarm in the data folder and exit
  --checker <json>        run the second block checker beside the node, given as a
                          JSON list: the program and its arguments, for example
                          '["/usr/local/bin/lmeow-check"]'. It changes no rule.
  --checker-timeout <s>   seconds the checker may take for one answer (default 60)
  --clear-checker         clear a stored checker disagreement in the data folder and exit
  --aux-switch-height <n> testnet and regtest only: switch merged mining on from height n,
                          for a rehearsal on a closed network. Use a new data folder.
  --help                  show this text
`;

interface Options {
  network: NetworkName;
  data?: string;
  rpcPort?: number;
  rpcHost: string;
  p2pPort?: number;
  p2pHost: string;
  connect: { host: string; port: number }[];
  p2p: boolean;
  clearAlarm: boolean;
  blockMaxBytes?: number;
  pruneKeep?: number;
  checker?: string[];
  checkerTimeout?: number;
  clearChecker: boolean;
  auxSwitchHeight?: number;
}

function fail(message: string): never {
  process.stderr.write(message + '\n');
  process.exit(1);
}

function portArg(flag: string, v: string | undefined): number {
  const n = Number(v);
  if (!v || !Number.isInteger(n) || n < 0 || n > 65535) fail(`${flag} needs a port number, got ${v ?? 'nothing'}`);
  return n;
}

function hostPort(text: string): { host: string; port: number } {
  const i = text.lastIndexOf(':');
  if (i <= 0) fail(`--connect expects host:port, got ${text}`);
  return { host: text.slice(0, i), port: portArg('--connect', text.slice(i + 1)) };
}

function parseArgs(argv: string[]): Options {
  const o: Options = { network: 'regtest', rpcHost: '127.0.0.1', p2pHost: '127.0.0.1', connect: [], p2p: true, clearAlarm: false, clearChecker: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) fail(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case '--help':
      case '-h':
        process.stdout.write(HELP);
        process.exit(0);
      case '--network': {
        const v = value();
        if (v !== 'main' && v !== 'testnet' && v !== 'regtest') fail(`unknown network ${v}, use main, testnet or regtest`);
        o.network = v;
        break;
      }
      case '--data':
        o.data = value();
        break;
      case '--rpc-port':
        o.rpcPort = portArg(flag, value());
        break;
      case '--rpc-host':
        o.rpcHost = value();
        break;
      case '--p2p-port':
        o.p2pPort = portArg(flag, value());
        break;
      case '--p2p-host':
        o.p2pHost = value();
        break;
      case '--connect':
        for (const part of value().split(',')) if (part.trim()) o.connect.push(hostPort(part.trim()));
        break;
      case '--no-p2p':
        o.p2p = false;
        break;
      case '--clear-alarm':
        o.clearAlarm = true;
        break;
      case '--clear-checker':
        o.clearChecker = true;
        break;
      case '--checker': {
        const v = value();
        let list: unknown;
        try {
          list = JSON.parse(v);
        } catch {
          fail(`--checker needs a JSON list of strings, got ${v}`);
        }
        if (!Array.isArray(list) || list.length === 0 || list.some((x) => typeof x !== 'string')) fail(`--checker needs a JSON list of strings, got ${v}`);
        o.checker = list as string[];
        break;
      }
      case '--checker-timeout': {
        const v = value();
        const n = Number(v);
        if (!/^\d+$/.test(v) || n < 1) fail(`--checker-timeout needs a whole number of seconds, got ${v}`);
        o.checkerTimeout = n;
        break;
      }
      case '--prune':
        o.pruneKeep ??= PRUNE_KEEP_MIN;
        break;
      case '--prune-keep': {
        const v = value();
        const n = Number(v);
        if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n < PRUNE_KEEP_MIN) {
          fail(`--prune-keep must be a whole number of at least ${PRUNE_KEEP_MIN} blocks, got ${v}.`);
        }
        o.pruneKeep = n;
        break;
      }
      case '--block-max-bytes': {
        const v = value();
        const n = Number(v);
        if (!/^\d+$/.test(v) || !Number.isSafeInteger(n)) fail(`--block-max-bytes needs a whole number of bytes, got ${v}`);
        o.blockMaxBytes = n;
        break;
      }
      case '--aux-switch-height': {
        const v = value();
        const n = Number(v);
        if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n < 1) fail(`--aux-switch-height must be a whole number of at least 1, got ${v}`);
        o.auxSwitchHeight = n;
        break;
      }
      default:
        fail(`unknown option ${flag}. Run with --help to see the options.`);
    }
  }
  // The main network takes its switch height from src/core/params.ts only, never from a flag.
  if (o.auxSwitchHeight !== undefined && o.network !== 'testnet' && o.network !== 'regtest') {
    fail('--aux-switch-height cannot be used on main. It is for a rehearsal on testnet or regtest.');
  }
  return o;
}

function log(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

const short = (v: Uint8Array) => toHex(v).slice(0, 16);

interface TipRef {
  height: number;
  id: Uint8Array;
}

const tipText = (t: TipRef) => `${t.height}:${short(t.id)}`;

async function main(): Promise<void> {
  const o = parseArgs(process.argv.slice(2));
  // The one params value of this program: the chain, templates, the API, the peer code, pruning
  // and the checker all get this object. A switch height from the flag is set here only.
  const base = getParams(o.network);
  const params = o.auxSwitchHeight === undefined || base.name === 'main' ? base : { ...base, auxSwitchHeight: o.auxSwitchHeight };
  if (o.network === 'main' && (params.masterPubKeyHex === null || params.reserveAddress === null)) {
    fail('The main network cannot start yet because the founder keys are not set in src/core/params.ts.');
  }

  const dataDir = resolve(o.data ?? `data/${o.network}`);
  mkdirSync(dataDir, { recursive: true });
  // One node per data folder (fault H5). Taken before anything reads, writes or prunes in the
  // folder. The operating system drops it when this process ends, also after kill -9.
  let lock: DataDirLock;
  try {
    lock = DataDirLock.acquire(dataDir);
  } catch (e) {
    fail((e as Error).message);
  }
  if (o.clearChecker) {
    const was = clearCheckerFlag(dataDir);
    lock.release();
    process.stdout.write(
      was === null
        ? `There was no checker disagreement to clear in ${dataDir}.\n`
        : `Cleared the checker disagreement at height ${was.height} in ${dataDir}: ${was.what}. The records stay in ${FINDINGS_FILE}.\n`,
    );
    return;
  }
  const watch = o.checker && !o.clearAlarm
    ? new CheckerWatch({ params, command: o.checker, dataDir, timeoutMs: (o.checkerTimeout ?? 60) * 1000, restartDelayMs: 10_000, log })
    : undefined;
  if (o.blockMaxBytes !== undefined && (o.blockMaxBytes < 4 || o.blockMaxBytes > params.maxBlockBodyBytes)) {
    fail(`--block-max-bytes must be from 4 to ${params.maxBlockBodyBytes}, the block size limit, got ${o.blockMaxBytes}`);
  }
  if (o.auxSwitchHeight !== undefined) log(`merged mining switch at height ${o.auxSwitchHeight} from --aux-switch-height, network=${params.name}. A rehearsal setting: never for main.`);
  // On every network, so operators can check that all their servers run the same switch height.
  // Not for --clear-alarm, which prints one line and exits.
  if (!o.clearAlarm) log(`aux-switch-height ${params.auxSwitchHeight === null ? 'none' : params.auxSwitchHeight} network=${params.name}`);
  if (o.pruneKeep !== undefined && !o.clearAlarm) log(`pruning on: keeping full blocks for the newest ${o.pruneKeep} blocks`);
  // The store opened next takes over this lock, so the folder is never unlocked in between.
  lock.handToNextStore();
  const chain = ChainState.open({ params, dataDir, blockMaxBytes: o.blockMaxBytes, pruneKeep: o.clearAlarm ? undefined : o.pruneKeep, log, watch });
  if (o.clearAlarm) {
    const reason = chain.alarm();
    const height = chain.alarmHeight();
    chain.clearAlarm();
    chain.close();
    if (reason === null) {
      process.stdout.write(`There was no alarm to clear in ${dataDir}.\n`);
    } else {
      process.stdout.write(
        `Cleared the alarm at height ${height ?? 'unknown'} in ${dataDir}, reason was: ${reason}. ` +
          'Do this only after you have checked which history is the right one.\n',
      );
    }
    return;
  }
  const node: NodeChain = chain;
  if (o.pruneKeep === undefined && chain.lowestBlock() > 0) {
    log(`This data folder was pruned below height ${chain.lowestBlock()}. Running without --prune does not bring those blocks back.`);
  }

  chain.on('block', (e: { height: number; id: Uint8Array }) => log(`block height=${e.height} id=${short(e.id)}`));
  chain.on('reorg', (e: { depth: number; oldTip: TipRef; newTip: TipRef }) =>
    log(`reorg depth=${e.depth} old=${tipText(e.oldTip)} new=${tipText(e.newTip)}`));
  chain.on('reorg-refused', (e: { depth: number; reason: string; forkTip: TipRef }) =>
    log(`reorg-refused depth=${e.depth} fork=${tipText(e.forkTip)} reason=${e.reason}`));
  chain.on('checkpoint', (e: { height: number; blockId: Uint8Array }) =>
    log(`checkpoint height=${e.height} block=${short(e.blockId)}`));
  chain.on('alarm', (e: { reason: string }) => log(`alarm ${e.reason}`));
  if (watch) {
    watch.attach(chain);
    log(`checker on: ${JSON.stringify(o.checker)}. It changes no rule of this node.`);
    void watch.start();
  }

  let p2p: P2P | undefined;
  if (o.p2p) {
    p2p = new P2P({ chain: node, port: o.p2pPort ?? params.p2pPort, host: o.p2pHost, connect: o.connect, log });
    const port = await p2p.start();
    log(`p2p listening on ${o.p2pHost}:${port}`);
  }
  const api = await startApi({ chain: node, net: p2p, host: o.rpcHost, port: o.rpcPort ?? params.rpcPort, checker: watch, log });
  const tip = chain.tip();
  log(`api listening on http://${o.rpcHost}:${api.port} network=${params.name} data=${dataDir} height=${tip.height}`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log('shutting down');
    await api.close();
    await p2p?.stop();
    await watch?.stop();
    chain.close();
    log('stopped');
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((e: unknown) => fail(`node failed to start: ${(e as Error).message}`));
