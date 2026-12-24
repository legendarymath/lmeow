// The switch from the everyday key to the backup key, as the node sees it.
// Each test uses a copy of regtest with a small switch height.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { connect as tcpConnect } from 'node:net';
import {
  COIN,
  blockId,
  devSecretKeys,
  founderKeys,
  genesisId,
  isBackupTx,
  serializeBody,
  serializeCert,
  serializeCheckpoint,
  serializeTx,
  signBackupRelease,
  signBackupTransfer,
  signCert,
  signCheckpoint,
  signKnownKeyTransfer,
  signReserveRelease,
  signTransfer,
  toHex,
  txId,
} from '../core/index.ts';
import type { Block, BlockHeader, Bytes, Params, Tx } from '../core/index.ts';
import type { CheckpointResult, TxResult } from './api.ts';
import { startApi } from './api.ts';
import { ChainState } from './chain.ts';
import { P2P } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, STEP, addr, feed, forgeBlock, mine, mineOne, openChain, regtest, tempDir, testKey } from './testkit.ts';

// Above the per byte minimum of a type 0 (0.05355 LMEOW) and of a type 3 (0.16366 LMEOW).
const FEE = COIN / 10n;
const BACKUP_FEE = COIN / 2n;

function era(switchHeight: number): Params {
  return { ...regtest, backupSwitchHeight: switchHeight };
}

function release(params: Params, nonce: number, to: Bytes, backup: boolean): Tx {
  const tickets = 1000n;
  const fields = { nonce, to, amount: tickets * params.pawsPerTicketUnit, burnId: randomBytes(64), burnTickets: tickets };
  const reserve = devSecretKeys(params).reserve;
  return backup ? signBackupRelease(params, reserve, fields) : signReserveRelease(params, reserve, fields);
}

function codeOf(r: TxResult): string {
  return r.status === 'rejected' ? r.code : r.status;
}

// Builds an empty block on the chain's tip without the template, so the mempool keeps its entries.
function emptyBlock(chain: ChainState, clock: Clock): Block {
  clock.t += STEP;
  const headers = chain.blocksFrom(0, chain.tip().height + 1).map((b) => b.header);
  return forgeBlock(chain.params, headers, addr('era-miner'), [], clock.t);
}

function snapshot(chain: ChainState, addrs: Bytes[]): string {
  const lines = addrs.map((a) => {
    const x = chain.account(a);
    return `${toHex(a)}=${x.balance}/${x.nonce}/${chain.keyKnown(a)}`;
  });
  const s = chain.supply();
  return [...lines, `tip=${toHex(chain.tip().id)}`, `supply=${s.reserveRemaining}/${s.released}`].join('\n');
}

// A raw socket peer that relays transactions and checkpoints, and records what the node answered.
async function rawPeer(chain: ChainState, p2p: P2P) {
  const txResults: TxResult[] = [];
  const cpResults: CheckpointResult[] = [];
  const addTx = chain.addTx.bind(chain);
  chain.addTx = (tx: Tx) => {
    const r = addTx(tx);
    txResults.push(r);
    return r;
  };
  const addCheckpoint = chain.addCheckpoint.bind(chain);
  chain.addCheckpoint = (cp) => {
    const r = addCheckpoint(cp);
    cpResults.push(r);
    return r;
  };
  const addCert = chain.addCert.bind(chain);
  chain.addCert = (c) => {
    const r = addCert(c);
    cpResults.push(r);
    return r;
  };
  const sock = tcpConnect({ host: '127.0.0.1', port: p2p.port });
  const closed = new Promise<void>((resolve) => sock.on('close', () => resolve()));
  sock.on('error', () => {});
  // Since round 8c the node reads a transfer only as the answer to its getdata, so the
  // peer keeps what the node sends and offers each transfer with an inv first.
  let heard = '';
  sock.setEncoding('utf8');
  sock.on('data', (c: string) => {
    heard += c;
  });
  const hello = { type: 'hello', magic: chain.params.magic, version: 1, height: 0, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'raw' };
  sock.write(JSON.stringify(hello) + '\n');
  await waitFor(() => p2p.peers().length === 1, 2000, 'raw peer ready');
  return {
    closed,
    async sendTx(tx: Tx): Promise<string> {
      const before = txResults.length;
      const id = toHex(txId(tx));
      sock.write(JSON.stringify({ type: 'inv', blockIds: [], txIds: [id] }) + '\n');
      await waitFor(() => heard.includes(`"type":"getdata","blockIds":[],"txIds":["${id}"`), 2000, 'the getdata');
      sock.write(JSON.stringify({ type: 'tx', hex: toHex(serializeTx(tx)) }) + '\n');
      await waitFor(() => txResults.length > before, 2000, 'tx handled');
      return codeOf(txResults[before]);
    },
    async send(type: 'checkpoint' | 'cert', hex: string): Promise<CheckpointResult> {
      const before = cpResults.length;
      sock.write(JSON.stringify({ type, hex }) + '\n');
      await waitFor(() => cpResults.length > before, 2000, `${type} handled`);
      return cpResults[before];
    },
    close: () => sock.destroy(),
  };
}

