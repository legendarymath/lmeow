import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { blockId, genesisBlock, getParams, serializeCheckpoint, serializeCert, toHex, txId } from '../core/index.ts';
import type { Account, Block, BlockHeader, Bytes, Checkpoint, CheckpointKeyCert, Params, Tx } from '../core/index.ts';
import type { AcceptResult, CheckpointResult, NodeChain, Template, TxResult } from './api.ts';

// In-memory stand in for ChainState, for testing the API and P2P layers alone.
// No consensus checks: a block is accepted when its parent is known and its version is 1.
// The longest chain wins.
export class FakeChain extends EventEmitter implements NodeChain {
  readonly params: Params = getParams('regtest');
  private byId = new Map<string, { block: Block; height: number }>();
  private best: Block[] = [];
  private txs = new Map<string, { tx: Tx; height: number | null }>();
  private pool = new Map<string, Tx>();
  private templates = new Map<string, Template>();
  private checkpoints = new Map<number, Checkpoint>();
  private cert: CheckpointKeyCert | undefined;
  accounts = new Map<string, Account>();

  constructor() {
    super();
    const g = genesisBlock(this.params);
    this.byId.set(toHex(blockId(g.header)), { block: g, height: 0 });
    this.best.push(g);
  }

  tip() {
    const b = this.best[this.best.length - 1];
    return { height: b.header.height, id: blockId(b.header), header: b.header, chainWork: BigInt(this.best.length) };
  }

  blockAt(height: number): Block | undefined {
    return this.best[height];
  }

  blockById(id: Bytes) {
    const e = this.byId.get(toHex(id));
    if (!e) return undefined;
    return { block: e.block, height: e.height, onBestChain: this.best[e.height] === e.block };
  }

  headerAt(height: number): BlockHeader | undefined {
    return this.best[height]?.header;
  }

  headerById(id: Bytes) {
    const e = this.blockById(id);
    return e ? { header: e.block.header, height: e.height, onBestChain: e.onBestChain } : undefined;
  }

  lowestBlock(): number {
    return 0;
  }

  pruning(): boolean {
    return false;
  }

  hasBlock(id: Bytes): boolean {
    return this.byId.has(toHex(id));
  }

  blocksFrom(fromHeight: number, count: number): Block[] {
    return this.best.slice(fromHeight, fromHeight + count);
  }

  // The fake stores every block, so it never weighs a far fork.
  extendsFork(): boolean {
    return false;
  }

  weighing(): boolean {
    return false;
  }

  farWork(): boolean {
    return false;
  }
  forkWork(): bigint {
    return 0n;
  }

  releaseFork(): void {}

  acceptBlock(block: Block): AcceptResult {
    const id = toHex(blockId(block.header));
    if (this.byId.has(id)) return { status: 'known' };
    if (block.header.version !== 1) return { status: 'rejected', code: 'bad-version', message: 'version must be 1' };
    const parent = this.byId.get(toHex(block.header.prevId));
    if (!parent) return { status: 'orphan' };
    const height = parent.height + 1;
    this.byId.set(id, { block, height });
    if (height < this.best.length) return { status: 'accepted', height, newTip: false, reorgDepth: 0 };
    const branch: Block[] = [block];
    let cursor = parent;
    while (this.best[cursor.height] !== cursor.block) {
      branch.unshift(cursor.block);
      cursor = this.byId.get(toHex(cursor.block.header.prevId))!;
    }
    const reorgDepth = this.best.length - 1 - cursor.height;
    this.best.length = cursor.height + 1;
    for (const b of branch) {
      this.best.push(b);
      for (const tx of b.txs) {
        const tid = toHex(txId(tx));
        this.txs.set(tid, { tx, height: b.header.height });
        this.pool.delete(tid);
      }
      this.emit('block', { height: b.header.height, id: blockId(b.header) });
    }
    return { status: 'accepted', height, newTip: true, reorgDepth };
  }

  account(addressHash: Bytes): Account {
    return this.accounts.get(toHex(addressHash)) ?? { balance: 0n, nonce: 0 };
  }

  keyKnown(_addressHash: Bytes): boolean {
    return false;
  }

  pendingNonce(addressHash: Bytes): number {
    return this.account(addressHash).nonce;
  }

  addTx(tx: Tx): TxResult {
    const id = txId(tx);
    const key = toHex(id);
    if (this.txs.has(key)) return { status: 'known', txid: id };
    this.txs.set(key, { tx, height: null });
    this.pool.set(key, tx);
    this.emit('tx', { txid: id });
    return { status: 'accepted', txid: id };
  }

  tx(id: Bytes) {
    const e = this.txs.get(toHex(id));
    if (!e) return undefined;
    return { tx: e.tx, height: e.height, confirmations: e.height === null ? 0 : this.tip().height - e.height + 1 };
  }

  mempool(): Tx[] {
    return [...this.pool.values()];
  }

  history(): { txid: Bytes; height: number; tx: Tx }[] {
    const out: { txid: Bytes; height: number; tx: Tx }[] = [];
    for (const e of this.txs.values()) if (e.height !== null) out.push({ txid: txId(e.tx), height: e.height, tx: e.tx });
    return out.reverse();
  }

