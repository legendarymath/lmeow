import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export interface SignedEntry {
  height: number;
  blockId: string;
  checkpointHex: string;
  sent: boolean;
}

const FILE = 'signed.jsonl';

// Append only. A "signed" line is on disk and flushed before the checkpoint
// leaves this process. A later "sent" line marks that the node took it.
export class SignedRecord {
  readonly path: string;
  private entries: SignedEntry[] = [];
  private byHeight = new Map<number, SignedEntry>();

  constructor(stateDir: string) {
    this.path = join(stateDir, FILE);
    if (existsSync(this.path)) this.load();
  }

  private load(): void {
    const lines = readFileSync(this.path, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (line.trim() === '') return;
      let o: { kind?: string; height?: unknown; blockId?: unknown; checkpointHex?: unknown };
      try {
        o = JSON.parse(line);
      } catch {
        throw new Error(`${this.path} line ${i + 1} is damaged. The signer will not guess. Inspect the file by hand.`);
      }
      const h = o.height;
      if (typeof h !== 'number' || !Number.isSafeInteger(h)) throw new Error(`${this.path} line ${i + 1} has no valid height`);
      if (o.kind === 'signed') {
        if (typeof o.blockId !== 'string' || !/^[0-9a-f]{64}$/.test(o.blockId) || typeof o.checkpointHex !== 'string') {
          throw new Error(`${this.path} line ${i + 1} is not a valid signed entry`);
        }
        const last = this.last();
        if (this.byHeight.has(h) || (last && h <= last.height)) throw new Error(`${this.path} line ${i + 1}: height ${h} is out of order or repeated`);
        const e: SignedEntry = { height: h, blockId: o.blockId, checkpointHex: o.checkpointHex, sent: false };
        this.entries.push(e);
        this.byHeight.set(h, e);
      } else if (o.kind === 'sent') {
        const e = this.byHeight.get(h);
        if (!e) throw new Error(`${this.path} line ${i + 1}: sent mark for height ${h} that was never signed`);
        e.sent = true;
      } else {
        throw new Error(`${this.path} line ${i + 1} has unknown kind ${String(o.kind)}`);
      }
    });
  }

  private append(obj: object): void {
    const fd = openSync(this.path, 'a', 0o600);
    try {
      writeSync(fd, JSON.stringify(obj) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  last(): SignedEntry | undefined {
    return this.entries[this.entries.length - 1];
  }

  at(height: number): SignedEntry | undefined {
    return this.byHeight.get(height);
  }

  unsent(): SignedEntry[] {
    return this.entries.filter((e) => !e.sent);
  }

  all(): readonly SignedEntry[] {
    return this.entries;
  }

  addSigned(height: number, blockId: string, checkpointHex: string): SignedEntry {
    const last = this.last();
    if (this.byHeight.has(height) || (last && height <= last.height)) throw new Error(`refusing to record height ${height}: not above the last signed height`);
    this.append({ kind: 'signed', height, blockId, checkpointHex, at: new Date().toISOString() });
    const e: SignedEntry = { height, blockId, checkpointHex, sent: false };
    this.entries.push(e);
    this.byHeight.set(height, e);
    return e;
  }

  markSent(e: SignedEntry): void {
    if (e.sent) return;
    this.append({ kind: 'sent', height: e.height });
    e.sent = true;
  }
}
