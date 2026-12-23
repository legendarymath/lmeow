import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  COIN,
  blockId,
  devSecretKeys,
  encodeAddress,
  signCert,
  signCheckpoint,
  signKnownKeyTransfer,
  signReserveRelease,
  signTransfer,
  toHex,
  txId,
} from '../core/index.ts';
import type { Block } from '../core/index.ts';
import { ChainState } from './chain.ts';
import { Store } from './store.ts';
import { startApi } from './api.ts';
import { P2P } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, feed, mine, mineOne, openChain, regtest, tempDir, testKey } from './testkit.ts';

const FEE = COIN / 10n;
const dev = devSecretKeys(regtest);

function openPruned(clock: Clock, keep: number, dataDir = ':memory:'): ChainState {
  return ChainState.open({ params: regtest, dataDir, now: clock.now, pruneKeep: keep });
}

function db(chain: ChainState) {
  return (chain as unknown as { store: Store }).store.db;
}

// Everything a pruned node must keep exactly as an archive node does.
function kept(chain: ChainState): string {
  const q = (sql: string) => db(chain).prepare(sql).all();
  return JSON.stringify({
    accounts: q('SELECT hex(addr) a, balance b, nonce n FROM accounts ORDER BY addr'),
    pubkeys: q('SELECT hex(addr) a, hex(pubkey) k FROM pubkeys ORDER BY addr'),
    burns: q('SELECT hex(id) i FROM burns ORDER BY id'),
    meta: q("SELECT k, v FROM meta WHERE k IN ('released', 'alarm') ORDER BY k"),
    best: q('SELECT height h, hex(id) i FROM best ORDER BY height'),
    headers: q('SELECT hex(id) i, hex(header) h FROM blocks ORDER BY id'),
    checkpoints: q('SELECT height h, hex(raw) r FROM checkpoints ORDER BY height'),
    certs: q('SELECT serial s, hex(raw) r FROM certs ORDER BY serial'),
  });
}

function count(chain: ChainState, sql: string): number {
  return Number((db(chain).prepare(sql).get() as { n: number }).n);
}

// A 40 block chain with transfers of all three types and a checkpoint, on an archive node.
function busyChain(clock: Clock) {
  const archive = openChain(clock);
  const alice = testKey('alice');
  const aliceAddr = alice.address;
  mine(archive, clock, aliceAddr, 20);
  const txs = [
    signTransfer(regtest, alice, { nonce: 0, to: addr('carol'), amount: COIN, fee: FEE }),
    signKnownKeyTransfer(regtest, alice, { nonce: 1, to: addr('carol'), amount: COIN, fee: FEE }),
    signReserveRelease(regtest, dev.reserve, { nonce: 0, to: addr('carol'), amount: 50n * 1000n, burnId: randomBytes(64), burnTickets: 1000n }),
  ];
  for (const tx of txs) assert.equal(archive.addTx(tx).status, 'accepted');
  mineOne(archive, clock, addr('pool'));
  const late = signKnownKeyTransfer(regtest, alice, { nonce: 2, to: addr('carol'), amount: COIN, fee: FEE });
  mine(archive, clock, addr('pool'), 15);
  archive.addTx(late);
  mine(archive, clock, addr('pool'), 4);
  archive.addCert(signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0));
  archive.addCheckpoint(signCheckpoint(regtest, dev.checkpoint.secretKey, 1, 30, blockId(archive.headerAt(30)!)));
  return { archive, early: txs, late, aliceAddr, blocks: archive.blocksFrom(1, archive.tip().height) };
}

test('a pruned node drops old transactions, keeps new ones, and keeps state identical to an archive node', () => {
  const clock = new Clock();
  const { archive, early, late, blocks } = busyChain(clock);
  const pruned = openPruned(clock, 10);
  assert.ok(feed(pruned, blocks).every((r) => r.status === 'accepted'));
  pruned.addCert(archive.currentCert()!);
  pruned.addCheckpoint(archive.latestCheckpoint()!);

  assert.equal(archive.tip().height, 40);
  assert.equal(pruned.lowestBlock(), 31);
  assert.equal(pruned.blockAt(30), undefined);
  assert.ok(pruned.headerAt(30));
  assert.equal(pruned.blockAt(31)!.header.height, 31);
  assert.equal(pruned.tx(txId(early[0])), undefined);
  assert.equal(pruned.tx(txId(late))!.height, 37);
  assert.deepEqual(pruned.history(addr('carol'), 50).map((h) => h.height), [37]);
  assert.equal(pruned.blocksFrom(30, 5).length, 0);
  assert.equal(pruned.blocksFrom(31, 5).length, 5);

  assert.equal(kept(pruned), kept(archive));
  assert.equal(count(pruned, "SELECT COUNT(*) n FROM blocks WHERE length(body) = 0"), 31);
  assert.equal(count(pruned, 'SELECT COUNT(*) n FROM undo'), 10);
  assert.equal(count(pruned, 'SELECT MIN(height) n FROM txindex'), 37);

  // With the flag off nothing is ever deleted.
  assert.equal(archive.lowestBlock(), 0);
  assert.equal(archive.pruning(), false);
  assert.equal(count(archive, "SELECT COUNT(*) n FROM blocks WHERE length(body) = 0"), 0);
  assert.equal(count(archive, 'SELECT COUNT(*) n FROM undo'), 40);
  assert.equal(archive.tx(txId(early[0]))!.height, 21);
  archive.close();
  pruned.close();
});

