// Round 4: the answer comes once the journal is written, and the sender works afterwards in nonce
// order, one transfer per hold of the serial chain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { COIN, encodeAddress, fromHex, parseTx, serializeTx, sha3, signPayment, toHex, txId } from '../core/index.ts';
import { payoutFee } from '../pool/payout-tx.ts';
import { basic, poolProof, rig, RpcFault } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';
import { releaseCommand, releasePlan } from './release.ts';
import { NodeClient } from './node.ts';
import { DEFAULT_MAX_RECIPIENTS, HOLE, SIGN_YIELD } from './wallet.ts';

const FUND = 100_000n * COIN;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let people = 0;
function someone(r: Rig): string {
  return encodeAddress(r.params, sha3(new TextEncoder().encode(`queue recipient ${++people}`)));
}

function list(r: Rig, n: number): { to: string[]; amounts: Record<string, number> } {
  const to = Array.from({ length: n }, () => someone(r));
  return { to, amounts: Object.fromEntries(to.map((a) => [a, 1])) };
}

function counter() {
  let n = 0;
  return {
    sign: ((...a: Parameters<typeof signPayment>) => {
      n++;
      return signPayment(...a);
    }) as typeof signPayment,
    count: () => n,
  };
}

async function fault(p: Promise<unknown>, code: number): Promise<string> {
  let msg = '';
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof RpcFault, String(e));
    assert.equal(e.code, code, e.message);
    msg = e.message;
    return true;
  });
  return msg;
}

async function until(f: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(10);
  }
}

function balanceOf(r: Rig, address: string): bigint {
  for (const [k, a] of r.node.accounts) if (encodeAddress(r.params, fromHex(k)) === address) return a.balance;
  return 0n;
}

test('queue: the answer comes before any send for 500 recipients, while the node hangs on its first transfer', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    r.node.txFaults = ['hang'];
    // Transfers the node has answered. The first one hangs until the bridge's 15 s timeout.
    let finished = 0;
    const node = r.node as unknown as { answer: (q: { url?: string }, s: { once(e: 'finish', f: () => void): unknown }, c: unknown) => void };
    const answer = node.answer.bind(r.node);
    node.answer = (q, s, c) => {
      if (q.url === '/tx') s.once('finish', () => finished++);
      answer(q, s, c);
    };
    const { amounts } = list(r, 500);
    const t0 = Date.now();
    const id = await r.rpcNow('sendmany', '', amounts);
    const took = Date.now() - t0;
    const before = finished;
    assert.match(id, /^[0-9a-f]{64}$/);
    // Counted, not timed: a bar of 2.5 s failed on a busy machine with nothing wrong.
    console.log(`500 recipients: answered after ${took} ms, the node had finished ${before} transfers`);
    assert.equal(before, 0, 'the answer waited for a send');
    assert.equal(r.records.allPayments().length, 500);
    assert.equal(r.node.mempool.length, 0, 'nothing was taken by the node before the answer');
    assert.ok(r.records.allPayments().every((p) => p.status === 'signed'));
  } finally {
    await r.close();
  }
});

test('queue: a second sendmany during the sends of the first is answered without waiting for them, and both go out in order', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    r.node.txDelayMs = 20;
    const a = list(r, 40);
    const b = list(r, 5);
    await r.rpcNow('sendmany', '', a.amounts);
    await until(() => r.node.txPosts.length >= 3);
    const t0 = Date.now();
    await r.rpcNow('sendmany', '', b.amounts);
    const took = Date.now() - t0;
    assert.ok(r.node.txPosts.length < 40, 'the second answer came while the first list was still being sent');
    assert.ok(took < 500, `the second answer took ${took} ms`);
    await r.bridge.wallet.idle();
    assert.deepEqual(r.node.mempool.map((t) => t.nonce), Array.from({ length: 45 }, (_, i) => i));
    r.node.mine(1);
    for (const x of [...a.to, ...b.to]) assert.equal(balanceOf(r, x), COIN);
  } finally {
    await r.close();
  }
});

test('queue: a crash right after the answer and before any send, then the next start sends all of it once', async () => {
  const c = counter();
  const r = await rig({ onDisk: true, wallet: { autoSend: false, sign: c.sign } });
  try {
    r.node.fund(r.key.address, FUND);
    const { to, amounts } = list(r, 3);
    await r.rpcNow('sendmany', '', amounts);
    assert.equal(r.node.txPosts.length, 0);
    const journal = r.records.allPayments().sort((x, y) => x.nonce - y.nonce);
    await r.restart({ wallet: { autoSend: true, sign: c.sign } });
    assert.equal(await r.bridge.wallet.resend(), true);
    assert.equal(c.count(), 3, 'nothing was signed again');
    assert.deepEqual(r.node.txPosts, journal.map((p) => p.hex));
    r.node.mine(1);
    for (const x of to) assert.equal(balanceOf(r, x), COIN);
  } finally {
    await r.close();
  }
});

