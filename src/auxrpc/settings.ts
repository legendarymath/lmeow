// The settings file of the bridge: one JSON object. See README.md in this folder.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { getParams } from '../core/index.ts';
import type { NetworkName, Params } from '../core/index.ts';
import { ZMQ_MAX_PEERS, ZMQ_MAX_PER_ADDRESS } from './zmq.ts';
import { DEFAULT_MAX_RECIPIENTS, MAX_RECIPIENTS } from './wallet.ts';

export interface Settings {
  params: Params;
  // The bridge's only outgoing connection.
  nodeUrl: string;
  bindHost: string;
  port: number;
  rpcUser: string;
  rpcPassword: string;
  // Host header values a request may carry. Anything else is refused, so a web page that points
  // a name of its own at this address cannot reach the bridge. null: 127.0.0.1, localhost and
  // [::1], each with the port the bridge listens on.
  allowedHosts: string[] | null;
  // Client addresses that may connect.
  allowFrom: string[];
  keyFile: string;
  dataDir: string;
  // The hashblock publisher. null: off.
  zmqPort: number | null;
  zmqHost: string;
  // Subscribers the publisher takes from one address.
  zmqMaxPerAddress: number;
  // Recipients one sendmany may name.
  maxRecipients: number;
  // How long a payment or a submit is held while the node is behind or cannot be asked.
  holdSeconds: number;
}

export const MIN_RPC_PASSWORD = 16;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const LOOPBACK_CLIENTS = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

function fail(msg: string): never {
  throw new Error(`settings: ${msg}`);
}

function text(raw: Record<string, unknown>, name: string): string {
  const v = raw[name];
  if (typeof v !== 'string' || v === '') fail(`${name} must be a text value`);
  return v;
}

function list(raw: Record<string, unknown>, name: string): string[] | undefined {
  const v = raw[name];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === 'string' && x !== '')) fail(`${name} must be a list of text values`);
  return v as string[];
}

// The default port is the node's API port plus 10: 9342 on main, 19342 on testnet, 29342 on regtest.
// The Go pool's one timeout covers all its calls, so a hold stays well under it.
export const DEFAULT_HOLD_SECONDS = 20;
export const MAX_HOLD_SECONDS = 60;

export function defaultPort(params: Params): number {
  return params.rpcPort + 10;
}

