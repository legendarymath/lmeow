// Round 10. Solved blocks while the node is behind, foreign or slow, the answer to a solved block,
// alarms that must not go quiet, and the bounds on a long list and a long queue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COIN, encodeAddress, sha3, toHex } from '../core/index.ts';
import { BODY_CHUNK, Records } from './records.ts';
import type { NewPayment } from './records.ts';
import { HANDOVERS_PER_TICK } from './rpc.ts';
import { PASSWORD, basic, poolProof, rig } from './testing/harness.ts';
import type { Rig, RigOptions } from './testing/harness.ts';

let people = 0;
const someone = (r: Rig) => encodeAddress(r.params, sha3(new TextEncoder().encode(`round10 ${++people}`)));
const sleep = (ms: number) => new Promise<void>((x) => setTimeout(x, ms));
const LOST = { status: 500, body: { error: 'lost', code: 'internal' } };

async function until(what: string, f: () => boolean): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (f()) return;
    await sleep(10);
  }
  throw new Error(`waited 10 s for: ${what}`);
}

async function withLines(o: RigOptions = {}): Promise<{ r: Rig; lines: string[]; loud: (head: string) => string[] }> {
  const lines: string[] = [];
  const r = await rig({ ...o, log: (l) => lines.push(l) });
  return { r, lines, loud: (head) => lines.filter((l) => l.startsWith(head)) };
}

// Runs the fake's own answer to the first submit, then what `after` does to the node, and loses it.
function loseFirstSubmit(r: Rig, after: () => void): void {
  const node = r.node as unknown as { route: (m: string, u: URL, b: unknown) => { status: number; body: unknown } };
  const route = node.route.bind(r.node);
  let first = true;
  node.route = (m, u, body) => {
    const out = route(m, u, body);
    if (m === 'POST' && u.pathname === '/mining/submit' && first) {
      first = false;
      after();
      return LOST;
    }
    return out;
  };
}

for (const how of ['syncing', 'foreign', 'behind'] as const) {
  test(`submit: the node takes the block, its answer is lost, and what answers next is ${how} and does not hold it: unknown, and found once our node is back`, async () => {
    const { r, loud } = await withLines({ holdMs: 400, resendEveryMs: 50 });
    try {
      const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
      const height = r.node.chain.length;
      let kept: typeof r.node.chain = [];
      loseFirstSubmit(r, () => {
        // Behind: the parent of the block is gone too, and the node does not say it is syncing.
        kept = r.node.chain.splice(how === 'behind' ? height - 1 : height);
        if (how === 'syncing') r.node.syncing = true;
        if (how === 'foreign') r.node.genesisOverride = 'ab'.repeat(32);
      });
      await assert.rejects(r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), (e: unknown) => /^-1: The node gave no clear answer/.test((e as Error).message));
      assert.equal(loud('BLOCK OUTCOME UNKNOWN').length, 1);
      assert.equal(r.records.handoverCount(), 1, 'the row stays');
      r.node.chain.push(...kept);
      r.node.syncing = false;
      r.node.genesisOverride = null;
      assert.equal(r.node.tip().id, b.hash);
      await until('the reward row', () => r.records.reward(b.hash) !== undefined);
      assert.equal(loud('BLOCK FOUND AFTER ITS ANSWER').length, 1);
      assert.ok((await r.rpcNow('listsinceblock')).transactions.some((t: { txid: string }) => t.txid === b.hash));
    } finally {
      r.node.syncing = false;
      r.node.genesisOverride = null;
      await r.close();
    }
  });
}

test('submit: a lost answer, then a clear unknown-template of a synced node without the block: -8, and the row stays until the height is settled with another block', async () => {
  const { r, loud } = await withLines({ holdMs: 400, resendEveryMs: 50 });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    loseFirstSubmit(r, () => r.node.chain.pop());
    await assert.rejects(r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), (e: unknown) => /^-8/.test((e as Error).message));
    assert.equal(r.records.handoverCount(), 1);
    r.node.mine(5);
    await sleep(200);
    assert.equal(r.records.handoverCount(), 1, 'not settled yet');
    r.node.mine(10);
    await until('the row to go', () => r.records.handoverCount() === 0);
    assert.equal(r.records.reward(b.hash), undefined);
    assert.equal(loud('BLOCK FOUND AFTER ITS ANSWER').length, 0);
  } finally {
    await r.close();
  }
});

