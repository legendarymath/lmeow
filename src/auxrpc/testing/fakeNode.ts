// A stand in for one LMEOW node, on 127.0.0.1 with a random free port. Used by the bridge tests
// only. Shapes follow src/node/api.ts, plus the fields of the merged mining release that the node
// builder adds at the same time (template version and difficultyUntil, auxpowHex on submit, auxpow
// on /block). The work check is the real one from src/core, so a proof the core refuses is refused.
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { createHash } from 'node:crypto';
import {
  ConsensusError,
  auxEraAt,
  auxVersion,
  blockId,
  blockSubsidy,
  checkWork,
  decodeAddress,
  encodeAddress,
  equal,
  fromHex,
  genesisBlock,
  genesisId,
  headerToJson,
  isAuxVersion,
  merkleRoot,
  minFeeForTx,
  parseAuxPow,
  parseHeader,
  parseTx,
  serializeBlock,
  serializeHeader,
  soloVersion,
  targetFromDifficulty,
  toHex,
  txFee,
  txId,
  txSender,
  txToJson,
} from '../../core/index.ts';
import type { Block, BlockHeader, Bytes, Params, Tx } from '../../core/index.ts';

// A transfer's id and sender, worked out once per transfer. The mempool is searched by them on
// every request, and a list of 10,000 would otherwise hash each transfer 10,000 times.
const ids = new WeakMap<Tx, Bytes>();
const senders = new WeakMap<Tx, Bytes>();
function idOf(t: Tx): Bytes {
  let v = ids.get(t);
  if (!v) ids.set(t, (v = txId(t)));
  return v;
}
const idHexes = new WeakMap<Tx, string>();
const senderHexes = new WeakMap<Tx, string>();
function idHexOf(t: Tx): string {
  let v = idHexes.get(t);
  if (v === undefined) idHexes.set(t, (v = toHex(idOf(t))));
  return v;
}
function senderHexOf(t: Tx): string {
  let v = senderHexes.get(t);
  if (v === undefined) senderHexes.set(t, (v = toHex(senderOf(t))));
  return v;
}
function senderOf(t: Tx): Bytes {
  let v = senders.get(t);
  if (!v) senders.set(t, (v = txSender(t)));
  return v;
}

// What the fake does with the next POST /tx.
//   drop-before: hang up without taking it. drop-after: take it, then hang up.
//   refuse: answer 400 with the code in refuseCode. pass: take it as usual.
export type TxFault = 'drop-before' | 'drop-after' | 'refuse' | 'pass' | 'hang';

interface Acct {
  balance: bigint;
  nonce: number;
}

interface Stored {
  block: Block;
  id: string;
}

const sha256d = (b: Bytes): Bytes => new Uint8Array(createHash('sha256').update(createHash('sha256').update(b).digest()).digest());

