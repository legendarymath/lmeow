// The blocks the bridge hands to a pool, and the cache that keeps them, as Dogecoin's
// AuxpowMiner does (rpc/auxpow.cpp, docs/design/MERGED_MINING.md section 7). One block per payout
// address. A block is built again when the tip changes, when the mempool changed and more than
// 60 s have passed, and when the clock reaches the template's difficultyUntil.
//
// Every block handed out stays submittable. What the bridge believes about the tip only decides
// which block the next call for an address gets (byAddress). It never removes a handed out block
// (byHash): the node's answer to a submit decides. A block leaves byHash only by the bound below,
// or when the node answered that it does not hold its template or already has it.
//   1. Height: a block below the height of the latest template received goes. That template
//      was built on a tip higher than the block's parent, so the node moved to a new tip after
//      the block was built, and the node drops every template on a new tip: no submit of it can
//      succeed. The latest, not the highest: after a reorg to a shorter chain the highest height
//      seen would drop every new block until the chain grew past it again.
//   2. At most MAX_CACHED_BLOCKS entries and MAX_CACHED_BYTES, oldest first, among the blocks
//      that are not on the current tip. A block on the current tip is never pushed out by a count:
//      a found block is worth more than a new template.
// The blocks on the current tip are bounded instead: at most MAX_TIP_BLOCKS and MAX_TIP_BYTES,
// and at most MAX_CACHED_ADDRESSES payout addresses. When one is reached the bridge refuses a new
// address, a known address keeps its block (it skips a rebuild for new mempool content), and
// every block already handed out stays.
import type { BlockHeader, Bytes, Params } from '../core/index.ts';
import {
  auxEraAt,
  auxVersion,
  blockId,
  compactBits,
  equal,
  fromHex,
  parseAuxPow,
  parseHeader,
  randomSeed32,
  serializeHeader,
  soloVersion,
  targetFromDifficulty,
  toHex,
} from '../core/index.ts';
import { RPC_CLIENT_IN_INITIAL_DOWNLOAD, RPC_CLIENT_NOT_CONNECTED, RPC_INVALID_PARAMETER, RPC_MISC_ERROR, RpcError } from './errors.ts';
import type { NodeClient, NodeStatus } from './node.ts';

// Dogecoin rebuilds a block for new mempool content when more than 60 s have passed.
export const MEMPOOL_REBUILD_S = 60;
// The bridge's own bounds for the current tip. It relies on the node's promise that a template
// handed out for the current tip is never dropped before the tip changes, not on a count of the
// node's store. A submit the node refuses all the same answers -8, and the bridge writes the
// node's own words in BLOCK REFUSED ON THE CURRENT TIP.
export const MAX_CACHED_ADDRESSES = 4096;
export const MAX_TIP_BLOCKS = 4096;
export const MAX_TIP_BYTES = 8 * 1024 * 1024;
export const MAX_CACHED_BLOCKS = 1024;
export const MAX_CACHED_BYTES = 1024 * 1024;
export const PAYOUT_ADDRESS_LIMIT = 'payout address limit reached';
// What one entry is counted as: the header, the hashes and the texts, with room for the rest.
export function entryBytes(b: AuxBlock): number {
  return 512 + b.templateId.length + b.miner.length;
}

export interface AuxBlock {
  hash: string;
  header: BlockHeader;
  templateId: string;
  reward: bigint;
  miner: string;
  difficultyUntil: number | null;
  mempoolSize: number;
  built: number;
}

export interface AuxCacheOptions {
  // Milliseconds, as Date.now.
  now?: () => number;
  maxAddresses?: number;
  maxBlocks?: number;
  maxBytes?: number;
  maxTipBlocks?: number;
  maxTipBytes?: number;
  // Called when a new address is refused at a limit, with the numbers held on the current tip.
  onLimit?: (addresses: number, blocks: number, bytes: number) => void;
  // The 24 bytes of extra that are not the counter. Default: randomSeed32, the project's one
  // source of randomness.
  random24?: () => Bytes;
}

// Dogecoin's AuxMiningCheck, with LMEOW in the texts. Before the switch height the calls are not
// available. Dogecoin skips the first two checks on regtest. The bridge makes them on every network.
export function auxMiningCheck(params: Params, s: NodeStatus): void {
  if (s.network !== params.name) throw new RpcError(RPC_MISC_ERROR, `The node runs ${s.network} and this bridge runs ${params.name}.`);
  if (s.peers === 0) throw new RpcError(RPC_CLIENT_NOT_CONNECTED, 'LMEOW is not connected!');
  if (s.syncing) throw new RpcError(RPC_CLIENT_IN_INITIAL_DOWNLOAD, 'LMEOW is downloading blocks...');
  if (!auxEraAt(params, s.height + 1)) throw new RpcError(RPC_MISC_ERROR, 'getauxblock method is not yet available');
}

