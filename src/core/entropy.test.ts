// Tests for the randomness behind every key. The cases named in the comments
// are real losses. A failing test here means a key could be guessable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { webcrypto } from 'node:crypto';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { EntropyError, MAX_EXTRA_BYTES, SYSTEM_SOURCES, assertSystemCrypto, randomSeed32 } from './entropy.ts';
import type { EntropySources } from './entropy.ts';
import { concat, toHex, utf8 } from './bytes.ts';

function filled(start: number): Uint8Array {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = (start + i * 7) & 0xff;
  return b;
}

// Fixed sources, so the mix can be checked by hand. Each call returns a new sample.
function fixedSources(over: Partial<{ node: Uint8Array[]; web: Uint8Array[]; moment: Uint8Array }> = {}): EntropySources {
  const node = over.node ?? [filled(1), filled(3)];
  const web = over.web ?? [filled(2), filled(4)];
  let n = 0;
  let w = 0;
  return {
    node: () => Uint8Array.from(node[n++]),
    web: () => Uint8Array.from(web[w++]),
    moment: () => Uint8Array.from(over.moment ?? new Uint8Array(16).fill(9)),
  };
}

test('a seed is 32 bytes and two seeds differ', () => {
  const a = randomSeed32();
  const b = randomSeed32();
  assert.equal(a.length, 32);
  assert.equal(b.length, 32);
  assert.notEqual(toHex(a), toHex(b));
});

test('the mix is the SHA3-256 of the tag, the four samples, the clock bytes and the extra input with its length', () => {
  const extra = utf8('3 1 6 6 2');
  const len = new Uint8Array([extra.length, 0, 0, 0]);
  const expected = sha3_256(concat(utf8('LMEOW-ENTROPY-v1'), filled(1), filled(2), filled(3), filled(4), new Uint8Array(16).fill(9), len, extra));
  assert.equal(toHex(randomSeed32(extra, fixedSources())), toHex(expected));
});

test('every input changes the result', () => {
  const base = toHex(randomSeed32(undefined, fixedSources()));
  const seen = new Set([base]);
  const variants: EntropySources[] = [
    fixedSources({ node: [filled(11), filled(3)] }),
    fixedSources({ node: [filled(1), filled(13)] }),
    fixedSources({ web: [filled(12), filled(4)] }),
    fixedSources({ web: [filled(2), filled(14)] }),
    fixedSources({ moment: new Uint8Array(16).fill(8) }),
  ];
  for (const v of variants) seen.add(toHex(randomSeed32(undefined, v)));
  seen.add(toHex(randomSeed32(utf8('a'), fixedSources())));
  seen.add(toHex(randomSeed32(utf8('b'), fixedSources())));
  assert.equal(seen.size, 8);
});

test('no extra input and an empty extra input give the same result', () => {
  assert.equal(toHex(randomSeed32(undefined, fixedSources())), toHex(randomSeed32(new Uint8Array(0), fixedSources())));
});

test('what the user types only adds: with a weak machine source two different inputs still give different seeds', () => {
  const a = randomSeed32(utf8('dice 1 2 3'), fixedSources());
  const b = randomSeed32(utf8('dice 1 2 4'), fixedSources());
  assert.notEqual(toHex(a), toHex(b));
});

test('a source that was never filled is refused', () => {
  assert.throws(() => randomSeed32(undefined, fixedSources({ node: [new Uint8Array(32), filled(3)] })), EntropyError);
  assert.throws(() => randomSeed32(undefined, fixedSources({ web: [filled(2), new Uint8Array(32)] })), EntropyError);
});

test('a source with a short repeating pattern is refused', () => {
  const pattern = new Uint8Array(32);
  for (let i = 0; i < 32; i++) pattern[i] = [0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4][i % 8];
  assert.throws(() => randomSeed32(undefined, fixedSources({ node: [pattern, filled(3)] })), EntropyError);
});

test('a source that returns the same data twice is refused', () => {
  assert.throws(() => randomSeed32(undefined, fixedSources({ node: [filled(1), filled(1)] })), EntropyError);
  assert.throws(() => randomSeed32(undefined, fixedSources({ web: [filled(2), filled(2)] })), EntropyError);
});

test('two sources that return the same data are refused', () => {
  assert.throws(() => randomSeed32(undefined, fixedSources({ node: [filled(1), filled(3)], web: [filled(1), filled(4)] })), EntropyError);
  assert.throws(() => randomSeed32(undefined, fixedSources({ node: [filled(1), filled(3)], web: [filled(2), filled(3)] })), EntropyError);
});

test('a source that returns the wrong amount of data is refused', () => {
  assert.throws(() => randomSeed32(undefined, fixedSources({ node: [filled(1).subarray(0, 16), filled(3)] })), EntropyError);
  assert.throws(() => randomSeed32(undefined, fixedSources({ moment: new Uint8Array(8) })), EntropyError);
  assert.throws(() => randomSeed32(new Uint8Array(MAX_EXTRA_BYTES + 1), fixedSources()), EntropyError);
});

// Coldcard 2026 and Ill Bloom 2026: another generator stood where the system one should be.
test('a replaced crypto object stops key creation', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  const fake = { getRandomValues: (b: Uint8Array) => b.fill(7) };
  Object.defineProperty(globalThis, 'crypto', { value: fake, configurable: true });
  try {
    assert.throws(() => assertSystemCrypto(), EntropyError);
    assert.throws(() => randomSeed32(), EntropyError);
  } finally {
    Object.defineProperty(globalThis, 'crypto', original);
  }
  assertSystemCrypto();
});

