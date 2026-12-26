import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WINDOW_PREFS, appBrowserPaths, appWindowArgs, findAppBrowser, prepareProfile } from './appwindow.ts';
import type { BrowserProof, Verdict } from './win-signature.ts';

const ENV = { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files', ProgramW6432: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\cat\\AppData\\Local' };

test('browsers are looked for in the shared program folders first and in the person\'s own folder last', () => {
  const paths = appBrowserPaths(ENV);
  assert.equal(paths[0], 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.equal(paths[1], 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.equal(new Set(paths).size, paths.length, 'no folder twice');
  const firstOwn = paths.findIndex((p) => p.startsWith(ENV.LOCALAPPDATA));
  assert.ok(firstOwn > 0);
  assert.ok(paths.slice(firstOwn).every((p) => p.startsWith(ENV.LOCALAPPDATA)), 'own folder only at the end');
  assert.ok(paths.some((p) => p.endsWith('chrome.exe')) && paths.some((p) => p.endsWith('brave.exe')));
  assert.deepEqual(appBrowserPaths({ ProgramFiles: 'relative\\path' }), [], 'a folder that is not a full path is not used');
});

// Stands in for the signature check and notes what it was asked.
function says(verdict: (file: string) => Verdict): BrowserProof & { asked: string[] } {
  const asked: string[] = [];
  return { asked, check: (file) => (asked.push(file), verdict(file)) };
}

test('the first browser that exists is taken, and only on Windows', () => {
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const yes = says(() => 'proven');
  assert.equal(findAppBrowser('win32', ENV, (p) => p === chrome, yes), chrome);
  assert.deepEqual(yes.asked, [chrome], 'only a file that is there is checked');
  assert.equal(findAppBrowser('win32', ENV, () => true, yes), edge);
  assert.deepEqual(yes.asked, [chrome, edge], 'nothing behind the first good one is checked');
  yes.asked.length = 0;
  assert.equal(findAppBrowser('win32', ENV, () => false, yes), null);
  assert.equal(findAppBrowser('linux', ENV, () => true, yes), null);
  assert.equal(findAppBrowser('darwin', ENV, () => true, yes), null);
  assert.deepEqual(yes.asked, []);
});

test('a refused browser is skipped, no answer uses it as before, and with all refused there is none', () => {
  const [edge, edge2, chrome] = appBrowserPaths(ENV);
  const skip = says((f) => (f === edge ? 'refused' : 'proven'));
  assert.equal(findAppBrowser('win32', ENV, (p) => p === edge || p === chrome, skip), chrome);
  assert.deepEqual(skip.asked, [edge, chrome]);
  assert.equal(findAppBrowser('win32', ENV, () => true, says((f) => (f === edge ? 'refused' : 'unknown'))), edge2);
  assert.equal(findAppBrowser('win32', ENV, () => true, says(() => 'unknown')), edge, 'as if nothing had been checked');
  const none = says(() => 'refused');
  assert.equal(findAppBrowser('win32', ENV, () => true, none), null);
  assert.deepEqual(none.asked, appBrowserPaths(ENV), 'every browser was tried');
});

test('in the person\'s own folder a browser is used only when it is proven', () => {
  const [edge] = appBrowserPaths(ENV);
  const own = `${ENV.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`;
  const only = (p: string, verdict: Verdict, env: Record<string, string> = ENV) => findAppBrowser('win32', env, (f) => f === p, says(() => verdict));
  assert.equal(only(own, 'unknown'), null, 'a planted file that holds the check up is not started');
  assert.equal(only(own, 'refused'), null);
  assert.equal(only(own, 'proven'), own);
  assert.equal(only(edge, 'unknown'), edge, 'a slow computer keeps its window');
  // The same folder under another spelling is still the person's own.
  const other = 'c:\\users\\CAT\\AppData\\Local\\';
  assert.equal(only('c:\\users\\CAT\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe', 'unknown', { ...ENV, ProgramFiles: other }), null);
  // A folder whose name only begins the same is not.
  const beside = 'C:\\Users\\cat\\AppData\\Local2';
  assert.equal(only(`${beside}\\Google\\Chrome\\Application\\chrome.exe`, 'unknown', { ...ENV, ProgramFiles: beside }), `${beside}\\Google\\Chrome\\Application\\chrome.exe`);
});

test('the window gets its own profile, and only the file\'s address reaches the command line', { skip: process.platform !== 'win32' && 'file addresses are tested on Windows' }, () => {
  const args = appWindowArgs('C:\\Users\\cat\\AppData\\Roaming\\LMEOW\\window', 'C:\\Users\\cat\\AppData\\Roaming\\LMEOW\\open wallet.html');
  assert.equal(args[0], '--app=file:///C:/Users/cat/AppData/Roaming/LMEOW/open%20wallet.html');
  assert.equal(args[1], '--user-data-dir=C:\\Users\\cat\\AppData\\Roaming\\LMEOW\\window');
  assert.ok(args.includes('--no-first-run') && args.includes('--disable-extensions') && args.includes('--disable-sync'));
  assert.ok(!args.join(' ').includes('#'), 'no page address with a key');
  assert.ok(!args.join(' ').includes('127.0.0.1'));
});

test('a new profile is told never to save passwords, and an existing profile is left alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-window-'));
  try {
    const profile = join(dir, 'window');
    prepareProfile(profile);
    const file = join(profile, 'Default', 'Preferences');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), WINDOW_PREFS);
    assert.equal(WINDOW_PREFS.credentials_enable_service, false);
    assert.equal(WINDOW_PREFS.profile.password_manager_enabled, false);
    writeFileSync(file, '{"kept":true}');
    prepareProfile(profile);
    assert.equal(readFileSync(file, 'utf8'), '{"kept":true}');
    assert.ok(existsSync(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
