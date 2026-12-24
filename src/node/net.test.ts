import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import { get as httpGet } from 'node:http';
import type { ClientRequest } from 'node:http';
import {
  devSecretKeys,
  encodeAddress,
  genesisId,
  walletKeyFromSeed,
  blockId,
  serializeBlock,
  serializeCert,
  serializeCheckpoint,
  serializeTx,
  signCert,
  signCheckpoint,
  signTransfer,
  toHex,
  COIN,
} from '../core/index.ts';
import { startApi } from './api.ts';
import type { ApiServer } from './api.ts';
import { MAX_LINE_CHARS, P2P } from './p2p.ts';
import { FakeChain, waitFor } from './net_testkit.ts';

async function get(api: ApiServer, path: string) {
  const res = await fetch(`http://127.0.0.1:${api.port}${path}`);
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}

async function post(api: ApiServer, path: string, body: unknown) {
  const res = await fetch(`http://127.0.0.1:${api.port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

function assertError(r: { status: number; body: any }, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body));
  assert.equal(r.body.code, code);
  assert.equal(typeof r.body.error, 'string');
}

const params = new FakeChain().params;
const sender = walletKeyFromSeed(new Uint8Array(32).fill(7));
const recipient = walletKeyFromSeed(new Uint8Array(32).fill(8)).address;
const recipientText = encodeAddress(params, recipient);

function makeTx(nonce: number) {
  return signTransfer(params, sender, { nonce, to: recipient, amount: 5n * COIN, fee: COIN / 10n });
}

function makeCheckpoint(height: number, blockId: Uint8Array) {
  const keys = devSecretKeys(params);
  const cert = signCert(params, keys.master.secretKey, 1, keys.checkpoint.publicKey, 0);
  const cp = signCheckpoint(params, keys.checkpoint.secretKey, 1, height, blockId);
  return { cert, cp };
}

test('every API route returns its documented shape', async () => {
  const chain = new FakeChain();
  chain.mine(3);
  const api = await startApi({ chain, port: 0 });
  try {
    const s = await get(api, '/status');
    assert.equal(s.status, 200);
    assert.equal(s.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(Object.keys(s.body).sort(), [
      'alarm', 'alarmHeight', 'auxSwitchHeight', 'backupSwitchHeight', 'chainWork', 'difficulty', 'genesisId', 'hashrateEstimate', 'height',
      'lastCheckpoint', 'lowestBlock', 'mempoolSize', 'minFeePerByte', 'network', 'peers', 'pruned', 'supply', 'syncing', 'tipId',
    ]);
    assert.equal(s.body.network, 'regtest');
    assert.equal(s.body.backupSwitchHeight, null);
    assert.equal(s.body.auxSwitchHeight, null);
    assert.equal(s.body.genesisId, toHex(genesisId(params)));
    assert.equal(s.body.genesisId, toHex(blockId(chain.blockAt(0)!.header)));
    assert.equal(s.body.height, 3);
    assert.match(s.body.tipId, /^[0-9a-f]{64}$/);
    assert.equal(typeof s.body.supply.max, 'string');

    const b = await get(api, '/block/2');
    assert.equal(b.status, 200);
    assert.equal(b.body.height, 2);
    assert.deepEqual(b.body.txIds, []);
    assert.equal(b.body.size, 176);
    assert.equal(b.body.confirmations, 2);
    const byId = await get(api, `/block/${b.body.id}?full=1`);
    assert.equal(byId.body.id, b.body.id);
    assert.deepEqual(byId.body.txs, []);
    assertError(await get(api, '/block/999'), 404, 'not-found');
    assertError(await get(api, `/block/${'ab'.repeat(32)}`), 404, 'not-found');
    assertError(await get(api, '/block/xyz'), 400, 'bad-id');

    const tx = makeTx(0);
    const sent = await post(api, '/tx', { hex: toHex(serializeTx(tx)) });
    assert.equal(sent.status, 200);
    assert.match(sent.body.txid, /^[0-9a-f]{64}$/);
    const inPool = await get(api, `/tx/${sent.body.txid}`);
    assert.equal(inPool.body.mempool, true);
    assert.equal(inPool.body.height, null);
    assert.equal(inPool.body.tx.to, recipientText);
    assert.equal(inPool.body.tx.amount, (5n * COIN).toString());
    assertError(await get(api, `/tx/${'00'.repeat(32)}`), 404, 'not-found');
    assertError(await post(api, '/tx', { hex: 'abcd' }), 400, 'bad-tx');
    assertError(await post(api, '/tx', { hex: 'zz' }), 400, 'bad-hex');
    assertError(await post(api, '/tx', 'not json'), 400, 'bad-json');
    assertError(await post(api, '/tx', {}), 400, 'bad-request');

    chain.mine(1);
    const mined = await get(api, `/tx/${sent.body.txid}`);
    assert.equal(mined.body.mempool, false);
    assert.equal(mined.body.height, 4);
    assert.equal(mined.body.confirmations, 1);
    const full = await get(api, '/block/4?full=1');
    assert.deepEqual(full.body.txIds, [sent.body.txid]);
    assert.equal(full.body.txs[0].id, sent.body.txid);

    const acct = await get(api, `/account/${recipientText}`);
    assert.deepEqual(acct.body, { address: recipientText, balance: '0', nonce: 0, pendingNonce: 0, keyKnown: false });
    assertError(await get(api, '/account/notanaddress'), 400, 'bad-address');
    assertError(await get(api, `/account/${encodeAddress({ ...params, addressPrefix: 'lmeow' }, recipient)}`), 400, 'bad-address');

    const hist = await get(api, `/address/${recipientText}/txs?limit=10`);
    assert.equal(hist.status, 200);
    assert.equal(hist.body.txs[0].txid, sent.body.txid);
    assert.equal(hist.body.txs[0].height, 4);
    assertError(await get(api, `/address/${recipientText}/txs?limit=0`), 400, 'bad-request');
    assertError(await get(api, '/address/bad/txs'), 400, 'bad-address');

    const tpl = await get(api, `/mining/template?miner=${recipientText}`);
    assert.equal(tpl.status, 200);
    assert.deepEqual(Object.keys(tpl.body).sort(), [
      'difficulty', 'difficultyUntil', 'headerHex', 'height', 'pow', 'reward', 'target', 'templateId', 'txCount', 'version',
    ]);
    assert.equal(tpl.body.headerHex.length, 344);
    assert.equal(tpl.body.pow, 'sha3');
    assertError(await get(api, '/mining/template'), 400, 'bad-address');
    assertError(await get(api, `/mining/template?miner=${recipientText}&extra=abcd`), 400, 'bad-extra');
    assertError(await post(api, '/mining/submit', { templateId: 'x', headerHex: 'abcd' }), 400, 'bad-header');

    assertError(await get(api, '/checkpoints/latest'), 404, 'not-found');
    assertError(await get(api, '/checkpoint-cert'), 404, 'not-found');
    const { cert, cp } = makeCheckpoint(2, Buffer.from(b.body.id, 'hex'));
    const pc = await post(api, '/checkpoint-cert', { hex: toHex(serializeCert(cert)) });
    assert.deepEqual(pc.body, { result: 'accepted' });
    const gc = await get(api, '/checkpoint-cert');
    assert.equal(gc.body.serial, 1);
    assert.equal(gc.body.hex, toHex(serializeCert(cert)));
    const pp = await post(api, '/checkpoint', { hex: toHex(serializeCheckpoint(cp)) });
    assert.deepEqual(pp.body, { result: 'accepted' });
    const lc = await get(api, '/checkpoints/latest');
    assert.deepEqual(lc.body, { height: 2, blockId: b.body.id, keySerial: 1, hex: toHex(serializeCheckpoint(cp)) });
    assertError(await post(api, '/checkpoint', { hex: '00' }), 400, 'bad-checkpoint');
    assertError(await post(api, '/checkpoint-cert', { hex: '00' }), 400, 'bad-cert');

    const peers = await get(api, '/peers');
    assert.deepEqual(peers.body, { peers: [], known: [], banned: [] });
    assertError(await post(api, '/peers', { host: '127.0.0.1', port: 1 }), 503, 'p2p-disabled');
    assertError(await post(api, '/peers', { host: '127.0.0.1', port: 'x' }), 400, 'bad-request');

    assertError(await get(api, '/nothing'), 404, 'not-found');
    assertError(await post(api, '/status', {}), 405, 'bad-method');
    const pre = await fetch(`http://127.0.0.1:${api.port}/tx`, { method: 'OPTIONS' });
    assert.equal(pre.status, 204);
    assert.match(pre.headers.get('access-control-allow-methods') ?? '', /POST/);
  } finally {
    await api.close();
  }
});

