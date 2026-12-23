import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { Server as TcpServer, Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import {
  blockId, commitBlob, compactBits, decodeAddress, encodeAddress, equal, fromHex, getParams, isValidAddress, parseHeader,
  powHash, powHashOfWorkHeader, powMeetsTarget, serializeHeader, targetFromDifficulty, toHex, workHeader,
} from '../core/index.ts';
import type { BlockHeader, Bytes } from '../core/index.ts';

export const regtest = getParams('regtest');

export function testAddress(): { text: string; hash: Bytes } {
  const hash = new Uint8Array(randomBytes(32));
  return { text: encodeAddress(regtest, hash), hash };
}

export async function waitFor(check: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export interface Submission {
  templateId: string;
  header: BlockHeader;
  headerHex: string;
  accepted: boolean;
}

// A node that serves templates and checks submitted headers like the real one would.
export class FakeNode {
  height = 1;
  prevId: Bytes = new Uint8Array(randomBytes(32));
  difficulty = 2000n;
  templateRequests = 0;
  txCount = 0;
  forgetBeforeNextSubmit = false;
  onTemplate: (() => void) | undefined;
  submissions: Submission[] = [];
  private templates = new Map<string, BlockHeader>();
  private nextId = 1;
  private server: Server = createServer((req, res) => this.handle(req, res));

  get url(): string {
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') throw new Error('not listening');
    return `http://127.0.0.1:${addr.port}`;
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private handle(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://x');
    const reply = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/mining/template') {
      this.templateRequests++;
      this.onTemplate?.();
      const header: BlockHeader = {
        version: 1,
        height: this.height,
        prevId: this.prevId,
        txRoot: new Uint8Array(32),
        timestamp: Math.floor(Date.now() / 1000),
        difficulty: this.difficulty,
        miner: decodeAddress(regtest, url.searchParams.get('miner') ?? ''),
        extra: fromHex(url.searchParams.get('extra') ?? ''),
        nonce: 0n,
      };
      const templateId = String(this.nextId++);
      this.templates.set(templateId, header);
      reply(200, {
        templateId,
        headerHex: toHex(serializeHeader(header)),
        height: header.height,
        difficulty: header.difficulty.toString(),
        target: targetFromDifficulty(header.difficulty).toString(),
        pow: regtest.pow,
        reward: '0',
        txCount: this.txCount,
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/mining/submit') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const { templateId, headerHex } = JSON.parse(body) as { templateId: string; headerHex: string };
        const header = parseHeader(fromHex(headerHex));
        if (this.forgetBeforeNextSubmit) {
          this.forgetBeforeNextSubmit = false;
          this.templates.clear();
        }
        const tpl = this.templates.get(templateId);
        const sameWork = tpl !== undefined && equal(serializeHeader({ ...tpl, nonce: 0n }), serializeHeader({ ...header, nonce: 0n }));
        const solved = powMeetsTarget(powHash(regtest, header), header.difficulty);
        const accepted = sameWork && solved && header.height === this.height && equal(header.prevId, this.prevId);
        this.submissions.push({ templateId, header, headerHex, accepted });
        if (accepted) {
          this.height++;
          this.prevId = blockId(header);
          reply(200, { accepted: true, blockId: toHex(this.prevId) });
        } else {
          const code = tpl === undefined ? 'unknown-template' : sameWork ? (solved ? 'stale' : 'high-hash') : 'bad-header';
          reply(400, { accepted: false, error: code, code });
        }
      });
      return;
    }
    reply(404, { error: 'not found' });
  }
}


const hex8 = (n: number): string => n.toString(16).padStart(8, '0');

// mining.notify parameters for a header, derived from spec section 9 without the miner's own code.
export function notifyFields(header: BlockHeader, jobId: string, clean: boolean): unknown[] {
  const blob = commitBlob(header);
  const prevhash = Buffer.from(header.prevId).swap32().toString('hex');
  const nbits = compactBits(targetFromDifficulty(header.difficulty));
  return [jobId, prevhash, toHex(blob.slice(0, 108)), toHex(blob.slice(116)), [], hex8(header.version), hex8(nbits), hex8(header.timestamp), clean];
}

export function poolHeader(): BlockHeader {
  const extra = new Uint8Array(32);
  extra.set(randomBytes(16), 0);
  return {
    version: 1,
    height: 7,
    prevId: new Uint8Array(randomBytes(32)),
    txRoot: new Uint8Array(randomBytes(32)),
    timestamp: Math.floor(Date.now() / 1000),
    difficulty: 1_000_000_000n,
    miner: new Uint8Array(randomBytes(32)),
    extra,
    nonce: 0n,
  };
}

export interface StratumShare {
  jobId: string;
  accepted: boolean;
  code?: number;
}

interface StratumJob {
  header: BlockHeader;
  difficulty: number;
  stale: boolean;
}

interface StratumConn {
  socket: Socket;
  extranonce1: Bytes;
  user?: string;
}

// A Stratum version 1 pool that checks every share with core's workHeader.
export class FakeStratum {
  difficulty = 0.01;
  users: string[] = [];
  shares: StratumShare[] = [];
  private conns = new Set<StratumConn>();
  private jobs = new Map<string, StratumJob>();
  private seen = new Set<string>();
  private header = poolHeader();
  private nextJob = 1;
  private server: TcpServer = createTcpServer((s) => this.onSocket(s));

  get port(): number {
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') throw new Error('not listening');
    return addr.port;
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  // set_difficulty, then a job over the same header, as pools do.
  setDifficulty(d: number): void {
    this.difficulty = d;
    for (const c of this.conns) {
      if (!c.user) continue;
      this.write(c, { id: null, method: 'mining.set_difficulty', params: [d] });
      this.sendJob(c, false);
    }
  }

  // A new block: every older job is stale.
  newBlock(): void {
    for (const j of this.jobs.values()) j.stale = true;
    this.header = poolHeader();
    for (const c of this.conns) if (c.user) this.sendJob(c, true);
  }

  dropAll(): void {
    for (const c of this.conns) c.socket.destroy();
  }

  async close(): Promise<void> {
    this.dropAll();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private write(c: StratumConn, msg: unknown): void {
    c.socket.write(JSON.stringify(msg) + '\n');
  }

  private sendJob(c: StratumConn, clean: boolean): string {
    const jobId = `j${this.nextJob++}`;
    this.jobs.set(jobId, { header: this.header, difficulty: this.difficulty, stale: false });
    this.write(c, { id: null, method: 'mining.notify', params: notifyFields(this.header, jobId, clean) });
    return jobId;
  }

  private onSocket(socket: Socket): void {
    const c: StratumConn = { socket, extranonce1: new Uint8Array(randomBytes(4)) };
    this.conns.add(c);
    socket.on('close', () => this.conns.delete(c));
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        this.onMessage(c, msg);
      }
    });
  }

  private onMessage(c: StratumConn, msg: { id: number; method: string; params: unknown[] }): void {
    if (msg.method === 'mining.subscribe') {
      this.write(c, { id: msg.id, result: [[['mining.set_difficulty', 's1'], ['mining.notify', 's1']], toHex(c.extranonce1), 4], error: null });
    } else if (msg.method === 'mining.authorize') {
      const user = String(msg.params[0]);
      const ok = isValidAddress(regtest, user.split('.')[0]);
      this.write(c, { id: msg.id, result: ok, error: ok ? null : [20, 'bad address', null] });
      if (!ok) return;
      c.user = user;
      this.users.push(user);
      this.write(c, { id: null, method: 'mining.set_difficulty', params: [this.difficulty] });
      this.sendJob(c, true);
    } else if (msg.method === 'mining.submit') {
      const [, jobId, en2, ntime, nonce] = msg.params as string[];
      const code = this.checkShare(c, jobId, en2, ntime, nonce);
      this.shares.push({ jobId, accepted: code === 0, code: code || undefined });
      const messages: Record<number, string> = { 21: 'stale job', 22: 'duplicate share', 23: 'share above target', 24: 'not authorized', 20: 'bad share' };
      this.write(c, code === 0 ? { id: msg.id, result: true, error: null } : { id: msg.id, result: null, error: [code, messages[code], null] });
    }
  }

  private checkShare(c: StratumConn, jobId: string, en2: string, ntime: string, nonce: string): number {
    if (!c.user) return 24;
    const job = this.jobs.get(jobId);
    if (!job || job.stale) return 21;
    if (!/^[0-9a-f]{8}$/.test(en2) || !/^[0-9a-f]{8}$/.test(ntime) || !/^[0-9a-f]{8}$/.test(nonce)) return 20;
    const time = parseInt(ntime, 16);
    if (time < job.header.timestamp || time > Math.floor(Date.now() / 1000) + 60) return 20;
    const extra = job.header.extra.slice();
    extra.set(c.extranonce1, 16);
    extra.set(fromHex(en2), 20);
    const wh = workHeader({ ...job.header, extra, timestamp: time, nonce: BigInt(parseInt(nonce, 16)) });
    const key = toHex(wh);
    if (this.seen.has(key)) return 22;
    this.seen.add(key);
    const h = powHashOfWorkHeader(regtest, wh);
    let n = 0n;
    for (let i = 31; i >= 0; i--) n = (n << 8n) | BigInt(h[i]);
    return n <= ((0xffffn << 224n) * 1_000_000n) / BigInt(Math.round(job.difficulty * 1_000_000)) ? 0 : 23;
  }
}
