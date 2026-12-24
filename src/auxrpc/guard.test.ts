// Round 3 guards: blocks the node no longer holds, status reads out of order, a second spender
// of the key, a caller that hung up, a pruning node, and history pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { COIN, encodeAddress, fromHex, keyFromMnemonic, newMnemonic, parseTx, serializeTx, sha3, signPayment, toHex } from '../core/index.ts';
import { payoutFee } from '../pool/payout-tx.ts';
import { basic, poolProof, rig, RpcFault } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';
import { NodeClient } from './node.ts';
import { PRUNED_NODE } from './rpc.ts';
import { CALLER_GONE } from './wallet.ts';
import { HashblockPublisher, zmqCommand, zmqGreeting, zmqReady } from './zmq.ts';
import { MAX_KINDS, MAX_LINE, StrangerLog, printable } from './quiet.ts';

const FUND = 1000n * COIN;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let people = 0;
function someone(r: Rig): string {
  return encodeAddress(r.params, sha3(new TextEncoder().encode(`guard recipient ${++people}`)));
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

async function until(f: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(10);
  }
}

function addr(r: Rig): string {
  return encodeAddress(r.params, keyFromMnemonic(newMnemonic()).address);
}

test('cache: after the node restarts the bridge hands out a block the node holds, and announces the tip again', async () => {
  const r = await rig({ zmq: true });
  try {
    const sub = connect(r.bridge.zmqPort!, '127.0.0.1');
    sub.on('error', () => undefined);
    let got = Buffer.alloc(0);
    sub.on('data', (c: Buffer) => (got = Buffer.concat([got, c])));
    sub.write(zmqGreeting());
    sub.write(zmqReady('SUB'));
    await until(() => r.bridge.publisher!.readyPeers() === 1);
    const a = addr(r);
    const before = await r.rpc('createauxblock', a);
    assert.equal(r.node.openStreams(), 1);
    r.node.restart();
    // The bridge opens the stream again within its retry time and announces the same tip.
    await until(() => r.node.openStreams() === 1);
    await until(() => got.includes(Buffer.from(fromHex(r.node.tip().id))));
    const after = await r.rpc('createauxblock', a);
    assert.notEqual(after.hash, before.hash);
    assert.equal(await r.rpc('submitauxblock', after.hash, poolProof(r.params, after.hash, r.node.difficulty)), true);
    sub.destroy();
  } finally {
    await r.close();
  }
});

test('cache: while the node event stream is down every hand out is a new block', async () => {
  const r = await rig();
  try {
    r.node.events = false;
    r.node.restart();
    await sleep(100);
    const a = addr(r);
    const one = await r.rpc('createauxblock', a);
    const two = await r.rpc('createauxblock', a);
    assert.notEqual(one.hash, two.hash);
    // The bridge keeps trying to open the stream. A failed try forgets nothing it handed out.
    await sleep(300);
    assert.equal(await r.rpc('submitauxblock', two.hash, poolProof(r.params, two.hash, r.node.difficulty)), true);
  } finally {
    await r.close();
  }
});

test('cache: unknown-template on a submit forgets every block, not only the one submitted', async () => {
  const r = await rig();
  try {
    const a = addr(r);
    const b = addr(r);
    const ba = await r.rpc('createauxblock', a);
    const bb = await r.rpc('createauxblock', b);
    // The node dropped its templates without a restart, as at its limit of 4,096.
    r.node.templates.dropAll();
    await fault(r.rpc('submitauxblock', ba.hash, poolProof(r.params, ba.hash, r.node.difficulty)), -8);
    const fresh = await r.rpc('createauxblock', b);
    assert.notEqual(fresh.hash, bb.hash);
    assert.equal(await r.rpc('submitauxblock', fresh.hash, poolProof(r.params, fresh.hash, r.node.difficulty)), true);
  } finally {
    await r.close();
  }
});

test('cache: a status read that started before the one that set the tip never changes it', async () => {
  const r = await rig();
  try {
    const old = await new NodeClient(r.node.url).status();
    r.node.mine(1);
    const fresh = await r.rpc('createauxblock', addr(r));
    const other = keyFromMnemonic(newMnemonic()).address;
    await r.bridge.cache.get(encodeAddress(r.params, other), other, old);
    assert.equal(r.bridge.cache.lookup(fresh.hash).hash, fresh.hash);
    // A newer read with the new tip keeps it as well, and one with no number never moves it.
    await r.bridge.cache.get(encodeAddress(r.params, other), other, { ...old, readSeq: undefined as unknown as number });
    assert.equal(r.bridge.cache.lookup(fresh.hash).hash, fresh.hash);
  } finally {
    await r.close();
  }
});

