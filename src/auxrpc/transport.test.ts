// The HTTP side of the bridge: login, the body limit, the Host check, browser pages, and the
// JSON-RPC framing of Dogecoin's httprpc.cpp.
//   file:   docs/design/MERGED_MINING.md section 7 gives POST /, Basic auth, 401 with the realm
//           header, the {result, error, id} answer and JSON-RPC 1.0, 2.0 or none.
//   file:   ops/rehearsal/recorded/dogecoin/: 401 with an empty body, 404 for an unknown method,
//           500 for an RPC error, 200 otherwise. replay.test.ts compares every recorded call.
//   memory: Dogecoin's httprpc.cpp as I remember it: 405 for other methods, a 250 ms wait before
//           401, HTTP 400 for -32600, 200 for a batch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { bodyLimit } from './rpc.ts';
import { DEFAULT_MAX_RECIPIENTS } from './wallet.ts';

const MAX_BODY_BYTES = bodyLimit(DEFAULT_MAX_RECIPIENTS);
import { basic, raw, rig, PASSWORD, USER } from './testing/harness.ts';

const BODY = JSON.stringify({ method: 'getblockcount', params: [], id: 1 });

test('a missing or wrong login gets 401 with the realm header and no answer', async () => {
  const r = await rig();
  try {
    const before = r.node.requests.length;
    for (const authorization of ['', basic(USER, PASSWORD + 'x'), basic(USER + 'x', PASSWORD), basic(USER, ''), 'Bearer abc', `Basic ${Buffer.from(USER).toString('base64')}`, 'Basic !!!']) {
      const res = await raw(r.bridge.port, BODY, { authorization });
      assert.equal(res.status, 401, authorization);
      assert.equal(res.headers['www-authenticate'], 'Basic realm="jsonrpc"');
      assert.equal(res.text, '');
    }
    const ok = await raw(r.bridge.port, BODY, { authorization: basic() });
    assert.equal(ok.status, 200);
    assert.equal(r.node.requests.length - before, 1, 'only the logged in request reached the node');
  } finally {
    await r.close();
  }
});

test('a body over the limit is refused, by its declared length and by what arrives', async () => {
  const r = await rig();
  try {
    const big = Buffer.alloc(MAX_BODY_BYTES + 1, 0x20);
    // The bridge answers 413 and closes. A sender still writing a large body may see the close
    // first (Windows does at half a megabyte): refused either way, never read.
    const refused = (p: Promise<{ status: number }>, status: number) => p.then((x) => x.status, (e: NodeJS.ErrnoException) => (e.code === 'ECONNRESET' || e.code === 'EPIPE' ? status : Promise.reject(e)));
    assert.equal(await refused(raw(r.bridge.port, big, { authorization: basic() }), 413), 413);
    assert.equal(await refused(raw(r.bridge.port, big, { authorization: basic(), 'transfer-encoding': 'chunked' }), 413), 413);
    const justUnder = Buffer.concat([Buffer.from(BODY), Buffer.alloc(MAX_BODY_BYTES - BODY.length, 0x20)]);
    assert.equal((await raw(r.bridge.port, justUnder, { authorization: basic() })).status, 200);
    // A stranger cannot make the bridge read a large body at all.
    assert.equal(await refused(raw(r.bridge.port, big, {}), 401), 401);
  } finally {
    await r.close();
  }
});

test('a declared length over the limit is refused before the body arrives', async () => {
  const r = await rig();
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const q = request(
        { host: '127.0.0.1', port: r.bridge.port, method: 'POST', path: '/', headers: { host: `127.0.0.1:${r.bridge.port}`, authorization: basic(), 'content-length': String(10 * 1024 * 1024) } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
          q.destroy();
        },
      );
      q.on('error', () => undefined);
      setTimeout(() => reject(new Error('no answer while the body was still owed')), 3000).unref();
      // Ten bytes of the ten megabytes promised, then nothing.
      q.write('{"id":1,"m');
    });
    assert.equal(status, 413);
  } finally {
    await r.close();
  }
});

test('a wrong login waits before its 401', async () => {
  const r = await rig({ authDelayMs: 300 });
  try {
    const t0 = Date.now();
    assert.equal((await raw(r.bridge.port, BODY, { authorization: basic(USER, 'not it') })).status, 401);
    assert.ok(Date.now() - t0 >= 280, `answered after ${Date.now() - t0} ms`);
  } finally {
    await r.close();
  }
});

test('a wrong Host header is refused, so a renamed address cannot reach the bridge', async () => {
  const r = await rig();
  try {
    const p = r.bridge.port;
    for (const host of ['evil.example:' + p, '127.0.0.1:' + (p + 1), '127.0.0.1', 'localhost.evil.example:' + p]) {
      const res = await raw(p, BODY, { authorization: basic(), host });
      assert.equal(res.status, 403, host);
    }
    // No Host header at all: Node's server refuses it before the bridge sees it.
    assert.notEqual((await raw(p, BODY, { authorization: basic(), host: '' })).status, 200);
    for (const host of [`127.0.0.1:${p}`, `localhost:${p}`, `LOCALHOST:${p}`, `[::1]:${p}`]) {
      assert.equal((await raw(p, BODY, { authorization: basic(), host })).status, 200, host);
    }
  } finally {
    await r.close();
  }
});

