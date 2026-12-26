// An older wallet that is only silent for a moment changes nothing about what the waiting window says.
// Every folder is a temp folder and every port is a free one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getParams } from '../core/index.ts';
import * as desktop from './desktop.ts';
import * as proofs from './proof.ts';
import * as update from './update.ts';

type Say = 'busy' | 'silent' | 'no';

// A proven older wallet, build 1. It answers each /quit with the next word of the script and stays with the last one.
async function older(home: string, script: Say[], asked: (path: string, said: Say | null) => void) {
  const secret = proofs.makeSecret();
  proofs.writeSecret(home, secret);
  const given = new WeakMap<Socket, string>();
  let port = 0;
  let at = 0;
  const s = createServer((req, res) => {
    req.resume();
    const said = req.url === '/quit' ? script[Math.min(at++, script.length - 1)] : null;
    asked(req.url!, said);
    if (said === 'silent') return;
    if (req.url === '/hello') {
      given.set(req.socket, proofs.freshNumber());
      return void res.end(JSON.stringify({ nonce: given.get(req.socket) }));
    }
    const q = { port, route: req.url!, value: String(req.headers['x-lmeow-program']), asker: String(req.headers['x-lmeow-proof']).split('.')[0], answerer: given.get(req.socket)! };
    const body = JSON.stringify({ wallet: 'lmeow', ...(said === null ? { build: 1 } : { quitting: false, busy: said === 'busy' }) });
    res.setHeader('x-lmeow-proof', proofs.answerProof(secret, q, body));
    res.end(body);
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  port = (s.address() as AddressInfo).port;
  return { port, secret, close: () => { s.closeAllConnections(); return new Promise<void>((r) => s.close(() => r())); } };
}

async function withHome(f: (home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'lmeow-silent-'));
  try {
    await f(home);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test('busy, then silent, then busy: the window never says to close the older one. A clear no still does', () => withHome(async (home) => {
  const pages: string[] = [];
  // What the window said after each answer to /quit. It is read when the next round asks for the build.
  const seen: string[] = [];
  let last: Say | null = null;
  const w = await older(home, ['busy', 'busy', 'silent', 'silent', 'silent', 'busy', 'no'], (path, said) => {
    if (path === '/build' && last && pages[0] && existsSync(pages[0])) {
      const text = readFileSync(pages[0], 'utf8');
      seen.push(`${last}: ${text.includes(desktop.OLDER_BUSY) ? 'OLDER_BUSY' : text.includes(desktop.CLOSE_OLDER) ? 'CLOSE_OLDER' : text}`);
      last = null;
    }
    if (said) last = said;
  });
  try {
    await desktop.runDesktop({
      params: getParams('regtest'), walletFile: join(home, 'w.json'), nodeUrl: 'http://127.0.0.1:1', home, open: true, port: w.port, build: 2, reopenMs: 400, takeoverMs: 9000,
      screen: { page: (f) => { pages.push(f); return 'window' as const; }, browser() {}, notice() {} },
    });
    assert.deepEqual(seen.slice(0, 7), [
      'busy: OLDER_BUSY', 'busy: OLDER_BUSY', 'silent: OLDER_BUSY', 'silent: OLDER_BUSY', 'silent: OLDER_BUSY', 'busy: OLDER_BUSY', 'no: CLOSE_OLDER',
    ]);
  } finally {
    await w.close();
  }
}));

test('silence is an answer of its own, and for askQuit it is no yes', () => withHome(async (home) => {
  const w = await older(home, ['silent', 'silent', 'busy', 'no'], () => {});
  try {
    assert.equal(await update.askToEnd(w.port, 2, 300, w.secret), 'silent');
    assert.equal(await update.askQuit(w.port, 2, 300, w.secret), false);
    assert.equal(await update.askToEnd(w.port, 2, 1500, w.secret), 'busy');
    assert.equal(await update.askToEnd(w.port, 2, 1500, w.secret), 'no');
  } finally {
    await w.close();
  }
}));
