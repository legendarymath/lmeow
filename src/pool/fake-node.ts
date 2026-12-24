// Test double for the node HTTP API: just enough of spec section 7 for the pool.
// With the option rule it keeps real headers. Its templates then carry core's version, required
// difficulty and difficultyStepEnd, and it judges a submitted header with core's validateHeader.
import { createServer } from 'node:http';
import type { Server, IncomingMessage, ServerResponse } from 'node:http';
import {
  txSender,
  blockId,
  decodeAddress,
  fromHex,
  parseHeader,
  parseTx,
  powHash,
  powMeetsTarget,
  serializeHeader,
  sha3,
  tagged,
  toHex,
  txId,
  utf8,
  verifyTxSignature,
  minFeeForTx,
  checkTxEra,
  genesisId,
  auxEraAt,
  difficultyStepEnd,
  medianTimePast,
  requiredDifficulty,
  soloVersion,
  validateHeader,
  ConsensusError,
} from '../core/index.ts';
import type { BackupTransferTx, BlockHeader, KnownKeyTransferTx, Params, TransferTx } from '../core/index.ts';

type Payment = TransferTx | KnownKeyTransferTx | BackupTransferTx;

export type TxFault = 'ok' | 'drop-after-apply' | 'refuse';

export interface FakeNodeOptions {
  // The node's own clock in milliseconds. Template stamps and the future limit read it.
  clock?: () => number;
  // Keep real headers and judge by core's rules. startTime is the genesis stamp in seconds.
  rule?: { startTime: number };
  // Answer templates as a node from before the guard: no difficultyUntil field at all.
  noDifficultyUntil?: boolean;
}

export interface Verdict {
  height: number;
  timestamp: number;
  difficulty: bigint;
  version: number;
  code: string;
}

interface Acct {
  balance: bigint;
  nonce: number;
}

export class FakeNode {
  readonly params: Params;
  difficulty: bigint;
  reward = 9_999n * 100_000_000n + 7n;
  ids: string[] = [];
  accounts = new Map<string, Acct>();
  pending: Payment[] = [];
  mined = new Map<string, { tx: Payment; height: number }>();
  received: Payment[] = [];
  // The key registry of spec section 4: stored by the first mined type 0 from an address.
  keys = new Map<string, Uint8Array>();
  submitted: { templateId: string; headerHex: string }[] = [];
  txFaults: TxFault[] = [];
  templates = new Map<string, BlockHeader>();
  // Every request in arrival order: method, path with query, body.
  requests: string[] = [];
  // In rule mode, one entry per submitted header: 'accepted' or the refusal code.
  verdicts: Verdict[] = [];
  // In rule mode, every block of the chain, genesis first. ids[h] is the id of headers[h].
  headers: BlockHeader[] = [];
  // Rule mode only. Rewrites difficultyUntil in template answers, the way a broken node could send it.
  untilRewrite: ((until: number | null, stamp: number) => unknown) | null = null;
  // Rule mode only. Runs before a template is built, so a test can move the tip between two calls of the pool.
  beforeTemplate: (() => void) | null = null;
  // Rule mode only. Rewrites the version of template headers, as a node on another release would build them.
  versionRewrite: ((height: number, version: number) => number) | null = null;
  // Answers a lookup of a mined transaction as a pruning node does when it no longer keeps it.
  prunedTx = false;
  // Round 9 tests: a delay in ms before the answer to a path, or null for none.
  answerDelay: ((path: string) => number) | null = null;
  // Round 9 tests: true for a path the node answers 503 to, as while it restarts.
  down: ((path: string) => boolean) | null = null;
  // True for a path the node answers 503 busy to, with the words of api.ts, while too many long requests run.
  busy: ((path: string) => boolean) | null = null;
  // Round 10c tests, one entry per POST /mining/submit: 'reset' closes the connection before the
  // body is read (the block never arrives), 'lose-answer' takes the block and closes the connection
  // instead of answering, 'ok' answers as usual.
  connLog: string[] = [];
  reset: ((path: string) => boolean) | null = null;
  // Outside rule mode. Changes the header of the next templates, as a node with other transfers or another tip.
  headerRewrite: ((h: BlockHeader) => BlockHeader) | null = null;
  // Outside rule mode. The id a good submit is answered with, in place of the block's own.
  nameBlock: string | null = null;
  readonly bornAt = Date.now();
  submitFaults: ('ok' | 'reset' | 'lose-answer' | 'bad-block')[] = [];
  // What /status says in pruned. The real node says true while it prunes or has pruned. undefined: not sent.
  pruning: boolean | undefined = false;
  // The settled field of /block and /tx, as nodes from node round 6 send it. The default is the
  // rule below the switch, 11 confirmations or more. Null answers as an older node, with no field.
  settledRule: ((height: number, confirmations: number) => boolean) | null = (_h, c) => c >= 11;
  readonly clock: () => number;
  readonly rule: boolean;
  private readonly noDifficultyUntil: boolean;
  private server!: Server;
  private tplSeq = 0;
  // Makes block ids unique without randomness, so two fake nodes fed the same calls answer alike.
  private idSeq = 0;