test('GET /events streams block events and cleans up on disconnect', async () => {
  const chain = new FakeChain();
  const api = await startApi({ chain, port: 0 });
  try {
    const ctrl = new AbortController();
    const res = await fetch(`http://127.0.0.1:${api.port}/events`, { signal: ctrl.signal });
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const reader = res.body!.getReader();
    await reader.read();
    assert.equal(chain.listenerCount('block'), 1);
    chain.mine(1);
    let text = '';
    while (!text.includes('event: block')) text += new TextDecoder().decode((await reader.read()).value);
    const data = JSON.parse(text.split('data: ')[1].split('\n')[0]);
    assert.equal(data.height, 1);
    assert.match(data.id, /^[0-9a-f]{64}$/);
    ctrl.abort();
    await waitFor(() => chain.listenerCount('block') === 0, 2000, 'listener cleanup');
  } finally {
    await api.close();
  }
});

test('template and submit round trip on the fake chain', async () => {
  const chain = new FakeChain();
  const api = await startApi({ chain, port: 0 });
  try {
    const extra = 'ee'.repeat(32);
    const tpl = await get(api, `/mining/template?miner=${recipientText}&extra=${extra}`);
    assert.equal(tpl.body.height, 1);
    const sub = await post(api, '/mining/submit', { templateId: tpl.body.templateId, headerHex: tpl.body.headerHex });
    assert.equal(sub.status, 200);
    assert.equal(sub.body.accepted, true);
    assert.equal((await get(api, '/status')).body.tipId, sub.body.blockId);
    const again = await post(api, '/mining/submit', { templateId: tpl.body.templateId, headerHex: tpl.body.headerHex });
    assert.equal(again.body.accepted, false);
    assert.equal(again.body.code, 'duplicate');
  } finally {
    await api.close();
  }
});

