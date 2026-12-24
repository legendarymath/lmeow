import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import {
  ConsensusError,
  blockId,
  auxLeafOfBlockId,
  blockSize,
  checkAuxPow,
  decodeAddress,
  encodeAddress,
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
// Only a function: p2p.ts imports api.ts for types only, so there is no cycle at run time.
import { PEER_FAULT_TX_CODES, fromHex, slotKey } from './p2p.ts';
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
  // See chain.ts. A chain that leaves it out answers null.
  difficultyUntil?: number | null;
}

export interface NodeChain {
  // True when a weighed answer to POST /mining/submit is a far fork. Optional, far when missing.
  ownForkIsFar?(): boolean;
  readonly params: Params;
  tip(): { height: number; id: Bytes; header: BlockHeader; chainWork: bigint };
  blockAt(height: number): Block | undefined;
  blockById(id: Bytes): { block: Block; height: number; onBestChain: boolean } | undefined;
  headerAt(height: number): BlockHeader | undefined;
  // auxpow: the stored proof of a merge mined block, kept when the block is pruned.
  headerById(id: Bytes): { header: BlockHeader; height: number; onBestChain: boolean; auxpow?: Bytes | null } | undefined;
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
  // True for a waiting or stored transfer. Reads no row, so a damaged one answers true as well.
  hasTx?(id: Bytes): boolean;
  mempool(): Tx[];
  history(addressHash: Bytes, limit: number, beforeHeight?: number): { txid: Bytes; height: number; tx: Tx }[];
  buildTemplate(miner: Bytes, extra: Bytes): Template;
  submitTemplate(templateId: string, header: BlockHeader, auxpow?: Bytes): AcceptResult;
  addCert(cert: CheckpointKeyCert): CheckpointResult;
  addCheckpoint(cp: Checkpoint): CheckpointResult;
  latestCheckpoint(): Checkpoint | undefined;
  currentCert(): CheckpointKeyCert | undefined;
  alarm(): string | null;
  alarmHeight(): number | null;
  supply(): { mined: bigint; reserveRemaining: bigint; released: bigint; max: bigint };
  hashrateEstimate(): number;
  // Round 6: true when the block at this height is on the best chain and settled (chain.ts settledAt).
  settledAt?(height: number): boolean;
  // Round 7: 'checkpoint', 'work' or null (chain.ts settledBy).
  settledBy?(height: number): 'checkpoint' | 'work' | null;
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
  // Where a server error after listen is written, such as a failed accept when the process is
  // out of file handles. The node goes on: one failed accept loses one connection.
  log?: (line: string) => void;
  // The bounds on long reads and answers. Defaults READ_SHARE and its neighbours.
  readShare?: number;
  readBurstMs?: number;
  maxUnread?: number;
  answerIdleMs?: number;
}

