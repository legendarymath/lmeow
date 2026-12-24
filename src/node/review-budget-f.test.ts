// Review F of the node-wide far fork budget (2026-12-20, night), after the
// fix round for E1, E2, E3 and the heavier shorter chain. Each FINDING test
// passes while its defect exists. Real ChainState, P2P on port 0, raw TCP on
// 127.0.0.1, the same scaffolding as review-budget-e.test.ts.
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
  await new Promise<void>((r) => sock.once('connect', () => r()));
  sock.write(JSON.stringify({ type: 'hello', magic: regtest.magic, version: 1, height, tipId: '00'.repeat(32), listenPort: 0, nodeId: 'peer-' + Math.random() }) + '\n');
  return {
    sock,
    send: (b: Block) => {
      if (!sock.destroyed) sock.write(JSON.stringify({ type: 'block', hex: toHex(serializeBlock(b)) }) + '\n');
    },
  };
}

// FINDING F1 (medium, liveness). The E3 fix sets farKind = 'age' on every cut.
// The cut hands on at once, so the next turn is an age turn again, and the
// turn after a silent peer's cut is never a work turn. With k silent waiters
// the age turns run through all of them in a row, each costing one allowance,
// before the peer with real work comes round. Before the fix a real fork got
// at least every second turn (the promise in the nextWaiter comment): after
// each silent turn came a work turn, which it wins. Now it gets two turns in
// k + 2. Here four silent peers and one honest peer with a far fork: the gap
// between two turns of the honest peer reaches about four allowances (1200 ms)
// instead of one (300 ms). The silent peers cost a cheap far header each and
// redial after the getblocks timeout, so k is the attacker's choice.
// Right behaviour: leave the cut peer out of the immediate hand on only. For
// example in cut, set farKind to 'age' only when nextWaiter(this.farKind) is
// the peer just cut, so the alternation of work and age turns stays as it was.
// FIXED F1 (lead, 2026-12-20): cut makes the next turn an age turn only when a
// work turn would go straight back to the peer just cut. Otherwise work and
// age turns go on taking turns, and the real fork wins every work turn.
test('FIXED F1: with four silent waiters, a peer with real work still gets every second turn', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  const mk = (name: string, tag: number, n: number) => {
    const c = openChain(clock);
    feed(c, own.slice(0, 20));
    const out = mine(c, clock, addr(name), n, tag);
    c.close();
    return out;
  };
  const real = mk('real', 3, 30);
  const junk = [mk('s1', 5, 1), mk('s2', 6, 1), mk('s3', 7, 1), mk('s4', 8, 1)];
  // Round 7: five peers from 127.0.0.1, so the cap of 4 inbound per address is set high.
  const an = node(a, { ...EMPTY, farTurnMaxMs: 300, syncTimeoutMs: 60_000, inboundPerAddress: 64 });
  await an.p2p.start();
  const socks: Socket[] = [];
  // When the honest peer was asked, and from where.
  const asked: { t: number; from: number }[] = [];
  const honest: OnGetBlocks = (from, count, reply) => {
    asked.push({ t: performance.now(), from });
    const at = from - real[0].header.height;
    // One block per answer, 120 ms after the request: two or three answers fit in a 300 ms turn.
    setTimeout(() => reply(at < 0 ? [] : real.slice(at, at + 1)), 120);
  };
  try {
    const h = await peer(an.p2p.port, 0, { onGetBlocks: honest });
    socks.push(h.sock);
    await waitFor(() => an.p2p.peers().length === 1, 2000, 'honest peer ready');
    h.send(real[0]);
    await waitFor(() => an.p2p.farStats().spentMs > 0, 2000, 'the first block to be weighed');
    h.send(real[1]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'honest peer to wait');
    for (let i = 0; i < junk.length; i++) {
      // Silent: never answers a getblocks.
      const s = await peer(an.p2p.port, 0);
      socks.push(s.sock);
      await waitFor(() => an.p2p.peers().length === i + 2, 2000, 'silent peer ready');
      s.send(junk[i][0]);
      await waitFor(() => an.p2p.farStats().waiting === i + 2, 2000, `silent peer ${i + 1} to wait`);
    }
    an.opts.farShare = 0.5;
    an.opts.farBurstMs = 1000;
    // Watch until the honest peer has had a good number of requests.
    await waitFor(() => asked.length >= 14, 20_000, `honest peer asked: ${asked.map((x) => x.from).join(' ')}\n${an.text()}`);
    assert.equal(an.count('peer-dropped'), 0, an.text());
    const gaps = asked.slice(1).map((x, i) => x.t - asked[i].t);
    const most = Math.max(...gaps);
    console.log(`gaps between requests to the honest peer (ms): ${gaps.map((g) => g.toFixed(0)).join(' ')}`);
    // One silent turn between two honest turns is about 300 ms plus the 120 ms answer.
    // Two silent turns in a row would be 720 ms and more.
    assert.ok(most < 700, `largest gap ${most.toFixed(0)} ms, gaps ${gaps.map((g) => g.toFixed(0)).join(' ')}`);
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
  }
});