// A transfer from the bridge's key that the bridge did not sign, as a second bridge would send.
function foreign(r: Rig, nonce: number): string {
  const fee = payoutFee(r.params, r.key, nonce === 0 ? 0 : 2);
  const tx = signPayment(r.params, r.key, { height: r.node.tip().block.header.height + 1, keyKnown: nonce > 0 }, { nonce, to: sha3(new TextEncoder().encode('other')), amount: COIN, fee });
  return toHex(serializeTx(tx, true));
}

test('wallet: a waiting transfer of the key that the journal does not explain stops every payment before signing', async () => {
  const c = counter();
  const r = await rig({ wallet: { sign: c.sign } });
  try {
    r.node.fund(r.key.address, FUND);
    await new NodeClient(r.node.url).sendTx(foreign(r, 0));
    const msg = await fault(r.rpc('sendtoaddress', someone(r), 1), -4);
    assert.match(msg, /Another program spends from this key/);
    assert.equal(c.count(), 0);
  } finally {
    await r.close();
  }
});

test('wallet: a transfer of another spender that arrives while the bridge signs drops the signatures before the journal', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    let reads = 0;
    const tx = parseTx(fromHex(foreign(r, 0)));
    // As the second read is answered, the other spender's transfer is in, so that read sees it.
    r.node.accountHook = () => {
      if (++reads === 2) assert.equal(r.node.addTx(tx).ok, true);
    };
    await fault(r.rpc('sendtoaddress', someone(r), 1), -4);
    assert.equal(r.records.allPayments().length, 0);
  } finally {
    await r.close();
  }
});

test('wallet: nothing is signed for a caller that is gone, and nothing it signed reaches the journal', async () => {
  const c = counter();
  const r = await rig({ wallet: { sign: c.sign } });
  try {
    r.node.fund(r.key.address, FUND);
    const to = { ...recipientOf(r), amount: COIN };
    await assert.rejects(r.bridge.wallet.pay('sendtoaddress', [to], () => true), (e: unknown) => (e as Error).message === CALLER_GONE);
    assert.equal(c.count(), 0);
    let n = 0;
    await assert.rejects(r.bridge.wallet.pay('sendtoaddress', [to], () => ++n > 1), (e: unknown) => (e as Error).message === CALLER_GONE);
    assert.equal(c.count(), 1);
    assert.equal(r.records.allPayments().length, 0);
    assert.equal(r.node.txPosts.length, 0);
  } finally {
    await r.close();
  }
});

function recipientOf(r: Rig) {
  const hash = sha3(new TextEncoder().encode(`guard hash ${++people}`));
  return { address: encodeAddress(r.params, hash), hash };
}

