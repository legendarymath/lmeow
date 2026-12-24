// Payments from the bridge's key: sign, journal, broadcast, and the same bytes again after a crash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COIN, encodeAddress, fromHex, parseTx, sha3, concat, signPayment, toHex, txId } from '../core/index.ts';
import { payoutFee } from '../pool/payout-tx.ts';
import { DEFAULT_MAX_RECIPIENTS, batchId } from './wallet.ts';
import { rig, RpcFault } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';

const FUND = 1000n * COIN;

let people = 0;
// Any 32 byte hash is an address. Nobody holds a key for these.
function someone(r: Rig): string {
  return encodeAddress(r.params, sha3(new TextEncoder().encode(`recipient ${++people}`)));
}

function fees(r: Rig) {
  return { first: payoutFee(r.params, r.key, 0), repeat: payoutFee(r.params, r.key, 2) };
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

function balanceOf(r: Rig, address: string): bigint {
  for (const [k, a] of r.node.accounts) if (encodeAddress(r.params, fromHex(k)) === address) return a.balance;
  return 0n;
}

test('payout: one recipient gets one transfer and the real txid', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    const to = someone(r);
    const txid = await r.rpc('sendtoaddress', to, 1.5);
    assert.match(txid, /^[0-9a-f]{64}$/);
    assert.equal(r.node.mempool.length, 1);
    const tx = r.node.mempool[0];
    assert.equal(toHex(txId(tx)), txid);
    assert.equal(tx.type, 0, 'the first transfer of a new key carries the key');
    assert.equal(tx.nonce, 0);
    assert.equal(tx.amount, 150_000_000n);
    assert.equal(encodeAddress(r.params, tx.to), to);
    assert.equal(r.records.payment(txid)?.status, 'sent');
    const g = await r.rpc('gettransaction', txid);
    assert.equal(g.txid, txid);
    assert.equal(g.amount, -1.5);
    assert.equal(g.confirmations, 0);
    assert.equal(g.details.length, 1);
    assert.equal(g.details[0].category, 'send');
    assert.equal(g.details[0].address, to);
    assert.equal(g.hex, r.records.payment(txid)?.hex);
    r.node.mine(1);
    const g2 = await r.rpc('gettransaction', txid);
    assert.equal(g2.confirmations, 1);
    assert.equal(g2.blockhash, r.node.tip().id);
    assert.equal(balanceOf(r, to), 150_000_000n);
  } finally {
    await r.close();
  }
});

test('payout: a second payment while the key\'s first transfer waits pays the later fee', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    const { first, repeat } = fees(r);
    await r.rpc('sendtoaddress', someone(r), 1);
    await r.rpc('sendtoaddress', someone(r), 1);
    const open = r.records.open().sort((x, y) => x.nonce - y.nonce);
    assert.deepEqual(open.map((p) => [p.type, BigInt(p.fee)]), [[0, first], [2, repeat]]);
  } finally {
    await r.close();
  }
});

test('payout: the fee comes from the balance, never from the recipient', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    const before = await r.rpc('getbalance');
    assert.equal(before, 1000);
    const to = someone(r);
    await r.rpc('sendtoaddress', to, 2);
    const { first } = fees(r);
    assert.equal(first, 5_355_000n, 'a first transfer costs 0.05355 LMEOW');
    const left = FUND - 2n * COIN - first;
    const { text } = await r.call('getbalance', []);
    assert.equal(JSON.parse(text).result, Number(left) / 1e8);
    assert.ok(text.includes(`"result":${left / COIN}.${(left % COIN).toString().padStart(8, '0')}`), text);
    r.node.mine(1);
    assert.equal(balanceOf(r, to), 2n * COIN);
    await fault(r.rpc('sendtoaddress', to, 1, '', '', true), -8);
    await fault(r.rpc('sendmany', '', { [to]: 1 }, 1, '', [to]), -8);
    assert.equal(r.node.mempool.length, 0);
  } finally {
    await r.close();
  }
});

