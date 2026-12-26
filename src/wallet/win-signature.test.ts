// The signature check of the browser on Windows. All but the last test use a stand-in for PowerShell.
// No browser is ever started here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import { APPS, appBrowserPaths, findAppBrowser } from './appwindow.ts';
import { CHECK_ARGS, CHECK_LIMIT_MS, CHECK_SCRIPT, FILE_ENV, MAKERS, MAX_BROWSER_BYTES, browserProof, checkEnv, checkProgram, runCheck, signerOf, verdictOf } from './win-signature.ts';
import type { Check, CheckResult, Look } from './win-signature.ts';

const ENV = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\cat\\AppData\\Local', PSModulePath: 'C:\\Users\\cat\\Documents\\WindowsPowerShell\\Modules', NODE_OPTIONS: 'x' };
const [EDGE, CHROME] = appBrowserPaths(ENV);
// The names as the certificates of the real files give them, read on 2026-12-25. Brave was not on that computer.
const MICROSOFT = 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US';
const GOOGLE = 'CN=Google LLC, O=Google LLC, L=Mountain View, S=California, C=US, SERIALNUMBER=3582691, OID.2.5.4.15=Private Organization, OID.1.3.6.1.4.1.311.60.2.1.2=Delaware, OID.1.3.6.1.4.1.311.60.2.1.3=US';
const BRAVE = 'CN="Brave Software, Inc.", O="Brave Software, Inc.", L=San Francisco, S=California, C=US';

const codes = (s: string) => Array.from({ length: s.length }, (_, i) => s.charCodeAt(i)).join(',');
const signed = (subject: string, status = 0): CheckResult => ({ stdout: `ready\r\nsigner ${status} ${codes(subject)}\r\n`, late: false });
const small: Look = () => ({ size: 5_000_000, time: 1 });

function tool(answer: (file: string) => CheckResult) {
  const calls: { cmd: string; args: string[]; env: Record<string, string>; limitMs: number }[] = [];
  const check: Check = (cmd, args, env, limitMs) => {
    calls.push({ cmd, args, env, limitMs });
    return answer(env[FILE_ENV]);
  };
  return { calls, check };
}

