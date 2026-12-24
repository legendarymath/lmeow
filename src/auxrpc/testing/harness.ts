// Test setup for the bridge: a fake node, a key, records and a running bridge, all on 127.0.0.1
// with random ports and on regtest only. Used by the bridge tests only.
import { request } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromHex, getParams, keyFromMnemonic, newMnemonic, toHex } from '../../core/index.ts';
import type { Params, WalletKey } from '../../core/index.ts';
import { climb, MERGED_MINING_MARK, parseAuxPow } from '../../core/auxpow.ts';
import { powHashOfWorkHeader, powMeetsTarget } from '../../core/pow.ts';
import type { AuxCacheOptions } from '../auxblocks.ts';
import { NodeClient } from '../node.ts';
import { Records } from '../records.ts';
import { startBridge } from '../rpc.ts';
import type { Bridge, BridgeOptions } from '../rpc.ts';
import type { WalletOptions } from '../wallet.ts';
import { FakeNode } from './fakeNode.ts';

export const USER = 'pool';
export const PASSWORD = 'a test password of some length';

export interface Raw {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

// One HTTP request with exactly these headers. Host defaults to 127.0.0.1 and the port.
export function raw(port: number, body: string | Buffer, headers: Record<string, string> = {}, method = 'POST', path = '/'): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const h: Record<string, string> = { host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers };
    for (const [k, v] of Object.entries(h)) if (v === '') delete h[k];
    const r = request({ host: '127.0.0.1', port, method, path, headers: h, setHost: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    r.on('error', reject);
    r.end(body);
  });
}

