import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { getParams } from '../core/index.ts';
import type { NetworkName, Params } from '../core/index.ts';

export interface Thresholds {
  pollSeconds: number;
  requestTimeoutMs: number;
  unreachableAfterFailures: number;
  checkpointLagBlocks: number;
  reorgDepthAlert: number;
  reorgQuietBlocks: number;
  forkDepthBlocks: number;
  hashrateWindowMinutes: number;
  hashrateFactor: number;
  blockTimeWindow: number;
  blockTimeFactor: number;
  stallFactor: number;
}

export interface NodeConfig {
  name: string;
  url: string;
}

export interface MonitorConfig {
  network: NetworkName;
  params: Params;
  nodes: NodeConfig[];
  port: number;
  host: string;
  dataDir: string;
  webhookUrl: string | null;
  // The public home page, for example https://lmeow.org. When set, the pages link home there and hide the status page.
  siteUrl: string | null;
  thresholds: Thresholds;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  pollSeconds: 5,
  requestTimeoutMs: 4000,
  unreachableAfterFailures: 2,
  checkpointLagBlocks: 30,
  reorgDepthAlert: 2,
  reorgQuietBlocks: 10,
  forkDepthBlocks: 3,
  hashrateWindowMinutes: 30,
  hashrateFactor: 2,
  blockTimeWindow: 30,
  blockTimeFactor: 2,
  stallFactor: 10,
};

const NETWORKS: NetworkName[] = ['main', 'testnet', 'regtest'];

export function buildConfig(raw: Record<string, unknown>, baseDir = process.cwd()): MonitorConfig {
  const network = raw.network as NetworkName;
  if (!NETWORKS.includes(network)) {
    throw new Error(`"network" must be one of ${NETWORKS.join(', ')}`);
  }
  const rawNodes = raw.nodes;
  if (!Array.isArray(rawNodes) || rawNodes.length === 0) {
    throw new Error('"nodes" must be a list of node URLs, for example ["http://127.0.0.1:29332"]');
  }
  const nodes: NodeConfig[] = rawNodes.map((n, i) => {
    if (typeof n === 'string') return { name: `node ${i + 1}`, url: trimSlash(n) };
    if (n && typeof n === 'object' && typeof (n as NodeConfig).url === 'string') {
      const o = n as NodeConfig;
      return { name: typeof o.name === 'string' && o.name ? o.name : `node ${i + 1}`, url: trimSlash(o.url) };
    }
    throw new Error(`node ${i + 1} in "nodes" needs a url`);
  });
  for (const n of nodes) new URL(n.url);

  const t = { ...DEFAULT_THRESHOLDS };
  const rawT = (raw.thresholds ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(rawT)) {
    if (!(key in t)) throw new Error(`unknown threshold "${key}"`);
    const v = rawT[key];
    if (typeof v !== 'number' || !(v > 0)) throw new Error(`threshold "${key}" must be a positive number`);
    (t as Record<string, number>)[key] = v;
  }

  const port = raw.port === undefined ? 9350 : Number(raw.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('"port" must be a port number');
  const webhook = raw.webhookUrl;
  if (webhook !== undefined && webhook !== null && webhook !== '' && typeof webhook !== 'string') {
    throw new Error('"webhookUrl" must be a URL or left out');
  }

  return {
    network,
    params: getParams(network),
    nodes,
    port,
    host: typeof raw.host === 'string' ? raw.host : '127.0.0.1',
    dataDir: resolve(baseDir, typeof raw.dataDir === 'string' ? raw.dataDir : 'monitor-data'),
    webhookUrl: typeof webhook === 'string' && webhook ? webhook : null,
    siteUrl: readSiteUrl(raw.siteUrl),
    thresholds: t,
  };
}

export function loadConfig(file: string): MonitorConfig {
  const path = resolve(file);
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  return buildConfig(raw, dirname(path));
}

// An https address with no user, query or fragment, kept without a trailing slash.
export function readSiteUrl(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  const bad = new Error('"siteUrl" must be an https address such as https://lmeow.org, or left out');
  if (typeof v !== 'string' || v.length > 200) throw bad;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw bad;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || v.includes('?') || v.includes('#')) throw bad;
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(u.host)) throw bad;
  return trimSlash(u.origin + u.pathname);
}

function trimSlash(u: string): string {
  return u.replace(/\/+$/, '');
}
