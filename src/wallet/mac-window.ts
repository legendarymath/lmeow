import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WINDOW_DIR, appWindowArgs, prepareProfile } from './appwindow.ts';
import type { MacWindow, Screen } from './desktop.ts';
import { UNPROVEN_BROWSER, browserProof } from './mac-codesign.ts';
import type { BrowserProof } from './mac-codesign.ts';
import { CHECKING, OSASCRIPT, alertArgs, writeNotice } from './mac-notice.ts';

// The wallet's own window on macOS, drawn by Chrome, Edge or Brave as on Windows, with the same
// profile rules. Safari has no such mode. The wallet page holds the key of the session and can show
// the 24 words, so no other program ever gets it, and least of all the everyday browser with its
// extensions. Before one of the three gets it, its signature is checked (mac-codesign.ts). With none of them, or when the window does not come, the person gets a notice.

// The name of the app, its identifier and the team of its maker.
export const APPS = [
  ['Google Chrome', 'com.google.Chrome', 'EQHXZ8M8AV'],
  ['Microsoft Edge', 'com.microsoft.edgemac', 'UBF8T346G9'],
  ['Brave Browser', 'com.brave.Browser', 'KL8N8XSYF4'],
];
export const OPEN = '/usr/bin/open';
export const NEEDS_BROWSER = 'LMEOW Wallet needs Google Chrome, Microsoft Edge or Brave on this Mac. Install one of them, then open LMEOW Wallet again. The wallet does not open in Safari, because browser extensions there could read it.';
export const NO_MAC_WINDOW = 'The LMEOW Wallet window did not open. Quit Google Chrome, Microsoft Edge or Brave if one of them is stuck, then open LMEOW Wallet again.';

// The folder for everyone comes first, the person's own Applications folder last.
function macBrowsers(home: string): { app: string; program: string; id: string; team: string }[] {
  const out: ReturnType<typeof macBrowsers> = [];
  for (const root of ['/Applications', ...(posix.isAbsolute(home) ? [posix.join(home, 'Applications')] : [])]) {
    for (const [name, id, team] of APPS) {
      const app = posix.join(root, `${name}.app`);
      out.push({ app, program: posix.join(app, 'Contents', 'MacOS', name), id, team });
    }
  }
  return out;
}

export function macBrowserPaths(home: string): string[] {
  return macBrowsers(home).map((b) => b.program);
}

const realProof = browserProof();

type Found = { program: string } | { none: string };

// The first browser whose signature is right, or the text that says why there is none. One that was proven before in
// this run comes first, so showing the window again checks nothing. The others are checked one after the other, and
// that can take minutes. When there is no answer at once this gives back null, and `later` gets the answer.
export function findMacBrowser(home: string, exists: (p: string) => boolean = existsSync, proof: BrowserProof = realProof, later: (found: Found) => void = () => {}): Found | null {
  const there = macBrowsers(home).filter((b) => exists(b.program));
  const known = there.find((b) => proof.known(b.app));
  if (known) return { program: known.program };
  let now: Found | null = null;
  let atOnce = true;
  const answer = (found: Found) => {
    if (atOnce) now = found;
    else later(found);
  };
  const look = (i: number) => {
    const b = there[i];
    if (!b) return answer({ none: there.length > 0 ? UNPROVEN_BROWSER : NEEDS_BROWSER });
    proof.prove(b.app, b.id, b.team, (proven) => (proven ? answer({ program: b.program }) : look(i + 1)));
  };
  look(0);
  atOnce = false;
  return now;
}

// The arguments of the Windows window, with the file's address written the Mac way.
// The last one keeps this profile out of the person's keychain. The profile saves no password,
// and a question for the Mac password next to a wallet would look like theft.
export function macWindowArgs(profile: string, file: string): string[] {
  return [
    `--app=${pathToFileURL(file, { windows: false }).href}`,
    ...appWindowArgs(profile, file).filter((a) => !a.startsWith('--app=')),
    '--use-mock-keychain',
  ];
}

// The only thing /usr/bin/open ever gets: a public page on the web, whose address holds no key. A file is no such page.
export function isPublicPage(target: string): boolean {
  if (!/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/.test(target) || !URL.canParse(target)) return false;
  const u = new URL(target);
  return !u.hash && !u.search && !u.username && !u.password;
}

type Start = (cmd: string, args: string[]) => ChildProcess;

const start: Start = (cmd, args) => {
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  return child;
};

// A page that was asked for, and whether the person was told that it did not come.
interface Page {
  file: string;
  told: boolean;
}

export interface MacScreenOptions {
  // The wallet's data folder.
  home: string;
  // The file that leads to the wallet page. The wallet removes it as soon as the page is there.
  pageFile: string;
  // Where the page that says one thing goes, and its text.
  noticeFile: string;
  noticePage: (message: string) => string;
  // The rest stands in for the Mac in tests.
  person?: string;
  exists?: (p: string) => boolean;
  run?: Start;
  proof?: BrowserProof;
  atExit?: (f: () => void) => void;
  againMs?: number;
  // The number of the person's account.
  uid?: number;
  // Ends this program when it could show no window and holds no wallet yet.
  end?: () => void;
}

// How long a search for a proven browser runs before the person is told about it.
export const CHECKING_AFTER_MS = 3000;
// How often the wait for the wallet page starts anew while such a search runs. It has to be well under the wait itself.
export const SEARCH_STEP_MS = 30_000;
// How long after its start a browser that is gone, without the wallet page having come, is started once more.
export const AGAIN_MS = 5000;

