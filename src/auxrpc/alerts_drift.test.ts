// Round 9b. The list of alert prefixes never drifts from the code again. Every line the bridge's
// sources write that begins with two or more words in capitals and a colon is checked against
// ALERT_PREFIXES, and every prefix in the list must still be written somewhere. A line left out
// of alerts.log on purpose is named below with its reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALERT_PREFIXES } from './alerts.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

// Lines that start in capitals and stay out of alerts.log, each with its reason.
const NOT_ALERTS: Record<string, string> = {
  'PAYMENTS UNBLOCKED': 'the all clear after PAYMENTS BLOCKED. Nothing is left to do, so it goes to standard output only.',
};

function sources(): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of readdirSync(HERE)) {
    if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue;
    out.set(f, readFileSync(join(HERE, f), 'utf8'));
  }
  return out;
}

// A string literal that opens with two or more words in capitals and a colon.
function capitalLines(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [f, text] of sources()) {
    if (f === 'alerts.ts') continue;
    for (const m of text.matchAll(/[`'"]((?:[A-Z]+ )+[A-Z]+):/g)) {
      const at = found.get(m[1]) ?? [];
      at.push(f);
      found.set(m[1], at);
    }
  }
  return found;
}

test('alerts: every capital led line of the bridge is an alert or is named as left out with its reason', () => {
  const found = capitalLines();
  assert.ok(found.size >= 20, `the scan found ${found.size} lines, it reads the wrong folder`);
  const missing = [...found.keys()].filter((k) => !ALERT_PREFIXES.includes(k) && !(k in NOT_ALERTS));
  assert.deepEqual(missing, [], `lines that would never reach alerts.log: ${missing.join(', ')}`);
  for (const k of Object.keys(NOT_ALERTS)) assert.ok(!ALERT_PREFIXES.includes(k), `${k} is both an alert and left out`);
});

test('alerts: every prefix in the list is still written by the bridge, and no prefix of the list hides another', () => {
  const found = capitalLines();
  const dead = ALERT_PREFIXES.filter((p) => !found.has(p));
  assert.deepEqual(dead, [], `prefixes no code writes: ${dead.join(', ')}`);
  for (const k of Object.keys(NOT_ALERTS)) assert.ok(found.has(k), `${k} is named as left out but no code writes it`);
  // A line left out must not start with an alert prefix, or it would reach alerts.log anyway.
  for (const k of Object.keys(NOT_ALERTS)) assert.ok(!ALERT_PREFIXES.some((p) => k.startsWith(p)), k);
});