test('turning pruning on for an archive folder prunes it, and a kill during a step or between steps loses nothing', () => {
  const clock = new Clock();
  const tmp = tempDir();
  const ref = openChain(clock);
  const original = Store.prototype.pruneHeights;
  try {
    let chain = openChain(clock, regtest, tmp.dir);
    const blocks = mine(chain, clock, addr('m'), 130);
    feed(ref, blocks);
    chain.close();

    // The killed node never closes its file, so the test closes it afterwards.
    const killed: Store[] = [];
    // A kill inside a step: the sqlite transaction rolls back.
    Store.prototype.pruneHeights = function (this: Store, from: number, to: number) {
      killed.push(this);
      original.call(this, from, to);
      throw new Error('killed during a step');
    };
    assert.throws(() => openPruned(clock, 10, tmp.dir), /killed during a step/);
    // A kill between steps: the first step of 100 heights is committed.
    let calls = 0;
    Store.prototype.pruneHeights = function (this: Store, from: number, to: number) {
      killed.push(this);
      if (++calls === 2) throw new Error('killed between steps');
      original.call(this, from, to);
    };
    assert.throws(() => openPruned(clock, 10, tmp.dir), /killed between steps/);
    Store.prototype.pruneHeights = original;
    for (const s of new Set(killed)) s.close();

    chain = ChainState.open({ params: regtest, dataDir: tmp.dir, now: clock.now });
    assert.equal(chain.lowestBlock(), 100, 'the committed step survived, the rolled back one left no trace');
    chain.close();
    chain = openPruned(clock, 10, tmp.dir);
    assert.equal(chain.lowestBlock(), 121);
    assert.equal(kept(chain), kept(ref));
    mine(chain, clock, addr('m'), 2);
    assert.equal(chain.lowestBlock(), 123);
    chain.close();
  } finally {
    Store.prototype.pruneHeights = original;
    ref.close();
    tmp.remove();
  }
});

test('a reorg inside the kept range works as on an archive node, one that needs a pruned block raises the alarm', () => {
  const clock = new Clock();
  const archive = openChain(clock);
  const pruned = openPruned(clock, 5);
  const builder = openChain(clock);
  const common = mine(builder, clock, addr('m'), 20, 1);
  feed(archive, common);
  feed(pruned, common);
  const fork = openChain(clock);
  feed(fork, common.slice(0, 17));
  const shallow = mine(fork, clock, addr('f'), 4, 2);
  feed(archive, shallow);
  feed(pruned, shallow);
  assert.equal(toHex(pruned.tip().id), toHex(fork.tip().id));
  assert.equal(kept(pruned), kept(archive));

  // A heavier fork from height 12, below the pruned node's lowest block 17.
  const deep = openChain(clock);
  feed(deep, common.slice(0, 12));
  const deepBlocks = mine(deep, clock, addr('d'), 10, 3);
  const tipBefore = toHex(pruned.tip().id);
  feed(archive, deepBlocks);
  feed(pruned, deepBlocks);
  assert.equal(toHex(archive.tip().id), toHex(deep.tip().id));
  assert.equal(toHex(pruned.tip().id), tipBefore);
  assert.match(pruned.alarm()!, /needs blocks this pruned node deleted.*Sync this node again from an archive node/);
  for (const c of [archive, pruned, builder, fork, deep]) c.close();
});

