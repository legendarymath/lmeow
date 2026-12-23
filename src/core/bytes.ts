import type { Bytes } from './types.ts';
import { ConsensusError } from './errors.ts';

const HEX = '0123456789abcdef';
const U32_MAX = 0xffff_ffff;
const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;

export function toHex(b: Bytes): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += HEX[b[i] >> 4] + HEX[b[i] & 15];
  return s;
}

export function fromHex(hex: string): Bytes {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new ConsensusError('bad-hex', 'expected an even number of hex digits');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function concat(...parts: Bytes[]): Bytes {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function equal(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function utf8(s: string): Bytes {
  return new TextEncoder().encode(s);
}

function rangeError(what: string, n: number | bigint): ConsensusError {
  return new ConsensusError('bad-encoding', `${what} out of range: ${n}`);
}

export class Writer {
  private buf = new Uint8Array(256);
  private len = 0;

  private room(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  u8(n: number): this {
    if (!Number.isInteger(n) || n < 0 || n > 0xff) throw rangeError('u8', n);
    this.room(1);
    this.buf[this.len++] = n;
    return this;
  }

  u32(n: number): this {
    if (!Number.isInteger(n) || n < 0 || n > U32_MAX) throw rangeError('u32', n);
    this.room(4);
    new DataView(this.buf.buffer).setUint32(this.len, n, true);
    this.len += 4;
    return this;
  }

  u64(n: number | bigint): this {
    if (typeof n === 'number' && !Number.isSafeInteger(n)) throw rangeError('u64', n);
    const v = BigInt(n);
    if (v < 0n || v > U64_MAX) throw rangeError('u64', n);
    this.room(8);
    new DataView(this.buf.buffer).setBigUint64(this.len, v, true);
    this.len += 8;
    return this;
  }

  u128(n: bigint): this {
    if (typeof n !== 'bigint' || n < 0n || n > U128_MAX) throw rangeError('u128', n);
    this.room(16);
    const view = new DataView(this.buf.buffer);
    view.setBigUint64(this.len, n & U64_MAX, true);
    view.setBigUint64(this.len + 8, n >> 64n, true);
    this.len += 16;
    return this;
  }

  bytes(b: Bytes): this {
    this.room(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
    return this;
  }

  varBytes(b: Bytes): this {
    return this.u32(b.length).bytes(b);
  }

  finish(): Bytes {
    return this.buf.slice(0, this.len);
  }
}

export class Reader {
  private readonly b: Bytes;
  private readonly view: DataView;
  private pos = 0;

  constructor(b: Bytes) {
    this.b = b;
    this.view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }

  private take(n: number): number {
    if (this.pos + n > this.b.length) {
      throw new ConsensusError('bad-encoding', `need ${n} bytes at offset ${this.pos}, have ${this.b.length - this.pos}`);
    }
    const at = this.pos;
    this.pos += n;
    return at;
  }

  u8(): number {
    return this.b[this.take(1)];
  }

  u32(): number {
    return this.view.getUint32(this.take(4), true);
  }

  u64(): bigint {
    return this.view.getBigUint64(this.take(8), true);
  }

  u64n(): number {
    const v = this.u64();
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw rangeError('u64 as number', v);
    return Number(v);
  }

  u128(): bigint {
    const at = this.take(16);
    return this.view.getBigUint64(at, true) | (this.view.getBigUint64(at + 8, true) << 64n);
  }

  bytes(n: number): Bytes {
    const at = this.take(n);
    return this.b.slice(at, at + n);
  }

  varBytes(max: number): Bytes {
    const n = this.u32();
    if (n > max) throw new ConsensusError('bad-encoding', `length ${n} over limit ${max}`);
    return this.bytes(n);
  }

  done(): boolean {
    return this.pos === this.b.length;
  }

  assertDone(): void {
    if (!this.done()) throw new ConsensusError('trailing-bytes', `${this.b.length - this.pos} unread bytes`);
  }
}
