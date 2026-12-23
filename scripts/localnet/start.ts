// Starts a local regtest network as real child processes and prints a status
// table. Ctrl+C stops every child. Usage: node scripts/localnet/start.ts
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeAddress, getParams, newMnemonic, tagged, walletKeyFromSeed } from '../../src/core/index.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA = join(ROOT, 'data', 'localnet');
const LOGS = join(DATA, 'logs');
const params = getParams('regtest');

const NODES = [
  { name: 'node1', rpc: 29332, p2p: 29333, connect: [] as number[] },
  { name: 'node2', rpc: 29342, p2p: 29343, connect: [29333] },
  { name: 'node3', rpc: 29352, p2p: 29353, connect: [29333, 29343] },
];
const POOL_PORT = 9340;
const POOL_STATUS_PORT = 9341;
const MONITOR_PORT = 9350;
const url = (rpc: number) => `http://127.0.0.1:${rpc}`;

interface Child {
  name: string;
  proc: ChildProcess;
  exited: boolean;
}
const children: Child[] = [];

function start(name: string, script: string, args: string[]): void {
  const log = openSync(join(LOGS, `${name}.log`), 'a');
  const proc = spawn(process.execPath, [join(ROOT, script), ...args], { cwd: ROOT, stdio: ['ignore', log, log] });
  const child: Child = { name, proc, exited: false };
  proc.on('exit', (code, signal) => {
    child.exited = true;
    if (!stopping) console.log(`${name} exited (code ${code ?? signal}). Its log: ${join(LOGS, name + '.log')}`);
  });
  children.push(child);
}

// A miner address covers both keys, so the miner's seed gives a wallet key.
function devAddress(role: string): string {
  return encodeAddress(params, walletKeyFromSeed(tagged('LMEOW-LOCALNET', new TextEncoder().encode(role))).address);
}

function writeJsonOnce(path: string, make: () => unknown): void {
  if (!existsSync(path)) writeFileSync(path, JSON.stringify(make(), null, 2));
}

async function getJson(u: string): Promise<any> {
  const r = await fetch(u, { signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

async function waitForApi(rpc: number): Promise<void> {
  for (let i = 0; i < 600; i++) {
    try {
      await getJson(`${url(rpc)}/status`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`node on port ${rpc} did not answer within 5 minutes`);
}

const pad = (v: unknown, n: number) => String(v).padEnd(n);

async function printStatus(): Promise<void> {
  const rows = [`${pad('node', 7)}${pad('height', 8)}${pad('tip', 18)}${pad('checkpoint', 12)}${pad('peers', 7)}alarm`];
  for (const n of NODES) {
    try {
      const s = await getJson(`${url(n.rpc)}/status`);
      rows.push(`${pad(n.name, 7)}${pad(s.height, 8)}${pad(s.tipId.slice(0, 16), 18)}${pad(s.lastCheckpoint?.height ?? 'none', 12)}${pad(s.peers, 7)}${s.alarm ?? 'no'}`);
    } catch {
      rows.push(`${pad(n.name, 7)}not answering`);
    }
  }
  const down = children.filter((c) => c.exited).map((c) => c.name);
  rows.push(down.length ? `stopped: ${down.join(', ')}` : `all ${children.length} programs running`);
  console.log(`\n${new Date().toLocaleTimeString()}\n${rows.join('\n')}`);
}

let stopping = false;
async function stopAll(): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log('\nStopping. Each program gets 10 seconds to shut down on its own.');
  // In a terminal, Ctrl+C reaches every child in the same console, so they
  // run their own shutdown. Anything still running after the grace time is ended.
  const until = Date.now() + 10_000;
  while (Date.now() < until && children.some((c) => !c.exited)) await new Promise((r) => setTimeout(r, 200));
  for (const c of children) {
    if (!c.exited) {
      console.log(`${c.name} did not stop by itself, ending it`);
      c.proc.kill();
    }
  }
  for (const c of children) console.log(`${pad(c.name, 12)}exit ${c.proc.exitCode ?? c.proc.signalCode}`);
  process.exit(0);
}

async function main(): Promise<void> {
  mkdirSync(LOGS, { recursive: true });
  process.on('SIGINT', () => void stopAll());
  process.on('SIGTERM', () => void stopAll());

  for (const n of NODES) {
    const args = ['--network', 'regtest', '--data', join(DATA, n.name), '--rpc-port', String(n.rpc), '--p2p-port', String(n.p2p)];
    if (n.connect.length) args.push('--connect', n.connect.map((p) => `127.0.0.1:${p}`).join(','));
    start(n.name, 'src/node/main.ts', args);
  }
  console.log('Starting three nodes. On a busy computer this can take a minute.');
  for (const n of NODES) await waitForApi(n.rpc);

  start('signer', 'src/signer/main.ts', ['--network', 'regtest', '--node', url(NODES[0].rpc), '--dev', '--state', join(DATA, 'signer')]);
  start('miner', 'src/miner/main.ts', ['--network', 'regtest', '--node', url(NODES[1].rpc), '--address', devAddress('solo-miner'), '--threads', '1']);

  const poolConfig = join(DATA, 'pool.json');
  writeJsonOnce(poolConfig, () => ({
    network: 'regtest',
    nodeUrl: url(NODES[2].rpc),
    devMnemonic: newMnemonic(),
    minerPort: POOL_PORT,
    statusPort: POOL_STATUS_PORT,
    dataDir: join(DATA, 'pool-data'),
  }));
  start('pool', 'src/pool/main.ts', ['--config', poolConfig]);
  start('pool-miner', 'src/miner/main.ts', ['--network', 'regtest', '--pool', `127.0.0.1:${POOL_PORT}`, '--address', devAddress('pool-miner'), '--worker', 'localnet', '--threads', '1']);

  const monitorConfig = join(DATA, 'monitor.json');
  writeJsonOnce(monitorConfig, () => ({
    network: 'regtest',
    nodes: NODES.map((n) => ({ name: n.name, url: url(n.rpc) })),
    port: MONITOR_PORT,
    dataDir: join(DATA, 'monitor-data'),
  }));
  start('monitor', 'src/monitor/main.ts', ['--config', monitorConfig]);

  console.log(`Node APIs: ${NODES.map((n) => url(n.rpc)).join(' ')}`);
  console.log(`Pool status: http://127.0.0.1:${POOL_STATUS_PORT}   Monitor: http://127.0.0.1:${MONITOR_PORT}/   Explorer: http://127.0.0.1:${MONITOR_PORT}/explorer`);
  console.log(`Logs: ${LOGS}. Press Ctrl+C to stop everything.`);
  setInterval(() => void printStatus(), 5000);
}

main().catch((e: Error) => {
  console.error(`localnet failed: ${e.message}`);
  void stopAll();
});
