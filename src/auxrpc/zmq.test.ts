// The hashblock publisher against a minimal subscriber written here from the ZMTP 3.0 text
// (rfc.zeromq.org/spec/23). No real ZeroMQ library has met the publisher in these tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { fromHex, toHex } from '../core/index.ts';
import { buildAuxProof } from '../core/testing/auxbuild.ts';
import { HashblockPublisher, hashblockMessage, zmqCommand, zmqGreeting, zmqReady } from './zmq.ts';
import { rig } from './testing/harness.ts';

// The subscriber's side: a byte queue with reads of an exact length.
class Sub {
  readonly s: Socket;
  private buf = Buffer.alloc(0);
  private waiters: (() => void)[] = [];
  closed = false;

  constructor(port: number) {
    this.s = connect(port, '127.0.0.1');
    this.s.on('data', (c: Buffer) => {
      this.buf = Buffer.concat([this.buf, c]);
      for (const w of this.waiters.splice(0)) w();
    });
    this.s.on('close', () => {
      this.closed = true;
      for (const w of this.waiters.splice(0)) w();
    });
    this.s.on('error', () => undefined);
  }

  async read(n: number, ms = 3000): Promise<Buffer> {
    const until = Date.now() + ms;
    while (this.buf.length < n) {
      if (this.closed) throw new Error(`closed with ${this.buf.length} of ${n} bytes`);
      if (Date.now() > until) throw new Error(`timed out with ${this.buf.length} of ${n} bytes`);
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 50);
      });
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  async frame(): Promise<{ flags: number; body: Buffer }> {
    const [flags] = await this.read(1);
    const size = flags & 0x02 ? Number((await this.read(8)).readBigUInt64BE()) : (await this.read(1))[0];
    return { flags, body: await this.read(size) };
  }

  pendingBytes(): number {
    return this.buf.length;
  }

  async closedSoon(ms = 3000): Promise<boolean> {
    const until = Date.now() + ms;
    while (!this.closed && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    return this.closed;
  }

  // Greeting in two parts, as libzmq sends it, then READY as SUB and one subscription.
  async handshake(type = 'SUB'): Promise<void> {
    const g = zmqGreeting();
    this.s.write(g.subarray(0, 10));
    const theirs = await this.read(64);
    assert.equal(theirs[0], 0xff);
    assert.equal(theirs[9], 0x7f);
    assert.equal(theirs[10], 3);
    assert.equal(theirs[11], 0);
    assert.equal(theirs.subarray(12, 32).toString('latin1'), 'NULL' + '\0'.repeat(16));
    assert.equal(theirs[32], 0);
    assert.ok(theirs.subarray(33).every((x) => x === 0));
    this.s.write(g.subarray(10));
    const ready = await this.frame();
    assert.equal(ready.flags, 0x04);
    assert.deepEqual(ready.body, zmqReady('PUB').subarray(2));
    this.s.write(zmqReady(type));
    // ZMTP 3.0 subscription: a message whose first byte is 1, then the topic.
    this.s.write(Buffer.concat([Buffer.from([0x00, 10, 0x01]), Buffer.from('hashblock')]));
  }

  async hashblock(): Promise<{ id: Buffer; seq: number }> {
    const f1 = await this.frame();
    const f2 = await this.frame();
    const f3 = await this.frame();
    assert.equal(f1.flags, 0x01);
    assert.equal(f1.body.toString('latin1'), 'hashblock');
    assert.equal(f2.flags, 0x01);
    assert.equal(f2.body.length, 32);
    assert.equal(f3.flags, 0x00);
    assert.equal(f3.body.length, 4);
    return { id: Buffer.from(f2.body), seq: f3.body.readUInt32LE() };
  }

  end(): void {
    this.s.destroy();
  }
}

test('zmq: the exact bytes of one message', () => {
  const id = fromHex('ab'.repeat(31) + '01');
  const m = hashblockMessage(id, 0x01020304);
  assert.equal(
    m.toString('hex'),
    '0109' + Buffer.from('hashblock').toString('hex') + '0120' + 'ab'.repeat(31) + '01' + '0004' + '04030201',
  );
  assert.equal(zmqReady('PUB').toString('hex'), '04190552454144590b536f636b65742d5479706500000003505542');
  assert.equal(zmqGreeting().toString('hex'), 'ff00000000000000007f03004e554c4c' + '00'.repeat(48));
});

