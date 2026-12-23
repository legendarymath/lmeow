import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  COIN,
  blockId,
  serializeBody,
  devSecretKeys,
  encodeAddress,
  fromHex,
  parseHeader,
  serializeCert,
  serializeCheckpoint,
  serializeHeader,
  serializeTx,
  signCert,
  signCheckpoint,
  signTransfer,
  toHex,
} from '../core/index.ts';
import type { Tx } from '../core/index.ts';
import { ChainState } from './chain.ts';
import { startApi } from './api.ts';
import type { ApiServer } from './api.ts';
import { P2P } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, STEP, addr, forgeBlock, grind, mine, regtest, tempDir, testKey } from './testkit.ts';

// End to end tests of the API and P2P layers on the real ChainState, regtest, sqlite in temp folders.
// All nodes share one fake clock so that timestamps stay valid while blocks are mined fast.

async function get(api: ApiServer, path: string) {
  const res = await fetch(`http://127.0.0.1:${api.port}${path}`);
  return { status: res.status, body: (await res.json()) as any };
}

async function post(api: ApiServer, path: string, body: unknown) {
  const res = await fetch(`http://127.0.0.1:${api.port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

interface Node {
  chain: ChainState;
  p2p: P2P;
  dir: string;
  stop(): Promise<void>;
}

const cleanups: (() => void)[] = [];
test.after(() => {
  for (const c of cleanups) c();
});

async function startNode(clock: Clock, connect: number[] = [], dir?: string): Promise<Node> {
  let dataDir = dir;
  if (!dataDir) {
    const t = tempDir();
    cleanups.push(t.remove);
    dataDir = t.dir;
  }
  const chain = ChainState.open({ params: regtest, dataDir, now: clock.now });
  const p2p = new P2P({ chain, port: 0, connect: connect.map((port) => ({ host: '127.0.0.1', port })), retryMs: 100 });
  await p2p.start();
  return {
    chain,
    p2p,
    dir: dataDir,
    stop: async () => {
      await p2p.stop();
      chain.close();
    },
  };
}

const tipHex = (n: Node) => toHex(n.chain.tip().id);
const minerAddr = addr('net-e2e-miner');

test('template and submit round trip mines a block through the HTTP API', async () => {
  const clock = new Clock();
  const t = tempDir();
  const chain = ChainState.open({ params: regtest, dataDir: t.dir, now: clock.now });
  const api = await startApi({ chain, port: 0 });
  try {
    const minerText = encodeAddress(regtest, minerAddr);
    for (let h = 1; h <= 3; h++) {
      clock.t += STEP;
      const tpl = await get(api, `/mining/template?miner=${minerText}`);
      assert.equal(tpl.status, 200);
      assert.equal(tpl.body.height, h);
      const header = grind(regtest, parseHeader(fromHex(tpl.body.headerHex)));
      const sub = await post(api, '/mining/submit', { templateId: tpl.body.templateId, headerHex: toHex(serializeHeader(header)) });
      assert.equal(sub.status, 200, JSON.stringify(sub.body));
      assert.equal(sub.body.accepted, true);
    }
    const s = await get(api, '/status');
    assert.equal(s.body.height, 3);
    const acct = await get(api, `/account/${minerText}`);
    assert.ok(BigInt(acct.body.balance) > 2n * COIN);

    const key = testKey('net-e2e-miner');
    const tx = signTransfer(regtest, key, { nonce: 0, to: addr('someone'), amount: COIN, fee: COIN / 10n });
    const sent = await post(api, '/tx', { hex: toHex(serializeTx(tx)) });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal((await get(api, `/tx/${sent.body.txid}`)).body.mempool, true);
    assert.equal((await get(api, `/account/${minerText}`)).body.pendingNonce, 1);
    const dup = signTransfer(regtest, key, { nonce: 0, to: addr('someone'), amount: 1000n * COIN, fee: COIN / 10n });
    const rej = await post(api, '/tx', { hex: toHex(serializeTx(dup)) });
    assert.equal(rej.status, 400);
    assert.equal(typeof rej.body.code, 'string');

    clock.t += STEP;
    const tpl = await get(api, `/mining/template?miner=${minerText}`);
    assert.equal(tpl.body.txCount, 1);
    const header = grind(regtest, parseHeader(fromHex(tpl.body.headerHex)));
    const sub = await post(api, '/mining/submit', { templateId: tpl.body.templateId, headerHex: toHex(serializeHeader(header)) });
    assert.equal(sub.body.accepted, true);
    const mined = await get(api, `/tx/${sent.body.txid}`);
    assert.equal(mined.body.height, 4);
    const hist = await get(api, `/address/${minerText}/txs`);
    assert.equal(hist.body.txs[0].txid, sent.body.txid);
    const blk = await get(api, `/block/${sub.body.blockId}?full=1`);
    assert.deepEqual(blk.body.txIds, [sent.body.txid]);
  } finally {
    await api.close();
    chain.close();
    t.remove();
  }
});

test('two real nodes: sync 30 blocks, then relay a block and a transaction', async () => {
  const clock = new Clock();
  const a = await startNode(clock);
  mine(a.chain, clock, minerAddr, 30);
  const b = await startNode(clock, [a.p2p.port]);
  try {
    await waitFor(() => b.chain.tip().height === 30, 10_000, 'initial sync');
    assert.equal(tipHex(b), tipHex(a));
    await waitFor(() => !b.p2p.syncing(), 2000, 'sync to finish');

    mine(a.chain, clock, minerAddr, 1);
    await waitFor(() => tipHex(b) === tipHex(a), 2000, 'block A to B');

    const tx = signTransfer(regtest, testKey('net-e2e-miner'), { nonce: 0, to: addr('cat'), amount: COIN, fee: COIN / 10n });
    assert.equal(b.chain.addTx(tx).status, 'accepted');
    await waitFor(() => a.chain.mempool().length === 1, 2000, 'tx B to A');
  } finally {
    await b.stop();
    await a.stop();
  }
});

test('three real nodes in a line: a block and a checkpoint from A reach C', async () => {
  const clock = new Clock();
  const a = await startNode(clock);
  const b = await startNode(clock, [a.p2p.port]);
  const c = await startNode(clock, [b.p2p.port]);
  const api = await startApi({ chain: a.chain, net: a.p2p, port: 0 });
  try {
    await waitFor(() => b.p2p.peers().length === 2 && c.p2p.peers().length === 1, 2000, 'links');
    mine(a.chain, clock, minerAddr, 12);
    await waitFor(() => tipHex(c) === tipHex(a), 5000, 'blocks A to C');

    const keys = devSecretKeys(regtest);
    const cert = signCert(regtest, keys.master.secretKey, 1, keys.checkpoint.publicKey, 0);
    const cp = signCheckpoint(regtest, keys.checkpoint.secretKey, 1, 10, blockId(a.chain.blockAt(10)!.header));
    const rc = await post(api, '/checkpoint-cert', { hex: toHex(serializeCert(cert)) });
    assert.equal(rc.status, 200, JSON.stringify(rc.body));
    const rp = await post(api, '/checkpoint', { hex: toHex(serializeCheckpoint(cp)) });
    assert.equal(rp.status, 200, JSON.stringify(rp.body));
    await waitFor(() => c.chain.latestCheckpoint()?.height === 10, 3000, 'checkpoint A to C');
    assert.equal(toHex(c.chain.latestCheckpoint()!.blockId), toHex(cp.blockId));
    assert.equal(a.p2p.peers().length, 1);
  } finally {
    await api.close();
    await c.stop();
    await b.stop();
    await a.stop();
  }
});

test('a real node offline while others mined 20 blocks catches up after restarting', async () => {
  const clock = new Clock();
  const a = await startNode(clock);
  const b = await startNode(clock, [a.p2p.port]);
  let c = await startNode(clock, [a.p2p.port]);
  try {
    mine(a.chain, clock, minerAddr, 5);
    await waitFor(() => tipHex(c) === tipHex(a) && tipHex(b) === tipHex(a), 3000, 'start');
    const cDir = c.dir;
    await c.stop();

    for (let i = 0; i < 20; i++) {
      const [miner, other] = i % 2 ? [a, b] : [b, a];
      mine(miner.chain, clock, minerAddr, 1, i % 2);
      await waitFor(() => tipHex(other) === tipHex(miner), 2000, `relay of block ${i}`);
    }
    assert.equal(a.chain.tip().height, 25);

    c = await startNode(clock, [b.p2p.port], cDir);
    assert.equal(c.chain.tip().height, 5);
    await waitFor(() => tipHex(c) === tipHex(a), 5000, 'C catches up');
  } finally {
    await c.stop();
    await b.stop();
    await a.stop();
  }
});

test('--clear-alarm clears a stored alarm and exits', async () => {
  const t = tempDir();
  try {
    const chain = ChainState.open({ params: regtest, dataDir: t.dir });
    const keys = devSecretKeys(regtest);
    chain.addCert(signCert(regtest, keys.master.secretKey, 1, keys.checkpoint.publicKey, 0));
    chain.addCheckpoint(signCheckpoint(regtest, keys.checkpoint.secretKey, 1, 10, new Uint8Array(32).fill(1)));
    chain.addCheckpoint(signCheckpoint(regtest, keys.checkpoint.secretKey, 1, 10, new Uint8Array(32).fill(2)));
    assert.notEqual(chain.alarm(), null);
    chain.close();

    const out = execFileSync(process.execPath, ['src/node/main.ts', '--network', 'regtest', '--data', t.dir, '--clear-alarm'], {
      encoding: 'utf8',
    });
    assert.match(out, /^Cleared the alarm at height 10 in .*checked which history is the right one\.\n$/);

    const reopened = ChainState.open({ params: regtest, dataDir: t.dir });
    assert.equal(reopened.alarm(), null);
    assert.equal(reopened.alarmHeight(), null);
    reopened.close();
  } finally {
    t.remove();
  }
});

test('a block of nearly 4,000,000 bytes is accepted, relayed over P2P and synced by a fresh node, one byte over is refused', async () => {
  const clock = new Clock();
  const a = await startNode(clock);
  const b = await startNode(clock, [a.p2p.port]);
  let c: Node | undefined;
  try {
    const alice = testKey('net-e2e-big');
    const aliceAddr = alice.address;
    mine(a.chain, clock, aliceAddr, 20);
    await waitFor(() => tipHex(b) === tipHex(a), 10_000, 'B follows A');

    // Type 0 with an 80 byte memo is 5,435 bytes, the fewest signatures per byte. 735 of them fit.
    const txs: Tx[] = [];
    for (let n = 0; n < 735; n++) {
      txs.push(signTransfer(regtest, alice, { nonce: n, to: addr('cat'), amount: 1n, fee: 0n, memo: new Uint8Array(80) }));
    }
    const headers = a.chain.blocksFrom(0, 21).map((x) => x.header);
    clock.t += STEP;
    const big = forgeBlock(regtest, headers, minerAddr, txs, clock.t);
    assert.equal(serializeBody(big.txs).length, 3_994_729);
    const r = a.chain.acceptBlock(big);
    assert.equal(r.status === 'accepted' && r.newTip, true);
    await waitFor(() => tipHex(b) === tipHex(a), 20_000, 'big block A to B');
    assert.equal(b.chain.account(addr('cat')).balance, 735n);

    c = await startNode(clock, [a.p2p.port]);
    await waitFor(() => tipHex(c!) === tipHex(a), 20_000, 'fresh C syncs the big block');

    // The same shape as core's own size test: 1,175 type 2 with tuned memos is
    // exactly 4,000,000 bytes with a 31 byte memo in one, and 32 bytes makes 4,000,001.
    const filler: Tx[] = Array.from({ length: 1175 }, (_, i) => ({
      version: 1 as const,
      type: 2 as const,
      nonce: 735 + i,
      from: aliceAddr,
      to: addr('cat'),
      amount: 1n,
      fee: 0n,
      memo: new Uint8Array(i < 18 ? 80 : i === 18 ? 32 : 0),
      signature: new Uint8Array(3309),
    }));
    clock.t += STEP;
    const over = forgeBlock(regtest, [...headers, big.header], minerAddr, filler, clock.t);
    assert.equal(serializeBody(over.txs).length, 4_000_001);
    const refused = a.chain.acceptBlock(over);
    assert.equal(refused.status === 'rejected' && refused.code, 'body-too-large');
  } finally {
    if (c) await c.stop();
    await b.stop();
    await a.stop();
  }
});