test('a request from a browser page is refused even with the right login', async () => {
  const r = await rig();
  try {
    const p = r.bridge.port;
    const browser: Record<string, string>[] = [{ origin: 'http://evil.example' }, { origin: 'null' }, { referer: 'http://evil.example/' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-dest': 'empty' }, { 'sec-fetch-user': '?1' }];
    for (const h of browser) {
      const res = await raw(p, BODY, { authorization: basic(), ...h });
      assert.equal(res.status, 403, JSON.stringify(h));
      assert.equal(res.headers['access-control-allow-origin'], undefined);
    }
    // A preflight gets no CORS answer.
    const pre = await raw(p, '', { origin: 'http://evil.example', 'access-control-request-method': 'POST' }, 'OPTIONS');
    assert.equal(pre.status, 403);
    // Node's own fetch sends sec-fetch-mode. That alone is a pool program, not a browser.
    assert.equal((await raw(p, BODY, { authorization: basic(), 'sec-fetch-mode': 'cors' })).status, 200);
  } finally {
    await r.close();
  }
});

test('only POST / is served', async () => {
  const r = await rig();
  try {
    const get = await raw(r.bridge.port, '', { authorization: basic() }, 'GET');
    assert.equal(get.status, 405);
    assert.equal(get.text, 'JSONRPC server handles only POST requests');
    assert.equal((await raw(r.bridge.port, BODY, { authorization: basic() }, 'POST', '/wallet/x')).status, 404);
  } finally {
    await r.close();
  }
});

test('JSON-RPC 1.0, 2.0 and none get the same answer, the id is echoed exactly', async () => {
  const r = await rig();
  try {
    const height = r.node.tip().block.header.height;
    for (const jsonrpc of ['"1.0",', '"2.0",', '']) {
      const text = `{${jsonrpc ? `"jsonrpc":${jsonrpc}` : ''}"id":12345678901234567890.5,"method":"getblockcount","params":[]}`;
      const res = await raw(r.bridge.port, text, { authorization: basic() });
      assert.equal(res.status, 200);
      assert.equal(res.text, `{"result":${height},"error":null,"id":12345678901234567890.5}\n`);
    }
    const s = await raw(r.bridge.port, '{"id":"abc","method":"getblockcount"}', { authorization: basic() });
    assert.equal(s.text, `{"result":${height},"error":null,"id":"abc"}\n`);
    const n = await raw(r.bridge.port, '{"method":"getblockcount","params":null}', { authorization: basic() });
    assert.equal(n.text, `{"result":${height},"error":null,"id":null}\n`);
  } finally {
    await r.close();
  }
});

test('framing errors carry Dogecoin codes and HTTP statuses', async () => {
  const r = await rig();
  try {
    const cases: [string, number, number][] = [
      ['{"id":1,"method":"nosuchcall","params":[]}', 404, -32601],
      ['{"id":1,"method":"getblockheader","params":[]}', 404, -32601],
      ['{"id":1,"method":"submitblock","params":["00"]}', 404, -32601],
      ['{"id":1,"method":"getwork","params":[]}', 404, -32601],
      ['{"id":1,"method":"getmemorypool","params":[]}', 404, -32601],
      ['{"id":1,"method":"getaddressesbyaccount","params":[""]}', 404, -32601],
      ['{"id":1,"method":"toString","params":[]}', 404, -32601],
      ['{"id":1,"method":"__proto__","params":[]}', 404, -32601],
      ['{"id":1,"params":[]}', 400, -32600],
      ['{"id":1,"method":7}', 400, -32600],
      ['{"id":1,"method":"getblockcount","params":"x"}', 400, -32600],
      ['"just text"', 400, -32600],
      ['{"id":1,"method":"getblockcount","params":[1]}', 500, -1],
      ['{"id":1,"method":"getblockcount","params":{"a":1}}', 500, -8],
      ['{not json', 500, -32700],
      ['{"id":1,"id":2,"method":"getblockcount"}', 500, -32700],
    ];
    for (const [text, status, code] of cases) {
      const res = await raw(r.bridge.port, text, { authorization: basic() });
      assert.equal(res.status, status, text);
      const reply = JSON.parse(res.text);
      assert.deepEqual(Object.keys(reply), ['result', 'error', 'id'], text);
      assert.equal(reply.result, null);
      assert.equal(reply.error.code, code, text);
      assert.equal(typeof reply.error.message, 'string');
    }
  } finally {
    await r.close();
  }
});

test('a batch answers every request in order with status 200', async () => {
  const r = await rig();
  try {
    const text = JSON.stringify([
      { id: 1, method: 'getblockcount' },
      { id: 2, method: 'nosuchcall' },
      { id: 3, method: 'getbestblockhash' },
    ]);
    const res = await raw(r.bridge.port, text, { authorization: basic() });
    assert.equal(res.status, 200);
    const replies = JSON.parse(res.text);
    assert.equal(replies.length, 3);
    assert.equal(replies[0].result, r.node.tip().block.header.height);
    assert.equal(replies[1].error.code, -32601);
    assert.equal(replies[2].result, r.node.tip().id);
    const tooMany = JSON.stringify(Array.from({ length: 101 }, (_, i) => ({ id: i, method: 'getblockcount' })));
    assert.equal((await raw(r.bridge.port, tooMany, { authorization: basic() })).status, 400);
  } finally {
    await r.close();
  }
});

test('a client address outside allowFrom is refused', async () => {
  const r = await rig();
  try {
    await r.bridge.close();
    const { startBridge } = await import('./rpc.ts');
    const { NodeClient } = await import('./node.ts');
    const b = await startBridge({
      params: r.params,
      key: r.key,
      records: r.records,
      node: new NodeClient(r.node.url),
      rpcUser: USER,
      rpcPassword: PASSWORD,
      allowFrom: ['10.1.2.3'],
      resendEveryMs: 0,
    });
    r.bridge = b;
    // Closed when it connects, before a byte of the request is read.
    await assert.rejects(raw(b.port, BODY, { authorization: basic() }), /socket hang up|ECONNRESET/);
  } finally {
    await r.close();
  }
});