test('zmq: off by default', async () => {
  const r = await rig();
  try {
    assert.equal(r.bridge.zmqPort, null);
    assert.equal(r.bridge.publisher, null);
  } finally {
    await r.close();
  }
});

test('zmq: each new tip is one hashblock message, the id as createauxblock writes it, the counter from 0 without a gap', async () => {
  const r = await rig({ zmq: true });
  try {
    const sub = new Sub(r.bridge.zmqPort!);
    await sub.handshake();
    while (r.bridge.publisher!.readyPeers() < 1) await new Promise((x) => setTimeout(x, 10));
    // The tip at start is not announced. The next ones are.
    r.node.mine(1);
    await r.bridge.checkTip();
    let m = await sub.hashblock();
    assert.equal(m.seq, 0);
    assert.equal(m.id.toString('hex'), r.node.tip().id);
    // A block the pool mined through the bridge is announced at once, with the hash it was given.
    const b = await r.rpc('getauxblock');
    assert.equal(await r.rpc('getauxblock', b.hash, toHex(buildAuxProof(r.params, fromHex(b.hash), r.node.difficulty))), true);
    m = await sub.hashblock();
    assert.equal(m.seq, 1);
    assert.equal(m.id.toString('hex'), b.hash);
    // No new tip, no message.
    await r.bridge.checkTip();
    r.node.mine(1);
    await r.bridge.checkTip();
    m = await sub.hashblock();
    assert.equal(m.seq, 2);
    // A second subscriber gets the next counter value.
    const late = new Sub(r.bridge.zmqPort!);
    await late.handshake();
    while (r.bridge.publisher!.readyPeers() < 2) await new Promise((x) => setTimeout(x, 10));
    r.node.mine(1);
    await r.bridge.checkTip();
    assert.equal((await sub.hashblock()).seq, 3);
    assert.equal((await late.hashblock()).seq, 3);
    sub.end();
    late.end();
  } finally {
    await r.close();
  }
});

async function publisher(o: Partial<ConstructorParameters<typeof HashblockPublisher>[0]> = {}) {
  const lines: string[] = [];
  const p = new HashblockPublisher({ port: 0, handshakeMs: 300, log: (l) => lines.push(l), ...o });
  const port = await p.start();
  return { p, port, lines };
}

test('zmq: a peer that does not finish the handshake in time is dropped', async () => {
  const { p, port } = await publisher();
  try {
    const s = new Sub(port);
    await s.read(64);
    // A peer that has not finished the handshake gets no message.
    while (p.readyPeers() !== 0) await new Promise((x) => setTimeout(x, 10));
    p.publish(new Uint8Array(32));
    assert.ok(await s.closedSoon());
    assert.equal(s.pendingBytes(), 0);
  } finally {
    await p.close();
  }
});

test('zmq: a peer that is not a ZMTP 3 NULL SUB is dropped', async () => {
  const { p, port } = await publisher({ handshakeMs: 5000 });
  try {
    const cases: Buffer[] = [];
    cases.push(Buffer.from('GET / HTTP/1.1\r\n\r\n'));
    const first = zmqGreeting();
    first[0] = 0;
    cases.push(first);
    const tenth = zmqGreeting();
    tenth[9] = 0;
    cases.push(tenth);
    // READY's bytes in a message frame, not a command frame.
    const asMessage = zmqReady('SUB');
    asMessage[0] = 0x00;
    cases.push(Buffer.concat([zmqGreeting(), asMessage]));
    // READY's properties under another command name.
    cases.push(Buffer.concat([zmqGreeting(), zmqCommand('HELLO', zmqReady('SUB').subarray(8))]));
    const v2 = zmqGreeting();
    v2[10] = 2;
    cases.push(v2);
    const plain = zmqGreeting();
    plain.write('PLAIN', 12, 'latin1');
    cases.push(plain);
    cases.push(Buffer.concat([zmqGreeting(), zmqReady('PUB')]));
    cases.push(Buffer.concat([zmqGreeting(), zmqCommand('HELLO')]));
    cases.push(Buffer.concat([zmqGreeting(), Buffer.from([0x00, 1, 0x01])]));
    cases.push(Buffer.concat([zmqGreeting(), Buffer.from([0x40, 1, 0x01])]));
    const big = Buffer.alloc(9);
    big[0] = 0x06;
    big.writeBigUInt64BE(1n << 40n, 1);
    cases.push(Buffer.concat([zmqGreeting(), big]));
    for (const [i, bytes] of cases.entries()) {
      const s = new Sub(port);
      s.s.write(bytes);
      assert.ok(await s.closedSoon(), `case ${i}`);
    }
    assert.equal(p.readyPeers(), 0);
  } finally {
    await p.close();
  }
});