export class FakeNode {
  readonly params: Params;
  // Milliseconds. The bridge in a test reads the same clock.
  clock: () => number;
  difficulty = 1000n;
  difficultyUntil: number | null = null;
  peers = 1;
  syncing = false;
  // false: the node answers every request by hanging up.
  up = true;
  chain: Stored[] = [];
  side = new Map<string, Stored>();
  accounts = new Map<string, Acct>();
  keys = new Set<string>();
  mempool: Tx[] = [];
  templates = new Templates(() => this.restart());
  txFaults: TxFault[] = [];
  // Runs before each GET /account answer.
  accountHook: (() => void) | null = null;
  refuseCode = 'bad-tx';
  // false: answers carry no settled field, as a node older than its round 6.
  servesSettled = true;
  // Delays the answer to POST /tx after the node handled it (the transfer is in the mempool).
  txAnswerDelayMs = 0;
  // When set, the answer to a POST /tx the node took waits for this promise: a test opens the
  // window between the node holding a transfer and the bridge hearing so on an event, not a clock.
  txAnswerGate: Promise<void> | null = null;
  // Method and path of each request, newest last.
  seen: string[] = [];
  // Replaces the answer of /mining/submit after the node handled it.
  submitAnswer?: { status: number; body: unknown };
  // Which heights of the best chain the node calls settled. Default: 11 confirmations or more.
  settledHook?: (height: number) => boolean;
  // The message text of that refusal.
  refuseText = 'refused by the test';
  // Forced answers by "METHOD /path" prefix.
  failPaths = new Map<string, { status: number; body: unknown }>();
  // Every request line, and every transaction hex posted, in order.
  requests: string[] = [];
  txPosts: string[] = [];
  submits: { templateId: string; headerHex: string; auxpowHex?: string }[] = [];
  // Changes the next template answers, so a test can send a wrong one.
  templateHook: ((t: Record<string, unknown>) => void) | null = null;
  // The network name /status reports. Default the network of params.
  network: string | null = null;
  // The genesis id /status reports, when set. Default the genesis of params.
  genesisOverride: string | null = null;
  private server!: Server;
  private sockets = new Set<Socket>();
  private streams = new Set<ServerResponse>();
  private seq = 0;
  // What /status says about pruning.
  pruned = false;
  // Every POST /tx is answered this much later.
  txDelayMs = 0;
  // Every GET /account is read and answered this much later.
  accountDelayMs = 0;
  // TCP connections the node accepted, to see whether clients keep them open.
  connections = 0;
  // GET /status answers this much later, so a call to the bridge stays in flight.
  statusDelayMs = 0;
  // Transactions GET /tx answers with 404 pruned.
  prunedTxs = new Set<string>();
  // false: GET /events answers 503, as a node with every stream slot taken.
  events = true;

