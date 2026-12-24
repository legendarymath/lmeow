// Round 11. One solved block is answered true once, however its submits, the resend tick and a
// lost answer meet. An answer to a submit that is not the node's own refusal is no refusal. And
// the journal is compared with the chain at every payment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COIN, encodeAddress, sha3, toHex } from '../core/index.ts';
import { ALERT_PREFIXES } from './alerts.ts';
import { NodeClient } from './node.ts';
import { Records } from './records.ts';
import { MAX_WAITING_SUBMITS, startBridge } from './rpc.ts';
import { PASSWORD, RpcFault, USER, poolProof, rig } from './testing/harness.ts';
import type { Rig, RigOptions } from './testing/harness.ts';

const sleep = (ms: number) => new Promise<void>((x) => setTimeout(x, ms));
const LOST = { status: 500, body: { error: 'lost', code: 'internal' } };
const DOWN = { status: 503, body: { error: 'restarting', code: 'unavailable' } };
let people = 0;
const someone = (r: Rig) => encodeAddress(r.params, sha3(new TextEncoder().encode(`round11 ${++people}`)));

async function until(what: string, f: () => boolean): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (f()) return;
    await sleep(10);
  }
  throw new Error(`waited 10 s for: ${what}`);
}

async function solved(o: RigOptions = {}) {
  const lines: string[] = [];
  const r = await rig({ ...o, log: (l) => lines.push(l) });
  const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
  const submit = () => r.call('submitauxblock', [b.hash, poolProof(r.params, b.hash, r.node.difficulty)]).then((a) => a.reply as { result: unknown; error: { code: number; message: string } | null });
  return { r, b, submit, loud: (head: string) => lines.filter((l) => l.startsWith(head)).length };
}

type Answered = { result: unknown; error: { code: number } | null };
const trues = (a: Answered[]) => a.filter((x) => x.result === true).length;

// Holds back the node's answer to every submit until release().
function holdSubmits(r: Rig): { release: () => void; most: () => number } {
  const node = r.node as unknown as { answer: (q: { url?: string }, s: { end: (...a: unknown[]) => unknown }, c: unknown) => void };
  const answer = node.answer.bind(r.node);
  let open: () => void = () => undefined;
  const gate = new Promise<void>((x) => (open = x));
  let now = 0;
  let most = 0;
  node.answer = (q, s, c) => {
    if (q.url === '/mining/submit') {
      most = Math.max(most, ++now);
      const end = s.end.bind(s);
      s.end = (...a) => {
        void gate.then(() => {
          now--;
          end(...a);
        });
        return s;
      };
    }
    answer(q, s, c);
  };
  return { release: open, most: () => most };
}

test('two submits of one block: the second waits and is not handed over, the first true is the only one, the second gets -8', async () => {
  const { r, submit } = await solved();
  try {
    const gate = holdSubmits(r);
    const first = submit();
    await until('the first hand over', () => r.node.submits.length === 1);
    const second = submit();
    await sleep(150);
    assert.equal(r.node.submits.length, 1, 'one hand over at a time');
    gate.release();
    const got = await Promise.all([first, second]);
    assert.equal(got[0].result, true);
    assert.equal(got[1].error?.code, -8);
    assert.equal(r.node.submits.length, 1);
  } finally {
    await r.close();
  }
});

test('two submits of one block: after a refused first the second is handed over with its own proof and answered true', async () => {
  const { r, submit } = await solved();
  try {
    const node = r.node as unknown as { route: (m: string, u: URL, b: unknown) => { status: number; body: unknown } };
    const route = node.route.bind(r.node);
    let n = 0;
    node.route = (m, u, b) => (u.pathname === '/mining/submit' && n++ === 0 ? { status: 400, body: { accepted: false, error: 'proof', code: 'bad-auxpow' } } : route(m, u, b));
    const gate = holdSubmits(r);
    const first = submit();
    await until('the first hand over', () => r.node.submits.length === 1);
    const second = submit();
    await sleep(50);
    gate.release();
    const got = await Promise.all([first, second]);
    assert.equal(got[0].result, false);
    assert.equal(got[1].result, true);
    assert.equal(gate.most(), 1);
  } finally {
    await r.close();
  }
});