test('zmq: XSUB is taken, PING gets PONG with its context, later frames are read and dropped', async () => {
  const { p, port } = await publisher({ handshakeMs: 5000 });
  try {
    const s = new Sub(port);
    await s.handshake('XSUB');
    while (p.readyPeers() < 1) await new Promise((x) => setTimeout(x, 10));
    s.s.write(zmqCommand('PING', Buffer.from([0, 10, 0x61, 0x62])));
    const pong = await s.frame();
    assert.equal(pong.flags, 0x04);
    assert.equal(pong.body.toString('latin1'), '\x04PONGab');
    s.s.write(zmqCommand('SUBSCRIBE', Buffer.from('hashblock')));
    p.publish(new Uint8Array(32).fill(5));
    const m = await s.hashblock();
    assert.equal(m.seq, 0);
    assert.ok(m.id.every((x) => x === 5));
    s.end();
    // After the handshake a reserved flag, or a command marked as having more frames, drops the peer.
    // So does an ERROR command, after which a ZMTP 3.1 peer closes anyway.
    for (const bad of [Buffer.from([0x40, 1, 0x01]), Buffer.from([0x05, 5, 4, 0x50, 0x49, 0x4e, 0x47]), zmqCommand('ERROR', Buffer.from([4, 0x6f, 0x6f, 0x70, 0x73]))]) {
      const t = new Sub(port);
      await t.handshake();
      t.s.write(bad);
      assert.ok(await t.closedSoon(), bad.toString('hex'));
    }
  } finally {
    await p.close();
  }
});

test('zmq: peers are bounded and a reader that falls behind is dropped', async () => {
  const { p, port, lines } = await publisher({ handshakeMs: 5000, maxPeers: 2, maxPerAddress: 5, maxBuffered: -1 });
  try {
    const a = new Sub(port);
    const b = new Sub(port);
    await a.handshake();
    await b.handshake();
    while (p.readyPeers() < 2) await new Promise((x) => setTimeout(x, 10));
    const c = new Sub(port);
    await c.handshake();
    assert.ok(await c.closedSoon(), 'the third peer is refused');
    // A PING from a peer that falls behind drops it too.
    a.s.write(zmqCommand('PING', Buffer.from([0, 10])));
    assert.ok(await a.closedSoon());
    p.publish(new Uint8Array(32));
    assert.ok(await b.closedSoon());
    // The counter still moved by one.
    assert.equal(p.sequence, 1);
  } finally {
    await p.close();
  }
  // Drops are counted and written as one summary, here when the publisher closes.
  assert.ok(lines.some((l) => l.includes('reader too slow') && l.includes('the publisher is full')), JSON.stringify(lines));
});

test('zmq: a misbehaving peer never stops the bridge', async () => {
  const r = await rig({ zmq: true });
  try {
    for (let i = 0; i < 20; i++) {
      const s = new Sub(r.bridge.zmqPort!);
      s.s.write(Buffer.from([0xff, 1, 2, 3, 4, 5, 6, 7, 8, 0x7f, 3, 0, 0, 0]));
      s.end();
    }
    assert.equal(typeof (await r.rpc('getblockcount')), 'number');
    const good = new Sub(r.bridge.zmqPort!);
    await good.handshake();
    while (r.bridge.publisher!.readyPeers() < 1) await new Promise((x) => setTimeout(x, 10));
    r.node.mine(1);
    await r.bridge.checkTip();
    assert.equal((await good.hashblock()).seq, 0);
    good.end();
  } finally {
    await r.close();
  }
});
