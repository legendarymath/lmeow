// The 24 words stay on the screen and on paper, and no signature is made with a replaced random source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { EntropyError, backupSign, keyFromMnemonic, sign, verify } from '../core/index.ts';

const ui = (f: string) => readFileSync(join(import.meta.dirname, 'ui', f), 'utf8').replace(/\r\n/g, '\n');

test('the words cannot be selected, and one line under them says paper only', () => {
  const css = ui('style.css');
  const rules = [...css.matchAll(/([^{}]*\.words[^{}]*)\{([^{}]*)\}/g)].map((m) => m[2]).join(';');
  assert.doesNotMatch(rules, /user-select:(?!none)/);
  assert.match(css, /\.words\{[^}]*-webkit-user-select:none;user-select:none/);
  assert.match(ui('index.html'), /<ol class="words" id="words"><\/ol>\n\s*<p class="hint">Write them on paper only\. Never copy them, photograph them or take a screenshot\.<\/p>/);
});

test('while the words are shown nothing is copied from the page, and the address can still be copied', () => {
  const els = new Map<string, any>();
  const el = (id: string) => {
    if (!els.has(id)) els.set(id, { id, hidden: true, textContent: '', dataset: {}, on: {} as Record<string, (e: unknown) => void>, addEventListener(t: string, f: (e: unknown) => void) { this.on[t] = f; }, querySelector: () => null, replaceChildren() {}, append() {}, contains: () => false, parentElement: { dataset: {} } });
    return els.get(id);
  };
  const on: Record<string, (e: unknown) => void> = {};
  const ctx: Record<string, unknown> = {
    location: { hash: '', pathname: '/' },
    history: { replaceState() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { getElementById: el, body: { dataset: {} }, title: '', visibilityState: 'visible', hasFocus: () => true, querySelectorAll: () => [], createElement: () => el('new'), addEventListener(t: string, f: (e: unknown) => void) { on[t] = f; } },
    addEventListener() {},
    scrollTo() {},
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout() {},
    URLSearchParams,
    fetch: () => new Promise(() => {}),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['pay-request.js', 'app.js']) vm.runInContext(ui(f), ctx);
  const stopped = (type: string) => {
    let n = 0;
    on[type]?.({ type, preventDefault: () => n++ });
    return n === 1;
  };
  for (const type of ['copy', 'cut', 'dragstart']) {
    el('v-words').hidden = true;
    assert.equal(stopped(type), false, `${type} works elsewhere`);
    el('v-words').hidden = false;
    assert.equal(stopped(type), true, `${type} is stopped beside the words`);
  }
});

test('a replaced random source stops a signature, and a good one is as before', () => {
  const key = keyFromMnemonic(`${'abandon '.repeat(23)}art`);
  const hash = new Uint8Array(32).fill(5);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues: (b: Uint8Array) => b.fill(7) }, configurable: true });
  try {
    assert.throws(() => sign(hash, key.secretKey), EntropyError);
    assert.throws(() => backupSign(hash, key.backupSecretKey), EntropyError);
  } finally {
    Object.defineProperty(globalThis, 'crypto', original);
  }
  assert.ok(verify(sign(hash, key.secretKey), hash, key.publicKey));
});
