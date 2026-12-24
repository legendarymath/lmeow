// Round 8. The bridge never guesses that a list is a retry: every list is paid as asked. With
// the rows of a payment call the journal writes "answer open". A finished response makes it
// answered, a close before the finish makes it not delivered, and a start that finds it still
// open says the answer may not have gone out. The last two give a must act line, hourly, until
// the operator acknowledges the call with the answers command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request, ServerResponse } from 'node:http';
import type { ClientRequest } from 'node:http';
import { connect } from 'node:net';
import { COIN, decodeAddress, encodeAddress, sha3 } from '../core/index.ts';
import { answersCommand } from './answers.ts';
import { basic, raw, rig } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';

function to(r: Rig, n: number): string {
  return encodeAddress(r.params, sha3(new TextEncoder().encode(`deliver ${n}`)));
}

function list(r: Rig, amounts: number[]): Record<string, number> {
  const out: Record<string, number> = {};
  amounts.forEach((a, i) => (out[to(r, i)] = a));
  return out;
}

// The pool's timeout fires during the journal write: the client hangs up.
async function hangUpDuring(r: Rig, holder: { client: ClientRequest | null }, params: unknown[]): Promise<string> {
  const port = r.bridge.port;
  return new Promise<string>((resolve) => {
    const c = request({ host: '127.0.0.1', port, method: 'POST', path: '/', agent: false, headers: { host: `127.0.0.1:${port}`, authorization: basic(), 'content-type': 'application/json' } }, (res) => {
      let t = '';
      res.on('data', (x) => (t += x));
      res.on('end', () => resolve(`answer ${t}`));
      res.on('error', (e) => resolve(`error ${e.message}`));
    });
    holder.client = c;
    c.on('error', (e) => resolve(`error ${(e as NodeJS.ErrnoException).code ?? e.message}`));
    c.end(JSON.stringify({ id: 1, method: 'sendmany', params }));
  });
}

async function setup(lines: string[], extra: { afterJournal?: () => void } = {}) {
  const holder: { client: ClientRequest | null; cut: boolean } = { client: null, cut: false };
  const r = await rig({
    log: (l) => lines.push(l),
    wallet: {
      log: (l) => lines.push(l),
      journalWrite: (write) => {
        write();
        if (holder.cut) holder.client?.destroy();
      },
      ...extra,
    },
  });
  r.node.fund(r.key.address, 1_000_000n * COIN);
  return { r, holder };
}

async function settle(r: Rig): Promise<void> {
  await new Promise((res) => setTimeout(res, 150));
  await r.bridge.wallet.idle();
}

const notDelivered = (lines: string[]) => lines.filter((l) => l.startsWith('ANSWER NOT DELIVERED'));

test('answers: an undelivered sendmany is marked, its line names the list, the retry pays again, the line repeats hourly until acknowledged', async () => {
  const lines: string[] = [];
  const { r, holder } = await setup(lines);
  try {
    holder.cut = true;
    assert.match(await hangUpDuring(r, holder, ['', list(r, [1, 2, 3])]), /^error/);
    await settle(r);
    holder.cut = false;
    const id = r.records.allPayments()[0].request;
    assert.equal(r.records.request(id)!.answer, 'undelivered');
    const line = notDelivered(lines);
    assert.equal(line.length, 1);
    assert.match(line[0], /3 addresses, 6\.00000000 LMEOW in all, transfers /);
    assert.match(line[0], /The pool will most likely pay this list again in its next round/);
    for (const p of r.records.allPayments()) assert.ok(line[0].includes(p.txid));
    // The reader's K3: the retry, a little higher, is paid as asked. The bridge never guesses.
    await r.rpc('sendmany', '', list(r, [1.1, 2.1, 3.1]));
    assert.equal(r.records.allPayments().length, 6);
    assert.equal(r.records.allPayments().filter((p) => p.status === 'sent').length, 6, 'everything is sent');
    // Hourly until acknowledged.
    await r.bridge.wallet.resend();
    assert.equal(notDelivered(lines).length, 1);
    r.clock.ms += 3600_000;
    await r.bridge.wallet.resend();
    assert.equal(notDelivered(lines).length, 2);
    const out: string[] = [];
    assert.equal(answersCommand(r.records, undefined, (l) => out.push(l)), true);
    assert.match(out[0], /^Not delivered: sendmany .* 3 addresses, 6\.00000000 LMEOW in all/);
    const json = JSON.parse(out[4]);
    assert.equal(json.id, id);
    assert.equal(json.payments.length, 3);
    assert.equal(answersCommand(r.records, id, (l) => out.push(l)), true);
    r.clock.ms += 3600_000;
    await r.bridge.wallet.resend();
    assert.equal(notDelivered(lines).length, 2, 'acknowledged: quiet');
  } finally {
    await r.close();
  }
});