test('the API answers pruned for deleted data and shows pruned and lowestBlock', async () => {
  const clock = new Clock();
  const { archive, early, blocks } = busyChain(clock);
  const pruned = openPruned(clock, 10);
  feed(pruned, blocks);
  const api = await startApi({ chain: pruned, port: 0 });
  const archiveApi = await startApi({ chain: archive, port: 0 });
  const get = async (port: number, path: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  try {
    const oldId = toHex(blockId(pruned.headerAt(21)!));
    assert.deepEqual([(await get(api.port, `/block/${oldId}?full=1`)).body.code, (await get(api.port, '/block/21?full=1')).status], ['pruned', 404]);
    const head = await get(api.port, `/block/${oldId}`);
    assert.equal(head.status, 200);
    assert.equal(head.body.pruned, true);
    assert.equal(head.body.height, 21);
    assert.equal((await get(api.port, '/block/21')).body.id, oldId);
    assert.equal((await get(api.port, '/block/35?full=1')).status, 200);
    assert.equal((await get(api.port, `/tx/${toHex(txId(early[0]))}`)).body.code, 'pruned');
    const carol = encodeAddress(regtest, addr('carol'));
    assert.equal((await get(api.port, `/address/${carol}/txs?before=31`)).body.code, 'pruned');
    const recent = await get(api.port, `/address/${carol}/txs`);
    assert.equal((recent.body.txs as unknown[]).length, 1);
    assert.equal(recent.body.prunedBelow, 31);

    const s = (await get(api.port, '/status')).body;
    assert.deepEqual([s.pruned, s.lowestBlock], [true, 31]);
    const a = (await get(archiveApi.port, '/status')).body;
    assert.deepEqual([a.pruned, a.lowestBlock], [false, 0]);
    assert.equal((await get(archiveApi.port, `/tx/${toHex(txId(early[0]))}`)).status, 200);
  } finally {
    await api.close();
    await archiveApi.close();
    archive.close();
    pruned.close();
  }
});

test('a fresh node syncs fully with an archive and a pruned peer, and with only pruned peers it says so and waits', async () => {
  const clock = new Clock();
  const archive = openChain(clock);
  const blocks: Block[] = mine(archive, clock, addr('m'), 40);
  const pruned = openPruned(clock, 10);
  feed(pruned, blocks);
  assert.equal(pruned.lowestBlock(), 31);

  const nets: P2P[] = [];
  const chains: ChainState[] = [archive, pruned];
  const start = async (chain: ChainState, connect: number[], log?: (l: string) => void) => {
    const p = new P2P({ chain, port: 0, connect: connect.map((port) => ({ host: '127.0.0.1', port })), retryMs: 100, log });
    await p.start();
    nets.push(p);
    return p;
  };
  try {
    const archiveNet = await start(archive, []);
    const prunedNet = await start(pruned, []);

    const fresh = openChain(clock);
    chains.push(fresh);
    await start(fresh, [prunedNet.port, archiveNet.port]);
    await waitFor(() => fresh.tip().height === 40, 10_000, 'fresh node syncs from the archive peer');
    assert.equal(toHex(fresh.tip().id), toHex(archive.tip().id));

    const lonely = openChain(clock);
    chains.push(lonely);
    const lines: string[] = [];
    await start(lonely, [prunedNet.port], (l) => lines.push(l));
    await waitFor(() => lines.some((l) => l.startsWith('sync-blocked')), 5000, 'the sync-blocked line');
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(lonely.tip().height, 0);
    assert.equal(lines.filter((l) => l.startsWith('sync-start')).length, 0);
    assert.equal(lines.filter((l) => l.startsWith('sync-blocked')).length, 1, 'said once, no loop');
  } finally {
    for (const n of nets) await n.stop();
    for (const c of chains) c.close();
  }
});

test('a large pruning backlog at open prints start and end lines, nothing to prune prints none', () => {
  const clock = new Clock();
  const tmp = tempDir();
  try {
    const archive = openChain(clock, regtest, tmp.dir);
    mine(archive, clock, addr('m'), 420);
    archive.close();
    const open = () => {
      const lines: string[] = [];
      const chain = ChainState.open({ params: regtest, dataDir: tmp.dir, now: clock.now, pruneKeep: 10, log: (l) => lines.push(l) });
      chain.close();
      return lines;
    };
    const first = open();
    assert.equal(first.length >= 2, true);
    assert.match(first[0], /^prune-start deleting the transactions of 411 blocks \(heights 0 to 410\)\. The node starts its API and peers when this is done\.$/);
    assert.ok(first.slice(1, -1).every((l) => /^prune-progress height \d+ of 411$/.test(l)));
    assert.match(first[first.length - 1], /^prune-done pruned 411 blocks in \d+\.\d s$/);
    assert.deepEqual(open(), []);
  } finally {
    tmp.remove();
  }
});

test('the command line refuses a keep number below 20,160', () => {
  const tmp = tempDir();
  try {
    const r = spawnSync(process.execPath, ['src/node/main.ts', '--network', 'regtest', '--data', tmp.dir, '--prune-keep', '100'], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.equal(r.stderr, '--prune-keep must be a whole number of at least 20160 blocks, got 100.\n');
  } finally {
    tmp.remove();
  }
});
