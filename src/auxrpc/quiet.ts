// Lines a stranger can cause without a login are counted, not written one by one. At most one
// summary line goes out per period, so nobody can fill the operator's log by connecting.
export const SUMMARY_MS = 60_000;
// Distinct kinds of drop in one summary. Past it they are counted together.
export const MAX_KINDS = 16;
// The longest line the bridge prints.
export const MAX_LINE = 2000;

// Printable ASCII only, every other character as `?`, and never cut. For output a program reads.
export function ascii(line: string): string {
  return line.replace(/[^\x20-\x7e]/g, '?');
}

// True when a line written last at `last` is due again after `every` milliseconds. A clock that
// was set back, so that `last` lies ahead of now, makes it due: a limit never silences an alarm
// for as long as the clock was wrong.
export function due(now: number, last: number, every: number): boolean {
  return now < last || now - last >= every;
}

// A line as the bridge prints it: printable ASCII only, every other character as `?`, and at
// most MAX_LINE characters. Every line of main.ts and release.ts goes through it, so no byte a
// peer or the node sent reaches the operator's terminal raw.
export function printable(line: string): string {
  const s = ascii(line);
  return s.length > MAX_LINE ? `${s.slice(0, MAX_LINE)} (cut)` : s;
}

export class StrangerLog {
  private readonly counts = new Map<string, number>();
  private readonly timer: NodeJS.Timeout;
  private readonly log: (line: string) => void;

  constructor(log: (line: string) => void, everyMs = SUMMARY_MS) {
    this.log = log;
    this.timer = setInterval(() => this.flush(), everyMs);
    this.timer.unref();
  }

  count(what: string): void {
    const key = this.counts.has(what) || this.counts.size < MAX_KINDS ? what : 'other drops';
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }

  flush(): void {
    if (this.counts.size === 0) return;
    const parts = [...this.counts].map(([what, n]) => `${n} ${what}`);
    this.counts.clear();
    this.log(`connections without a login since the last summary: ${parts.join(', ')}`);
  }

  stop(): void {
    clearInterval(this.timer);
    this.flush();
  }
}
