// Round 6: a handed out block stays submittable. What the bridge believes about the tip only
// decides the next block an address gets, and the node judges every submit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeAddress, sha3 } from '../core/index.ts';
import { entryBytes } from './auxblocks.ts';
import { NodeClient } from './node.ts';
import { poolProof, rig, RpcFault } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let people = 0;
function someone(r: Rig): string {
  return encodeAddress(r.params, sha3(new TextEncoder().encode(`cache miner ${++people}`)));
}

async function until(f: () => boolean, what: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(2);
  }
}

type Ev = 'sA' | 'sB' | 'tA' | 'tB' | 'M';

// Every order of the five events in which each call's status comes before its template, and A's
// template before B's: the cache builds one block at a time, so B's build waits for A's.
function orders(): Ev[][] {
  const evs: Ev[] = ['sA', 'sB', 'tA', 'tB', 'M'];
  const out: Ev[][] = [];
  const perm = (left: Ev[], acc: Ev[]) => {
    if (left.length === 0) {
      const at = (e: Ev) => acc.indexOf(e);
      if (at('sA') < at('tA') && at('tA') < at('tB') && at('sB') < at('tB')) out.push(acc);
      return;
    }
    for (let i = 0; i < left.length; i++) perm([...left.slice(0, i), ...left.slice(i + 1)], [...acc, left[i]]);
  };
  perm(evs, []);
  return out;
}

interface Held {
  kind: 's' | 't';
  go: () => void;
}

// Runs one order. `same`: both calls pay the same address. `submit`: which block is submitted.
async function runOrder(order: Ev[], same: boolean, submit: 'A' | 'B'): Promise<string> {
  const r = await rig();
  const realStatus = NodeClient.prototype.status;
  const realTemplate = NodeClient.prototype.template;
  try {
    const addrA = someone(r);
    const addrB = same ? addrA : someone(r);
    // A block for the address is cached, then a new tip makes the next calls build.
    await r.rpcNow('createauxblock', addrA);
    if (!same) await r.rpcNow('createauxblock', addrB);
    r.node.mine(1);
    const held: Held[] = [];
    let templates = 0;
    let armed = true;
    NodeClient.prototype.status = async function (this: NodeClient) {
      if (!armed) return realStatus.call(this);
      // The bridge numbers the read now, and the node answers when the test lets it.
      const seq = this.readMark();
      await new Promise<void>((go) => held.push({ kind: 's', go }));
      const s = await realStatus.call(this);
      return { ...s, readSeq: seq };
    };
    NodeClient.prototype.template = async function (this: NodeClient, ...a: Parameters<typeof realTemplate>) {
      templates++;
      if (!armed) return realTemplate.apply(this, a);
      await new Promise<void>((go) => held.push({ kind: 't', go }));
      return realTemplate.apply(this, a);
    };
    let doneB = false;
    const callA = r.rpcNow('createauxblock', addrA);
    await until(() => held.length === 1, 'the status read of A');
    const callB = r.rpcNow('createauxblock', addrB).finally(() => (doneB = true));
    await until(() => held.length === 2, 'the status read of B');
    const statusOf = { sA: held[0], sB: held[1] } as Record<string, Held>;
    let tSeen = 0;
    for (const e of order) {
      if (e === 'M') {
        r.node.mine(1);
        continue;
      }
      if (e === 'sA' || e === 'sB') {
        statusOf[e].go();
        continue;
      }
      // A template request: the next held template, unless B took A's block and asked for none.
      if (e === 'tB' && doneB) continue;
      await until(() => held.filter((h) => h.kind === 't').length > tSeen || (e === 'tB' && doneB), `the template of ${e}`);
      if (e === 'tB' && doneB && held.filter((h) => h.kind === 't').length === tSeen) continue;
      held.filter((h) => h.kind === 't')[tSeen++].go();
    }
    const a = await callA;
    const b = await callB;
    armed = false;
    for (const h of held) h.go();
    const tip = r.node.tip().id;
    const pick = submit === 'A' ? a : b;
    let out: string;
    try {
      out = String(await r.rpcNow('submitauxblock', pick.hash, poolProof(r.params, pick.hash, r.node.difficulty)));
    } catch (e) {
      out = e instanceof RpcFault ? `error ${e.code}` : String(e);
    }
    // A block on the real tip is taken. Any other block is judged by the node, never lost by the bridge.
    if (pick.previousblockhash === tip) assert.equal(out, 'true', `${order.join(' ')} same=${same}: the block of ${submit} is on the tip`);
    else assert.equal(out, 'error -8', `${order.join(' ')} same=${same}: the block of ${submit} is on an old tip`);
    // Two calls build at most two templates. After the run, the tip as the bridge knows it may be
    // wrong for one call per address: each address gets the right block within one more template.
    assert.ok(templates <= 2, `${templates} templates`);
    if (out !== 'true') {
      const before = templates;
      const x1 = await r.rpcNow('createauxblock', addrA);
      const x2 = await r.rpcNow('createauxblock', addrA);
      assert.equal(x1.hash, x2.hash);
      assert.equal(x1.previousblockhash, r.node.tip().id);
      assert.ok(templates - before <= 1, `${templates - before} more templates`);
    }
    return `${order.join(' ')} same=${same} ${submit}: ${out}`;
  } finally {
    NodeClient.prototype.status = realStatus;
    NodeClient.prototype.template = realTemplate;
    await r.close();
  }
}