// The target as Dogecoin writes it: the 32 bytes of the number in little endian order, as hex.
export function targetHexLE(target: bigint): string {
  const b = new Uint8Array(32);
  let t = target;
  for (let i = 0; i < 32; i++) {
    b[i] = Number(t & 0xffn);
    t >>= 8n;
  }
  return toHex(b);
}

// The answer of createauxblock and getauxblock []. Dogecoin writes `target`, or `_target` under its
// Namecoin API flag. Pools read one or the other, so both carry the same value.
export function auxAnswer(params: Params, b: AuxBlock): Record<string, string | number | bigint> {
  const target = targetFromDifficulty(b.header.difficulty);
  const t = targetHexLE(target);
  return {
    hash: b.hash,
    chainid: params.auxChainId,
    previousblockhash: toHex(b.header.prevId),
    coinbasevalue: b.reward,
    bits: compactBits(target).toString(16).padStart(8, '0'),
    height: b.header.height,
    target: t,
    _target: t,
  };
}

// The proof as hex, read far enough to know it is a proof. Its checks are the node's.
// The request body limit bounds the hex, and parseAuxPow refuses a proof over MAX_AUXPOW_BYTES.
// Dogecoin 1.14.9 answers bad hex and a cut proof alike with -1 and its stream reader's text
// (ops/rehearsal/recorded/dogecoin/submitauxblock.json), so the bridge does too.
export const AUXPOW_DECODE_FAILED = 'CDataStream::read(): end of data: iostream error';

export function decodeAuxPow(v: unknown): string {
  let bytes: Bytes;
  try {
    bytes = fromHex(v as string);
    parseAuxPow(bytes);
  } catch {
    throw new RpcError(RPC_MISC_ERROR, AUXPOW_DECODE_FAILED);
  }
  return toHex(bytes);
}

export class AuxCache {
  private readonly params: Params;
  private readonly node: NodeClient;
  private readonly opts: AuxCacheOptions;
  private readonly byAddress = new Map<string, AuxBlock>();
  private readonly byHash = new Map<string, AuxBlock>();
  private bytes = 0;
  private latest = 0;
  private tipId: string | null = null;
  // The number of the status read that set tipId. A read numbered lower started before it and
  // can show an older tip, so it never changes the tip. Heights cannot decide this: a reorg can
  // lead to a heavier chain that is shorter.
  private tipSeq = 0;
  // false while the bridge cannot see whether the node restarted: every hand out then builds anew.
  private trusted = false;
  private counter = 0n;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(params: Params, node: NodeClient, opts: AuxCacheOptions = {}) {
    this.params = params;
    this.node = node;
    this.opts = opts;
  }

  private nowS(): number {
    return Math.floor((this.opts.now?.() ?? Date.now()) / 1000);
  }

  size(): { addresses: number; blocks: number; bytes: number; tipBlocks: number; tipBytes: number } {
    const t = this.onTip();
    return { addresses: this.byAddress.size, blocks: this.byHash.size, bytes: this.bytes, tipBlocks: t.blocks, tipBytes: t.bytes };
  }

  private current(b: AuxBlock): boolean {
    return this.tipId !== null && toHex(b.header.prevId) === this.tipId;
  }

  private onTip(): { blocks: number; bytes: number } {
    let blocks = 0;
    let bytes = 0;
    for (const b of this.byHash.values()) {
      if (!this.current(b)) continue;
      blocks++;
      bytes += entryBytes(b);
    }
    return { blocks, bytes };
  }

  private drop(hash: string): void {
    const b = this.byHash.get(hash);
    if (!b) return;
    this.byHash.delete(hash);
    this.bytes -= entryBytes(b);
    if (this.byAddress.get(b.miner) === b) this.byAddress.delete(b.miner);
  }

  private keep(b: AuxBlock): void {
    if (!this.byHash.has(b.hash)) {
      this.byHash.set(b.hash, b);
      this.bytes += entryBytes(b);
    }
    this.latest = b.header.height;
    for (const [h, x] of [...this.byHash]) if (x.header.height < this.latest) this.drop(h);
    const maxBlocks = this.opts.maxBlocks ?? MAX_CACHED_BLOCKS;
    const maxBytes = this.opts.maxBytes ?? MAX_CACHED_BYTES;
    if (this.byHash.size <= maxBlocks && this.bytes <= maxBytes) return;
    // Oldest first, skipping the blocks on the current tip, which the tip bound holds instead.
    const t = this.onTip();
    for (const [h, x] of [...this.byHash]) {
      if (this.byHash.size - t.blocks <= maxBlocks && this.bytes - t.bytes <= maxBytes) break;
      if (!this.current(x)) this.drop(h);
    }
  }

  lookup(hash: unknown): AuxBlock {
    const b = typeof hash === 'string' && /^[0-9a-fA-F]{64}$/.test(hash) ? this.byHash.get(hash.toLowerCase()) : undefined;
    if (!b) throw new RpcError(RPC_INVALID_PARAMETER, 'block hash unknown');
    return b;
  }

