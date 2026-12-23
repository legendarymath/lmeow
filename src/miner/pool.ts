import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { fromHex, toHex } from '../core/index.ts';
import type { Bytes } from '../core/index.ts';
import type { Engine, Found, Job } from './engine.ts';
import { buildWorkHeader, hex32, parseNotify, shareTarget } from './stratum.ts';
import type { Notify } from './stratum.ts';

export interface PoolOptions {
  engine: Engine<PoolWork>;
  host: string;
  port: number;
  address: string;
  worker: string;
  agent: string;
  log: (line: string) => void;
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

export interface PoolWork {
  notify: Notify;
  extranonce2: Bytes;
  difficulty: number;
}

export interface PoolStats {
  difficulty: number;
  accepted: number;
  rejected: number;
  connected: boolean;
}

const MAX_LINE = 64 * 1024;
// The pool takes ntime up to 60 s ahead of its own clock. Half of that leaves room for clock skew.
const MAX_AHEAD = 30;

// Stratum version 1 client, spec section 9, with cpuminer's behaviour where the spec is open.
export class PoolMiner {
  readonly stats: PoolStats = { difficulty: 1, accepted: 0, rejected: 0, connected: false };
  private readonly opts: PoolOptions;
  private readonly username: string;
  private socket: Socket | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, string>();
  private extranonce1: Bytes | null = null;
  private extranonce2Size = 4;
  private nextDifficulty = 1;
  private authorized = false;
  private notify: Notify | null = null;
  private backoff: number;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(opts: PoolOptions) {
    this.opts = opts;
    this.backoff = opts.minBackoffMs ?? 1000;
    const worker = opts.worker.replace(/[^\w-]/g, '-').slice(0, 32);
    this.username = worker ? `${opts.address}.${worker}` : opts.address;
  }

  start(): void {
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.socket?.destroy();
    this.socket = null;
  }

  onFound(found: Found<PoolWork>): void {
    if (!this.socket || !this.authorized) return;
    const { notify, extranonce2 } = found.job.ctx;
    this.send('mining.submit', [this.username, notify.jobId, toHex(extranonce2), hex32(found.time), hex32(found.nonce)]);
  }

  // Every nonce and every allowed ntime was tried: next extranonce2.
  onExhausted(job: Job<PoolWork>): void {
    const next = job.ctx.extranonce2.slice();
    for (let i = 0; i < next.length && ++next[i] === 256; i++) next[i] = 0;
    this.setWork(job.ctx.notify, next, job.ctx.difficulty);
  }

  private connect(): void {
    if (this.stopped) return;
    const { host, port } = this.opts;
    const socket = connect({ host, port });
    this.socket = socket;
    this.buffer = '';
    this.pending.clear();
    this.extranonce1 = null;
    this.authorized = false;
    this.notify = null;
    this.nextDifficulty = 1;
    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    socket.on('connect', () => {
      this.opts.log(`connected to pool ${host}:${port}`);
      this.send('mining.subscribe', [this.opts.agent]);
    });
    socket.on('data', (chunk: string) => this.onData(chunk));
    socket.on('error', (err) => {
      if (!this.stopped) this.opts.log(`pool connection error: ${err.message}`);
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      const wasConnected = this.stats.connected;
      this.stats.connected = false;
      this.authorized = false;
      this.opts.engine.pause();
      if (this.stopped) return;
      if (wasConnected) this.backoff = this.opts.minBackoffMs ?? 1000;
      this.opts.log(`pool connection closed, retrying in ${(this.backoff / 1000).toFixed(1)} s`);
      this.timer = setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, this.opts.maxBackoffMs ?? 30_000);
    });
  }

