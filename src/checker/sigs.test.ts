// Signatures inside (CHECKER.md, 3 APPLY): the reference's second mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tagged, toHex } from '../core/index.ts';
import type { Stream } from './export.ts';
import { chainBasic, chainRewrites, chainSigs, setSigsInside } from './export.ts';
import type { SigsInside } from './reference.ts';
import { Reference, runStream } from './reference.ts';

function made(mode: SigsInside, make: () => Stream): Stream {
  setSigsInside(mode);
  try {
    return make();
  } finally {
    setSigsInside('none');
  }
}

const sum = (b: Uint8Array) => toHex(tagged('T', b));

test('with true answer bytes, mldsa and both give the same bytes as none', () => {
  for (const make of [() => chainBasic(40), chainRewrites]) {
    const none = made('none', make);
    for (const mode of ['mldsa', 'both'] as const) {
      const other = made(mode, make);
      assert.equal(sum(other.requestBytes()), sum(none.requestBytes()));
      assert.equal(sum(other.answerBytes()), sum(none.answerBytes()));
    }
  }
});

test('the sigs chain, mldsa and both: every case as wanted, replay gives the same answers', () => {
  const answers: Record<string, string> = {};
  for (const mode of ['mldsa', 'both'] as const) {
    const s = made(mode, chainSigs);
    assert.ok(s.notes.length >= 15, `${mode}: ${s.notes.length} cases`);
    for (const n of s.notes) assert.ok(n.startsWith('ok  '), `${mode}: ${n}`);
    const again = runStream(new Reference(s.params, { sigsInside: mode }), s.requestBytes());
    assert.equal(sum(again), sum(s.answerBytes()));
    // The first mode trusts the bytes; the reference refuses to model the lies.
    assert.throws(() => runStream(new Reference(s.params), s.requestBytes()), /signature answer/);
    answers[mode] = sum(s.answerBytes());
  }
  // mldsa refuses the lying backup bytes that both recomputes.
  assert.notEqual(answers.mldsa, answers.both);
});

test('the sigs chain needs a mode that recomputes', () => {
  assert.throws(() => made('none', chainSigs), /needs sigsInside/);
});
