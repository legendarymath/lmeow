import { hostname } from 'node:os';
import { decodeAddress, getParams } from '../core/index.ts';
import type { NetworkName, Params } from '../core/index.ts';
import { Engine } from './engine.ts';
import { PoolMiner } from './pool.ts';
import type { PoolWork } from './pool.ts';
import { SoloMiner } from './solo.ts';
import type { SoloWork } from './solo.ts';
import { formatRate } from './work.ts';

export const AGENT = 'lmeow-miner/0.1';

export const USAGE = `LMEOW miner

Solo, against your own node:
  node src/miner/main.ts --network regtest --address <address> [--node http://127.0.0.1:29332] [--threads N]

Pool:
  node src/miner/main.ts --network regtest --pool 127.0.0.1:9340 --address <address> [--worker name] [--threads N]

Options:
  --network   main, testnet or regtest
  --address   address that receives the reward (solo) or the pool payouts
  --node      node API url, default http://127.0.0.1:<rpc port of the network>
  --pool      host:port of a Stratum pool, switches to pool mode
  --worker    name shown by the pool, default the computer name
  --threads   hashing threads, default 1
  --help      show this text

Ctrl+C stops the miner.
`;

export interface MinerConfig {
  params: Params;
  address: string;
  threads: number;
  node?: string;
  pool?: { host: string; port: number };
  worker: string;
}

export function parseArgs(argv: string[]): MinerConfig | 'help' {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return 'help';
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (!['network', 'address', 'node', 'pool', 'worker', 'threads'].includes(name)) throw new Error(`unknown option: --${name}`);
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
    flags.set(name, value);
  }

  const network = flags.get('network');
  if (network !== 'main' && network !== 'testnet' && network !== 'regtest') throw new Error('--network must be main, testnet or regtest');
  const params = getParams(network as NetworkName);

  const address = flags.get('address');
  if (!address) throw new Error('--address is required');
  try {
    decodeAddress(params, address);
  } catch (err) {
    throw new Error(`--address is not a valid ${network} address (${(err as Error).message})`);
  }

  let threads = 1;
  const threadsText = flags.get('threads');
  if (threadsText !== undefined) {
    threads = Number(threadsText);
    if (!Number.isInteger(threads) || threads < 1 || threads > 1024) throw new Error('--threads must be a whole number from 1 to 1024');
  }

  const worker = flags.get('worker') ?? hostname();
  const poolText = flags.get('pool');
  if (poolText !== undefined) {
    if (flags.has('node')) throw new Error('use --node or --pool, not both');
    const m = /^(.+):(\d{1,5})$/.exec(poolText);
    const port = m ? Number(m[2]) : NaN;
    if (!m || port < 1 || port > 65535) throw new Error('--pool must look like host:port');
    return { params, address, threads, worker, pool: { host: m[1].replace(/^\[|\]$/g, ''), port } };
  }
  const node = (flags.get('node') ?? `http://127.0.0.1:${params.rpcPort}`).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(node)) throw new Error('--node must start with http:// or https://');
  return { params, address, threads, worker, node };
}

export interface RunningMiner {
  engine: Engine<SoloWork> | Engine<PoolWork>;
  solo?: SoloMiner;
  pool?: PoolMiner;
  stop(): Promise<void>;
}

export function startMiner(cfg: MinerConfig, log: (line: string) => void, statusEveryMs = 10_000): RunningMiner {
  const base = { params: cfg.params, threads: cfg.threads, log };
  let engine: Engine<SoloWork> | Engine<PoolWork>;
  let session: SoloMiner | PoolMiner;
  let solo: SoloMiner | undefined;
  let pool: PoolMiner | undefined;
  if (cfg.pool) {
    const e = new Engine<PoolWork>({ ...base, onFound: (f) => pool!.onFound(f), onExhausted: (j) => pool!.onExhausted(j) });
    pool = new PoolMiner({ engine: e, host: cfg.pool.host, port: cfg.pool.port, address: cfg.address, worker: cfg.worker, agent: AGENT, log });
    engine = e;
    session = pool;
  } else {
    const e = new Engine<SoloWork>({ ...base, onFound: (f) => solo!.onFound(f), onExhausted: (j) => solo!.onExhausted(j) });
    solo = new SoloMiner({ engine: e, nodeUrl: cfg.node!, address: cfg.address, minerHash: decodeAddress(cfg.params, cfg.address), log });
    engine = e;
    session = solo;
  }
  engine.start();
  const where = cfg.pool ? `pool ${cfg.pool.host}:${cfg.pool.port}` : `node ${cfg.node}`;
  log(`mining on ${cfg.params.name} with ${cfg.threads} thread${cfg.threads === 1 ? '' : 's'}, ${cfg.params.pow} puzzle, ${where}`);
  session.start();

  let lastHashes = 0;
  let lastTime = performance.now();
  const status = setInterval(() => {
    const now = performance.now();
    const rate = formatRate((engine.totalHashes - lastHashes) / ((now - lastTime) / 1000));
    lastHashes = engine.totalHashes;
    lastTime = now;
    if (pool) {
      log(`share difficulty ${pool.stats.difficulty}, ${rate}, shares ${pool.stats.accepted} accepted ${pool.stats.rejected} rejected${pool.stats.connected ? '' : ', not connected'}`);
    } else if (solo) {
      log(`height ${solo.stats.height}, ${rate}, blocks ${solo.stats.blocks} found ${solo.stats.rejected} rejected`);
    }
  }, statusEveryMs);

  return {
    engine,
    solo,
    pool,
    async stop() {
      clearInterval(status);
      session.stop();
      await engine.stop();
    },
  };
}
