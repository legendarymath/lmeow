// The signature check of the browser, with a stand-in for macOS's own tool. The real tool is never started here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CHECK_LIMIT_MS, CODESIGN, UNPROVEN_BROWSER, browserProof, runCheck } from './mac-codesign.ts';
import type { Check, CheckResult } from './mac-codesign.ts';
import { noticePage } from './desktop.ts';
import { OSASCRIPT } from './mac-notice.ts';
import { NEEDS_BROWSER, macBrowserPaths, macScreen } from './mac-window.ts';

const [CHROME, EDGE, BRAVE, OWN_CHROME] = macBrowserPaths('/Users/cat');
const appOf = (program: string) => program.slice(0, program.indexOf('.app/') + 4);
const YES: CheckResult = { status: 0, signal: null };
const NO: CheckResult = { status: 3, signal: null };

// A Mac with these browsers. `answer` stands in for the tool and gets the path of the app.
function mac(there: string[], answer: (app: string) => CheckResult) {
  const home = mkdtempSync(join(tmpdir(), 'lmeow-maccheck-'));
  const page = join(home, 'open-wallet.html');
  writeFileSync(page, 'key');
  const runs: { cmd: string; args: string[] }[] = [];
  const checks: { cmd: string; args: string[]; limitMs: number }[] = [];
  let ends = 0;
  const check: Check = (cmd, args, limitMs) => {
    checks.push({ cmd, args, limitMs });
    return answer(args.at(-1)!);
  };
  const screen = macScreen({
    home,
    pageFile: page,
    noticeFile: join(home, 'notice.html'),
    noticePage,
    person: '/Users/cat',
    exists: (p) => there.includes(p),
    proof: browserProof(check),
    run: (cmd, args) => {
      runs.push({ cmd, args });
      return Object.assign(new EventEmitter(), { pid: 5, kill: () => true }) as unknown as ChildProcess;
    },
    atExit: () => {},
    end: () => ends++,
  });
  return { page, screen, runs, checks, there, ends: () => ends, asked: () => checks.map((c) => c.args.at(-1)), done: () => rmSync(home, { recursive: true, force: true }) };
}

test('a planted browser that comes first is skipped, and the real one behind it is used', () => {
  const m = mac([CHROME, EDGE], (app) => (app === appOf(CHROME) ? NO : YES));
  try {
    assert.equal(m.screen.page(m.page), 'window');
    assert.deepEqual(m.runs.map((r) => r.cmd), [EDGE], 'the planted program was never started');
    assert.deepEqual(m.asked(), [appOf(CHROME), appOf(EDGE)]);
  } finally {
    m.done();
  }
});

test('no browser is proven: its own notice in a message box, no start, and the wallet ends', () => {
  const m = mac([CHROME, EDGE, OWN_CHROME], () => NO);
  try {
    assert.equal(m.screen.page(m.page), 'nowhere');
    assert.deepEqual(m.asked(), [CHROME, EDGE, OWN_CHROME].map(appOf), "the person's own folder gets the same check");
    assert.deepEqual(m.runs.map((r) => [r.cmd, r.args.at(-1)]), [[OSASCRIPT, UNPROVEN_BROWSER]]);
    assert.equal(m.ends(), 1);
    m.screen.notice('One thing.');
    assert.deepEqual(m.runs.map((r) => [r.cmd, r.args.at(-1)]).slice(1), [[OSASCRIPT, 'One thing.']]);
    m.there.length = 0;
    m.screen.page(m.page);
    assert.equal(m.runs.at(-1)!.args.at(-1), NEEDS_BROWSER);
  } finally {
    m.done();
  }
  assert.equal(UNPROVEN_BROWSER, 'LMEOW Wallet found a browser on this Mac that it could not prove to be the real Google Chrome, Microsoft Edge or Brave, so it did not use it. If that browser is updating itself, wait a minute and open LMEOW Wallet again. Otherwise install one of the three from its maker, then open LMEOW Wallet again.');
});

