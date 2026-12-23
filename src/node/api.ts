import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  ConsensusError,
  blockId,
  decodeAddress,
  encodeAddress,
  fromHex,
  genesisId,
  headerToJson,
  parseCert,
  parseCheckpoint,
  parseHeader,
  parseTx,
  serializeBlock,
  serializeCert,
  serializeCheckpoint,
  serializeHeader,
  targetFromDifficulty,
  toHex,
  txId,
  txToJson,
} from '../core/index.ts';
import type {
  Account,
  Block,
  BlockHeader,
  Bytes,
  Checkpoint,
  CheckpointKeyCert,
  Params,
  Tx,
} from '../core/index.ts';

// These mirror the result types of ChainState in src/node/chain.ts (docs/NODE_API.md).
// The API and the P2P layer only need this part of ChainState, so tests can run them
// against a small fake.
export type AcceptResult =
  | { status: 'accepted'; height: number; newTip: boolean; reorgDepth: number }
  | { status: 'known' }
  | { status: 'orphan' }
  // A valid block on a far fork, counted and not stored. See chain.ts.
  | { status: 'weighed'; height: number; refetchFrom?: number; started?: boolean }
  | { status: 'rejected'; code: string; message: string };

// Where one caller's far fork is weighed. See chain.ts.
export interface ForkSlot {
  probe: object | null;
}

export type TxResult =
  | { status: 'accepted'; txid: Bytes }
  | { status: 'known'; txid: Bytes }
  | { status: 'rejected'; code: string; message: string };

export type CheckpointResult = 'accepted' | 'known' | 'pending' | 'rejected' | 'bad-signature' | 'alarm' | 'checkpoints-closed';

export interface Template {
  templateId: string;
  header: BlockHeader;
  txs: Tx[];
  reward: bigint;
}

export interface NodeChain {
  readonly params: Params;
  tip(): { height: number; id: Bytes; header: BlockHeader; chainWork: bigint };
  blockAt(height: number): Block | undefined;
  blockById(id: Bytes): { block: Block; height: number; onBestChain: boolean } | undefined;
  headerAt(height: number): BlockHeader | undefined;
  headerById(id: Bytes): { header: BlockHeader; height: number; onBestChain: boolean } | undefined;
  lowestBlock(): number;
  pruning(): boolean;
  hasBlock(id: Bytes): boolean;
  blocksFrom(fromHeight: number, count: number): Block[];
  acceptBlock(block: Block, opts?: { initialSync?: boolean; slot?: ForkSlot }): AcceptResult;
  extendsFork(header: BlockHeader, slot: ForkSlot): boolean;
  weighing(slot: ForkSlot): boolean;
  farWork(header: BlockHeader, slot: ForkSlot): boolean;
  forkWork(slot: ForkSlot): bigint;
  releaseFork(slot: ForkSlot): void;
  account(addressHash: Bytes): Account;
  pendingNonce(addressHash: Bytes): number;
  keyKnown(addressHash: Bytes): boolean;
  addTx(tx: Tx): TxResult;
  tx(id: Bytes): { tx: Tx; height: number | null; confirmations: number } | undefined;
  mempool(): Tx[];
  history(addressHash: Bytes, limit: number, beforeHeight?: number): { txid: Bytes; height: number; tx: Tx }[];
  buildTemplate(miner: Bytes, extra: Bytes): Template;
  submitTemplate(templateId: string, header: BlockHeader): AcceptResult;
  addCert(cert: CheckpointKeyCert): CheckpointResult;
  addCheckpoint(cp: Checkpoint): CheckpointResult;
  latestCheckpoint(): Checkpoint | undefined;
  currentCert(): CheckpointKeyCert | undefined;
  alarm(): string | null;
  alarmHeight(): number | null;
  supply(): { mined: bigint; reserveRemaining: bigint; released: bigint; max: bigint };
  hashrateEstimate(): number;
  on(event: string, listener: (payload: any) => void): unknown;
  off(event: string, listener: (payload: any) => void): unknown;
}

export interface PeerInfo {
  host: string;
  port: number;
  direction: 'in' | 'out';
  listenPort: number | null;
  height: number;
  tipId: string | null;
  syncing: boolean;
}

