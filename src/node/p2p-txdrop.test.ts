import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import { COIN, minFeeForTx, serializeTx, signKnownKeyTransfer, signTransfer, toHex } from '../core/index.ts';
import type { Tx } from '../core/index.ts';
import type { TxResult } from './api.ts';
import type { ChainState } from './chain.ts';
import { P2P } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, mine, openChain, regtest, testKey } from './testkit.ts';

const FEE = COIN / 10n;

interface Setup {
  chain: ChainState;
  p2p: P2P;
  results: TxResult[];
  stop: () => Promise<void>;
}

async function setup(): Promise<Setup & { alice: ReturnType<typeof testKey> }> {
  const clock = new Clock();
  const chain = openChain(clock);
  const alice = testKey('alice');
  mine(chain, clock, alice.address, 20);
  const results: TxResult[] = [];
  const addTx = chain.addTx.bind(chain);
  chain.addTx = (tx: Tx) => {
    const r = addTx(tx);
    results.push(r);
    return r;
  };
  const p2p = new P2P({ chain, port: 0, retryMs: 100, log: () => {} });
  await p2p.start();
  return {
    chain,
    p2p,
    results,
    alice,
    stop: async () => {
      await p2p.stop();
      chain.close();
    },
  };
}

async function rawPeer(s: Setup) {
  const sock = tcpConnect({ host: '127.0.0.1', port: s.p2p.port });
  const closed = new Promise<void>((resolve) => sock.on('close', () => resolve()));
  sock.on('error', () => {});
  sock.resume();
  const hello = { type: 'hello', magic: regtest.magic, version: 1, height: 0, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'raw' };
  sock.write(JSON.stringify(hello) + '\n');
  await waitFor(() => s.p2p.peers().length === 1, 2000, 'raw peer ready');
  return {
    closed,
    async sendTx(tx: Tx): Promise<TxResult> {
      const before = s.results.length;
      sock.write(JSON.stringify({ type: 'tx', hex: toHex(serializeTx(tx)) }) + '\n');
      await waitFor(() => s.results.length > before, 2000, 'tx handled');
      return s.results[before];
    },
    close: () => sock.destroy(),
  };
}

function codeOf(r: TxResult): string {
  return r.status === 'rejected' ? r.code : r.status;
}

test('a peer that relays a transaction with a bad signature is dropped', async () => {
  const s = await setup();
  try {
    const peer = await rawPeer(s);
    const good = signTransfer(regtest, s.alice, { nonce: 0, to: addr('carol'), amount: COIN, fee: FEE });
    const forged = { ...good, amount: 2n * COIN };
    assert.equal(codeOf(await peer.sendTx(forged)), 'bad-signature');
    await peer.closed;
    assert.equal(s.p2p.peers().length, 0);
  } finally {
    await s.stop();
  }
});

test('a peer that relays a type 2 with a signature from the wrong key is dropped', async () => {
  const s = await setup();
  try {
    const peer = await rawPeer(s);
    assert.equal(codeOf(await peer.sendTx(signTransfer(regtest, s.alice, { nonce: 0, to: addr('carol'), amount: COIN, fee: FEE }))), 'accepted');
    const forged = signKnownKeyTransfer(regtest, testKey('mallory'), { nonce: 1, to: addr('carol'), amount: COIN, fee: FEE });
    forged.from = s.alice.address;
    assert.equal(codeOf(await peer.sendTx(forged)), 'bad-signature');
    await peer.closed;
    assert.equal(s.p2p.peers().length, 0);
  } finally {
    await s.stop();
  }
});

test('a peer is kept for a stale nonce, an unknown key, a low fee, too little balance and a transaction the node already has', async () => {
  const s = await setup();
  try {
    const peer = await rawPeer(s);
    const carol = addr('carol');
    const t0 = signTransfer(regtest, s.alice, { nonce: 0, to: carol, amount: COIN, fee: FEE });
    assert.equal(codeOf(await peer.sendTx(t0)), 'accepted');
    assert.equal(codeOf(await peer.sendTx(t0)), 'known');

    const stale = signTransfer(regtest, s.alice, { nonce: 0, to: carol, amount: 2n * COIN, fee: FEE });
    assert.equal(codeOf(await peer.sendTx(stale)), 'bad-nonce');

    const bob = testKey('bob');
    const unknown = signKnownKeyTransfer(regtest, bob, { nonce: 0, to: carol, amount: COIN, fee: FEE });
    assert.equal(codeOf(await peer.sendTx(unknown)), 'unknown-key');

    const draft = { nonce: 1, to: carol, amount: COIN, fee: 0n };
    const low = signTransfer(regtest, s.alice, { ...draft, fee: minFeeForTx(regtest, signTransfer(regtest, s.alice, draft)) - 1n });
    assert.equal(codeOf(await peer.sendTx(low)), 'low-fee');

    const broke = signTransfer(regtest, bob, { nonce: 0, to: carol, amount: COIN, fee: FEE });
    assert.equal(codeOf(await peer.sendTx({ ...broke, signature: new Uint8Array(broke.signature.length) })), 'insufficient-balance');

    assert.equal(s.p2p.peers().length, 1);
    peer.close();
  } finally {
    await s.stop();
  }
});