test('a chain crosses the switch: each era takes only its own types, and wrong-era never drops the peer', async () => {
  const S = 25;
  const params = era(S);
  const clock = new Clock();
  const chain = openChain(clock, params);
  const alice = testKey('era-alice');
  const bob = testKey('era-bob');
  const carol = addr('era-carol');
  mine(chain, clock, alice.address, 20);
  const p2p = new P2P({ chain, port: 0, retryMs: 100, log: () => {} });
  await p2p.start();
  try {
    const peer = await rawPeer(chain, p2p);

    // Everyday era: a type 0 and then a type 2 are taken and mined.
    const t0 = signTransfer(params, alice, { nonce: 0, to: carol, amount: COIN, fee: FEE });
    assert.equal(await peer.sendTx(t0), 'accepted');
    mineOne(chain, clock, addr('era-miner'));
    assert.equal(chain.tx(txId(t0))!.height, 21);
    const t2 = signKnownKeyTransfer(params, alice, { nonce: 1, to: carol, amount: COIN, fee: FEE });
    assert.equal(await peer.sendTx(t2), 'accepted');
    mineOne(chain, clock, addr('era-miner'));
    assert.equal(chain.tx(txId(t2))!.height, 22);

    // A type 3 is refused for block 23 and the peer stays.
    const t3 = signBackupTransfer(params, alice, { nonce: 2, to: carol, amount: COIN, fee: BACKUP_FEE });
    assert.equal(await peer.sendTx(t3), 'wrong-era');
    assert.equal(p2p.peers().length, 1);
    assert.equal(chain.mempool().length, 0);

    // The block at height S is the first of the backup era. The same type 3 is now taken.
    mine(chain, clock, addr('era-miner'), 2);
    assert.equal(chain.tip().height, S - 1);
    assert.equal(await peer.sendTx(t3), 'accepted');
    mineOne(chain, clock, addr('era-miner'));
    assert.equal(chain.tx(txId(t3))!.height, S);
    assert.equal(chain.account(alice.address).nonce, 3);
    assert.equal(chain.account(carol).balance, 3n * COIN);

    // Types 0 and 2 are refused with wrong-era from then on, and the peer stays.
    const late2 = signKnownKeyTransfer(params, alice, { nonce: 3, to: carol, amount: COIN, fee: FEE });
    assert.equal(await peer.sendTx(late2), 'wrong-era');
    const late0 = signTransfer(params, bob, { nonce: 0, to: carol, amount: COIN, fee: FEE });
    assert.equal(await peer.sendTx(late0), 'wrong-era');
    const late1 = release(params, 0, carol, false);
    assert.equal(await peer.sendTx(late1), 'wrong-era');
    assert.equal(p2p.peers().length, 1);

    // A type 4 release from the dev reserve key is taken and mined.
    const t4 = release(params, 0, carol, true);
    assert.equal(await peer.sendTx(t4), 'accepted');
    mineOne(chain, clock, addr('era-miner'));
    assert.equal(chain.tx(txId(t4))!.height, S + 1);
    assert.equal(chain.account(carol).balance, 3n * COIN + t4.amount);
    assert.equal(chain.supply().released, t4.amount);

    // A type 3 with a bad backup signature drops the peer like any bad signature.
    assert.equal(await peer.sendTx({ ...t3, nonce: 3 }), 'bad-signature');
    await peer.closed;
    assert.equal(p2p.peers().length, 0);
  } finally {
    await p2p.stop();
    chain.close();
  }
});

