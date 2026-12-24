// Round 8. The bridge knows every code the node sends, read from the node's own source, so the
// two lists cannot drift apart without this test failing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KNOWN_CODES, SUBMIT_MEANING, codeText } from './node.ts';

const SRC = join(import.meta.dirname, '..');
const PATTERNS = [/rejected\('([a-z-]+)'/g, /ConsensusError\('([a-z-]+)'/g, /HttpError\(\d+, '([a-z-]+)'/g, /code: '([a-z-]+)'/g];

function codesIn(dir: string): Set<string> {
  const out = new Set<string>();
  for (const f of readdirSync(join(SRC, dir))) {
    if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue;
    const text = readFileSync(join(SRC, dir, f), 'utf8');
    for (const p of PATTERNS) for (const m of text.matchAll(p)) out.add(m[1]);
  }
  return out;
}

test('nodecodes: every code in src/node and src/core is known to the bridge, with a meaning for a submit', () => {
  const codes = new Set([...codesIn('node'), ...codesIn('core')]);
  assert.ok(codes.size > 30, `read ${codes.size} codes`);
  for (const c of ['weighed', 'template-mismatch', 'invalid-block', 'bad-parent', 'checkpoint-conflict']) assert.ok(codes.has(c), `the node source still sends ${c}`);
  const missing = [...codes].filter((c) => !KNOWN_CODES.has(c));
  assert.deepEqual(missing, []);
  for (const c of codes) assert.equal(codeText(c), c);
  assert.equal(SUBMIT_MEANING.duplicate, 'taken');
  assert.equal(SUBMIT_MEANING.weighed, 'refused');
  assert.equal(codeText('made-up'), 'a code this bridge does not know');
});
