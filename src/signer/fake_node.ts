// A scriptable stand in for the node's HTTP API, used by the signer tests.
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { blockId, fromHex, genesisBlock, genesisId, headerToJson, parseCert, parseCheckpoint, serializeCheckpoint, toHex, verifyCheckpoint } from '../core/index.ts';
import type { BlockHeader, Checkpoint, CheckpointKeyCert, Params } from '../core/index.ts';

export interface FakeCheckpoint {
  height: number;
  blockId: string;
  keySerial: number;
  hex: string;
  valid: boolean;
}

export class FakeNode {
  readonly params: Params;
  chain: BlockHeader[];
  private byId = new Map<string, BlockHeader>();
  private server: Server;
  url = '';
  cert: CheckpointKeyCert | null = null;
  checkpoints: FakeCheckpoint[] = [];
  certPosts = 0;
  private forks = 0;

  constructor(params: Params) {
    this.params = params;
    const g = genesisBlock(params).header;
    this.chain = [g];
    this.byId.set(toHex(blockId(g)), g);
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const [status, json] = this.handle(req.method ?? 'GET', req.url ?? '/', body);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  get height(): number {
    return this.chain.length - 1;
  }

  private makeChild(prev: BlockHeader): BlockHeader {
    const extra = new Uint8Array(32);
    extra[0] = this.forks;
    const h: BlockHeader = {
      version: 1,
      height: prev.height + 1,
      prevId: blockId(prev),
      txRoot: new Uint8Array(32),
      timestamp: prev.timestamp + this.params.targetBlockTime,
      difficulty: this.params.genesisDifficulty,
      miner: new Uint8Array(32),
      extra,
      nonce: 0n,
    };
    this.byId.set(toHex(blockId(h)), h);
    return h;
  }

  grow(n: number): void {
    for (let i = 0; i < n; i++) this.chain.push(this.makeChild(this.chain[this.chain.length - 1]));
  }

  // Replaces every block from `height` up with a different branch of the same length.
  forkAt(height: number): void {
    const len = this.chain.length;
    this.forks++;
    this.chain.length = height;
    this.grow(len - height);
  }

  idAt(height: number): string {
    return toHex(blockId(this.chain[height]));
  }

  // Stores a checkpoint as if it came from elsewhere, for example an earlier
  // signer or a peer. It is held without a signature check.
  hold(cp: Checkpoint): void {
    this.checkpoints.push({ height: cp.height, blockId: toHex(cp.blockId), keySerial: cp.keySerial, hex: toHex(serializeCheckpoint(cp)), valid: true });
  }

  // The valid checkpoint with the greatest height. The last one stored wins a tie.
  latest(): FakeCheckpoint | undefined {
    let top: FakeCheckpoint | undefined;
    for (const c of this.checkpoints) if (c.valid && (!top || c.height >= top.height)) top = c;
    return top;
  }

  private handle(method: string, url: string, body: string): [number, unknown] {
    const path = url.split('?')[0];
    if (method === 'GET' && path === '/status') {
      return [200, { network: this.params.name, height: this.height, tipId: this.idAt(this.height), backupSwitchHeight: this.params.backupSwitchHeight, genesisId: toHex(genesisId(this.params)) }];
    }
    const m = /^\/block\/([0-9a-f]{64}|\d+)$/.exec(path);
    if (method === 'GET' && m) {
      const h = /^\d+$/.test(m[1]) ? this.chain[Number(m[1])] : this.byId.get(m[1]);
      if (!h) return [404, { error: 'block not found', code: 'not-found' }];
      return [200, { ...headerToJson(h), txIds: [], size: 172 }];
    }
    if (method === 'GET' && path === '/checkpoints/latest') {
      const cp = this.latest();
      if (!cp) return [404, { error: 'no checkpoint yet', code: 'not-found' }];
      return [200, { height: cp.height, blockId: cp.blockId, keySerial: cp.keySerial, hex: cp.hex }];
    }
    if (method === 'POST' && path === '/checkpoint-cert') {
      this.certPosts++;
      this.cert = parseCert(fromHex(JSON.parse(body).hex));
      return [200, { result: 'accepted' }];
    }
    if (method === 'POST' && path === '/checkpoint') {
      const hex = JSON.parse(body).hex;
      const cp = parseCheckpoint(fromHex(hex));
      const valid = this.cert !== null && verifyCheckpoint(this.params, cp, this.cert);
      this.checkpoints.push({ height: cp.height, blockId: toHex(cp.blockId), keySerial: cp.keySerial, hex, valid });
      return valid ? [200, { result: 'accepted' }] : [400, { error: 'checkpoint does not verify', code: 'rejected' }];
    }
    return [404, { error: 'not found', code: 'not-found' }];
  }
}