test('everyday entries still waiting when the next height reaches the switch leave the pool and never reach a template', () => {
  const S = 23;
  const params = era(S);
  const clock = new Clock();
  const chain = openChain(clock, params);
  const alice = testKey('era-alice');
  mine(chain, clock, alice.address, 20);
  const t0 = signTransfer(params, alice, { nonce: 0, to: addr('era-carol'), amount: COIN, fee: FEE });
  const t2 = signKnownKeyTransfer(params, alice, { nonce: 1, to: addr('era-carol'), amount: COIN, fee: FEE });
  const r1 = release(params, 0, addr('era-carol'), false);
  for (const tx of [t0, t2, r1]) assert.equal(chain.addTx(tx).status, 'accepted');

  // Next height 22 is still everyday: the entries stay and a template takes them.
  assert.equal(chain.acceptBlock(emptyBlock(chain, clock)).status, 'accepted');
  assert.equal(chain.mempool().length, 3);
  assert.equal(chain.buildTemplate(addr('era-miner'), new Uint8Array(32)).txs.length, 3);

  // Next height 23 = S: all three leave, and the template is empty.
  assert.equal(chain.acceptBlock(emptyBlock(chain, clock)).status, 'accepted');
  assert.equal(chain.tip().height, S - 1);
  assert.equal(chain.mempool().length, 0);
  assert.equal(chain.buildTemplate(addr('era-miner'), new Uint8Array(32)).txs.length, 0);
  assert.equal(chain.pendingNonce(alice.address), 0);
  const again = chain.addTx(t0);
  assert.equal(again.status === 'rejected' && again.code, 'wrong-era');
  mineOne(chain, clock, addr('era-miner'));
  assert.equal(chain.blockAt(S)!.txs.length, 0);
  chain.close();
});

test('a template in the backup era holds only types 3 and 4 and stays inside the block size limit', () => {
  const S = 22;
  const params = era(S);
  const clock = new Clock();
  const chain = openChain(clock, params);
  const alice = testKey('era-alice');
  mine(chain, clock, alice.address, 20);
  // An everyday transfer at height 21 stores alice's key, then the era changes.
  assert.equal(chain.addTx(signTransfer(params, alice, { nonce: 0, to: addr('era-carol'), amount: COIN, fee: FEE })).status, 'accepted');
  mineOne(chain, clock, addr('era-miner'));
  assert.equal(chain.tip().height, S - 1);

  const t3 = signBackupTransfer(params, alice, { nonce: 1, to: addr('era-carol'), amount: COIN, fee: BACKUP_FEE });
  const t4 = release(params, 0, addr('era-carol'), true);
  assert.equal(chain.addTx(t3).status, 'accepted');
  assert.equal(chain.addTx(t4).status, 'accepted');
  const t2 = signKnownKeyTransfer(params, alice, { nonce: 2, to: addr('era-carol'), amount: COIN, fee: FEE });
  const refused = chain.addTx(t2);
  assert.equal(refused.status === 'rejected' && refused.code, 'wrong-era');

  clock.t += STEP;
  const t = chain.buildTemplate(addr('era-miner'), new Uint8Array(32));
  assert.deepEqual(t.txs.map((x) => x.type).sort(), [3, 4]);
  assert.ok(t.txs.every(isBackupTx));
  assert.ok(serializeBody(t.txs).length <= params.maxBlockBodyBytes);

  // A node whose templates stop at 20,000 bytes takes only one of the two (16,366 and 16,426 bytes).
  const tight = ChainState.open({ params, dataDir: ':memory:', now: clock.now, blockMaxBytes: 20_000 });
  feed(tight, chain.blocksFrom(1, S - 1));
  assert.equal(tight.addTx(t3).status, 'accepted');
  assert.equal(tight.addTx(t4).status, 'accepted');
  const small = tight.buildTemplate(addr('era-miner'), new Uint8Array(32));
  assert.equal(small.txs.length, 1);
  assert.equal(small.txs[0].type, 3, 'the fee paying transfer goes first');
  assert.ok(serializeBody(small.txs).length <= 20_000);
  tight.close();

  const { result } = mineOne(chain, clock, addr('era-miner'));
  assert.equal(result.status, 'accepted');
  assert.equal(chain.blockAt(S)!.txs.length, 2);
  chain.close();
});

