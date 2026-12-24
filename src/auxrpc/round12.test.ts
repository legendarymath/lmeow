// Round 12. A failed journal write that cannot be taken back is never acted on, every proof of a
// solved block reaches the node and one true comes out, a weighed block keeps its hand over row,
// and the line for the operator is written before the row is marked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COIN, encodeAddress, sha3 } from '../core/index.ts';
import { Records } from './records.ts';
import { RpcFault, poolProof, rig } from './testing/harness.ts';
import type { Rig, RigOptions } from './testing/harness.ts';

const sleep = (ms: number) => new Promise<void>((x) => setTimeout(x, ms));
const NO_BLOCK = { status: 404, body: { error: 'no block', code: 'not-found' } };
let people = 0;
const someone = (r: Rig) => encodeAddress(r.params, sha3(new TextEncoder().encode(`round12 ${++people}`)));

async function until(what: string, f: () => boolean): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (f()) return;
    await sleep(10);
  }
  throw new Error(`waited 10 s for: ${what}`);
}

// Makes statements of the journal connection fail while bad(sql) is true.
function breakJournal(records: Records, bad: (sql: string) => boolean): void {
  const db = records.db as unknown as { exec: (s: string) => void };
  const real = db.exec.bind(records.db);
  db.exec = (s) => {
    if (bad(s)) throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR' });
    real(s);
  };
}

async function solved(o: RigOptions = {}) {
  const lines: string[] = [];
  const r = await rig({ ...o, log: o.log ?? ((l) => lines.push(l)) });
  const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
  const submit = () => r.call('submitauxblock', [b.hash, poolProof(r.params, b.hash, r.node.difficulty)]).then((a) => a.reply as { result: unknown; error: { code: number; message: string } | null });
  return { r, b, submit, lines, loud: (head: string) => lines.filter((l) => l.startsWith(head)).length };
}

test('payment: COMMIT fails and ROLLBACK never works: the answer is the id with PAYMENT WRITE UNKNOWN, nothing is sent or read, and no payment is taken until a restart', async () => {
  const lines: string[] = [];
  const log = (l: string) => void lines.push(l);
  const r = await rig({ log, wallet: { log } });
  const loud = (head: string) => lines.filter((l) => l.startsWith(head)).length;
  try {
    r.node.fund(r.key.address, 1000n * COIN);
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    let broken = true;
    breakJournal(r.records, (s) => broken && (s === 'COMMIT' || s === 'ROLLBACK'));
    const pay = r.rpcNow('sendtoaddress', someone(r), 1);
    for (let i = 0; i < 6; i++) {
      await sleep(150);
      await r.bridge.wallet.resend();
    }
    assert.match(await pay, /^[0-9a-f]{64}$/);
    assert.equal(loud('PAYMENT WRITE UNKNOWN'), 1);
    assert.equal(loud('SEND QUEUE STOPPED'), 1);
    assert.throws(() => r.records.open(), /disk I\/O error/);
    assert.equal(r.node.txPosts.length, 0);
    // A solved block still goes to the node and gets its true. Its row is not said to be saved.
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    assert.equal(loud('BLOCK REWARD NOT SAVED'), 1);
    broken = false;
    await r.bridge.wallet.resend();
    assert.equal(loud('PAYMENT NEVER MADE'), 1);
    assert.equal(r.records.allPayments().length, 0);
    assert.equal(r.node.txPosts.length, 0);
    await assert.rejects(r.rpcNow('sendtoaddress', someone(r), 1), (e: unknown) => (e as RpcFault).code === -4);
  } finally {
    await r.close();
  }
});

test('payment: no send pass runs while the bridge finds out whether a failed write landed', async () => {
  const r = await rig({ wallet: { journalWrite: (w) => { w(); throw new Error('I/O error'); } } });
  try {
    r.node.fund(r.key.address, 100n * COIN);
    const real = r.records.landed.bind(r.records);
    let asked = 0;
    let postsAtAnswer = -1;
    r.records.landed = (id) => {
      if (++asked < 3) throw new Error('disk I/O error');
      postsAtAnswer = r.node.txPosts.length;
      return real(id);
    };
    const pay = r.rpcNow('sendtoaddress', someone(r), 1);
    await until('the first look', () => asked === 1);
    const pass = r.bridge.wallet.resend();
    assert.match(await pay, /^[0-9a-f]{64}$/);
    await pass;
    await r.bridge.wallet.resend();
    assert.equal(postsAtAnswer, 0);
    assert.equal(r.node.txPosts.length, 1);
  } finally {
    await r.close();
  }
});

test('payment: after a failed COMMIT the bridge says that nothing was written only once a later write went through', async () => {
  for (const laterWorks of [true, false]) {
    const r = await rig({ wallet: { autoSend: false } });
    try {
      r.node.fund(r.key.address, 100n * COIN);
      let commits = 1;
      let later = 0;
      breakJournal(r.records, (s) => {
        if (s === 'COMMIT') return commits-- > 0;
        if (!s.startsWith('PRAGMA user_version')) return false;
        later++;
        return !laterWorks;
      });
      const pay = r.rpcNow('sendtoaddress', someone(r), 1);
      if (laterWorks) await assert.rejects(pay, /Nothing of this request was written down/);
      else assert.match(await pay, /^[0-9a-f]{64}$/);
      assert.ok(later >= 1);
      assert.equal(r.node.txPosts.length, 0);
    } finally {
      await r.close();
    }
  }
});

