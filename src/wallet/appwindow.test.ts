import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WINDOW_PREFS, appBrowserPaths, appWindowArgs, findAppBrowser, prepareProfile } from './appwindow.ts';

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

test('the first browser that exists is taken, and only on Windows', () => {
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  assert.equal(findAppBrowser('win32', ENV, (p) => p === chrome), chrome);
  assert.equal(findAppBrowser('win32', ENV, () => true), 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.equal(findAppBrowser('win32', ENV, () => false), null);
  assert.equal(findAppBrowser('linux', ENV, () => true), null);
  assert.equal(findAppBrowser('darwin', ENV, () => true), null);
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
