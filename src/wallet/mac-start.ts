import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { NOT_STARTED, OSASCRIPT, alertArgs } from './mac-notice.ts';

// What a start on macOS needs that a start on Windows does not.

// Holds how many times the wallet started itself again, 1 or 2. Another program can set it too, so it proves nothing alone.
export const STARTED_ENV = 'LMEOW_WALLET_STARTED';
const MAX_STARTS = 2;
export const NOT_CLEAN = 'LMEOW Wallet did not open, because this Mac gives it settings that it does not accept. Restart the Mac, then open LMEOW Wallet again.';

// Older versions of macOS give a program that a double click starts an argument such as -psn_0_12345. It says nothing
// to the wallet, and with it a double click would not look like a plain start. main.ts asks this on a Mac only.
export function withoutFinderArgs(argv: readonly string[], packed: boolean): string[] {
  return packed ? argv.filter((a) => !a.startsWith('-psn_')) : [...argv];
}

// The wallet's own settings are named one by one. A name that only begins like them does not get through.
const KEPT = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', '__CF_USER_TEXT_ENCODING', 'LMEOW_WALLET_HOME', 'LMEOW_WALLET_INSTALL_DIR', 'LMEOW_WALLET_SHORTCUT_DIR', STARTED_ENV];
const KEPT_BEGIN = ['LC_'];
const isKept = (name: string) => KEPT.includes(name) || KEPT_BEGIN.some((b) => name.startsWith(b));
export const MAC_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

// The environment of the wallet that goes on by itself, and so of the window it opens. Only these names get through.
// Others can load code into a program, name another certificate authority, or send its calls to a proxy.
export function cleanEnv(env: Record<string, string | undefined>, starts = 1): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && isKept(k)) out[k] = v;
  }
  return { ...out, PATH: MAC_PATH, [STARTED_ENV]: String(starts) };
}

// Nothing is in it that cleanEnv would have taken out.
export function isClean(env: Record<string, string | undefined>): boolean {
  return env.PATH === MAC_PATH && Object.entries(env).every(([k, v]) => v === undefined || k === 'PATH' || isKept(k));
}

// How often the wallet started itself again before this start. Any other text was not written by the wallet.
function startsBefore(env: Record<string, string | undefined>): number {
  const n = Number(env[STARTED_ENV]);
  return Number.isInteger(n) && n >= 1 && n <= MAX_STARTS && env[STARTED_ENV] === String(n) ? n : 0;
}

// The Finder starts an app once. For a second double click it only sends a message to the one that
// runs, and a Node program cannot read that message. So the program the Finder started starts the
// wallet as a program of its own and ends. Then every double click is a new start, and a new start
// asks the running wallet to show its window, as on Windows.
// Only a start with the mark and with clean settings goes on in this program. A mark that came with other settings was
// set by someone else, so the wallet starts once more. After two such starts it says so and ends, so there is no loop.
// Returns true when this program has nothing left to do.
export function startOnItsOwn(
  platform: string,
  env: Record<string, string | undefined>,
  execPath: string,
  args: string[],
  run: (cmd: string, args: string[], o: SpawnOptions) => ChildProcess = spawn,
): boolean {
  if (platform !== 'darwin') return false;
  const before = startsBefore(env);
  if (before > 0 && isClean(env)) return false;
  const begin = (cmd: string, list: string[]): boolean => {
    try {
      const child = run(cmd, list, { env: cleanEnv(env, Math.min(before + 1, MAX_STARTS)), detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return child.pid !== undefined;
    } catch {
      return false;
    }
  };
  if (before === MAX_STARTS) begin(OSASCRIPT, alertArgs(NOT_CLEAN));
  else if (!begin(execPath, args)) begin(OSASCRIPT, alertArgs(NOT_STARTED));
  return true;
}

export const SLEEP_CHECK_MS = 1000;
export const SLEEP_GAP_MS = 20_000;
export const CLOCK_BACK_MS = 2000;

// The idle lock counts with a timer, and a timer may stand still while the Mac sleeps. This looks at
// the clock on the wall. When much more time went by than between two looks, the Mac slept, and the
// wallet locks. A clock that went back can hide a sleep, so that locks too.
// A lock in the middle of a send leaves nothing unclear. sendNow in wallet.ts looks at the key in the step that signs. A
// lock before that step stops the send with a plain sentence, and a transfer that is signed goes out without the key.
// Returns the function that ends the watch.
export function lockAfterSleep(platform: string, lock: () => void, now: () => number = Date.now, everyMs = SLEEP_CHECK_MS, gapMs = SLEEP_GAP_MS): () => void {
  if (platform !== 'darwin') return () => {};
  let last = now();
  const t = setInterval(() => {
    const at = now();
    if (at - last >= gapMs || last - at > CLOCK_BACK_MS) lock();
    last = at;
  }, everyMs);
  t.unref();
  return () => clearInterval(t);
}
