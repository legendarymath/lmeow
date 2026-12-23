// A peer whose chain has more work but fewer blocks. Hello carries height, not
// work, so the node learns of such a chain only from a block it cannot place.
// It must then ask from that block's height. Asking from above its own tip
// gets an empty answer from a shorter peer, and the node stays on the lighter
// chain. Real ChainState, P2P on port 0, a scripted peer on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import { serializeBlock, toHex } from '../core/index.ts';
import type { Block } from '../core/index.ts';
import { ChainState } from './chain.ts';
import { P2P } from './p2p.ts';
import type { P2POptions } from './p2p.ts';
import { waitFor } from './net_testkit.ts';
import { Clock, STEP, addr, extra, feed, grind, mine, openChain, regtest } from './testkit.ts';

function node(chain: ChainState, opts: Partial<P2POptions> = {}) {
  const lines: string[] = [];
  const p2p = new P2P({ chain, port: 0, retryMs: 100, log: (l) => lines.push(l), ...opts });
  return { p2p, lines, text: () => lines.join('\n') };
}

// A scripted peer that serves one chain (blocks[0] is height 1) and can send a loose block.
async function peer(port: number, blocks: Block[]) {
  const sock: Socket = tcpConnect({ host: '127.0.0.1', port });
  sock.setEncoding('utf8');
  sock.on('error', () => {});
  const asked: number[] = [];
  let buf = '';
  sock.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type !== 'getblocks') continue;
      asked.push(msg.fromHeight);
      const out = blocks.slice(msg.fromHeight - 1, msg.fromHeight - 1 + msg.count);
      sock.write(JSON.stringify({ type: 'blocks', blocks: out.map((b) => toHex(serializeBlock(b))) }) + '\n');
    }
  });
  await new Promise<void>((r) => sock.once('connect', () => r()));
  sock.write(JSON.stringify({ type: 'hello', magic: regtest.magic, version: 1, height: blocks.length, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'peer-' + Math.random() }) + '\n');
  return {
    sock,
    asked,
    send: (b: Block) => sock.write(JSON.stringify({ type: 'block', hex: toHex(serializeBlock(b)) }) + '\n'),
  };
}

// Mines blocks whose times are one second apart. On regtest that keeps the
// difficulty where it is (it cannot rise there), while STEP lowers it by a third a block.
function mineFast(chain: ChainState, clock: Clock, miner: Uint8Array, count: number): Block[] {
  const out: Block[] = [];
  for (let i = 0; i < count; i++) {
    clock.t += 1;
    const t = chain.buildTemplate(miner, extra(7));
    const header = grind(chain.params, t.header);
    const r = chain.submitTemplate(t.templateId, header);
    assert.equal(r.status, 'accepted');
    out.push({ header, txs: t.txs });
  }
  return out;
}

// Two chains from one common part: `light` has more blocks, `heavy` has more work.
// The common part is mined fast, so the difficulty is still the first block's where they part.
// The light branch then takes its time and its difficulty falls.
function build(common: number, lightCount: number, heavyCount: number) {
  const clock = new Clock();
  const light = openChain(clock);
  const shared = mineFast(light, clock, addr('a'), common);
  const t0 = clock.t;
  const lightBlocks = mine(light, clock, addr('a'), lightCount, 1);
  const tEnd = clock.t;
  const heavyClock = new Clock();
  heavyClock.t = t0;
  const heavy = openChain(heavyClock);
  feed(heavy, shared);
  const heavyBlocks = mineFast(heavy, heavyClock, addr('b'), heavyCount);
  heavyClock.t = tEnd;
  clock.t = tEnd + STEP;
  return { clock, light, heavy, shared, lightBlocks, heavyBlocks, heavyClock };
}

// The two chains are mined once. Each test gets its own node on the light chain.
let made: ReturnType<typeof build> | null = null;
function world() {
  made ??= build(12, 8, 7);
  const w = made;
  assert.ok(w.heavy.tip().height < w.light.tip().height, 'the heavier chain must be the shorter one');
  assert.ok(w.heavy.tip().chainWork > w.light.tip().chainWork, `the shorter chain must have more work: ${w.heavy.tip().chainWork} against ${w.light.tip().chainWork}`);
  const own = openChain(w.clock);
  feed(own, [...w.shared, ...w.lightBlocks]);
  return { ...w, own };
}

test('a peer with more work and fewer blocks: the node asks from the block it could not place and ends on the heavier chain', async () => {
  const w = world();
  const n = node(w.own);
  await n.p2p.start();
  try {
    const h = await peer(n.p2p.port, [...w.shared, ...w.heavyBlocks]);
    await waitFor(() => n.p2p.peers().length === 1, 2_000, "peer ready");
    // The shorter peer announces its tip. The node does not know the parent.
    h.send(w.heavyBlocks[w.heavyBlocks.length - 1]);
    await waitFor(() => toHex(w.own.tip().id) === toHex(w.heavy.tip().id), 5_000).catch(() => {});
    assert.equal(toHex(w.own.tip().id), toHex(w.heavy.tip().id), `the node stayed on the lighter chain. Asked from: ${h.asked.join(', ')}\n${n.text()}`);
    h.sock.destroy();
  } finally {
    await n.p2p.stop();
    w.own.close();
  }
});

// A connection that claims a huge height, never answers a getblocks, and dials again when it is let go.
function silent(port: number, state: { on: boolean; dials: number }): void {
  if (!state.on) return;
  state.dials++;
  const sock: Socket = tcpConnect({ host: '127.0.0.1', port });
  sock.on('error', () => {});
  sock.on('data', () => {});
  sock.once('connect', () => {
    sock.write(JSON.stringify({ type: 'hello', magic: regtest.magic, version: 1, height: 1_000_000, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'silent-' + Math.random() }) + '\n');
  });
  sock.once('close', () => setTimeout(() => silent(port, state), 10));
  const stop = setInterval(() => {
    if (state.on) return;
    clearInterval(stop);
    sock.destroy();
  }, 20);
}

// Review E, finding E2. Two connections that claim a huge height and never
// answer keep the sync place busy. The peer with the heavier chain is not
// taller, so the choice among taller peers never reached it. Now a peer that
// showed a block we could not place is noted and takes its turn in that choice.
test('E2: a peer with more work and fewer blocks gets the sync place while two silent connections claim a huge height and dial again', async () => {
  const w = world();
  const n = node(w.own, { syncTimeoutMs: 400 });
  await n.p2p.start();
  const state = { on: true, dials: 0 };
  try {
    silent(n.p2p.port, state);
    silent(n.p2p.port, state);
    await waitFor(() => n.lines.some((l) => l.startsWith('sync-start')), 2_000, 'a silent connection to get the sync place');
    const h = await peer(n.p2p.port, [...w.shared, ...w.heavyBlocks]);
    await waitFor(() => n.p2p.peers().length === 3, 2_000, 'three peers');
    h.send(w.heavyBlocks[w.heavyBlocks.length - 1]);
    await waitFor(() => toHex(w.own.tip().id) === toHex(w.heavy.tip().id), 8_000).catch(() => {});
    assert.equal(toHex(w.own.tip().id), toHex(w.heavy.tip().id), `the node stayed on the lighter chain. Asked from: ${h.asked.join(', ')}\n${n.text()}`);
    assert.ok(state.on && state.dials > 2, `the silent connections kept dialing: ${state.dials}`);
    h.sock.destroy();
  } finally {
    state.on = false;
    await new Promise((r) => setTimeout(r, 60));
    await n.p2p.stop();
    w.own.close();
  }
});