test('cache: two createauxblock calls across a new block, every order of their status and template answers, each block judged by the node', async () => {
  const all = orders();
  assert.equal(all.length, 15, 'the orders are listed, not sampled');
  const seen: string[] = [];
  for (const order of all) for (const same of [false, true]) for (const submit of ['A', 'B'] as const) seen.push(await runOrder(order, same, submit));
  assert.equal(seen.length, 60);
});

test('cache: the reader\'s case, a status read numbered after a template request but answered first, keeps the block of the new tip', async () => {
  const r = await rig();
  const realTemplate = NodeClient.prototype.template;
  try {
    const addr = someone(r);
    await r.rpcNow('createauxblock', addr);
    let open!: () => void;
    const gate = new Promise<void>((res) => (open = res));
    let k = 0;
    NodeClient.prototype.template = async function (this: NodeClient, ...a: Parameters<typeof realTemplate>) {
      if (++k === 1) await gate;
      return realTemplate.apply(this, a);
    };
    r.node.mine(1);
    const callA = r.rpcNow('createauxblock', addr);
    await sleep(100);
    const callB = r.rpcNow('createauxblock', addr);
    await sleep(100);
    r.node.mine(1);
    open();
    const a = await callA;
    await callB;
    NodeClient.prototype.template = realTemplate;
    assert.equal(a.previousblockhash, r.node.tip().id);
    assert.equal(await r.rpcNow('submitauxblock', a.hash, poolProof(r.params, a.hash, r.node.difficulty)), true);
  } finally {
    NodeClient.prototype.template = realTemplate;
    await r.close();
  }
});

test('cache: an entry at the height bound, a block below the latest template height goes and one at it stays', async () => {
  const r = await rig();
  try {
    const x = await r.rpcNow('createauxblock', someone(r));
    const y = await r.rpcNow('createauxblock', someone(r));
    assert.equal(r.bridge.cache.size().blocks, 2, 'two blocks at the same height both stay');
    r.node.mine(1);
    const z = await r.rpcNow('createauxblock', someone(r));
    assert.equal(z.height, x.height + 1);
    assert.equal(r.bridge.cache.size().blocks, 1, 'the blocks one height below went');
    let calls = 0;
    const real = NodeClient.prototype.submitAux;
    NodeClient.prototype.submitAux = async function (this: NodeClient, ...a: Parameters<typeof real>) {
      calls++;
      return real.apply(this, a);
    };
    try {
      await assert.rejects(r.rpcNow('submitauxblock', y.hash, poolProof(r.params, y.hash, r.node.difficulty)), (e: unknown) => e instanceof RpcFault && e.code === -8);
      assert.equal(calls, 0, 'outside the bound the bridge answers itself');
      assert.equal(await r.rpcNow('submitauxblock', z.hash, poolProof(r.params, z.hash, r.node.difficulty)), true);
      assert.equal(calls, 1);
    } finally {
      NodeClient.prototype.submitAux = real;
    }
  } finally {
    await r.close();
  }
});

test('cache: a block on an older tip inside the bound goes to the node, and the node\'s answer decides', async () => {
  const r = await rig();
  try {
    const x = await r.rpcNow('createauxblock', someone(r));
    // The node drops its templates without a new tip: the bridge does not know until a submit.
    r.node.templates.dropAll();
    await assert.rejects(r.rpcNow('submitauxblock', x.hash, poolProof(r.params, x.hash, r.node.difficulty)), (e: unknown) => e instanceof RpcFault && e.code === -8);
    assert.equal(r.bridge.cache.size().blocks, 0, 'the node said it has no template, so the block goes');
  } finally {
    await r.close();
  }
});

test('cache: the byte cap of old blocks never drops a block of the current tip (round 7, D6)', async () => {
  const probe = await rig();
  let one: number;
  try {
    await probe.rpcNow('createauxblock', someone(probe));
    one = probe.bridge.cache.size().bytes;
  } finally {
    await probe.close();
  }
  const r = await rig({ cache: { maxBytes: 3 * one } });
  try {
    const blocks = [];
    for (let i = 0; i < 5; i++) blocks.push(await r.rpcNow('createauxblock', someone(r)));
    const s = r.bridge.cache.size();
    assert.equal(s.blocks, 5);
    assert.equal(s.tipBlocks, 5);
    assert.equal(await r.rpcNow('submitauxblock', blocks[0].hash, poolProof(r.params, blocks[0].hash, r.node.difficulty)), true);
    // The other four are of the old tip now: one more block is built and they fall to the bound.
    await r.rpcNow('createauxblock', someone(r));
    assert.ok(r.bridge.cache.size().bytes <= 3 * one + one, JSON.stringify(r.bridge.cache.size()));
    assert.ok(entryBytes({ templateId: 'x', miner: 'y' } as never) > 0);
  } finally {
    await r.close();
  }
});