  // The block for this payout address. The address is already checked and in its plain form.
  get(miner: string, minerHash: Bytes, status: NodeStatus): Promise<AuxBlock> {
    const run = this.chain.then(() => this.getNow(miner, minerHash, status));
    this.chain = run.catch(() => undefined);
    return run;
  }

  // The node's tip as a status read shows it. A new tip empties the cache.
  seeTip(tipId: string, readSeq: number | undefined): void {
    const seq = readSeq ?? 0;
    if (seq <= this.tipSeq) return;
    this.tipSeq = seq;
    this.newTip(tipId);
  }

  // Every address gets a new block at its next call, for when the node may no longer hold the
  // templates. Blocks handed out stay submittable, and the node judges them.
  clear(): void {
    this.byAddress.clear();
  }

  // true while the node's event stream is open, so a restart of the node would be seen.
  trust(on: boolean): void {
    this.trusted = on;
  }

  // The node answered that it does not hold this block's template, or already has the block.
  forget(hash: string): void {
    this.drop(hash);
  }

  private newTip(tipId: string): void {
    if (this.tipId === tipId) return;
    this.tipId = tipId;
    this.byAddress.clear();
  }

  private async getNow(miner: string, minerHash: Bytes, status: NodeStatus): Promise<AuxBlock> {
    this.seeTip(status.tipId, status.readSeq);
    const now = this.nowS();
    const old = this.trusted ? this.byAddress.get(miner) : undefined;
    const stepped = old !== undefined && old.difficultyUntil !== null && now >= old.difficultyUntil;
    if (old) {
      const mempoolMoved = status.mempoolSize !== old.mempoolSize && (now < old.built || now - old.built > MEMPOOL_REBUILD_S);
      if (!mempoolMoved && !stepped) return old;
    }
    const t = this.onTip();
    const full = t.blocks >= (this.opts.maxTipBlocks ?? MAX_TIP_BLOCKS) || t.bytes >= (this.opts.maxTipBytes ?? MAX_TIP_BYTES);
    // A new mempool can wait: the known block stays valid.
    if (full && old && !stepped) return old;
    const known = this.byAddress.has(miner);
    if (full || (!known && this.byAddress.size >= (this.opts.maxAddresses ?? MAX_CACHED_ADDRESSES))) {
      this.opts.onLimit?.(this.byAddress.size, t.blocks, t.bytes);
      throw new RpcError(RPC_MISC_ERROR, PAYOUT_ADDRESS_LIMIT);
    }
    const mark = this.node.readMark();
    const b = await this.build(miner, minerHash, status.mempoolSize, now);
    // The template's own parent is the tip it was built on. The tip may have moved since the
    // status read. A status read numbered above `mark` started after the template was asked
    // for, so it knows a tip at least as new and decides.
    // It is kept for submits in every case. It becomes the address's block only when its parent
    // is the tip as the bridge knows it after this.
    const parent = toHex(b.header.prevId);
    if (parent !== this.tipId && mark > this.tipSeq) {
      this.tipSeq = mark;
      this.newTip(parent);
    }
    this.keep(b);
    if (parent === this.tipId && this.byHash.has(b.hash)) {
      this.byAddress.delete(miner);
      this.byAddress.set(miner, b);
    }
    return b;
  }

  // extra: 8 bytes of counter, then 24 random bytes.
  private extra(): Bytes {
    const e = new Uint8Array(32);
    new DataView(e.buffer).setBigUint64(0, this.counter++, true);
    const r = (this.opts.random24 ?? (() => randomSeed32().subarray(0, 24)))();
    if (r.length !== 24) throw new Error('the random part of extra must be 24 bytes');
    e.set(r, 8);
    return e;
  }

  private async build(miner: string, minerHash: Bytes, mempoolSize: number, now: number): Promise<AuxBlock> {
    const extra = this.extra();
    const t = await this.node.template(miner, toHex(extra));
    const header = parseHeader(fromHex(t.headerHex));
    // A node below its own switch height builds version 1.
    if (header.version !== soloVersion(this.params)) throw new RpcError(RPC_MISC_ERROR, 'getauxblock method is not yet available');
    if (
      header.height !== t.height ||
      !auxEraAt(this.params, header.height) ||
      !equal(header.miner, minerHash) ||
      !equal(header.extra, extra) ||
      (t.difficultyUntil !== null && (!Number.isSafeInteger(t.difficultyUntil) || t.difficultyUntil <= header.timestamp)) ||
      !/^\d+$/.test(t.reward)
    ) {
      throw new RpcError(RPC_MISC_ERROR, 'The node sent a template that does not match what the bridge asked for.');
    }
    const aux: BlockHeader = { ...header, version: auxVersion(this.params), nonce: 0n };
    return {
      hash: toHex(blockId(aux)),
      header: aux,
      templateId: t.templateId,
      reward: BigInt(t.reward),
      miner,
      difficultyUntil: t.difficultyUntil,
      mempoolSize,
      built: now,
    };
  }
}

export function headerHex(b: AuxBlock): string {
  return toHex(serializeHeader(b.header));
}