test('many submits of one block: the ones over the bound are handed over at once, one true comes out, and another block is not held', async () => {
  const { r, submit } = await solved();
  try {
    const other = await r.rpcNow('createauxblock', someone(r));
    const gate = holdSubmits(r);
    const first = submit();
    await until('the first hand over', () => r.node.submits.length === 1);
    const waiting = Array.from({ length: MAX_WAITING_SUBMITS }, submit);
    await sleep(200);
    assert.equal(r.node.submits.length, 1);
    const over = submit();
    await until('the hand over of the one over the bound', () => r.node.submits.length === 2);
    // The other hash reaches the node while this one waits.
    const elsewhere = r.call('submitauxblock', [other.hash, poolProof(r.params, other.hash, r.node.difficulty)]);
    await until('the other hand over', () => r.node.submits.length === 3);
    gate.release();
    const got = await Promise.all([first, over, ...waiting]);
    await elsewhere;
    assert.equal(trues(got), 1);
    assert.equal(got.filter((x) => x.error?.code === -8).length, MAX_WAITING_SUBMITS + 1);
  } finally {
    await r.close();
  }
});

test('a submit waits for an earlier one no longer than submitWaitMs, then is handed over itself, and the block keeps its one true', async () => {
  const { r, submit } = await solved({ submitWaitMs: 200 });
  try {
    const gate = holdSubmits(r);
    const first = submit();
    await until('the first hand over', () => r.node.submits.length === 1);
    const second = submit();
    await until('the second hand over', () => r.node.submits.length === 2);
    gate.release();
    const got = await Promise.all([first, second]);
    assert.equal(trues(got), 1);
    assert.equal(got.filter((x) => x.error?.code === -8).length, 1);
    assert.equal((await submit()).error?.code, -8);
  } finally {
    await r.close();
  }
});

