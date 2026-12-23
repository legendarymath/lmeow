// Node review L2, the part left after the transaction fix: a checkpoint or a
// certificate with a bad signature drops the peer that sent it, and a peer
// that broke a rule is kept out for a while.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { blockId, devSecretKeys, keyFromSeed, serializeCert, serializeCheckpoint, signCert, signCheckpoint, tagged, toHex } from '../core/index.ts';
import type { Bytes } from '../core/index.ts';
import type { CheckpointResult } from './api.ts';
import type { ChainState } from './chain.ts';
import { P2P } from './p2p.ts';
import type { P2POptions } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, addr, mine, openChain, regtest } from './testkit.ts';

const dev = devSecretKeys(regtest);

interface Setup {
  chain: ChainState;
  p2p: P2P;
  results: CheckpointResult[];
  lines: string[];
  stop: () => Promise<void>;
}

async function setup(opts: Partial<P2POptions> = {}): Promise<Setup> {
  const clock = new Clock();
  const chain = openChain(clock);
  mine(chain, clock, addr('miner'), 12);
  const results: CheckpointResult[] = [];
  const addCheckpoint = chain.addCheckpoint.bind(chain);
  const addCert = chain.addCert.bind(chain);
  chain.addCheckpoint = (cp) => {
    const r = addCheckpoint(cp);
    results.push(r);
    return r;
  };
  chain.addCert = (cert) => {
    const r = addCert(cert);
    results.push(r);
    return r;
  };
  const lines: string[] = [];
  const p2p = new P2P({ chain, port: 0, retryMs: 100, log: (l) => lines.push(l), ...opts });
  await p2p.start();
  return {
    chain,
    p2p,
    results,
    lines,
    stop: async () => {
      await p2p.stop();
      chain.close();
    },
  };
}

function open(s: Setup): { sock: Socket; closed: Promise<void> } {
  const sock = tcpConnect({ host: '127.0.0.1', port: s.p2p.port });
  const closed = new Promise<void>((resolve) => sock.on('close', () => resolve()));
  sock.on('error', () => {});
  sock.resume();
  return { sock, closed };
}

async function rawPeer(s: Setup) {
  const { sock, closed } = open(s);
  const hello = { type: 'hello', magic: regtest.magic, version: 1, height: 0, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'raw' };
  sock.write(JSON.stringify(hello) + '\n');
  await waitFor(() => s.p2p.peers().length === 1, 2000, 'raw peer ready');
  return {
    closed,
    // Sends one message and gives back what the chain answered.
    async send(type: 'checkpoint' | 'cert', bytes: Bytes): Promise<CheckpointResult> {
      const before = s.results.length;
      sock.write(JSON.stringify({ type, hex: toHex(bytes) }) + '\n');
      await waitFor(() => s.results.length > before, 2000, `${type} handled`);
      return s.results[before];
    },
    raw: (line: string) => sock.write(line + '\n'),
    close: () => sock.destroy(),
  };
}

// The same bytes with the last signature byte changed.
function spoil(bytes: Bytes): Bytes {
  const out = bytes.slice();
  out[out.length - 1] ^= 1;
  return out;
}

function cert1() {
  return signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0);
}

test('a peer that sends a checkpoint with a bad signature is dropped, a peer that sends a good one twice is not', async () => {
  const s = await setup();
  try {
    assert.equal(s.chain.addCert(cert1()), 'accepted');
    const cp = serializeCheckpoint(signCheckpoint(regtest, dev.checkpoint.secretKey, 1, 10, blockId(s.chain.headerAt(10)!)));
    const peer = await rawPeer(s);
    assert.equal(await peer.send('checkpoint', cp), 'accepted');
    assert.equal(await peer.send('checkpoint', cp), 'known');
    assert.equal(s.p2p.peers().length, 1);

    assert.equal(await peer.send('checkpoint', spoil(cp)), 'bad-signature');
    await peer.closed;
    assert.ok(s.lines.some((l) => l.startsWith('peer-dropped') && l.includes('checkpoint with a bad signature')));
    assert.equal(s.p2p.peers().length, 0);
  } finally {
    await s.stop();
  }
});

test('a peer that sends a certificate with a bad signature is dropped', async () => {
  const s = await setup();
  try {
    const cert = serializeCert(cert1());
    const peer = await rawPeer(s);
    assert.equal(await peer.send('cert', spoil(cert)), 'bad-signature');
    await peer.closed;
    assert.ok(s.lines.some((l) => l.startsWith('peer-dropped') && l.includes('certificate with a bad signature')));
    assert.equal(s.chain.currentCert(), undefined);
  } finally {
    await s.stop();
  }
});

