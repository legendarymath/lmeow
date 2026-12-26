// main.ts itself, told that it is packed and that it runs on a Mac. It shows how the start arguments and the folder of
// an early notice reach the rest. Everything that opens a port, a window or another program is replaced, as in
// start-folder.test.ts, and main.ts is told that it is packed only when all of it is.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const HERE = (f: string) => pathToFileURL(join(import.meta.dirname, f)).href;
const TELL = "const tell = (what, arg) => process.stdout.write(JSON.stringify({ what, arg }) + '\\n'); globalThis.T_SAFE = (globalThis.T_SAFE ?? 0) + 1;";
const STUBS: Record<string, string> = {
  'node:sea': "export const isSea = () => globalThis.T_SAFE === 4 && process.env.T_PACKED === '1';",
  './server.ts': `${TELL} export const UI_PORT = 0; export const startUiServer = async () => { throw new Error('no server here'); };`,
  './install.ts': `${TELL} export const installSelf = async () => {};`,
  './mac-start.ts': `${TELL} export * from ${JSON.stringify(HERE('mac-start.ts'))};
    export const startOnItsOwn = (platform, env, exe, args) => { tell('again', args); return false; };`,
  './desktop.ts': `${TELL} export * from ${JSON.stringify(HERE('desktop.ts'))};
    export const buildSettings = () => ({ network: 'regtest', node: 'http://127.0.0.1:1', build: 7 });
    export const holdWindow = async () => {};
    export const realScreen = (home) => ({ page: () => {}, browser: () => {}, notice: (text) => { tell('notice', home); tell('said', text); } });
    export const runDesktop = async (o) => { tell('run', [o.open, o.payOffer ?? null]); return false; };`,
};
const HOOK = `data:text/javascript,${encodeURIComponent(`import { registerHooks } from 'node:module';
const stubs = ${JSON.stringify(STUBS)};
if (process.env.T_PLATFORM) Object.defineProperty(process, 'platform', { value: process.env.T_PLATFORM });
registerHooks({
  resolve: (s, c, n) => (c.parentURL === ${JSON.stringify(HERE('main.ts'))} && s in stubs ? { url: 'stub:' + encodeURIComponent(s), shortCircuit: true } : n(s, c)),
  load: (u, c, n) => (u.startsWith('stub:') ? { format: 'module', source: stubs[decodeURIComponent(u.slice(5))], shortCircuit: true } : n(u, c)),
});`)}`;

function main(platform: string, args: string[], env: Record<string, string>): Promise<{ code: number | null; told: { what: string; arg: unknown }[]; err: string }> {
  return new Promise((done) => {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'TMPDIR'));
    const child = spawn(process.execPath, ['--import', HOOK, join(import.meta.dirname, 'main.ts'), ...args], {
      env: { ...clean, T_PACKED: '1', T_PLATFORM: platform, NODE_OPTIONS: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 60_000,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (code) => done({ code, told: out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)), err }));
  });
}

test('on a Mac the argument of the Finder changes nothing, and on Windows it is an argument like any other', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lmeow-macmain-'));
  try {
    const env = { LMEOW_WALLET_HOME: home };
    const plain = await main('darwin', ['-psn_0_12345'], env);
    assert.equal(plain.code, 0, plain.err);
    assert.deepEqual(plain.told, [{ what: 'again', arg: [] }, { what: 'run', arg: [true, null] }]);
    const link = await main('darwin', ['-psn_0_1', 'lmeow:pay=1'], env);
    assert.deepEqual(link.told, [{ what: 'again', arg: ['lmeow:pay=1'] }, { what: 'run', arg: [true, 'pay=1'] }], link.err);
    const windows = await main('win32', ['-psn_0_12345'], env);
    assert.equal(windows.code, 1);
    assert.match(windows.err, /Unknown command "-psn_0_12345"/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('an error before the data folder is known: only a full TMPDIR names a folder for the notice', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lmeow-macmain-'));
  try {
    const file = join(root, 'a file');
    writeFileSync(file, 'x');
    // The data folder cannot be made, because a file is in its way.
    const env = { LMEOW_WALLET_HOME: join(file, 'home') };
    const notice = async (platform: string, more: Record<string, string>) => {
      const r = await main(platform, [], { ...env, ...more });
      assert.equal(r.code, 1, r.err);
      const said = r.told.filter((t) => t.what === 'said').map((t) => String(t.arg));
      if (platform === 'darwin') assert.match(said.join(), /^LMEOW Wallet could not start\. Restart the Mac, then open LMEOW Wallet again\. The error code is E[A-Z]+\.$/);
      else assert.ok(said.join().includes('a file'), 'Windows says the whole text as before');
      assert.ok(r.err.includes('a file'), 'the error output has the whole text');
      return r.told.filter((t) => t.what === 'notice').map((t) => t.arg);
    };
    assert.deepEqual(await notice('darwin', { TMPDIR: '/var/folders/x/T/' }), ['/var/folders/x/T/lmeow-wallet']);
    const bad: Record<string, string>[] = [{}, { TMPDIR: '' }, { TMPDIR: '-n' }, { TMPDIR: 'tmp' }];
    for (const more of bad) assert.deepEqual(await notice('darwin', more), [''], JSON.stringify(more));
    if (process.platform === 'win32') assert.deepEqual(await notice('win32', { TMPDIR: '-n' }), [join(tmpdir(), 'lmeow-wallet')]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
