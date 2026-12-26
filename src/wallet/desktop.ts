import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Params } from '../core/index.ts';
import { InputError } from './amount.ts';
import { WINDOW_DIR, findAppBrowser, openAppWindow } from './appwindow.ts';
import { shippedFile } from './files.ts';
import { failureText } from './mac-notice.ts';
import { lockAfterSleep } from './mac-start.ts';
import { macScreen } from './mac-window.ts';
import { ask } from './prompt.ts';
import { dropSecret, makeSecret, readSecret, writeSecret } from './proof.ts';
import { REOPEN_GAP_MS, REOPEN_HEADER, REOPEN_PATH, UI_PORT, startUiServer } from './server.ts';
import type { UiServer } from './server.ts';
import { DOWNLOAD_PAGE, LATEST_EVERY_MS, askBuild, askProven, askToEnd, handOffer, portFree, readLatest } from './update.ts';
import { describeError } from './wallet.ts';

// What the packed program, the one a person downloads, does differently from the program run
// from source: where its files live, which network and node it uses, and the double click start.

export const HOME_ENV = 'LMEOW_WALLET_HOME';
export const OPEN_FILE = 'open-wallet.html';
export const OPEN_FILE_MS = 60_000;
export const NOTICE_FILE = 'notice.html';
// How long the wallet waits for its own window before the default browser shows the page instead.
export const WINDOW_WAIT_MS = 20_000;
// A second start that hears "a window was asked for a moment ago" waits this long for a page to come for the file of
// that moment. When nobody comes it opens the file itself, so that a press never ends with nothing on the screen.
export const SETTLE_MS = 2500;
const SETTLE_STEP_MS = 100;
// On a Mac, while the browser that was started still runs. Its first start after an install can be slow.
export const MAC_WINDOW_WAIT_MS = 90_000;
// How long after its last page closed the wallet stops. A page that reloads is back sooner.
export const CLOSE_MS = 4000;
// How often a wallet without a page looks whether its last work is done, for example a send. It ends only after that.
export const WORK_STEP_MS = 500;
// How long a new wallet waits for the person to close an older one, and how often its waiting page looks again.
export const TAKEOVER_MS = 30 * 60_000;
export const TAKEOVER_STEP_MS = 500;
// After an older wallet said that it ends, how long and how often this start tries to get the port. Another program
// could take it in between, so the steps are short.
const TAKE_MS = 10_000;
const TAKE_STEP_MS = 20;
// When the waiting window says that it still waits.
export const STILL_MS = 60_000;
// How often a start asks for a proof before it decides that there is none. The wallet on the port may have started this moment.
export const PROOF_TRIES = 6;
// How long a start waits for a port that takes the connection and says nothing. A wallet does that while it makes a
// backup signature, which took 5 seconds on the computer it was measured on. A slow computer may need many times that.
export const SILENT_MS = 45_000;
// How long the port may be held by something strange while a start waits for an older wallet to end.
export const STRANGE_MS = 15_000;
// How long the waiting page has to turn into the wallet page before a new window opens.
export const HANDOVER_MS = 5000;
export const CLOSE_OLDER = 'An older LMEOW Wallet is still open in another window. If it is sending a transfer, wait until that is done. Then close the older window. The new wallet opens here about ten seconds later. Do not start the wallet again while you wait.';
export const OLDER_BUSY = 'The older LMEOW Wallet is busy. Look at its window first. Wait for a transfer that is still being sent. If it shows 24 new words, write them on paper and finish there. When it is done, the new wallet opens here by itself. If you close the older window before that, look at the history in the new wallet before you send anything again.';
export const STILL_WAITING = 'Still waiting. If no older wallet is open and nothing happens, restart the computer and open the new file again.';
export const CLOSE_OLDER_HELP = 'If you see no older window, restart the computer and open the new file again.';
export const NEWER_OPEN = 'The new LMEOW Wallet is open in another window. You can close this one.';
const TYPE_NOTHING = 'Do not type a password or your 24 words anywhere until the wallet opens.';
export const WAITED_TOO_LONG = `The wallet did not open. An older LMEOW Wallet or another program on this computer still uses its address. ${TYPE_NOTHING} Restart the computer, then open the new file again.`;
export const NO_WINDOW = 'The LMEOW Wallet is already running on this computer, but it could not show its window. Restart the computer, then start the wallet again.';
export const ALREADY_RUNNING = 'The LMEOW wallet did not start. Its address on this computer is already in use.';