test('queue: a nonce left free below waiting transfers stops new signing until the transfers above it are released', async () => {
  const c = counter();
  const r = await rig({ wallet: { autoSend: false, sign: c.sign } });
  try {
    r.node.fund(r.key.address, FUND);
    await r.rpcNow('sendmany', '', list(r, 3).amounts);
    const rows = r.records.allPayments().sort((x, y) => x.nonce - y.nonce);
    // Nonce 0 failed for good, as a transfer of the other era does once the switch is deep.
    r.records.setStatus(rows[0].txid, 'failed');
    const msg = await fault(r.rpcNow('sendtoaddress', someone(r), 1), -4);
    assert.ok(msg.includes(HOLE), msg);
    assert.equal(c.count(), 3);
    // The operator releases the transfers above the hole. The next payment fills nonce 0.
    assert.equal(await releaseCommand(r.records, rows[1].txid, { print: () => undefined, ask: async () => rows[1].txid }), true);
    const next = await r.rpcNow('sendtoaddress', someone(r), 1);
    assert.equal(r.records.payment(next)!.nonce, 0);
  } finally {
    await r.close();
  }
});

test('queue: a node that cannot be read answers an error and signs nothing', async () => {
  const c = counter();
  const r = await rig({ wallet: { sign: c.sign } });
  try {
    r.node.fund(r.key.address, FUND);
    r.node.up = false;
    await fault(r.rpcNow('sendtoaddress', someone(r), 1), -1);
    assert.equal(c.count(), 0);
    assert.equal(r.records.allPayments().length, 0);
  } finally {
    r.node.up = true;
    await r.close();
  }
});

// Another spender's transfer from the bridge's key, at this nonce.
function foreign(r: Rig, nonce: number) {
  const fee = payoutFee(r.params, r.key, nonce === 0 ? 0 : 2);
  const tx = signPayment(r.params, r.key, { height: r.node.tip().block.header.height + 1, keyKnown: nonce > 0 }, { nonce, to: sha3(new TextEncoder().encode(`other ${nonce}`)), amount: COIN, fee });
  return parseTx(fromHex(toHex(serializeTx(tx, true))));
}

test('queue: the other spender check passes our own waiting transfers and stops a real second spender while they wait', async () => {
  const c = counter();
  const r = await rig({ wallet: { sign: c.sign } });
  try {
    r.node.fund(r.key.address, FUND);
    // Ours: nonces 0 and 1 in the node's mempool, nonce 2 refused and waiting.
    await r.rpc('sendmany', '', list(r, 2).amounts);
    r.node.refuseCode = 'mempool-full';
    r.node.txFaults = ['refuse'];
    await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(r.node.mempool.length, 2);
    // A new payment of ours is taken.
    r.node.txFaults = ['refuse'];
    await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(c.count(), 4);
    // Another spender sends nonces 2 and 3 itself. The node's next nonce is now above the journal.
    assert.equal(r.node.addTx(foreign(r, 2)).ok, true);
    assert.equal(r.node.addTx(foreign(r, 3)).ok, true);
    assert.equal(r.node.addTx(foreign(r, 4)).ok, true);
    const msg = await fault(r.rpcNow('sendtoaddress', someone(r), 1), -4);
    assert.match(msg, /Another program spends from this key/);
    assert.equal(c.count(), 4);
  } finally {
    await r.close();
  }
});