  private nextHeader(miner: Bytes, extra: Bytes): BlockHeader {
    const t = this.tip();
    return {
      version: 1,
      height: t.height + 1,
      prevId: t.id,
      txRoot: new Uint8Array(32),
      timestamp: t.header.timestamp + this.params.targetBlockTime,
      difficulty: this.params.genesisDifficulty,
      miner,
      extra,
      nonce: 0n,
    };
  }

  buildTemplate(miner: Bytes, extra: Bytes): Template {
    const t: Template = {
      templateId: toHex(randomBytes(8)),
      header: this.nextHeader(miner, extra),
      txs: this.mempool(),
      reward: this.params.blockReward,
    };
    this.templates.set(t.templateId, t);
    return t;
  }

  submitTemplate(templateId: string, header: BlockHeader): AcceptResult {
    const t = this.templates.get(templateId);
    if (!t) return { status: 'rejected', code: 'unknown-template', message: 'template not found' };
    return this.acceptBlock({ header, txs: t.txs });
  }

  // Extends the best chain by n blocks with distinct extra fields, so two fakes mining
  // separately build different branches.
  mine(n: number): Block[] {
    const out: Block[] = [];
    for (let i = 0; i < n; i++) {
      const block = { header: this.nextHeader(new Uint8Array(32), randomBytes(32)), txs: this.mempool() };
      this.acceptBlock(block);
      out.push(block);
    }
    return out;
  }

  addCert(cert: CheckpointKeyCert): CheckpointResult {
    if (this.cert && toHex(serializeCert(this.cert)) === toHex(serializeCert(cert))) return 'known';
    this.cert = cert;
    return 'accepted';
  }

  addCheckpoint(cp: Checkpoint): CheckpointResult {
    const old = this.checkpoints.get(cp.height);
    if (old && toHex(serializeCheckpoint(old)) === toHex(serializeCheckpoint(cp))) return 'known';
    this.checkpoints.set(cp.height, cp);
    this.emit('checkpoint', { height: cp.height, blockId: cp.blockId });
    return 'accepted';
  }

  latestCheckpoint(): Checkpoint | undefined {
    let best: Checkpoint | undefined;
    for (const cp of this.checkpoints.values()) if (!best || cp.height > best.height) best = cp;
    return best;
  }

  currentCert(): CheckpointKeyCert | undefined {
    return this.cert;
  }

  alarm(): string | null {
    return null;
  }

  alarmHeight(): number | null {
    return null;
  }

  supply() {
    return { mined: 0n, reserveRemaining: this.params.premine, released: 0n, max: this.params.premine };
  }

  hashrateEstimate(): number {
    return 0;
  }
}

export async function waitFor(cond: () => boolean, ms = 3000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export type RawMsg = Record<string, any> & { type: string };

// A peer made by hand: it says hello and nothing else by itself. onMsg sees every line of the node.
export class RawPeer {
  readonly sock: Socket;
  readonly got: RawMsg[] = [];
  onMsg: (m: RawMsg) => void = () => {};
  closed = false;
  private parts: string[] = [];

  private constructor(port: number, from: string) {
    this.sock = tcpConnect({ host: '127.0.0.1', port, localAddress: from });
    this.sock.setEncoding('utf8');
    this.sock.setNoDelay(true);
    this.sock.on('error', () => {});
    this.sock.on('close', () => (this.closed = true));
    this.sock.on('data', (c: string) => {
      let at = 0;
      for (let nl = c.indexOf('\n'); nl !== -1; nl = c.indexOf('\n', at)) {
        const m = JSON.parse(this.parts.join('') + c.slice(at, nl)) as RawMsg;
        this.parts = [];
        at = nl + 1;
        this.got.push(m);
        this.onMsg(m);
      }
      if (at < c.length) this.parts.push(c.slice(at));
    });
  }

  // Connects from a loopback address and says hello for a chain with this tip.
  static async open(port: number, tip: { height: number; id: Bytes }, from = '127.0.0.1'): Promise<RawPeer> {
    const p = new RawPeer(port, from);
    p.send({ type: 'hello', magic: getParams('regtest').magic, version: 1, height: tip.height, tipId: toHex(tip.id), listenPort: 0, nodeId: toHex(randomBytes(16)), lowestBlock: 0 });
    await waitFor(() => p.got.some((m) => m.type === 'getpeers'), 5000, 'the hello of the node');
    return p;
  }

  send(m: RawMsg): void {
    this.write(JSON.stringify(m) + '\n');
  }

  write(text: string): void {
    if (!this.sock.destroyed) this.sock.write(text);
  }

  offer(ids: string[]): void {
    for (let i = 0; i < ids.length; i += 16) this.send({ type: 'inv', blockIds: [], txIds: ids.slice(i, i + 16) });
  }

  // The transaction ids the node asked of this peer, in order.
  asked(): string[] {
    return this.got.filter((m) => m.type === 'getdata').flatMap((m) => m.txIds as string[]);
  }
}
