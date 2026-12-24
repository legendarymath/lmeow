// A ZeroMQ PUB socket that sends one `hashblock` message for each new LMEOW tip, as Dogecoin's
// -zmqpubhashblock does. Some pool programs fetch new work only on these messages and do not start
// without one (ops/rehearsal/README.md, difference 1). Plain ZMTP 3.0 (rfc.zeromq.org/spec/23)
// with the NULL mechanism, written here on node:net, so no ZeroMQ library is needed.
//
// What a peer receives after the handshake, for each tip, as three frames:
//   01 09 "hashblock"
//   01 20 <the 32 bytes of the block id, in the order createauxblock writes its hash>
//   00 04 <u32 little endian counter, 0 for the first message, one more for each message>
//
// The port carries no secret. It is still a listening port, and a pool that never hears of a new
// tip mines on an old one. So an address outside allowFrom is closed at once. A peer that has not
// finished the handshake waits in a small pool of its own, closed after ZMQ_HANDSHAKE_MS, and the
// oldest is closed when a newer one arrives and the pool is full. A finished peer is never closed
// to make room: over the cap of its address, or over the total cap, the newcomer is refused. Dead
// sockets go by TCP keepalive and by write errors. A peer that sends anything malformed or too
// large is dropped, so is a reader that falls behind. There is no heartbeat. A peer's bytes go to
// the handshake parser below and nowhere else, and every drop reason is a fixed text. Drops are
// counted, never written one by one, so a stranger cannot fill the log.
//
// So a local process that takes every place before the pool connects keeps the pool out. The
// refusals show in the summary line. Guard this port as the RPC port is guarded.
import { createServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import type { Bytes } from '../core/index.ts';
import { StrangerLog, due } from './quiet.ts';

// Peers that finished the handshake, in all.
export const ZMQ_MAX_PEERS = 32;
// Peers that finished the handshake, from one address. A setting: zmqMaxPerAddress.
export const ZMQ_MAX_PER_ADDRESS = 8;
// The loud line for a newcomer refused because its address holds every place: the first at once,
// then at most one sum this often.
export const ZMQ_REFUSED_LINE_MS = 3600_000;
// TCP keepalive on every accepted socket, so a peer that vanished is closed by the system.
export const ZMQ_KEEPALIVE_MS = 30_000;
// Peers that have not finished it yet.
export const ZMQ_MAX_WAITING = 8;
export const ZMQ_HANDSHAKE_MS = 5_000;
// A reader with more than this waiting to be sent is dropped.
export const ZMQ_MAX_BUFFERED = 256 * 1024;
// No frame a subscriber sends is longer: commands, subscriptions and pings are short.
export const ZMQ_MAX_FRAME = 1024;

const FLAG_MORE = 0x01;
const FLAG_LONG = 0x02;
const FLAG_COMMAND = 0x04;
const TOPIC = new TextEncoder().encode('hashblock');
const ascii = (b: Buffer) => b.toString('latin1');

// signature FF, 8 bytes of padding, 7F, version 3.0, mechanism "NULL" in 20 bytes, as-server 0,
// 31 bytes of filler.
export function zmqGreeting(): Buffer {
  const g = Buffer.alloc(64);
  g[0] = 0xff;
  g[9] = 0x7f;
  g[10] = 3;
  g[11] = 0;
  g.write('NULL', 12, 'latin1');
  return g;
}

// A command frame: flags, size, then the name with its length byte, then the body.
export function zmqCommand(name: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const payload = Buffer.concat([Buffer.from([name.length]), Buffer.from(name, 'latin1'), body]);
  if (payload.length > 255) throw new Error('command too long for a short frame');
  return Buffer.concat([Buffer.from([FLAG_COMMAND, payload.length]), payload]);
}

// READY with the one property Socket-Type = PUB.
export function zmqReady(socketType: string): Buffer {
  const name = Buffer.from('Socket-Type', 'latin1');
  const value = Buffer.from(socketType, 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(value.length);
  return zmqCommand('READY', Buffer.concat([Buffer.from([name.length]), name, len, value]));
}

export function hashblockMessage(id: Bytes, sequence: number): Buffer {
  if (id.length !== 32) throw new Error('a block id is 32 bytes');
  const seq = Buffer.alloc(4);
  seq.writeUInt32LE(sequence >>> 0);
  return Buffer.concat([
    Buffer.from([FLAG_MORE, TOPIC.length]),
    Buffer.from(TOPIC),
    Buffer.from([FLAG_MORE, 32]),
    Buffer.from(id),
    Buffer.from([0, 4]),
    seq,
  ]);
}

// Reads the properties of a READY body. Returns undefined when they do not parse.
function properties(b: Buffer): Map<string, string> | undefined {
  const out = new Map<string, string>();
  let at = 0;
  while (at < b.length) {
    const n = b[at++];
    if (n === 0 || at + n + 4 > b.length) return undefined;
    const name = ascii(b.subarray(at, at + n)).toLowerCase();
    at += n;
    const v = b.readUInt32BE(at);
    at += 4;
    if (at + v > b.length) return undefined;
    out.set(name, ascii(b.subarray(at, at + v)));
    at += v;
  }
  return out;
}

class Peer {
  readonly socket: Socket;
  ready = false;
  private greeted = false;
  private pending: Buffer = Buffer.alloc(0);
  private readonly timer: NodeJS.Timeout;
  private readonly drop: (why: string) => void;
  private readonly onReady: () => void;

  private readonly maxBuffered: number;

  constructor(socket: Socket, handshakeMs: number, maxBuffered: number, drop: (p: Peer, why: string) => void, onReady: (p: Peer) => void) {
    this.socket = socket;
    this.maxBuffered = maxBuffered;
    this.drop = (why) => drop(this, why);
    this.onReady = () => onReady(this);
    this.timer = setTimeout(() => this.drop('no handshake in time'), handshakeMs);
    this.timer.unref();
    socket.write(zmqGreeting());
  }

  stopTimer(): void {
    clearTimeout(this.timer);
  }

  // Every byte a peer sends comes through here.
  feed(chunk: Buffer): void {
    // Every whole frame is read at once, so what waits here is at most one greeting or one
    // frame of at most ZMQ_MAX_FRAME bytes.
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    if (!this.greeted) {
      // A peer may send its greeting in parts. Check the signature as soon as it is there.
      if (this.pending.length >= 1 && this.pending[0] !== 0xff) return this.drop('not a ZMTP greeting');
      if (this.pending.length >= 10 && this.pending[9] !== 0x7f) return this.drop('not a ZMTP greeting');
      if (this.pending.length < 64) return;
      const g = this.pending.subarray(0, 64);
      if (g[10] < 3) return this.drop('ZMTP version older than 3');
      const mech = g.subarray(12, 32);
      if (ascii(mech.subarray(0, 4)) !== 'NULL' || mech.subarray(4).some((x) => x !== 0)) return this.drop('mechanism is not NULL');
      this.greeted = true;
      this.pending = this.pending.subarray(64);
      this.socket.write(zmqReady('PUB'));
    }
    for (;;) {
      if (this.pending.length < 2) return;
      const flags = this.pending[0];
      if (flags & 0xf8) return this.drop('reserved frame flag set');
      const long = (flags & FLAG_LONG) !== 0;
      const head = long ? 9 : 2;
      if (this.pending.length < head) return;
      const size = long ? this.pending.readBigUInt64BE(1) : BigInt(this.pending[1]);
      if (size > BigInt(ZMQ_MAX_FRAME)) return this.drop('frame too large');
      const end = head + Number(size);
      if (this.pending.length < end) return;
      const body = this.pending.subarray(head, end);
      this.pending = this.pending.subarray(end);
      if (!this.frame(flags, body)) return;
    }
  }

  // false when the peer was dropped.
  private frame(flags: number, body: Buffer): boolean {
    const command = (flags & FLAG_COMMAND) !== 0;
    if (command && (flags & FLAG_MORE)) {
      this.drop('a command frame cannot have more frames');
      return false;
    }
    if (!this.ready) {
      if (!command) {
        this.drop('a message before READY');
        return false;
      }
      const n = body[0] ?? 0;
      const name = ascii(body.subarray(1, 1 + n));
      if (name !== 'READY' || 1 + n > body.length) {
        this.drop('expected READY');
        return false;
      }
      const props = properties(body.subarray(1 + n));
      const type = props?.get('socket-type');
      if (type !== 'SUB' && type !== 'XSUB') {
        this.drop('a PUB socket takes SUB or XSUB peers only');
        return false;
      }
      this.ready = true;
      this.stopTimer();
      this.onReady();
      return this.ready;
    }
    if (command) {
      const n = body[0] ?? 0;
      const name = ascii(body.subarray(1, 1 + n));
      // ZMTP 3.1 heartbeat. PING is ttl (2 bytes) and up to 16 bytes of context, PONG echoes the context.
      if (name === 'PING' && body.length >= 1 + n + 2) {
        // A peer that sends PING and never reads its PONG is a slow reader too.
        if (this.socket.writableLength > this.maxBuffered) {
          this.drop('reader too slow');
          return false;
        }
        this.socket.write(zmqCommand('PONG', Buffer.from(body.subarray(1 + n + 2, 1 + n + 2 + 16))));
      }
      if (name === 'ERROR') {
        this.drop('the peer sent ERROR');
        return false;
      }
    }
    // Subscriptions, as messages with a leading 1 or 0 byte (ZMTP 3.0) or SUBSCRIBE and CANCEL
    // commands (3.1), are read and dropped. Every peer gets every message, and a subscriber filters
    // on its own side as well.
    return true;
  }
}

export interface ZmqOptions {
  host?: string;
  port: number;
  maxPeers?: number;
  maxPerAddress?: number;
  maxWaiting?: number;
  handshakeMs?: number;
  maxBuffered?: number;
  // Absent: every address may connect.
  allowFrom?: Iterable<string>;
  log?: (line: string) => void;
  // Milliseconds, as Date.now.
  now?: () => number;
  // Where drops are counted. Absent: a summary of its own, at most once a minute.
  count?: (what: string) => void;
}

export class HashblockPublisher {
  private readonly opts: ZmqOptions;
  private readonly peers = new Set<Peer>();
  private server: Server | null = null;
  private seq = 0;
  private readonly allow: Set<string> | null;
  private readonly own: StrangerLog | null;
  private readonly count: (what: string) => void;
  private refusedLineAt = -Infinity;
  // Refusals since the last line, summed up and never dropped.
  private refusedSince = 0;
  private refusedTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: ZmqOptions) {
    this.opts = opts;
    this.allow = opts.allowFrom ? new Set(opts.allowFrom) : null;
    if (opts.count) {
      this.own = null;
      this.count = opts.count;
    } else {
      const own = new StrangerLog((l) => this.log(l));
      this.own = own;
      this.count = (w) => own.count(w);
    }
  }

  private log(line: string): void {
    this.opts.log?.(`zmq: ${line}`);
  }

  private alert(line: string): void {
    this.opts.log?.(line);
  }

  // The counter the next message will carry.
  get sequence(): number {
    return this.seq;
  }

  readyPeers(): number {
    let n = 0;
    for (const p of this.peers) if (p.ready) n++;
    return n;
  }

  private drop = (p: Peer, why: string): void => {
    if (!this.peers.delete(p)) return;
    p.ready = false;
    p.stopTimer();
    if (why !== 'closed' && why !== 'publisher closed') this.count(`publisher peers dropped (${why})`);
    p.socket.destroy();
  };

  // A peer finished the handshake. A peer that was ready before is never closed for it: over the
  // cap of its address, or over the total cap, the newcomer is refused.
  private promoted = (p: Peer): void => {
    const mine = [...this.peers].filter((q) => q.ready && q.socket.remoteAddress === p.socket.remoteAddress);
    if (mine.length > (this.opts.maxPerAddress ?? ZMQ_MAX_PER_ADDRESS)) {
      this.refused();
      return this.drop(p, 'newcomer refused, its address has every place');
    }
    if (this.readyPeers() > (this.opts.maxPeers ?? ZMQ_MAX_PEERS)) this.drop(p, 'newcomer refused, the publisher is full');
  };

  start(): Promise<number> {
    const server = createServer((socket) => {
      try {
        if (this.allow && !this.allow.has(socket.remoteAddress ?? '')) {
          this.count('publisher connections refused by address');
          socket.destroy();
          return;
        }
        const waiting = [...this.peers].filter((q) => !q.ready);
        if (waiting.length >= (this.opts.maxWaiting ?? ZMQ_MAX_WAITING)) this.drop(waiting[0], 'room for a newer connection');
        socket.setNoDelay(true);
        socket.setKeepAlive(true, ZMQ_KEEPALIVE_MS);
        const p = new Peer(socket, this.opts.handshakeMs ?? ZMQ_HANDSHAKE_MS, this.opts.maxBuffered ?? ZMQ_MAX_BUFFERED, this.drop, this.promoted);
        this.peers.add(p);
        socket.on('data', (c: Buffer) => {
          try {
            p.feed(c);
          } catch (e) {
            this.drop(p, 'fault in the handshake reader');
          }
        });
        socket.on('error', () => this.drop(p, 'socket error'));
        socket.on('close', () => this.drop(p, 'closed'));
      } catch (e) {
        this.log(`accept fault: ${(e as Error).message}`);
        socket.destroy();
      }
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.port, this.opts.host ?? '127.0.0.1', () => {
        server.off('error', reject);
        server.on('error', (e) => this.log(`server error: ${e.message}`));
        resolve((server.address() as AddressInfo).port);
      });
    });
  }

  // Sends one hashblock message to every peer that finished the handshake. Never throws.
  publish(id: Bytes): void {
    try {
      const msg = hashblockMessage(id, this.seq);
      this.seq = (this.seq + 1) >>> 0;
      const limit = this.opts.maxBuffered ?? ZMQ_MAX_BUFFERED;
      for (const p of [...this.peers]) {
        if (!p.ready) continue;
        if (p.socket.writableLength > limit) {
          this.drop(p, 'reader too slow');
          continue;
        }
        p.socket.write(msg, (e) => {
          if (e) this.drop(p, 'write error');
        });
      }
    } catch (e) {
      this.log(`publish fault: ${(e as Error).message}`);
    }
  }

  // A newcomer refused because its address holds every place. The publisher listens on loopback,
  // so it is one of the operator's own programs, most likely the pool, which then mines stale
  // work. The first refusal writes the line at once. After it at most one line an hour, which
  // says how many were refused since the last line. A timer writes that sum when the hour ends,
  // and close() writes what is left, so no refusal is skipped silently.
  private refused(): void {
    const now = this.opts.now?.() ?? Date.now();
    this.refusedSince++;
    if (due(now, this.refusedLineAt, ZMQ_REFUSED_LINE_MS)) return this.sumRefused();
    if (this.refusedTimer === null) {
      this.refusedTimer = setTimeout(() => this.sumRefused(), Math.max(0, this.refusedLineAt + ZMQ_REFUSED_LINE_MS - now));
      this.refusedTimer.unref?.();
    }
  }

  private sumRefused(): void {
    if (this.refusedTimer !== null) clearTimeout(this.refusedTimer);
    this.refusedTimer = null;
    const n = this.refusedSince;
    if (n === 0) return;
    this.refusedSince = 0;
    this.refusedLineAt = this.opts.now?.() ?? Date.now();
    const summed = this.firstRefusalWritten;
    this.firstRefusalWritten = true;
    // Without the 'zmq: ' of the other publisher lines: alerts.log takes a line by its first words.
    this.alert(
      summed
        ? `PUBLISHER REFUSED A SUBSCRIBER: ${n} ${n === 1 ? 'subscriber was' : 'subscribers were'} refused since the last such line, because their address holds every place. If one of them is the pool, the pool gets no new work and mines stale blocks. A process on that address took the places first.`
        : 'PUBLISHER REFUSED A SUBSCRIBER: its address holds every place. If that subscriber is the pool, the pool gets no new work and mines stale blocks. A process on that address took the places first. Further refusals are summed up in one line an hour.',
    );
  }

  private firstRefusalWritten = false;

  close(): Promise<void> {
    this.sumRefused();
    for (const p of [...this.peers]) this.drop(p, 'publisher closed');
    this.own?.stop();
    const s = this.server;
    this.server = null;
    return new Promise((r) => (s ? s.close(() => r()) : r()));
  }
}
