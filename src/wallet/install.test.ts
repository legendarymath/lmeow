import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_EXE, INSTALL_ENV, SHORTCUT_ENV, SHORTCUT_SCRIPT, copySelf, installDir, installSelf, makeShortcuts, shortcutCommand } from './install.ts';
import { linkCalls } from './protocol.ts';

const WIN = process.platform !== 'win32' && 'the install runs on Windows only';

test('the install folder is the person\'s own Programs folder, or the one that is named', () => {
  assert.equal(installDir({ LOCALAPPDATA: 'C:\\Users\\cat\\AppData\\Local' }), 'C:\\Users\\cat\\AppData\\Local\\Programs\\LMEOW Wallet');
  assert.equal(installDir({ LOCALAPPDATA: 'C:\\x', [INSTALL_ENV]: 'D:\\apps\\w' }), 'D:\\apps\\w');
  assert.equal(installDir({}), null);
  assert.equal(installDir({ LOCALAPPDATA: 'not\\a\\full\\path' }), null);
  assert.equal(installDir({ LOCALAPPDATA: 'C:\\x', [INSTALL_ENV]: 'relative' }), null);
});

test('the first start copies the program, a second start copies nothing, a newer download replaces the copy', { skip: WIN }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-install-'));
  try {
    const self = join(dir, 'LMEOW-Wallet-win-x64.exe');
    writeFileSync(self, Buffer.from('first program bytes'));
    // The mark Windows puts on a downloaded file. A plain copy would carry it along.
    let marked = true;
    try {
      writeFileSync(`${self}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
    } catch {
      marked = false;
    }
    const env = { [INSTALL_ENV]: join(dir, 'Programs', 'LMEOW Wallet') };
    const a = copySelf(self, env)!;
    assert.deepEqual(a, { exe: join(env[INSTALL_ENV], APP_EXE), copied: true, first: true });
    assert.deepEqual(readFileSync(a.exe), readFileSync(self));
    assert.ok(Math.abs(statSync(a.exe).mtimeMs - statSync(self).mtimeMs) < 2000, 'the copy keeps the time of the download');
    if (marked) assert.equal(existsSync(`${a.exe}:Zone.Identifier`), false, 'the copy does not carry the download mark');
    assert.equal(existsSync(`${a.exe}.new`), false);

    assert.deepEqual(copySelf(self, env), { exe: a.exe, copied: false, first: false });
    assert.deepEqual(copySelf(a.exe, env), { exe: a.exe, copied: false, first: false }, 'the installed copy does not copy itself');
    assert.deepEqual(copySelf(a.exe.toUpperCase(), env), { exe: a.exe, copied: false, first: false });

    writeFileSync(self, Buffer.from('a newer and longer program'));
    assert.deepEqual(copySelf(self, env), { exe: a.exe, copied: true, first: false });
    assert.equal(readFileSync(a.exe, 'utf8'), 'a newer and longer program');

    // Same size, later time: still a different download.
    writeFileSync(self, Buffer.from('A NEWER AND LONGER PROGRAM'));
    const later = new Date(Date.now() + 60_000);
    utimesSync(self, later, later);
    assert.equal(copySelf(self, env)!.copied, true);
    assert.equal(readFileSync(a.exe, 'utf8'), 'A NEWER AND LONGER PROGRAM');
    assert.equal(copySelf(self, {}), null, 'with nowhere to go nothing is copied');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the shortcut script is one line, takes its paths from the environment and runs in Windows\' own PowerShell', () => {
  assert.equal(SHORTCUT_SCRIPT.trimEnd().includes('\n'), false, 'one line, so PowerShell runs it as it reads it');
  assert.ok(SHORTCUT_SCRIPT.endsWith('\n'));
  assert.ok(SHORTCUT_SCRIPT.includes('$env:LMEOW_SC_TARGET'));
  assert.ok(!/[A-Za-z]:\\/.test(SHORTCUT_SCRIPT), 'no path is written into the script');
  const [cmd, args] = shortcutCommand({ SystemRoot: 'C:\\Windows' });
  assert.equal(cmd, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(args, ['-NoProfile', '-NonInteractive', '-Command', '-']);
  assert.ok(!args.some((a) => /encoded|bypass|hidden/i.test(a)));
});

test('the first start makes one shortcut that points at the copy and shows its icon', { skip: WIN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-install-'));
  try {
    const self = join(dir, 'download', 'LMEOW-Wallet-win-x64.exe');
    const links = join(dir, 'Büro desk & top');
    mkdirSync(join(dir, 'download'));
    mkdirSync(links);
    writeFileSync(self, Buffer.from('program'));
    const env = { ...process.env, [INSTALL_ENV]: join(dir, 'Programs', 'LMEOW Wallet'), [SHORTCUT_ENV]: links };
    const r = (await installSelf(self, 'win32', env))!;
    assert.equal(r.copied, true);
    assert.equal(r.shortcuts, true, 'PowerShell made the shortcut');
    const link = readFileSync(join(links, 'LMEOW Wallet.lnk'));
    assert.ok(link.includes(Buffer.from(`${r.exe},0`, 'utf16le')) || link.includes(Buffer.from(r.exe, 'utf16le')), 'the shortcut names the installed program as its icon');
    assert.ok(link.includes(Buffer.from(env[INSTALL_ENV], 'utf16le')), 'the shortcut starts in the install folder');

    rmSync(join(links, 'LMEOW Wallet.lnk'));
    const again = (await installSelf(self, 'win32', env))!;
    assert.deepEqual(again, { exe: r.exe, copied: false, shortcuts: false });
    assert.equal(existsSync(join(links, 'LMEOW Wallet.lnk')), false, 'a shortcut the person deleted is not made again');
    assert.equal(await installSelf(self, 'linux', env), null);
    assert.equal(await makeShortcuts(r.exe, { ...env, SystemRoot: join(dir, 'no-windows-here') }), false, 'a missing PowerShell is a quiet no');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A folder without Windows in it, so neither PowerShell nor reg.exe can be found, whatever the code under test does.
async function withInstall(f: (p: { self: string; exe: string; env: Record<string, string>; calls: [string, string[]][]; run: (file: string, args: string[]) => Promise<void> }) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-install-'));
  try {
    const self = join(dir, 'LMEOW-Wallet-win-x64.exe');
    writeFileSync(self, 'program');
    const apps = join(dir, 'Programs', 'LMEOW Wallet');
    const calls: [string, string[]][] = [];
    const run = async (file: string, args: string[]) => void calls.push([file, args]);
    await f({ self, exe: join(apps, APP_EXE), env: { [INSTALL_ENV]: apps, [SHORTCUT_ENV]: dir, SystemRoot: join(dir, 'no-windows-here') }, calls, run });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the links lead to the installed program after a copy, and again when it is already there', { skip: WIN }, () => withInstall(async (p) => {
  const reg = join(p.env.SystemRoot, 'System32', 'reg.exe');
  const wanted = linkCalls(p.exe).map((args) => [reg, args]);
  assert.deepEqual(await installSelf(p.self, 'win32', p.env, { build: 2, run: p.run }), { exe: p.exe, copied: true, shortcuts: false, links: { registered: true } });
  assert.deepEqual(p.calls, wanted);
  assert.equal(p.calls[2][1][6], `"${p.exe}" "%1"`);
  assert.ok(!JSON.stringify(p.calls).includes('LMEOW-Wallet-win-x64.exe'), 'the downloaded file is never named');

  // The same download again, then the installed program itself.
  for (const start of [p.self, p.exe]) {
    p.calls.length = 0;
    assert.deepEqual(await installSelf(start, 'win32', p.env, { build: 2, run: p.run }), { exe: p.exe, copied: false, shortcuts: false, links: { registered: true } });
    assert.deepEqual(p.calls, wanted);
  }

  // An older download is opened while a newer build is installed.
  p.calls.length = 0;
  writeFileSync(p.self, 'an older program');
  assert.equal((await installSelf(p.self, 'win32', p.env, { build: 1, run: p.run }))!.copied, false);
  assert.equal(readFileSync(p.exe, 'utf8'), 'program');
  assert.deepEqual(p.calls, wanted);
}));

test('a test install without a runner of its own registers no links', { skip: WIN }, () => withInstall(async (p) => {
  assert.deepEqual(await installSelf(p.self, 'win32', p.env, { build: 1 }), { exe: p.exe, copied: true, shortcuts: false });
  assert.deepEqual(await installSelf(p.self, 'win32', p.env, { build: 1 }), { exe: p.exe, copied: false, shortcuts: false });
}));

test('the install is the same when the links cannot be registered', { skip: WIN }, () => withInstall(async (p) => {
  const r = await installSelf(p.self, 'win32', p.env, { build: 1, run: () => { throw new Error('no'); } });
  assert.equal(r!.copied, true);
  assert.equal(r!.links!.registered, false);
  assert.equal(readFileSync(p.exe, 'utf8'), 'program');
  assert.equal(await installSelf(p.self, 'linux', p.env, { run: p.run }), null);
  assert.deepEqual(p.calls, []);
}));
