import { randomBytes } from 'node:crypto';
import { equal, fromHex, parseHeader, serializeHeader, targetFromDifficulty, toHex, workHeader } from '../core/index.ts';
import type { BlockHeader, Bytes } from '../core/index.ts';
import type { Engine, Found, Job } from './engine.ts';

export interface SoloOptions {
  engine: Engine<SoloWork>;
  nodeUrl: string;
  address: string;
  minerHash: Bytes;
  log: (line: string) => void;
  pollMs?: number;
  refreshMs?: number;
  now?: () => number;
}

export interface SoloWork {
  templateId: string;
  header: BlockHeader;
}

interface TemplateJson {
  templateId: string;
  headerHex: string;
  txCount: number;
}

export interface SoloStats {
  height: number;
  blocks: number;
  rejected: number;
}

// Polls the node for block templates and submits solved headers.
export class SoloMiner {
  readonly stats: SoloStats = { height: 0, blocks: 0, rejected: 0 };
  private readonly opts: SoloOptions;
  private readonly extraHex = toHex(randomBytes(32));
  private timer: NodeJS.Timeout | undefined;
  private polling = false;
  private pollAgain = false;
  private stopped = false;
  private submitted = new Set<string>();
  private nodeDown = false;
  private aborter = new AbortController();
  private jobStartedAt = 0;
  private txCount = -1;
  private templateLost = false;
  private jobSeq = 0;

  constructor(opts: SoloOptions) {
    this.opts = opts;
  }

  start(): void {
    void this.poll();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.aborter.abort();
  }

  onFound(found: Found<SoloWork>): void {
    if (this.stopped || this.submitted.has(found.job.id)) return;
    this.submitted.add(found.job.id);
    void this.submit(found);
  }

  // Every nonce and every allowed time was tried: change extra, which changes the work header.
  onExhausted(job: Job<SoloWork>): void {
    const extra = new Uint8Array(randomBytes(32));
    this.setWork(job.ctx.templateId, { ...job.ctx.header, extra });
    this.opts.log(`nonces used up at height ${job.ctx.header.height}, new extra`);
  }

  private setWork(templateId: string, header: BlockHeader): void {
    this.opts.engine.setJob({
      id: `${templateId}/${++this.jobSeq}`,
      work: workHeader(header),
      target: targetFromDifficulty(header.difficulty),
      maxAhead: Math.floor(this.opts.engine.params.futureTimeLimit / 2),
      ctx: { templateId, header },
    });
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    if (this.polling) {
      this.pollAgain = true;
      return;
    }
    this.polling = true;
    clearTimeout(this.timer);
    try {
      const url = `${this.opts.nodeUrl}/mining/template?miner=${encodeURIComponent(this.opts.address)}&extra=${this.extraHex}`;
      const t = await this.request<TemplateJson>(url);
      if (this.nodeDown) this.opts.log('node is back');
      this.nodeDown = false;
      this.useTemplate(t);
    } catch (err) {
      if (!this.stopped && !this.nodeDown) this.opts.log(`cannot get a template from ${this.opts.nodeUrl}: ${(err as Error).message}`);
      this.nodeDown = true;
    } finally {
      this.polling = false;
    }
    if (this.stopped) return;
    if (this.pollAgain) {
      this.pollAgain = false;
      void this.poll();
    } else {
      this.timer = setTimeout(() => void this.poll(), this.opts.pollMs ?? 2000);
    }
  }

  private useTemplate(t: TemplateJson): void {
    const header = parseHeader(fromHex(t.headerHex));
    if (!equal(header.miner, this.opts.minerHash)) throw new Error('template pays a different address');
    if (header.timestamp >= 2 ** 32) throw new Error('template timestamp does not fit in 32 bits');
    const now = (this.opts.now ?? Date.now)();
    const current = this.opts.engine.currentJob?.ctx.header;
    const sameTip = current !== undefined && header.height === current.height && equal(header.prevId, current.prevId);
    // On the same tip, still move to the newest template now and then: it carries a fresh
    // timestamp and new transactions, and the node may have forgotten the old one.
    const stale = this.templateLost || t.txCount !== this.txCount || now - this.jobStartedAt >= (this.opts.refreshMs ?? 20_000);
    if (sameTip && !stale) return;
    this.jobStartedAt = now;
    this.txCount = t.txCount;
    this.templateLost = false;
    if (!sameTip) this.submitted.clear();
    this.stats.height = header.height;
    this.setWork(t.templateId, header);
    if (sameTip) this.opts.log(`fresh template at height ${header.height}, ${t.txCount} transactions`);
    else this.opts.log(`new work at height ${header.height}, difficulty ${header.difficulty}`);
  }

  private async submit(found: Found<SoloWork>): Promise<void> {
    const { templateId, header } = found.job.ctx;
    const headerHex = toHex(serializeHeader({ ...header, timestamp: found.time, nonce: BigInt(found.nonce) }));
    try {
      const res = await this.request<{ accepted: boolean; blockId?: string; error?: string; code?: string }>(
        `${this.opts.nodeUrl}/mining/submit`,
        { templateId, headerHex },
      );
      if (res.accepted) {
        this.stats.blocks++;
        this.opts.log(`block ${header.height} accepted, id ${res.blockId ?? '?'}`);
      } else if (res.code === 'unknown-template') {
        this.submitted.delete(found.job.id);
        this.templateLost = true;
        this.opts.log(`block ${header.height} not taken, the node no longer has that template. Getting a new one`);
      } else {
        this.stats.rejected++;
        this.opts.log(`block ${header.height} rejected: ${res.error ?? 'no reason given'}`);
      }
    } catch (err) {
      if (this.stopped) return;
      this.stats.rejected++;
      this.opts.log(`submit of block ${header.height} failed: ${(err as Error).message}`);
    }
    void this.poll();
  }

  private async request<T>(url: string, body?: unknown): Promise<T> {
    const res = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([this.aborter.signal, AbortSignal.timeout(10_000)]),
    });
    const json = await res.json() as T & { error?: string; accepted?: boolean };
    if (!res.ok && json.accepted === undefined) throw new Error(`HTTP ${res.status}${json.error ? `: ${json.error}` : ''}`);
    return json;
  }
}