test('payout: several recipients are one transfer each, with consecutive nonces and a batch id', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    const [a, b, c] = [someone(r), someone(r), someone(r)];
    const id = await r.rpc('sendmany', '', { [a]: 1, [b]: 2.25, [c]: '3.00000001' });
    assert.equal(r.node.mempool.length, 3);
    assert.deepEqual(r.node.mempool.map((t) => t.nonce), [0, 1, 2]);
    assert.deepEqual(r.node.mempool.map((t) => t.type), [0, 2, 2]);
    assert.deepEqual(r.node.mempool.map((t) => t.amount), [COIN, 225_000_000n, 300_000_001n]);
    const txids = r.node.mempool.map((t) => toHex(txId(t)));
    assert.equal(id, toHex(sha3(concat(...txids.map((t) => fromHex(t))))));
    const g = await r.rpc('gettransaction', id);
    assert.deepEqual(g.txids, txids);
    assert.equal(g.details.length, 3);
    assert.deepEqual(g.details.map((d: any) => d.vout), [0, 1, 2]);
    assert.equal(g.hex, undefined, 'a batch is a bridge record and has no bytes of its own');
    const { first, repeat } = fees(r);
    assert.equal(repeat, 3_403_000n, 'a later transfer costs 0.03403 LMEOW');
    assert.equal(BigInt(Math.round(-g.fee * 1e8)), first + 2n * repeat);
    // Each member txid answers alone too.
    assert.equal((await r.rpc('gettransaction', txids[1])).amount, -2.25);
    // Once the key is on chain every transfer is type 2.
    r.node.mine(1);
    await r.rpc('sendmany', '', { [a]: 1, [b]: 1 });
    assert.deepEqual(r.node.mempool.map((t) => [t.nonce, t.type]), [[3, 2], [4, 2]]);
  } finally {
    await r.close();
  }
});

test('payout: two calls at the same moment get different nonces', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    const [a, b] = [someone(r), someone(r)];
    const ids = await Promise.all([r.rpc('sendtoaddress', a, 1), r.rpc('sendmany', '', { [a]: 1, [b]: 1 }), r.rpc('sendtoaddress', b, 1)]);
    assert.equal(new Set(ids).size, 3);
    assert.deepEqual(r.node.mempool.map((t) => t.nonce).sort((x, y) => x - y), [0, 1, 2, 3]);
  } finally {
    await r.close();
  }
});

test('payout: a second identical sendmany is a second payment', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    const [a, b] = [someone(r), someone(r)];
    const one = await r.rpc('sendmany', '', { [a]: 1, [b]: 2 });
    const two = await r.rpc('sendmany', '', { [a]: 1, [b]: 2 });
    assert.notEqual(one, two);
    assert.deepEqual(r.node.mempool.map((t) => t.nonce), [0, 1, 2, 3]);
    r.node.mine(1);
    assert.equal(balanceOf(r, a), 2n * COIN);
    assert.equal(balanceOf(r, b), 4n * COIN);
  } finally {
    await r.close();
  }
});

