// Connection slots of the RPC port and the hashblock publisher, and the count of what strangers
// cause. A stranger here is anyone without a good login, or any address outside allowFrom.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Socket, connect } from 'node:net';
import { getParams, keyFromMnemonic, newMnemonic } from '../core/index.ts';
import { FakeNode } from './testing/fakeNode.ts';
import { basic, rig } from './testing/harness.ts';
import { NodeClient } from './node.ts';
import { Records } from './records.ts';
import { startBridge } from './rpc.ts';
import { parseSettings } from './settings.ts';
import { StrangerLog } from './quiet.ts';
import { HashblockPublisher, ZMQ_REFUSED_LINE_MS, zmqGreeting, zmqReady } from './zmq.ts';
import { ALERTS_FILE, ALERT_PREFIXES, operatorLog } from './alerts.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function open(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => resolve(s));
    // Reads and drops what arrives, so a close from the other side is seen.
    s.resume();
    s.on('error', () => undefined);
    s.once('error', reject);
  });
}

function closedWithin(s: Socket, ms: number): Promise<boolean> {
  if (s.destroyed) return Promise.resolve(true);
  return new Promise((res) => {
    const t = setTimeout(() => res(false), ms);
    s.once('close', () => {
      clearTimeout(t);
      res(true);
    });
  });
}

