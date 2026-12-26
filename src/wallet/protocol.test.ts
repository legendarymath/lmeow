import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerLinks, regProgram } from './protocol.ts';

// Every call in this file brings its own runner, so the real reg.exe never runs.
const EXE = 'C:\\Users\\Büro cat & co\\AppData\\Local\\Programs\\LMEOW Wallet\\LMEOW Wallet.exe';
const ENV = { SystemRoot: 'D:\\Win' };

function recorder(failAt = 0) {
  const calls: [string, string[]][] = [];
  const run = async (file: string, args: string[]) => {
    calls.push([file, args]);
    if (calls.length === failAt) throw new Error('exit 1');
  };
  return { calls, run };
}

test('three calls of reg.exe register the link type for this person', async () => {
  const r = recorder();
  assert.deepEqual(await registerLinks(EXE, 'win32', ENV, r.run), { registered: true });
  const reg = 'D:\\Win\\System32\\reg.exe';
  assert.deepEqual(r.calls, [
    [reg, ['add', 'HKCU\\Software\\Classes\\lmeow', '/ve', '/t', 'REG_SZ', '/d', 'URL:LMEOW Wallet', '/f']],
    [reg, ['add', 'HKCU\\Software\\Classes\\lmeow', '/v', 'URL Protocol', '/t', 'REG_SZ', '/d', '', '/f']],
    [reg, ['add', 'HKCU\\Software\\Classes\\lmeow\\shell\\open\\command', '/ve', '/t', 'REG_SZ', '/d', '"C:\\Users\\Büro cat & co\\AppData\\Local\\Programs\\LMEOW Wallet\\LMEOW Wallet.exe" "%1"', '/f']],
  ]);
});

test('reg.exe is always named by its full path', () => {
  assert.equal(regProgram({}), 'C:\\Windows\\System32\\reg.exe');
  assert.equal(regProgram({ SystemRoot: '' }), 'C:\\Windows\\System32\\reg.exe');
  assert.equal(regProgram({ SystemRoot: 'relative' }), 'C:\\Windows\\System32\\reg.exe');
});

for (const [name, exe, why] of [
  ['a relative path', 'Programs\\LMEOW Wallet.exe', /not a full path/],
  ['a bare file name', 'LMEOW Wallet.exe', /not a full path/],
  ['a path without a drive', '\\Programs\\LMEOW Wallet.exe', /not a full path/],
  ['a path relative to a drive', 'C:LMEOW Wallet.exe', /not a full path/],
  ['an empty path', '', /not a full path/],
  ['a double quote', 'C:\\a" b\\LMEOW Wallet.exe', /not allowed/],
  ['a percent sign', 'C:\\%TEMP%\\LMEOW Wallet.exe', /not allowed/],
  ['a line break', 'C:\\a\nb\\LMEOW Wallet.exe', /not allowed/],
  ['a carriage return', 'C:\\a\rb\\LMEOW Wallet.exe', /not allowed/],
  ['a zero character', 'C:\\a\0b\\LMEOW Wallet.exe', /not allowed/],
  ['another control character', 'C:\\a\x7fb\\LMEOW Wallet.exe', /not allowed/],
  ['another file name', 'C:\\Downloads\\LMEOW-Wallet-win-x64.exe', /not named LMEOW Wallet\.exe/],
  ['a longer file name', 'C:\\Downloads\\Not LMEOW Wallet.exe', /not named LMEOW Wallet\.exe/],
] as const) {
  test(`refused, and nothing is written: ${name}`, async () => {
    const r = recorder();
    const got = await registerLinks(exe, 'win32', ENV, r.run);
    assert.equal(got.registered, false);
    assert.match(got.why!, why);
    assert.deepEqual(r.calls, []);
  });
}

test('other systems than Windows register nothing and say so', async () => {
  for (const platform of ['darwin', 'linux']) {
    const r = recorder();
    assert.deepEqual(await registerLinks(EXE, platform, ENV, r.run), { registered: false, why: 'The link type is registered on Windows only.' });
    assert.deepEqual(r.calls, []);
  }
});

test('a runner that fails or throws is a quiet no, and the calls after it are not made', async () => {
  const no = { registered: false, why: 'Windows did not take the link type.' };
  for (const at of [1, 2, 3]) {
    const r = recorder(at);
    assert.deepEqual(await registerLinks(EXE, 'win32', ENV, r.run), no);
    assert.equal(r.calls.length, at);
  }
  assert.deepEqual(await registerLinks(EXE, 'win32', ENV, () => { throw new Error('at once'); }), no);
});