test('payout: a crash between sign and broadcast, then a restart sends the same bytes and signs nothing new', async () => {
  let signed = 0;
  const counting: typeof signPayment = (...a) => {
    signed++;
    return signPayment(...a);
  };
  // The power goes out after the journal write: no sending happens. A hook that throws no
  // longer changes the answer (round 6), so the answer is the id.
  const r = await rig({ onDisk: true, wallet: { sign: counting, autoSend: false, afterJournal: () => { throw new Error('the power went out'); } } });
  try {
    r.node.fund(r.key.address, FUND);
    const [a, b] = [someone(r), someone(r)];
    assert.match(await r.rpc('sendmany', '', { [a]: 1, [b]: 2 }), /^[0-9a-f]{64}$/);
    assert.equal(signed, 2);
    assert.equal(r.node.txPosts.length, 0, 'nothing reached the node before the crash');
    const journal = r.records.allPayments();
    assert.equal(journal.length, 2);
    assert.ok(journal.every((p) => p.status === 'signed'));

    signed = 0;
    await r.restart({ wallet: { sign: counting, afterJournal: undefined, autoSend: true } });
    assert.equal(await r.bridge.wallet.resend(), true);
    assert.equal(signed, 0, 'the restart signed nothing');
    assert.deepEqual(r.node.txPosts, journal.map((p) => p.hex), 'the node got exactly the journal bytes');
    assert.deepEqual(r.node.mempool.map((t) => toHex(txId(t))), journal.map((p) => p.txid));
    assert.ok(r.records.allPayments().every((p) => p.status === 'sent'));
    // A new payment after the restart takes the next nonce.
    await r.rpc('sendtoaddress', a, 1);
    assert.equal(signed, 1);
    assert.deepEqual(r.node.mempool.map((t) => t.nonce), [0, 1, 2]);
  } finally {
    await r.close();
  }
});

test('payout: the node takes a transfer and hangs up, the answer still names it and a resend changes nothing', async () => {
  const r = await rig({ onDisk: true });
  try {
    r.node.fund(r.key.address, FUND);
    r.node.txFaults = ['drop-after', 'drop-before'];
    const to = someone(r);
    const txid = await r.rpc('sendtoaddress', to, 1);
    assert.equal(r.records.payment(txid)?.status, 'signed', 'the node did not answer, so it stays in the journal');
    assert.equal(r.node.mempool.length, 1);
    // A new payment first sends the journal again. The node already holds it.
    const second = await r.rpc('sendtoaddress', to, 1);
    assert.equal(r.records.payment(txid)?.status, 'sent');
    assert.equal(new Set(r.node.txPosts).size, 2, 'the first transfer was sent with the same bytes every time');
    assert.deepEqual(r.node.mempool.map((t) => toHex(txId(t))), [txid, second]);
  } finally {
    await r.close();
  }
});

test('payout: while the node does not take earlier transfers a new payment is signed above them and all go out in order', async () => {
  let signed = 0;
  const counting: typeof signPayment = (...a) => {
    signed++;
    return signPayment(...a);
  };
  const r = await rig({ wallet: { sign: counting } });
  try {
    r.node.fund(r.key.address, FUND);
    r.node.txFaults = ['drop-before', 'drop-before'];
    const to = someone(r);
    await r.rpc('sendtoaddress', to, 1);
    assert.equal(r.node.mempool.length, 0);
    r.node.txFaults = ['drop-before', 'drop-before'];
    await r.rpc('sendtoaddress', to, 1);
    assert.equal(signed, 2, 'the second payment was signed while the first waits');
    assert.deepEqual(r.records.allPayments().map((p) => [p.nonce, p.status]), [[0, 'signed'], [1, 'signed']]);
    assert.equal(await r.bridge.wallet.resend(), true);
    assert.equal(signed, 2);
    assert.deepEqual(r.node.mempool.map((t) => t.nonce), [0, 1]);
  } finally {
    await r.close();
  }
});

function counter(): { sign: typeof signPayment; count: () => number } {
  let n = 0;
  return {
    sign: (...a) => {
      n++;
      return signPayment(...a);
    },
    count: () => n,
  };
}