export function parseSettings(raw: Record<string, unknown>, baseDir: string): Settings {
  const known = ['network', 'nodeUrl', 'bindHost', 'port', 'rpcUser', 'rpcPassword', 'allowedHosts', 'allowFrom', 'keyFile', 'dataDir', 'zmqPort', 'zmqHost', 'zmqMaxPerAddress', 'maxRecipients', 'holdSeconds', 'auxSwitchHeight'];
  for (const k of Object.keys(raw)) if (!known.includes(k)) fail(`unknown field "${k}"`);
  const network = raw.network;
  if (network !== 'main' && network !== 'testnet' && network !== 'regtest') fail('network must be main, testnet or regtest');
  let params = getParams(network as NetworkName);
  // For a rehearsal on a closed machine: the switch height of a regtest or testnet node started
  // with the same height. On main the height comes from src/core/params.ts and nothing else.
  // A bridge whose height differs from its node's still answers nothing wrong: below the node's
  // switch the template has the solo version, and the bridge then answers "not yet available".
  if (raw.auxSwitchHeight !== undefined) {
    if (network === 'main') fail('auxSwitchHeight cannot be set on main');
    const h = raw.auxSwitchHeight;
    if (typeof h !== 'number' || !Number.isInteger(h) || h < 1 || h > 1_000_000_000) fail('auxSwitchHeight must be a whole number from 1 to 1000000000');
    params = { ...params, auxSwitchHeight: h };
  }

  const nodeUrl = raw.nodeUrl === undefined ? `http://127.0.0.1:${params.rpcPort}` : text(raw, 'nodeUrl');
  if (!/^https?:\/\/[^/?#@]+\/?$/.test(nodeUrl)) fail('nodeUrl is a scheme, a host and a port only, like http://127.0.0.1:9332');

  const bindHost = raw.bindHost === undefined ? '127.0.0.1' : text(raw, 'bindHost');
  const port = raw.port === undefined ? defaultPort(params) : raw.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) fail('port must be a whole number from 0 to 65535');

  const rpcUser = text(raw, 'rpcUser');
  if (rpcUser.includes(':')) fail('rpcUser must not contain a colon');
  const rpcPassword = text(raw, 'rpcPassword');
  if ([...rpcPassword].length < MIN_RPC_PASSWORD) fail(`rpcPassword must have at least ${MIN_RPC_PASSWORD} characters`);

  const local = LOOPBACK.has(bindHost);
  const allowedHosts = list(raw, 'allowedHosts');
  const given = list(raw, 'allowFrom');
  if (!local && (!allowedHosts || !given)) {
    fail(`bindHost ${bindHost} is reachable from other machines. Then allowedHosts and allowFrom must both be set, naming exactly who may connect.`);
  }
  const allowFrom = given ?? LOOPBACK_CLIENTS;

  const zmqPort = raw.zmqPort === undefined ? null : raw.zmqPort;
  if (zmqPort !== null && (typeof zmqPort !== 'number' || !Number.isInteger(zmqPort) || zmqPort < 1 || zmqPort > 65535)) fail('zmqPort must be a whole number from 1 to 65535');
  const zmqHost = raw.zmqHost === undefined ? '127.0.0.1' : text(raw, 'zmqHost');
  // The publisher obeys allowFrom as the RPC port does. On an address other machines reach, the
  // list must be written out.
  if (zmqPort !== null && !LOOPBACK.has(zmqHost) && !given) {
    fail(`zmqHost ${zmqHost} is reachable from other machines. Then allowFrom must be set, naming exactly who may connect.`);
  }
  const maxRecipients = raw.maxRecipients === undefined ? DEFAULT_MAX_RECIPIENTS : raw.maxRecipients;
  if (typeof maxRecipients !== 'number' || !Number.isInteger(maxRecipients) || maxRecipients < 1 || maxRecipients > MAX_RECIPIENTS) {
    fail(`maxRecipients must be a whole number from 1 to ${MAX_RECIPIENTS}`);
  }
  const holdSeconds = raw.holdSeconds === undefined ? DEFAULT_HOLD_SECONDS : raw.holdSeconds;
  if (typeof holdSeconds !== 'number' || !Number.isInteger(holdSeconds) || holdSeconds < 0 || holdSeconds > MAX_HOLD_SECONDS) {
    fail(`holdSeconds must be a whole number from 0 to ${MAX_HOLD_SECONDS}`);
  }
  const zmqMaxPerAddress = raw.zmqMaxPerAddress === undefined ? ZMQ_MAX_PER_ADDRESS : raw.zmqMaxPerAddress;
  if (typeof zmqMaxPerAddress !== 'number' || !Number.isInteger(zmqMaxPerAddress) || zmqMaxPerAddress < 1 || zmqMaxPerAddress > ZMQ_MAX_PEERS) {
    fail(`zmqMaxPerAddress must be a whole number from 1 to ${ZMQ_MAX_PEERS}`);
  }

  return {
    params,
    nodeUrl: nodeUrl.replace(/\/$/, ''),
    bindHost,
    port,
    rpcUser,
    rpcPassword,
    allowedHosts: allowedHosts ? allowedHosts.map((h) => h.toLowerCase()) : null,
    allowFrom,
    keyFile: resolve(baseDir, text(raw, 'keyFile')),
    dataDir: resolve(baseDir, raw.dataDir === undefined ? 'auxrpc-data' : text(raw, 'dataDir')),
    zmqPort,
    zmqHost,
    zmqMaxPerAddress,
    maxRecipients,
    holdSeconds,
  };
}

export function loadSettings(file: string): Settings {
  const path = resolve(file);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    fail(`cannot read ${path}: ${(e as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('the file must hold one JSON object');
  return parseSettings(raw as Record<string, unknown>, dirname(path));
}
