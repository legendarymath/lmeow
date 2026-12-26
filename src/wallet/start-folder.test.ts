import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

// A pay link or a double click starts the wallet in a folder that the opener chose. This shows that the packed wallet
// leaves that folder for its own data folder before it starts anything, so no program it starts begins there.

// main.ts itself, told that it is packed. What would open a port, a window or the installed copy is replaced, and it is
// told that it is packed only when all three are, so it can never start a real wallet.
const HERE = (f: string) => pathToFileURL(join(import.meta.dirname, f)).href;
const TELL = "const tell = (what, arg) => process.stdout.write(JSON.stringify({ what, arg }) + '\\n'); globalThis.T_SAFE = (globalThis.T_SAFE ?? 0) + 1;";
const STUBS: Record<string, string> = {
  'node:sea': "export const isSea = () => globalThis.T_SAFE === 3 && process.env.T_PACKED === '1';",
  './server.ts': `${TELL} export const UI_PORT = 0; export const startUiServer = async () => { throw new Error('no server here'); };`,
  './install.ts': `${TELL} export const installSelf = async () => {};`,
  './desktop.ts': `${TELL} export * from ${JSON.stringify(HERE('desktop.ts'))};
    export const buildSettings = () => ({ network: 'regtest', node: 'http://127.0.0.1:1', build: 7 });
    export const holdWindow = async () => {};
    export const realScreen = () => ({ page: () => {}, browser: () => {}, notice: (t) => tell('notice', t) });
    export const runDesktop = async () => { tell('folder', process.cwd()); return false; };`,
};
const HOOK = `data:text/javascript,${encodeURIComponent(`import { registerHooks } from 'node:module';
const stubs = ${JSON.stringify(STUBS)};
registerHooks({
  resolve: (s, c, n) => (c.parentURL === ${JSON.stringify(HERE('main.ts'))} && s in stubs ? { url: 'stub:' + encodeURIComponent(s), shortCircuit: true } : n(s, c)),
  load: (u, c, n) => (u.startsWith('stub:') ? { format: 'module', source: stubs[decodeURIComponent(u.slice(5))], shortCircuit: true } : n(u, c)),
});`)}`;

// Starts main.ts in the opener's folder and gives back what it told and how it ended.
function mainIn(opener: string, home: string, args: string[]): Promise<{ code: number | null; told: { what: string; arg: string }[]; err: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--import', HOOK, join(import.meta.dirname, 'main.ts'), ...args], {
      cwd: opener,
      env: { ...process.env, T_PACKED: '1', LMEOW_WALLET_HOME: home, NODE_OPTIONS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (code) => done({ code, told: out.split('\n').filter(Boolean).map((l) => JSON.parse(l)), err }));
  });
}

const same = (a: string, b: string) => realpathSync.native(a).toLowerCase() === realpathSync.native(b).toLowerCase();

test('a double click and a pay link both leave the folder the opener chose for the wallet data folder', async () => {
  const opener = mkdtempSync(join(tmpdir(), 'lmeow-opener-'));
  const home = mkdtempSync(join(tmpdir(), 'lmeow-home-'));
  try {
    for (const args of [[], ['lmeow:pay=1'], ['lmeow:pay=1', '--wallet', 'evil.json'], ['LMEOW:x']]) {
      const p = await mainIn(opener, home, args);
      assert.equal(p.code, 0, p.err);
      assert.deepEqual(p.told.map((t) => t.what), ['folder'], args.join(' '));
      assert.ok(same(p.told[0].arg, home), `${args.join(' ')}: the wallet ran in ${p.told[0].arg}`);
      assert.ok(!same(p.told[0].arg, opener));
    }
  } finally {
    rmSync(opener, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