// On a Mac a browser goes on running when its last window closes. So the browser that this program
// started for the wallet page is asked to quit when the wallet ends. It runs on the wallet's own
// profile, so the person's everyday browser is not touched. A notice outlives the program that shows it.
// A browser that is just quitting swallows a new window. That happens when the wallet is opened again
// right after it was closed, so the start is tried a second time.
// Without a window nobody can reach the wallet, so after its notice it ends. desktop.ts says how, once it has the port.
// A browser that was not proven yet is searched for first, and the wallet goes on with its work meanwhile. There is one
// search at a time. Its end opens the page that was asked for last, or says why no window can come.
export function macScreen(o: MacScreenOptions): Screen {
  const run = o.run ?? start;
  const atExit = o.atExit ?? ((f) => void process.on('exit', f));
  const mac: MacWindow = { live: 0, end: o.end ?? (() => process.exit(1)), wait: () => {} };
  const started = new Set<ChildProcess>();
  const exists = o.exists ?? existsSync;
  const proof = o.proof ?? realProof;
  let hooked = false;
  // The page that was asked for last.
  let last: Page = { file: '', told: false };
  // Ends what belongs to the search that runs, or null when none runs.
  let endSearch: (() => void) | null = null;
  const hook = () => {
    if (hooked) return;
    hooked = true;
    atExit(() => {
      for (const c of started) c.kill('SIGTERM');
      endSearch?.();
      proof.stop();
    });
  };
  const own = (child: ChildProcess) => {
    started.add(child);
    child.once('exit', () => started.delete(child));
    hook();
  };
  const person = (): string => {
    try {
      return o.person || homedir();
    } catch {
      // Then only the folder for everyone is looked at.
      return '';
    }
  };
  // Says that the check goes on when it takes longer than a moment, and keeps the wait for the page from running out.
  const beginSearch = () => {
    hook();
    let checking: ChildProcess | null = null;
    const say = setTimeout(() => {
      try {
        checking = run(OSASCRIPT, alertArgs(CHECKING));
        checking.once('error', () => {});
      } catch {
        // The search goes on without it.
      }
    }, CHECKING_AFTER_MS);
    let step: NodeJS.Timeout;
    const again = () => {
      step = setTimeout(() => {
        mac.wait(true);
        again();
      }, SEARCH_STEP_MS);
      step.unref();
    };
    say.unref();
    again();
    endSearch = () => {
      endSearch = null;
      clearTimeout(say);
      clearTimeout(step);
      // It has nothing to save, and this signal always ends it.
      checking?.kill('SIGKILL');
    };
  };
  const openWindow = (app: string, file: string, failed: () => void): ChildProcess => {
    const profile = join(o.home, WINDOW_DIR);
    prepareProfile(profile);
    const child = run(app, macWindowArgs(profile, file));
    child.once('error', failed);
    return child;
  };
  const box = (message: string) => {
    try {
      run(OSASCRIPT, alertArgs(message));
    } catch {
      // There is no other way left to say it.
    }
  };
  // The browser may be what is stuck, so this never goes through it.
  const missed = (page: Page, message: string) => {
    if (page !== last || page.told) return;
    page.told = true;
    box(message);
    mac.end();
  };
  // Opens the page in the window of a proven browser. False when that failed at once, and then the person was told.
  const show = (page: Page, program: string): boolean => {
    const { file } = page;
    const begin = (): ChildProcess | null => {
      try {
        const child = openWindow(program, file, () => {
          started.delete(child);
          missed(page, NO_MAC_WINDOW);
        });
        if (file === o.pageFile) {
          own(child);
          mac.wait(true);
          child.once('exit', (code) => {
            // The file is gone when the wallet page came. Then this is only the end of a browser that did its work.
            if (page !== last || page.told || !existsSync(file)) return;
            if (code === 0) mac.wait(false);
            else missed(page, NO_MAC_WINDOW);
          });
        }
        return child;
      } catch {
        missed(page, NO_MAC_WINDOW);
        return null;
      }
    };
    const child = begin();
    if (!child) return false;
    if (file === o.pageFile) {
      setTimeout(() => {
        if (!page.told && !started.has(child) && existsSync(file)) begin();
      }, o.againMs ?? AGAIN_MS).unref();
    }
    return true;
  };
  return {
    mac,
    page: (file) => {
      const page: Page = { file, told: false };
      last = page;
      if (endSearch) return 'window';
      const found = findMacBrowser(person(), exists, proof, (later) => {
        endSearch?.();
        if ('none' in later) missed(last, later.none);
        // The file of the wallet page is gone when a page of this wallet came in the meantime. Then there is one to see.
        else if (last.file !== o.pageFile || existsSync(last.file)) show(last, later.program);
      });
      if (!found) {
        beginSearch();
        return 'window';
      }
      if ('none' in found) {
        missed(page, found.none);
        return 'nowhere';
      }
      return show(page, found.program) ? 'window' : 'nowhere';
    },
    // desktop.ts asks for the default browser in two cases: for the public download page, and for the file of the
    // wallet page when the window did not ask for it in time. Only the first one gets it. A search that runs ends in
    // the window or in a notice of its own, so nothing is said before that.
    browser: (target) => {
      if (isPublicPage(target)) {
        try {
          run(OPEN, [target]);
        } catch {
          // The wallet page says where the download page is.
        }
      } else if (!endSearch) {
        missed(last, macBrowserPaths(person()).some(exists) ? NO_MAC_WINDOW : NEEDS_BROWSER);
      }
    },
    // A notice cannot wait for a check, so it gets a window only from a browser that is proven already.
    notice: (message) => {
      const browser = macBrowsers(person()).find((b) => exists(b.program) && proof.known(b.app));
      if (browser) {
        try {
          writeNotice(o.noticeFile, o.noticePage(message), o.uid);
          openWindow(browser.program, o.noticeFile, () => box(message));
          return;
        } catch {
          // The message box says it.
        }
      }
      box(message);
    },
  };
}
