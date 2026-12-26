// A request target that the URL parser refuses must never end the wallet.
// Any web page in the user's browser can send a request to the wallet's local port.
// Requests go over a raw socket, so each target reaches the server exactly as written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAddress, getParams } from '../core/index.ts';
import { startUiServer } from './server.ts';

const params = getParams('regtest');
const VAULT = encodeAddress(params, new Uint8Array(32).fill(9));
const METHODS = ['GET', 'HEAD', 'POST', 'OPTIONS'];
const TARGETS = ['//', '/\\', '//[', '//[/../explorer', '//[/../api/status', 'http://[', '/' + 'a'.repeat(9000), '/a\0b', '/\\\\evil', '//[?x=1'];

// Sends one raw request. Gives the status code, or null when the server closed without an answer.
function raw(port: number, method: string, target: string, headers = ''): Promise<{ status: number | null; text: string }> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error(`no answer and no close for ${method} ${JSON.stringify(target.slice(0, 40))}`));
    }, 5000);
    s.on('data', (c) => chunks.push(c as Buffer));
    s.on('error', () => {});
    s.on('close', () => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString('latin1');
      const m = /^HTTP\/1\.1 (\d{3})/.exec(text);
      resolve({ status: m ? Number(m[1]) : null, text });
    });
    const body = method === 'POST' ? 'Content-Length: 0\r\n' : '';
    s.write(`${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n${body}${headers}\r\n`, 'latin1');
  });
}

test('bad request targets get a 400 or a clean close, and the wallet keeps answering', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-wallet-crash-'));
  // No wallet file is made. The test needs only the request entry.
  const ui = await startUiServer({ params, walletFile: join(dir, 'w.json'), nodeUrl: 'http://127.0.0.1:1', port: 0, doorVault: VAULT });
  try {
    for (const method of METHODS) {
      for (const target of TARGETS) {
        const r = await raw(ui.port, method, target);
        assert.ok(r.status === 400 || r.status === null, `${method} ${JSON.stringify(target.slice(0, 40))} gave ${r.status}`);
      }
    }
    const page = await raw(ui.port, 'GET', '/');
    assert.equal(page.status, 200);
    assert.equal((await raw(ui.port, 'GET', '/index.html?x=1')).status, 200);
    // The query is still read where the wallet needs it.
    const state = await raw(ui.port, 'GET', '/pay/state?offer=1', 'Sec-Fetch-Site: same-origin\r\n');
    assert.equal(state.status, 200);
    assert.match(state.text, /"state":"gone"/);
    assert.equal((await raw(ui.port, 'GET', '/pay/state?offer=x', 'Sec-Fetch-Site: same-origin\r\n')).status, 400);
    // The wallet page brand stays plain text, never a link.
    assert.ok(!/<a\b[^>]*class="[^"]*brand/.test(page.text), 'the brand is not a link');
  } finally {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