test('submit: the resend tick leaves a block alone while its submit is being answered', async () => {
  const { r, loud } = await withLines({ holdMs: 5000, resendEveryMs: 20 });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    // The node takes the block at once, and its answer is on the way for 500 ms.
    const node = r.node as unknown as { answer: (q: unknown, s: { end: (...a: unknown[]) => unknown }, c: unknown) => void };
    const answer = node.answer.bind(r.node);
    let held = 0;
    node.answer = (q, s, c) => {
      if ((q as { url?: string }).url === '/mining/submit') {
        const end = s.end.bind(s);
        s.end = (...a) => {
          held++;
          setTimeout(() => end(...a), 500);
          return s;
        };
      }
      answer(q, s, c);
    };
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    assert.equal(held, 1);
    await sleep(200);
    assert.equal(loud('BLOCK FOUND AFTER ITS ANSWER').length, 0);
    assert.equal(r.records.handoverCount(), 0);
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

test('hand over rows: a block on a side branch gets no line and no reward row, and goes once another block is settled at its height', async () => {
  const { r, loud } = await withLines({ resendEveryMs: 30 });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    const row = r.records.reward(b.hash)!;
    r.node.orphanTip();
    r.node.mine(3);
    r.records.db.prepare('DELETE FROM rewards WHERE block_id = ?').run(b.hash);
    r.records.addHandover(row.block_id, row.height, row.miner, row.created, row.reward!, row.header!);
    await sleep(300);
    assert.equal(r.records.handoverCount(), 1, 'it can still come back');
    r.node.mine(12);
    await until('the row to go', () => r.records.handoverCount() === 0);
    assert.equal(r.records.reward(b.hash), undefined);
    assert.equal(loud('BLOCK FOUND AFTER ITS ANSWER').length, 0);
  } finally {
    await r.close();
  }
});

test('hand over rows: a node of another chain swapped in during a tick closes no row', async () => {
  const { r } = await withLines({ resendEveryMs: 30 });
  try {
    r.node.mine(20);
    const id = 'cd'.repeat(32);
    // The status is ours when the tick begins. The node is another one from its first block read on.
    const node = r.node as unknown as { answer: (q: { url?: string }, s: unknown, c: unknown) => void };
    const answer = node.answer.bind(r.node);
    let swapped = 0;
    node.answer = (q, s, c) => {
      if (q.url === `/block/${id}`) {
        swapped++;
        r.node.genesisOverride = 'ab'.repeat(32);
      }
      answer(q, s, c);
    };
    r.records.addHandover(id, 2, r.bridge.wallet.address, 1, '1', '00');
    await until('the swap', () => swapped > 0);
    await sleep(200);
    assert.equal(r.records.handoverCount(), 1);
    r.node.genesisOverride = null;
    node.answer = answer;
    await until('the row to go', () => r.records.handoverCount() === 0);
  } finally {
    r.node.genesisOverride = null;
    await r.close();
  }
});

test('hand over rows: rows that stay undecided never keep a later one from being asked', async () => {
  const { r, loud } = await withLines({ resendEveryMs: 30 });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    const row = r.records.reward(b.hash)!;
    // A tick that began during the submit has read its row. It ends first.
    await sleep(200);
    // More undecided rows than one tick asks, all older than the one the node holds.
    for (let i = 0; i < HANDOVERS_PER_TICK + 10; i++) r.records.addHandover(toHex(sha3(new Uint8Array([i]))), row.height + 1_000_000, row.miner, 1, '1', row.header!);
    r.records.db.prepare('DELETE FROM rewards WHERE block_id = ?').run(b.hash);
    r.records.addHandover(row.block_id, row.height, row.miner, row.created, row.reward!, row.header!);
    await until('the reward row', () => r.records.reward(b.hash) !== undefined);
    assert.equal(loud('BLOCK FOUND AFTER ITS ANSWER').length, 1);
  } finally {
    await r.close();
  }
});

