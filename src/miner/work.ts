import type { Bytes } from '../core/index.ts';

export const WORK_BYTES = 80;
export const TIME_OFFSET = 68;
export const NONCE_OFFSET = 76;
export const NONCE_SPACE = 2 ** 32;
const MAX_TARGET = (1n << 256n) - 1n;

export interface NonceRange {
  start: number;
  end: number;
}

// Splits the u32 nonce space into equal, disjoint ranges, one per thread.
// The last range also takes the remainder so the whole space is covered.
export function nonceRange(index: number, threads: number, space = NONCE_SPACE): NonceRange {
  if (!Number.isInteger(threads) || threads < 1) throw new Error(`bad thread count: ${threads}`);
  if (!Number.isInteger(index) || index < 0 || index >= threads) throw new Error(`bad thread index: ${index}`);
  const size = Math.floor(space / threads);
  const start = size * index;
  return { start, end: index === threads - 1 ? space : start + size };
}

// 32 bytes, big endian.
export function targetToBytes(target: bigint): Bytes {
  let t = target < 0n ? 0n : target > MAX_TARGET ? MAX_TARGET : target;
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(t & 0xffn);
    t >>= 8n;
  }
  return out;
}

// The puzzle hash is read as a little endian number, the target bytes are big endian.
export function meetsTarget(powHash: Bytes, targetBE: Bytes): boolean {
  for (let i = 0; i < 32; i++) {
    const h = powHash[31 - i];
    if (h !== targetBE[i]) return h < targetBE[i];
  }
  return true;
}

export function hashToNumber(powHash: Bytes): bigint {
  let n = 0n;
  for (let i = 31; i >= 0; i--) n = (n << 8n) | BigInt(powHash[i]);
  return n;
}

export function setWorkField(work: Bytes, offset: number, value: number): Bytes {
  const out = work.slice();
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(offset, value, true);
  return out;
}

export function formatRate(hashesPerSecond: number): string {
  if (hashesPerSecond >= 1e6) return `${(hashesPerSecond / 1e6).toFixed(2)} MH/s`;
  if (hashesPerSecond >= 1e3) return `${(hashesPerSecond / 1e3).toFixed(2)} kH/s`;
  return `${hashesPerSecond.toFixed(1)} H/s`;
}