test('queue: balance and gettransaction answer at once while a list is sent, and say what is true', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    r.node.txDelayMs = 25;
    const { to, amounts } = list(r, 30);
    const id = await r.rpcNow('sendmany', '', amounts);
    const t0 = Date.now();
    assert.equal(typeof (await r.rpcNow('getbalance')), 'number');
    const batch = await r.rpcNow('gettransaction', id);
    const rows = r.records.paymentsOf(id);
    const last = await r.rpcNow('gettransaction', rows[rows.length - 1].txid);
    assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`);
    assert.equal(batch.lmeow_state, 'waiting');
    assert.equal(batch.confirmations, 0);
    assert.equal(batch.txids.length, 30);
    assert.equal(last.lmeow_state, 'waiting');
    assert.equal(last.details[0].lmeow_state, 'waiting');
    await r.bridge.wallet.idle();
    assert.equal((await r.rpcNow('gettransaction', id)).lmeow_state, 'sent');
    r.node.mine(1);
    const mined = await r.rpcNow('gettransaction', id);
    assert.equal(mined.lmeow_state, 'mined');
    assert.equal(mined.confirmations, 1);
    assert.equal(balanceOf(r, to[29]), COIN);
  } finally {
    await r.close();
  }
});

test('queue: a caller that hangs up after the journal keeps every transfer, and they are sent', async () => {
  let sock: ReturnType<typeof connect> | null = null;
  const r = await rig({ wallet: { afterJournal: () => sock?.destroy() } });
  try {
    r.node.fund(r.key.address, FUND);
    const { to, amounts } = list(r, 3);
    const body = JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'sendmany', params: ['', amounts] });
    const s = connect(r.bridge.port, '127.0.0.1');
    sock = s;
    s.on('error', () => undefined);
    await new Promise<void>((res) => s.once('connect', () => res()));
    s.write(`POST / HTTP/1.1\r\nHost: 127.0.0.1:${r.bridge.port}\r\nAuthorization: ${basic()}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    await until(() => r.records.allPayments().length === 3);
    await sleep(50);
    await r.bridge.wallet.idle();
    assert.equal(r.node.mempool.length, 3);
    r.node.mine(1);
    for (const x of to) assert.equal(balanceOf(r, x), COIN);
  } finally {
    await r.close();
  }
});

test('queue: the waiting line is written at most once a minute', async () => {
  const lines: string[] = [];
  const r = await rig({ wallet: { log: (l) => lines.push(l) } });
  try {
    r.node.fund(r.key.address, FUND);
    r.node.refuseCode = 'mempool-full';
    r.node.txFaults = Array(10).fill('refuse');
    await r.rpc('sendtoaddress', someone(r), 1);
    for (let i = 0; i < 3; i++) await r.bridge.wallet.resend();
    const waiting = lines.filter((l) => l.startsWith('payments waiting'));
    assert.equal(waiting.length, 1, JSON.stringify(lines));
    assert.match(waiting[0], /mempool-full/);
    r.clock.ms += 61_000;
    await r.bridge.wallet.resend();
    assert.equal(lines.filter((l) => l.startsWith('payments waiting')).length, 2);
  } finally {
    await r.close();
  }
});

test('queue: a node that takes 12 s for each transfer does not delay the next sendmany, it is answered inside a second', async () => {
  const r = await rig({ wallet: { attempts: 1 } });
  try {
    r.node.fund(r.key.address, FUND);
    r.node.txDelayMs = 12_000;
    await r.rpcNow('sendmany', '', list(r, 2).amounts);
    await until(() => r.node.requests.some((q) => q.startsWith('POST /tx')));
    const t0 = Date.now();
    await r.rpcNow('sendmany', '', list(r, 2).amounts);
    const took = Date.now() - t0;
    assert.ok(took < 1000, `the second sendmany waited ${took} ms`);
    assert.equal(new Set(r.records.allPayments().map((p) => p.request)).size, 2);
    assert.deepEqual(r.records.allPayments().map((p) => p.nonce).sort(), [0, 1, 2, 3]);
  } finally {
    await r.close();
  }
});

test('queue: a send that completes between the signer reading the account and writing the journal does not trip a check', async () => {
  const seen: number[] = [];
  let r: Rig | null = null;
  r = await rig({ wallet: { afterJournal: () => seen.push(r!.node.mempool.length) } });
  try {
    r.node.fund(r.key.address, FUND);
    r.node.txDelayMs = 100;
    r.node.accountDelayMs = 80;
    const first = await r.rpcNow('sendtoaddress', someone(r), 1);
    // The first transfer is posted now and lands about 100 ms later. The second request reads
    // the account at about 80 ms and again at about 160 ms, after it landed.
    await until(() => r!.node.requests.some((q) => q.startsWith('POST /tx')));
    const second = await r.rpcNow('sendtoaddress', someone(r), 1);
    assert.deepEqual(seen, [0, 1], 'the first transfer reached the node while the second was signed');
    assert.equal(r.records.payment(second)!.nonce, 1);
    await r.bridge.wallet.idle();
    assert.deepEqual(r.node.mempool.map((t) => toHex(txId(t))), [first, second]);
  } finally {
    await r.close();
  }
});

