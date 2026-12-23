// The node's watch on the second checker. It changes no rule: the node follows
// its own judgment whatever the checker says. On a disagreement it writes one
// loud log line, emits `checker-disagreement`, appends a record to
// checker-findings.jsonl in the data folder (the block's bytes saved beside it),
// and sets a flag in the node's status that stays until the operator clears it
// with `--clear-checker`. A checker that falls gives `checker-down`; when it is
// back in step it gives `checker-ok`.
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Params } from '../core/index.ts';
import { blockId } from '../core/index.ts';
import type { Finding, HostStatus, WatchEvent } from '../checker/host.ts';
import { CheckerHost, isDisagreement } from '../checker/host.ts';
import type { ChainState, ChainWatch } from './chain.ts';

export const FINDINGS_FILE = 'checker-findings.jsonl';
export const FINDINGS_DIR = 'checker-findings';
export const FLAG_FILE = 'checker-disagreement.json';

export interface CheckerWatchOptions {
  params: Params;
  command: string[];
  // The node's data folder, or ':memory:' to keep the findings in memory only.
  dataDir: string;
  timeoutMs?: number;
  restartDelayMs?: number;
  log?: (line: string) => void;
}

export interface StoredFinding extends Omit<Finding, 'blockBytes'> {
  blockFile: string | null;
}

export interface CheckerStatus extends HostStatus {
  disagreement: StoredFinding | null;
}

// Removes the flag a disagreement left in a data folder. True when there was one.
export function clearCheckerFlag(dataDir: string): StoredFinding | null {
  const f = join(dataDir, FLAG_FILE);
  if (!existsSync(f)) return null;
  const was = JSON.parse(readFileSync(f, 'utf8')) as StoredFinding;
  rmSync(f);
  return was;
}

export class CheckerWatch extends EventEmitter implements ChainWatch {
  private readonly host: CheckerHost;
  private readonly opts: CheckerWatchOptions;
  private readonly log: (line: string) => void;
  private chain: ChainState | null = null;
  private flag: StoredFinding | null = null;
  readonly findings: StoredFinding[] = [];

  constructor(opts: CheckerWatchOptions) {
    super();
    this.opts = opts;
    this.log = opts.log ?? (() => {});
    if (this.onDisk()) {
      const f = join(opts.dataDir, FLAG_FILE);
      if (existsSync(f)) {
        try {
          this.flag = JSON.parse(readFileSync(f, 'utf8')) as StoredFinding;
        } catch {
          this.flag = null;
        }
      }
    }
    this.host = new CheckerHost({
      params: opts.params,
      command: opts.command,
      timeoutMs: opts.timeoutMs,
      restartDelayMs: opts.restartDelayMs,
      source: {
        tipHeight: () => this.need().tip().height,
        idAt: (h) => {
          const header = this.need().headerAt(h);
          return header ? blockId(header) : undefined;
        },
        blockById: (id) => this.need().blockById(id)?.block,
        lowestBlock: () => this.need().lowestBlock(),
      },
    });
    this.host.on('disagreement', (f: Finding) => this.onFinding(f));
    this.host.on('lesser', (f: Finding) => this.onFinding(f));
    this.host.on('bad-answer', (f: Finding) => this.onFinding(f));
    this.host.on('down', (e: { reason: string; message: string }) => {
      this.log(`checker-down reason=${e.reason}: ${e.message}. The node goes on with its own rules.`);
      this.emit('checker-down', e);
    });
    this.host.on('ok', (e: { height: number }) => {
      this.log(`checker-ok the checker is in step at height ${e.height}`);
      this.emit('checker-ok', e);
    });
  }

  private onDisk(): boolean {
    return this.opts.dataDir !== ':memory:';
  }

  private need(): ChainState {
    if (!this.chain) throw new Error('the checker watch is not attached to a chain');
    return this.chain;
  }

  // The chain must be opened with this watch in its options, then attached here.
  attach(chain: ChainState): void {
    this.chain = chain;
  }

  start(): Promise<void> {
    return this.host.start();
  }

  stop(): Promise<void> {
    return this.host.stop();
  }

  idle(): Promise<void> {
    return this.host.idle();
  }

  childPid(): number | undefined {
    return this.host.childPid();
  }

  batch(events: WatchEvent[], rolledBack: boolean): void {
    this.host.batch(events, rolledBack);
  }

  status(): CheckerStatus {
    return { ...this.host.status(), disagreement: this.flag };
  }

  // Clears the flag of the running node (the command line does the same for a stopped one).
  clearFlag(): void {
    this.flag = null;
    if (this.onDisk()) rmSync(join(this.opts.dataDir, FLAG_FILE), { force: true });
  }

  private onFinding(f: Finding): void {
    let blockFile: string | null = null;
    if (this.onDisk() && f.blockBytes.length > 0) {
      const dir = join(this.opts.dataDir, FINDINGS_DIR);
      mkdirSync(dir, { recursive: true });
      blockFile = `${FINDINGS_DIR}/${f.kind}-${f.height ?? 'none'}-${(f.blockId ?? 'none').slice(0, 16)}-${Date.now()}.block`;
      writeFileSync(join(this.opts.dataDir, blockFile), f.blockBytes);
    }
    const { blockBytes: _bytes, ...rest } = f;
    const stored: StoredFinding = { ...rest, blockFile };
    this.findings.push(stored);
    if (this.onDisk()) appendFileSync(join(this.opts.dataDir, FINDINGS_FILE), JSON.stringify(stored) + '\n');
    if (isDisagreement(f)) {
      this.log(
        `CHECKER DISAGREEMENT at height ${f.height} block ${(f.blockId ?? '').slice(0, 16)}: ${f.what}. ` +
          `The node keeps following its own rules. The record is in ${FINDINGS_FILE}.`,
      );
      if (!this.flag) {
        this.flag = stored;
        if (this.onDisk()) writeFileSync(join(this.opts.dataDir, FLAG_FILE), JSON.stringify(stored) + '\n');
      }
      this.emit('checker-disagreement', stored);
    } else if (f.kind === 'bad-answer') {
      this.log(`checker-bad-answer ${f.what}. The host and the checker read the protocol differently. The record is in ${FINDINGS_FILE}.`);
    } else {
      this.log(`checker-finding at height ${f.height}: ${f.what}. Not a disagreement.`);
    }
  }
}
