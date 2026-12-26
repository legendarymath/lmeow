// A scriptable stand in for a node's HTTP API (spec section 7), used by the
// monitor tests. Shapes follow src/node/api.ts.
import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { encodeAddress, genesisId, minedSupplyAt, maxSupply, toHex } from '../../core/index.ts';
import type { Params } from '../../core/index.ts';

export interface FakeBlock {
  id: string;
  height: number;
  prevId: string;
  timestamp: number;
  difficulty: string;
  miner: string;
  txs: Record<string, unknown>[];
  // Left out, these are 1, 176 and null as before merged mining. Tests may set any value, hostile ones too.
  version?: unknown;
  size?: unknown;
  auxpow?: unknown;
}

export const T0 = 1_800_000_000;

export function randHex(n = 32): string {
  return randomBytes(n).toString('hex');
}

export function makeBlock(prev: FakeBlock | undefined, timestamp: number, txs: Record<string, unknown>[] = []): FakeBlock {
  return {
    id: randHex(),
    height: prev ? prev.height + 1 : 0,
    prevId: prev ? prev.id : '0'.repeat(64),
    timestamp,
    difficulty: '20000',
    miner: randHex(),
    txs,
  };
}

export class FakeNode {
  readonly params: Params;
  blocks: FakeBlock[] = [];
  checkpointHeight: number | null = null;
  alarm: string | null = null;
  // The checker part of the status, absent unless a test sets it.
  checker: Record<string, unknown> | null = null;
  hashrate = 1000;
  released = 0n;
  minedOffset = 0n;
  reserveOffset = 0n;
  down = false;
  // A node from before merged mining: its blocks carry no auxpow field at all.
  oldShape = false;
  // A far node behind its doorway: it answers status, blocks, checkpoints and events, and 404 for the rest.
  limited = false;
  accounts = new Map<string, { balance: bigint; nonce: number; keyKnown?: boolean }>();
  url = '';
  // Every request path the explorer or the watcher sent, for counting node requests.
  requests: string[] = [];
  private server: Server | null = null;
  private streams = new Set<ServerResponse>();

  constructor(params: Params) {
    this.params = params;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      if (this.down) {
        req.socket.destroy();
        return;
      }
      this.requests.push(req.url ?? '/');
      this.route(req.url ?? '/', res);
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const s of this.streams) s.destroy();
    this.server?.closeAllConnections();
    await new Promise<void>((r) => this.server?.close(() => r()));
  }

  tip(): FakeBlock {
    return this.blocks[this.blocks.length - 1];
  }

  height(): number {
    return this.blocks.length - 1;
  }

  emit(event: string, data: unknown): void {
    for (const s of this.streams) s.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  streamCount(): number {
    return this.streams.size;
  }

  status(): Record<string, unknown> {
    const tip = this.tip();
    const mined = minedSupplyAt(this.params, tip.height) + this.minedOffset;
    return {
      network: this.params.name,
      height: tip.height,
      tipId: tip.id,
      difficulty: tip.difficulty,
      chainWork: '0',
      peers: 1,
      mempoolSize: 0,
      syncing: false,
      alarm: this.alarm,
      ...(this.checker ? { checker: this.checker } : {}),
      lastCheckpoint: this.checkpointHeight === null ? null : { height: this.checkpointHeight, blockId: this.blocks[this.checkpointHeight].id },
      supply: {
        mined: mined.toString(),
        reserveRemaining: (this.params.premine - this.released + this.reserveOffset).toString(),
        released: this.released.toString(),
        max: maxSupply(this.params).toString(),
      },
      hashrateEstimate: this.hashrate,
      backupSwitchHeight: this.params.backupSwitchHeight,
      genesisId: toHex(genesisId(this.params)),
    };
  }

  private route(rawUrl: string, res: ServerResponse): void {
    const url = new URL(rawUrl, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/status') return json(200, this.status());
    if (url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': connected\n\n');
      this.streams.add(res);
      res.on('close', () => this.streams.delete(res));
      return;
    }
    if (this.limited && !(parts[0] === 'block' && parts.length === 2) && url.pathname !== '/checkpoints/latest') {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<html><body>404 Not Found</body></html>');
      return;
    }
    if (parts[0] === 'block' && parts.length === 2) {
      const key = parts[1];
      const b = /^\d+$/.test(key) ? this.blocks[Number(key)] : this.blocks.find((x) => x.id === key);
      if (!b) return json(404, { error: `no block ${key}`, code: 'not-found' });
      const out: Record<string, unknown> = {
        id: b.id,
        version: b.version === undefined ? 1 : b.version,
        height: b.height,
        prevId: b.prevId,
        txRoot: '0'.repeat(64),
        timestamp: b.timestamp,
        difficulty: b.difficulty,
        miner: b.miner,
        extra: '0'.repeat(64),
        nonce: '0',
        size: b.size === undefined ? 176 : b.size,
        ...(this.oldShape ? {} : { auxpow: b.auxpow === undefined ? null : b.auxpow }),
        onBestChain: true,
        confirmations: this.height() - b.height + 1,
        txIds: b.txs.map((t) => t.id),
      };
      if (url.searchParams.get('full') === '1') out.txs = b.txs;
      return json(200, out);
    }
    if (parts[0] === 'tx' && parts.length === 2) {
      for (const b of this.blocks) {
        const tx = b.txs.find((t) => t.id === parts[1]);
        if (tx) return json(200, { tx, height: b.height, confirmations: this.height() - b.height + 1, mempool: false });
      }
      return json(404, { error: 'no transaction', code: 'not-found' });
    }
    if (parts[0] === 'account' && parts.length === 2) {
      const a = this.accounts.get(parts[1]) ?? { balance: 0n, nonce: 0, keyKnown: false };
      return json(200, { address: parts[1], balance: a.balance.toString(), nonce: a.nonce, pendingNonce: a.nonce, keyKnown: a.keyKnown ?? false });
    }
    if (parts[0] === 'address' && parts[2] === 'txs') {
      const rows: unknown[] = [];
      for (const b of [...this.blocks].reverse()) {
        for (const tx of b.txs) if (tx.from === parts[1] || tx.to === parts[1]) rows.push({ txid: tx.id, height: b.height, tx });
      }
      return json(200, { address: parts[1], txs: rows });
    }
    json(404, { error: 'unknown route', code: 'not-found' });
  }
}

export function fakeAddress(params: Params): string {
  return encodeAddress(params, randomBytes(32));
}

// Four blocks with fixed ids, miners and transactions. testing/v1Pages.golden.json holds the
// explorer's pages for them as the explorer rendered them before merged mining.
export function fixedChain(params: Params): FakeBlock[] {
  const hex = (c: string) => c.repeat(64);
  const addr = (c: number) => encodeAddress(params, new Uint8Array(32).fill(c));
  const transfer = { id: hex('a'), version: 1, type: 0, nonce: 0, from: addr(1), to: addr(2), amount: '100000000', fee: '1000000', memo: '' };
  const release = { id: hex('b'), version: 1, type: 1, nonce: 0, from: addr(3), to: addr(1), amount: '5000000000', fee: '0', burnId: hex('c'), burnTickets: '100000000' };
  const ids = ['c0', 'd0', 'e0', 'f0'].map((c) => c.repeat(32));
  return ids.map((id, i) => ({
    id,
    height: i,
    prevId: i === 0 ? '0'.repeat(64) : ids[i - 1],
    timestamp: T0 + 60 * i,
    difficulty: '20000',
    miner: hex(String.fromCharCode(0x35 + i)),
    txs: i === 3 ? [release, transfer] : [],
  }));
}