// One JSON-RPC call on a socket the test holds, so the same connection is used again.
function callOn(s: Socket, port: number, method: string): Promise<{ status: number; body: string }> {
  const body = JSON.stringify({ jsonrpc: '1.0', id: 1, method, params: [] });
  return new Promise((resolve, reject) => {
    if (s.destroyed) return reject(new Error('the connection is closed'));
    const timer = setTimeout(() => reject(new Error('no answer in 5 s')), 5000);
    let buf = Buffer.alloc(0);
    const onData = (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = buf.subarray(0, end).toString('latin1');
      const len = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
      if (buf.length < end + 4 + len) return;
      s.off('data', onData);
      s.off('close', onClose);
      clearTimeout(timer);
      resolve({ status: Number(head.split(' ')[1]), body: buf.subarray(end + 4, end + 4 + len).toString('utf8') });
    };
    const onClose = () => reject(new Error('closed before an answer'));
    s.on('data', onData);
    s.once('close', onClose);
    s.write(
      `POST / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: ${basic()}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  });
}

test('slots: 1,000 silent connections are held open and a pool call with a good login still answers inside a second', async () => {
  const r = await rig();
  const held: Socket[] = [];
  try {
    // Ten at a time: a Windows listen queue refuses a burst of fifty.
    for (let i = 0; i < 1000; i += 10) held.push(...(await Promise.all(Array.from({ length: 10 }, () => open(r.bridge.port)))));
    await sleep(100);
    const t0 = Date.now();
    assert.equal(typeof (await r.rpc('getblockcount')), 'number');
    assert.ok(Date.now() - t0 < 1000, `the call took ${Date.now() - t0} ms`);
    // The bridge keeps only the newest few of them. The rest were closed to make room.
    const still = held.filter((s) => !s.destroyed && s.readyState === 'open').length;
    assert.ok(still <= 16, `${still} silent connections are still open`);
  } finally {
    for (const s of held) s.destroy();
    await r.close();
  }
});

test('slots: a refused address is closed when it connects, before it sends a byte', async () => {
  const params = { ...getParams('regtest'), auxSwitchHeight: 3 };
  const node = new FakeNode(params, () => Date.now());
  await node.start();
  const records = new Records(':memory:');
  const b = await startBridge({
    params, key: keyFromMnemonic(newMnemonic()), records, node: new NodeClient(node.url),
    rpcUser: 'pool', rpcPassword: 'a test password of some length', allowFrom: ['10.1.2.3'], resendEveryMs: 0, watchRetryMs: 50,
  });
  try {
    const s = await open(b.port);
    assert.equal(await closedWithin(s, 1000), true);
  } finally {
    await b.close();
    records.close();
    await node.stop();
  }
});

test('slots: a connection with no whole request in time is closed', async () => {
  const r = await rig({ slots: { waitingMs: 200 } });
  try {
    const s = await open(r.bridge.port);
    s.write('POST / HTTP/1.1\r\nHost: 127.0.0.1\r\n');
    assert.equal(await closedWithin(s, 1500), true);
  } finally {
    await r.close();
  }
});

test('slots: a logged in connection leaves the waiting pool, so strangers never push it out', async () => {
  const r = await rig({ slots: { waitingMax: 2 } });
  const held: Socket[] = [];
  try {
    const pool = await open(r.bridge.port);
    assert.equal((await callOn(pool, r.bridge.port, 'getblockcount')).status, 200);
    for (let i = 0; i < 6; i++) held.push(await open(r.bridge.port));
    await sleep(100);
    assert.equal((await callOn(pool, r.bridge.port, 'getblockcount')).status, 200);
    pool.destroy();
  } finally {
    for (const s of held) s.destroy();
    await r.close();
  }
});

test('slots: logged in connections have a cap of their own and an idle limit', async () => {
  const r = await rig({ slots: { loggedInMax: 1, idleMs: 300 } });
  try {
    const a = await open(r.bridge.port);
    await callOn(a, r.bridge.port, 'getblockcount');
    const b = await open(r.bridge.port);
    await callOn(b, r.bridge.port, 'getblockcount');
    // Over the cap: the oldest idle one goes.
    assert.equal(await closedWithin(a, 500), true);
    assert.equal(b.destroyed, false);
    // Idle past the limit: closed too.
    assert.equal(await closedWithin(b, 1500), true);
  } finally {
    await r.close();
  }
});

test('slots: a logged in connection with a call in flight is never closed to make room', async () => {
  const r = await rig({ slots: { loggedInMax: 1 } });
  try {
    const a = await open(r.bridge.port);
    await callOn(a, r.bridge.port, 'getblockcount');
    r.node.statusDelayMs = 400;
    const slow = callOn(a, r.bridge.port, 'getblockcount');
    await sleep(50);
    const b = await open(r.bridge.port);
    const other = callOn(b, r.bridge.port, 'getblockcount');
    assert.equal((await slow).status, 200);
    assert.equal((await other).status, 200);
  } finally {
    await r.close();
  }
});

test('slots: what strangers cause on the RPC port is one summary line, not a line each', async () => {
  const lines: string[] = [];
  const r = await rig({ slots: { waitingMax: 2 }, strangerSummaryMs: 1500, log: (l) => lines.push(l) });
  const held: Socket[] = [];
  try {
    for (let i = 0; i < 50; i++) held.push(await open(r.bridge.port));
    await sleep(1800);
    const about = lines.filter((l) => l.includes('RPC connections'));
    assert.equal(about.length, 1, JSON.stringify(lines));
    assert.match(about[0], /48 RPC connections closed to make room for a newer one/);
  } finally {
    for (const s of held) s.destroy();
    await r.close();
  }
});

async function subscriber(port: number): Promise<Socket> {
  const s = await open(port);
  s.write(zmqGreeting());
  s.write(zmqReady('SUB'));
  return s;
}

async function until(f: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(10);
  }
}

function greetingWithin(s: Socket, ms: number): Promise<boolean> {
  return new Promise((res) => {
    const t = setTimeout(() => res(false), ms);
    s.once('data', () => {
      clearTimeout(t);
      res(true);
    });
  });
}

test('publisher: an address outside allowFrom is closed before it gets a greeting', async () => {
  const p = new HashblockPublisher({ port: 0, allowFrom: ['10.1.2.3'] });
  const port = await p.start();
  try {
    const s = await open(port);
    const greeted = greetingWithin(s, 500);
    assert.equal(await closedWithin(s, 1000), true);
    assert.equal(await greeted, false);
  } finally {
    await p.close();
  }
});

test('publisher: peers still in the handshake have a small pool of their own, oldest closed first', async () => {
  const p = new HashblockPublisher({ port: 0, maxWaiting: 2, handshakeMs: 5000 });
  const port = await p.start();
  const held: Socket[] = [];
  try {
    for (let i = 0; i < 5; i++) held.push(await open(port));
    await sleep(100);
    assert.deepEqual(held.map((s) => s.destroyed || s.readyState !== 'open'), [true, true, true, false, false]);
    const pool = await subscriber(port);
    await until(() => p.readyPeers() === 1);
    pool.destroy();
  } finally {
    for (const s of held) s.destroy();
    await p.close();
  }
});

test('publisher: a ready subscriber is never closed for room, past either cap the newcomer is refused with a fixed text', async () => {
  const lines: string[] = [];
  const quiet = new StrangerLog((l) => lines.push(l), 3_600_000);
  const p = new HashblockPublisher({ port: 0, maxPerAddress: 2, maxPeers: 3, handshakeMs: 5000, count: (w) => quiet.count(w) });
  const port = await p.start();
  const subs: Socket[] = [];
  try {
    subs.push(await subscriber(port));
    await until(() => p.readyPeers() === 1);
    subs.push(await subscriber(port));
    await until(() => p.readyPeers() === 2);
    subs.push(await subscriber(port));
    assert.equal(await closedWithin(subs[2], 1000), true, 'the newcomer of a full address is refused');
    assert.equal(subs[0].destroyed, false, 'the first subscriber stays');
    assert.equal(p.readyPeers(), 2);
    quiet.stop();
    assert.match(lines.join(' '), /1 publisher peers dropped \(newcomer refused, its address has every place\)/);
  } finally {
    for (const s of subs) s.destroy();
    await p.close();
  }
  const q = new HashblockPublisher({ port: 0, maxPerAddress: 5, maxPeers: 2, handshakeMs: 5000 });
  const qport = await q.start();
  const more: Socket[] = [];
  try {
    more.push(await subscriber(qport));
    more.push(await subscriber(qport));
    await until(() => q.readyPeers() === 2);
    more.push(await subscriber(qport));
    assert.equal(await closedWithin(more[2], 1000), true, 'the newest goes when the publisher is full');
    assert.equal(more[0].destroyed, false);
  } finally {
    for (const s of more) s.destroy();
    await q.close();
  }
});

test('publisher: drops are counted into one summary, never a line each', async () => {
  const lines: string[] = [];
  const p = new HashblockPublisher({ port: 0, log: (l) => lines.push(l) });
  const port = await p.start();
  try {
    for (let i = 0; i < 100; i++) {
      const s = await open(port);
      s.write(Buffer.from([0x00]));
      await closedWithin(s, 500);
    }
    assert.equal(lines.length, 0);
  } finally {
    await p.close();
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /100 publisher peers dropped \(not a ZMTP greeting\)/);
});

test('publisher: on an address other machines reach it needs allowFrom written out', () => {
  const base = { network: 'regtest', rpcUser: 'pool', rpcPassword: 'sixteen chars and more', keyFile: 'k.json', zmqPort: 28400, zmqHost: '0.0.0.0' };
  assert.throws(() => parseSettings(base, '.'), /zmqHost 0\.0\.0\.0 is reachable from other machines/);
  assert.deepEqual(parseSettings({ ...base, allowFrom: ['10.0.0.5'] }, '.').allowFrom, ['10.0.0.5']);
  assert.equal(parseSettings({ ...base, zmqHost: '127.0.0.1' }, '.').zmqHost, '127.0.0.1');
  // The cap per address is a setting, 8 by default.
  assert.equal(parseSettings({ ...base, zmqHost: '127.0.0.1' }, '.').zmqMaxPerAddress, 8);
  assert.equal(parseSettings({ ...base, zmqHost: '127.0.0.1', zmqMaxPerAddress: 3 }, '.').zmqMaxPerAddress, 3);
  assert.throws(() => parseSettings({ ...base, zmqHost: '127.0.0.1', zmqMaxPerAddress: 0 }, '.'), /zmqMaxPerAddress must be a whole number/);
});

test('publisher: the bridge gives its own allowFrom to the publisher', async () => {
  const params = { ...getParams('regtest'), auxSwitchHeight: 3 };
  const node = new FakeNode(params, () => Date.now());
  await node.start();
  const records = new Records(':memory:');
  const b = await startBridge({
    params, key: keyFromMnemonic(newMnemonic()), records, node: new NodeClient(node.url),
    rpcUser: 'pool', rpcPassword: 'a test password of some length', allowFrom: ['10.1.2.3'], resendEveryMs: 0, watchRetryMs: 50,
    zmq: { port: 0, pollMs: 60_000 },
  });
  try {
    const s = await open(b.zmqPort!);
    assert.equal(await closedWithin(s, 1000), true);
  } finally {
    await b.close();
    records.close();
    await node.stop();
  }
});

test('publisher: every accepted socket gets TCP keepalive, so a vanished subscriber is closed by the system', async () => {
  const calls: unknown[][] = [];
  const orig = Socket.prototype.setKeepAlive;
  let port = 0;
  Socket.prototype.setKeepAlive = function (this: Socket, ...a: unknown[]) {
    // Only the publisher's side of its own connections.
    if (port !== 0 && this.localPort === port) calls.push(a);
    return orig.apply(this, a as Parameters<typeof orig>);
  };
  const p = new HashblockPublisher({ port: 0, handshakeMs: 5000 });
  port = await p.start();
  let s: Socket | null = null;
  try {
    s = await subscriber(port);
    await until(() => p.readyPeers() === 1);
    assert.ok(calls.some((c) => c[0] === true), JSON.stringify(calls));
  } finally {
    Socket.prototype.setKeepAlive = orig;
    s?.destroy();
    await p.close();
  }
});

test('publisher: a newcomer refused because its address holds every place gives its line at once, a minute of refusals gives no second line, and the hour after gives one sum with the count', async () => {
  const lines: string[] = [];
  let now = 1_000_000;
  // The lines go through the operator log, as in main.ts, into a real alerts.log.
  const dir = mkdtempSync(join(tmpdir(), 'mm_wp5_publisher_'));
  const stamp = operatorLog(dir, () => undefined);
  const p = new HashblockPublisher({ port: 0, maxPerAddress: 2, maxPeers: 8, handshakeMs: 5000, log: (l) => { lines.push(l); stamp(l); }, now: () => now });
  const port = await p.start();
  const subs: Socket[] = [];
  const loud = () => lines.filter((l) => l.startsWith('PUBLISHER REFUSED A SUBSCRIBER'));
  const inFile = () => readFileSync(join(dir, ALERTS_FILE), 'utf8').split('\n').filter((l) => l.includes(' PUBLISHER REFUSED A SUBSCRIBER: '));
  const refuseOne = async () => {
    const s = await subscriber(port);
    subs.push(s);
    assert.equal(await closedWithin(s, 1000), true);
  };
  let closed = false;
  try {
    for (let i = 0; i < 2; i++) {
      subs.push(await subscriber(port));
      await until(() => p.readyPeers() === i + 1);
    }
    await refuseOne();
    assert.equal(loud().length, 1, `the first refusal at once: ${JSON.stringify(lines)}`);
    assert.equal(inFile().length, 1, 'in alerts.log at once');
    assert.match(loud()[0], /If that subscriber is the pool, the pool gets no new work/);
    // Sixty more within one minute: no second line.
    for (let i = 0; i < 60; i++) {
      await refuseOne();
      now += 1000;
    }
    assert.equal(loud().length, 1, JSON.stringify(lines.slice(-3)));
    // The hour is over: the next refusal writes one sum that counts all of them.
    now += ZMQ_REFUSED_LINE_MS;
    await refuseOne();
    assert.equal(loud().length, 2);
    assert.match(loud()[1], /^PUBLISHER REFUSED A SUBSCRIBER: 61 subscribers were refused since the last such line/);
    // One more inside the new hour, then the publisher stops: the rest is written, not dropped.
    await refuseOne();
    assert.equal(loud().length, 2);
    assert.equal(p.readyPeers(), 2, 'the first two stay');
    for (const s of subs) s.destroy();
    await p.close();
    closed = true;
    assert.equal(loud().length, 3);
    assert.match(loud()[2], /^PUBLISHER REFUSED A SUBSCRIBER: 1 subscriber was refused since the last such line/);
    assert.equal(inFile().length, 3, 'all three in alerts.log');
  } finally {
    for (const s of subs) s.destroy();
    if (!closed) await p.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publisher: a refusal line reaches alerts.log', () => {
  assert.ok(ALERT_PREFIXES.includes('PUBLISHER REFUSED A SUBSCRIBER'));
});