// The node refuses transfer `at` (1 based) of five with mempool-full. The call still answers the
// id, nothing is failed, and later the node takes all five, each once, in nonce order.
async function refusedInTheMiddle(at: number): Promise<void> {
  const c = counter();
  const r = await rig({ wallet: { sign: c.sign } });
  try {
    r.node.fund(r.key.address, FUND);
    r.node.refuseCode = 'mempool-full';
    r.node.txFaults = [...Array(at - 1).fill('pass'), 'refuse'];
    const to = [someone(r), someone(r), someone(r), someone(r), someone(r)];
    const id = await r.rpc('sendmany', '', Object.fromEntries(to.map((a) => [a, 1])));
    assert.match(id, /^[0-9a-f]{64}$/, 'the answer is the id, not an error');
    const journal = r.records.allPayments().sort((x, y) => x.nonce - y.nonce);
    assert.equal(batchId(journal.map((p) => p.txid)), id);
    assert.deepEqual(journal.map((p) => p.status), [...Array(at - 1).fill('sent'), ...Array(6 - at).fill('signed')]);
    assert.equal(r.node.txPosts.length, at, 'nothing after the refused transfer was sent');
    assert.equal(c.count(), 5);
    // A new payment while transfers wait is taken and signed above them. The node still refuses.
    r.node.txFaults = ['refuse'];
    const late = someone(r);
    const txid = await r.rpc('sendtoaddress', late, 1);
    assert.equal(c.count(), 6);
    assert.equal(r.records.payment(txid)!.nonce, 5);
    assert.equal(r.records.payment(txid)!.status, 'signed');
    assert.ok(r.records.allPayments().every((p) => p.status !== 'failed'));
    // The node takes them now.
    assert.equal(await r.bridge.wallet.resend(), true);
    assert.equal(c.count(), 6, 'a resend signs nothing');
    assert.deepEqual(r.node.mempool.map((t) => toHex(txId(t))), [...journal.map((p) => p.txid), txid], 'all six, in nonce order');
    r.node.mine(1);
    for (const a of [...to, late]) assert.equal(balanceOf(r, a), COIN, `${a} is paid exactly once`);
    assert.equal(new Set(r.node.txPosts).size, 6);
  } finally {
    await r.close();
  }
}

test('payout: the node refuses transfer 3 of 5 with mempool-full, the call answers the id and all five are paid once later', () => refusedInTheMiddle(3));

test('payout: the node refuses transfer 1 of 5, the same', () => refusedInTheMiddle(1));

test('payout: Q12, a transfer refused for its era fails only when our node, synced and keeping every block, calls the switch block settled, never on a count', async () => {
  const lines: string[] = [];
  const r = await rig({ params: { backupSwitchHeight: 20 }, wallet: { log: (l) => lines.push(l) } });
  try {
    r.node.fund(r.key.address, FUND);
    // The node calls no height settled, however deep.
    let settledTo = -1;
    r.node.settledHook = (h) => h <= settledTo;
    r.node.refuseCode = 'wrong-era';
    const refuse = () => (r.node.txFaults = ['refuse']);
    refuse();
    const to = someone(r);
    const txid = await r.rpc('sendtoaddress', to, 1);
    r.node.mine(60 - r.node.tip().block.header.height);
    refuse();
    await r.bridge.wallet.resend();
    assert.equal(r.records.payment(txid)!.status, 'signed', '40 blocks past the switch and no settled answer: kept');
    // Settled now, but the node says it is syncing: kept.
    settledTo = 30;
    r.node.syncing = true;
    refuse();
    await r.bridge.wallet.resend();
    assert.equal(r.records.payment(txid)!.status, 'signed', 'syncing');
    r.node.syncing = false;
    // Another genesis: kept.
    r.node.genesisOverride = 'ab'.repeat(32);
    refuse();
    await r.bridge.wallet.resend();
    assert.equal(r.records.payment(txid)!.status, 'signed', 'not our node');
    r.node.genesisOverride = null;
    // Our node, synced, keeping every block, the switch block settled: failed, one line.
    refuse();
    assert.equal(await r.bridge.wallet.resend(), true);
    assert.equal(r.records.payment(txid)!.status, 'failed');
    const loud = lines.filter((l) => l.startsWith('PAYMENT NEVER MADE'));
    assert.equal(loud.length, 1);
    assert.ok(loud[0].includes(to) && loud[0].includes('1.00000000 LMEOW') && loud[0].includes(txid), loud[0]);
    assert.match(loud[0], /calls the switch block settled/);
  } finally {
    r.node.syncing = false;
    r.node.genesisOverride = null;
    await r.close();
  }
});

