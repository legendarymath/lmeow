import { createHash } from 'node:crypto';
import { concat, fromHex } from '../core/index.ts';
import type { Bytes } from '../core/index.ts';
import { WORK_BYTES } from './work.ts';

export interface Notify {
  jobId: string;
  prevhash: string;
  coinb1: string;
  coinb2: string;
  branch: string[];
  version: string;
  nbits: string;
  ntime: string;
  clean: boolean;
}

const HEX8 = /^[0-9a-fA-F]{8}$/;

export function sha256d(data: Bytes): Bytes {
  const once = createHash('sha256').update(data).digest();
  return new Uint8Array(createHash('sha256').update(once).digest());
}

// Reverses the bytes inside each 4 byte word. Used for the Stratum prevhash form, both ways.
export function swapWords(b: Bytes): Bytes {
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i += 4) for (let j = 0; j < 4; j++) out[i + j] = b[i + 3 - j];
  return out;
}

export function parseNotify(params: unknown): Notify {
  if (!Array.isArray(params) || params.length < 9) throw new Error('mining.notify needs 9 parameters');
  const [jobId, prevhash, coinb1, coinb2, branch, version, nbits, ntime, clean] = params;
  const isHex = (v: unknown): v is string => typeof v === 'string' && /^([0-9a-fA-F]{2})*$/.test(v);
  if (typeof jobId !== 'string' && typeof jobId !== 'number') throw new Error('bad job id');
  if (!isHex(prevhash) || prevhash.length !== 64) throw new Error('prevhash must be 64 hex digits');
  if (!isHex(coinb1) || !isHex(coinb2)) throw new Error('coinb1 and coinb2 must be hex');
  if (!Array.isArray(branch) || !branch.every((h) => isHex(h) && h.length === 64)) throw new Error('bad merkle branch');
  for (const [name, v] of [['version', version], ['nbits', nbits], ['ntime', ntime]] as const) {
    if (typeof v !== 'string' || !HEX8.test(v)) throw new Error(`${name} must be 8 hex digits`);
  }
  return { jobId: String(jobId), prevhash, coinb1, coinb2, branch, version, nbits, ntime, clean: clean === true };
}

// Builds the 80 byte work header from a job, the way cpuminer does for Scrypt coins.
export function buildWorkHeader(n: Notify, extranonce1: Bytes, extranonce2: Bytes, ntime = parseInt(n.ntime, 16), nonce = 0): Bytes {
  let root = sha256d(concat(fromHex(n.coinb1), extranonce1, extranonce2, fromHex(n.coinb2)));
  for (const h of n.branch) root = sha256d(concat(root, fromHex(h)));
  const out = new Uint8Array(WORK_BYTES);
  const view = new DataView(out.buffer);
  view.setUint32(0, parseInt(n.version, 16), true);
  out.set(swapWords(fromHex(n.prevhash)), 4);
  out.set(root, 36);
  view.setUint32(68, ntime, true);
  view.setUint32(72, parseInt(n.nbits, 16), true);
  view.setUint32(76, nonce, true);
  return out;
}

const DIFF1 = 0xffffn << 224n;
const SCALE = 1_000_000;

// Scrypt convention: share target = floor(0xffff * 2^224 / d). Fractional d is kept to 6 decimals.
export function shareTarget(difficulty: number): bigint {
  if (!Number.isFinite(difficulty) || difficulty <= 0) throw new Error(`bad share difficulty: ${difficulty}`);
  const scaled = BigInt(Math.max(1, Math.round(difficulty * SCALE)));
  return (DIFF1 * BigInt(SCALE)) / scaled;
}

export function hex32(n: number): string {
  return n.toString(16).padStart(8, '0');
}