  constructor(params: Params, clock: () => number) {
    this.params = params;
    this.clock = clock;
    const g = genesisBlock(params);
    this.chain.push({ block: { header: g.header, txs: [] }, id: toHex(genesisId(params)) });
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  tip(): Stored {
    return this.chain[this.chain.length - 1];
  }

  private nowS(): number {
    return Math.floor(this.clock() / 1000);
  }

  account(hashHex: string): Acct {
    let a = this.accounts.get(hashHex);
    if (!a) {
      a = { balance: 0n, nonce: 0 };
      this.accounts.set(hashHex, a);
    }
    return a;
  }

  fund(address: Bytes, paws: bigint): void {
    this.account(toHex(address)).balance += paws;
  }

  private pendingFrom(hashHex: string): Tx[] {
    return this.mempool.filter((t) => senderHexOf(t) === hashHex);
  }

  private knownTx(id: string): boolean {
    return this.mempool.some((t) => idHexOf(t) === id) || this.findMined(id) !== undefined;
  }

  private findMined(id: string): { tx: Tx; height: number } | undefined {
    for (const s of this.chain) for (const t of s.block.txs) if (idHexOf(t) === id) return { tx: t, height: s.block.header.height };
    return undefined;
  }

  // Checks a transaction against the state and the sender's waiting transactions, like the node.
  // The settled field of an answer, for a height on the best chain or null.
  settledField(height: number | null): { settled?: boolean } {
    if (!this.servesSettled) return {};
    if (height === null) return { settled: false };
    const settled = this.settledHook ? this.settledHook(height) : this.tip().block.header.height - height + 1 > this.params.maxReorgDepth;
    return { settled };
  }

  addTx(tx: Tx): { ok: true; id: string } | { ok: false; code: string; message: string } {
    const id = idHexOf(tx);
    if (this.knownTx(id)) return { ok: true, id };
    const from = senderHexOf(tx);
    const a = this.account(from);
    const pending = this.pendingFrom(from);
    if (tx.nonce !== a.nonce + pending.length) return { ok: false, code: 'bad-nonce', message: `nonce ${tx.nonce}, expected ${a.nonce + pending.length}` };
    if (txFee(tx) < minFeeForTx(this.params, tx)) return { ok: false, code: 'fee-too-low', message: 'fee below the minimum' };
    let spent = 0n;
    for (const t of pending) spent += t.amount + txFee(t);
    if (a.balance < spent + tx.amount + txFee(tx)) return { ok: false, code: 'insufficient-funds', message: 'balance too low' };
    if (tx.type === 2 && !this.keys.has(from) && !pending.some((t) => t.type === 0)) return { ok: false, code: 'unknown-key', message: 'key not stored' };
    this.mempool.push(tx);
    return { ok: true, id };
  }

  private apply(block: Block): void {
    let fees = 0n;
    for (const t of block.txs) {
      const from = senderHexOf(t);
      const a = this.account(from);
      a.balance -= t.amount + txFee(t);
      a.nonce++;
      if (t.type === 0) this.keys.add(from);
      this.account(toHex(t.to)).balance += t.amount;
      fees += txFee(t);
    }
    this.account(toHex(block.header.miner)).balance += blockSubsidy(this.params, block.header.height) + fees;
    const ids = new Set(block.txs.map((t) => idHexOf(t)));
    this.mempool = this.mempool.filter((t) => !ids.has(idHexOf(t)));
    this.chain.push({ block, id: toHex(blockId(block.header)) });
    this.templates.dropAll();
  }

  private versionAt(height: number): number {
    return auxEraAt(this.params, height) ? soloVersion(this.params) : 1;
  }

  // Blocks mined alone on top of the tip, holding the whole mempool.
  mine(n = 1, miner: Bytes = new Uint8Array(32)): void {
    for (let i = 0; i < n; i++) {
      const tip = this.tip().block.header;
      const txs = [...this.mempool];
      const header: BlockHeader = {
        version: this.versionAt(tip.height + 1),
        height: tip.height + 1,
        prevId: fromHex(this.tip().id),
        txRoot: merkleRoot(txs.map((t) => idOf(t))),
        timestamp: Math.max(this.nowS(), tip.timestamp + 1),
        difficulty: this.difficulty,
        miner,
        extra: new Uint8Array(32),
        nonce: BigInt(this.seq++),
      };
      this.apply({ header, txs });
    }
  }

  private template(miner: Bytes, extra: Bytes) {
    const tip = this.tip().block.header;
    const txs = [...this.mempool];
    let fees = 0n;
    for (const t of txs) fees += txFee(t);
    const height = tip.height + 1;
    const header: BlockHeader = {
      version: this.versionAt(height),
      height,
      prevId: fromHex(this.tip().id),
      txRoot: merkleRoot(txs.map((t) => idOf(t))),
      timestamp: Math.max(this.nowS(), tip.timestamp + 1),
      difficulty: this.difficulty,
      miner,
      extra,
      nonce: 0n,
    };
    const templateId = `t${this.seq++}`;
    this.templates.set(templateId, { header, txs });
    return {
      templateId,
      headerHex: toHex(serializeHeader(header)),
      height,
      difficulty: header.difficulty.toString(),
      target: targetFromDifficulty(header.difficulty).toString(),
      pow: this.params.pow,
      reward: (blockSubsidy(this.params, height) + fees).toString(),
      txCount: txs.length,
      version: header.version,
      difficultyUntil: this.difficultyUntil,
    };
  }

  private submit(body: Record<string, unknown>): { status: number; body: unknown } {
    const t = typeof body.templateId === 'string' ? this.templates.get(body.templateId) : undefined;
    if (!t) return { status: 400, body: { accepted: false, error: 'template unknown', code: 'unknown-template' } };
    const header = parseHeader(fromHex(String(body.headerHex)));
    const want = t.header;
    if (header.height !== want.height || !equal(header.prevId, want.prevId) || !equal(header.txRoot, want.txRoot) || !equal(header.miner, want.miner) || header.difficulty !== want.difficulty) {
      return { status: 400, body: { accepted: false, error: 'header does not match the template', code: 'bad-template' } };
    }
    const proof = typeof body.auxpowHex === 'string' ? fromHex(body.auxpowHex) : undefined;
    if (proof && header.version !== auxVersion(this.params)) return { status: 400, body: { accepted: false, error: 'proof with a solo version', code: 'bad-block' } };
    try {
      checkWork(this.params, header, proof);
    } catch (e) {
      if (e instanceof ConsensusError) return { status: 400, body: { accepted: false, error: e.message, code: e.code } };
      throw e;
    }
    const id = toHex(blockId(header));
    if (this.chain.some((s) => s.id === id) || this.side.has(id)) return { status: 400, body: { accepted: false, error: 'block already known', code: 'duplicate' } };
    for (const tx of t.txs) if (!this.mempool.some((m) => equal(idOf(m), idOf(tx)))) return { status: 400, body: { accepted: false, error: 'tx gone', code: 'bad-block' } };
    this.apply(proof ? { header, auxpow: proof, txs: t.txs } : { header, txs: t.txs });
    return { status: 200, body: { accepted: true, blockId: id } };
  }

  // Moves a block of the best chain off it, as a reorg would.
  orphanTip(): string {
    const s = this.chain.pop()!;
    this.side.set(s.id, s);
    this.templates.dropAll();
    return s.id;
  }

  private blockJson(s: Stored, onBestChain: boolean, full: boolean) {
    const b = s.block;
    let auxpow: Record<string, unknown> | null = null;
    if (b.auxpow) {
      const a = parseAuxPow(b.auxpow);
      const v = a.parentHeader[0] | (a.parentHeader[1] << 8) | (a.parentHeader[2] << 16) | (a.parentHeader[3] << 24);
      auxpow = {
        parentHash: toHex(sha256d(a.parentHeader).reverse()),
        parentVersion: v >>> 0,
        coinbaseBytes: a.coinbase.length,
        treeSize: 2 ** a.chainBranch.length,
        chainIndex: a.chainIndex,
        bytes: b.auxpow.length,
      };
    }
    const out: Record<string, unknown> = {
      ...headerToJson(b.header),
      size: serializeBlock(b).length,
      onBestChain,
      confirmations: onBestChain ? this.tip().block.header.height - b.header.height + 1 : 0,
      ...this.settledField(onBestChain ? b.header.height : null),
      txIds: b.txs.map((t) => idHexOf(t)),
      auxpow,
    };
    if (full) out.txs = b.txs.map((t) => txToJson(this.params, t));
    return out;
  }

  private route(method: string, url: URL, body: Record<string, unknown> | null): { status: number; body: unknown } {
    const parts = url.pathname.split('/').filter((x) => x !== '');
    const p = this.params;
    if (method === 'GET' && url.pathname === '/status') {
      const tip = this.tip();
      return {
        status: 200,
        body: {
          network: this.network ?? p.name,
          height: tip.block.header.height,
          genesisId: this.genesisOverride ?? toHex(genesisId(p)),
          tipId: tip.id,
          difficulty: tip.block.header.difficulty.toString(),
          chainWork: '0',
          peers: this.peers,
          mempoolSize: this.mempool.length,
          syncing: this.syncing,
          alarm: null,
          alarmHeight: null,
          hashrateEstimate: 1234.5,
          minFeePerByte: p.minFeePerByte.toString(),
          pruned: this.pruned,
        },
      };
    }
    if (method === 'GET' && url.pathname === '/mining/template') {
      const miner = decodeAddress(p, url.searchParams.get('miner') ?? '');
      const extra = fromHex(url.searchParams.get('extra') ?? '00'.repeat(32));
      const t: Record<string, unknown> = this.template(miner, extra);
      this.templateHook?.(t);
      return { status: 200, body: t };
    }
    if (method === 'POST' && url.pathname === '/mining/submit' && body) return this.submit(body);
    if (method === 'GET' && parts[0] === 'block' && parts.length === 2) {
      const key = parts[1];
      const full = url.searchParams.get('full') === '1';
      // As src/node/api.ts: up to 15 digits is a height, anything else an id.
      if (/^\d{1,15}$/.test(key)) {
        const s = this.chain[Number(key)];
        return s ? { status: 200, body: this.blockJson(s, true, full) } : { status: 404, body: { error: 'no block', code: 'not-found' } };
      }
      if (!/^[0-9a-fA-F]{64}$/.test(key)) return { status: 400, body: { error: 'block id must be 64 hex digits', code: 'bad-id' } };
      const s = this.chain.find((x) => x.id === key);
      if (s) return { status: 200, body: this.blockJson(s, true, full) };
      const o = this.side.get(key);
      if (o) return { status: 200, body: this.blockJson(o, false, full) };
      return { status: 404, body: { error: 'no block', code: 'not-found' } };
    }
    if (method === 'GET' && parts[0] === 'account' && parts.length === 2) {
      this.accountHook?.();
      const hash = decodeAddress(p, parts[1]);
      const a = this.account(toHex(hash));
      const pending = this.pendingFrom(toHex(hash));
      return {
        status: 200,
        body: { address: encodeAddress(p, hash), balance: a.balance.toString(), nonce: a.nonce, pendingNonce: a.nonce + pending.length, keyKnown: this.keys.has(toHex(hash)) },
      };
    }
    if (method === 'GET' && parts[0] === 'tx' && parts.length === 2) {
      // As the real node answers for a transaction below its lowest kept block.
      if (this.prunedTxs.has(parts[1])) return { status: 404, body: { error: `no transaction ${parts[1]} in the blocks this node keeps`, code: 'pruned' } };
      const m = this.mempool.find((t) => idHexOf(t) === parts[1]);
      if (m) return { status: 200, body: { tx: txToJson(p, m), height: null, confirmations: 0, ...this.settledField(null), mempool: true } };
      const c = this.findMined(parts[1]);
      if (c) return { status: 200, body: { tx: txToJson(p, c.tx), height: c.height, confirmations: this.tip().block.header.height - c.height + 1, ...this.settledField(c.height), mempool: false } };
      return { status: 404, body: { error: 'no tx', code: 'not-found' } };
    }
    if (method === 'GET' && parts[0] === 'address' && parts[2] === 'txs') {
      const hash = toHex(decodeAddress(p, parts[1]));
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : Number.MAX_SAFE_INTEGER;
      const rows: unknown[] = [];
      for (let i = this.chain.length - 1; i >= 0 && rows.length < limit; i--) {
        const b = this.chain[i].block;
        if (b.header.height >= before) continue;
        for (const t of [...b.txs].reverse()) {
          if (senderHexOf(t) === hash || toHex(t.to) === hash) rows.push({ txid: idHexOf(t), height: b.header.height, tx: txToJson(p, t) });
        }
      }
      return { status: 200, body: { address: encodeAddress(p, fromHex(hash)), txs: rows.slice(0, limit) } };
    }
    if (method === 'POST' && url.pathname === '/tx' && body) {
      const r = this.addTx(parseTx(fromHex(String(body.hex))));
      return r.ok ? { status: 200, body: { txid: r.id } } : { status: 400, body: { error: r.message, code: r.code } };
    }
    return { status: 404, body: { error: 'no route', code: 'not-found' } };
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => this.answer(req, res, chunks));
  }

