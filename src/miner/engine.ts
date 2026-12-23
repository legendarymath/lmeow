import { Worker } from 'node:worker_threads';
import type { Bytes, Params } from '../core/index.ts';
import { NONCE_SPACE, nonceRange, targetToBytes } from './work.ts';
import type { FromWorker, JobMessage, ToWorker } from './worker.ts';

export interface Job<C> {
  id: string;
  // 80 byte work header, see spec section 4.
  work: Bytes;
  target: bigint;
  maxAhead: number;
  // What the session needs to turn a solution into a submit.
  ctx: C;
}

export interface Found<C> {
  job: Job<C>;
  nonce: number;
  time: number;
  hash: Bytes;
  thread: number;
}

export interface EngineOptions<C> {
  params: Params;
  threads: number;
  onFound: (found: Found<C>) => void;
  // A thread used up every nonce and could not move the time. The session should set a new job.
  onExhausted: (job: Job<C>) => void;
  log: (line: string) => void;
  // Smaller than 2^32 only in tests, to reach the end of the range quickly.
  nonceSpace?: number;
}

interface Slot {
  worker: Worker;
  exited: Promise<void>;
}

// Owns the hashing threads. The main thread only hands out jobs and collects results.
export class Engine<C> {
  readonly threads: number;
  readonly params: Params;
  private readonly opts: EngineOptions<C>;
  private slots: Slot[] = [];
  private gen = 0;
  private job: Job<C> | null = null;
  private hashes = 0;
  private stopped = false;
  private exitedCount = 0;

  constructor(opts: EngineOptions<C>) {
    if (!Number.isInteger(opts.threads) || opts.threads < 1) throw new Error(`bad thread count: ${opts.threads}`);
    this.params = opts.params;
    this.threads = opts.threads;
    this.opts = opts;
  }

  start(): void {
    for (let i = 0; i < this.threads; i++) {
      const worker = new Worker(new URL('./worker.ts', import.meta.url));
      const exited = new Promise<void>((resolve) => worker.once('exit', () => {
        this.exitedCount++;
        resolve();
      }));
      worker.on('message', (m: FromWorker) => this.onMessage(i, m));
      worker.on('error', (err: Error) => this.opts.log(`thread ${i} crashed: ${err.message}`));
      this.slots.push({ worker, exited });
    }
  }

  get totalHashes(): number {
    return this.hashes;
  }

  get currentJob(): Job<C> | null {
    return this.job;
  }

  get liveThreads(): number {
    return this.slots.length - this.exitedCount;
  }

  setJob(job: Job<C>): void {
    if (this.stopped) return;
    this.gen++;
    this.job = job;
    const target = targetToBytes(job.target);
    this.slots.forEach((slot, i) => {
      const { start, end } = nonceRange(i, this.threads, this.opts.nonceSpace ?? NONCE_SPACE);
      const msg: JobMessage = { type: 'job', gen: this.gen, network: this.params.name, work: job.work, target, start, end, maxAhead: job.maxAhead };
      slot.worker.postMessage(msg satisfies ToWorker);
    });
  }

  pause(): void {
    this.gen++;
    this.job = null;
    for (const slot of this.slots) slot.worker.postMessage({ type: 'idle' } satisfies ToWorker);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.job = null;
    await Promise.all(this.slots.map((s) => s.worker.terminate()));
    await Promise.all(this.slots.map((s) => s.exited));
  }

  private onMessage(thread: number, m: FromWorker): void {
    if (m.type === 'hashes') {
      this.hashes += m.count;
    } else if (m.type === 'error') {
      this.opts.log(`thread ${thread}: ${m.message}`);
    } else if (m.gen !== this.gen || !this.job) {
      return;
    } else if (m.type === 'found') {
      this.opts.onFound({ job: this.job, nonce: m.nonce, time: m.time, hash: m.hash, thread });
    } else {
      this.opts.onExhausted(this.job);
    }
  }
}
