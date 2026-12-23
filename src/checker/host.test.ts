// The host and the node's watch, against the stand-in (the reference behind
// the same bytes as lmeow-check). Each test starts its own child processes and
// stops them before it ends.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COIN, blockId, devSecretKeys, serializeBlock, signReserveRelease, signTransfer, tagged, toHex, utf8 } from '../core/index.ts';
import type { Block, BlockHeader, Bytes } from '../core/index.ts';
import { ChainState } from '../node/chain.ts';
import type { ChainWatch } from '../node/chain.ts';
import { CheckerWatch, FINDINGS_FILE, FLAG_FILE, clearCheckerFlag } from '../node/checker-watch.ts';
import type { StoredFinding } from '../node/checker-watch.ts';
import { Clock, STEP, addr, extra, forgeBlock, mineOne, regtest, tempDir, testKey } from '../node/testkit.ts';
import type { WatchEvent } from './host.ts';

const STAND_IN = fileURLToPath(new URL('./stand-in.ts', import.meta.url));
const FEE = COIN / 10n;
const reserve = devSecretKeys(regtest).reserve;

function command(...args: string[]): string[] {
  return [process.execPath, STAND_IN, ...args];
}

interface Rig {
  chain: ChainState;
  clock: Clock;
  watch: CheckerWatch;
  events: { name: string; payload: unknown }[];
  logs: string[];
}

function rig(args: string[], dataDir = ':memory:', restartDelayMs = 0, timeoutMs = 20_000): Rig {
  const clock = new Clock();
  const logs: string[] = [];
  const watch = new CheckerWatch({ params: regtest, command: command(...args), dataDir, timeoutMs, restartDelayMs, log: (l) => logs.push(l) });
  const chain = ChainState.open({ params: regtest, dataDir: dataDir === ':memory:' ? ':memory:' : join(dataDir, 'chain'), now: clock.now, watch });
  watch.attach(chain);
  const events: { name: string; payload: unknown }[] = [];
  for (const name of ['checker-disagreement', 'checker-down', 'checker-ok']) watch.on(name, (payload) => events.push({ name, payload }));
  return { chain, clock, watch, events, logs };
}

async function close(r: Rig): Promise<void> {
  await r.watch.stop();
  r.chain.close();
}

let burnCounter = 0;
// A block with a release to `to`, and a transfer when `from` has coins.
function busyBlock(r: Rig, n: number): void {
  const alice = testKey('host-alice');
  const nonce = r.chain.account(reserve.address).nonce;
  const tickets = 10_000_000n;
  const burnId = tagged('host-burn', utf8(String(burnCounter++))).slice();
  const burn64 = new Uint8Array(64);
  burn64.set(burnId);
  r.chain.addTx(signReserveRelease(regtest, reserve, { nonce, to: alice.address, amount: tickets * regtest.pawsPerTicketUnit, burnId: burn64, burnTickets: tickets }));
  if (r.chain.account(alice.address).balance > COIN) {
    r.chain.addTx(signTransfer(regtest, alice, { nonce: r.chain.account(alice.address).nonce, to: addr(`host-bob-${n}`), amount: COIN / 100n, fee: FEE }));
  }
  const { result } = mineOne(r.chain, r.clock, addr('host-miner'), n);
  assert.equal(result.status, 'accepted');
}

function headersTo(chain: ChainState, height: number): BlockHeader[] {
  const out: BlockHeader[] = [];
  for (let h = Math.max(0, height - 90); h <= height; h++) out.push(chain.headerAt(h)!);
  return out;
}