  private send(method: string, params: unknown[]): void {
    const id = this.nextId++;
    this.pending.set(id, method);
    this.socket?.write(JSON.stringify({ id, method, params }) + '\n');
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) this.onLine(line);
    }
    if (this.buffer.length > MAX_LINE) {
      this.opts.log('pool sent a line over 64 KB, dropping the connection');
      this.socket?.destroy();
    }
  }

  private onLine(line: string): void {
    let msg: { id?: unknown; method?: string; params?: unknown; result?: unknown; error?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      this.opts.log('pool sent a line that is not JSON, ignored');
      return;
    }
    if (typeof msg.method === 'string') {
      this.onCall(msg.method, msg.params);
      return;
    }
    if (typeof msg.id !== 'number') return;
    const method = this.pending.get(msg.id);
    if (!method) return;
    this.pending.delete(msg.id);
    const error = msg.error === undefined || msg.error === null ? undefined : describe(msg.error);
    if (method === 'mining.subscribe') this.onSubscribed(msg.result, error);
    else if (method === 'mining.authorize') this.onAuthorized(msg.result, error);
    else if (method === 'mining.submit') this.onSubmitted(msg.result, error);
  }

  private onSubscribed(result: unknown, error: string | undefined): void {
    const ok = Array.isArray(result) && typeof result[1] === 'string' && /^([0-9a-fA-F]{2})+$/.test(result[1]) && Number.isInteger(result[2]);
    if (error !== undefined || !ok) {
      this.opts.log(`pool refused subscribe: ${error ?? 'answer not understood'}`);
      this.socket?.destroy();
      return;
    }
    const [, en1, en2Size] = result as [unknown, string, number];
    if (en2Size < 1 || en2Size > 16) {
      this.opts.log(`pool asks for an extranonce2 of ${en2Size} bytes, not supported`);
      this.socket?.destroy();
      return;
    }
    this.extranonce1 = fromHex(en1);
    this.extranonce2Size = en2Size;
    this.send('mining.authorize', [this.username, 'x']);
  }

  private onAuthorized(result: unknown, error: string | undefined): void {
    if (error !== undefined || result !== true) {
      this.opts.log(`pool refused ${this.username}: ${error ?? 'authorize returned false'}`);
      this.socket?.destroy();
      return;
    }
    this.authorized = true;
    this.stats.connected = true;
    this.backoff = this.opts.minBackoffMs ?? 1000;
    this.opts.log(`authorized as ${this.username}`);
    if (this.notify) this.setWork(this.notify, new Uint8Array(this.extranonce2Size), this.stats.difficulty);
  }

  private onSubmitted(result: unknown, error: string | undefined): void {
    if (error === undefined && result === true) {
      this.stats.accepted++;
      this.opts.log(`share accepted, difficulty ${this.stats.difficulty}`);
    } else {
      this.stats.rejected++;
      this.opts.log(`share rejected: ${error ?? 'pool answered false'}`);
    }
  }

  private onCall(method: string, params: unknown): void {
    if (method === 'mining.set_difficulty') {
      const d = Array.isArray(params) ? Number(params[0]) : NaN;
      if (!Number.isFinite(d) || d <= 0) {
        this.opts.log(`bad difficulty from pool: ${JSON.stringify(params)}`);
        return;
      }
      // As in cpuminer, a new difficulty applies from the next mining.notify.
      this.nextDifficulty = d;
    } else if (method === 'mining.notify') {
      let n: Notify;
      try {
        n = parseNotify(params);
      } catch (err) {
        this.opts.log(`bad job from pool: ${(err as Error).message}`);
        return;
      }
      this.notify = n;
      this.stats.difficulty = this.nextDifficulty;
      if (this.authorized) this.setWork(n, new Uint8Array(this.extranonce2Size), this.stats.difficulty);
    }
  }

  private setWork(notify: Notify, extranonce2: Bytes, difficulty: number): void {
    if (!this.extranonce1) return;
    this.opts.engine.setJob({
      id: `${notify.jobId}/${toHex(extranonce2)}/${difficulty}`,
      work: buildWorkHeader(notify, this.extranonce1, extranonce2),
      target: shareTarget(difficulty),
      maxAhead: MAX_AHEAD,
      ctx: { notify, extranonce2, difficulty },
    });
  }
}

function describe(error: unknown): string {
  if (Array.isArray(error)) return `${error[1] ?? 'error'} (code ${error[0]})`;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message);
  return JSON.stringify(error);
}