  constructor(params: Params, difficulty: bigint, opts: FakeNodeOptions = {}) {
    this.params = params;
    this.difficulty = difficulty;
    this.clock = opts.clock ?? Date.now;
    this.rule = opts.rule !== undefined;
    this.noDifficultyUntil = opts.noDifficultyUntil ?? false;
    if (opts.rule) {
      const genesis: BlockHeader = {
        version: auxEraAt(params, 0) ? soloVersion(params) : 1,
        height: 0,
        prevId: new Uint8Array(32),
        txRoot: new Uint8Array(32),
        timestamp: opts.rule.startTime,
        difficulty,
        miner: new Uint8Array(32),
        extra: new Uint8Array(32),
        nonce: 0n,
      };
      this.headers.push(genesis);
      this.ids.push(toHex(blockId(genesis)));
    } else {
      this.ids.push(toHex(tagged('fake-genesis', utf8(params.magic))));
    }
  }

  private get clockS(): number {
    return Math.floor(this.clock() / 1000);
  }

  // A header for the next height as the real node builds it: its clock, at least median time past + 1.
  nextHeader(miner: Uint8Array, extra: Uint8Array): BlockHeader {
    const height = this.height + 1;
    const timestamp = Math.max(this.clockS, medianTimePast(this.params, this.headers) + 1);
    return {
      version: auxEraAt(this.params, height) ? soloVersion(this.params) : 1,
      height,
      prevId: fromHex(this.ids[this.height]),
      txRoot: new Uint8Array(32),
      timestamp,
      difficulty: requiredDifficulty(this.params, this.headers, height, timestamp),
      miner,
      extra,
      nonce: 0n,
    };
  }

  // The border of a template header in rule mode.
  untilOf(header: BlockHeader): number | null {
    return difficultyStepEnd(this.params, this.headers, header.height, header.timestamp);
  }