test('the exact call for each browser', () => {
  const m = mac([CHROME, EDGE, BRAVE, OWN_CHROME], () => NO);
  try {
    m.screen.page(m.page);
    const call = (app: string, id: string, team: string) => ({
      cmd: '/usr/bin/codesign',
      args: ['--verify', '--deep', '-R', `=identifier "${id}" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${team}"`, app],
      limitMs: 240_000,
    });
    assert.deepEqual(m.checks, [
      call('/Applications/Google Chrome.app', 'com.google.Chrome', 'EQHXZ8M8AV'),
      call('/Applications/Microsoft Edge.app', 'com.microsoft.edgemac', 'UBF8T346G9'),
      call('/Applications/Brave Browser.app', 'com.brave.Browser', 'KL8N8XSYF4'),
      call('/Users/cat/Applications/Google Chrome.app', 'com.google.Chrome', 'EQHXZ8M8AV'),
    ]);
    assert.deepEqual([CODESIGN, CHECK_LIMIT_MS], ['/usr/bin/codesign', 240_000]);
  } finally {
    m.done();
  }
});

// Every verdict that one question about this app gets.
function verdicts(check: Check, app = '/A.app'): boolean[] {
  const out: boolean[] = [];
  browserProof(check).prove(app, 'x', 'y', (ok) => out.push(ok));
  return out;
}

test('only the exit code 0 in time is a yes', () => {
  const late = Object.assign(new Error('late'), { code: 'ETIMEDOUT' });
  const answers: [string, () => CheckResult][] = [
    ['exit 1', () => ({ status: 1, signal: null })],
    ['exit 2', () => ({ status: 2, signal: null })],
    ['exit 3', () => NO],
    ['a signal', () => ({ status: null, signal: 'SIGKILL' })],
    ['a time out', () => ({ status: null, signal: 'SIGKILL', error: late })],
    ['a signal with a 0', () => ({ status: 0, signal: 'SIGKILL' })],
    ['trouble with a 0', () => ({ status: 0, signal: null, error: late })],
    ['a throw', () => { throw new Error('no'); }],
  ];
  // The same answer given back, and given to `done`.
  for (const [name, answer] of answers) {
    assert.deepEqual(verdicts(answer), [false], name);
    if (name !== 'a throw') assert.deepEqual(verdicts((_c, _a, _l, done) => (done(answer()), () => {})), [false], name);
  }
  assert.deepEqual(verdicts(() => YES), [true]);
  let asked = 0;
  for (const bad of ['', '-x.app', 'A.app', '9339']) assert.deepEqual(verdicts(() => (asked++, YES), bad), [false], bad);
  assert.equal(asked, 0, 'a path that is not full never reaches the tool');
});

test('a yes is remembered for this run, a no is not', () => {
  let chrome = NO;
  const m = mac([CHROME, EDGE], (app) => (app === appOf(CHROME) ? chrome : YES));
  try {
    m.screen.page(m.page);
    m.screen.page(m.page);
    m.screen.notice('x');
    assert.equal(m.checks.length, 2, 'the window shows again without a check');
    assert.deepEqual(m.runs.map((r) => r.cmd), [EDGE, EDGE, EDGE]);
    // The proven one is gone. The other is asked again, and by now it is the real one.
    m.there.pop();
    chrome = YES;
    assert.equal(m.screen.page(m.page), 'window');
    assert.deepEqual([m.checks.length, m.runs.at(-1)!.cmd], [3, CHROME]);
  } finally {
    m.done();
  }
});