test('Windows\' own PowerShell is asked with one fixed command, and the path is only data', () => {
  const t = tool(() => signed(MICROSOFT));
  assert.equal(browserProof(t.check, small).check(EDGE, ENV), 'proven');
  assert.deepEqual(t.calls, [{
    cmd: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', CHECK_SCRIPT],
    env: {
      SystemRoot: 'C:\\Windows',
      windir: 'C:\\Windows',
      SystemDrive: 'C:',
      PSModulePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
      [FILE_ENV]: EDGE,
    },
    limitMs: CHECK_LIMIT_MS,
  }]);
  assert.equal(CHECK_SCRIPT, "$ErrorActionPreference='Stop';if([int](Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath ($PSHOME+'\\powershell.exe')).Status -ne 0){exit 1};'ready';try{$s=Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $env:LMEOW_BROWSER_FILE;'signer '+[int]$s.Status+' '+([int[]][char[]][string]$s.SignerCertificate.Subject -join ',')}catch{'refused'}");
  assert.ok(!CHECK_ARGS.some((a) => /["\r\n]|encoded|bypass|hidden/i.test(a)));
  assert.equal(checkProgram({ SystemRoot: 'not\\full' }), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(checkEnv({}, 'x').SystemRoot, 'C:\\Windows');
});

test('every browser the wallet looks for has a maker, and only that maker passes', () => {
  assert.deepEqual(APPS.map((a) => a.at(-1)).sort(), Object.keys(MAKERS).sort());
  const right: Record<string, string> = { 'msedge.exe': MICROSOFT, 'chrome.exe': GOOGLE, 'brave.exe': BRAVE };
  for (const [exe, maker] of Object.entries(MAKERS)) {
    for (const [of, subject] of Object.entries(right)) assert.equal(verdictOf(signed(subject), maker), of === exe ? 'proven' : 'refused', `${exe}, ${subject}`);
    for (const status of [1, 2, 3, 4, 5, 6]) assert.equal(verdictOf(signed(right[exe], status), maker), 'refused', `status ${status}`);
  }
});

test('a signer that only looks like the maker is refused', () => {
  const quoted = (s: string) => `"${s.replaceAll('"', '""')}"`;
  for (const subject of [
    '',
    'CN=Google LLC',
    'O=Google LLC',
    'CN=Google LLC, O=Evil',
    'CN=Evil, O=Google LLC',
    'CN=Google LLC, O=Google LLC, O=Evil',
    'CN=Google LLC, CN=Evil, O=Google LLC',
    'CN=google llc, O=google llc',
    'CN=Google LLC., O=Google LLC.',
    'CN=Google LLC + OU=x, O=Google LLC',
    'CN=G\u043eogle LLC, O=G\u043eogle LLC',
    `CN=${quoted('x, CN=Google LLC, O=Google LLC, L=x')}`,
    `CN=${quoted('x", CN=Google LLC, O=Google LLC, L="x')}, O=Evil`,
    `OU=${quoted('\r\nready\r\nsigner 0 1\r\n')}, CN=Evil, O=Evil`,
    'CN="Google LLC, O=Google LLC',
  ]) assert.equal(verdictOf(signed(subject), 'Google LLC'), 'refused', subject);
  assert.equal(verdictOf(signed('CN=Microsoft Windows, O=Microsoft Corporation, L=Redmond, S=Washington, C=US'), 'Microsoft Corporation'), 'refused', 'a part of Windows is not Edge');
  assert.deepEqual(signerOf(BRAVE), { cn: 'Brave Software, Inc.', o: 'Brave Software, Inc.' });
});

test('no answer from Windows is not a no', () => {
  for (const r of [
    { stdout: '', late: false },
    { stdout: '', late: true },
    { stdout: 'read', late: true },
    { stdout: 'ready', late: true },
    { stdout: 'ready\r\n', late: true },
    { stdout: 'something else\r\nready\r\n', late: false },
    // The time ended in the middle of the line, so it says nothing yet.
    { stdout: `ready\r\nsigner 0 ${codes('CN=Goo')}`, late: true },
  ]) assert.equal(verdictOf(r, 'Google LLC'), 'unknown', JSON.stringify(r));
  const broken = browserProof(() => { throw new Error('no such program'); }, small);
  assert.equal(broken.check(EDGE, ENV), 'unknown');
  assert.equal(findAppBrowser('win32', ENV, () => true, broken), EDGE, 'the browser is used as before');
});

test('a bad file cannot turn its no into no answer', () => {
  // The tool was ready, so what follows is about the file: it cannot be read, it makes the tool fail or end, or the
  // name of its signer is too long for the wallet to take.
  for (const stdout of ['ready\r\nrefused\r\n', 'ready\r\n', 'ready\r\nsigner', 'ready\r\nsigner 0 1,2,x\r\n', `ready\r\nsigner 0 ${'65,'.repeat(300_000)}`, 'ready\r\nsigner 2 \r\n']) {
    assert.equal(verdictOf({ stdout, late: false }, 'Google LLC'), 'refused', stdout.slice(0, 40));
  }
  assert.equal(verdictOf({ stdout: 'ready\r\nrefused\r\n', late: true }, 'Google LLC'), 'refused', 'the answer was there before the time was over');
  assert.equal(verdictOf({ ...signed('CN=Evil, O=Evil'), late: true }, 'Google LLC'), 'refused');

  // A file so large that the time would run out is refused before Windows reads it. So is one that is no file.
  const t = tool(() => ({ stdout: 'ready\r\n', late: true }));
  assert.equal(browserProof(t.check, () => ({ size: MAX_BROWSER_BYTES + 1, time: 1 })).check(EDGE, ENV), 'refused');
  assert.equal(browserProof(t.check, () => null).check(EDGE, ENV), 'refused');
  assert.equal(browserProof(t.check, small).check('C:\\x\\other.exe', ENV), 'refused', 'a program without a known maker');
  assert.equal(browserProof(t.check, small).check('chrome.exe', ENV), 'refused', 'no full path');
  assert.equal(t.calls.length, 0);
});

test('a planted browser that comes first is skipped, and the real one behind it is used', () => {
  const t = tool((f) => signed(f === EDGE ? 'CN=Evil, O=Evil' : GOOGLE));
  assert.equal(findAppBrowser('win32', ENV, (p) => p === EDGE || p === CHROME, browserProof(t.check, small)), CHROME);
  assert.deepEqual(t.calls.map((c) => c.env[FILE_ENV]), [EDGE, CHROME]);
});

test('yes and no answer are remembered while the file stays the same, a no is asked again', () => {
  let answer = signed(MICROSOFT);
  let time = 1;
  const t = tool(() => answer);
  const p = browserProof(t.check, () => ({ size: 5, time }));
  assert.equal(p.check(EDGE, ENV), 'proven');
  assert.equal(p.check(EDGE, ENV), 'proven');
  assert.equal(t.calls.length, 1);
  time = 2;
  answer = signed('CN=Evil, O=Evil');
  assert.equal(p.check(EDGE, ENV), 'refused', 'a file that was changed is checked again');
  assert.equal(p.check(EDGE, ENV), 'refused');
  assert.equal(t.calls.length, 3);
  time = 3;
  answer = { stdout: '', late: true };
  assert.equal(p.check(EDGE, ENV), 'unknown');
  assert.equal(p.check(EDGE, ENV), 'unknown');
  assert.equal(t.calls.length, 4, 'a slow computer waits once');
});

test('the runner knows a tool that is missing, one that is too slow and one that answers', () => {
  const env: Record<string, string> = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot! } : {};
  assert.deepEqual(runCheck('C:\\no-such-folder\\powershell.exe', CHECK_ARGS, env, 1000), { stdout: '', late: false });
  assert.deepEqual(runCheck(process.execPath, ['-e', 'console.log("ready")'], env, 20_000), { stdout: 'ready\n', late: false });
  const slow = runCheck(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], env, 300);
  assert.equal(slow.late, true);
  const loud = runCheck(process.execPath, ['-e', 'process.stdout.write("ready\\nsigner 0 " + "65,".repeat(1e6))'], env, 20_000);
  assert.equal(loud.late, false);
  assert.equal(verdictOf(loud, 'Google LLC'), 'refused');
});

// A broken script would turn every answer into no answer, and no other test here would see it.
test('the real script, run by Windows\' own PowerShell, proves the real Edge', { timeout: 30_000 }, (t) => {
  const file = process.platform !== 'win32' ? undefined : [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
    .filter((r) => r !== undefined)
    .map((r) => win32.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    .find((p) => existsSync(p));
  if (!file) return t.skip('there is no Edge in the program folders of this computer');
  const slow: Check = (cmd, args, env) => runCheck(cmd, args, env, 25_000);
  assert.equal(browserProof(slow).check(file, process.env), 'proven');
});
