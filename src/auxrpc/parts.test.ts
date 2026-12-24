// The JSON reader and the node client on their own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { JsonNum, JsonSyntaxError, parseJson, writeJson } from './json.ts';
import { NodeClient, NodeError, unclear } from './node.ts';

test('json: nesting deeper than 32 is refused, 32 is read', () => {
  assert.ok(parseJson('['.repeat(32) + ']'.repeat(32)));
  assert.throws(() => parseJson('['.repeat(33) + ']'.repeat(33)), JsonSyntaxError);
  assert.throws(() => parseJson('{"a":'.repeat(40) + '1' + '}'.repeat(40)), JsonSyntaxError);
});

test('json: text after the value, bad escapes and control characters are refused', () => {
  for (const bad of ['{} {}', '1 2', '"a\\x"', '"a\u0001"', '[1,]', '{"a":1,}', '01', '1.', '.5', '+1', 'NaN', 'tru', '"\\u12"']) {
    assert.throws(() => parseJson(bad), JsonSyntaxError, bad);
  }
  assert.equal(parseJson(' "\\u0041\\n" '), 'A\n');
  const v = parseJson('{"__proto__":1}') as Record<string, JsonNum>;
  assert.equal(Object.getPrototypeOf(v), null);
  assert.equal(v['__proto__'].text, '1');
  assert.equal(writeJson(parseJson('{"x":[1.50,-0,2e+3,"s",true,null]}') as never), '{"x":[1.50,-0,2e+3,"s",true,null]}');
});

test('json: a number written as a plain number must be a whole number below 2^53', () => {
  assert.throws(() => writeJson(0.5), /whole numbers/);
  assert.throws(() => writeJson(2 ** 53), /whole numbers/);
  assert.equal(writeJson(2 ** 53 - 1), '9007199254740991');
});

test('node client: only a scheme, a host and a port', () => {
  for (const bad of ['ftp://127.0.0.1:1', 'http://u:p@127.0.0.1:1', 'http://127.0.0.1:1/api', 'http://127.0.0.1:1/?a=1', 'http://127.0.0.1:1/#x', 'file:///etc']) {
    assert.throws(() => new NodeClient(bad), /node address/, bad);
  }
  assert.equal(new NodeClient('http://127.0.0.1:9332/').base, 'http://127.0.0.1:9332');
});

async function serve(handler: Parameters<typeof createServer>[1]): Promise<{ url: string; close: () => Promise<void> }> {
  const s = createServer(handler);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { s.closeAllConnections(); s.close(() => r()); }) };
}

test('node client: a redirect is never followed', async () => {
  let other = 0;
  const target = await serve((_q, res) => {
    other++;
    res.end('{}');
  });
  const node = await serve((_q, res) => {
    res.writeHead(302, { location: target.url + '/status' });
    res.end();
  });
  try {
    const c = new NodeClient(node.url);
    await assert.rejects(c.status(), (e: unknown) => e instanceof NodeError && unclear(e));
    assert.equal(other, 0);
  } finally {
    await node.close();
    await target.close();
  }
});

test('node client: an answer over 16 MiB is refused', async () => {
  const big = '"' + 'a'.repeat(16 * 1024 * 1024) + '"';
  const node = await serve((_q, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(big);
  });
  try {
    await assert.rejects(new NodeClient(node.url).status(), (e: unknown) => e instanceof NodeError && e.code === 'bad-response');
  } finally {
    await node.close();
  }
});

test('node client: an endless answer is cut at 16 MiB while it streams, round 7 D8', async () => {
  let sent = 0;
  let closed = false;
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  const node = await serve((_q, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('"');
    const more = () => {
      while (!closed && sent < 256 * 1024 * 1024) {
        sent += chunk.length;
        if (!res.write(chunk)) return void res.once('drain', more);
      }
      res.end('"');
    };
    res.on('close', () => (closed = true));
    more();
  });
  try {
    await assert.rejects(new NodeClient(node.url).status(), (e: unknown) => e instanceof NodeError && e.code === 'bad-response');
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(closed, 'the bridge closed the stream');
    assert.ok(sent < 128 * 1024 * 1024, `sent ${sent}`);
  } finally {
    await node.close();
  }
});

test('node client: a 4xx refusal carries the node code, a 5xx is unclear, a 404 block is undefined', async () => {
  const node = await serve((q, res) => {
    if (q.url?.startsWith('/block/')) {
      res.writeHead(404);
      return res.end('{"error":"no such block","code":"not-found"}');
    }
    if (q.url === '/tx') {
      res.writeHead(400);
      return res.end('{"error":"nonce used","code":"bad-nonce"}');
    }
    res.writeHead(503);
    res.end('{"error":"busy","code":"busy"}');
  });
  try {
    const c = new NodeClient(node.url);
    assert.equal(await c.block('00'.repeat(32)), undefined);
    await assert.rejects(c.sendTx('00'), (e: unknown) => e instanceof NodeError && e.code === 'bad-nonce' && !unclear(e));
    await assert.rejects(c.status(), (e: unknown) => e instanceof NodeError && unclear(e));
  } finally {
    await node.close();
  }
});