test('journal: rows of a transaction that could not be rolled back are never shown, released or added to', () => {
  const j = new Records(':memory:');
  let broken = true;
  breakJournal(j, (s) => broken && (s === 'COMMIT' || s === 'ROLLBACK'));
  const p = { position: 0, address: 'a', amount: '1', fee: '1', nonce: 0, type: 1, txid: 'aa'.repeat(32), hex: '00' };
  assert.throws(() => j.addRequest('id', 'sendtoaddress', 1, [p] as unknown as Parameters<Records['addRequest']>[3]));
  for (const f of [() => j.open(), () => j.payment(p.txid), () => j.release([p.txid]), () => j.setAnswer('id', 'acknowledged'), () => j.addReward('b', 1, 'm', 1), () => j.handovers(), () => j.rewardsOf('m')]) assert.throws(f, /disk I\/O error/);
  broken = false;
  assert.equal(j.release([p.txid]), false);
  assert.equal(j.payment(p.txid), undefined);
  assert.equal(j.request('id'), undefined);
  j.close();
});

test('submit: the node says accepted to two hand overs of one block at once: one true, one -8, one reward row', async () => {
  const { r, submit } = await solved({ submitWaitMs: 0 });
  try {
    r.node.submitAnswer = { status: 200, body: { accepted: true, id: 'x', height: 1 } };
    // The node's answers are held back until it has seen all three.
    const node = r.node as unknown as { answer: (q: { url?: string }, s: { end: (...a: unknown[]) => unknown }, c: unknown) => void };
    const answer = node.answer.bind(r.node);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((x) => (open = x));
    node.answer = (q, s, c) => {
      const end = s.end.bind(s);
      if (q.url === '/mining/submit') s.end = (...a) => (void gate.then(() => end(...a)), s);
      answer(q, s, c);
    };
    const all = Promise.all([submit(), submit(), submit()]);
    await until('three hand overs', () => r.node.submits.length === 3).finally(open);
    const got = await all;
    assert.equal(got.filter((x) => x.result === true).length, 1, JSON.stringify(got));
    assert.equal(got.filter((x) => x.error?.code === -8).length, 2);
    assert.equal(r.records.rewardsOf(r.bridge.wallet.address).length, 1);
    assert.equal(r.records.handoverCount(), 0);
  } finally {
    await r.close();
  }
});

test('submit: a refused proof does not close the row of a block whose other hand over got no clear answer', async () => {
  const { r, b, submit, loud } = await solved({ holdMs: 200, resendEveryMs: 30 });
  try {
    r.node.failPaths.set('GET /block/', NO_BLOCK);
    r.node.submitAnswer = { status: 500, body: { error: 'lost', code: 'internal' } };
    assert.equal((await submit()).error?.code, -1);
    r.node.failPaths.clear();
    // Kept from the tick until the second submit is through.
    const real = r.records.handovers.bind(r.records);
    r.records.handovers = () => [];
    await sleep(60);
    r.node.submitAnswer = { status: 400, body: { error: 'bad proof', code: 'bad-auxpow' } };
    assert.equal((await submit()).result, false);
    assert.equal(r.records.handoverCount(), 1);
    r.records.handovers = real;
    assert.ok(loud('BLOCK FOUND AFTER ITS ANSWER') <= 1);
    assert.ok(b.hash);
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

for (const code of ['weighed', 'far-fork']) {
  test(`submit: ${code} is answered false, the hand over row stays open, and the tick finds the block once it joins the chain`, async () => {
    const { r, b, submit, loud } = await solved({ resendEveryMs: 100 });
    try {
      r.node.submitAnswer = { status: 409, body: { error: 'counted', code } };
      // The best chain does not show it yet.
      r.node.failPaths.set(`GET /block/${b.hash}`, NO_BLOCK);
      assert.equal((await submit()).result, false);
      assert.equal(r.records.handoverCount(), 1);
      assert.equal(r.records.rewardsOf(r.bridge.wallet.address).length, 0);
      r.node.failPaths.clear();
      await until('the reward row', () => r.records.reward(b.hash) !== undefined);
      assert.equal(loud('BLOCK FOUND AFTER ITS ANSWER'), 1);
    } finally {
      await r.close();
    }
  });
}

test('BLOCK FOUND AFTER ITS ANSWER: the line is written before the row is marked, once in one process, and a line that failed is written later', async () => {
  const events: string[] = [];
  let logFails = 1;
  const { r, b, submit } = await solved({
    holdMs: 200,
    resendEveryMs: 30,
    log: (l) => {
      if (!l.startsWith('BLOCK FOUND AFTER ITS ANSWER')) return;
      if (logFails-- > 0) throw new Error('no console');
      events.push('line');
    },
  });
  try {
    let markFails = 2;
    const real = r.records.handoverTaken.bind(r.records);
    r.records.handoverTaken = (id) => {
      events.push('mark');
      if (markFails-- > 0) throw new Error('disk I/O error');
      real(id);
    };
    r.node.submitAnswer = { status: 500, body: { error: 'lost', code: 'internal' } };
    r.node.failPaths.set('GET /block/', NO_BLOCK);
    assert.equal((await submit()).error?.code, -1);
    r.node.failPaths.clear();
    await until('the reward row', () => r.records.reward(b.hash) !== undefined);
    assert.deepEqual(events, ['line', 'mark', 'mark', 'mark']);
    assert.equal(r.records.handoverCount(), 0);
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});