// Review E, finding E3, which had no test of its own. A peer that is cut must
// not get the turn straight back. Three waiting peers: z has the highest rank
// and a short fork that it shows to the end, x is silent and outranks y, y is
// honest. The first turn is a work turn and goes to z. The second is an age
// turn and goes to x, the oldest waiter. x is cut. The next turn would be a
// work turn, and x would win it. It must go to y.
test('E3: after a cut, the turn does not go straight back to the peer that was cut, though it ranks highest', async () => {
  const clock = new Clock();
  const a = openChain(clock);
  const own = mine(a, clock, addr('a'), 40, 1);
  // Two forks from the first block on. Their headers carry more difficulty than those of a late fork.
  const fromStart = (name: string, tag: number, n: number) => {
    const c = openChain(clock);
    const out = mine(c, clock, addr(name), n, tag);
    c.close();
    return out;
  };
  const zf = fromStart('z', 11, 3);
  const xf = fromStart('x', 12, 1);
  const c = openChain(clock);
  feed(c, own.slice(0, 20));
  const yf = mine(c, clock, addr('y'), 30, 13);
  c.close();
  assert.ok(xf[0].header.difficulty > yf[0].header.difficulty, 'x must outrank y');
  const an = node(a, { ...EMPTY, farTurnMaxMs: 300, syncTimeoutMs: 60_000 });
  await an.p2p.start();
  const socks: Socket[] = [];
  const names = new Map<number, string>();
  const turns: string[] = [];
  const inner = an.p2p as any;
  const give = inner.giveTurn;
  inner.giveTurn = function (p: any) {
    turns.push(names.get(p.socket.remotePort) ?? '?');
    return give.call(this, p);
  };
  const serveAll =
    (chain: Block[]): OnGetBlocks =>
    (from, count, reply) => {
      const at = from - chain[0].header.height;
      reply(at < 0 ? [] : chain.slice(at, at + count));
    };
  try {
    const z = await peer(an.p2p.port, 0, { onGetBlocks: serveAll(zf) });
    const x = await peer(an.p2p.port, 0);
    const y = await peer(an.p2p.port, 0, { onGetBlocks: serveAll(yf) });
    socks.push(z.sock, x.sock, y.sock);
    names.set(z.sock.localPort!, 'z');
    names.set(x.sock.localPort!, 'x');
    names.set(y.sock.localPort!, 'y');
    await waitFor(() => an.p2p.peers().length === 3, 2000, 'peers ready');
    // z has one block weighed, which empties the bucket, and waits with the next.
    z.send(zf[0]);
    await waitFor(() => an.p2p.farStats().spentMs > 0, 2000, 'the first block to be weighed');
    z.send(zf[1]);
    await waitFor(() => an.p2p.farStats().waiting === 1, 2000, 'z to wait');
    x.send(xf[0]);
    await waitFor(() => an.p2p.farStats().waiting === 2, 2000, 'x to wait');
    y.send(yf[0]);
    await waitFor(() => an.p2p.farStats().waiting === 3, 2000, 'y to wait');
    an.opts.farShare = 0.5;
    an.opts.farBurstMs = 1000;
    await waitFor(() => turns.length >= 3, 10_000, `three turns: ${turns.join(' ')}\n${an.text()}`);
    assert.deepEqual(turns.slice(0, 3), ['z', 'x', 'y'], turns.join(' '));
    assert.equal(an.count('peer-dropped'), 0, an.text());
  } finally {
    for (const s of socks) s.destroy();
    await an.p2p.stop();
    a.close();
  }
});