export function basic(user = USER, password = PASSWORD): string {
  return `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
}

export interface Rig {
  params: Params;
  node: FakeNode;
  bridge: Bridge;
  key: WalletKey;
  records: Records;
  dataDir: string;
  clock: { ms: number };
  // The whole JSON reply of one call.
  call(method: string, params?: unknown[] | string, id?: unknown): Promise<{ status: number; reply: any; text: string }>;
  // The result, or the error thrown as { code, message }. Waits until the bridge has finished
  // sending what the call signed, so a test can look at the node next.
  rpc(method: string, ...params: unknown[]): Promise<any>;
  // The same without the wait: the answer as the pool gets it.
  rpcNow(method: string, ...params: unknown[]): Promise<any>;
  restart(opts?: { wallet?: WalletOptions }): Promise<void>;
  close(): Promise<void>;
}

export interface RigOptions {
  // The switch height. Default 3, so the aux calls work from the start. null: never.
  switchAt?: number | null;
  // Blocks mined before the bridge starts. Default 3.
  height?: number;
  wallet?: WalletOptions;
  cache?: AuxCacheOptions;
  key?: WalletKey;
  // Keep the journal in a folder, so a restart reads it again.
  onDisk?: boolean;
  // Turns the hashblock publisher on, on a random port.
  zmq?: boolean;
  // Wait before a 401. Default 5 ms.
  authDelayMs?: number;
  // How often the journal is sent again. Default 0: never by timer.
  resendEveryMs?: number;
  // Changes to the regtest parameters.
  params?: Partial<Params>;
  log?: (line: string) => void;
  slots?: BridgeOptions['slots'];
  strangerSummaryMs?: number;
  // Default 50 ms, so a test sees the node's event stream open again quickly.
  watchRetryMs?: number;
  // Rows per history page the bridge asks for. Default 500.
  historyPage?: number;
  maxRecipients?: number;
  // How long a submit waits for an earlier one of the same block. Default the bridge's own.
  submitWaitMs?: number;
  // The bridge's hold. Default here 200 ms, so a test of a node behind does not wait 20 s.
  holdMs?: number;
}

export class RpcFault extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export async function rig(o: RigOptions = {}): Promise<Rig> {
  const switchAt = o.switchAt === undefined ? 3 : o.switchAt;
  const params: Params = { ...getParams('regtest'), auxSwitchHeight: switchAt, ...o.params };
  const clock = { ms: (params.genesisTimestamp + 1000) * 1000 };
  const now = () => clock.ms;
  const node = new FakeNode(params, now);
  await node.start();
  node.mine(o.height ?? 3);
  const key = o.key ?? keyFromMnemonic(newMnemonic());
  const dataDir = o.onDisk ? mkdtempSync(join(tmpdir(), 'mm_wp5-')) : ':memory:';
  let records = new Records(dataDir);
  const open = (wallet?: WalletOptions) =>
    startBridge({
      params,
      key,
      records,
      node: new NodeClient(node.url),
      rpcUser: USER,
      rpcPassword: PASSWORD,
      now,
      resendEveryMs: o.resendEveryMs ?? 0,
      authDelayMs: o.authDelayMs ?? 5,
      wallet: { attempts: 2, retryMs: 5, ...wallet },
      cache: o.cache,
      submitWaitMs: o.submitWaitMs,
      zmq: o.zmq ? { port: 0, pollMs: 60_000, handshakeMs: 2000 } : undefined,
      log: o.log,
      slots: o.slots,
      strangerSummaryMs: o.strangerSummaryMs,
      watchRetryMs: o.watchRetryMs ?? 50,
      historyPage: o.historyPage,
      maxRecipients: o.maxRecipients,
      holdMs: o.holdMs ?? 200,
      holdStepMs: 50,
    });
  let bridge = await open(o.wallet);
  let id = 0;
  const r: Rig = {
    params,
    node,
    bridge,
    key,
    records,
    dataDir,
    clock,
    async call(method, p = [], callId) {
      const body = typeof p === 'string' ? p : JSON.stringify({ jsonrpc: '1.0', id: callId ?? ++id, method, params: p });
      const res = await raw(r.bridge.port, body, { authorization: basic() });
      return { status: res.status, reply: JSON.parse(res.text), text: res.text };
    },
    async rpc(method, ...p) {
      const out = await r.rpcNow(method, ...p).finally(() => r.bridge.wallet.idle());
      await r.bridge.wallet.idle();
      return out;
    },
    async rpcNow(method, ...p) {
      const { reply } = await r.call(method, p);
      if (reply.error) throw new RpcFault(reply.error.code, reply.error.message);
      return reply.result;
    },
    async restart(ro = {}) {
      await r.bridge.close();
      if (dataDir !== ':memory:') {
        records.close();
        records = new Records(dataDir);
        r.records = records;
      }
      bridge = await open({ ...o.wallet, ...ro.wallet });
      r.bridge = bridge;
    },
    async close() {
      await r.bridge.close();
      await node.stop();
      records.close();
      if (dataDir !== ':memory:') rmSync(dataDir, { recursive: true, force: true });
    },
  };
  return r;
}

// The recorded rehearsal proofs: a real Litecoin parent from the Go pool at commit 4588b71, tree of
// size 1, a 12 byte trailer after the root, the parent's Scrypt hash in the hashBlock field.
// testing/recorded/ is a byte for byte copy of ops/rehearsal/recorded/dogecoin/*.json and the two
// doge_regtest fixtures, because the pod test runs do not ship ops/. source.test.ts checks the copy.
export const ROOT = join(import.meta.dirname, '..', '..', '..');
export const RECORDED_DIR = join(import.meta.dirname, 'recorded');
export function recordedProof(which: '324' | '295'): { proof: string; blockHash: string } {
  const f = JSON.parse(readFileSync(join(RECORDED_DIR, `doge_regtest_${which}.json`), 'utf8'));
  return { proof: f.proof, blockHash: f.blockHash };
}

const sha256d = (b: Uint8Array) => new Uint8Array(createHash('sha256').update(createHash('sha256').update(b).digest()).digest());

// A proof in exactly the pool's shape for one of our blocks: the recorded proof with our hash put
// where the Dogecoin hash was, the parent's merkle root climbed again, and the parent's nonce
// searched until the parent meets our target. Every other byte stays as the pool wrote it.
export function poolProof(params: Params, hashHex: string, difficulty: bigint, which: '324' | '295' = '324'): string {
  const proof = fromHex(recordedProof(which).proof);
  const a = parseAuxPow(proof);
  const coinbase = Uint8Array.from(a.coinbase);
  let mark = -1;
  for (let i = 0; i + 4 <= coinbase.length && mark < 0; i++) if (MERGED_MINING_MARK.every((x, k) => coinbase[i + k] === x)) mark = i;
  if (mark < 0) throw new Error('no merged mining mark in the recorded coinbase');
  coinbase.set(fromHex(hashHex), mark + 4);
  const parent = Uint8Array.from(a.parentHeader);
  parent.set(climb(sha256d(coinbase), a.coinbaseBranch, a.coinbaseIndex), 36);
  const dv = new DataView(parent.buffer);
  for (let n = 0; ; n++) {
    dv.setUint32(76, n, true);
    if (powMeetsTarget(powHashOfWorkHeader(params, parent), difficulty)) break;
  }
  const out = Uint8Array.from(proof);
  out.set(coinbase, 0);
  out.set(parent, out.length - 80);
  return toHex(out);
}