export interface ApiServer {
  port: number;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_HISTORY = 500;
const KEEPALIVE_MS = 15_000;
const MAX_STREAMS = 64;
// Round 7 (H3): event streams per remote address (the socket's own address, never a forwarded
// header), and the unsent bytes after which a stream that does not read is closed.
const MAX_STREAMS_PER_ADDRESS = 4;
const MAX_STREAM_BACKLOG = 256 * 1024;

// Build round 6 (PP19, PP20). Every request runs on the one thread that also relays blocks. The
// long ones (a history, a block with its transfers) and transfers with a wrong signature are
// bounded for all callers together, because behind a proxy on this machine all callers share one
// address. Long reads run in pieces of READ_PIECE transfers, about 10 ms, with a turn of the
// event loop between two pieces. Together they take at most READ_SHARE of the thread once
// READ_BURST_MS is spent. The front door still has to limit each of its callers.
const READ_PIECE = 16;
const READ_SHARE = 0.4;
const READ_BURST_MS = 1_000;
// Reads that run or wait, by class: a block without its transfers, a history of up to
// SMALL_HISTORY rows, anything longer. A lower class goes first at every piece. Past the bound,
// or past READS_PER_ADDRESS for one address that is not loopback, the answer is 503 busy.
const READS_MAX = [256, 64, 16] as const;
const READS_PER_ADDRESS = 8;
const SMALL_HISTORY = 50;
// Wrong signatures sent to POST /tx take at most this share of the thread. While that is spent,
// transfers wait in line for their check, at most TX_CHECKS_MAX of them.
const BAD_TX_SHARE = 0.2;
const BAD_TX_BURST_MS = 500;
const TX_CHECKS_MAX = 64;
// Transfers whose bytes alone make them wrong, by id with the refusal, the oldest dropped.
const BAD_TXS_KEPT = 1_000;
// Answer bytes that wait for callers to read them. Past it no long read begins. A caller that
// takes nothing of an answer for ANSWER_IDLE_MS is let go.
const MAX_UNREAD = 64 * 1024 * 1024;
const ANSWER_IDLE_MS = 30_000;

// Hands the thread to jobs one piece at a time. A job calls piece() before each piece of its
// work. The time of a piece is paid from a bucket of milliseconds that holds burstMs and refills
// by share of the time that passes. While it is empty nobody gets a piece. A job in progress goes
// on before one of its class that has not begun, so few answers are half built at a time.
export class WorkLane {
  private readonly share: number;
  private readonly burstMs: number;
  private readonly max: readonly number[];
  private tokens: number;
  private at = performance.now();
  private readonly waiting: (() => void)[][];
  private readonly count: number[];
  private readonly perKey = new Map<string, number>();
  private running = false;
  private planned = false;

  constructor(share: number, burstMs: number, max: readonly number[]) {
    this.share = share;
    this.burstMs = burstMs;
    this.max = max;
    this.tokens = burstMs;
    this.waiting = max.map(() => []);
    this.count = max.map(() => 0);
  }

  // key: the caller's address key, null for loopback. pay: whether the time of the job so far is
  // to be paid, asked at the end of each piece.
  async run<T>(cls: number, key: string | null, job: (piece: () => Promise<void>) => Promise<T>, pay: () => boolean = () => true): Promise<T> {
    const mine = key === null ? 0 : (this.perKey.get(key) ?? 0);
    if (this.count[cls] >= this.max[cls] || mine >= READS_PER_ADDRESS) throw new HttpError(503, 'busy', 'this node has too many long requests now, try again in a moment');
    this.count[cls]++;
    if (key !== null) this.perKey.set(key, mine + 1);
    let from = -1;
    const end = () => {
      if (from < 0) return;
      this.refill();
      if (pay()) this.tokens -= performance.now() - from;
      from = -1;
      this.running = false;
    };
    const piece = async (): Promise<void> => {
      const begun = from >= 0;
      end();
      await new Promise<void>((go) => {
        if (begun) this.waiting[cls].unshift(go);
        else this.waiting[cls].push(go);
        this.plan();
      });
      from = performance.now();
    };
    try {
      await piece();
      return await job(piece);
    } finally {
      end();
      this.count[cls]--;
      if (key !== null) {
        const n = (this.perKey.get(key) ?? 1) - 1;
        if (n <= 0) this.perKey.delete(key);
        else this.perKey.set(key, n);
      }
      this.plan();
    }
  }

  private refill(): void {
    const now = performance.now();
    this.tokens = Math.min(this.burstMs, this.tokens + (now - this.at) * this.share);
    this.at = now;
  }

