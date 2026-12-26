// The pay requests this wallet paid or the holder turned down, kept until each one's time has run out
// (docs/SPEC.md 13.8). They lie in one small file next to the wallet file, so a restart forgets nothing.
// The file holds a SHA-256 of the request, its time limit and what became of it. No key, no word,
// no address, no amount and no note.
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';

export const payMemoryFile = (walletFile: string): string => `${walletFile}.requests.json`;

// open: a send of it was started, and the wallet has no clear answer that it went out or did not.
export type PayOutcome = 'paid' | 'open' | 'declined';
interface Entry {
  id: string;
  expires: number;
  outcome: PayOutcome;
}

// The stronger word stands later. It wins when two wallet programs wrote about one request.
const OUTCOMES: unknown[] = ['declined', 'open', 'paid'];
const MAX_FILE = 1024 * 1024;
// Each entry costs a press of the holder, so this is never reached by hand. The oldest one turned down goes first.
const MAX_DECLINED = 500;

export const PAY_AGAIN: Record<PayOutcome, string> = {
  paid: 'This payment request was already paid from this wallet. Nothing was sent now. If you want to pay once more, go back to the door page and press the button again.',
  open: 'This payment request was already sent from this wallet, and the wallet does not know yet if it arrived. Nothing was sent now. Look at your history before you pay again.',
  declined: 'You turned this payment request down, so the wallet does not take it again. If you want it after all, go back to the door page and press the button again.',
};

export const PAY_NOT_KEPT =
  'The wallet cannot write its file next to the wallet file, so it cannot keep track of this payment. Nothing was signed and nothing was sent. Check the folder of the wallet file, the space on the disk and your rights to write there. Then go back to the door page and press the button again.';

// The same request gives the same id, however its text was written. The time limit is part of it,
// so a link the door page made at another moment is another request.
export function payId(r: { network: string; to: string; paws: bigint; memo: string; expires: number }): string {
  return createHash('sha256').update(JSON.stringify(['lmeow-pay-1', r.network, r.to, String(r.paws), r.memo, r.expires])).digest('hex');
}

// The id of an offered text, or null when it is no request the page's reader would take.
export function payTextId(text: string): { id: string; network: string; expires: number } | null {
  const seen = new Map<string, string>();
  for (const [k, v] of new URLSearchParams(text)) {
    if (seen.has(k)) return null;
    seen.set(k, v);
  }
  const amount = /^(\d+)(?:\.(\d{1,8}))?$/.exec(seen.get('amount') ?? '');
  const time = seen.get('expires') ?? '';
  const network = seen.get('network');
  const to = seen.get('to');
  if (!amount || !/^\d+$/.test(time) || !Number.isSafeInteger(Number(time)) || !network || !to) return null;
  const paws = BigInt(amount[1] + (amount[2] ?? '').padEnd(8, '0'));
  const expires = Number(time);
  return { id: payId({ network, to, paws, memo: seen.get('memo') ?? '', expires }), network, expires };
}

export class PayMemory {
  private readonly file: string;
  private readonly now: () => number;
  // What the file held when it was last read. Another wallet program on the same wallet file writes it too.
  private seen = new Map<string, Entry>();
  // What this program found out itself. A write of another program cannot take it away.
  private readonly own = new Map<string, Entry>();
  // Sends of this program that did not go out, while the file may still call them open.
  private readonly undone = new Set<string>();

  // now gives unix seconds.
  constructor(file: string, now: () => number) {
    this.file = file;
    this.now = now;
  }

  outcome(id: string): PayOutcome | null {
    this.read();
    return this.all().get(id)?.outcome ?? null;
  }

  // Writes a request down as open. null: it is on disk and may be sent. Any other answer: do not send.
  open(id: string, expires: number): PayOutcome | 'not-kept' | null {
    const readable = this.read();
    const was = this.all().get(id);
    if (was) return was.outcome;
    this.own.set(id, { id, expires, outcome: 'open' });
    if (this.write(readable)) return null;
    this.own.delete(id);
    return 'not-kept';
  }

  // A disk that refuses costs only the memory after a restart.
  set(id: string, expires: number, outcome: 'paid' | 'declined'): void {
    this.own.set(id, { id, expires, outcome });
    this.write(this.read());
  }

  // Only for an open entry of this program whose send surely did not go out.
  forget(id: string): void {
    this.own.delete(id);
    this.undone.add(id);
    this.write(this.read());
  }

  // False when the file is there and cannot be read. What it held before still counts then.
  // A missing or damaged file is no failure. The next entry writes a new one.
  private read(): boolean {
    try {
      if (statSync(this.file).size > MAX_FILE) return true;
      const v = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!v || v.version !== 1 || !Array.isArray(v.requests)) return true;
      const seen = new Map<string, Entry>();
      for (const e of v.requests) {
        if (!e || !/^[0-9a-f]{64}$/.test(String(e.id)) || !Number.isSafeInteger(e.expires) || !OUTCOMES.includes(e.outcome)) continue;
        seen.set(e.id, { id: e.id, expires: e.expires, outcome: e.outcome });
      }
      this.seen = seen;
      return true;
    } catch (e) {
      return e instanceof SyntaxError || (e as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }

  private all(): Map<string, Entry> {
    const all = new Map(this.seen);
    for (const id of this.undone) if (all.get(id)?.outcome === 'open') all.delete(id);
    for (const e of this.own.values()) {
      const other = all.get(e.id);
      if (!other || OUTCOMES.indexOf(e.outcome) > OUTCOMES.indexOf(other.outcome)) all.set(e.id, e);
    }
    return all;
  }

  // Written whole and then moved into place, so nobody reads half a file. Each program has its own temporary file.
  // A file that could not be read is left alone, because it may hold entries of another program.
  private write(readable: boolean): boolean {
    const all = this.all();
    const drop = (id: string) => {
      all.delete(id);
      this.own.delete(id);
    };
    const now = this.now();
    for (const e of all.values()) if (e.expires < now) drop(e.id);
    const declined = [...all.values()].filter((e) => e.outcome === 'declined');
    for (const e of declined.slice(0, Math.max(0, declined.length - MAX_DECLINED))) drop(e.id);
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      if (!readable) throw new Error('the file is there and cannot be read');
      // Flushed to the disk before it is moved into place, so the open entry of a send outlives a power cut.
      writeFileSync(tmp, JSON.stringify({ version: 1, requests: [...all.values()] }) + '\n', { mode: 0o600, flush: true });
      renameSync(tmp, this.file);
    } catch (e) {
      console.error(`The wallet could not write its list of paid requests: ${e instanceof Error ? e.message : String(e)}`);
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Something else stands at that path, or the disk refuses this too.
      }
      return false;
    }
    this.seen = all;
    this.undone.clear();
    return true;
  }
}