// What the API needs from the P2P layer. Absent when the node runs with --no-p2p.
export interface NetControl {
  peers(): PeerInfo[];
  knownAddresses(): string[];
  // Addresses kept out for now because a peer there broke a rule.
  bannedAddresses(): string[];
  connect(host: string, port: number): void;
  relayCheckpoint(cp: Checkpoint): void;
  relayCert(cert: CheckpointKeyCert): void;
  syncing(): boolean;
}

// The second checker's watch, when the node runs one. Absent by default.
export interface CheckerView {
  status(): unknown;
  on(event: string, listener: (payload: any) => void): unknown;
  off(event: string, listener: (payload: any) => void): unknown;
}

export interface ApiOptions {
  chain: NodeChain;
  net?: NetControl;
  checker?: CheckerView;
  host?: string;
  port: number;
}

export interface ApiServer {
  port: number;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_HISTORY = 500;
const KEEPALIVE_MS = 15_000;
const MAX_STREAMS = 64;
const SSE_EVENTS = ['block', 'reorg', 'reorg-refused', 'checkpoint', 'alarm'] as const;
const CHECKER_EVENTS = ['checker-disagreement', 'checker-down', 'checker-ok'] as const;
const CHECKPOINTS_CLOSED_MESSAGE =
  'signed checkpoints are closed by the settings of this network, so this node takes no checkpoint or certificate.';

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Event payloads from ChainState carry Uint8Array and bigint values. JSON gets hex and decimal text.
function toJsonValue(v: unknown): unknown {
  if (v instanceof Uint8Array) return toHex(v);
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(toJsonValue);
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = toJsonValue(x);
    return out;
  }
  return v;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'too-large', `request body over ${MAX_BODY_BYTES} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
        resolve(v as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, 'bad-json', 'request body must be a JSON object'));
      }
    });
    req.on('error', reject);
  });
}

function hexField(body: Record<string, unknown>, name: string): Bytes {
  const v = body[name];
  if (typeof v !== 'string') throw new HttpError(400, 'bad-request', `field "${name}" must be a hex string`);
  try {
    return fromHex(v);
  } catch {
    throw new HttpError(400, 'bad-hex', `field "${name}" is not valid hex`);
  }
}

function addressParam(params: Params, text: string): Bytes {
  try {
    return decodeAddress(params, text);
  } catch (e) {
    throw new HttpError(400, 'bad-address', (e as Error).message);
  }
}

function hexId(text: string, what: string): Bytes {
  if (!/^[0-9a-fA-F]{64}$/.test(text)) throw new HttpError(400, 'bad-id', `${what} must be 64 hex digits`);
  return fromHex(text);
}

function intParam(text: string | null, name: string, min: number, max: number): number | undefined {
  if (text === null) return undefined;
  if (!/^\d+$/.test(text)) throw new HttpError(400, 'bad-request', `${name} must be a whole number`);
  const n = Number(text);
  if (n < min || n > max) throw new HttpError(400, 'bad-request', `${name} must be between ${min} and ${max}`);
  return n;
}

function blockJson(chain: NodeChain, block: Block, height: number, onBestChain: boolean, full: boolean) {
  const tipHeight = chain.tip().height;
  const out: Record<string, unknown> = {
    ...headerToJson(block.header),
    size: serializeBlock(block).length,
    onBestChain,
    confirmations: onBestChain ? tipHeight - height + 1 : 0,
    txIds: block.txs.map((t) => toHex(txId(t))),
  };
  if (full) out.txs = block.txs.map((t) => txToJson(chain.params, t));
  return out;
}

function checkpointJson(cp: Checkpoint) {
  return {
    height: cp.height,
    blockId: toHex(cp.blockId),
    keySerial: cp.keySerial,
    hex: toHex(serializeCheckpoint(cp)),
  };
}

function certJson(c: CheckpointKeyCert) {
  return {
    serial: c.serial,
    checkpointPubKey: toHex(c.checkpointPubKey),
    validFromHeight: c.validFromHeight,
    hex: toHex(serializeCert(c)),
  };
}

function acceptError(r: AcceptResult): { code: string; message: string } {
  if (r.status === 'rejected') return { code: r.code, message: r.message };
  if (r.status === 'known') return { code: 'duplicate', message: 'block already known' };
  if (r.status === 'weighed') {
    return {
      code: 'far-fork',
      message: 'this block is on a fork that leaves the best chain below the rewrite limit. The node counted its work and did not store it.',
    };
  }
  return { code: 'orphan', message: 'parent block unknown' };
}

export function startApi(opts: ApiOptions): Promise<ApiServer> {
  const { chain, net, checker } = opts;
  const params = chain.params;
  const streams = new Set<ServerResponse>();

  function status() {
    const t = chain.tip();
    const cp = chain.latestCheckpoint();
    const s = chain.supply();
    return {
      network: params.name,
      height: t.height,
      // The height from which only backup signatures count, or null when it is not set.
      backupSwitchHeight: params.backupSwitchHeight,
      // The id of this chain's first block. Every signed transaction names it.
      genesisId: toHex(genesisId(params)),
      tipId: toHex(t.id),
      difficulty: t.header.difficulty.toString(),
      chainWork: t.chainWork.toString(),
      peers: net ? net.peers().length : 0,
      mempoolSize: chain.mempool().length,
      syncing: net ? net.syncing() : false,
      alarm: chain.alarm(),
      alarmHeight: chain.alarmHeight(),
      lastCheckpoint: cp ? { height: cp.height, blockId: toHex(cp.blockId) } : null,
      supply: {
        mined: s.mined.toString(),
        reserveRemaining: s.reserveRemaining.toString(),
        released: s.released.toString(),
        max: s.max.toString(),
      },
      hashrateEstimate: chain.hashrateEstimate(),
      pruned: chain.pruning() || chain.lowestBlock() > 0,
      lowestBlock: chain.lowestBlock(),
      minFeePerByte: params.minFeePerByte.toString(),
      // Only present when the node runs the second checker.
      ...(checker ? { checker: checker.status() } : {}),
    };
  }

  function events(req: IncomingMessage, res: ServerResponse): void {
    if (streams.size >= MAX_STREAMS) {
      throw new HttpError(503, 'too-many-streams', `this node serves at most ${MAX_STREAMS} event streams`);
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
    });
    res.write(': connected\n\n');
    const handlers = SSE_EVENTS.map((name) => {
      const fn = (payload: unknown) => {
        res.write(`event: ${name}\ndata: ${JSON.stringify(toJsonValue(payload))}\n\n`);
      };
      chain.on(name, fn);
      return [name, fn] as const;
    });
    const checkerHandlers = (checker ? CHECKER_EVENTS : []).map((name) => {
      const fn = (payload: unknown) => {
        res.write(`event: ${name}\ndata: ${JSON.stringify(toJsonValue(payload))}\n\n`);
      };
      checker!.on(name, fn);
      return [name, fn] as const;
    });
    const timer = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS);
    streams.add(res);
    const cleanup = () => {
      clearInterval(timer);
      for (const [name, fn] of handlers) chain.off(name, fn);
      for (const [name, fn] of checkerHandlers) checker!.off(name, fn);
      streams.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter((p) => p !== '');
    const method = req.method ?? 'GET';
    const path = '/' + parts.join('/');

    if (method === 'GET') {
      if (path === '/status') return send(res, 200, status());

      if (parts[0] === 'block' && parts.length === 2) {
        const key = parts[1];
        let found: { block: Block; height: number; onBestChain: boolean } | undefined;
        if (/^\d{1,15}$/.test(key)) {
          const h = Number(key);
          const block = chain.blockAt(h);
          if (block) found = { block, height: h, onBestChain: true };
        } else {
          found = chain.blockById(hexId(key, 'block id'));
        }
        const full = url.searchParams.get('full') === '1';
        if (!found) {
          // A pruned block still has its header. Only its transactions are gone.
          let head: { header: BlockHeader; height: number; onBestChain: boolean } | undefined;
          if (/^\d{1,15}$/.test(key)) {
            const header = chain.headerAt(Number(key));
            if (header) head = { header, height: Number(key), onBestChain: true };
          } else {
            head = chain.headerById(hexId(key, 'block id'));
          }
          if (!head) throw new HttpError(404, 'not-found', `no block ${key}`);
          if (full) throw new HttpError(404, 'pruned', `this node pruned the transactions of block ${key}, ask an archive node`);
          return send(res, 200, {
            ...headerToJson(head.header),
            onBestChain: head.onBestChain,
            confirmations: head.onBestChain ? chain.tip().height - head.height + 1 : 0,
            pruned: true,
          });
        }
        return send(res, 200, blockJson(chain, found.block, found.height, found.onBestChain, full));
      }

      if (parts[0] === 'tx' && parts.length === 2) {
        const found = chain.tx(hexId(parts[1], 'transaction id'));
        if (!found && chain.lowestBlock() > 0) {
          throw new HttpError(404, 'pruned', `no transaction ${parts[1]} in the blocks this node keeps (from height ${chain.lowestBlock()}), ask an archive node`);
        }
        if (!found) throw new HttpError(404, 'not-found', `no transaction ${parts[1]}`);
        return send(res, 200, {
          tx: txToJson(params, found.tx),
          height: found.height,
          confirmations: found.confirmations,
          mempool: found.height === null,
        });
      }

      if (parts[0] === 'account' && parts.length === 2) {
        const hash = addressParam(params, parts[1]);
        const acct = chain.account(hash);
        return send(res, 200, {
          address: encodeAddress(params, hash),
          balance: acct.balance.toString(),
          nonce: acct.nonce,
          pendingNonce: chain.pendingNonce(hash),
          keyKnown: chain.keyKnown(hash),
        });
      }

      if (parts[0] === 'address' && parts[2] === 'txs' && parts.length === 3) {
        const hash = addressParam(params, parts[1]);
        const limit = intParam(url.searchParams.get('limit'), 'limit', 1, MAX_HISTORY) ?? 50;
        const before = intParam(url.searchParams.get('before'), 'before', 0, Number.MAX_SAFE_INTEGER);
        const lowest = chain.lowestBlock();
        if (lowest > 0 && before !== undefined && before <= lowest) {
          throw new HttpError(404, 'pruned', `this node keeps history from height ${lowest} only, ask an archive node`);
        }
        const rows = chain.history(hash, limit, before);
        const body: Record<string, unknown> = {
          address: encodeAddress(params, hash),
          txs: rows.map((r) => ({ txid: toHex(r.txid), height: r.height, tx: txToJson(params, r.tx) })),
        };
        // Older rows may exist on an archive node.
        if (lowest > 0 && rows.length < limit) body.prunedBelow = lowest;
        return send(res, 200, body);
      }

      if (path === '/mining/template') {
        const minerText = url.searchParams.get('miner');
        if (minerText === null) throw new HttpError(400, 'bad-address', 'miner address is required');
        const miner = addressParam(params, minerText);
        const extraText = url.searchParams.get('extra');
        let extra: Bytes = new Uint8Array(32);
        if (extraText !== null) {
          if (!/^[0-9a-fA-F]{64}$/.test(extraText)) throw new HttpError(400, 'bad-extra', 'extra must be 64 hex digits');
          extra = fromHex(extraText);
        }
        const t = chain.buildTemplate(miner, extra);
        return send(res, 200, {
          templateId: t.templateId,
          headerHex: toHex(serializeHeader(t.header)),
          height: t.header.height,
          difficulty: t.header.difficulty.toString(),
          target: targetFromDifficulty(t.header.difficulty).toString(),
          pow: params.pow,
          reward: t.reward.toString(),
          txCount: t.txs.length,
        });
      }

      if (path === '/checkpoints/latest') {
        const cp = chain.latestCheckpoint();
        if (!cp) throw new HttpError(404, 'not-found', 'no checkpoint yet');
        return send(res, 200, checkpointJson(cp));
      }

      if (path === '/checkpoint-cert') {
        const c = chain.currentCert();
        if (!c) throw new HttpError(404, 'not-found', 'no checkpoint key certificate yet');
        return send(res, 200, certJson(c));
      }

      if (path === '/peers') {
        return send(res, 200, { peers: net ? net.peers() : [], known: net ? net.knownAddresses() : [], banned: net ? net.bannedAddresses() : [] });
      }

      if (path === '/events') return events(req, res);
    }

    if (method === 'POST') {
      if (path === '/tx') {
        const bytes = hexField(await readJson(req), 'hex');
        let tx: Tx;
        try {
          tx = parseTx(bytes);
        } catch (e) {
          throw new HttpError(400, 'bad-tx', (e as Error).message);
        }
        const r = chain.addTx(tx);
        if (r.status === 'rejected') throw new HttpError(400, r.code, r.message);
        return send(res, 200, { txid: toHex(r.txid) });
      }

      if (path === '/mining/submit') {
        const body = await readJson(req);
        if (typeof body.templateId !== 'string') throw new HttpError(400, 'bad-request', 'field "templateId" must be a string');
        let header: BlockHeader;
        try {
          header = parseHeader(hexField(body, 'headerHex'));
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(400, 'bad-header', (e as Error).message);
        }
        const r = chain.submitTemplate(body.templateId, header);
        if (r.status === 'accepted') return send(res, 200, { accepted: true, blockId: toHex(blockId(header)) });
        const err = acceptError(r);
        return send(res, 400, { accepted: false, error: err.message, code: err.code });
      }

      if (path === '/checkpoint') {
        let cp: Checkpoint;
        try {
          cp = parseCheckpoint(hexField(await readJson(req), 'hex'));
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(400, 'bad-checkpoint', (e as Error).message);
        }
        const result = chain.addCheckpoint(cp);
        if (result === 'checkpoints-closed') throw new HttpError(400, 'checkpoints-closed', CHECKPOINTS_CLOSED_MESSAGE);
        if (result === 'rejected' || result === 'bad-signature') throw new HttpError(400, 'checkpoint-rejected', 'checkpoint signature or key is not valid');
        if (result === 'accepted' || result === 'pending') net?.relayCheckpoint(cp);
        return send(res, 200, { result });
      }

      if (path === '/checkpoint-cert') {
        let cert: CheckpointKeyCert;
        try {
          cert = parseCert(hexField(await readJson(req), 'hex'));
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(400, 'bad-cert', (e as Error).message);
        }
        const result = chain.addCert(cert);
        if (result === 'checkpoints-closed') throw new HttpError(400, 'checkpoints-closed', CHECKPOINTS_CLOSED_MESSAGE);
        if (result === 'rejected' || result === 'bad-signature') throw new HttpError(400, 'cert-rejected', 'certificate is not signed by the master key');
        if (result === 'accepted') net?.relayCert(cert);
        return send(res, 200, { result });
      }

      if (path === '/peers') {
        if (req.headers.origin !== undefined) {
          throw new HttpError(403, 'forbidden', 'peers can only be added from the command line, not from a web page');
        }
        const body = await readJson(req);
        const { host, port } = body;
        if (typeof host !== 'string' || host === '') throw new HttpError(400, 'bad-request', 'field "host" must be a host name');
        if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
          throw new HttpError(400, 'bad-request', 'field "port" must be a port number');
        }
        if (!net) throw new HttpError(503, 'p2p-disabled', 'this node runs without peer to peer');
        net.connect(host, port);
        return send(res, 202, { connecting: `${host}:${port}` });
      }
    }

    const known = [
      '/status', '/tx', '/mining/template', '/mining/submit', '/checkpoints/latest',
      '/checkpoint', '/checkpoint-cert', '/peers', '/events',
    ];
    if (known.includes(path)) throw new HttpError(405, 'bad-method', `${method} is not allowed on ${path}`);
    throw new HttpError(404, 'not-found', `no route ${method} ${path}`);
  }

  const server = createServer((req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    if (req.method === 'OPTIONS') {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname.replace(/\/+$/, '');
      res.writeHead(204, {
        'access-control-allow-methods': path === '/peers' ? 'GET' : 'GET, POST',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof HttpError) return send(res, e.status, { error: e.message, code: e.code });
      if (e instanceof ConsensusError) return send(res, 400, { error: e.message, code: e.code });
      send(res, 500, { error: (e as Error).message, code: 'internal' });
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host ?? '127.0.0.1', () => {
      server.off('error', reject);
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () =>
          new Promise<void>((done) => {
            for (const res of streams) res.end();
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