test('payout: Q12, a pruning node never makes the era switch settled', async () => {
  const r = await rig({ params: { backupSwitchHeight: 20 } });
  try {
    r.node.fund(r.key.address, FUND);
    r.node.settledHook = () => true;
    r.node.refuseCode = 'wrong-era';
    r.node.txFaults = ['refuse'];
    const txid = await r.rpc('sendtoaddress', someone(r), 1);
    r.node.mine(40 - r.node.tip().block.header.height);
    r.node.pruned = true;
    r.node.txFaults = ['refuse'];
    await r.bridge.wallet.resend();
    assert.equal(r.records.payment(txid)!.status, 'signed');
  } finally {
    r.node.pruned = false;
    await r.close();
  }
});

test('payout: a refusal answers the id even when sending stops with a fault of the bridge', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    r.node.refuseCode = 'mempool-full';
    r.node.txFaults = ['refuse'];
    // The account read that judges the refusal fails. The two reads before the journal work.
    let reads = 0;
    r.node.accountHook = () => {
      if (++reads === 3) throw new Error('the node broke');
    };
    const a = someone(r);
    const txid = await r.rpc('sendtoaddress', a, 1);
    assert.equal(r.records.payment(txid)!.status, 'signed');
    assert.equal(reads, 3);
  } finally {
    await r.close();
  }
});

test('payout: when the node loses waiting transfers, a new payment goes above them and the lost ones are sent again first', async () => {
  const c = counter();
  const r = await rig({ wallet: { sign: c.sign } });
  try {
    r.node.fund(r.key.address, FUND);
    await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(c.count(), 1);
    const first = r.records.allPayments()[0].txid;
    // The node drops the transfer before the next payment reads the account.
    r.node.accountHook = () => {
      r.node.accountHook = null;
      r.node.mempool = [];
    };
    const second = await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(c.count(), 2, 'nonce 0 is not signed a second time');
    assert.equal(r.records.payment(second)!.nonce, 1);
    assert.deepEqual(r.node.mempool.map((t) => toHex(txId(t))), [first, second]);
  } finally {
    await r.close();
  }
});

test('payout: a timer sends the journal again without a new request and signs nothing', async () => {
  const c = counter();
  const r = await rig({ resendEveryMs: 40, wallet: { sign: c.sign } });
  try {
    r.node.fund(r.key.address, FUND);
    r.node.refuseCode = 'mempool-full';
    r.node.txFaults = ['refuse'];
    const txid = await r.rpc('sendtoaddress', someone(r), 1);
    // The node puts the transfer in its mempool before its answer reaches the bridge, and the
    // bridge marks it sent on that answer. So the wait is for the mark, not for the mempool.
    for (let i = 0; i < 100 && r.records.payment(txid)!.status !== 'sent'; i++) await new Promise((x) => setTimeout(x, 20));
    assert.deepEqual(r.node.mempool.map((t) => toHex(txId(t))), [txid]);
    assert.equal(r.records.payment(txid)!.status, 'sent');
    assert.equal(r.node.txPosts.length, 2, 'refused once, then sent once by the timer');
    assert.equal(c.count(), 1);
  } finally {
    await r.close();
  }
});

// Round 9c. This test failed in local lanes. Its bridge lines showed why: the harness's rpc()
// waits until no send pass runs, and with a timer every 40 ms a busy machine lets the timer's
// pass start before that wait ends. The call then returned only after the timer's send was
// marked, and the window this test checks had closed. A race of the test with its own clock, not
// of the bridge: the pool's real call never waits for a send pass. Now the call does not wait
// for the sender (rpcNow), and the node's answer waits for an event the test gives, so each wait
// is for the event it means (the node holds it, then the sent mark), with a bound of 10 s.
async function until(what: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) return false;
    await new Promise((x) => setTimeout(x, 5));
  }
  return true;
}