test('a replaced random function on the real crypto object stops key creation', () => {
  Object.defineProperty(webcrypto, 'getRandomValues', { value: (b: Uint8Array) => b.fill(7), configurable: true });
  try {
    assert.throws(() => randomSeed32(), EntropyError);
  } finally {
    delete (webcrypto as unknown as Record<string, unknown>).getRandomValues;
  }
  assertSystemCrypto();
  assert.equal(randomSeed32().length, 32);
});

test('options that load other code into the program are found', async () => {
  const { findPreload } = await import('./entropy.ts');
  assert.equal(findPreload([], ''), undefined);
  assert.equal(findPreload(['--test', '--no-warnings'], '--max-old-space-size=4096'), undefined);
  assert.equal(findPreload(['--require', './x.js'], ''), '--require');
  assert.equal(findPreload(['-r', './x.js'], ''), '-r');
  assert.equal(findPreload([], '--import=./x.mjs'), '--import=./x.mjs');
  assert.equal(findPreload([], '  --max-old-space-size=4096   --loader ./x.mjs'), '--loader');
  assert.equal(findPreload(['--experimental-loader=./x.mjs'], ''), '--experimental-loader=./x.mjs');
  // A longer option that only starts the same way is not a preload.
  assert.equal(findPreload(['--report-on-signal'], '--redirect-warnings=x'), undefined);
});

test('the system sources cannot be swapped at run time', () => {
  assert.ok(Object.isFrozen(SYSTEM_SOURCES));
  assert.throws(() => {
    (SYSTEM_SOURCES as { node: unknown }).node = () => new Uint8Array(32);
  }, TypeError);
});

test('1,000 seeds are all different and no bit is stuck', () => {
  const N = 1000;
  const ones = new Array<number>(256).fill(0);
  const seen = new Set<string>();
  for (let i = 0; i < N; i++) {
    const s = randomSeed32();
    seen.add(toHex(s));
    for (let bit = 0; bit < 256; bit++) if ((s[bit >> 3] >> (bit & 7)) & 1) ones[bit]++;
  }
  assert.equal(seen.size, N);
  // A fair bit lands outside 350 to 650 about once in 10^21 tries.
  for (let bit = 0; bit < 256; bit++) assert.ok(ones[bit] >= 350 && ones[bit] <= 650, `bit ${bit} was set ${ones[bit]} times of ${N}`);
});

// The tripwires. They fail when someone later adds the kind of code or package
// that has drained wallets before.
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(ts|js|mjs)$/.test(name) && !name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

const SRC = join(import.meta.dirname, '..');

test('no key handling code uses Math.random or a generator of its own', () => {
  const banned = /Math\.random|mulberry|xorshift|mersenne|mt19937|seedrandom|crypto-js|CryptoJS/;
  // keeper and auto are the automated door (spec 14). The keeper holds keys, and the runner must never grow a generator either.
  for (const dir of ['core', 'wallet', 'signer', 'keeper', 'auto']) {
    if (!existsSync(join(SRC, dir))) continue;
    for (const f of sourceFiles(join(SRC, dir))) {
      const text = readFileSync(f, 'utf8');
      const hit = banned.exec(text);
      // This file names the banned words in its own comments.
      if (f.endsWith('entropy.ts')) continue;
      assert.equal(hit, null, `${f} contains ${hit?.[0]}`);
    }
  }
});

test('only entropy.ts and the key file code draw randomness for secrets, and the key code goes through randomSeed32', () => {
  const keys = readFileSync(join(SRC, 'core', 'keys.ts'), 'utf8');
  assert.ok(keys.includes('randomSeed32('), 'keys.ts must take its randomness from randomSeed32');
  assert.ok(!keys.includes('generateMnemonic'), 'keys.ts must not call the library generator directly');
  const keyfile = readFileSync(join(SRC, 'signer', 'keyfile.ts'), 'utf8');
  assert.ok(keyfile.includes('randomSeed32('), 'the signer key file must take its seed from randomSeed32');
});

test('the dependency list holds no package known for weak or replaced randomness', () => {
  const lock = JSON.parse(readFileSync(join(SRC, '..', 'package-lock.json'), 'utf8')) as { packages: Record<string, { integrity?: string; link?: boolean }> };
  // Exact package names. `bip39` is the unscoped package whose forks swapped the generator. LMEOW uses @scure/bip39.
  const banned = new Set([
    'crypto-js', 'randombytes', 'seedrandom', 'mersenne-twister', 'random-js', 'brorand', 'isaac', 'secure-random',
    'get-random-values', 'react-native-get-random-values', 'react-native-randombytes', 'bip39', 'elliptic',
  ]);
  for (const [path, info] of Object.entries(lock.packages)) {
    if (path === '') continue;
    const name = path.replace(/^.*node_modules\//, '');
    assert.ok(!banned.has(name), `package ${name} is on the banned list`);
    assert.ok(info.link || typeof info.integrity === 'string', `package ${path} has no integrity hash in the lock file`);
  }
});

test('the libraries that make keys are pinned to exact versions', () => {
  const pkg = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
  for (const name of ['@noble/hashes', '@noble/post-quantum', '@scure/base', '@scure/bip39']) {
    assert.match(pkg.dependencies[name], /^\d+\.\d+\.\d+$/, `${name} must be an exact version`);
  }
});
