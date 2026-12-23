import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join, posix, win32 } from 'node:path';
import type { Params } from '../core/index.ts';
import { InputError } from './amount.ts';
import { WINDOW_DIR, findAppBrowser, openAppWindow } from './appwindow.ts';
import { shippedFile } from './files.ts';
import { ask } from './prompt.ts';
import { REOPEN_HEADER, REOPEN_PATH, UI_PORT, startUiServer } from './server.ts';
import { describeError } from './wallet.ts';

// What the packed program, the one a person downloads, does differently from the program run
// from source: where its files live, which network and node it uses, and the double click start.

export const HOME_ENV = 'LMEOW_WALLET_HOME';
export const OPEN_FILE = 'open-wallet.html';
export const OPEN_FILE_MS = 60_000;
export const NOTICE_FILE = 'notice.html';
// How long the wallet waits for its own window before the default browser shows the page instead.
export const WINDOW_WAIT_MS = 20_000;
// How long after its last page closed the wallet stops. A page that reloads is back sooner.
export const CLOSE_MS = 4000;
export const ALREADY_RUNNING = 'The LMEOW wallet is already running on this computer.';

export function portTaken(port: number): string {
  return `The LMEOW wallet could not start. Another program on this computer uses port ${port}, which the wallet needs. If the wallet is already open, use that window. If it is not, restart the computer and start the wallet again.`;
}

// The person's own data folder for the wallet on each system. LMEOW_WALLET_HOME wins.
export function dataHome(platform: string, env: Record<string, string | undefined>, home: string): string {
  const set = env[HOME_ENV];
  if (set) return set;
  if (platform === 'win32') return win32.join(env.APPDATA || win32.join(home, 'AppData', 'Roaming'), 'LMEOW');
  if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', 'LMEOW');
  const xdg = env.XDG_CONFIG_HOME;
  return posix.join(xdg && posix.isAbsolute(xdg) ? xdg : posix.join(home, '.config'), 'lmeow');
}