test('queue: a transfer counts as taken from the moment its bytes leave, so a crash during the post never lets it be released', async () => {
  const r = await rig();
  const orig = NodeClient.prototype.sendTx;
  try {
    r.node.fund(r.key.address, FUND);
    NodeClient.prototype.sendTx = async function (this: NodeClient, hex: string) {
      await orig.call(this, hex);
      throw new Error('the process died here');
    };
    await r.rpc('sendtoaddress', someone(r), 3);
    NodeClient.prototype.sendTx = orig;
    const row = r.records.allPayments()[0];
    assert.equal(row.status, 'signed');
    assert.equal(row.accepted, 1, 'written before the post');
    // The node restarts empty and refuses the bytes clearly. They were taken once, so they stay so.
    r.node.mempool = [];
    r.node.refuseCode = 'low-fee';
    r.node.txFaults = ['refuse', 'refuse', 'refuse'];
    await r.bridge.wallet.resend();
    assert.equal(r.records.payment(row.txid)!.accepted, 1);
    const plan = releasePlan(r.records, row.txid);
    assert.ok('refused' in plan && /cannot be released/.test(plan.refused));
  } finally {
    NodeClient.prototype.sendTx = orig;
    await r.close();
  }
});

test('queue: a transfer refused clearly on its first post goes back to never taken, and can be released', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    r.node.refuseCode = 'low-fee';
    r.node.txFaults = ['refuse'];
    const txid = await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(r.records.payment(txid)!.accepted, 0);
    assert.ok('rows' in releasePlan(r.records, txid));
  } finally {
    await r.close();
  }
});

test('queue: a transfer below that fails while a request signs drops the new signatures before the journal', async () => {
  let r: Rig | null = null;
  let hit = false;
  const sign: typeof signPayment = (...a) => {
    // The sender fails nonce 1 while the third request signs, as a whole era failing would.
    if (!hit && r!.records.allPayments().length === 3) {
      hit = true;
      const mid = r!.records.allPayments().find((p) => p.nonce === 1)!;
      r!.records.setStatus(mid.txid, 'failed');
    }
    return signPayment(...a);
  };
  r = await rig({ wallet: { autoSend: false, sign } });
  try {
    r.node.fund(r.key.address, FUND);
    await r.rpcNow('sendmany', '', list(r, 3).amounts);
    const msg = await fault(r.rpcNow('sendtoaddress', someone(r), 1), -4);
    assert.ok(msg.includes(HOLE), msg);
    assert.equal(r.records.allPayments().length, 3, 'nothing was written above the hole');
  } finally {
    await r.close();
  }
});

// Round 5.