interface Node {
  chain: FakeChain;
  p2p: P2P;
}

async function startNode(connect: number[] = [], chain = new FakeChain()): Promise<Node> {
  const p2p = new P2P({
    chain,
    port: 0,
    connect: connect.map((port) => ({ host: '127.0.0.1', port })),
    retryMs: 100,
  });
  await p2p.start();
  return { chain, p2p };
}

const tipHex = (n: Node) => toHex(n.chain.tip().id);

test('two nodes: sync 30 blocks, then relay a new block and a new transaction', async () => {
  const a = await startNode();
  a.chain.mine(30);
  const b = await startNode([a.p2p.port]);
  try {
    await waitFor(() => b.chain.tip().height === 30, 3000, 'initial sync');
    assert.equal(tipHex(b), tipHex(a));
    await waitFor(() => !b.p2p.syncing(), 2000, 'sync to finish');

    a.chain.mine(1);
    await waitFor(() => tipHex(b) === tipHex(a), 2000, 'block relay A to B');

    const tx = makeTx(0);
    b.chain.addTx(tx);
    await waitFor(() => a.chain.mempool().length === 1, 2000, 'tx relay B to A');

    b.chain.mine(1);
    await waitFor(() => tipHex(a) === tipHex(b), 2000, 'block relay B to A');
    assert.equal(a.chain.mempool().length, 0);
  } finally {
    await b.p2p.stop();
    await a.p2p.stop();
  }
});

test('three nodes in a line: block and checkpoint from A reach C', async () => {
  const a = await startNode();
  const b = await startNode([a.p2p.port]);
  const c = await startNode([b.p2p.port]);
  try {
    await waitFor(() => a.p2p.peers().length === 1 && c.p2p.peers().length === 1 && b.p2p.peers().length === 2, 2000, 'links');
    a.chain.mine(1);
    await waitFor(() => tipHex(c) === tipHex(a), 2000, 'block A to C');

    const api = await startApi({ chain: a.chain, net: a.p2p, port: 0 });
    try {
      const { cert, cp } = makeCheckpoint(1, a.chain.tip().id);
      assert.equal((await post(api, '/checkpoint-cert', { hex: toHex(serializeCert(cert)) })).status, 200);
      assert.equal((await post(api, '/checkpoint', { hex: toHex(serializeCheckpoint(cp)) })).status, 200);
      await waitFor(() => c.chain.latestCheckpoint()?.height === 1, 2000, 'checkpoint A to C');
      assert.ok(c.chain.currentCert());
      assert.equal(a.p2p.peers().length, 1);
    } finally {
      await api.close();
    }
  } finally {
    await c.p2p.stop();
    await b.p2p.stop();
    await a.p2p.stop();
  }
});