test('after BLOCK OUTCOME UNKNOWN: of two submits at once and one later exactly one is true', async () => {
  const { r, b, submit, loud } = await solved({ holdMs: 200, resendEveryMs: 30 });
  try {
    r.node.submitAnswer = LOST;
    r.node.failPaths.set('GET /block/', DOWN);
    assert.equal((await submit()).error?.code, -1);
    assert.equal(loud('BLOCK OUTCOME UNKNOWN'), 1);
    r.node.submitAnswer = undefined;
    r.node.failPaths.clear();
    await sleep(150);
    const got = await Promise.all([submit(), submit()]);
    got.push(await submit());
    assert.equal(trues(got), 1);
    assert.equal(loud('BLOCK FOUND AFTER ITS ANSWER'), 0, 'and no line tells the operator to credit it too');
    assert.equal(r.records.rewardsOf(r.bridge.wallet.address).filter((x) => x.block_id === b.hash).length, 1);
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

test('after BLOCK FOUND AFTER ITS ANSWER: a later submit of the block is never true, also when its own answer is lost', async () => {
  for (const lost of [false, true]) {
    const { r, submit, loud } = await solved({ holdMs: 200, resendEveryMs: 30 });
    try {
      // The node takes the block, the answers are lost, and it does not show the block for now.
      r.node.submitAnswer = LOST;
      r.node.failPaths.set('GET /block/', { status: 404, body: { error: 'no block', code: 'not-found' } });
      assert.equal((await submit()).error?.code, -1);
      r.node.failPaths.clear();
      await until('the line', () => loud('BLOCK FOUND AFTER ITS ANSWER') === 1);
      if (!lost) r.node.submitAnswer = undefined;
      const again = await submit();
      assert.equal(again.error?.code, -8, `lost ${lost}: ${JSON.stringify(again)}`);
      await sleep(100);
      assert.equal(loud('BLOCK FOUND AFTER ITS ANSWER'), 1);
      assert.equal(r.records.handoverCount(), 0);
    } finally {
      r.node.failPaths.clear();
      await r.close();
    }
  }
});

for (const [name, status, body] of [
  ['a 4xx with a code the table calls unclear', 429, { error: 'x', code: 'too-many-streams' }],
  ['a 4xx with a code the bridge does not know', 403, { error: 'x', code: 'made-up' }],
  ['a 4xx with the name of an object method as its code', 403, { error: 'x', code: 'constructor' }],
  ['a 4xx of a proxy, JSON without a code', 413, { message: 'too large' }],
  ['a 200 that is not the node\'s answer', 200, {}],
  ['a 200 of null', 200, null],
] as const) {
  test(`submit: ${name} is no refusal: the block is handed over again, the pool gets an error, the row stays and the block is found`, async () => {
    const { r, b, submit, loud } = await solved({ holdMs: 200, resendEveryMs: 30 });
    try {
      r.node.submitAnswer = { status, body };
      r.node.failPaths.set('GET /block/', { status: 404, body: { error: 'no block', code: 'not-found' } });
      const a = await submit();
      assert.equal(a.error?.code, -1, JSON.stringify(a));
      assert.ok(r.node.submits.length >= 2);
      assert.equal(r.records.handoverCount(), 1);
      r.node.failPaths.clear();
      await until('the reward row', () => r.records.reward(b.hash) !== undefined);
      assert.equal(loud('BLOCK FOUND AFTER ITS ANSWER'), 1);
    } finally {
      r.node.failPaths.clear();
      await r.close();
    }
  });
}

test('payment: a 4xx with an unknown code keeps the mark that the node may hold the transfer, and a known refusal takes it back', async () => {
  const r = await rig({ wallet: { autoSend: false } });
  try {
    r.node.fund(r.key.address, 100n * COIN);
    const id = await r.rpcNow('sendtoaddress', someone(r), 1);
    r.node.failPaths.set('POST /tx', { status: 400, body: { error: 'x', code: 'mempool-full' } });
    await r.bridge.wallet.resend();
    assert.equal(r.records.payment(id)!.accepted, 0);
    r.node.failPaths.set('POST /tx', { status: 403, body: { error: 'x', code: 'made-up' } });
    await r.bridge.wallet.resend();
    assert.equal(r.records.payment(id)!.accepted, 1);
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

test('journal: an older copy beside a node that was behind without saying so is refused at a later payment too, once the node shows the newer transfers', async () => {
  const lines: string[] = [];
  const r = await rig({});
  const old = new Records(':memory:');
  let b: Awaited<ReturnType<typeof startBridge>> | undefined;
  try {
    r.node.fund(r.key.address, 100n * COIN);
    // The node is cut off: it shows a new key and says it is synced.
    b = await startBridge({
      params: r.params, key: r.key, records: old, node: new NodeClient(r.node.url), rpcUser: USER, rpcPassword: PASSWORD, now: () => r.clock.ms, resendEveryMs: 0, log: (l) => lines.push(l),
      newJournal: r.bridge.wallet.address, wallet: { attempts: 1, retryMs: 5, autoSend: false },
    });
    const pay = () => b!.wallet.pay('sendtoaddress', [{ address: someone(r), hash: sha3(new Uint8Array([1])), amount: COIN }]);
    await pay();
    // It catches up: the newer journal's transfers took nonces 0 to 2.
    const acct = r.node.account(toHex(r.key.address));
    acct.nonce = 3;
    for (let i = 0; i < 2; i++) await assert.rejects(pay(), (e: unknown) => (e as RpcFault).code === -4);
    assert.equal(lines.filter((l) => l.startsWith('WRONG JOURNAL')).length, 1);
    assert.equal(old.allPayments().length, 1);
    // An account that cannot tell where our transfer is: unknown, and nothing is signed.
    r.node.failPaths.set('GET /tx/', DOWN);
    await assert.rejects(pay());
    assert.equal(old.allPayments().length, 1);
  } finally {
    r.node.failPaths.clear();
    await b?.close();
    old.close();
    await r.close();
  }
});

for (const wrote of [true, false]) {
  test(`payment: the journal write reports an error and the journal cannot be read: the answer is the id with an alert line at once, then the truth: ${wrote ? 'it is there and is sent once' : 'it was never made'}`, async () => {
    const lines: string[] = [];
    let fail = true;
    const r = await rig({ log: (l) => lines.push(l), wallet: { autoSend: false, log: (l) => lines.push(l), journalWrite: (w) => { if (wrote) w(); throw new Error('I/O error'); } } });
    const loud = (head: string) => lines.filter((l) => l.startsWith(head));
    try {
      r.node.fund(r.key.address, 100n * COIN);
      const real = r.records.request.bind(r.records);
      r.records.request = (id) => {
        if (fail) throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR' });
        return real(id);
      };
      const id = await r.rpcNow('sendtoaddress', someone(r), 1);
      assert.match(id, /^[0-9a-f]{64}$/);
      assert.equal(loud('PAYMENT WRITE UNKNOWN').length, 1);
      assert.ok(loud('PAYMENT WRITE UNKNOWN')[0].includes(id));
      assert.ok(ALERT_PREFIXES.includes('PAYMENT WRITE UNKNOWN'));
      await assert.rejects(r.rpcNow('sendtoaddress', someone(r), 1), (e: unknown) => (e as RpcFault).code === -4);
      r.clock.ms += 3600_000;
      await r.bridge.wallet.resend();
      assert.equal(loud('PAYMENT WRITE UNKNOWN').length, 2, 'hourly while it lasts');
      fail = false;
      await r.bridge.wallet.resend();
      await r.bridge.wallet.resend();
      assert.equal(r.node.txPosts.length, wrote ? 1 : 0);
      assert.equal(loud('PAYMENT NEVER MADE').length, wrote ? 0 : 1);
      assert.equal(lines.filter((l) => l.includes('is in the journal after all')).length, wrote ? 1 : 0);
      assert.equal(loud('PAYMENT WRITE UNKNOWN').length, 2);
    } finally {
      await r.close();
    }
  });
}

test('payment: the journal write reports an error and only the first reads fail: a clear no is still the error, a clear yes still the id, with no line', async () => {
  for (const wrote of [true, false]) {
    const lines: string[] = [];
    const r = await rig({ wallet: { autoSend: false, log: (l) => lines.push(l), journalWrite: (w) => { if (wrote) w(); throw new Error('I/O error'); } } });
    try {
      r.node.fund(r.key.address, 100n * COIN);
      const real = r.records.request.bind(r.records);
      let n = 0;
      r.records.request = (id) => {
        if (n++ < 2) throw new Error('disk I/O error');
        return real(id);
      };
      const call = r.rpcNow('sendtoaddress', someone(r), 1);
      if (wrote) assert.match(await call, /^[0-9a-f]{64}$/);
      else await assert.rejects(call, /Nothing of this request was written down/);
      assert.equal(lines.filter((l) => l.startsWith('PAYMENT WRITE UNKNOWN')).length, 0);
    } finally {
      await r.close();
    }
  }
});

test('journal: a part of a long list left by a failed clean up does not stop the same list later', () => {
  const rec = new Records(':memory:');
  const p = { position: 0, address: 'a', amount: '1', fee: '1', nonce: 0, type: 2, txid: 'ab', hex: '00' };
  rec.addBodies([p]);
  rec.addBodies([p]);
  rec.close();
});

test('send queue: a pass that ends in an unexpected fault is an alert line at once and then hourly, from the timer and after a payment', async () => {
  const lines: string[] = [];
  const r = await rig({ resendEveryMs: 20, log: (l) => lines.push(l) });
  const loud = () => lines.filter((l) => l.startsWith('SEND QUEUE STOPPED: the send pass ended')).length;
  try {
    const w = r.bridge.wallet as unknown as { pass: () => Promise<boolean>; kick: () => void };
    w.pass = () => Promise.reject(new Error('a bug'));
    await until('the line of the timer', () => loud() === 1);
    await sleep(100);
    assert.equal(loud(), 1);
    r.clock.ms += 3600_000;
    await until('the hourly line', () => loud() === 2);
  } finally {
    await r.close();
  }
  const q = await rig({ log: (l) => lines.push(l) });
  try {
    lines.length = 0;
    const w = q.bridge.wallet as unknown as { pass: () => Promise<boolean>; kick: () => void };
    w.pass = () => Promise.reject(new Error('a bug'));
    w.kick();
    await until('the line after a payment', () => loud() === 1);
  } finally {
    await q.close();
  }
});