  get url(): string {
    const a = this.server.address();
    return `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
  }

  get height(): number {
    return this.ids.length - 1;
  }

  acct(hashHex: string): Acct {
    let a = this.accounts.get(hashHex);
    if (!a) this.accounts.set(hashHex, (a = { balance: 0n, nonce: 0 }));
    return a;
  }

  fund(address: string, amount: bigint): void {
    this.acct(toHex(decodeAddress(this.params, address))).balance += amount;
  }

  balanceOf(address: string): bigint {
    return this.acct(toHex(decodeAddress(this.params, address))).balance;
  }

  // Adds n blocks made by someone else. The first one includes the mempool.
  advance(n = 1): void {
    for (let i = 0; i < n; i++) {
      if (this.rule) {
        const h = this.nextHeader(new Uint8Array(32), new Uint8Array(32));
        this.headers.push(h);
        this.ids.push(toHex(blockId(h)));
      } else {
        this.ids.push(toHex(sha3(utf8(`fake-block-${this.ids.length}-${++this.idSeq}`))));
      }
      this.mineMempool();
    }
  }

  // Replaces the block at height and everything above it with other blocks.
  reorgFrom(height: number): void {
    if (this.rule) throw new Error('reorgFrom is not built for rule mode');
    const n = this.ids.length - height;
    this.ids.length = height;
    for (let i = 0; i < n; i++) this.ids.push(toHex(sha3(utf8(`fork-${this.ids.length}-${++this.idSeq}`))));
  }

  private mineMempool(): void {
    for (const tx of this.pending) {
      const fromHex32 = toHex(txSender(tx));
      if (tx.type === 0 && !this.keys.has(fromHex32)) this.keys.set(fromHex32, tx.fromPubKey);
      const from = this.acct(fromHex32);
      from.balance -= tx.amount + tx.fee;
      from.nonce++;
      this.acct(toHex(tx.to)).balance += tx.amount;
      this.mined.set(toHex(txId(tx)), { tx, height: this.height });
    }
    this.pending = [];
  }

  start(): Promise<void> {
    this.server = createServer((req, res) => void this.route(req, res));
    // Round 10d: a keep-alive limit far above any signing time (a type 3 signature holds the one
    // thread for seconds, and the pool and this node share it in a test). The closed connection
    // itself is pinned on purpose by txFaults 'refuse' and reset (round 10c item 0 and fetch failed).
    this.server.keepAliveTimeout = 120_000;
    // Round 10c: every connection open and close with a time, for the diagnostics of failed tests.
    let conn = 0;
    this.server.on('connection', (sock) => {
      const n = ++conn;
      (sock as any).lmeowConn = n;
      this.connLog.push(`${Date.now() - this.bornAt} open ${n}`);
      sock.on('close', () => this.connLog.push(`${Date.now() - this.bornAt} close ${n}`));
    });
    return new Promise((r) => this.server.listen(0, '127.0.0.1', () => r()));
  }

  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((r) => this.server.close(() => r()));
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const parts = url.pathname.split('/').filter(Boolean);
    const send = (code: number, body: unknown): void => {
      const write = () => {
        try {
          res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
        } catch {
          // the caller gave up on the answer
        }
      };
      // Round 9 tests: the node acts at once and its answer comes this many ms later.
      const delay = this.answerDelay?.(url.pathname) ?? 0;
      if (delay > 0) setTimeout(write, delay);
      else write();
    };
    // Round 9 tests: a node that is restarting answers 503.
    // Round 10c tests: the connection is closed under a request to this path, the pool sees "fetch failed".
    if (this.reset?.(url.pathname)) {
      this.connLog.push(`${Date.now() - this.bornAt} reset ${req.method} ${url.pathname}`);
      req.socket.destroy();
      return;
    }
    if (this.down?.(url.pathname)) return send(503, { error: 'starting', code: 'starting' });
    if (this.busy?.(url.pathname)) {
      this.requests.push(`${req.method} ${req.url} BUSY`);
      return send(503, { error: 'this node has too many long requests now, try again in a moment', code: 'busy' });
    }
    const submitFault = url.pathname === '/mining/submit' && req.method === 'POST' ? (this.submitFaults.shift() ?? 'ok') : 'ok';
    if (submitFault === 'bad-block') return send(400, { accepted: false, error: 'block is bad', code: 'bad-block' });
    if (submitFault === 'reset') {
      this.requests.push('POST /mining/submit RESET');
      req.socket.destroy();
      return;
    }
    let body: any = {};
    if (req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      body = JSON.parse(raw);
    }
    this.requests.push(`${req.method} ${req.url} ${req.method === 'POST' ? JSON.stringify(body) : ''}`);
    this.connLog.push(`${Date.now() - this.bornAt} req on ${(req.socket as any).lmeowConn} ${req.method} ${req.url} ${req.method === 'POST' ? JSON.stringify(body).slice(0, 40) : ''}`);
    if (this.connLog.length > 4000) this.connLog.splice(0, 1000);
    try {
      if (url.pathname === '/status') {
        return send(200, {
          height: this.height,
          tipId: this.ids[this.height],
          difficulty: this.difficulty.toString(),
          backupSwitchHeight: this.params.backupSwitchHeight,
          genesisId: toHex(genesisId(this.params)),
          ...(this.pruning === undefined ? {} : { pruned: this.pruning }),
        });
      }
      if (url.pathname === '/mining/template' && this.rule) {
        this.beforeTemplate?.();
        const extraText = url.searchParams.get('extra');
        const header = this.nextHeader(decodeAddress(this.params, url.searchParams.get('miner') ?? ''), extraText ? fromHex(extraText) : new Uint8Array(32));
        if (this.versionRewrite) header.version = this.versionRewrite(header.height, header.version);
        const templateId = `t${++this.tplSeq}`;
        this.templates.set(templateId, header);
        return send(200, {
          templateId,
          headerHex: toHex(serializeHeader(header)),
          height: header.height,
          difficulty: header.difficulty.toString(),
          target: '0',
          pow: 'sha3',
          reward: this.reward.toString(),
          txCount: 0,
          version: header.version,
          ...(this.noDifficultyUntil ? {} : { difficultyUntil: this.untilRewrite ? this.untilRewrite(this.untilOf(header), header.timestamp) : this.untilOf(header) }),
        });
      }
      if (url.pathname === '/mining/submit' && this.rule) {
        this.submitted.push(body);
        const h = parseHeader(fromHex(body.headerHex));
        const verdict = (code: string): Verdict => ({ height: h.height, timestamp: h.timestamp, difficulty: h.difficulty, version: h.version, code });
        if (!this.templates.has(body.templateId)) {
          this.verdicts.push(verdict('unknown-template'));
          return send(400, { accepted: false, error: 'unknown template', code: 'unknown-template' });
        }
        try {
          validateHeader(this.params, h, { prevHeaders: this.headers, now: this.clockS });
        } catch (e) {
          if (!(e instanceof ConsensusError)) throw e;
          this.verdicts.push(verdict(e.code));
          return send(400, { accepted: false, error: e.message, code: e.code });
        }
        this.verdicts.push(verdict('accepted'));
        this.headers.push(h);
        const id = toHex(blockId(h));
        this.ids.push(id);
        this.acct(toHex(h.miner)).balance += this.reward;
        this.mineMempool();
        return send(200, { accepted: true, blockId: id });
      }
      if (url.pathname === '/mining/template') {
        let header: BlockHeader = {
          version: 1,
          height: this.height + 1,
          prevId: fromHex(this.ids[this.height]),
          txRoot: new Uint8Array(32),
          timestamp: this.clockS - 5,
          difficulty: this.difficulty,
          miner: decodeAddress(this.params, url.searchParams.get('miner') ?? ''),
          extra: new Uint8Array(32),
          nonce: 0n,
        };
        if (this.headerRewrite) header = this.headerRewrite(header);
        const templateId = `t${++this.tplSeq}`;
        this.templates.set(templateId, header);
        return send(200, {
          templateId,
          headerHex: toHex(serializeHeader(header)),
          height: header.height,
          difficulty: this.difficulty.toString(),
          target: '0',
          pow: 'sha3',
          reward: this.reward.toString(),
          txCount: 0,
          ...(this.noDifficultyUntil ? {} : { version: header.version, difficultyUntil: null }),
        });
      }
      if (url.pathname === '/mining/submit') {
        this.submitted.push(body);
        const t = this.templates.get(body.templateId);
        const h = parseHeader(fromHex(body.headerHex));
        // As the real node: a template it does not hold (made before a restart) is unknown-template.
        // As the real node: a block it already holds is duplicate (api.ts acceptError, status known).
        if (this.ids.includes(toHex(blockId(h)))) return send(400, { accepted: false, error: 'block already known', code: 'duplicate' });
        if (!t) return send(400, { accepted: false, error: 'template unknown', code: 'unknown-template' });
        if (h.height !== this.height + 1) return send(400, { accepted: false, error: 'stale template', code: 'stale' });
        if (!powMeetsTarget(powHash(this.params, h), h.difficulty)) return send(400, { accepted: false, error: 'high hash', code: 'bad-pow' });
        const id = toHex(blockId(h));
        this.ids.push(id);
        this.acct(toHex(h.miner)).balance += this.reward;
        this.mineMempool();
        if (submitFault === 'lose-answer') {
          req.socket.destroy();
          return;
        }
        return send(200, { accepted: true, blockId: this.nameBlock ?? id });
      }
      if (parts[0] === 'block' && parts.length === 2) {
        const h = Number(parts[1]);
        if (!(h <= this.height)) return send(404, { error: 'no block', code: 'not-found' });
        const confirmations = this.height - h + 1;
        return send(200, { id: this.ids[h], height: h, confirmations, ...(this.settledRule ? { settled: this.settledRule(h, confirmations) } : {}) });
      }
      if (parts[0] === 'account' && parts.length === 2) {
        const hex = toHex(decodeAddress(this.params, parts[1]));
        const a = this.acct(hex);
        const mine = this.pending.filter((t) => toHex(txSender(t)) === hex).length;
        return send(200, { address: parts[1], balance: a.balance.toString(), nonce: a.nonce, pendingNonce: a.nonce + mine, keyKnown: this.keys.has(hex) });
      }
      if (parts[0] === 'tx' && parts.length === 2 && req.method === 'GET') {
        const m = this.mined.get(parts[1]);
        if (m && this.prunedTx) return send(404, { error: 'pruned', code: 'pruned' });
        if (m) {
          const confirmations = this.height - m.height + 1;
          return send(200, { height: m.height, confirmations, mempool: false, ...(this.settledRule ? { settled: this.settledRule(m.height, confirmations) } : {}) });
        }
        if (this.pending.some((t) => toHex(txId(t)) === parts[1])) return send(200, { height: null, confirmations: 0, mempool: true });
        return send(404, { error: 'no tx', code: 'not-found' });
      }
      if (url.pathname === '/tx' && req.method === 'POST') {
        const fault = this.txFaults.shift() ?? 'ok';
        if (fault === 'refuse') {
          req.socket.destroy();
          return;
        }
        const tx = parseTx(fromHex(body.hex)) as Payment;
        const id = toHex(txId(tx));
        if (this.mined.has(id) || this.pending.some((t) => toHex(txId(t)) === id)) return send(200, { txid: id });
        if (tx.type !== 0 && tx.type !== 2 && tx.type !== 3) return send(400, { error: 'not a transfer', code: 'bad-tx' });
        // The mempool judges a transaction by the era of the next block.
        try {
          checkTxEra(this.params, tx, this.height + 1);
        } catch (e) {
          return send(400, { error: (e as Error).message, code: 'wrong-era' });
        }
        const fromHex32 = toHex(txSender(tx));
        const mine = this.pending.filter((t) => toHex(txSender(t)) === fromHex32);
        if (tx.type === 2) {
          const pendingKey = mine.find((t) => t.type === 0 && t.nonce < tx.nonce) as TransferTx | undefined;
          const key = this.keys.get(fromHex32) ?? pendingKey?.fromPubKey;
          if (!key) return send(400, { error: 'sender key not stored', code: 'unknown-key' });
          if (!verifyTxSignature(this.params, tx, key)) return send(400, { error: 'bad signature', code: 'bad-signature' });
        } else if (!verifyTxSignature(this.params, tx)) return send(400, { error: 'bad signature', code: 'bad-signature' });
        if (tx.fee < minFeeForTx(this.params, tx)) return send(400, { error: 'fee below policy minimum', code: 'fee-too-low' });
        const from = this.acct(fromHex32);
        if (tx.nonce !== from.nonce + mine.length) return send(400, { error: `nonce ${tx.nonce}, expected ${from.nonce + mine.length}`, code: 'bad-nonce' });
        const spent = mine.reduce((a, t) => a + t.amount + t.fee, 0n);
        if (from.balance - spent < tx.amount + tx.fee) return send(400, { error: 'balance too low', code: 'insufficient-funds' });
        this.pending.push(tx);
        this.received.push(tx);
        if (fault === 'drop-after-apply') {
          req.socket.destroy();
          return;
        }
        return send(200, { txid: id });
      }
      send(404, { error: 'not found', code: 'not-found' });
    } catch (e) {
      send(400, { error: (e as Error).message, code: 'bad-request' });
    }
  }
}