  private plan(): void {
    if (this.planned || this.running || this.waiting.every((w) => w.length === 0)) return;
    this.planned = true;
    this.refill();
    const next = () => {
      this.planned = false;
      const go = this.waiting.find((w) => w.length > 0)?.shift();
      if (!go) return;
      this.running = true;
      go();
    };
    if (this.tokens > 0) setImmediate(next);
    else setTimeout(next, Math.min(1000, Math.ceil(-this.tokens / this.share) + 1));
  }
}

// Round 7 (H3): writes one event to a stream, and closes the stream once its unsent bytes pass
// MAX_STREAM_BACKLOG. The close runs the stream's cleanup, which frees its slot. Answers true when
// the stream is closed. Exported for the tests.
export function writeEvent(res: Pick<ServerResponse, 'destroyed' | 'write' | 'writableLength' | 'destroy'>, text: string): boolean {
  if (res.destroyed) return true;
  res.write(text);
  if (res.writableLength > MAX_STREAM_BACKLOG) {
    res.destroy();
    return true;
  }
  return false;
}

// The key the per address stream cap goes by, or null for a loopback caller (127.0.0.0/8, ::1 and
// ::ffff:127.x). Behind a proxy on the same machine every caller is loopback, so a cap there would
// let one caller shut out all the others. Loopback callers share only the node wide MAX_STREAMS, and
// the proxy must limit streams per client itself. Exported for the tests.
// Round 8 (FAULT_P5): the key is the parsed address grouped as the peer code groups inbound slots
// (slotKey: an IPv6 address by its /32, IPv4 by its address, mapped IPv4 as IPv4), so the long and
// short forms of one address, or two addresses of one network, are one caller.
export function streamLimitKey(address: string | undefined): string | null {
  if (address === undefined) return '?';
  const k = slotKey(address);
  if (k === '::1' || k.startsWith('127.')) return null;
  return k;
}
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
  sendText(res, status, JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

// The longest request target the node reads. The longest real one, a template with a miner and
// an extra text, is a few hundred characters.
const MAX_TARGET = 2048;

// The path and query of a request target, read without new URL: a target such as "//[/../status"
// makes new URL throw, and a throw outside a catch stops the node. The path is the text before
// the first "?". It must start with one "/" and then neither "/" nor "\", hold only printable
// ASCII with no "#", and have no "." or ".." part. Anything else is a 400. Pure and total: it
// never throws for any string.
export function readTarget(raw: string | undefined): { parts: string[]; path: string; query: URLSearchParams } | null {
  const text = raw ?? '/';
  if (text.length === 0 || text.length > MAX_TARGET) return null;
  if (!/^[\x21-\x7e]+$/.test(text)) return null;
  const q = text.indexOf('?');
  const pathText = q === -1 ? text : text.slice(0, q);
  if (pathText[0] !== '/' || pathText[1] === '/' || pathText[1] === '\\' || pathText.includes('#')) return null;
  const parts = pathText.split('/').filter((p) => p !== '');
  if (parts.some((p) => p === '.' || p === '..')) return null;
  return { parts, path: '/' + parts.join('/'), query: new URLSearchParams(q === -1 ? '' : text.slice(q + 1)) };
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

// What the explorer shows of a merged mining proof, or null for a block without one.
// parentHash: sha256d of the 80 byte parent header, in display order. parentVersion: the
// parent header's version as an unsigned 32 bit number. coinbaseBytes and bytes: the sizes of
// the parent coinbase and of the whole proof. treeSize: the slots of the merged mining tree.
function auxJson(proof: Bytes | null | undefined, id: Bytes, chainId: number) {
  if (proof === null || proof === undefined) return null;
  // Every proof here comes from this node's own store. One that does not read, or no longer
  // commits to its block id, is damage on this node: a server fault, never a fault of the
  // caller's request. The check reads no work, so it costs no Scrypt.
  let a: ReturnType<typeof checkAuxPow>;
  try {
    a = checkAuxPow(auxLeafOfBlockId(id), chainId, proof);
  } catch (err) {
    throw new Error(`the store of this node is damaged: a stored proof does not read back (${(err as Error).message})`);
  }
  const once = createHash('sha256').update(a.parentHeader).digest();
  const parentHash = new Uint8Array(createHash('sha256').update(once).digest()).reverse();
  const p = a.parentHeader;
  return {
    parentHash: toHex(parentHash),
    parentVersion: (p[0] | (p[1] << 8) | (p[2] << 16) | (p[3] << 24)) >>> 0,
    coinbaseBytes: a.coinbase.length,
    treeSize: 2 ** a.chainBranch.length,
    chainIndex: a.chainIndex,
    bytes: proof.length,
  };
}

// A read of this node's own store. A row that does not read back is damage here, so it is a server
// fault for this one request and never a fault of the caller (PP4): the parsers throw
// ConsensusError, which would be answered as a 400.
function ownRead<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    if (e instanceof ConsensusError) throw new Error(`the store of this node is damaged: ${e.message}`);
    throw e;
  }
}

function settled(chain: NodeChain, height: number): boolean {
  return chain.settledAt ? chain.settledAt(height) : false;
}

// Round 7: why a block on the best chain is settled. null when it is not, or not on the best chain.
function settledBy(chain: NodeChain, height: number, onBest: boolean): 'checkpoint' | 'work' | null {
  if (!onBest) return null;
  if (chain.settledBy) return chain.settledBy(height);
  return settled(chain, height) ? 'work' : null;
}

// The JSON text of each transfer, READ_PIECE of them at a time.
async function txTexts<T>(list: T[], text: (t: T) => string, step: () => Promise<void>): Promise<string> {
  const out: string[] = [];
  for (let i = 0; i < list.length; i++) {
    if (i > 0 && i % READ_PIECE === 0) await step();
    out.push(text(list[i]));
  }
  return `[${out.join(',')}]`;
}

// The JSON text of a block. The fields and their order are those of one object: the header, the
// facts about the chain, txIds, txs when asked for, auxpow. The facts are read in the first piece.
async function blockText(chain: NodeChain, block: Block, height: number, onBestChain: boolean, full: boolean, step: () => Promise<void>): Promise<string> {
  const tipHeight = chain.tip().height;
  const head = JSON.stringify({
    ...headerToJson(block.header),
    // The whole block: header, proof with its length when there is one, and body.
    size: blockSize(block),
    onBestChain,
    confirmations: onBestChain ? tipHeight - height + 1 : 0,
    // Round 6: settled by the far fork rule or a checkpoint, not by a count of blocks (settledAt).
    settled: onBestChain && settled(chain, height),
    settledBy: settledBy(chain, height, onBestChain),
  });
  const aux = JSON.stringify(auxJson(block.auxpow, blockId(block.header), chain.params.auxChainId));
  const ids = await txTexts(block.txs, (t) => `"${toHex(txId(t))}"`, step);
  const txs = full ? `,"txs":${await txTexts(block.txs, (t) => JSON.stringify(txToJson(chain.params, t)), step)}` : '';
  return `${head.slice(0, -1)},"txIds":${ids}${txs},"auxpow":${aux}}`;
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

function acceptError(r: AcceptResult, far = true): { code: string; message: string } {
  if (r.status === 'rejected') return { code: r.code, message: r.message };
  if (r.status === 'known') return { code: 'duplicate', message: 'block already known' };
  if (r.status === 'weighed' && !far) {
    return {
      code: 'weighed',
      message: 'this block would not become the tip. The node counted its work and stores it once its branch has more work than the tip.',
    };
  }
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
  const reads = new WorkLane(opts.readShare ?? READ_SHARE, opts.readBurstMs ?? READ_BURST_MS, READS_MAX);
  const checks = new WorkLane(BAD_TX_SHARE, BAD_TX_BURST_MS, [TX_CHECKS_MAX]);
  const badTxs = new Map<string, { code: string; message: string }>();
  // Answers of long reads that their callers have not read to the end.
  const unread = new Set<ServerResponse>();

  // Runs one long read and sends its text. Stops at the next piece once the caller is gone.
  async function longRead(req: IncomingMessage, res: ServerResponse, cls: number, job: (step: () => Promise<void>) => Promise<string>): Promise<void> {
    // Asked again when its turn comes: the reads before it may have filled the room.
    const room = () => {
      let waiting = 0;
      for (const r of unread) waiting += r.writableLength;
      if (cls > 0 && waiting > (opts.maxUnread ?? MAX_UNREAD)) throw new HttpError(503, 'busy', 'too many answers of this node wait to be read, try again in a moment');
    };
    room();
    const text = await reads.run(cls, streamLimitKey(req.socket.remoteAddress), (piece) => {
      const step = async () => {
        await piece();
        if (res.destroyed) throw new Error('the caller is gone');
      };
      if (res.destroyed) throw new Error('the caller is gone');
      room();
      return job(step);
    });
    unread.add(res);
    res.once('close', () => unread.delete(res));
    // Runs out only when nothing moves on the connection, and ends with the answer.
    res.setTimeout(opts.answerIdleMs ?? ANSWER_IDLE_MS, () => res.destroy());
    sendText(res, 200, text);
  }
  // Open event streams per remote address (round 7, H3).
  const streamsFrom = new Map<string, number>();

  function status() {
    const t = chain.tip();
    const cp = chain.latestCheckpoint();
    const s = chain.supply();
    return {
      network: params.name,
      height: t.height,
      // The height from which only backup signatures count, or null when it is not set.
      backupSwitchHeight: params.backupSwitchHeight,
      // The height from which merged mining and the difficulty guard apply, or null when it is not set.
      auxSwitchHeight: params.auxSwitchHeight,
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
    // The socket's own address, never a forwarded header. Loopback is not capped (streamLimitKey).
    const from = streamLimitKey(req.socket.remoteAddress);
    if (from !== null) {
      const held = streamsFrom.get(from) ?? 0;
      if (held >= MAX_STREAMS_PER_ADDRESS) {
        throw new HttpError(503, 'too-many-streams', `this node serves at most ${MAX_STREAMS_PER_ADDRESS} event streams to one address`);
      }
      streamsFrom.set(from, held + 1);
    }
    // A stream whose reader has let MAX_STREAM_BACKLOG bytes pile up is closed. close runs cleanup.
    const put = (text: string) => void writeEvent(res, text);
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
    });
    res.write(': connected\n\n');
    const handlers = SSE_EVENTS.map((name) => {
      const fn = (payload: unknown) => {
        put(`event: ${name}\ndata: ${JSON.stringify(toJsonValue(payload))}\n\n`);
      };
      chain.on(name, fn);
      return [name, fn] as const;
    });
    const checkerHandlers = (checker ? CHECKER_EVENTS : []).map((name) => {
      const fn = (payload: unknown) => {
        put(`event: ${name}\ndata: ${JSON.stringify(toJsonValue(payload))}\n\n`);
      };
      checker!.on(name, fn);
      return [name, fn] as const;
    });
    const timer = setInterval(() => put(': keepalive\n\n'), KEEPALIVE_MS);
    streams.add(res);
    let done = false;
    const cleanup = () => {
      clearInterval(timer);
      if (!done && from !== null) {
        done = true;
        const n = (streamsFrom.get(from) ?? 1) - 1;
        if (n <= 0) streamsFrom.delete(from);
        else streamsFrom.set(from, n);
      }
      for (const [name, fn] of handlers) chain.off(name, fn);
      for (const [name, fn] of checkerHandlers) checker!.off(name, fn);
      streams.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = readTarget(req.url);
    if (target === null) throw new HttpError(400, 'bad-target', 'the request target is not a plain path');
    const { parts, path, query } = target;
    const method = req.method ?? 'GET';

    if (method === 'GET') {
      if (path === '/status') return send(res, 200, status());

      if (parts[0] === 'block' && parts.length === 2) {
        const key = parts[1];
        const byHeight = /^\d{1,15}$/.test(key);
        const id = byHeight ? null : hexId(key, 'block id');
        const full = query.get('full') === '1';
        return longRead(req, res, full ? 2 : 0, async (step) => {
          let found: { block: Block; height: number; onBestChain: boolean } | undefined;
          if (id === null) {
            const h = Number(key);
            const block = ownRead(() => chain.blockAt(h));
            if (block) found = { block, height: h, onBestChain: true };
          } else {
            found = ownRead(() => chain.blockById(id));
          }
          if (!found) {
            // A pruned block still has its header. Only its transactions are gone.
            let head: { header: BlockHeader; height: number; onBestChain: boolean; auxpow?: Bytes | null } | undefined;
            if (id === null) {
              const header = chain.headerAt(Number(key));
              if (header) head = { header, height: Number(key), onBestChain: true, auxpow: chain.headerById(blockId(header))?.auxpow };
            } else {
              head = chain.headerById(id);
            }
            if (!head) throw new HttpError(404, 'not-found', `no block ${key}`);
            if (full) throw new HttpError(404, 'pruned', `this node pruned the transactions of block ${key}, ask an archive node`);
            return JSON.stringify({
              ...headerToJson(head.header),
              onBestChain: head.onBestChain,
              confirmations: head.onBestChain ? chain.tip().height - head.height + 1 : 0,
              settled: head.onBestChain && settled(chain, head.height),
              settledBy: settledBy(chain, head.height, head.onBestChain),
              pruned: true,
              auxpow: auxJson(head.auxpow, blockId(head.header), params.auxChainId),
            });
          }
          return blockText(chain, found.block, found.height, found.onBestChain, full, step);
        });
      }

      if (parts[0] === 'tx' && parts.length === 2) {
        const id = hexId(parts[1], 'transaction id');
        const found = ownRead(() => chain.tx(id));
        if (!found && chain.lowestBlock() > 0) {
          throw new HttpError(404, 'pruned', `no transaction ${parts[1]} in the blocks this node keeps (from height ${chain.lowestBlock()}), ask an archive node`);
        }
        if (!found) throw new HttpError(404, 'not-found', `no transaction ${parts[1]}`);
        return send(res, 200, {
          tx: txToJson(params, found.tx),
          height: found.height,
          confirmations: found.confirmations,
          // A transaction in the mempool is not settled. chain.tx gives a height only on the best chain.
          settled: found.height !== null && found.confirmations > 0 && settled(chain, found.height),
          settledBy: found.height !== null && found.confirmations > 0 ? settledBy(chain, found.height, true) : null,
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
        const limit = intParam(query.get('limit'), 'limit', 1, MAX_HISTORY) ?? 50;
        const before = intParam(query.get('before'), 'before', 0, Number.MAX_SAFE_INTEGER);
        const lowest = chain.lowestBlock();
        if (lowest > 0 && before !== undefined && before <= lowest) {
          throw new HttpError(404, 'pruned', `this node keeps history from height ${lowest} only, ask an archive node`);
        }
        return longRead(req, res, limit <= SMALL_HISTORY ? 1 : 2, async (step) => {
          // All rows are read in one piece, so a new block or a reorg between two pieces changes nothing.
          const rows = ownRead(() => chain.history(hash, limit, before));
          const txs = await txTexts(rows, (r) => JSON.stringify({ txid: toHex(r.txid), height: r.height, tx: txToJson(params, r.tx) }), step);
          // Older rows may exist on an archive node.
          const pruned = lowest > 0 && rows.length < limit ? `,"prunedBelow":${lowest}` : '';
          return `{"address":${JSON.stringify(encodeAddress(params, hash))},"txs":${txs}${pruned}}`;
        });
      }

      if (path === '/mining/template') {
        const minerText = query.get('miner');
        if (minerText === null) throw new HttpError(400, 'bad-address', 'miner address is required');
        const miner = addressParam(params, minerText);
        const extraText = query.get('extra');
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
          // 1 below auxSwitchHeight, the version of a block mined alone from it on.
          version: t.header.version,
          // The first timestamp at which this template's difficulty is no longer the required one, or null.
          difficultyUntil: t.difficultyUntil ?? null,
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
        const peers = net ? net.peers() : [];
        const known = net ? net.knownAddresses() : [];
        const banned = net ? net.bannedAddresses() : [];
        if (streamLimitKey(req.socket.remoteAddress) === null) return send(res, 200, { peers, known, banned });
        // Round 7: a caller that is not loopback sees no inbound peer's address and only the counts
        // of the known and banned lists.
        return send(res, 200, {
          peers: peers.map((p) => (p.direction === 'in' ? { ...p, host: null, port: null, listenPort: null } : p)),
          knownCount: known.length,
          bannedCount: banned.length,
        });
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
        const id = toHex(txId(tx));
        const known = badTxs.get(id);
        if (known) throw new HttpError(400, known.code, known.message);
        let bad = false;
        const r = await checks.run(0, streamLimitKey(req.socket.remoteAddress), async () => {
          const got = chain.addTx(tx);
          bad = got.status === 'rejected' && PEER_FAULT_TX_CODES.has(got.code);
          return got;
        }, () => bad);
        if (r.status === 'rejected') {
          if (bad) {
            if (badTxs.size >= BAD_TXS_KEPT) badTxs.delete(badTxs.keys().next().value!);
            badTxs.set(id, { code: r.code, message: r.message });
          }
          throw new HttpError(400, r.code, r.message);
        }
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
        // A merge mined block brings its proof as hex. Without the field the call is as before.
        const auxpow = body.auxpowHex === undefined ? undefined : hexField(body, 'auxpowHex');
        const r = auxpow === undefined ? chain.submitTemplate(body.templateId, header) : chain.submitTemplate(body.templateId, header, auxpow);
        if (r.status === 'accepted') return send(res, 200, { accepted: true, blockId: toHex(blockId(header)) });
        const err = acceptError(r, r.status !== 'weighed' || (chain.ownForkIsFar?.() ?? true));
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
        // Round 7: only a caller on this machine may make the node dial a host.
        if (streamLimitKey(req.socket.remoteAddress) !== null) {
          throw new HttpError(403, 'forbidden', 'peers can only be added from this machine');
        }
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

  // An answer to a request that failed. It never throws: when even the answer fails, the
  // connection is closed.
  function fail(res: ServerResponse, e: unknown): void {
    try {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof HttpError && e.status === 503) res.setHeader('retry-after', '1');
      if (e instanceof HttpError) return send(res, e.status, { error: e.message, code: e.code });
      if (e instanceof ConsensusError) return send(res, 400, { error: e.message, code: e.code });
      send(res, 500, { error: e instanceof Error ? e.message : 'internal error', code: 'internal' });
    } catch {
      try {
        res.destroy();
      } catch {
        // Nothing more can be done for this connection.
      }
    }
  }

  const server = createServer((req, res) => {
    // Everything a request does in this turn is inside this try, so input from outside can not
    // throw past it and stop the node. route() is async and its rejection goes to fail as well.
    try {
      res.setHeader('access-control-allow-origin', '*');
      if (req.method === 'OPTIONS') {
        const target = readTarget(req.url);
        if (target === null) throw new HttpError(400, 'bad-target', 'the request target is not a plain path');
        res.writeHead(204, {
          'access-control-allow-methods': target.path === '/peers' ? 'GET' : 'GET, POST',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '600',
        });
        res.end();
        return;
      }
      route(req, res).catch((e: unknown) => fail(res, e));
    } catch (e) {
      fail(res, e);
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host ?? '127.0.0.1', () => {
      server.off('error', reject);
      // A failed accept (out of file handles) is an 'error' on the server. With no listener it
      // would stop the node. It loses one connection, so it is logged and the server goes on.
      server.on('error', (e: Error) => (opts.log ?? ((l: string) => console.error(l)))(`api-server-error ${e.message}`));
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