test('payout: round 8, the timer\'s send is marked sent when the node\'s answer arrives, which comes after the node holds it', async () => {
  const lines: string[] = [];
  const t0 = Date.now();
  const stamp = (l: string) => lines.push(`+${Date.now() - t0} ms ${l}`);
  const r = await rig({ resendEveryMs: 40, log: stamp, wallet: { log: stamp } });
  let release = () => undefined as void;
  try {
    r.node.fund(r.key.address, FUND);
    r.node.refuseCode = 'mempool-full';
    r.node.txFaults = ['refuse'];
    r.node.txAnswerGate = new Promise<void>((x) => (release = x));
    const txid = await r.rpcNow('sendtoaddress', someone(r), 1);
    try {
      assert.ok(await until(() => r.node.mempool.length > 0), 'the node holds the transfer within 10 s');
      // The window the old test fell into: the node holds it, the answer is still on its way.
      assert.equal(r.node.mempool.length, 1);
      assert.equal(r.records.payment(txid)!.status, 'signed');
      assert.equal(r.records.payment(txid)!.accepted, 1, 'marked as possibly taken before the POST');
      release();
      assert.ok(await until(() => r.records.payment(txid)!.status === 'sent'), 'the sent mark within 10 s of the answer');
      assert.equal(r.records.payment(txid)!.status, 'sent');
    } catch (e) {
      console.log(`the bridge's lines:\n${lines.join('\n')}`);
      throw e;
    }
  } finally {
    release();
    r.node.txAnswerGate = null;
    await r.close();
  }
});

test('payout: insufficient funds gives -6 and signs nothing', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, 2n * COIN);
    const to = someone(r);
    await fault(r.rpc('sendtoaddress', to, 2), -6);
    // 1 + 0.95 + 0.05355 + 0.03403 is more than 2.
    await fault(r.rpc('sendmany', '', { [to]: 1, [someone(r)]: 0.95 }), -6);
    assert.equal(r.records.allPayments().length, 0);
    await r.rpc('sendtoaddress', to, 1);
    assert.equal(r.node.mempool.length, 1);
  } finally {
    await r.close();
  }
});

test('payout: bad recipients are refused before anything is signed', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    const to = someone(r);
    await fault(r.rpc('sendtoaddress', 'rlmeow1nonsense', 1), -5);
    // Mixed case is not a bech32m address.
    await fault(r.rpc('sendtoaddress', to.slice(0, 8).toUpperCase() + to.slice(8), 1), -5);
    await fault(r.rpc('sendtoaddress', to, 0), -3);
    await fault(r.rpc('sendtoaddress', to, -1), -3);
    await fault(r.rpc('sendmany', '', { [to]: 1, [to.toUpperCase()]: 1 }), -8);
    await fault(r.rpc('sendmany', 'someaccount', { [to]: 1 }), -8);
    await fault(r.rpc('sendmany', '', [to]), -3);
    await fault(r.rpc('sendmany', '', {}), -8);
    await fault(r.rpc('sendmany', '', { [to]: 1 }, 2), -8);
    const many: Record<string, number> = {};
    for (let i = 0; i < DEFAULT_MAX_RECIPIENTS + 1; i++) many[someone(r)] = 1;
    await fault(r.rpc('sendmany', '', many), -8);
    // A key given twice in the JSON text is refused by the reader, so no recipient is lost.
    const dup = `{"id":1,"method":"sendmany","params":["",{"${to}":1,"${to}":2}]}`;
    const { reply } = await r.call('sendmany', dup);
    assert.equal(reply.error.code, -32700);
    assert.equal(r.records.allPayments().length, 0);
    assert.equal(r.node.txPosts.length, 0);
  } finally {
    await r.close();
  }
});