test('refusals that depend on what this node holds do not drop the peer', async () => {
  const s = await setup();
  try {
    const peer = await rawPeer(s);
    const id10 = blockId(s.chain.headerAt(10)!);
    // No certificate yet, so the node cannot check this checkpoint at all.
    assert.equal(await peer.send('checkpoint', serializeCheckpoint(signCheckpoint(regtest, dev.checkpoint.secretKey, 1, 10, id10))), 'rejected');

    const key2 = keyFromSeed(tagged('node-junk-test-ckpt', new TextEncoder().encode('2')));
    assert.equal(await peer.send('cert', serializeCert(signCert(regtest, dev.master.secretKey, 2, key2.publicKey, 0))), 'accepted');
    // A certificate with a lower serial than the current one, honestly signed.
    assert.equal(await peer.send('cert', serializeCert(cert1())), 'rejected');
    // A second certificate for a serial the node already has.
    assert.equal(await peer.send('cert', serializeCert(signCert(regtest, dev.master.secretKey, 2, key2.publicKey, 5))), 'rejected');

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(s.p2p.peers().length, 1);
    assert.equal(s.lines.filter((l) => l.startsWith('peer-dropped')).length, 0);
    peer.close();
  } finally {
    await s.stop();
  }
});

test('the same signed bytes are checked once', async () => {
  const s = await setup();
  try {
    assert.equal(s.chain.addCert(cert1()), 'accepted');
    const cp = signCheckpoint(regtest, dev.checkpoint.secretKey, 1, 10, blockId(s.chain.headerAt(10)!));
    assert.equal(s.chain.addCheckpoint(cp), 'accepted');
    const size = () => (s.chain as any).verified.size as number;
    const before = size();
    assert.ok(before >= 2);
    for (let i = 0; i < 5; i++) {
      assert.equal(s.chain.addCheckpoint(cp), 'known');
      assert.equal(s.chain.addCert(cert1()), 'known');
    }
    // Five new certificates with fresh signatures were checked. The five repeats of the checkpoint were not.
    assert.equal(size(), before + 5);
  } finally {
    await s.stop();
  }
});

test('a dropped peer is kept out until its ban ends', async () => {
  const s = await setup({ banLoopback: true, banMs: 700 });
  try {
    const peer = await rawPeer(s);
    peer.raw('this is not JSON');
    await peer.closed;
    assert.deepEqual(s.p2p.bannedAddresses(), ['127.0.0.1']);

    // The same address is turned away at the door: no hello comes back.
    const again = open(s);
    let got = '';
    again.sock.setEncoding('utf8');
    again.sock.on('data', (c: string) => (got += c));
    await again.closed;
    assert.equal(got, '');
    assert.equal(s.p2p.peers().length, 0);

    // The node does not dial a banned address either.
    s.p2p.connect('127.0.0.1', s.p2p.port);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.lines.filter((l) => l.includes('connected to itself')).length, 0);

    await new Promise((r) => setTimeout(r, 750));
    assert.deepEqual(s.p2p.bannedAddresses(), []);
    const back = await rawPeer(s);
    assert.equal(s.p2p.peers().length, 1);
    back.close();
  } finally {
    await s.stop();
  }
});

test('loopback addresses are not banned unless the node is told to', async () => {
  const s = await setup();
  try {
    const peer = await rawPeer(s);
    peer.raw('this is not JSON');
    await peer.closed;
    assert.deepEqual(s.p2p.bannedAddresses(), []);
    const back = await rawPeer(s);
    assert.equal(s.p2p.peers().length, 1);
    back.close();
  } finally {
    await s.stop();
  }
});

test('a peer that only failed to answer in time is dropped without a ban', async () => {
  const s = await setup({ banLoopback: true });
  try {
    const { sock, closed } = open(s);
    // Claims a taller chain and never answers the request for its blocks.
    sock.write(JSON.stringify({ type: 'hello', magic: regtest.magic, version: 1, height: 500, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'slow' }) + '\n');
    await closed;
    assert.ok(s.lines.some((l) => l.startsWith('peer-dropped') && l.includes('no answer to getblocks')));
    assert.deepEqual(s.p2p.bannedAddresses(), []);
  } finally {
    await s.stop();
  }
});