test('one check per app at a time: a second question waits for the first answer, and another app gets its own check', () => {
  const calls: { app: string; done: (r: CheckResult) => void; kills: number }[] = [];
  const p = browserProof((_cmd, args, _ms, done) => {
    const c = { app: args.at(-1)!, done, kills: 0 };
    calls.push(c);
    return () => void c.kills++;
  });
  const said: string[] = [];
  const ask = (app: string, who: string) => p.prove(app, 'x', 'y', (ok) => said.push(`${who} ${ok}`));
  ask('/A.app', 'first');
  ask('/A.app', 'second');
  ask('/B.app', 'other');
  assert.deepEqual(calls.map((c) => c.app), ['/A.app', '/B.app']);
  assert.deepEqual([said, p.known('/A.app')], [[], false], 'no verdict before the tool ended');
  calls[0].done(YES);
  calls[0].done(NO);
  assert.deepEqual([said, p.known('/A.app'), p.known('/B.app')], [['first true', 'second true'], true, false]);
  // The end of the wallet ends the check that runs, and what the tool still says changes nothing.
  p.stop();
  assert.deepEqual(calls.map((c) => c.kills), [0, 1]);
  calls[1].done(YES);
  assert.deepEqual([said.length, p.known('/B.app')], [2, false]);
});

// The real call with plain Node in the place of the tool. The call keeps no program alive, so the test has to.
async function real<T>(f: () => Promise<T>): Promise<T> {
  const alive = setInterval(() => {}, 1000);
  try {
    return await f();
  } finally {
    clearInterval(alive);
  }
}
const call = (cmd: string, args: string[], ms: number) => new Promise<CheckResult>((done) => void runCheck(cmd, args, ms, done));

test('the real call reports exit codes, a time out and a missing tool, tried with plain Node', () => real(async () => {
  const node = (code: string, ms = 20_000) => call(process.execPath, ['-e', code], ms);
  assert.deepEqual([await node('process.exit(0)'), await node('process.exit(3)')], [{ status: 0, signal: null }, { status: 3, signal: null }]);
  const late = await node('setTimeout(() => {}, 20000)', 300);
  assert.deepEqual([late.status, late.signal, late.error instanceof Error], [null, 'SIGKILL', true]);
  assert.ok((await call(join(tmpdir(), 'lmeow-no-such-tool'), [], 1000)).error);
}));

test('the real call: the wallet does its other work meanwhile, and gives the tool a short list of settings', () => real(async () => {
  let turns = 0;
  const other = setInterval(() => turns++, 20);
  process.env.LMEOW_TEST_EXTRA = '1';
  try {
    const r = await call(process.execPath, ['-e', 'setTimeout(() => process.exit(process.env.LMEOW_TEST_EXTRA ? 5 : 0), 600)'], 20_000);
    assert.deepEqual(r, { status: 0, signal: null });
    assert.ok(turns >= 5, `${turns} turns`);
  } finally {
    delete process.env.LMEOW_TEST_EXTRA;
    clearInterval(other);
  }
}));

test('the real call: the function it gives back ends the tool, and no answer follows. The limit ends the tool too', () => real(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-maccheck-'));
  try {
    const mark = join(dir, 'mark');
    let answers = 0;
    const args = ['-e', `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(mark)}, 'x'), 1500)`];
    assert.equal((await call(process.execPath, args, 300)).signal, 'SIGKILL');
    const kill = runCheck(process.execPath, args, 20_000, () => answers++);
    assert.equal(typeof kill, 'function');
    (kill as () => void)();
    await new Promise((r) => setTimeout(r, 2500));
    assert.deepEqual([answers, existsSync(mark)], [0, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}));

test('the real call: a program with nothing else to do ends, and does not wait for the tool', () => real(async () => {
  // A program that asks and has no more work. The tool alone would take 20 seconds.
  const url = pathToFileURL(join(import.meta.dirname, 'mac-codesign.ts')).href;
  const code = `import { runCheck } from ${JSON.stringify(url)}; const kill = runCheck(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], 60000, () => {}); process.on('exit', kill);`;
  const from = performance.now();
  assert.equal((await call(process.execPath, ['--input-type=module', '-e', code], 60_000)).status, 0);
  assert.ok(performance.now() - from < 15_000);
}));