test('payout: transfers still waiting in the mempool count against the balance', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, 2n * COIN);
    const to = someone(r);
    await r.rpc('sendtoaddress', to, 1);
    // 1 + 0.05355, then 0.95 + 0.03403: more than 2 in all.
    await fault(r.rpc('sendtoaddress', to, 0.95), -6);
    assert.equal(r.node.mempool.length, 1);
    assert.equal(await r.rpc('getbalance'), 0.94645);
  } finally {
    await r.close();
  }
});

test('payout: a sent transfer the node lost is sent again, the same bytes, and is done once deep', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, 10n * COIN);
    const txid = await r.rpc('sendtoaddress', someone(r), 1);
    const hex = r.records.payment(txid)!.hex;
    r.node.mempool = [];
    assert.equal(await r.bridge.wallet.resend(), true);
    assert.deepEqual(r.node.txPosts, [hex, hex]);
    assert.equal(toHex(txId(r.node.mempool[0])), txid);
    r.node.mine(r.params.maxReorgDepth);
    await r.bridge.wallet.resend();
    assert.equal(r.records.payment(txid)!.status, 'sent');
    r.node.mine(1);
    await r.bridge.wallet.resend();
    assert.equal(r.records.payment(txid)!.status, 'done');
    assert.equal(r.records.open().length, 0);
  } finally {
    await r.close();
  }
});

test('payout: a transfer whose nonce went to another transaction is watched, and failed only once the node calls the noted block settled (rule B)', async () => {
  const lines: string[] = [];
  const r = await rig({ wallet: { log: (l) => lines.push(l) } });
  try {
    r.node.fund(r.key.address, 10n * COIN);
    const txid = await r.rpc('sendtoaddress', someone(r), 1);
    await r.bridge.wallet.idle();
    r.node.mempool = [];
    r.node.account(toHex(r.key.address)).nonce = 1;
    assert.equal(await r.bridge.wallet.resend(), false);
    assert.notEqual(r.records.payment(txid)!.status, 'failed', 'open, its amount held');
    assert.ok(lines.some((l) => l.startsWith('PAYMENT WATCHED') && l.includes(txid)));
    assert.equal(r.records.payment(txid)!.gone_block, r.node.tip().id);
    // Not settled yet: still open.
    r.node.mine(3);
    await r.bridge.wallet.resend();
    assert.notEqual(r.records.payment(txid)!.status, 'failed');
    // The node calls the noted block settled (11 deep in the fake node).
    r.node.mine(12);
    assert.equal(await r.bridge.wallet.resend(), true);
    assert.equal(r.records.payment(txid)!.status, 'failed');
    assert.ok(lines.some((l) => l.startsWith('PAYMENT NEVER MADE') && l.includes(txid)), 'one line for the operator');
    const posts = r.node.txPosts.length;
    await r.bridge.wallet.resend();
    assert.equal(r.node.txPosts.length, posts, 'never sent after it failed');
  } finally {
    await r.close();
  }
});

test('payout: a transfer signed as another type than planned is never sent', async () => {
  const wrongType: typeof signPayment = (params, key, at, f) => signPayment(params, key, { ...at, keyKnown: !at.keyKnown }, f);
  const r = await rig({ wallet: { sign: wrongType } });
  try {
    r.node.fund(r.key.address, 10n * COIN);
    await fault(r.rpc('sendtoaddress', someone(r), 1), -4);
    assert.equal(r.records.allPayments().length, 0);
    assert.equal(r.node.txPosts.length, 0);
  } finally {
    await r.close();
  }
});

test('payout: the signed bytes in the journal are the transfer the node holds', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    const txid = await r.rpc('sendtoaddress', someone(r), 1);
    const row = r.records.payment(txid)!;
    assert.equal(toHex(txId(parseTx(fromHex(row.hex)))), txid);
    assert.equal(await r.rpc('getrawtransaction', txid), row.hex);
  } finally {
    await r.close();
  }
});