function rawPeer(port: number) {
  const sock = tcpConnect({ host: '127.0.0.1', port });
  const closed = new Promise<void>((resolve) => sock.on('close', () => resolve()));
  sock.on('error', () => {});
  sock.resume();
  return { sock, closed };
}

test('wrong magic and oversize lines drop the peer without crashing the node', async () => {
  const a = await startNode();
  const api = await startApi({ chain: a.chain, net: a.p2p, port: 0 });
  try {
    const bad = rawPeer(a.p2p.port);
    bad.sock.write(JSON.stringify({ type: 'hello', magic: 'LMEOW-MAIN-1', version: 1, height: 0, tipId: '00', listenPort: 0 }) + '\n');
    await bad.closed;
    assert.equal(a.p2p.peers().length, 0);

    const big = rawPeer(a.p2p.port);
    const chunk = 'x'.repeat(1024 * 1024);
    for (let i = 0; i <= MAX_LINE_CHARS / chunk.length && !big.sock.destroyed; i++) big.sock.write(chunk);
    await big.closed;

    const early = rawPeer(a.p2p.port);
    early.sock.write(JSON.stringify({ type: 'getblocks', fromHeight: 0, count: 1 }) + '\n');
    await early.closed;

    const s = await get(api, '/status');
    assert.equal(s.status, 200);
    assert.equal(s.body.peers, 0);

    const b = await startNode([a.p2p.port]);
    await waitFor(() => a.p2p.peers().length === 1, 2000, 'honest peer after bad ones');
    await b.p2p.stop();
  } finally {
    await api.close();
    await a.p2p.stop();
  }
});

test('a peer that sends an invalid block is dropped', async () => {
  const a = await startNode();
  const evil = new FakeChain();
  const b = await startNode([a.p2p.port], evil);
  try {
    await waitFor(() => a.p2p.peers().length === 1, 2000, 'link');
    const [block] = evil.mine(1);
    block.header.version = 2;
    await waitFor(() => a.p2p.peers().length === 0, 2000, 'drop after invalid block');
  } finally {
    await b.p2p.stop();
    await a.p2p.stop();
  }
});

test('a node offline while others mined 20 blocks catches up after reconnecting', async () => {
  const a = await startNode();
  const b = await startNode([a.p2p.port]);
  const c = await startNode([a.p2p.port]);
  try {
    a.chain.mine(5);
    await waitFor(() => c.chain.tip().height === 5 && b.chain.tip().height === 5, 2000, 'start');
    await c.p2p.stop();
    for (let i = 0; i < 20; i++) {
      const [miner, other] = i % 2 ? [a, b] : [b, a];
      miner.chain.mine(1);
      await waitFor(() => tipHex(other) === tipHex(miner), 2000, `relay of block ${i}`);
    }
    assert.equal(a.chain.tip().height, 25);
    const c2 = await startNode([b.p2p.port], c.chain);
    try {
      await waitFor(() => tipHex(c2) === tipHex(a), 3000, 'C catches up');
    } finally {
      await c2.p2p.stop();
    }
  } finally {
    await b.p2p.stop();
    await a.p2p.stop();
  }
});

test('a node on a shorter fork walks back to the common block and takes the longer chain', async () => {
  const a = await startNode();
  a.chain.mine(10);
  const forked = new FakeChain();
  for (const blk of a.chain.blocksFrom(1, 5)) forked.acceptBlock(blk);
  forked.mine(3);
  a.chain.mine(10);
  const b = await startNode([a.p2p.port], forked);
  try {
    await waitFor(() => tipHex(b) === tipHex(a), 3000, 'fork resolved');
    assert.equal(b.chain.tip().height, 20);
  } finally {
    await b.p2p.stop();
    await a.p2p.stop();
  }
});