// Only this person may open the folder, where the system has such modes.
export function makeDataHome(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export interface Settings {
  network?: string;
  node?: string;
}

// The network and node the program was built for, from scripts/pack/build.json.
export function buildSettings(): Required<Settings> {
  return JSON.parse(shippedFile('pack/build.json').toString('utf8'));
}

// settings.json in the data folder. No file means no settings. A bad file is a plain sentence.
export function readSettings(dir: string): Settings {
  const file = join(dir, 'settings.json');
  if (!existsSync(file)) return {};
  const bad = new InputError(`The settings file ${file} is not valid. It may hold "network" and "node", each as text, and nothing else. Fix it or delete it.`);
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw bad;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad;
  const out: Settings = {};
  for (const [k, x] of Object.entries(v)) {
    if ((k !== 'network' && k !== 'node') || typeof x !== 'string' || x === '') throw bad;
    out[k] = x;
  }
  if (out.node !== undefined && !/^https?:\/\/[^\s/]+/.test(out.node)) throw bad;
  return out;
}

// Flags win over settings.json, and settings.json wins over the build.
export function chooseNetwork(flags: Settings, settings: Settings, build: Required<Settings>): string {
  return flags.network ?? settings.network ?? build.network;
}

// The build's node is used only on the build's network. On another one it is that network's local node.
export function chooseNode(network: string, rpcPort: number, flags: Settings, settings: Settings, build: Required<Settings>): string {
  return flags.node ?? settings.node ?? (network === build.network ? build.node : `http://127.0.0.1:${rpcPort}`);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function openPage(url: string): string {
  const u = escapeHtml(url);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${u}">
<title>LMEOW wallet</title></head>
<body><p>Opening the LMEOW wallet. If nothing happens, <a href="${u}">open it here</a>.</p></body></html>
`;
}

// The page that sends the browser on to the wallet. The address holds the session key, so it goes
// into a file only this person can read and never onto a command line.
export function writeOpenFile(dir: string, url: string): string {
  const file = join(dir, OPEN_FILE);
  rmSync(file, { force: true });
  writeFileSync(file, openPage(url), { mode: 0o600, flag: 'wx' });
  return file;
}

// The program that opens a file with the person's default program. The file is its only argument.
// Windows uses explorer.exe and not cmd /c start, because cmd reads & and % inside a path.
export function openerFor(platform: string, file: string): [string, string[]] {
  if (platform === 'win32') return [win32.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), [file]];
  if (platform === 'darwin') return ['/usr/bin/open', [file]];
  return ['xdg-open', [file]];
}

function openInBrowser(file: string): void {
  const [cmd, args] = openerFor(process.platform, file);
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

// A small page that says one thing, for a start that has no wallet page to say it on.
export function noticePage(message: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>LMEOW wallet</title>
<style>html{background:#080814;color:#f8f6ff;font:18px/1.5 system-ui,"Segoe UI",sans-serif}body{max-width:34rem;margin:18vh auto 0;padding:0 1.5rem}h1{font-size:1.4rem;margin:0 0 1rem}p{margin:0 0 1rem}small{color:#b9b3d6}</style></head>
<body><h1>LMEOW wallet</h1><p>${escapeHtml(message)}</p><p><small>You can close this window.</small></p></body></html>
`;
}

// Where the wallet shows things. The real one uses the wallet's own window when the computer has
// a browser that can make one, and the default browser when it has not.
export interface Screen {
  // Shows the page the file leads to and says where it showed it.
  page(file: string): 'window' | 'browser';
  // Shows the file in the default browser.
  browser(file: string): void;
  // Tells the person one thing.
  notice(message: string): void;
}

function showFile(home: string, file: string): 'window' | 'browser' {
  const browser = findAppBrowser(process.platform, process.env);
  if (browser) {
    try {
      openAppWindow(browser, join(home, WINDOW_DIR), file);
      return 'window';
    } catch {
      // The default browser shows it.
    }
  }
  openInBrowser(file);
  return 'browser';
}

export function realScreen(home: string): Screen {
  return {
    page: (file) => showFile(home, file),
    browser: openInBrowser,
    notice: (message) => {
      try {
        mkdirSync(home, { recursive: true });
        const file = join(home, NOTICE_FILE);
        writeFileSync(file, noticePage(message));
        showFile(home, file);
      } catch {
        // Without a window there is nothing more to do.
      }
    },
  };
}

// Asks the wallet that already runs on this port to show its window again. True when it said it would.
export function askReopen(port: number, ms = 1500): Promise<boolean> {
  return new Promise((done) => {
    const req = request({ host: '127.0.0.1', port, path: REOPEN_PATH, method: 'POST', headers: { [REOPEN_HEADER]: '1', 'content-length': '0' }, timeout: ms }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        if (body.length < 1000) body += c;
      });
      res.on('error', () => done(false));
      res.on('end', () => {
        try {
          done(res.statusCode === 200 && JSON.parse(body).wallet === 'lmeow');
        } catch {
          done(false);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(false));
    req.end();
  });
}

export interface DesktopOptions {
  params: Params;
  walletFile: string;
  nodeUrl: string;
  home: string;
  doorVault?: string;
  open: boolean;
  port?: number;
  openFileMs?: number;
  windowWaitMs?: number;
  closeMs?: number;
  reopenMs?: number;
  // Stands in for the browser in tests.
  opener?: (file: string) => void;
  // Stands in for the whole screen in tests.
  screen?: Screen;
}

export interface Desktop {
  // The open file while it exists, else null.
  openFile(): string | null;
  // Settles when the last wallet page was closed. It never settles when nothing was opened.
  closed: Promise<void>;
  close(): Promise<void>;
}

function screenFor(o: DesktopOptions): Screen {
  if (o.screen) return o.screen;
  const opener = o.opener;
  if (!opener) return realScreen(o.home);
  return {
    page: (file) => {
      opener(file);
      return 'browser';
    },
    browser: () => {},
    notice: () => {},
  };
}

// The double click start. Returns null when the wallet is already running.
export async function startDesktop(o: DesktopOptions): Promise<Desktop | null> {
  const screen = screenFor(o);
  let file: string | null = null;
  let fileTimer: NodeJS.Timeout | null = null;
  let waitTimer: NodeJS.Timeout | null = null;
  let closeTimer: NodeJS.Timeout | null = null;
  let seen = false;
  let over = false;
  let url = '';
  let done: () => void = () => {};
  const closed = new Promise<void>((r) => (done = r));
  const still = (t: NodeJS.Timeout | null): null => {
    if (t) clearTimeout(t);
    return null;
  };
  const drop = () => {
    fileTimer = still(fileTimer);
    if (file) rmSync(file, { force: true });
    file = null;
  };
  // The page holds a connection open while it is shown. No page left means the person closed the wallet.
  const onLive = (pages: number) => {
    if (over) return;
    closeTimer = still(closeTimer);
    if (pages > 0) {
      seen = true;
      waitTimer = still(waitTimer);
      drop();
    } else if (seen && o.open) {
      closeTimer = setTimeout(done, o.closeMs ?? CLOSE_MS);
    }
  };
  const show = (): 'window' | 'browser' => {
    drop();
    file = writeOpenFile(o.home, url);
    fileTimer = setTimeout(drop, o.openFileMs ?? OPEN_FILE_MS);
    fileTimer.unref();
    const where = screen.page(file);
    waitTimer = still(waitTimer);
    if (where === 'window') {
      // A browser that is there but does not come up must not leave the person with nothing.
      // The file is gone as soon as a page asked with the key, so this opens nothing twice.
      waitTimer = setTimeout(() => {
        if (file) screen.browser(file);
      }, o.windowWaitMs ?? WINDOW_WAIT_MS);
      waitTimer.unref();
    }
    return where;
  };
  let ui;
  try {
    ui = await startUiServer({
      params: o.params,
      walletFile: o.walletFile,
      nodeUrl: o.nodeUrl,
      doorVault: o.doorVault,
      port: o.port ?? UI_PORT,
      onKey: drop,
      onLive,
      // A second start asks the running wallet to show itself again.
      onReopen: o.open ? () => void show() : undefined,
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') return null;
    throw e;
  }
  url = ui.url;
  console.log('The LMEOW wallet is running.');
  console.log(`Network ${o.params.name}, node ${o.nodeUrl}.`);
  console.log(`Wallet file ${o.walletFile}`);
  if (o.open) {
    const where = show();
    console.log(where === 'window' ? 'It opened in its own window.' : 'Its page opened in your browser.');
    console.log(`If it did not, open this file in your browser within a minute: ${file}`);
    console.log('Closing the wallet page stops the wallet.');
  } else {
    console.log('Open this address in your browser. The part after # is the key to this session. Do not share it.');
    console.log(`\n  ${ui.url}\n`);
    console.log('Ending this program stops the wallet.');
  }
  process.on('exit', drop);
  const server = ui;
  return {
    openFile: () => file,
    closed,
    close: async () => {
      over = true;
      drop();
      waitTimer = still(waitTimer);
      closeTimer = still(closeTimer);
      process.off('exit', drop);
      await server.close();
    },
  };
}

// A window that a double click opened closes when the program ends. This keeps a message readable.
export async function holdWindow(): Promise<void> {
  if (process.stdin.isTTY) await ask('Press Enter to close this window. ');
}

// Returns true when this start is now the running wallet.
export async function runDesktop(o: DesktopOptions): Promise<boolean> {
  const screen = screenFor(o);
  let d: Desktop | null;
  try {
    d = await startDesktop({ ...o, screen });
  } catch (e) {
    console.error(describeError(e));
    process.exitCode = 1;
    if (o.open) screen.notice(describeError(e));
    await holdWindow();
    return false;
  }
  if (!d) {
    const port = o.port ?? UI_PORT;
    // The wallet that already runs shows its window again. Then this start has nothing left to do.
    if (o.open && (await askReopen(port, o.reopenMs))) return false;
    console.log(ALREADY_RUNNING);
    if (o.open) screen.notice(portTaken(port));
    await holdWindow();
    return false;
  }
  const desktop = d;
  const stop = () => void desktop.close().then(() => process.exit(0));
  void desktop.closed.then(stop);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  return true;
}