test('submit: a node that hangs for longer than the hold still gets the block a second time', async () => {
  const { r } = await withLines({ holdMs: 100 });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    const at = Date.now();
    // Every request of the first 300 ms is held to that point and then broken off.
    const node = r.node as unknown as { answer: (q: { socket: { destroy(): void } }, s: unknown, c: unknown) => void };
    const answer = node.answer.bind(r.node);
    let posts = 0;
    node.answer = (q, s, c) => {
      if ((q as { method?: string }).method === 'POST') posts++;
      if (Date.now() - at < 300) setTimeout(() => q.socket.destroy(), 300 - (Date.now() - at));
      else answer(q, s, c);
    };
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    assert.equal(posts, 2);
  } finally {
    await r.close();
  }
});

test('submit: a pool that hangs up before its true gets one line, and one whose true arrived gets none, also after a start', async () => {
  const { r, loud } = await withLines({ onDisk: true });
  try {
    const good = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    assert.equal(await r.rpcNow('submitauxblock', good.hash, poolProof(r.params, good.hash, r.node.difficulty)), true);
    await until('the mark', () => r.records.untold().length === 0);
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    const body = JSON.stringify({ id: 1, method: 'submitauxblock', params: [b.hash, poolProof(r.params, b.hash, r.node.difficulty)] });
    const node = r.node as unknown as { answer: (q: { url?: string }, s: unknown, c: unknown) => void };
    const answer = node.answer.bind(r.node);
    node.answer = (q, s, c) => (q.url === '/mining/submit' ? void setTimeout(() => answer(q, s, c), 300) : answer(q, s, c));
    await new Promise<void>((done) => {
      const q = request({ host: '127.0.0.1', port: r.bridge.port, method: 'POST', path: '/', headers: { host: `127.0.0.1:${r.bridge.port}`, authorization: basic(), 'content-length': Buffer.byteLength(body) } });
      q.on('error', () => done());
      q.end(body);
      setTimeout(() => q.destroy(new Error('timeout')), 100);
    });
    await until('the line', () => loud('BLOCK ANSWER NOT DELIVERED').length > 0);
    assert.equal(loud('BLOCK ANSWER NOT DELIVERED').length, 1);
    assert.ok(loud('BLOCK ANSWER NOT DELIVERED')[0].includes(b.hash));
    // What a kill between the reward row and the answer leaves.
    r.records.db.prepare('UPDATE rewards SET told = 0 WHERE block_id = ?').run(b.hash);
    await r.restart();
    assert.equal(loud('BLOCK ANSWER NOT DELIVERED').length, 2);
    await r.restart();
    assert.equal(loud('BLOCK ANSWER NOT DELIVERED').length, 2, 'once');
  } finally {
    await r.close();
  }
});

