// Random chains: the same seed gives the same bytes, and a fresh Reference replays each chain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tagged, toHex } from '../core/index.ts';
import { setSigsInside } from './export.ts';
import { fuzzChain } from './fuzz.ts';
import type { SigsInside } from './reference.ts';
import { Reference, runStream } from './reference.ts';

const sum = (b: Uint8Array) => toHex(tagged('T', b));

function build(mode: SigsInside, n: number) {
  setSigsInside(mode);
  try {
    return fuzzChain('fuzz-test', n);
  } finally {
    setSigsInside('none');
  }
}

test('fuzz chains replay, and the same seed gives the same bytes', () => {
  for (const [mode, n] of [['none', 0], ['none', 1], ['none', 2], ['mldsa', 3], ['both', 4]] as const) {
    const a = build(mode, n);
    const again = runStream(new Reference(a.stream.params, { sigsInside: mode }), a.stream.requestBytes());
    assert.equal(sum(again), sum(a.stream.answerBytes()), `${mode} ${n}: replay`);
    assert.ok(a.stream.requestCount() <= 200, `${mode} ${n}: ${a.stream.requestCount()} requests`);
    if (n === 0) {
      const b = build(mode, n);
      assert.equal(sum(b.stream.requestBytes()), sum(a.stream.requestBytes()));
      assert.equal(sum(b.stream.answerBytes()), sum(a.stream.answerBytes()));
    }
  }
});