  private answer(req: IncomingMessage, res: ServerResponse, chunks: Buffer[]): void {
    {
      if (!(req as { delayed?: boolean }).delayed) this.requests.push(`${req.method} ${req.url}`);
      if (!this.up) {
        req.socket.destroy();
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      this.seen.push(`${req.method} ${url.pathname}`);
      if (this.seen.length > 100_000) this.seen.splice(0, 50_000);
      // A forced answer for every request whose method and path start with a key, as "GET /tx/".
      for (const [prefix, ans] of this.failPaths) {
        if (`${req.method} ${url.pathname}`.startsWith(prefix)) {
          res.writeHead(ans.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(ans.body));
          return;
        }
      }
      if (req.method === 'GET' && url.pathname === '/events') {
        if (!this.events) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'no stream slot', code: 'too-many-streams' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': connected\n\n');
        this.streams.add(res);
        res.on('close', () => this.streams.delete(res));
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      const wait = req.method === 'POST' && url.pathname === '/tx' ? this.txDelayMs : req.method === 'GET' && url.pathname.startsWith('/account/') ? this.accountDelayMs : 0;
      if (wait > 0 && !(req as { delayed?: boolean }).delayed) {
        (req as { delayed?: boolean }).delayed = true;
        setTimeout(() => this.answer(req, res, chunks), wait).unref();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/tx' && body) {
        this.txPosts.push(String(body.hex));
        const fault = this.txFaults.shift();
        if (fault === 'drop-before') {
          req.socket.destroy();
          return;
        }
        if (fault === 'refuse') {
          const out = JSON.stringify({ error: this.refuseText, code: this.refuseCode });
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(out);
          return;
        }
        if (fault === 'hang') {
          // No answer for 30 s. Taken by nobody.
          setTimeout(() => res.destroy(), 30_000).unref();
          return;
        }
        if (fault === 'drop-after') {
          this.route('POST', url, body);
          req.socket.destroy();
          return;
        }
      }
      if (req.method === 'POST' && url.pathname === '/mining/submit' && body) {
        this.submits.push(body as { templateId: string; headerHex: string; auxpowHex?: string });
      }
      let out: { status: number; body: unknown };
      try {
        out = this.route(req.method ?? 'GET', url, body);
        // The node took the block, and its answer is lost on the way back.
        if (req.method === 'POST' && url.pathname === '/mining/submit' && this.submitAnswer) out = this.submitAnswer;
      } catch (e) {
        out = { status: 400, body: { error: (e as Error).message, code: e instanceof ConsensusError ? e.code : 'bad-request' } };
      }
      const text2 = JSON.stringify(out.body);
      const send = () => {
        res.writeHead(out.status, { 'content-type': 'application/json' });
        res.end(text2);
      };
      if (this.statusDelayMs > 0 && url.pathname === '/status') setTimeout(send, this.statusDelayMs);
      else if (this.txAnswerDelayMs > 0 && url.pathname === '/tx' && req.method === 'POST') setTimeout(send, this.txAnswerDelayMs);
      else if (this.txAnswerGate && url.pathname === '/tx' && req.method === 'POST') void this.txAnswerGate.then(send);
      else send();
    }
  }

  start(): Promise<void> {
    this.server = createServer((req, res) => this.handle(req, res));
    this.server.on('connection', (s) => {
      this.connections++;
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
  }

  // What a restart of the real node does to the bridge's view: every template is gone and every
  // event stream ends. The chain and mempool stay, as the real node reloads them from disk.
  restart(): void {
    this.templates.dropAll();
    for (const r of this.streams) r.destroy();
    this.streams.clear();
  }

  openStreams(): number {
    return this.streams.size;
  }

  stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  isAux(id: string): boolean {
    const s = this.chain.find((x) => x.id === id);
    return s !== undefined && isAuxVersion(s.block.header.version);
  }
}

// The node's templates. The real node loses them all only on a new tip, which the bridge sees in
// /status, or on a restart. So a test that clears them from outside gets a restart: the event
// streams end too. A new tip in this fake drops them with dropAll and ends no stream.
export class Templates extends Map<string, { header: BlockHeader; txs: Tx[] }> {
  private readonly lost: () => void;
  constructor(lost: () => void) {
    super();
    this.lost = lost;
  }
  dropAll(): void {
    super.clear();
  }
  override clear(): void {
    this.lost();
  }
}
