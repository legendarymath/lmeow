// A request target that the URL parser refuses must never end the monitor.
// Requests go over a raw socket, so each target reaches the server exactly as written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { buildConfig } from './config.ts';
import { AlertStore } from './alerts.ts';
import { Watcher } from './watcher.ts';
import { createMonitorServer } from './server.ts';

const METHODS = ['GET', 'HEAD', 'POST', 'OPTIONS'];
const TARGETS = ['//', '/\\', '//[', '//[/../explorer', '//[/../status', 'http://[', '/' + 'a'.repeat(9000), '/a\0b', '/\\\\evil'];

// Sends one raw request. Gives the status code, or null when the server closed without an answer.
function raw(port: number, method: string, target: string): Promise<{ status: number | null; text: string }> {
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
    s.write(`${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n${body}\r\n`, 'latin1');
  });
}

async function withMonitor(fn: (port: number, watcher: Watcher) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-monitor-crash-'));
  const cfg = buildConfig({ network: 'regtest', nodes: ['http://127.0.0.1:1'], dataDir: dir });
  const store = new AlertStore({ dataDir: dir, webhookUrl: cfg.webhookUrl, now: () => 1_700_000_000 });
  const watcher = new Watcher(cfg, { store, now: () => 1_700_000_000, events: false });
  const server = createMonitorServer(watcher);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn((server.address() as AddressInfo).port, watcher);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await watcher.stop();
    await store.flush();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('bad request targets get a 400 or a clean close, and the monitor keeps answering', async () => {
  await withMonitor(async (port) => {
    for (const method of METHODS) {
      for (const target of TARGETS) {
        const r = await raw(port, method, target);
        assert.ok(r.status === 400 || r.status === null, `${method} ${JSON.stringify(target.slice(0, 40))} gave ${r.status}`);
      }
    }
    assert.equal((await raw(port, 'GET', '/')).status, 200);
    const frag = await raw(port, 'GET', '/?fragment=1');
    assert.equal(frag.status, 200);
    assert.ok(!frag.text.includes('<html'), 'the fragment query still works');
  });
});

test('a throw inside the handler answers 500 and the monitor keeps answering', async () => {
  await withMonitor(async (port, watcher) => {
    const real = watcher.snapshot.bind(watcher);
    watcher.snapshot = () => {
      throw new Error('test throw');
    };
    for (const method of ['GET', 'HEAD']) assert.equal((await raw(port, method, '/api/status')).status, 500);
    watcher.snapshot = real;
    assert.equal((await raw(port, 'GET', '/api/status')).status, 200);
  });
});
