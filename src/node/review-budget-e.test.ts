// Review E of the node-wide far fork budget (2026-12-20, night), after the
// fix round P1 to P10. Each FINDING test passes while its defect exists.
// Real ChainState, P2P on port 0, raw TCP on 127.0.0.1, the same scaffolding
// as review-budget-c.test.ts.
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
import { Clock, addr, feed, mine, openChain, regtest } from './testkit.ts';

const EMPTY = { farBurstMs: 1e-9, farShare: 1e-6 };

function node(chain: ChainState, opts: Partial<P2POptions> = {}) {
  const lines: string[] = [];
  const o: P2POptions = { chain, port: 0, retryMs: 100, log: (l) => lines.push(l), ...opts };
  const p2p = new P2P(o);
  return {
    p2p,
    opts: o,
    lines,
    count: (word: string) => lines.filter((l) => l.startsWith(word)).length,
    has: (text: string) => lines.some((l) => l.includes(text)),
    text: () => lines.join('\n'),
  };
}

type OnGetBlocks = (from: number, count: number, reply: (blocks: Block[]) => void) => void;

async function peer(port: number, height: number, o: { onGetBlocks?: OnGetBlocks } = {}) {
  const sock: Socket = tcpConnect({ host: '127.0.0.1', port });
  sock.setEncoding('utf8');
  sock.on('error', () => {});
  let buf = '';
  const reply = (blocks: Block[]) => {
    if (!sock.destroyed) sock.write(JSON.stringify({ type: 'blocks', blocks: blocks.map((b) => toHex(serializeBlock(b))) }) + '\n');
  };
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
      if (msg.type === 'getblocks') o.onGetBlocks?.(msg.fromHeight, msg.count, reply);
    }
  });
  const closed = new Promise<void>((r) => sock.once('close', () => r()));
  await new Promise<void>((r) => sock.once('connect', () => r()));
  sock.write(JSON.stringify({ type: 'hello', magic: regtest.magic, version: 1, height, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'peer-' + Math.random() }) + '\n');
  return {
    sock,
    closed,
    send: (b: Block) => {
      if (!sock.destroyed) sock.write(JSON.stringify({ type: 'block', hex: toHex(serializeBlock(b)) }) + '\n');
    },
  };
}

// Answers every getblocks, in order, `delay` milliseconds after it came.
const serveSlow =
  (chain: Block[], delay: number, max = 50): OnGetBlocks =>
  (from, count, reply) => {
    const at = from - chain[0].header.height;
    setTimeout(() => reply(at < 0 ? [] : chain.slice(at, at + Math.min(count, max))), delay);
  };

// FINDING E1 (medium). The second cut parts an honest peer that answers every
// request, well inside the getblocks timeout. A turn holder that misses its
// first answer deadline is cut and keeps one request outstanding (cutAt). Its
// next turn can come at once (the cut hands the turn on, and the next cut or a
// work turn hands it back), and that turn's deadline is the old turnMs again,
// counted from the new request. If the late answer of the first request has
// not arrived by then, cut() sees cutAt still set and calls noAnswer: the peer
// is parted and its address key is marked slow for 10 minutes. So any honest
// peer whose answer takes more than about twice farTurnMaxMs (4 s on main,
// against a 20 s getblocks timeout) is parted whenever another peer waits. On
// the new connection turnMs is 0 again, so it happens again, and the node can
// stay on the lighter chain while any other peer keeps waiting.
// Right behaviour: a peer is let go for silence only when a request has gone
// unanswered for the getblocks timeout. A second cut before that should cut
// again (keeping the older cutAt), not part.
// FIXED E1 (lead, 2026-12-20): a cut no longer parts a peer. Its request stays
// open, its next turn from the same height waits for that answer, and a peer is
// let go for silence only when a request has been open for the whole getblocks
// timeout. The scenario is the reviewer's: two peers that answer every request
// after 1 s, a 300 ms turn limit, a 5 s getblocks timeout.
test('FIXED E1: two honest peers that answer every getblocks in 1 s are both read to the end, and neither is let go', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const mk = (name: string, tag: number) => {
    const c = openChain(clock);
    feed(c, own.slice(0, 20));
    const out = mine(c, clock, addr(name), 30, tag);
    c.close();
    return out;
  };
  const f1 = mk('x', 3);
  const f2 = mk('y', 4);
  const an = node(a, { ...EMPTY, farTurnMaxMs: 300, syncTimeoutMs: 5000 });
  await an.p2p.start();
  const socks: Socket[] = [];
  // The heights each peer was asked from.
  const froms: Record<string, number[]> = { p1: [], p2: [] };
  const track =
    (name: string, chain: Block[]): OnGetBlocks =>
    (f, c, r) => {
      froms[name].push(f);
      serveSlow(chain, 1000)(f, c, r);
    };
  try {
    const p1 = await peer(an.p2p.port, 0, { onGetBlocks: track('p1', f1) });
    const p2 = await peer(an.p2p.port, 0, { onGetBlocks: track('p2', f2) });
    socks.push(p1.sock, p2.sock);
    await waitFor(() => an.p2p.peers().length === 2, 2000, 'peers ready');
    p1.send(f1[0]);
    await waitFor(() => an.p2p.farStats().spentMs > 0, 2000, 'the first block to be checked');
    p1.send(f1[1]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'peer 1 to wait');
    p2.send(f2[0]);
    await waitFor(() => an.p2p.farStats().waiting === 2, 2000, 'peer 2 to wait');
    an.opts.farShare = 0.5;
    an.opts.farBurstMs = 1000;
    // Each fork ends at height 50. A request from 51 means the node has read it all.
    const done = () => froms.p1.includes(51) && froms.p2.includes(51);
    await waitFor(done, 25_000, `both forks read to the end: p1 ${froms.p1.join(' ')} p2 ${froms.p2.join(' ')}\n${an.text()}`);
    assert.equal(an.count('peer-dropped'), 0, an.text());
    assert.equal(an.has('no answer to getblocks'), false, an.text());
    // An answer is thrown away once at most per peer: no height was asked for more than twice.
    for (const name of ['p1', 'p2']) {
      const q = froms[name];
      const most = Math.max(...q.map((f) => q.filter((g) => g === f).length));
      assert.ok(most <= 2, `${name} was asked ${most} times from one height: ${q.join(' ')}`);
    }
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
  }
});