test('wallet: a caller that hangs up over HTTP before the journal gets nothing written', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, FUND);
    const body = JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'sendtoaddress', params: [someone(r), 1] });
    const s = connect(r.bridge.port, '127.0.0.1');
    s.on('error', () => undefined);
    await new Promise<void>((res) => s.once('connect', () => res()));
    r.node.accountHook = () => {
      r.node.accountHook = null;
      s.destroy();
    };
    s.write(`POST / HTTP/1.1\r\nHost: 127.0.0.1:${r.bridge.port}\r\nAuthorization: ${basic()}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    await until(() => r.node.requests.some((l) => l.includes('/account/')));
    await sleep(300);
    assert.equal(r.records.allPayments().length, 0);
    assert.equal(r.node.txPosts.length, 0);
  } finally {
    await r.close();
  }
});

test('prune: the bridge does not start beside a node that prunes', async () => {
  const r = await rig();
  try {
    r.node.pruned = true;
    await assert.rejects(r.restart(), (e: unknown) => (e as Error).message === PRUNED_NODE);
  } finally {
    r.node.pruned = false;
    await r.close().catch(() => undefined);
  }
});

test('prune: a pruned answer for a sent transfer is unclear, never a lost payment', async () => {
  const lines: string[] = [];
  const r = await rig({ log: (l) => lines.push(l) });
  try {
    r.node.fund(r.key.address, FUND);
    const txid = await r.rpc('sendtoaddress', someone(r), 1);
    r.node.mine(1);
    r.node.prunedTxs.add(txid);
    assert.equal(await r.bridge.wallet.resend(), false);
    assert.equal(r.records.payment(txid)!.status, 'sent');
    assert.equal(lines.some((l) => l.includes('PAYMENT NEVER MADE')), false);
  } finally {
    await r.close();
  }
});

test('history: listsinceblock loses no row at a page edge and goes on from where a long answer stops', async () => {
  const r = await rig({ historyPage: 3 });
  try {
    r.node.fund(r.key.address, FUND);
    const all: string[] = [];
    for (let h = 0; h < 4; h++) {
      all.push(await r.rpc('sendtoaddress', someone(r), 1));
      all.push(await r.rpc('sendtoaddress', someone(r), 1));
      r.node.mine(1);
    }
    const seen: string[] = [];
    let since = '';
    for (let i = 0; i < 20; i++) {
      const out = await r.rpc('listsinceblock', since);
      for (const t of out.transactions) if (t.category === 'send') seen.push(t.txid);
      if (out.lastblock === since) break;
      since = out.lastblock;
      if (since === r.node.tip().id) {
        const last = await r.rpc('listsinceblock', since);
        assert.equal(last.transactions.filter((t: { category: string }) => t.category === 'send').length, 0);
        break;
      }
    }
    assert.deepEqual([...new Set(seen)].sort(), [...all].sort());
    assert.equal(seen.length, all.length, 'no row twice');
  } finally {
    await r.close();
  }
});

test('history: listtransactions asks the node for as many rows as it answers and has no size it fails at', async () => {
  const r = await rig({ historyPage: 3 });
  try {
    r.node.fund(r.key.address, FUND);
    const all: string[] = [];
    for (let i = 0; i < 6; i++) {
      all.push(await r.rpc('sendtoaddress', someone(r), 1));
      r.node.mine(1);
    }
    const before = r.node.requests.length;
    const out = await r.rpc('listtransactions', '*', 2);
    const asks = r.node.requests.slice(before).filter((l) => l.includes('/txs'));
    assert.equal(asks.length, 1);
    assert.match(asks[0], /limit=2(?!\d)/);
    assert.deepEqual(out.map((t: { txid: string }) => t.txid), all.slice(-2));
  } finally {
    await r.close();
  }
});

test('history: a block with more transfers of the key than one node page is read in full, a stranger\'s inbound transfers included, and lastblock moves on', async () => {
  const r = await rig({ historyPage: 3 });
  try {
    r.node.fund(r.key.address, FUND);
    const stranger = keyFromMnemonic(newMnemonic());
    r.node.fund(stranger.address, FUND);
    r.node.mine(1);
    const start = (await r.rpc('getbestblockhash')) as string;
    for (let i = 0; i < 3; i++) await r.rpc('sendtoaddress', someone(r), 1);
    // A stranger sends to the bridge's address, into the same block.
    const h = r.node.tip().block.header.height + 1;
    const fee = payoutFee(r.params, stranger, 0);
    const gift = signPayment(r.params, stranger, { height: h, keyKnown: false }, { nonce: 0, to: r.key.address, amount: 2n * COIN, fee });
    assert.equal(r.node.addTx(parseTx(fromHex(toHex(serializeTx(gift, true))))).ok, true);
    r.node.mine(1);
    r.node.mine(1);
    // A pool that follows lastblock gets every row of the full block once, and goes past it.
    let since = start;
    const seen: { category: string; amount: number }[] = [];
    for (let i = 0; i < 10; i++) {
      const out = await r.rpc('listsinceblock', since);
      for (const t of out.transactions) seen.push(t);
      if (out.lastblock === since) break;
      since = out.lastblock;
    }
    assert.equal(since, await r.rpc('getbestblockhash'), 'lastblock reached the tip');
    assert.equal(seen.filter((t) => t.category === 'send').length, 3);
    assert.equal(seen.filter((t) => t.category === 'receive').length, 1);
  } finally {
    await r.close();
  }
});

test('cache: a late unknown-template for an old tip keeps the block of the new tip', async () => {
  const r = await rig();
  const orig = NodeClient.prototype.submitAux;
  let gate: (() => void) | null = null;
  let reached: (() => void) | null = null;
  const atNode = new Promise<void>((res) => (reached = res));
  try {
    const addr = encodeAddress(r.params, keyFromMnemonic(newMnemonic()).address);
    const old = await r.rpc('createauxblock', addr);
    NodeClient.prototype.submitAux = async function (this: NodeClient, ...a: Parameters<typeof orig>) {
      reached!();
      await new Promise<void>((res) => (gate = res));
      return orig.apply(this, a);
    };
    const late = r.rpc('submitauxblock', old.hash, poolProof(r.params, old.hash, r.node.difficulty)).catch((e) => e);
    await atNode;
    NodeClient.prototype.submitAux = orig;
    r.node.mine(1);
    const fresh = await r.rpc('createauxblock', addr);
    gate!();
    const out = await late;
    assert.ok(out instanceof RpcFault && out.code === -8, String(out));
    assert.equal(await r.rpc('submitauxblock', fresh.hash, poolProof(r.params, fresh.hash, r.node.difficulty)), true);
  } finally {
    NodeClient.prototype.submitAux = orig;
    await r.close();
  }
});

test('cache: unknown-template while the tip is still the block\'s parent forgets every block', async () => {
  const r = await rig();
  try {
    const a = encodeAddress(r.params, keyFromMnemonic(newMnemonic()).address);
    const b = encodeAddress(r.params, keyFromMnemonic(newMnemonic()).address);
    const ba = await r.rpc('createauxblock', a);
    const bb = await r.rpc('createauxblock', b);
    // The node dropped its templates, its tip is the same, and the event stream stays open.
    r.node.templates.dropAll();
    await assert.rejects(r.rpc('submitauxblock', ba.hash, poolProof(r.params, ba.hash, r.node.difficulty)), (e: unknown) => e instanceof RpcFault && e.code === -8);
    await assert.rejects(r.rpc('submitauxblock', bb.hash, poolProof(r.params, bb.hash, r.node.difficulty)), (e: unknown) => e instanceof RpcFault && e.code === -8);
  } finally {
    await r.close();
  }
});

test('cache: a block built on a newer tip than the status read is kept under its own parent', async () => {
  const r = await rig();
  const orig = NodeClient.prototype.template;
  try {
    const addr = encodeAddress(r.params, keyFromMnemonic(newMnemonic()).address);
    // The tip moves between the status read and the template.
    let once = true;
    NodeClient.prototype.template = async function (this: NodeClient, ...a: Parameters<typeof orig>) {
      if (once) {
        once = false;
        r.node.mine(1);
      }
      return orig.apply(this, a);
    };
    const b = await r.rpc('createauxblock', addr);
    NodeClient.prototype.template = orig;
    assert.equal(b.previousblockhash, r.node.tip().id);
    assert.equal(await r.rpc('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
  } finally {
    NodeClient.prototype.template = orig;
    await r.close();
  }
});

test('log: a summary line stays short whatever names strangers send, and no raw byte reaches a printed line', async () => {
  const lines: string[] = [];
  const quiet = new StrangerLog((l) => lines.push(l), 3_600_000);
  const p = new HashblockPublisher({ port: 0, allowFrom: ['127.0.0.1', '::ffff:127.0.0.1'], count: (w) => quiet.count(w) });
  const port = await p.start();
  try {
    for (let i = 0; i < 60; i++) {
      const s = connect(port, '127.0.0.1');
      s.on('error', () => undefined);
      await new Promise<void>((res) => s.once('connect', () => res()));
      const name = `X${i}\u0085`.padEnd(250, 'z');
      s.write(Buffer.concat([zmqGreeting(), zmqCommand(name)]));
      await new Promise<void>((res) => {
        const t = setTimeout(res, 200);
        s.once('close', () => {
          clearTimeout(t);
          res();
        });
      });
      s.destroy();
    }
  } finally {
    await p.close();
  }
  quiet.stop();
  assert.equal(lines.length, 1);
  assert.ok(lines[0].length < 200, lines[0]);
  assert.match(lines[0], /60 publisher peers dropped \(expected READY\)/);
  // Kinds of drop are capped.
  const many: string[] = [];
  const q = new StrangerLog((l) => many.push(l), 3_600_000);
  for (let i = 0; i < 100; i++) q.count(`kind ${i}`);
  q.stop();
  assert.equal(many[0].split(', ').length, MAX_KINDS + 1);
  // Every printed line is plain ASCII and bounded.
  assert.equal(printable('a\u0085b\u001bc\u00e9'), 'a?b?c?');
  assert.ok(printable('y'.repeat(5000)).length <= MAX_LINE + 6);
});