test('submit: a reward row that cannot be written leaves the hand over row, for the next start', async () => {
  const { r, loud } = await withLines({ onDisk: true, resendEveryMs: 30 });
  try {
    const b = await r.rpcNow('createauxblock', r.bridge.wallet.address);
    r.records.db.exec("CREATE TEMP TRIGGER full BEFORE INSERT ON rewards BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    assert.equal(await r.rpcNow('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
    assert.equal(loud('BLOCK REWARD NOT SAVED').length, 1);
    await sleep(200);
    assert.equal(r.records.handoverCount(), 1);
    assert.equal(loud('BLOCK FOUND AFTER ITS ANSWER').length, 0, 'the pool was told true by this bridge');
    // The temporary trigger ends with the connection: the disk works again.
    await r.restart();
    await until('the reward row', () => r.records.reward(b.hash) !== undefined);
    assert.equal(r.records.handoverCount(), 0);
  } finally {
    await r.close();
  }
});

for (const [name, set] of [
  ['the status answers 500', (r: Rig) => r.node.failPaths.set('GET /status', LOST)],
  ['the node is down', (r: Rig) => (r.node.up = false)],
  ['the node is of another chain', (r: Rig) => (r.node.genesisOverride = 'ab'.repeat(32))],
] as const) {
  test(`send queue: while ${name}, a waiting payment is loud after 10 minutes and hourly`, async () => {
    const { r, loud } = await withLines({ wallet: { autoSend: false } });
    try {
      r.node.fund(r.key.address, 100n * COIN);
      const id = await r.rpcNow('sendtoaddress', someone(r), 1);
      set(r);
      for (let i = 0; i < 39; i++) {
        await r.bridge.wallet.resend();
        r.clock.ms += 15_000;
      }
      assert.equal(loud('SEND QUEUE STOPPED').length, 0);
      for (let i = 0; i < 260; i++) {
        await r.bridge.wallet.resend();
        r.clock.ms += 15_000;
      }
      assert.equal(loud('SEND QUEUE STOPPED').length, 2);
      assert.ok(loud('SEND QUEUE STOPPED')[0].includes(id));
    } finally {
      r.node.failPaths.clear();
      r.node.up = true;
      r.node.genesisOverride = null;
      await r.close();
    }
  });
}

test('send queue: a status that fails now and then never starts the ten minutes of a stopped transfer again', async () => {
  const { r, loud } = await withLines({ wallet: { autoSend: false } });
  try {
    r.node.fund(r.key.address, 100n * COIN);
    await r.rpcNow('sendtoaddress', someone(r), 1);
    await r.bridge.wallet.resend();
    // The first is with the node. The second is refused, and the queue stands there.
    const second = await r.rpcNow('sendtoaddress', someone(r), 1);
    r.node.failPaths.set('POST /tx', { status: 400, body: { error: 'full', code: 'mempool-full' } });
    for (let i = 0; i < 50; i++) {
      if (i % 2) r.node.failPaths.set('GET /status', LOST);
      else r.node.failPaths.delete('GET /status');
      await r.bridge.wallet.resend();
      r.clock.ms += 15_000;
    }
    assert.equal(loud('SEND QUEUE STOPPED').length, 1);
    assert.ok(loud('SEND QUEUE STOPPED')[0].includes(second));
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

test('clock: set back by a day, the stopped queue is loud again within the usual time', async () => {
  const { r, loud } = await withLines({ wallet: { autoSend: false } });
  try {
    r.node.fund(r.key.address, 100n * COIN);
    r.node.failPaths.set('POST /tx', { status: 400, body: { error: 'full', code: 'mempool-full' } });
    await r.rpcNow('sendtoaddress', someone(r), 1);
    await r.bridge.wallet.resend();
    r.clock.ms += 700_000;
    await r.bridge.wallet.resend();
    assert.equal(loud('SEND QUEUE STOPPED').length, 1);
    r.clock.ms -= 86_400_000;
    for (let i = 0; i < 48; i++) {
      await r.bridge.wallet.resend();
      r.clock.ms += 15_000;
    }
    assert.equal(loud('SEND QUEUE STOPPED').length, 2);
  } finally {
    r.node.failPaths.clear();
    await r.close();
  }
});

test('answers: a call left open by a kill is named at a start on a disk that takes no write, and hourly, and marked once the disk works', async () => {
  const { r, loud } = await withLines({});
  try {
    r.node.fund(r.key.address, 100n * COIN);
    const id = await r.rpc('sendmany', '', { [someone(r)]: 1, [someone(r)]: 2 });
    r.records.setAnswer(id, 'open');
    r.records.db.exec('PRAGMA query_only = ON');
    await r.restart();
    assert.equal(loud('ANSWER MAY NOT HAVE GONE OUT').length, 1);
    assert.equal(loud('JOURNAL FAULT').length, 1);
    r.clock.ms += 3600_000;
    await r.bridge.wallet.resend();
    assert.equal(loud('ANSWER MAY NOT HAVE GONE OUT').length, 2, 'hourly from memory');
    r.records.db.exec('PRAGMA query_only = OFF');
    await r.bridge.wallet.resend();
    assert.equal(r.records.request(id)!.answer, 'unsure');
    assert.equal(loud('ANSWER MAY NOT HAVE GONE OUT').length, 2);
    r.clock.ms += 3600_000;
    await r.bridge.wallet.resend();
    assert.equal(loud('ANSWER MAY NOT HAVE GONE OUT').length, 3, 'hourly from the journal');
  } finally {
    r.records.db.exec('PRAGMA query_only = OFF');
    await r.close();
  }
});

test('answers: the command as a real process lists a call still open after a kill, and its JSON line is whole', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mm_wp5-ans-'));
  try {
    const rec = new Records(dir);
    const id = 'ab'.repeat(32);
    const rows: NewPayment[] = Array.from({ length: 40 }, (_, i) => ({ position: i, address: `rlmeow1${toHex(sha3(new Uint8Array([i])))}`.slice(0, 66), amount: '100000000', fee: '3403000', nonce: i, type: 2, txid: toHex(sha3(new Uint8Array([i, 1]))), hex: '00' }));
    rec.addRequest(id, 'sendmany', 1_790_000_000, rows);
    rec.close();
    const f = join(dir, 'auxrpc.json');
    writeFileSync(f, JSON.stringify({ network: 'regtest', rpcUser: 'pool', rpcPassword: PASSWORD, keyFile: 'none.json', dataDir: dir }));
    const run = (...more: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, 'answers.ts'), '--settings', f, ...more], { encoding: 'utf8', timeout: 60_000 });
    const out = run();
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /May not have gone out: sendmany/);
    const json = JSON.parse(out.stdout.split('\n').find((l) => l.startsWith('{'))!);
    assert.equal(json.payments.length, 40);
    assert.match(run('--ack', id).stdout, /is acknowledged/);
    assert.match(run().stdout, /No payment call waits/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('payments: a watched transfer holds its amount, and a nonce proved used is never signed again', async () => {
  const { r, loud } = await withLines({});
  try {
    r.node.fund(r.key.address, 100n * COIN);
    const id = await r.rpc('sendtoaddress', someone(r), 60);
    const held = await r.rpc('getbalance');
    r.node.mempool.length = 0;
    const acct = r.node.account(toHex(r.key.address));
    acct.nonce = 1;
    r.node.keys.add(toHex(r.key.address));
    await r.bridge.wallet.resend();
    assert.equal(loud('PAYMENT WATCHED').length, 1);
    assert.equal(await r.rpc('getbalance'), held);
    await assert.rejects(r.rpc('sendtoaddress', someone(r), 60), (e: unknown) => /^-6/.test((e as Error).message));
    r.node.mine(15);
    await r.bridge.wallet.resend();
    assert.equal(r.records.payment(id)!.status, 'failed');
    assert.equal(await r.rpc('getbalance'), 100, 'free once it has failed');
    // A node restored from older data shows the nonce free.
    r.node.chain.length = 3;
    acct.nonce = 0;
    await assert.rejects(r.rpc('sendtoaddress', someone(r), 1), (e: unknown) => /knows less than the journal/.test((e as Error).message));
  } finally {
    await r.close();
  }
});

test('send pass: a disk that takes no write is a journal fault at once', async () => {
  const { r, loud } = await withLines({ wallet: { autoSend: false } });
  try {
    r.node.fund(r.key.address, 100n * COIN);
    await r.rpcNow('sendtoaddress', someone(r), 1);
    await sleep(50);
    r.records.db.exec('PRAGMA query_only = ON');
    await r.bridge.wallet.resend();
    assert.equal(r.bridge.wallet.faulted, true);
    assert.equal(loud('SEND QUEUE STOPPED').length, 1);
    assert.equal(r.node.txPosts.length, 0, 'nothing sent without its mark');
    r.records.db.exec('PRAGMA query_only = OFF');
    await r.bridge.wallet.resend();
    assert.equal(r.node.txPosts.length, 1);
  } finally {
    r.records.db.exec('PRAGMA query_only = OFF');
    await r.close();
  }
});

test('listsinceblock: from a block a reorg removed it counts from the fork point', async () => {
  const { r } = await withLines({});
  try {
    r.node.fund(r.key.address, 100n * COIN);
    r.node.mine(2);
    const mark = (await r.rpc('listsinceblock')).lastblock as string;
    const id = await r.rpc('sendtoaddress', someone(r), 1);
    assert.equal(r.node.orphanTip(), mark);
    r.node.orphanTip();
    r.node.mine(3);
    const got = (await r.rpc('listsinceblock', mark)).transactions as { txid: string }[];
    assert.ok(got.some((t) => t.txid === id));
  } finally {
    await r.close();
  }
});

test('publisher: the tip of a node of another chain is never announced', async () => {
  const { r, loud } = await withLines({ zmq: true });
  try {
    const seq = r.bridge.publisher!.sequence;
    r.node.genesisOverride = 'ab'.repeat(32);
    r.node.mine(1);
    await r.bridge.checkTip();
    assert.equal(r.bridge.publisher!.sequence, seq);
    assert.equal(loud('WRONG NODE').length, 1);
    r.node.genesisOverride = null;
    await r.bridge.checkTip();
    assert.equal(r.bridge.publisher!.sequence, seq + 1);
  } finally {
    r.node.genesisOverride = null;
    await r.close();
  }
});

test('long list: its bytes go to disk in parts ahead of the one write, the journal gives them back whole, and what a kill left is removed', async () => {
  const { r } = await withLines({ onDisk: true, wallet: { autoSend: false } });
  try {
    r.node.fund(r.key.address, 10_000n * COIN);
    const parts: number[] = [];
    const real = r.records.addBodies.bind(r.records);
    r.records.addBodies = (rows) => {
      parts.push(rows.length);
      real(rows);
    };
    const size = 2 * BODY_CHUNK + 50;
    const list = Object.fromEntries(Array.from({ length: size }, () => [someone(r), 1]));
    await r.rpcNow('sendmany', '', list);
    assert.deepEqual(parts, [BODY_CHUNK, BODY_CHUNK, 50]);
    const inRows = () => (r.records.db.prepare("SELECT COUNT(*) AS n FROM payments WHERE hex <> ''").get() as { n: number }).n;
    const bodies = () => (r.records.db.prepare('SELECT COUNT(*) AS n FROM bodies').get() as { n: number }).n;
    assert.equal(inRows(), 0, 'the one write carries no bytes');
    assert.equal(bodies(), size);
    // A list whose one write fails leaves nothing behind.
    r.records.db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON payments BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    const more = Object.fromEntries(Array.from({ length: size }, () => [someone(r), 1]));
    await assert.rejects(r.rpcNow('sendmany', '', more));
    assert.equal(bodies(), size);
    // What a kill between the parts and the one write leaves goes at the next start.
    r.records.db.prepare("INSERT INTO bodies (txid, hex) VALUES ('left', '00')").run();
    await r.restart();
    assert.equal(bodies(), size);
    await r.bridge.wallet.resend();
    assert.deepEqual(r.node.txPosts, r.records.allPayments().map((p) => p.hex));
    assert.equal(r.node.mempool.length, size, 'the node took every one');
  } finally {
    await r.close();
  }
});

test('long queue: a pass over many mined rows of one block costs a handful of node reads, and marks them done when the block settles', async () => {
  const { r } = await withLines({});
  try {
    r.node.fund(r.key.address, 10_000n * COIN);
    await r.rpc('sendmany', '', Object.fromEntries(Array.from({ length: 150 }, () => [someone(r), 1])));
    r.node.mine(1);
    const reads = async () => {
      const at = r.node.requests.length;
      await r.bridge.wallet.resend();
      return r.node.requests.length - at;
    };
    assert.ok((await reads()) <= 12, 'the first pass, which marks them mined');
    const block = r.node.tip().id;
    assert.ok(r.records.open().every((p) => p.mined === 1 && p.mined_block === block));
    assert.ok((await reads()) <= 12, 'a later pass');
    r.node.mine(12);
    assert.ok((await reads()) <= 12, 'the pass that finds them settled');
    assert.ok(r.records.allPayments().every((p) => p.status === 'done'));
  } finally {
    await r.close();
  }
});