const dev = devSecretKeys(regtest);
const cert1 = signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0);
const cert2 = signCert(regtest, dev.master.secretKey, 2, dev.checkpoint.publicKey, 1);
const signCp = (height: number, id: Bytes) => signCheckpoint(regtest, dev.checkpoint.secretKey, 1, height, id);

// Builds `count` blocks on top of the given headers without any chain, each one moving the clock.
function forgeBranch(params: Params, clock: Clock, headers: BlockHeader[], count: number, miner: Bytes): Block[] {
  const list = [...headers];
  const out: Block[] = [];
  for (let i = 0; i < count; i++) {
    clock.t += STEP;
    const b = forgeBlock(params, list, miner, [], clock.t);
    list.push(b.header);
    out.push(b);
  }
  return out;
}

function withFixed(params: Params, height: number, id: Bytes): Params {
  return { ...params, fixedCheckpoints: [{ height, idHex: toHex(id) }] };
}

test('with the switch set, a node far below it takes no certificate or checkpoint by any path, and the peer stays', async () => {
  const S = 100;
  const params = era(S);
  const clock = new Clock();
  const chain = openChain(clock, params);
  try {
    mine(chain, clock, addr('era-miner'), 5);
    const cp3 = signCp(3, blockId(chain.headerAt(3)!));

    assert.equal(chain.addCert(cert1), 'checkpoints-closed');
    assert.equal(chain.addCheckpoint(cp3), 'checkpoints-closed');

    const api = await startApi({ chain, port: 0 });
    try {
      const post = async (path: string, hex: string) => {
        const res = await fetch(`http://127.0.0.1:${api.port}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hex }),
        });
        return { status: res.status, body: (await res.json()) as { code: string; error: string } };
      };
      const certRes = await post('/checkpoint-cert', toHex(serializeCert(cert1)));
      assert.equal(certRes.status, 400);
      assert.equal(certRes.body.code, 'checkpoints-closed');
      assert.equal(typeof certRes.body.error, 'string');
      const cpRes = await post('/checkpoint', toHex(serializeCheckpoint(cp3)));
      assert.equal(cpRes.status, 400);
      assert.equal(cpRes.body.code, 'checkpoints-closed');
      const status = (await (await fetch(`http://127.0.0.1:${api.port}/status`)).json()) as Record<string, unknown>;
      assert.equal(status.height, 5);
      assert.equal(status.backupSwitchHeight, S);
      assert.equal(status.genesisId, toHex(genesisId(params)));
      assert.equal(status.genesisId, toHex(blockId(chain.headerAt(0)!)));
      assert.equal(status.lastCheckpoint, null);
    } finally {
      await api.close();
    }

    const p2p = new P2P({ chain, port: 0, retryMs: 100, log: () => {} });
    await p2p.start();
    try {
      const peer = await rawPeer(chain, p2p);
      assert.equal(await peer.send('cert', toHex(serializeCert(cert1))), 'checkpoints-closed');
      assert.equal(await peer.send('checkpoint', toHex(serializeCheckpoint(cp3))), 'checkpoints-closed');
      assert.equal(p2p.peers().length, 1);
      peer.close();
    } finally {
      await p2p.stop();
    }
    assert.equal(chain.latestCheckpoint(), undefined);
    assert.equal(chain.currentCert(), undefined);
  } finally {
    chain.close();
  }
});

test('a signed checkpoint stored before the switch was set has no force once it is set', () => {
  const clock = new Clock();
  const tmp = tempDir();
  try {
    let chain = openChain(clock, regtest, tmp.dir);
    mine(chain, clock, addr('era-miner'), 12);
    assert.equal(chain.addCert(cert1), 'accepted');
    assert.equal(chain.addCheckpoint(signCp(10, blockId(chain.headerAt(10)!))), 'accepted');
    // A heavier branch from block 9 that replaces block 10, three blocks deep, inside maxReorgDepth.
    const rival = forgeBranch(regtest, clock, chain.blocksFrom(0, 10).map((b) => b.header), 4, addr('era-rival'));
    const first = chain.acceptBlock(rival[0]);
    assert.equal(first.status === 'rejected' && first.code, 'checkpoint-conflict');
    chain.close();

    chain = openChain(clock, era(50), tmp.dir);
    assert.equal(chain.latestCheckpoint(), undefined);
    assert.equal(chain.currentCert(), undefined);
    const results = feed(chain, rival);
    const last = results[3];
    assert.equal(last.status === 'accepted' && last.reorgDepth, 3);
    assert.equal(toHex(chain.tip().id), toHex(blockId(rival[3].header)));
    chain.close();
  } finally {
    tmp.remove();
  }
});

test('a fixed checkpoint is enforced on headers, on branches and at start, and a malformed list stops the node', () => {
  const clock = new Clock();
  const ref = openChain(clock);
  mine(ref, clock, addr('era-miner'), 8);
  const blocks = ref.blocksFrom(1, 8);
  const F = 5;
  const params = withFixed(regtest, F, blockId(ref.headerAt(F)!));
  const chain = openChain(clock, params);
  assert.ok(feed(chain, blocks).every((r) => r.status === 'accepted'));

  // A header at height F with another id.
  const other = forgeBranch(params, clock, ref.blocksFrom(0, F).map((b) => b.header), 1, addr('era-rival'))[0];
  assert.equal(other.header.height, F);
  const r = chain.acceptBlock(other);
  assert.equal(r.status === 'rejected' && r.code, 'checkpoint-conflict');

  // A heavier branch from block 3 that would replace the fixed block is refused at that block, and the tip stays.
  const tipBefore = toHex(chain.tip().id);
  const branch = forgeBranch(params, clock, ref.blocksFrom(0, 4).map((b) => b.header), 8, addr('era-rival'));
  const results = feed(chain, branch);
  const atF = results[F - 4];
  assert.equal(atF.status === 'rejected' && atF.code, 'checkpoint-conflict');
  assert.equal(toHex(chain.tip().id), tipBefore);
  assert.equal(toHex(blockId(chain.headerAt(F)!)), toHex(blockId(ref.headerAt(F)!)));
  chain.close();

  // A folder whose best chain has another block at F is refused at start, and released.
  const tmp = tempDir();
  try {
    const own = openChain(clock, regtest, tmp.dir);
    mine(own, clock, addr('era-rival'), 7);
    own.close();
    assert.throws(() => openChain(clock, params, tmp.dir), /fixed checkpoint there is/);
    assert.throws(() => openChain(clock, { ...regtest, fixedCheckpoints: [{ height: 3, idHex: 'xyz' }] }, tmp.dir), /block id must be/);
    assert.throws(() => openChain(clock, { ...regtest, fixedCheckpoints: [{ height: 0, idHex: '00'.repeat(32) }] }, tmp.dir), /must be whole numbers/);
    const again = openChain(clock, regtest, tmp.dir);
    assert.equal(again.tip().height, 7);
    again.close();
  } finally {
    tmp.remove();
  }
  ref.close();
});

test('with a fixed checkpoint and no switch, signed checkpoints count only above it, and none when the end is at or below it', () => {
  const clock = new Clock();
  const ref = openChain(clock);
  mine(ref, clock, addr('era-miner'), 12);
  const F = 5;
  const params = withFixed(regtest, F, blockId(ref.headerAt(F)!));
  const chain = openChain(clock, params);
  feed(chain, ref.blocksFrom(1, 12));
  assert.equal(chain.addCert(cert1), 'accepted');
  assert.equal(chain.addCheckpoint(signCp(F, blockId(ref.headerAt(F)!))), 'rejected');
  assert.equal(chain.addCheckpoint(signCp(F - 1, blockId(ref.headerAt(F - 1)!))), 'rejected');
  assert.equal(chain.addCheckpoint(signCp(8, blockId(ref.headerAt(8)!))), 'accepted');
  chain.close();

  const ended = openChain(clock, { ...params, checkpointEndHeight: F });
  feed(ended, ref.blocksFrom(1, 12));
  assert.equal(ended.addCert(cert1), 'checkpoints-closed');
  assert.equal(ended.addCheckpoint(signCp(8, blockId(ref.headerAt(8)!))), 'checkpoints-closed');
  ended.close();
  ref.close();
});

test('the data folder remembers the switch setting and refuses a change below its best block', () => {
  const clock = new Clock();
  const past = tempDir();
  const below = tempDir();
  try {
    // Run past height 10 with the switch not set, then set it at 10.
    let chain = openChain(clock, regtest, past.dir);
    mine(chain, clock, addr('era-miner'), 12);
    chain.close();
    assert.throws(() => openChain(clock, era(10), past.dir), /backupSwitchHeight not set, and the settings now say 10/);
    chain = openChain(clock, regtest, past.dir);
    assert.equal(chain.tip().height, 12);
    chain.close();

    // Below height 10 the change is taken and remembered.
    chain = openChain(clock, regtest, below.dir);
    mine(chain, clock, addr('era-miner'), 5);
    chain.close();
    chain = openChain(clock, era(10), below.dir);
    mine(chain, clock, addr('era-miner'), 7);
    assert.equal(chain.tip().height, 12);
    chain.close();
    chain = openChain(clock, era(10), below.dir);
    assert.equal(chain.tip().height, 12);
    chain.close();
    assert.throws(() => openChain(clock, regtest, below.dir), /backupSwitchHeight 10, and the settings now say not set/);
    assert.throws(() => openChain(clock, era(11), below.dir), /backupSwitchHeight 10/);
  } finally {
    past.remove();
    below.remove();
  }
});

test('a reorg that undoes the block at the switch height and puts another there leaves balances, nonces and stored keys right', () => {
  const S = 22;
  const params = era(S);
  const clock = new Clock();
  const a = openChain(clock, params);
  const b = openChain(clock, params);
  const alice = testKey('era-alice');
  const carol = addr('era-carol');
  const reserve = founderKeys(params).reserveAddress;
  mine(a, clock, alice.address, 20);
  // Block 21, the last everyday block, stores alice's key.
  assert.equal(a.addTx(signTransfer(params, alice, { nonce: 0, to: carol, amount: COIN, fee: FEE })).status, 'accepted');
  mineOne(a, clock, addr('era-miner'));
  feed(b, a.blocksFrom(1, S - 1));
  assert.equal(b.keyKnown(alice.address), true);

  // A puts alice's type 3 at height S. B puts a type 4 release at height S and grows one more block.
  const t3 = signBackupTransfer(params, alice, { nonce: 1, to: carol, amount: COIN, fee: BACKUP_FEE });
  assert.equal(a.addTx(t3).status, 'accepted');
  mineOne(a, clock, addr('era-minerA'), 1);
  assert.equal(a.blockAt(S)!.txs.length, 1);
  const t4 = release(params, 0, carol, true);
  assert.equal(b.addTx(t4).status, 'accepted');
  mineOne(b, clock, addr('era-minerB'), 2);
  mineOne(b, clock, addr('era-minerB'), 2);
  assert.equal(b.blockAt(S)!.txs.length, 1);

  const results = feed(a, b.blocksFrom(S, 2));
  const last = results[1];
  assert.equal(last.status === 'accepted' && last.reorgDepth, 1);
  assert.equal(toHex(a.tip().id), toHex(b.tip().id));

  // The state equals a fresh replay of B's chain.
  const fresh = openChain(clock, params);
  feed(fresh, b.blocksFrom(1, b.tip().height));
  const watch = [alice.address, carol, reserve, addr('era-miner'), addr('era-minerA'), addr('era-minerB')];
  assert.equal(snapshot(a, watch), snapshot(fresh, watch));
  assert.equal(a.account(alice.address).nonce, 1);
  assert.equal(a.account(reserve).nonce, 1);
  assert.equal(a.account(addr('era-minerA')).balance, 0n);
  assert.equal(a.account(carol).balance, COIN + t4.amount);
  assert.equal(a.keyKnown(alice.address), true, 'the key stored at height 21 stays');

  // The undone type 3 is back in the pool, still right for the backup era, and is mined again.
  assert.deepEqual(a.mempool().map((tx) => toHex(txId(tx))), [toHex(txId(t3))]);
  mineOne(a, clock, addr('era-minerA'), 1);
  assert.equal(a.tx(txId(t3))!.height, S + 2);
  assert.equal(a.account(alice.address).nonce, 2);
  for (const c of [a, b, fresh]) c.close();
});

test('a data folder of another chain is refused with a clear message', () => {
  const clock = new Clock();
  const tmp = tempDir();
  try {
    const chain = openChain(clock, regtest, tmp.dir);
    mine(chain, clock, addr('era-miner'), 2);
    chain.close();
    const other = { ...regtest, premine: regtest.premine - 1n };
    assert.throws(() => openChain(clock, other, tmp.dir), /This data folder belongs to another chain/);
    // The same chain still opens it.
    const again = openChain(clock, regtest, tmp.dir);
    assert.equal(again.tip().height, 2);
    again.close();
  } finally {
    tmp.remove();
  }
});
