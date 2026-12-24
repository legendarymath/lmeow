// Round 7, the handler crash class: outside input that throws outside a catch ends a process.
// Each odd request line goes through a raw socket, and the bridge must answer the pool after it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { basic, rig } from './testing/harness.ts';

// A failed run here may leave the process open on purpose: it ends itself after the last test.
test.after(() => {
  setTimeout(() => process.exit(), 3000).unref();
});

function rawLine(port: number, target: string): Promise<string> {
  return new Promise((resolve) => {
    const s = connect(port, '127.0.0.1');
    let got = '';
    s.on('data', (c) => (got += c.toString('latin1')));
    s.on('error', () => resolve(got || 'socket error'));
    s.on('close', () => resolve(got || 'closed'));
    s.write(`POST ${target} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nauthorization: ${basic()}\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}`, 'latin1');
    setTimeout(() => s.destroy(), 3000).unref();
  });
}

test('crash class: odd request targets through a raw socket never end the bridge', async () => {
  const r = await rig();
  try {
    const targets = ['//', '/\\', '//[', '/' + 'a'.repeat(9000), '/\u0000', '/a\u0000b', '[', '*', 'http://x/', '%', '/%zz'];
    const answers: string[] = [];
    for (const t of targets) {
      const a = await rawLine(r.bridge.port, t);
      answers.push(`${JSON.stringify(t.length > 20 ? t.slice(0, 8) + '...' : t)}: ${a.split('\r\n')[0] || a}`);
      // The pool is still answered.
      assert.equal(typeof (await r.rpcNow('getblockcount')), 'number', t.slice(0, 20));
    }
    console.log(answers.join('\n'));
  } finally {
    await r.close();
  }
});

test('crash class: a log that throws ends no timer and no request', async () => {
  const r = await rig({
    log: () => {
      throw new Error('the console is gone');
    },
  });
  try {
    for (let i = 0; i < 3; i++) await rawLine(r.bridge.port, '/\u0000');
    assert.equal(typeof (await r.rpcNow('getblockcount')), 'number');
    await assert.rejects(r.rpcNow('nosuchmethod'));
  } finally {
    await r.close();
  }
});