export function portTaken(port: number): string {
  return `Another program on this computer is using the address of the LMEOW Wallet, so the wallet did not open. ${TYPE_NOTHING} Restart the computer, then start the wallet again. The address is port ${port}.`;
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

// The network, node and number of this build, from scripts/pack/build.json.
export function buildSettings(): Required<Settings> & { build: number } {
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
// refresh is the page to go on to and the seconds before that. An empty page name loads this one again.
export function noticePage(message: string, small = 'You can close this window.', refresh?: { after: number; url: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">
${refresh ? `<meta http-equiv="refresh" content="${refresh.after}${refresh.url && `;url=${escapeHtml(refresh.url)}`}">\n` : ''}<title>LMEOW wallet</title>
<style>html{background:#080814;color:#f8f6ff;font:18px/1.5 system-ui,"Segoe UI",sans-serif}body{max-width:34rem;margin:18vh auto 0;padding:0 1.5rem}h1{font-size:1.4rem;margin:0 0 1rem}p{margin:0 0 1rem}small{color:#b9b3d6}</style></head>
<body><h1>LMEOW wallet</h1><p>${escapeHtml(message)}</p><p><small>${escapeHtml(small)}</small></p></body></html>
`;
}

// Where the wallet shows things. The real one uses the wallet's own window when the computer has
// a browser that can make one, and the default browser when it has not. On a Mac there is no default
// browser for the wallet page (mac-window.ts).
export interface Screen {
  // Shows the page the file leads to and says where it showed it.
  page(file: string): 'window' | 'browser' | 'nowhere';
  // Shows the file in the default browser.
  browser(file: string): void;
  // Tells the person one thing.
  notice(message: string): void;
  // Only the screen of a Mac has this.
  mac?: MacWindow;
}

// What a Mac needs to end a wallet that nobody can reach.
export interface MacWindow {
  // How many wallet pages are open.
  live: number;
  // The page could not be shown, and the person was told.
  end: () => void;
  // Starts the wait for the page anew. running: the browser that was started still runs. Otherwise it ended well,
  // because it gave the page to a browser that already ran.
  wait: (running: boolean) => void;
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
  if (process.platform === 'darwin') return macScreen({ home, pageFile: join(home, OPEN_FILE), noticeFile: join(home, NOTICE_FILE), noticePage });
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

// Asks the wallet that already runs on this port to show its window again. True when it proved itself and said it would.
export async function askReopen(port: number, ms = 1500, secret: Buffer | null = null, patience = 0): Promise<boolean> {
  return (await askProven(port, 'POST', REOPEN_PATH, REOPEN_HEADER, '1', secret, ms, patience)).said !== null;
}

// Asks the wallet that already runs for a fresh opening file, so that this program can open the window.
// false means that it wrote none, because a window was asked for a moment ago. null is no answer to this question,
// for example from a program that does not know it.
export async function askOpenFile(port: number, ms = 1500, secret: Buffer | null = null, patience = 0): Promise<boolean | null> {
  const { said } = await askProven(port, 'POST', REOPEN_PATH, REOPEN_HEADER, '2', secret, ms, patience);
  return typeof said?.file === 'boolean' ? said.file : null;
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
  // The number of this build. With it a start takes the place of an older wallet that runs.
  build?: number;
  // Where the newest build number is read, or nothing for no update notice.
  latestUrl?: string | null;
  takeoverMs?: number;
  handoverMs?: number;
  strangeMs?: number;
  silentMs?: number;
  stillMs?: number;
  settleMs?: number;
  // How long an offer waits for the page of a window that was asked for (server.ts).
  comingMs?: number;
  // The text of the pay link this start came from. It is only ever an offer for a review.
  payOffer?: string;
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
  let ui: UiServer;
  const endAfterWork = () => {
    if (ui.working() > 0) closeTimer = setTimeout(endAfterWork, WORK_STEP_MS);
    else done();
  };
  // The page holds a connection open while it is shown. No page left means the person closed the wallet.
  let had = 0;
  const onLive = (pages: number) => {
    // A page that closed says nothing about a window that is still opening, so that one keeps its file. A Mac goes
    // the way it always went.
    const came = pages > had || !!screen.mac;
    had = pages;
    if (over) return;
    if (screen.mac) screen.mac.live = pages;
    closeTimer = still(closeTimer);
    if (pages > 0) {
      seen = true;
      if (came) {
        waitTimer = still(waitTimer);
        drop();
      }
    } else if (seen && o.open) {
      closeTimer = setTimeout(endAfterWork, o.closeMs ?? CLOSE_MS);
    }
  };
  const freshFile = (): string => {
    drop();
    file = writeOpenFile(o.home, url);
    fileTimer = setTimeout(drop, o.openFileMs ?? OPEN_FILE_MS);
    fileTimer.unref();
    return file;
  };
  // A browser that is there but does not come up must not leave the person with nothing.
  // The file is gone as soon as a page asked with the key, so this opens nothing twice.
  const waitForWindow = () => {
    waitTimer = still(waitTimer);
    waitTimer = setTimeout(() => {
      if (file) screen.browser(file);
    }, o.windowWaitMs ?? WINDOW_WAIT_MS);
    waitTimer.unref();
  };
  const show = (): 'window' | 'browser' | 'nowhere' => {
    const where = screen.page(freshFile());
    waitTimer = still(waitTimer);
    if (where === 'window' && screen.mac) screen.mac.wait(true);
    else if (where === 'window') waitForWindow();
    return where;
  };
  let newer = false;
  const secret = makeSecret();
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
      // On Windows the second start opens the window itself, because only its window comes to the front.
      onOpenFile: o.open && !screen.mac ? () => {
        freshFile();
        waitForWindow();
      } : undefined,
      // Every start opens one more window, and the older ones end. Not on a Mac.
      oneWindow: o.open && !screen.mac,
      comingMs: o.comingMs,
      build: o.build,
      secret,
      onQuit: o.open ? done : undefined,
      update: { ready: () => newer, open: () => screen.browser(DOWNLOAD_PAGE) },
      payOffer: o.payOffer,
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') return null;
    throw e;
  }
  // Only the wallet that has the port writes the file, so a second start never spoils the first one's.
  // Nothing was answered yet: no request is read before this step is over.
  try {
    writeSecret(o.home, secret);
  } catch (e) {
    await ui.close();
    throw e;
  }
  const forget = () => {
    drop();
    dropSecret(o.home, secret);
  };
  url = ui.url;
  const session = ui.session;
  const endSleepWatch = lockAfterSleep(process.platform, () => session.lock());
  console.log('The LMEOW wallet is running.');
  console.log(`Network ${o.params.name}, node ${o.nodeUrl}.`);
  console.log(`Wallet file ${o.walletFile}`);
  const mac = screen.mac;
  if (mac) {
    // Another window of this wallet may be open, for example when a second start asked for one more.
    mac.end = () => {
      if (over) return;
      drop();
      if (mac.live > 0) return;
      closeTimer = still(closeTimer);
      endAfterWork();
    };
    // The file has to stay until the wait is over, so this wait takes the place of the file's own timer.
    mac.wait = (running) => {
      if (over || !file) return;
      fileTimer = still(fileTimer);
      waitTimer = still(waitTimer);
      waitTimer = setTimeout(() => {
        if (file) screen.browser(file);
        drop();
      }, o.windowWaitMs ?? (running ? MAC_WINDOW_WAIT_MS : WINDOW_WAIT_MS));
      waitTimer.unref();
    };
  }
  if (o.open && mac) {
    // Nobody is told to open the file by hand, because that would be the everyday browser.
    console.log(show() === 'window' ? 'It opened in its own window.' : 'It could not open its window, so it ends.');
  } else if (o.open) {
    const where = show();
    console.log(where === 'window' ? 'It opened in its own window.' : 'Its page opened in your browser.');
    console.log(`If it did not, open this file in your browser within a minute: ${file}`);
    console.log('Closing the wallet page stops the wallet.');
  } else {
    console.log('Open this address in your browser. The part after # is the key to this session. Do not share it.');
    console.log(`\n  ${ui.url}\n`);
    console.log('Ending this program stops the wallet.');
  }
  process.on('exit', forget);
  let latestTimer: NodeJS.Timeout | null = null;
  if (o.latestUrl && o.build !== undefined) {
    const [where, mine] = [o.latestUrl, o.build];
    const look = async () => {
      const n = await readLatest(where);
      if (n !== null) newer = n > mine;
    };
    void look();
    latestTimer = setInterval(() => void look(), LATEST_EVERY_MS);
    latestTimer.unref();
  }
  const server = ui;
  return {
    openFile: () => file,
    closed,
    close: async () => {
      over = true;
      // Before the port is free, so the file of the next wallet is never touched.
      forget();
      waitTimer = still(waitTimer);
      closeTimer = still(closeTimer);
      if (latestTimer) clearInterval(latestTimer);
      process.off('exit', forget);
      endSleepWatch();
      await server.close();
    },
  };
}

// A window that a double click opened closes when the program ends. This keeps a message readable.
export async function holdWindow(): Promise<void> {
  if (process.stdin.isTTY) await ask('Press Enter to close this window. ');
}

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// The window that asks the person to close the older wallet. Its page loads itself again every second,
// so it turns into the wallet page when the port is free. The page is replaced whole, never half written.
class WaitingWindow {
  private readonly file: string;
  private readonly drop: () => void;
  private readonly stillMs: number;
  private readonly from = Date.now();
  private shown = '';

  constructor(home: string, stillMs: number) {
    this.stillMs = stillMs;
    this.file = join(home, `update-${process.pid}.html`);
    this.drop = () => rmSync(this.file, { force: true });
  }

  write(page: string): void {
    const part = `${this.file}.new`;
    try {
      writeFileSync(part, page, { mode: 0o600 });
      renameSync(part, this.file);
    } catch {
      rmSync(part, { force: true });
    }
  }

  open(screen: Screen, busy: boolean): void {
    process.on('exit', this.drop);
    this.say(busy);
    screen.page(this.file);
  }

  // What the person can do now. busy: the older wallet proved itself and said so.
  say(busy: boolean): void {
    const small = Date.now() - this.from >= this.stillMs ? STILL_WAITING : busy ? '' : CLOSE_OLDER_HELP;
    const page = noticePage(busy ? OLDER_BUSY : CLOSE_OLDER, small, { after: 1, url: '' });
    if (page !== this.shown) this.write(page);
    this.shown = page;
  }

  // Sends the window on to the wallet page. A window that was closed or is slow is replaced by a new one.
  screen(real: Screen, ms: number): Screen {
    let first = true;
    return {
      page: (file) => {
        if (!first) return real.page(file);
        first = false;
        this.write(noticePage('The new LMEOW Wallet opens now.', '', { after: 0, url: pathToFileURL(file).href }));
        setTimeout(() => {
          this.end(NEWER_OPEN);
          if (existsSync(file)) real.page(file);
        }, ms).unref();
        return 'window';
      },
      browser: (file) => real.browser(file),
      notice: (message) => real.notice(message),
    };
  }

  // The last thing the window says. The file goes a little later, when the window has read it.
  end(message: string): void {
    this.write(noticePage(message));
    setTimeout(() => {
      this.drop();
      process.off('exit', this.drop);
    }, 5000).unref();
  }
}

const patience = (o: DesktopOptions): number => o.silentMs ?? SILENT_MS;

// Who holds the port. Only a proof makes it a wallet (proof.ts). The secret is read again before every question,
// because the wallet on the port may have written it a moment ago. The patience counts for all tries together.
async function whoRuns(o: DesktopOptions, port: number): Promise<number | 'free' | 'other'> {
  const end = Date.now() + patience(o);
  for (let i = 1; ; i++) {
    const runs = await askBuild(port, o.reopenMs, readSecret(o.home), end - Date.now());
    if (runs !== 'other' || i >= PROOF_TRIES || Date.now() >= end) return runs;
    await pause(TAKEOVER_STEP_MS);
  }
}

// Waits while the opening file is there, at most ms. True when it is still there at the end, so no page came for it.
async function staysThere(file: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (existsSync(file)) {
    if (Date.now() >= end) return true;
    await pause(SETTLE_STEP_MS);
  }
  return false;
}

// A start from a pay link that finds a wallet of ours gives it the offer. What the wallet does not take is dropped.
async function handOver(o: DesktopOptions, port: number): Promise<void> {
  if (o.payOffer !== undefined) await handOffer(port, o.payOffer, o.reopenMs, readSecret(o.home), patience(o));
}

// Takes the port as soon as the older wallet, which said yes, lets go of it.
async function takeNow(o: DesktopOptions, screen: Screen): Promise<Desktop | null> {
  const end = Date.now() + TAKE_MS;
  for (;;) {
    const d = await startDesktop({ ...o, screen });
    if (d || Date.now() >= end) return d;
    await pause(TAKE_STEP_MS);
  }
}

// The port is taken. There are four cases, and none of them ends in silence unless the running wallet proved itself.
// (a) It proves itself and is the same build or a newer one: its window opens, and this start is done.
//     This start opens the window from a file the running wallet writes, because Windows shows it in front only then.
//     On a Mac, and when the running wallet does not know that question, the running wallet opens it.
//     When there is no window to show, a notice says so. The offer of a pay link goes to it after the question for
//     the window and before the window opens. From that question on the running wallet keeps an offer for the new
//     window, so the older one cannot fetch it. On a Mac the offer goes first.
// (b) It proves itself and is older: it is asked to end, and this start takes its place. While it has work that must
//     not be cut off it says that it is busy. The waiting window tells the person, and it is asked again until it ends.
// (c) It proves nothing and looks like the published wallet, which has no secret: the waiting window, as in (b).
//     When it never ends, the notice of (d) follows.
// (d) Anything else: a notice says that another program uses the wallet's address, that the wallet did not open,
//     and that no password and no words may be typed until it does. That program is sent nothing but the questions.
//     The offer of a pay link is dropped.
// In (b) and (c) the offer waits in this program and is in its place when this program has the port.
// No process is ever ended by force. 'over' means the person was told or the wallet that runs shows itself.
// null is case (d), and the caller tells the person.
async function takeOver(o: DesktopOptions, screen: Screen, port: number): Promise<Desktop | 'over' | null> {
  const build = o.build ?? 0;
  let busy = false;
  let runs: number | 'free' | 'other' = 'other';
  for (let i = 0; i < 3; i++) {
    runs = await whoRuns(o, port);
    if (runs === 'free') {
      const d = await startDesktop({ ...o, screen });
      if (d) return d;
      continue;
    }
    if (runs === 'other') return null;
    if (runs === 0) break;
    if (runs < build) {
      const said = await askToEnd(port, build, o.reopenMs, readSecret(o.home), patience(o));
      busy = said === 'busy';
      if (said !== 'yes') break;
      const d = await takeNow(o, screen);
      if (d) return d;
      // Something else was faster. The next round finds out what it is.
      continue;
    }
    const file = join(o.home, OPEN_FILE);
    let handed = false;
    const hand = async () => {
      if (!handed) await handOver(o, port);
      handed = true;
    };
    if (screen.mac) await hand();
    // Two turns at most. The second one is for a file that went away between the answer and the look of this program.
    for (let turn = 0; !screen.mac && turn < 2; turn++) {
      const wrote = await askOpenFile(port, o.reopenMs, readSecret(o.home), patience(o));
      // No answer to this question. The running wallet opens the window itself, as it always did.
      if (wrote === null) break;
      await hand();
      // The running wallet wrote no new file, because a window was asked for a moment ago. When a page comes for the
      // file of that moment, that window is there and this start is done. When nobody comes, for example because the
      // answer to an earlier question was lost, this start opens the file. So the press does not end in silence.
      if (!wrote && !(await staysThere(file, o.settleMs ?? SETTLE_MS))) return 'over';
      if (existsSync(file)) {
        if (screen.page(file) === 'nowhere') {
          screen.notice(NO_WINDOW);
          await holdWindow();
        }
        return 'over';
      }
      // The file went away in this very moment. After the gap the running wallet writes a new one.
      await pause(REOPEN_GAP_MS);
    }
    if (await askReopen(port, o.reopenMs, readSecret(o.home), patience(o))) {
      await hand();
      return 'over';
    }
    // It may have ended between the two questions.
    if (await portFree(port)) continue;
    await hand();
    screen.notice(NO_WINDOW);
    await holdWindow();
    return 'over';
  }
  if (typeof runs !== 'number' || (runs > 0 && runs >= build)) return null;
  const waiting = new WaitingWindow(o.home, o.stillMs ?? STILL_MS);
  waiting.open(screen, busy);
  const turned = waiting.screen(screen, o.handoverMs ?? HANDOVER_MS);
  if (screen.mac) turned.mac = screen.mac;
  // The waiting window may be closed by now, so the last word also comes in a window of its own.
  const giveUp = async (message: string): Promise<'over'> => {
    waiting.end(message);
    screen.notice(message);
    await pause(3000);
    return 'over';
  };
  const end = Date.now() + (o.takeoverMs ?? TAKEOVER_MS);
  let strangeSince: number | null = null;
  while (Date.now() < end) {
    await pause(TAKEOVER_STEP_MS);
    const free = await startDesktop({ ...o, screen: turned });
    if (free) return free;
    const asked = Date.now();
    const now = await askBuild(port, o.reopenMs, readSecret(o.home), Math.min(patience(o), end - asked));
    // Another start of the new file may have been first.
    if (typeof now === 'number' && now > 0 && now >= build) {
      await handOver(o, port);
      waiting.end(NEWER_OPEN);
      await pause(3000);
      return 'over';
    }
    // It may be done with its work by now.
    if (typeof now === 'number') {
      const said = now > 0 ? await askToEnd(port, build, o.reopenMs, readSecret(o.home)) : 'no';
      const d = said === 'yes' ? await takeNow(o, turned) : null;
      if (d) return d;
      // Silence says nothing new, so the window keeps its text.
      if (said !== 'silent') busy = said === 'busy';
    }
    waiting.say(busy);
    // The older wallet ended and something else took its place, or the port stayed silent until the patience was over.
    if (now !== 'other') strangeSince = null;
    else if (Date.now() - (strangeSince ??= asked) >= (o.strangeMs ?? STRANGE_MS)) return giveUp(portTaken(port));
  }
  return giveUp(WAITED_TOO_LONG);
}

// Returns true when this start is now the running wallet.
export async function runDesktop(o: DesktopOptions): Promise<boolean> {
  const screen = screenFor(o);
  const port = o.port ?? UI_PORT;
  let d: Desktop | null;
  try {
    d = await startDesktop({ ...o, screen });
    if (!d && o.open) {
      const t = await takeOver(o, screen, port);
      if (t === 'over') return false;
      d = t;
    }
  } catch (e) {
    console.error(describeError(e));
    process.exitCode = 1;
    if (o.open) screen.notice(screen.mac ? failureText(e) : describeError(e));
    await holdWindow();
    return false;
  }
  if (!d) {
    console.log(ALREADY_RUNNING);
    if (o.open) screen.notice(portTaken(port));
    else {
      const runs = await whoRuns(o, port);
      if (runs === 'other' || runs === 0) console.log(portTaken(port));
    }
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