async function waitFor(cond: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('a clean chain with a reorg and a refused block agrees throughout', async () => {
  const r = rig([]);
  const rolled: WatchEvent[][] = [];
  const orig = r.watch.batch.bind(r.watch);
  r.watch.batch = (events, rolledBack) => {
    if (rolledBack) rolled.push(events);
    orig(events, rolledBack);
  };
  try {
    for (let i = 0; i < 3; i++) busyBlock(r, i);
    await r.watch.start();
    assert.equal(r.watch.status().state, 'live');
    assert.equal(r.watch.status().compared, 3, 'the replay compared the three stored blocks');
    for (let i = 3; i < 6; i++) busyBlock(r, i);
    // A fork from height 4 with two blocks beats the tip at 6? It needs three blocks: 5', 6', 7'.
    const forkAt = 4;
    let prev = headersTo(r.chain, forkAt);
    const fork: Block[] = [];
    for (let i = 0; i < 3; i++) {
      r.clock.t += STEP;
      const b = forgeBlock(regtest, prev, addr('host-fork-miner'), [], r.clock.t);
      fork.push(b);
      prev = [...prev, b.header].slice(-91);
    }
    for (const b of fork) r.chain.acceptBlock(b);
    assert.equal(toHex(r.chain.tip().id), toHex(blockId(fork[2].header)), 'the node switched to the fork');
    // A block the node refuses on its tip: a wrong difficulty.
    r.clock.t += STEP;
    const bad = forgeBlock(regtest, headersTo(r.chain, r.chain.tip().height), addr('host-miner'), [], r.clock.t);
    const res = r.chain.acceptBlock({ header: { ...bad.header, difficulty: bad.header.difficulty + 1n }, txs: [] });
    assert.equal(res.status, 'rejected');
    // A branch whose second block fails the ledger: the node undoes its tip,
    // applies the first branch block, refuses the second and rolls back.
    const tipH = r.chain.tip().height;
    let prev2 = headersTo(r.chain, tipH - 1);
    r.clock.t += STEP;
    const f1 = forgeBlock(regtest, prev2, addr('host-f1'), [], r.clock.t);
    prev2 = [...prev2, f1.header];
    const alice = testKey('host-alice');
    const badTx = signTransfer(regtest, alice, { nonce: r.chain.account(alice.address).nonce, to: addr('host-x'), amount: 1n, fee: FEE });
    badTx.signature = badTx.signature.slice();
    badTx.signature[10] ^= 1;
    r.clock.t += STEP;
    const f2 = forgeBlock(regtest, prev2, addr('host-f2'), [badTx], r.clock.t);
    r.chain.acceptBlock(f1);
    const r2 = r.chain.acceptBlock(f2);
    assert.equal(r2.status, 'rejected');
    assert.equal((r2 as { code: string }).code, 'bad-signature');
    busyBlock(r, 9);
    await r.watch.idle();
    const st = r.watch.status();
    assert.equal(st.state, 'live');
    assert.equal(st.disagreement, null);
    assert.equal(st.lesser, 0);
    assert.equal(st.compared, st.agreed);
    // At least: 3 replayed, 3 live, 3 fork blocks, 2 refused, 1 more.
    assert.ok(st.compared >= 12, `compared ${st.compared}`);
    assert.equal(st.skipped, 0);
    // The rolled back switch reached the host: its events end with the refused block.
    assert.equal(rolled.length, 1);
    assert.equal(rolled[0][rolled[0].length - 1].kind, 'refuse');
    assert.ok(rolled[0].some((e) => e.kind === 'apply'), 'the branch block before the bad one was applied first');
    assert.equal(st.height, r.chain.tip().height);
    assert.deepEqual(r.events.map((e) => e.name), ['checker-ok']);
  } finally {
    await close(r);
  }
});

test('a checker with a wrong D at one height gives exactly one disagreement, with its record', async () => {
  const dir = tempDir();
  const r = rig(['--wrong-d-height', '4'], dir.dir);
  try {
    for (let i = 0; i < 2; i++) busyBlock(r, i);
    await r.watch.start();
    for (let i = 2; i < 7; i++) busyBlock(r, i);
    await r.watch.idle();
    const dis = r.events.filter((e) => e.name === 'checker-disagreement');
    assert.equal(dis.length, 1);
    const f = dis[0].payload as StoredFinding;
    assert.equal(f.height, 4);
    assert.equal(f.kind, 'disagreement');
    assert.equal(f.blockId, toHex(r.chain.headerAt(4) ? blockId(r.chain.headerAt(4)!) : new Uint8Array()));
    assert.match(f.what, /ledgers after it differ/);
    assert.equal(f.node?.status, 'ok');
    assert.equal(f.checker?.status, 'ok');
    assert.notEqual((f.node as { d: string }).d, (f.checker as { d: string }).d);
    const st = r.watch.status();
    assert.equal(st.state, 'halted');
    assert.equal(st.disagreement?.height, 4);
    // The record on disk, with the block's bytes beside it.
    const lines = readFileSync(join(dir.dir, FINDINGS_FILE), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const rec = JSON.parse(lines[0]) as StoredFinding;
    const bytes = readFileSync(join(dir.dir, rec.blockFile!));
    assert.equal(toHex(bytes), toHex(serializeBlock(r.chain.blockAt(4)!)));
    assert.ok(existsSync(join(dir.dir, FLAG_FILE)));
    assert.equal(r.logs.filter((l) => l.startsWith('CHECKER DISAGREEMENT')).length, 1);
    // The node went on: it never waited for the checker or changed its tip.
    assert.equal(r.chain.tip().height, 7);
    // The flag stays until it is cleared.
    await close(r);
    assert.equal(clearCheckerFlag(dir.dir)?.height, 4);
    assert.equal(existsSync(join(dir.dir, FLAG_FILE)), false);
  } finally {
    await r.watch.stop();
    dir.remove();
  }
});

test('a checker that accepts a block the node refuses gives one disagreement; another code is only a lesser finding', async () => {
  const r = rig(['--accept-refused']);
  const r2 = rig(['--refuse-code', 'bad-pow']);
  try {
    for (const x of [r, r2]) {
      busyBlock(x, 0);
      await x.watch.start();
      x.clock.t += STEP;
      const b = forgeBlock(regtest, headersTo(x.chain, x.chain.tip().height), addr('host-miner'), [], x.clock.t);
      const res = x.chain.acceptBlock({ header: { ...b.header, version: 2 }, txs: [] });
      assert.equal(res.status, 'rejected');
      await x.watch.idle();
    }
    const dis = r.events.filter((e) => e.name === 'checker-disagreement');
    assert.equal(dis.length, 1);
    assert.match((dis[0].payload as StoredFinding).what, /node refused the block with bad-version and the checker accepted it/);
    assert.equal(r2.events.filter((e) => e.name === 'checker-disagreement').length, 0);
    const st2 = r2.watch.status();
    assert.equal(st2.lesser, 1);
    assert.equal(st2.state, 'live');
    assert.equal(r2.watch.findings[0].kind, 'lesser');
    assert.equal((r2.watch.findings[0].checker as { code: string }).code, 'bad-pow');
  } finally {
    await close(r);
    await close(r2);
  }
});

test('a killed checker gives checker-down, and after restart and replay it agrees again', async () => {
  const r = rig([], ':memory:', 200);
  try {
    for (let i = 0; i < 2; i++) busyBlock(r, i);
    await r.watch.start();
    const pid = r.watch.childPid()!;
    process.kill(pid);
    await waitFor(() => r.events.some((e) => e.name === 'checker-down'));
    assert.equal((r.events.find((e) => e.name === 'checker-down')!.payload as { reason: string }).reason, 'exited');
    // The node goes on while the checker is down.
    busyBlock(r, 2);
    await waitFor(() => r.events.filter((e) => e.name === 'checker-ok').length === 2);
    busyBlock(r, 3);
    await r.watch.idle();
    const st = r.watch.status();
    assert.equal(st.state, 'live');
    assert.equal(st.restarts, 1);
    assert.equal(st.height, 4);
    assert.equal(st.disagreement, null);
    assert.equal(st.compared, st.agreed);
  } finally {
    await close(r);
  }
});

test('no answer in time and bytes that are no answer are each their own checker-down', async () => {
  const hang = rig(['--hang-after', '3'], ':memory:', 0, 1500);
  const garble = rig(['--garble-after', '3']);
  try {
    for (const x of [hang, garble]) {
      busyBlock(x, 0);
      await x.watch.start();
      busyBlock(x, 1);
      await x.watch.idle();
    }
    assert.equal(hang.watch.status().state, 'down');
    assert.equal(hang.watch.status().down, 'timeout');
    assert.equal(garble.watch.status().down, 'garbled');
    for (const x of [hang, garble]) {
      assert.equal(x.events.filter((e) => e.name === 'checker-disagreement').length, 0);
      assert.equal(x.chain.tip().height, 2);
    }
  } finally {
    await close(hang);
    await close(garble);
  }
});

test('the node with no checker takes the same path as before', () => {
  // Two nodes get the same blocks. One has no watch (the default), the other a
  // watch that only records. Every answer and every state agree.
  const seen: WatchEvent[] = [];
  const recorder: ChainWatch = { batch: (events) => seen.push(...events) };
  const c1 = new Clock();
  const c2 = new Clock();
  const a = ChainState.open({ params: regtest, dataDir: ':memory:', now: c1.now });
  const b = ChainState.open({ params: regtest, dataDir: ':memory:', now: c2.now, watch: recorder });
  try {
    const blocks: Block[] = [];
    for (let i = 0; i < 4; i++) {
      const { block, result } = mineOne(a, c1, addr('host-miner'), i);
      assert.equal(result.status, 'accepted');
      blocks.push(block);
    }
    let prev = headersTo(a, 2);
    for (let i = 0; i < 3; i++) {
      c1.t += STEP;
      const f = forgeBlock(regtest, prev, addr('host-fork'), [], c1.t);
      blocks.push(f);
      prev = [...prev, f.header];
    }
    c2.t = c1.t;
    const ra = blocks.map((x) => a.acceptBlock(x));
    const rb = blocks.map((x) => b.acceptBlock(x));
    assert.deepEqual(rb.slice(4), ra.slice(4));
    assert.equal(toHex(a.tip().id), toHex(b.tip().id));
    assert.equal(a.tip().height, 5);
    assert.ok(seen.some((e) => e.kind === 'undo'));
    void extra;
  } finally {
    a.close();
    b.close();
  }
});

test('a work header that is not the node\'s is a disagreement of kind work-header, with both headers', async () => {
  const dir = tempDir();
  const r = rig(['--wrong-work-header-height', '3'], dir.dir);
  try {
    for (let i = 0; i < 2; i++) busyBlock(r, i);
    await r.watch.start();
    for (let i = 2; i < 5; i++) busyBlock(r, i);
    await r.watch.idle();
    const dis = r.events.filter((e) => e.name === 'checker-disagreement');
    assert.equal(dis.length, 1);
    const f = dis[0].payload as StoredFinding;
    assert.equal(f.kind, 'work-header');
    assert.equal(f.height, 3);
    assert.equal(f.nodeWorkHeader!.length, 160);
    assert.equal(f.checkerWorkHeader!.length, 160);
    assert.notEqual(f.nodeWorkHeader, f.checkerWorkHeader);
    assert.equal(r.watch.status().state, 'halted');
    assert.equal(r.watch.status().disagreement?.kind, 'work-header');
    const lines = readFileSync(join(dir.dir, FINDINGS_FILE), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const rec = JSON.parse(lines[0]) as StoredFinding;
    assert.equal(toHex(readFileSync(join(dir.dir, rec.blockFile!))), toHex(serializeBlock(r.chain.blockAt(3)!)));
  } finally {
    await close(r);
    dir.remove();
  }
});

test('a BAD answer to a well formed request is checker down with reason bad, and a bad-answer record', async () => {
  const dir = tempDir();
  // INIT and the two replayed blocks (PREPARE and APPLY each) are answered, then BAD.
  const r = rig(['--bad-after', '5'], dir.dir);
  try {
    for (let i = 0; i < 2; i++) busyBlock(r, i);
    await r.watch.start();
    busyBlock(r, 2);
    await r.watch.idle();
    const st = r.watch.status();
    assert.equal(st.state, 'down');
    assert.equal(st.down, 'bad');
    assert.equal(st.disagreement, null);
    assert.equal(r.events.filter((e) => e.name === 'checker-disagreement').length, 0);
    assert.equal(r.events.filter((e) => e.name === 'checker-down').length, 1);
    const rec = JSON.parse(readFileSync(join(dir.dir, FINDINGS_FILE), 'utf8').trim()) as StoredFinding;
    assert.equal(rec.kind, 'bad-answer');
    assert.equal(rec.requestKind, 2);
    assert.equal(rec.height, 3);
    assert.equal(toHex(readFileSync(join(dir.dir, rec.blockFile!))), toHex(serializeBlock(r.chain.blockAt(3)!)));
    assert.equal(existsSync(join(dir.dir, FLAG_FILE)), false);
  } finally {
    await close(r);
    dir.remove();
  }
});

void ([] as Bytes[]);
