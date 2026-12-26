import { spawn } from 'node:child_process';
import { posix } from 'node:path';
import { cleanEnv } from './mac-start.ts';

// The page file holds the key of the session, so the browser that gets it has to be the real one. Everyone who uses the
// Mac may put a program named "Google Chrome.app" into Applications. So macOS's own tool checks the signature first.
// What this does not stop: a program in the same account can swap the app between the check and the start.

export const CODESIGN = '/usr/bin/codesign';
// For one browser. A check that takes 7 seconds on a Mac with Apple silicon took about a minute on one with an Intel
// processor (hosted machines, 2026-12-25).
export const CHECK_LIMIT_MS = 240_000;
export const UNPROVEN_BROWSER = 'LMEOW Wallet found a browser on this Mac that it could not prove to be the real Google Chrome, Microsoft Edge or Brave, so it did not use it. If that browser is updating itself, wait a minute and open LMEOW Wallet again. Otherwise install one of the three from its maker, then open LMEOW Wallet again.';

// The rule of a Developer ID program: Apple's chain, the two marks of Developer ID, the maker's team and the program's
// own name. The tool reads it as text because it begins with an equals sign.
export function requirementOf(id: string, team: string): string {
  return `=identifier "${id}" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${team}"`;
}

export function codesignArgs(app: string, id: string, team: string): string[] {
  // --deep makes the tool go through the parts inside the app as well. Most of a browser lies in such a part, and
  // without it a real browser with changed inner files could pass.
  // --strict is not asked for. On a real Mac (macOS 15.8.3, 2026-12-25) it refused the real Chrome and the real Edge
  // for extended attributes on their files. Those are no part of the signature. The seal over every file stays.
  return ['--verify', '--deep', '-R', requirementOf(id, team), app];
}

export interface CheckResult {
  status: number | null;
  signal: string | null;
  error?: Error;
}

// Starts the tool and gives back the function that ends it. `done` gets the answer later, at most once.
// An answer that is there at once is given back in its place.
export type Check = (cmd: string, args: string[], limitMs: number, done: (r: CheckResult) => void) => CheckResult | (() => void);

// The tool can take minutes on a slow Mac, so the wallet goes on with its work meanwhile. What the tool prints is not
// read. When the time is over the tool is ended, and whatever it still says is too late. Neither the tool nor the
// clock keeps a program alive that has nothing else to do.
export const runCheck: Check = (cmd, args, limitMs, done) => {
  let over = false;
  const end = (r: CheckResult) => {
    if (over) return;
    over = true;
    clearTimeout(limit);
    done(r);
  };
  const child = spawn(cmd, args, { stdio: 'ignore', env: cleanEnv(process.env) });
  const limit = setTimeout(() => {
    child.kill('SIGKILL');
    end({ status: null, signal: 'SIGKILL', error: new Error('The check took too long.') });
  }, limitMs);
  limit.unref();
  child.unref();
  child.on('error', (error) => end({ status: null, signal: null, error }));
  child.on('exit', (status, signal) => end({ status, signal }));
  return () => {
    over = true;
    clearTimeout(limit);
    child.kill('SIGKILL');
  };
};

export interface BrowserProof {
  // This app was proven before, in this run of the wallet.
  known(app: string): boolean;
  // Tells `done` once whether the app is proven. When a check of the same app runs already, this waits for its answer.
  prove(app: string, id: string, team: string, done: (proven: boolean) => void): void;
  // Ends the checks that run. Nobody gets an answer from them any more.
  stop(): void;
}

// Only the exit code 0 in time counts. A yes is remembered. A no is not, because the person may install the real browser.
export function browserProof(check: Check = runCheck): BrowserProof {
  const proven = new Set<string>();
  const running = new Map<string, { waiting: ((proven: boolean) => void)[]; kill: () => void }>();
  return {
    known: (app) => proven.has(app),
    prove: (app, id, team, done) => {
      if (proven.has(app)) return done(true);
      // A full path is never read as an option or as the number of a process.
      if (!posix.isAbsolute(app)) return done(false);
      const same = running.get(app);
      if (same) return void same.waiting.push(done);
      const mine = { waiting: [done], kill: () => {} };
      running.set(app, mine);
      const answer = (r: CheckResult | null) => {
        if (running.get(app) !== mine) return;
        running.delete(app);
        const yes = r !== null && r.status === 0 && r.signal === null && r.error === undefined;
        if (yes) proven.add(app);
        for (const f of mine.waiting) f(yes);
      };
      let r: ReturnType<Check>;
      try {
        r = check(CODESIGN, codesignArgs(app, id, team), CHECK_LIMIT_MS, answer);
      } catch {
        return answer(null);
      }
      if (typeof r === 'function') mine.kill = r;
      else answer(r);
    },
    stop: () => {
      for (const c of running.values()) c.kill();
      running.clear();
    },
  };
}