test('blocked: a transfer the node took once and now refuses gives PAYMENTS BLOCKED after 10 minutes, every 10 minutes, and one line when it clears', async () => {
  const lines: string[] = [];
  const r = await rig({ wallet: { log: (l) => lines.push(l) } });
  try {
    r.node.fund(r.key.address, FUND);
    const txid = await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(r.node.mempool.length, 1);
    // The node loses it and refuses the same bytes from now on.
    r.node.mempool = [];
    r.node.refuseCode = 'low-fee';
    r.node.txFaults = Array(50).fill('refuse');
    const blocked = () => lines.filter((l) => l.startsWith('PAYMENTS BLOCKED'));
    assert.equal(await r.bridge.wallet.resend(), false);
    assert.equal(blocked().length, 0, 'not before 10 minutes');
    // New payments are still answered with an id meanwhile.
    const later = await r.rpc('sendmany', '', list(r, 2).amounts);
    assert.match(later, /^[0-9a-f]{64}$/);
    r.clock.ms += 10 * 60_000;
    await r.bridge.wallet.resend();
    assert.equal(blocked().length, 1);
    const line = blocked()[0];
    assert.ok(line.includes(txid) && line.includes('nonce 0') && line.includes('low-fee'), line);
    assert.match(line, /Transfers waiting behind it: 2\./);
    assert.match(line, /Check the node's fee setting/);
    await r.bridge.wallet.resend();
    assert.equal(blocked().length, 1, 'at most once in 10 minutes');
    r.clock.ms += 10 * 60_000;
    await r.bridge.wallet.resend();
    assert.equal(blocked().length, 2);
    // The release command tells the truth about it.
    const plan = releasePlan(r.records, txid);
    assert.ok('refused' in plan && /does not end on its own/.test(plan.refused), JSON.stringify(plan));
    // The node takes it again.
    r.node.txFaults = [];
    assert.equal(await r.bridge.wallet.resend(), true);
    assert.equal(lines.filter((l) => l.startsWith('PAYMENTS UNBLOCKED')).length, 1);
    assert.equal(r.node.mempool.length, 3);
  } finally {
    await r.close();
  }
});

test('blocked: a transfer the node never took is not blocked, it can be released, and no BLOCKED line comes', async () => {
  const lines: string[] = [];
  const r = await rig({ wallet: { log: (l) => lines.push(l) } });
  try {
    r.node.fund(r.key.address, FUND);
    r.node.refuseCode = 'low-fee';
    r.node.txFaults = Array(50).fill('refuse');
    const txid = await r.rpc('sendtoaddress', someone(r), 1);
    r.clock.ms += 25 * 60_000;
    await r.bridge.wallet.resend();
    assert.equal(lines.filter((l) => l.startsWith('PAYMENTS BLOCKED')).length, 0, JSON.stringify(lines));
    assert.ok('rows' in releasePlan(r.records, txid));
  } finally {
    await r.close();
  }
});

test('blocked: an unknown refusal code is named by a fixed text only', async () => {
  const lines: string[] = [];
  const r = await rig({ wallet: { log: (l) => lines.push(l) } });
  try {
    r.node.fund(r.key.address, FUND);
    await r.rpc('sendtoaddress', someone(r), 1);
    r.node.mempool = [];
    r.node.refuseCode = 'weird\u0085code';
    r.node.txFaults = Array(10).fill('refuse');
    await r.bridge.wallet.resend();
    r.clock.ms += 10 * 60_000;
    await r.bridge.wallet.resend();
    const line = lines.find((l) => l.startsWith('PAYMENTS BLOCKED'))!;
    assert.ok(line && !line.includes('weird'), line);
    assert.match(line, /a code this bridge does not know/);
  } finally {
    await r.close();
  }
});

test('yield: during a 2,000 recipient sendmany a submitauxblock and a getblocktemplate are answered, and no stall reaches 600 ms', async () => {
  const r = await rig({ wallet: { autoSend: false } });
  const h = monitorEventLoopDelay({ resolution: 10 });
  try {
    r.node.fund(r.key.address, FUND);
    const miner = someone(r);
    const blk = await r.rpcNow('createauxblock', miner);
    const proof = poolProof(r.params, blk.hash, r.node.difficulty);
    const { amounts } = list(r, DEFAULT_MAX_RECIPIENTS);
    h.enable();
    const t0 = Date.now();
    let paidAt = 0;
    const pay = r.rpcNow('sendmany', '', amounts).then((id) => {
      paidAt = Date.now() - t0;
      return id;
    });
    await sleep(100);
    const submitAt = await r.rpcNow('submitauxblock', blk.hash, proof).then((ok) => {
      assert.equal(ok, true);
      return Date.now() - t0;
    });
    const tplAt = await r.rpcNow('getblocktemplate').then(() => Date.now() - t0);
    assert.match(await pay, /^[0-9a-f]{64}$/);
    h.disable();
    const stall = h.max / 1e6;
    console.log(`2,000 recipients: answer ${paidAt} ms, submit at ${submitAt} ms, template at ${tplAt} ms, longest stall ${stall.toFixed(0)} ms`);
    assert.ok(submitAt < paidAt && tplAt < paidAt, 'both were answered while the list was signed');
    assert.ok(stall < 600, `the longest stall was ${stall.toFixed(0)} ms`);
    assert.equal(r.records.allPayments().length, DEFAULT_MAX_RECIPIENTS);
  } finally {
    h.disable();
    await r.close();
  }
});

test('yield: a transfer the sender fails during the signing yields still drops the signatures', async () => {
  let r: Rig | null = null;
  let n = 0;
  const sign: typeof signPayment = (...a) => {
    // The fifth signature of the second request: the failure lands at the next yield.
    if (++n === 3 + 5) {
      setImmediate(() => {
        const mid = r!.records.allPayments().find((p) => p.nonce === 1)!;
        r!.records.setStatus(mid.txid, 'failed');
      });
    }
    return signPayment(...a);
  };
  r = await rig({ wallet: { autoSend: false, sign } });
  try {
    r.node.fund(r.key.address, FUND);
    await r.rpcNow('sendmany', '', list(r, 3).amounts);
    const msg = await fault(r.rpcNow('sendmany', '', list(r, 50).amounts), -4);
    assert.ok(msg.includes(HOLE), msg);
    assert.ok(n > 3 + SIGN_YIELD, 'the failure came during the signing');
    assert.equal(r.records.allPayments().length, 3);
  } finally {
    await r.close();
  }
});
