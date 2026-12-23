// Test double for the node HTTP API: just enough of spec section 7 for the pool.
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
} from '../core/index.ts';
import type { BackupTransferTx, BlockHeader, KnownKeyTransferTx, Params, TransferTx } from '../core/index.ts';

type Payment = TransferTx | KnownKeyTransferTx | BackupTransferTx;

export type TxFault = 'ok' | 'drop-after-apply' | 'refuse';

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
  private server!: Server;
  private tplSeq = 0;

  constructor(params: Params, difficulty: bigint) {
    this.params = params;
    this.difficulty = difficulty;
    this.ids.push(toHex(tagged('fake-genesis', utf8(params.magic))));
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
      this.ids.push(toHex(sha3(utf8(`fake-block-${this.ids.length}-${Math.random()}`))));
      this.mineMempool();
    }
  }

  // Replaces the block at height and everything above it with other blocks.
  reorgFrom(height: number): void {
    const n = this.ids.length - height;
    this.ids.length = height;
    for (let i = 0; i < n; i++) this.ids.push(toHex(sha3(utf8(`fork-${this.ids.length}-${Math.random()}`))));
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
      res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    let body: any = {};
    if (req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      body = JSON.parse(raw);
    }
    try {
      if (url.pathname === '/status') {
        return send(200, {
          height: this.height,
          tipId: this.ids[this.height],
          difficulty: this.difficulty.toString(),
          backupSwitchHeight: this.params.backupSwitchHeight,
          genesisId: toHex(genesisId(this.params)),
        });
      }
      if (url.pathname === '/mining/template') {
        const header: BlockHeader = {
          version: 1,
          height: this.height + 1,
          prevId: fromHex(this.ids[this.height]),
          txRoot: new Uint8Array(32),
          timestamp: Math.floor(Date.now() / 1000) - 5,
          difficulty: this.difficulty,
          miner: decodeAddress(this.params, url.searchParams.get('miner') ?? ''),
          extra: new Uint8Array(32),
          nonce: 0n,
        };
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
        });
      }
      if (url.pathname === '/mining/submit') {
        this.submitted.push(body);
        const t = this.templates.get(body.templateId);
        const h = parseHeader(fromHex(body.headerHex));
        if (!t || h.height !== this.height + 1) return send(400, { accepted: false, error: 'stale template', code: 'stale' });
        if (!powMeetsTarget(powHash(this.params, h), h.difficulty)) return send(400, { accepted: false, error: 'high hash', code: 'bad-pow' });
        const id = toHex(blockId(h));
        this.ids.push(id);
        this.acct(toHex(h.miner)).balance += this.reward;
        this.mineMempool();
        return send(200, { accepted: true, blockId: id });
      }
      if (parts[0] === 'block' && parts.length === 2) {
        const h = Number(parts[1]);
        if (!(h <= this.height)) return send(404, { error: 'no block', code: 'not-found' });
        return send(200, { id: this.ids[h], height: h, confirmations: this.height - h + 1 });
      }
      if (parts[0] === 'account' && parts.length === 2) {
        const hex = toHex(decodeAddress(this.params, parts[1]));
        const a = this.acct(hex);
        const mine = this.pending.filter((t) => toHex(txSender(t)) === hex).length;
        return send(200, { address: parts[1], balance: a.balance.toString(), nonce: a.nonce, pendingNonce: a.nonce + mine, keyKnown: this.keys.has(hex) });
      }
      if (parts[0] === 'tx' && parts.length === 2 && req.method === 'GET') {
        const m = this.mined.get(parts[1]);
        if (m) return send(200, { height: m.height, confirmations: this.height - m.height + 1, mempool: false });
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