test('a peer that never answers getblocks is dropped and sync moves to an honest peer', async () => {
  const x = await startNode();
  const honest = await startNode();
  honest.chain.mine(10);
  const silent = rawPeer(x.p2p.port);
  try {
    silent.sock.write(JSON.stringify({
      type: 'hello', magic: params.magic, version: 1, height: 100, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'silent',
    }) + '\n');
    await waitFor(() => x.p2p.syncing(), 2000, 'sync with the silent peer');
    x.p2p.connect('127.0.0.1', honest.p2p.port);
    await waitFor(() => x.p2p.peers().length === 2, 2000, 'honest peer connected');
    assert.equal(x.chain.tip().height, 0);
    const started = Date.now();
    await silent.closed;
    assert.ok(Date.now() - started < 6000);
    await waitFor(() => tipHex(x) === tipHex(honest), 3000, 'sync from the honest peer');
  } finally {
    silent.sock.destroy();
    await honest.p2p.stop();
    await x.p2p.stop();
  }
});

test('POST /peers is refused for web pages and allowed for command line clients', async () => {
  const a = await startNode();
  const b = await startNode();
  const api = await startApi({ chain: a.chain, net: a.p2p, port: 0 });
  try {
    const url = `http://127.0.0.1:${api.port}/peers`;
    const body = JSON.stringify({ host: '127.0.0.1', port: b.p2p.port });
    const fromPage = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body,
    });
    assertError({ status: fromPage.status, body: await fromPage.json() }, 403, 'forbidden');
    const pre = await fetch(url, { method: 'OPTIONS', headers: { origin: 'http://evil.example' } });
    assert.equal(pre.headers.get('access-control-allow-methods'), 'GET');
    const preTx = await fetch(`http://127.0.0.1:${api.port}/tx`, { method: 'OPTIONS' });
    assert.equal(preTx.headers.get('access-control-allow-methods'), 'GET, POST');
    assert.equal(a.p2p.peers().length, 0);

    const fromCli = await post(api, '/peers', { host: '127.0.0.1', port: b.p2p.port });
    assert.equal(fromCli.status, 202);
    await waitFor(() => a.p2p.peers().length === 1, 2000, 'peer added from the command line');
  } finally {
    await api.close();
    await b.p2p.stop();
    await a.p2p.stop();
  }
});

test('a checkpoint answered with alarm is reported, not relayed, and its sender is kept', async () => {
  const a = await startNode();
  const b = await startNode([a.p2p.port]);
  const api = await startApi({ chain: a.chain, net: a.p2p, port: 0 });
  try {
    await waitFor(() => a.p2p.peers().length === 1 && b.p2p.peers().length === 1, 2000, 'link');
    a.chain.addCheckpoint = () => 'alarm';
    let seenByB = 0;
    b.chain.addCheckpoint = () => {
      seenByB++;
      return 'alarm';
    };
    const { cp } = makeCheckpoint(1, new Uint8Array(32).fill(1));
    const r = await post(api, '/checkpoint', { hex: toHex(serializeCheckpoint(cp)) });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { result: 'alarm' });

    const raw = rawPeer(a.p2p.port);
    raw.sock.write(JSON.stringify({ type: 'hello', magic: params.magic, version: 1, height: 0, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'raw' }) + '\n');
    await waitFor(() => a.p2p.peers().length === 2, 2000, 'raw peer ready');
    raw.sock.write(JSON.stringify({ type: 'checkpoint', hex: toHex(serializeCheckpoint(cp)) }) + '\n');
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(a.p2p.peers().length, 2);
    assert.equal(seenByB, 0);
    raw.sock.destroy();
  } finally {
    await api.close();
    await b.p2p.stop();
    await a.p2p.stop();
  }
});

