// Randomness for keys. Every recovery phrase and every key seed in LMEOW comes
// from randomSeed32. Wallets have lost money in three ways that this file is
// built against.
//
// 1. A weak generator stood behind the phrase. Ill Bloom, 2026: a homemade
//    generator from an old library, about 2^47 possible phrases. Milk Sad,
//    2023: a 32 bit seed. Here the only source is the operating system's
//    generator, reached through Node's built in crypto module by its full
//    name. There is no fallback.
// 2. The right generator existed and another one was called. Coldcard, 2026:
//    a software generator with the same name took the place of the hardware
//    one, and nothing failed for five years. Here two functions are read and
//    mixed, crypto.randomBytes and webcrypto.getRandomValues. They are two
//    doors to one generator inside Node, not two generators. Reading both
//    catches a JavaScript function that was replaced by other code. It does
//    not catch a fault deep in the system, because both would carry it. The
//    program also stops when one of them looks stuck or when the crypto
//    object was replaced.
// 3. One machine state was copied, for example a cloned virtual machine. Here
//    the time, the process number and what the user types are mixed in. They
//    add to the system's randomness and never replace it.
//
// The checks below catch a source that is missing, stuck or swapped by
// accident. They cannot catch a generator that looks random and is not. Rule 1
// and the dependency test in entropy.test.ts are the guard against that.
import { randomBytes as nodeRandomBytes, webcrypto } from 'node:crypto';
import { sha3_256 } from '@noble/hashes/sha3.js';
import type { Bytes } from './types.ts';
import { concat, equal, utf8 } from './bytes.ts';

export class EntropyError extends Error {
  constructor(message: string) {
    super(`${message} No key was made. Do not create a wallet on this computer until the cause is known.`);
    this.name = 'EntropyError';
  }
}

export interface EntropySources {
  // Node's own generator.
  node(n: number): Bytes;
  // The Web Crypto generator of the same Node build.
  web(n: number): Bytes;
  // 16 bytes that are not secret. They make two copies of one machine state give different results.
  moment(): Bytes;
}

export const SYSTEM_SOURCES: EntropySources = Object.freeze({
  node: (n: number): Bytes => new Uint8Array(nodeRandomBytes(n)),
  web: (n: number): Bytes => {
    const out = new Uint8Array(n);
    webcrypto.getRandomValues(out);
    return out;
  },
  moment: (): Bytes => {
    const b = new Uint8Array(MOMENT_BYTES);
    const v = new DataView(b.buffer);
    v.setBigUint64(0, process.hrtime.bigint(), true);
    v.setUint32(8, process.pid >>> 0, true);
    v.setUint32(12, Math.floor(Date.now() / 1000) >>> 0, true);
    return b;
  },
});

const TAG = 'LMEOW-ENTROPY-v1';
const SAMPLE_BYTES = 32;
const MOMENT_BYTES = 16;
export const MAX_EXTRA_BYTES = 65_536;
// 32 random bytes hold fewer than 9 different values about once in 10^18 tries.
// A buffer that was never filled, or a short repeating pattern, holds fewer.
const MIN_DISTINCT_BYTES = 9;

function checkSample(name: string, b: Bytes): void {
  if (!(b instanceof Uint8Array) || b.length !== SAMPLE_BYTES) {
    throw new EntropyError(`The ${name} random source returned the wrong amount of data.`);
  }
  if (new Set(b).size < MIN_DISTINCT_BYTES) throw new EntropyError(`The ${name} random source returned data that repeats.`);
}

// Other code in this program, such as the signature library, reads the global
// crypto object. It must be Node's own, with its own getRandomValues.
export function assertSystemCrypto(): void {
  if ((globalThis as { crypto?: unknown }).crypto !== webcrypto) {
    throw new EntropyError('The crypto object of this program was replaced by other code.');
  }
  if (Object.hasOwn(webcrypto, 'getRandomValues')) {
    throw new EntropyError('The random function of this program was replaced by other code.');
  }
}

// Node options that load other code into this program before it starts. That
// code could replace anything here, so the commands that make or restore a
// key refuse to run with them. Returns the option found, or undefined.
export function findPreload(execArgv: readonly string[] = process.execArgv, nodeOptions: string = process.env.NODE_OPTIONS ?? ''): string | undefined {
  const all = [...execArgv, ...nodeOptions.split(/\s+/).filter((o) => o !== '')];
  return all.find((o) => /^(-r|--require|--import|--loader|--experimental-loader)(=|$)/.test(o));
}

// 32 bytes for a key. `extra` is anything the user typed, such as dice rolls.
// The result is as hard to guess as the best of its inputs.
export function randomSeed32(extra?: Bytes, src: EntropySources = SYSTEM_SOURCES): Bytes {
  assertSystemCrypto();
  const user = extra ?? new Uint8Array(0);
  if (!(user instanceof Uint8Array) || user.length > MAX_EXTRA_BYTES) throw new EntropyError('The extra input is too long.');

  const n1 = src.node(SAMPLE_BYTES);
  const w1 = src.web(SAMPLE_BYTES);
  const n2 = src.node(SAMPLE_BYTES);
  const w2 = src.web(SAMPLE_BYTES);
  checkSample('system', n1);
  checkSample('system', n2);
  checkSample('web crypto', w1);
  checkSample('web crypto', w2);
  if (equal(n1, n2)) throw new EntropyError('The system random source returned the same data twice.');
  if (equal(w1, w2)) throw new EntropyError('The web crypto random source returned the same data twice.');
  if (equal(n1, w1) || equal(n1, w2) || equal(n2, w1) || equal(n2, w2)) {
    throw new EntropyError('Two random sources returned the same data.');
  }
  const moment = src.moment();
  if (!(moment instanceof Uint8Array) || moment.length !== MOMENT_BYTES) throw new EntropyError('The clock input has the wrong size.');

  // Every part before the extra input has a fixed length, and the extra input
  // carries its own length, so no two sets of inputs give the same bytes.
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, user.length, true);
  const all = concat(utf8(TAG), n1, w1, n2, w2, moment, len, user);
  const out = sha3_256(all);
  for (const b of [n1, w1, n2, w2, all]) b.fill(0);
  return out;
}
