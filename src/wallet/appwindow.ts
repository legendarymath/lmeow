import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { browserProof } from './win-signature.ts';
import type { BrowserProof } from './win-signature.ts';

// The wallet's own window on Windows. A Chromium browser that is already on the computer shows the
// wallet page in a window without tabs or an address bar. It uses a profile of its own inside the
// wallet's data folder. That profile has no extensions and no saved logins, and it shares nothing
// with the person's everyday browser. Nothing is downloaded and nothing is installed for it.

export const WINDOW_DIR = 'window';

export const APPS = [
  ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
  ['Google', 'Chrome', 'Application', 'chrome.exe'],
  ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'],
];

// Where Edge, Chrome and Brave live. Edge comes with Windows 10 and 11.
// The folders only an administrator can write come first, the person's own folder last.
export function appBrowserPaths(env: Record<string, string | undefined>): string[] {
  const roots: string[] = [];
  for (const r of [env['ProgramFiles(x86)'], env.ProgramFiles, env.ProgramW6432, env.LOCALAPPDATA]) {
    if (r && win32.isAbsolute(r) && !roots.includes(r)) roots.push(r);
  }
  const own = env.LOCALAPPDATA;
  const shared = roots.filter((r) => r !== own);
  const out: string[] = [];
  for (const group of [shared, roots.filter((r) => r === own)]) {
    for (const app of APPS) for (const root of group) out.push(win32.join(root, ...app));
  }
  return out;
}

const realProof = browserProof();

// Any program of this account can write there, so nothing but the signature says who made a file in it.
function inOwnFolder(env: Record<string, string | undefined>, file: string): boolean {
  const own = env.LOCALAPPDATA;
  if (!own || !win32.isAbsolute(own)) return false;
  const rest = win32.relative(own, file);
  return !win32.isAbsolute(rest) && rest.split('\\')[0] !== '..';
}

// The first browser that is there and that passes the check of its signature (win-signature.ts). One that does not
// pass is treated as if it were not there. In the folders only an administrator can write, a browser passes unless
// Windows refuses it, so a slow computer keeps its window. In the person's own folder it passes only when it is proven.
// Otherwise a program of this account could put its own file there and hold the check up until the time is over.
export function findAppBrowser(platform: string, env: Record<string, string | undefined>, exists: (p: string) => boolean = existsSync, proof: BrowserProof = realProof): string | null {
  if (platform !== 'win32') return null;
  return appBrowserPaths(env).find((p) => {
    if (!exists(p)) return false;
    const verdict = proof.check(p, env);
    return verdict === 'proven' || (verdict === 'unknown' && !inOwnFolder(env, p));
  }) ?? null;
}

// The file's address is the only thing about the page that reaches the command line.
// The session key is inside the file, never here.
export function appWindowArgs(profile: string, file: string): string[] {
  return [
    `--app=${pathToFileURL(file).href}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-mode',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-features=Translate',
    '--disk-cache-size=10485760',
    '--window-size=1180,860',
  ];
}

// The browser must never offer to remember what is typed into the wallet.
export const WINDOW_PREFS = {
  credentials_enable_service: false,
  credentials_enable_autosignin: false,
  profile: { password_manager_enabled: false },
  autofill: { profile_enabled: false, credit_card_enabled: false },
  translate: { enabled: false },
};

// Writes the settings above into a profile that has none yet. An existing profile is left alone.
export function prepareProfile(profile: string): void {
  const dir = join(profile, 'Default');
  mkdirSync(dir, { recursive: true });
  const prefs = join(dir, 'Preferences');
  if (!existsSync(prefs)) writeFileSync(prefs, JSON.stringify(WINDOW_PREFS));
}

// Starts the browser on the file and lets go of it. The wallet learns that the window is open,
// and later that it closed, from the page itself (see ALIVE_PATH in server.ts).
export function openAppWindow(browser: string, profile: string, file: string): void {
  prepareProfile(profile);
  const child = spawn(browser, appWindowArgs(profile, file), { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
}
