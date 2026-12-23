import { appendFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export type Severity = 'critical' | 'warning' | 'resolved';

export interface AlertRecord {
  id: number;
  key: string;
  severity: Severity;
  time: string;
  title: string;
  action: string;
}

export interface AlertText {
  severity: 'critical' | 'warning';
  title: string;
  action: string;
}

export interface AlertStoreOptions {
  dataDir: string;
  webhookUrl: string | null;
  now: () => number;
  fetchImpl?: typeof fetch;
  keepInMemory?: number;
}

// One record per state change: a raised alert while the incident is open, then
// one "resolved" record when it clears. Keys identify incidents.
export class AlertStore {
  readonly file: string;
  private readonly open = new Map<string, AlertRecord>();
  private readonly recent: AlertRecord[] = [];
  private readonly opts: AlertStoreOptions;
  private nextId = 1;
  private readonly pending: Promise<unknown>[] = [];

  constructor(opts: AlertStoreOptions) {
    this.opts = opts;
    mkdirSync(opts.dataDir, { recursive: true });
    this.file = join(opts.dataDir, 'alerts.jsonl');
    appendFileSync(this.file, '');
    this.loadTail();
  }

  isOpen(key: string): boolean {
    return this.open.has(key);
  }

  openAlerts(): AlertRecord[] {
    return [...this.open.values()];
  }

  recentAlerts(limit = 30): AlertRecord[] {
    return this.recent.slice(-limit).reverse();
  }

  raise(key: string, text: AlertText): void {
    if (this.open.has(key)) return;
    const rec = this.record(key, text.severity, text.title, text.action);
    this.open.set(key, rec);
  }

  resolve(key: string, title: string, action = 'Nothing to do.'): void {
    if (!this.open.has(key)) return;
    this.open.delete(key);
    this.record(key, 'resolved', title, action);
  }

  set(key: string, active: boolean, text: AlertText, resolvedTitle: string): void {
    if (active) this.raise(key, text);
    else this.resolve(key, resolvedTitle);
  }

  async flush(): Promise<void> {
    await Promise.allSettled(this.pending.splice(0));
  }

  private record(key: string, severity: Severity, title: string, action: string): AlertRecord {
    const rec: AlertRecord = {
      id: this.nextId++,
      key,
      severity,
      time: new Date(this.opts.now() * 1000).toISOString(),
      title,
      action,
    };
    appendFileSync(this.file, JSON.stringify(rec) + '\n');
    this.recent.push(rec);
    const keep = this.opts.keepInMemory ?? 500;
    if (this.recent.length > keep) this.recent.splice(0, this.recent.length - keep);
    this.sendWebhook(rec);
    return rec;
  }

  private sendWebhook(rec: AlertRecord): void {
    const url = this.opts.webhookUrl;
    if (!url) return;
    const f = this.opts.fetchImpl ?? fetch;
    const p = f(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `${rec.title} ${rec.action}`, alert: rec }),
      signal: AbortSignal.timeout(5000),
    }).then(
      (res) => res.body?.cancel(),
      (err: Error) => console.error(`webhook failed: ${err.message}`),
    );
    this.pending.push(p);
  }

  // Shows the alerts from earlier runs on the page. Incidents from an earlier run
  // are not reopened: the watcher raises them again if they still hold.
  private loadTail(): void {
    if (!existsSync(this.file)) return;
    const lines = readFileSync(this.file, 'utf8').split('\n').filter(Boolean).slice(-100);
    for (const line of lines) {
      try {
        const rec = JSON.parse(line) as AlertRecord;
        this.recent.push(rec);
        if (rec.id >= this.nextId) this.nextId = rec.id + 1;
      } catch {
        // A half written last line after a crash. Skip it.
      }
    }
  }
}