test('answers: a delivered answer is marked answered and leaves no line', async () => {
  const lines: string[] = [];
  const { r } = await setup(lines);
  try {
    const id = await r.rpc('sendmany', '', list(r, [1, 2]));
    await settle(r);
    assert.equal(r.records.request(id)!.answer, 'answered');
    await r.rpc('sendmany', '', list(r, [1, 2]));
    assert.equal(r.records.allPayments().length, 4, 'the same list twice is paid twice');
    assert.equal(lines.filter((l) => l.startsWith('ANSWER')).length, 0);
  } finally {
    await r.close();
  }
});

test('answers: a client that half closes after sending gets no answer from the HTTP server, and is never marked answered', async () => {
  // Its FIN is the same on the wire as a caller that went away. Node's server closes the
  // response on it, so the bridge cannot answer it and says so. The Go pool never half closes.
  const lines: string[] = [];
  const { r } = await setup(lines);
  try {
    const port = r.bridge.port;
    const body = JSON.stringify({ id: 1, method: 'sendmany', params: ['', list(r, [1])] });
    await new Promise<string>((resolve) => {
      const s = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
      let t = '';
      s.on('data', (c) => (t += c.toString()));
      s.on('end', () => resolve(t));
      s.on('close', () => resolve(t));
      s.on('error', () => resolve(t));
      s.write(`POST / HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nauthorization: ${basic()}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
      s.end();
    });
    await settle(r);
    // Seen before signing: the caller is gone, nothing is signed, no line. Seen after: paid as
    // asked and marked not delivered with its line. Never marked answered.
    const row = r.records.allPayments()[0];
    if (row === undefined) assert.equal(lines.filter((l) => l.startsWith('ANSWER')).length, 0);
    else {
      assert.equal(r.records.request(row.request)!.answer, 'undelivered');
      assert.equal(notDelivered(lines).length, 1);
    }
  } finally {
    await r.close();
  }
});

test('answers: a stop between the journal write and the finish shows the may line at the next start, and everything is sent once', async () => {
  const lines: string[] = [];
  // The process stops right after the journal write: modelled by a request whose answer is
  // never finished and a restart of the bridge on the same journal.
  const { r } = await setup(lines);
  try {
    r.bridge.wallet.stop();
    const id = (await r.bridge.wallet.pay('sendmany', Object.entries(list(r, [1, 2])).map(([a, v]) => ({ address: a, hash: decodeAddress(r.params, a), amount: BigInt(v) * COIN })) as never)).id;
    assert.equal(r.records.request(id)!.answer, 'open');
    await r.restart();
    assert.equal(r.records.request(id)!.answer, 'unsure');
    const may = lines.filter((l) => l.startsWith('ANSWER MAY NOT HAVE GONE OUT'));
    assert.equal(may.length, 1);
    assert.match(may[0], /2 addresses, 3\.00000000 LMEOW in all/);
    await r.bridge.wallet.resend();
    assert.equal(r.node.txPosts.length, 2, 'each sent once');
    assert.equal(answersCommand(r.records, id, () => undefined), true);
  } finally {
    await r.close();
  }
});

test('answers: the reader\'s K4, a payment inside a batch is refused before anything is signed', async () => {
  const { r } = await setup([]);
  try {
    const body = JSON.stringify([
      { id: 1, method: 'sendmany', params: ['', list(r, [1])] },
      { id: 2, method: 'sendtoaddress', params: [to(r, 1), 1] },
      { id: 3, method: 'getblockcount', params: [] },
    ]);
    const out = JSON.parse((await raw(r.bridge.port, body, { authorization: basic() })).text);
    assert.equal(out[0].error.code, -32600);
    assert.match(out[0].error.message, /not taken inside a batch/);
    assert.equal(out[1].error.code, -32600);
    assert.equal(typeof out[2].result, 'number');
    assert.equal(r.records.allPayments().length, 0);
  } finally {
    await r.close();
  }
});

test('answers: a response whose write started and did not finish is marked not delivered by the close handler', async () => {
  const lines: string[] = [];
  const { r } = await setup(lines);
  const end = ServerResponse.prototype.end;
  try {
    // The first payment answer writes part of its body and then the connection breaks.
    let cut = false;
    ServerResponse.prototype.end = function (this: ServerResponse, ...args: unknown[]) {
      const chunk = args[0];
      if (!cut && typeof chunk === 'string' && /"result":"[0-9a-f]{64}"/.test(chunk)) {
        cut = true;
        this.write(chunk.slice(0, 10));
        this.destroy();
        return this;
      }
      return (end as (...a: unknown[]) => ServerResponse).apply(this, args);
    } as typeof end;
    const got = await raw(r.bridge.port, JSON.stringify({ id: 1, method: 'sendmany', params: ['', list(r, [1, 2])] }), { authorization: basic() }).catch((e: Error) => e);
    assert.ok(got instanceof Error || !/"result"/.test((got as { text: string }).text), 'the pool did not get the answer');
    await settle(r);
    const row = r.records.allPayments()[0];
    assert.equal(r.records.request(row.request)!.answer, 'undelivered');
    assert.equal(notDelivered(lines).length, 1);
  } finally {
    ServerResponse.prototype.end = end;
    await r.close();
  }
});