test('a sync peer that answers every getblocks with block 1 is dropped and sync moves on', async () => {
  const x = await startNode();
  const honest = await startNode();
  honest.chain.mine(10);
  const [block1] = new FakeChain().mine(1);
  const liar = rawPeer(x.p2p.port);
  let buf = '';
  liar.sock.on('data', (d: Buffer) => {
    buf += d.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (m.type === 'getblocks') liar.sock.write(JSON.stringify({ type: 'blocks', blocks: [toHex(serializeBlock(block1))] }) + '\n');
    }
  });
  try {
    liar.sock.write(JSON.stringify({
      type: 'hello', magic: params.magic, version: 1, height: 1_000_000, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'liar',
    }) + '\n');
    await liar.closed;
    assert.equal(x.chain.tip().height, 1);
    x.p2p.connect('127.0.0.1', honest.p2p.port);
    await waitFor(() => tipHex(x) === tipHex(honest), 3000, 'sync from the honest peer');
    await waitFor(() => !x.p2p.syncing(), 2000, 'sync finished');
  } finally {
    liar.sock.destroy();
    await honest.p2p.stop();
    await x.p2p.stop();
  }
});

// Stores every block but never moves its tip, like a node whose rewrite limit refuses the peer's branch.
class RefusingChain extends FakeChain {
  private extra = new Set<string>();
  override hasBlock(id: Uint8Array): boolean {
    return super.hasBlock(id) || this.extra.has(toHex(id));
  }
  override acceptBlock(block: Parameters<FakeChain['acceptBlock']>[0]) {
    if (block.header.height === 0) return super.acceptBlock(block);
    this.extra.add(toHex(blockId(block.header)));
    return { status: 'accepted' as const, height: block.header.height, newTip: false, reorgDepth: 0 };
  }
}

test('no new sync with a peer whose chain was refused until it announces a new block', async () => {
  const a = await startNode();
  a.chain.mine(12);
  const lines: string[] = [];
  const chain = new RefusingChain();
  const b = new P2P({ chain, port: 0, connect: [{ host: '127.0.0.1', port: a.p2p.port }], retryMs: 100, log: (l) => lines.push(l) });
  await b.start();
  try {
    await waitFor(() => lines.some((l) => l.startsWith('sync-refused')), 3000, 'refusal');
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(lines.filter((l) => l.startsWith('sync-start')).length, 1);
    assert.equal(b.syncing(), false);
    assert.equal(b.peers().length, 1);
  } finally {
    await b.stop();
    await a.p2p.stop();
  }
});

test('GET /events serves at most 64 streams, at most 4 to one address, and answers 503 beyond that', async () => {
  const chain = new FakeChain();
  const api = await startApi({ chain, port: 0 });
  const open: ClientRequest[] = [];
  // Round 7 (H3): the cap per address is 4, so the 64 come from 16 loopback addresses.
  const openStream = (from = '127.0.0.1') =>
    new Promise<number>((resolve, reject) => {
      const req = httpGet({ host: '127.0.0.1', port: api.port, path: '/events', agent: false, localAddress: from }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      open.push(req);
    });
  try {
    for (let a = 0; a < 16; a++) for (let i = 0; i < 4; i++) assert.equal(await openStream(`127.0.0.${a + 1}`), 200);
    assert.equal(await openStream('127.0.0.17'), 503);
    await waitFor(() => chain.listenerCount('block') === 64, 2000, '64 listeners');
  } finally {
    for (const req of open) req.destroy();
    await waitFor(() => chain.listenerCount('block') === 0, 2000, 'listener cleanup');
    await api.close();
  }
});

test('a peer that claims more height and answers getblocks with nothing is not asked again and again', async () => {
  const x = await startNode();
  const honest = await startNode();
  honest.chain.mine(10);
  const empty = rawPeer(x.p2p.port);
  let asked = 0;
  let buf = '';
  empty.sock.on('data', (d: Buffer) => {
    buf += d.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (m.type === 'getblocks') {
        asked++;
        empty.sock.write(JSON.stringify({ type: 'blocks', blocks: [] }) + '\n');
      }
    }
  });
  try {
    empty.sock.write(JSON.stringify({
      type: 'hello', magic: params.magic, version: 1, height: 100, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'empty',
    }) + '\n');
    await waitFor(() => asked >= 1, 2000, 'first getblocks');
    x.p2p.connect('127.0.0.1', honest.p2p.port);
    await waitFor(() => tipHex(x) === tipHex(honest), 3000, 'sync from the honest peer');
    await new Promise((r) => setTimeout(r, 3000));
    assert.ok(asked <= 3, `asked ${asked} times`);
    assert.equal(x.p2p.syncing(), false);
  } finally {
    empty.sock.destroy();
    await honest.p2p.stop();
    await x.p2p.stop();
  }
});
