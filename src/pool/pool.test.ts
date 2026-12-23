import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  encodeAddress,
  fromHex,
  getParams,
  keyFromMnemonic,
  walletKeyFromSeed,
  newMnemonic,
  parseHeader,
  sha3,
  targetFromDifficulty,
  toHex,
  utf8,
  workHeader,
} from '../core/index.ts';
import type { BlockHeader, Params } from '../core/index.ts';
import { loadConfig, parseConfig } from './config.ts';
import { MIN_SCRYPT_N, encryptKeystore, writeKeystore } from '../wallet/keystore.ts';
import type { PoolConfig } from './config.ts';
import { DEFAULT_LIMITS, Pool } from './pool.ts';
import type { PoolLimits } from './pool.ts';
import { Ledger } from './ledger.ts';
import { splitReward } from './pplns.ts';
import { retarget } from './vardiff.ts';
import { stratumPrevhash } from './stratum.ts';
import { FakeNode } from './fake-node.ts';

const params = getParams('regtest');
const MNEMONIC = newMnemonic();
const HARD = 1n << 40n;
const LIMIT_MS = 120_000;
// Spec section 3: 1,000 paws per byte. Type 0 is 5,355 bytes, type 2 is 3,403, type 3 is 16,366.
const FIRST_FEE = 5_355_000n;
const REPEAT_FEE = 3_403_000n;
const BACKUP_FEE = 16_366_000n;

function addr(tag: string): string {
  return encodeAddress(params, walletKeyFromSeed(sha3(utf8(tag))).address);
}
const ALICE = addr('alice');
const BOB = addr('bob');
const CAROL = addr('carol');

async function waitFor(what: string, cond: () => boolean, timeoutMs = LIMIT_MS): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// What a Stratum miner such as cpuminer does with mining.notify, written here
// without core so it checks the pool's output independently.
function sha256d(b: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(createHash('sha256').update(b).digest()).digest());
}
function reverseHex(h: string): Uint8Array {
  return fromHex(h).reverse();
}
function minerWorkHeader(job: Job, en1: string, en2: string, ntime: string, nonce: string): Uint8Array {
  const root = sha256d(fromHex(job.coinb1 + en1 + en2 + job.coinb2));
  const prev = fromHex(job.prevhash);
  for (let w = 0; w < 8; w++) prev.subarray(w * 4, w * 4 + 4).reverse();
  const out = new Uint8Array(80);
  out.set(reverseHex(job.version), 0);
  out.set(prev, 4);
  out.set(root, 36);
  out.set(reverseHex(ntime), 68);
  out.set(reverseHex(job.nbits), 72);
  out.set(reverseHex(nonce), 76);
  return out;
}
function leInt(h: Uint8Array): bigint {
  return BigInt('0x' + toHex(new Uint8Array(h).reverse()));
}
function scryptShareTarget(d: number): bigint {
  return ((0xffffn << 224n) * 1_000_000n) / BigInt(Math.round(d * 1e6));
}

interface Job {
  jobId: string;
  prevhash: string;
  coinb1: string;
  coinb2: string;
  branch: string[];
  version: string;
  nbits: string;
  ntime: string;
  clean: boolean;
  difficulty: number;
}

class StratumMiner {
  socket!: Socket;
  jobs: Job[] = [];
  difficulty = 0;
  extranonce1 = '';
  closed = false;
  private buf = '';
  private seq = 0;
  private waiting = new Map<number, (m: any) => void>();

  static async open(port: number): Promise<StratumMiner> {
    const m = new StratumMiner();
    await new Promise<void>((res, rej) => {
      m.socket = connect(port, '127.0.0.1', () => res());
      m.socket.once('error', rej);
    });
    m.socket.setEncoding('utf8');
    m.socket.on('error', () => {});
    m.socket.on('close', () => (m.closed = true));
    m.socket.on('data', (d: string) => {
      m.buf += d;
      let nl;
      while ((nl = m.buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(m.buf.slice(0, nl));
        m.buf = m.buf.slice(nl + 1);
        if (msg.method === 'mining.set_difficulty') m.difficulty = msg.params[0];
        else if (msg.method === 'mining.notify') {
          const [jobId, prevhash, coinb1, coinb2, branch, version, nbits, ntime, clean] = msg.params;
          m.jobs.push({ jobId, prevhash, coinb1, coinb2, branch, version, nbits, ntime, clean, difficulty: m.difficulty });
        } else if (msg.id != null) m.waiting.get(msg.id)?.(msg);
      }
    });
    return m;
  }

  call(method: string, params: unknown[]): Promise<any> {
    const id = ++this.seq;
    return new Promise((res) => {
      this.waiting.set(id, res);
      this.socket.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  async join(username: string): Promise<Job> {
    const sub = await this.call('mining.subscribe', ['test-miner/1.0']);
    assert.equal(sub.error, null);
    assert.equal(sub.result[2], 4);
    this.extranonce1 = sub.result[1];
    const auth = await this.call('mining.authorize', [username, 'x']);
    assert.equal(auth.result, true);
    await waitFor('first job', () => this.jobs.length > 0);
    return this.job;
  }

  get job(): Job {
    return this.jobs[this.jobs.length - 1];
  }

  submit(username: string, job: Job, en2: string, ntime: string, nonce: number): Promise<any> {
    return this.call('mining.submit', [username, job.jobId, en2, ntime, nonce.toString(16).padStart(8, '0')]);
  }

  hash(job: Job, en2: string, ntime: string, nonce: number): bigint {
    return leInt(sha3(minerWorkHeader(job, this.extranonce1, en2, ntime, nonce.toString(16).padStart(8, '0'))));
  }

  find(job: Job, en2: string, ok: (h: bigint) => boolean, start = 0): number {
    for (let n = start; ; n++) if (ok(this.hash(job, en2, job.ntime, n))) return n;
  }

  close(): void {
    this.socket.destroy();
  }
}

async function setup(netDifficulty: bigint, over: Record<string, unknown> = {}, opts: { now?: () => number; params?: Params; limits?: Partial<PoolLimits> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-pool-'));
  const net = opts.params ?? params;
  const node = new FakeNode(net, netDifficulty);
  await node.start();
  node.advance(3);
  const parsed = parseConfig(
    { network: 'regtest', nodeUrl: node.url, devMnemonic: MNEMONIC, minerPort: 0, statusPort: 0, dataDir: 'data', pollMs: 50, startDifficulty: 0.01, ...over },
    dir,
  );
  // A test network with a switch height is a copy of regtest, so it is set after parsing.
  const cfg: PoolConfig = { ...parsed, params: net };
  const pool = new Pool(cfg, { log: () => {}, now: opts.now, limits: opts.limits });
  node.fund(pool.address, 1_000_000n * 100_000_000n);
  await pool.start();
  const miners: StratumMiner[] = [];
  const miner = async () => {
    const m = await StratumMiner.open(pool.minerPort);
    miners.push(m);
    return m;
  };
  const done = async () => {
    for (const m of miners) m.close();
    await pool.stop();
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, node, cfg, pool, miner, done };
}

// The block a miner's share stands for, built from the node's template, the
// pool's 16 job bytes (inside coinb1) and the miner's own fields.
function expectedHeader(node: FakeNode, job: Job, en1: string, en2: string, ntime: string, nonce: number, templateId?: string): BlockHeader {
  const tpl = templateId ? node.templates.get(templateId)! : [...node.templates.values()].at(-1)!;
  const extra = new Uint8Array(32);
  extra.set(fromHex(job.coinb1).subarray(92, 108), 0);
  extra.set(fromHex(en1), 16);
  extra.set(fromHex(en2), 20);
  return { ...tpl, extra, timestamp: parseInt(ntime, 16), nonce: BigInt(nonce) };
}

test('prevhash word swap on a value with no symmetry', () => {
  const prev = Uint8Array.from({ length: 32 }, (_, i) => i);
  assert.equal(stratumPrevhash(prev), '03020100070605040b0a09080f0e0d0c13121110171615141b1a19181f1e1d1c');
});

test('the work header a miner builds from mining.notify equals core workHeader byte for byte', async () => {
  const s = await setup(HARD);
  try {
    const m = await s.miner();
    const job = await m.join(ALICE);
    assert.deepEqual(job.branch, []);
    assert.equal(job.coinb1.length, 108 * 2);
    assert.equal(job.coinb2.length, 40 * 2);
    assert.equal(m.extranonce1.length, 8);
    const tip = fromHex(s.node.ids[s.node.height]);
    assert.notEqual(toHex(tip), toHex(new Uint8Array(tip).reverse()));
    for (const [en2, ntimeAdd, nonce] of [['00000000', 0, 0], ['a1b2c3d4', 7, 0xdeadbeef], ['ffffffff', 59, 0x01020304]] as const) {
      const ntime = (parseInt(job.ntime, 16) + ntimeAdd).toString(16).padStart(8, '0');
      const fromMiner = minerWorkHeader(job, m.extranonce1, en2, ntime, nonce.toString(16).padStart(8, '0'));
      const fromCore = workHeader(expectedHeader(s.node, job, m.extranonce1, en2, ntime, nonce));
      assert.equal(toHex(fromMiner), toHex(fromCore));
    }
  } finally {
    await s.done();
  }
});

test('subscribe, authorize, valid share, low (23), duplicate (22), stale (21), unauthorized (24), ntime limits', async () => {
  const s = await setup(HARD);
  try {
    const bad = await s.miner();
    const sub = await bad.call('mining.subscribe', []);
    const r24 = await bad.call('mining.submit', [ALICE, '1', '00000000', '00000000', '00000000']);
    assert.equal(r24.error[0], 24);
    const refused = await bad.call('mining.authorize', ['tlmeow1notanaddress.rig', '']);
    assert.equal(refused.result, false);
    assert.deepEqual((await bad.call('mining.extranonce.subscribe', [])).result, false);
    assert.deepEqual((await bad.call('mining.configure', [[], {}])).result, {});
    const unknown = await bad.call('mining.get_transactions', []);
    assert.equal(unknown.error[0], 20);
    assert.equal(bad.closed, false);

    const m = await s.miner();
    const user = `${ALICE}.rig1`;
    const job = await m.join(user);
    assert.notEqual(m.extranonce1, sub.result[1]);
    assert.equal(m.difficulty, 0.01);
    const target = scryptShareTarget(job.difficulty);

    const good = m.find(job, '00000001', (h) => h <= target);
    assert.equal((await m.submit(user, job, '00000001', job.ntime, good)).result, true);
    const low = m.find(job, '00000001', (h) => h > target);
    assert.equal((await m.submit(user, job, '00000001', job.ntime, low)).error[0], 23);
    assert.equal((await m.submit(user, job, '00000001', job.ntime, good)).error[0], 22);
    const sameNonceOtherEn2 = await m.submit(user, job, '00000002', job.ntime, good);
    assert.notEqual(sameNonceOtherEn2.error?.[0], 22);

    const nowHex = (Math.floor(Date.now() / 1000) + 120).toString(16).padStart(8, '0');
    assert.equal((await m.submit(user, job, '00000003', nowHex, 1)).error[0], 20);
    const older = (parseInt(job.ntime, 16) - 1).toString(16).padStart(8, '0');
    assert.equal((await m.submit(user, job, '00000003', older, 1)).error[0], 20);
    const rolled = (parseInt(job.ntime, 16) + 3).toString(16).padStart(8, '0');
    let n = 0;
    while (m.hash(job, '00000004', rolled, n) > target) n++;
    assert.equal((await m.submit(user, job, '00000004', rolled, n)).result, true);

    const jobsBefore = m.jobs.length;
    s.node.advance(1);
    await waitFor('job for the new tip', () => m.jobs.length > jobsBefore && m.job.clean);
    assert.notEqual(m.job.prevhash, job.prevhash);
    const good2 = m.find(job, '00000005', (h) => h <= target);
    assert.equal((await m.submit(user, job, '00000005', job.ntime, good2)).error[0], 21);
    const fresh = m.job;
    const ok = m.find(fresh, '00000005', (h) => h <= scryptShareTarget(fresh.difficulty));
    assert.equal((await m.submit(user, fresh, '00000005', fresh.ntime, ok)).result, true);
    assert.equal(s.node.submitted.length, 0);

    const stats = await (await fetch(`http://127.0.0.1:${s.pool.statusPort}/stats`)).json();
    assert.equal(stats.minersOnline, 1);
    const html = await (await fetch(`http://127.0.0.1:${s.pool.statusPort}/`)).text();
    assert.match(html, /stratum\+tcp/);
  } finally {
    await s.done();
  }
});

test('a share that is a block reaches the node as the exact header, once per height, and is credited after 20 confirmations', async () => {
  const s = await setup(5000n);
  try {
    const m = await s.miner();
    const job = await m.join(ALICE);
    const blockTarget = targetFromDifficulty(5000n);
    const a = m.find(job, '0000aaaa', (h) => h <= blockTarget);
    const b = m.find(job, '0000aaaa', (h) => h <= blockTarget, a + 1);
    const [r1, r2] = await Promise.all([m.submit(ALICE, job, '0000aaaa', job.ntime, a), m.submit(ALICE, job, '0000aaaa', job.ntime, b)]);
    assert.equal(r1.result, true);
    assert.equal(r2.result, true);
    await waitFor('block at the node', () => s.node.submitted.length === 1 && s.pool.ledger.recentBlocks(1).length === 1);
    const sent = parseHeader(fromHex(s.node.submitted[0].headerHex));
    const want = expectedHeader(s.node, job, m.extranonce1, '0000aaaa', job.ntime, a, s.node.submitted[0].templateId);
    assert.equal(toHex(workHeader(sent)), toHex(workHeader(want)));
    assert.equal(sent.nonce, BigInt(a));
    assert.equal(s.node.height, sent.height);
    await waitFor('job for the next height', () => m.job.clean && m.job.prevhash !== job.prevhash);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(s.node.submitted.length, 1);

    s.node.advance(18);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'pending');
    assert.equal(s.pool.ledger.recentBlocks(1)[0].confirmations, 19);
    s.node.advance(1);
    await s.pool.settle();
    const blk = s.pool.ledger.recentBlocks(1)[0];
    assert.equal(blk.status, 'credited');
    assert.equal(s.pool.ledger.creditsFor(blk.block_id).get(ALICE), s.node.reward - s.node.reward / 100n);
  } finally {
    await s.done();
  }
});

test('an orphaned block pays nobody', async () => {
  const s = await setup(5000n);
  try {
    const m = await s.miner();
    const job = await m.join(ALICE);
    const n = m.find(job, '00000000', (h) => h <= targetFromDifficulty(5000n));
    assert.equal((await m.submit(ALICE, job, '00000000', job.ntime, n)).result, true);
    await waitFor('block recorded', () => s.pool.ledger.recentBlocks(1).length === 1);
    const height = s.pool.ledger.recentBlocks(1)[0].height;
    s.node.reorgFrom(height);
    s.node.advance(25);
    await s.pool.settle();
    const b = s.pool.ledger.recentBlocks(1)[0];
    assert.equal(b.status, 'orphaned');
    assert.equal(s.pool.ledger.creditsFor(b.block_id).size, 0);
    assert.equal(s.pool.ledger.balances().size, 0);
    assert.equal(s.node.received.length, 0);
  } finally {
    await s.done();
  }
});

test('share difficulty climbs fast for a fast miner and falls for a slow one', async () => {
  let clock = Date.now();
  const s = await setup(HARD, {}, { now: () => clock });
  try {
    const fast = await s.miner();
    const job = await fast.join(ALICE);
    const target = scryptShareTarget(job.difficulty);
    let n = -1;
    for (let i = 0; i < 6; i++) {
      n = fast.find(job, '00000000', (h) => h <= target, n + 1);
      clock += 10;
      assert.equal((await fast.submit(ALICE, job, '00000000', job.ntime, n)).result, true);
    }
    await waitFor('new difficulty', () => fast.difficulty !== 0.01 && fast.job.difficulty === fast.difficulty);
    assert.equal(fast.difficulty, 0.01 * 256);
    assert.equal(fast.job.clean, false);

    const slow = await s.miner();
    await slow.join(BOB);
    clock += 31_000;
    s.pool.vardiffTick();
    await waitFor('lower difficulty', () => slow.difficulty === 0.0025);
  } finally {
    await s.done();
  }
});

test('vardiff rule: about one share per target, fast climb, gentle fall, floor, ceiling', () => {
  const r = { targetSeconds: 10, minDifficulty: 0.001, maxDifficulty: 1e12 };
  assert.equal(retarget({ difficulty: 1, since: 0, shares: 3 }, 10_000, r), null);
  assert.equal(retarget({ difficulty: 1, since: 0, shares: 6 }, 30_000, r), 2);
  assert.equal(retarget({ difficulty: 1, since: 0, shares: 6 }, 58_000, r), 1);
  assert.equal(retarget({ difficulty: 1, since: 0, shares: 6 }, 600_000, r), 0.25);
  assert.equal(retarget({ difficulty: 1, since: 0, shares: 6 }, 6, r), 256);
  assert.equal(retarget({ difficulty: 0.002, since: 0, shares: 0 }, 30_000, r), 0.001);
  assert.equal(retarget({ difficulty: 1e11, since: 0, shares: 6 }, 6, r), 1e12);
});

test('PPLNS with a 3 to 1 share ratio sums exactly to reward minus fee', () => {
  const ledger = new Ledger(':memory:');
  try {
    for (const a of [ALICE, BOB, ALICE, ALICE]) ledger.addShare(a, 'w', 500n, 10, 1);
    const reward = 999_900_000_007n;
    ledger.addBlock('aa'.repeat(32), 10, reward, 4, 1);
    assert.equal(ledger.creditBlock('aa'.repeat(32), 20, 100, 1000), true);
    assert.equal(ledger.creditBlock('aa'.repeat(32), 21, 100, 1000), false);
    const c = ledger.creditsFor('aa'.repeat(32));
    const fee = reward / 100n;
    assert.equal(c.get(ALICE)! + c.get(BOB)!, reward - fee);
    assert.equal(c.get(ALICE), ((reward - fee) * 3n) / 4n);
    assert.equal(c.get(BOB), (reward - fee) / 4n + 1n);
    const row = ledger.recentBlocks(1)[0];
    assert.equal(BigInt(row.fee!) + c.get(ALICE)! + c.get(BOB)!, reward);
  } finally {
    ledger.close();
  }
  for (let i = 0; i < 200; i++) {
    const shares = Array.from({ length: 1 + (i % 7) }, (_, k) => ({ address: `m${k % 3}`, difficulty: BigInt(1 + ((i * 31 + k * 17) % 997)) }));
    const reward = BigInt(1 + i * 7_919_993);
    const s = splitReward(reward, i % 300, shares);
    assert.equal([...s.credits.values()].reduce((a, b) => a + b, s.fee), reward);
  }
});

test('PPLNS weights shares mined over Stratum by their work', async () => {
  const s = await setup(5000n);
  try {
    const a = await s.miner();
    const b = await s.miner();
    const ja = await a.join(ALICE);
    const jb = await b.join(BOB);
    const blockTarget = targetFromDifficulty(5000n);
    const ta = scryptShareTarget(ja.difficulty);
    let n = -1;
    for (let i = 0; i < 3; i++) {
      n = a.find(ja, '00000000', (h) => h <= ta && h > blockTarget, n + 1);
      assert.equal((await a.submit(ALICE, ja, '00000000', ja.ntime, n)).result, true);
    }
    const nb = b.find(jb, '00000000', (h) => h <= blockTarget);
    assert.equal((await b.submit(BOB, jb, '00000000', jb.ntime, nb)).result, true);
    await waitFor('block recorded', () => s.pool.ledger.recentBlocks(1).length === 1);
    s.node.advance(19);
    await s.pool.settle();
    const credits = s.pool.ledger.creditsFor(s.pool.ledger.recentBlocks(1)[0].block_id);
    const pot = s.node.reward - s.node.reward / 100n;
    assert.deepEqual([...credits.keys()].sort(), [ALICE, BOB].sort(), JSON.stringify(s.pool.ledger.recentBlocks(5)));
    assert.equal(credits.get(ALICE)! + credits.get(BOB)!, pot);
    assert.ok(credits.get(ALICE)! > (pot * 74n) / 100n && credits.get(ALICE)! < (pot * 76n) / 100n);
  } finally {
    await s.done();
  }
});

test('payouts go out once with consecutive nonces, and a restart mid round does not pay twice', async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 });
  try {
    s.node.advance(30);
    const blockHeight = 5;
    for (const a of [ALICE, ALICE, ALICE, BOB, CAROL]) s.pool.ledger.addShare(a, 'w', 1000n, blockHeight, 1);
    s.pool.ledger.addBlock(s.node.ids[blockHeight], blockHeight, s.node.reward, 5, 1);

    // First transfer goes through, the second reaches the node but the answer
    // is lost, the third never arrives. Then the pool process is replaced.
    s.node.txFaults = ['ok', 'drop-after-apply', 'refuse'];
    await s.pool.settle();
    const owed = s.pool.ledger.creditsFor(s.node.ids[blockHeight]);
    assert.equal(owed.size, 3);
    assert.equal(s.node.received.length, 2);
    await s.pool.stop();

    const pool2 = new Pool(s.cfg, { log: () => {} });
    await pool2.start();
    try {
      await pool2.settle();
      await pool2.settle();
      assert.equal(s.node.received.length, 3);
      assert.deepEqual(s.node.received.map((t) => t.nonce), [0, 1, 2]);
      // The pool's key is not on chain yet: nonce 0 carries it, 1 and 2 rely on it.
      assert.deepEqual(s.node.received.map((t) => t.type), [0, 2, 2]);
      const feeOf = new Map<string, bigint>();
      for (const [address, amount] of owed) {
        const paid = s.node.received.filter((t) => encodeAddress(params, t.to) === address);
        assert.equal(paid.length, 1, `one transfer to ${address}`);
        assert.equal(paid[0].fee, paid[0].type === 0 ? FIRST_FEE : REPEAT_FEE);
        assert.equal(paid[0].amount + paid[0].fee, amount);
        feeOf.set(address, paid[0].fee);
      }
      for (const bal of pool2.ledger.balances().values()) assert.equal(bal, 0n);

      s.node.advance(20);
      await pool2.settle();
      assert.ok(pool2.ledger.recentPayouts(10).every((p) => p.status === 'confirmed'));
      for (const [address, amount] of owed) assert.equal(s.node.balanceOf(address), amount - feeOf.get(address)!);
      assert.equal(s.node.received.length, 3);
    } finally {
      await pool2.stop();
    }
    await s.node.stop();
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('the first payout carries the pool key (type 0), later ones are type 2, and a lost key goes back to type 0', async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20, pplnsWindow: 1 });
  try {
    s.node.advance(40);
    let shareId = 0;
    const payRound = async (height: number, who: string) => {
      shareId = s.pool.ledger.addShare(who, 'w', 1000n, height, 1);
      s.pool.ledger.addBlock(s.node.ids[height], height, s.node.reward, shareId, 1);
      await s.pool.settle();
      return s.node.received.at(-1)!;
    };
    const fee = s.node.reward / 100n;

    const first = await payRound(5, ALICE);
    assert.equal(first.type, 0);
    assert.equal(first.fee, FIRST_FEE);
    assert.equal(first.amount, s.node.reward - fee - FIRST_FEE);
    s.node.advance(1);

    const second = await payRound(6, BOB);
    assert.equal(second.type, 2);
    assert.equal(second.fee, REPEAT_FEE);
    assert.equal(second.amount, s.node.reward - fee - REPEAT_FEE);
    assert.equal(second.nonce, 1);
    s.node.advance(1);
    assert.equal(s.node.balanceOf(BOB), s.node.reward - fee - REPEAT_FEE);

    // As if a reorg undid the block that stored the key.
    s.node.keys.clear();
    const third = await payRound(7, CAROL);
    assert.equal(third.type, 0);
    assert.equal(third.fee, FIRST_FEE);
    assert.equal(s.node.received.length, 3);

    const stats = await (await fetch(`http://127.0.0.1:${s.pool.statusPort}/stats`)).json();
    assert.equal(stats.firstPayoutTxFee, '0.05355');
    assert.equal(stats.repeatPayoutTxFee, '0.03403');
  } finally {
    await s.done();
  }
});

test('payoutThreshold must exceed the largest payout fee', () => {
  const base = { network: 'regtest', nodeUrl: 'http://127.0.0.1:1', devMnemonic: MNEMONIC };
  assert.throws(() => parseConfig({ ...base, payoutThreshold: '0.05355' }, tmpdir()), /largest payout fee, 0\.05355 LMEOW/);
  assert.equal(parseConfig({ ...base, payoutThreshold: '0.05356' }, tmpdir()).payoutThreshold, 5_356_000n);
});

test('abuse limits: long lines and too many connections are cut, invalid streams are dropped', async () => {
  const s = await setup(HARD, { maxConnectionsPerIp: 2, maxInvalidStreak: 5 });
  try {
    const a = await s.miner();
    a.socket.write('x'.repeat(5000));
    await waitFor('long line drop', () => a.closed);

    const b = await s.miner();
    const c = await s.miner();
    const d = await s.miner();
    await waitFor('connection cap', () => d.closed);
    assert.equal(b.closed, false);

    const job = await b.join(ALICE);
    for (let i = 0; i < 5; i++) void b.call('mining.submit', [ALICE, job.jobId, '00000000', job.ntime, 'nope']);
    await waitFor('invalid stream drop', () => b.closed);
    c.close();
  } finally {
    await s.done();
  }
});

const hex8 = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');

test('a normal miner behind a proxy: its whole first minute, in the order a mining machine sends it', async () => {
  let clock = Date.now();
  const s = await setup(HARD, {}, { now: () => clock });
  try {
    const m = await s.miner();
    const user = `${ALICE}.rig1`;
    const sub = await m.call('mining.subscribe', ['cgminer/4.11.1']);
    assert.equal(sub.error, null);
    assert.equal(sub.result.length, 3);
    assert.equal(sub.result[0][0][0], 'mining.set_difficulty');
    assert.equal(sub.result[0][1][0], 'mining.notify');
    assert.match(sub.result[1], /^[0-9a-f]{8}$/);
    assert.equal(sub.result[2], 4);
    m.extranonce1 = sub.result[1];
    const ex = await m.call('mining.extranonce.subscribe', []);
    assert.equal(ex.error, null);
    assert.equal(ex.result, false);
    const conf = await m.call('mining.configure', [['version-rolling'], { 'version-rolling.mask': '1fffe000' }]);
    assert.equal(conf.error, null);
    assert.deepEqual(conf.result, {});
    const sug = await m.call('mining.suggest_difficulty', [0.02]);
    assert.equal(sug.error, null);
    assert.equal(sug.result, true);
    assert.equal(m.jobs.length, 0, 'no work before authorize');
    const auth = await m.call('mining.authorize', [user, 'x']);
    assert.equal(auth.error, null);
    assert.equal(auth.result, true);
    await waitFor('first job', () => m.jobs.length === 1);
    assert.equal(m.difficulty, 0.02, 'the suggested difficulty is used');
    assert.equal(m.job.clean, true);
    assert.equal(m.job.difficulty, 0.02);

    let en2 = 0;
    const share = async (job: Job) => {
      const e = hex8(++en2);
      const n = m.find(job, e, (h) => h <= scryptShareTarget(job.difficulty));
      clock += 1000;
      const r = await m.submit(user, job, e, job.ntime, n);
      assert.equal(r.error, null, JSON.stringify(r));
      assert.equal(r.result, true);
    };
    const job1 = m.job;
    await share(job1);
    await share(job1);

    s.node.advance(1);
    await waitFor('job for the new tip', () => m.job.prevhash !== job1.prevhash);
    const job2 = m.job;
    assert.equal(job2.clean, true);
    const e = hex8(++en2);
    const late = await m.submit(user, job1, e, job1.ntime, m.find(job1, e, (h) => h <= scryptShareTarget(job1.difficulty)));
    assert.equal(late.error[0], 21, 'a share for the old tip is stale');
    await share(job2);
    await share(job2);

    s.node.advance(1);
    await waitFor('job for the next tip', () => m.job.prevhash !== job2.prevhash);
    const job3 = m.job;
    await share(job3);
    const before = m.jobs.length;
    await share(job3);
    // Six accepted shares in about six seconds: vardiff raises the difficulty and sends a job at it.
    await waitFor('vardiff job', () => m.jobs.length > before && m.difficulty > 0.02);
    const job4 = m.job;
    assert.equal(job4.clean, false);
    assert.equal(job4.difficulty, m.difficulty);
    assert.equal(job4.prevhash, job3.prevhash);
    await share(job4);
    await share(job3);
    assert.equal(m.closed, false);
  } finally {
    await s.done();
  }
});

test('attack: a stranger loops suggest_difficulty 200 times, another miner keeps its job and its share is accepted', async () => {
  const s = await setup(HARD);
  try {
    const b = await s.miner();
    const jb = await b.join(BOB);
    const a = await s.miner();
    await a.join(ALICE);
    const aJobs = a.jobs.length;
    const replies = await Promise.all(Array.from({ length: 200 }, (_, i) => a.call('mining.suggest_difficulty', [0.02 + i / 1000])));
    for (const r of replies) assert.equal(r.result, true);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(a.jobs.length, aJobs + 1, 'only the first suggestion makes a job');
    assert.equal(a.difficulty, 0.02);
    const t = scryptShareTarget(jb.difficulty);
    assert.equal((await b.submit(BOB, jb, '00000001', jb.ntime, b.find(jb, '00000001', (h) => h <= t))).result, true);
    // Jobs made for anyone else, as many vardiff changes on other connections would, do not evict B's job.
    for (let i = 0; i < 200; i++) (s.pool as any).makeJob();
    assert.equal((await b.submit(BOB, jb, '00000002', jb.ntime, b.find(jb, '00000002', (h) => h <= t))).result, true);
  } finally {
    await s.done();
  }
});

test('attack: a submit flood is answered without hashing past the rate limit, and an honest pace is never limited', async () => {
  let clock = Date.now();
  const s = await setup(HARD, { maxInvalidStreak: 10_000 }, { now: () => clock });
  try {
    const m = await s.miner();
    const job = await m.join(ALICE);
    const n = DEFAULT_LIMITS.submitBurst + 50;
    const rs = await Promise.all(Array.from({ length: n }, (_, i) => m.call('mining.submit', [ALICE, 'ffff', hex8(i), job.ntime, '00000000'])));
    const codes = rs.map((r) => r.error[0]);
    assert.deepEqual(codes.slice(0, DEFAULT_LIMITS.submitBurst), Array(DEFAULT_LIMITS.submitBurst).fill(21));
    assert.deepEqual(codes.slice(DEFAULT_LIMITS.submitBurst), Array(50).fill(20));
    assert.match(rs.at(-1).error[1], /too many shares/);
    clock += 1000;
    const t = scryptShareTarget(job.difficulty);
    assert.equal((await m.submit(ALICE, job, 'aaaaaaaa', job.ntime, m.find(job, 'aaaaaaaa', (h) => h <= t))).result, true);
    // Ten shares a second for a minute, a hundred times the pool's aim, all pass the limit.
    for (let i = 0; i < 600; i++) {
      clock += 100;
      const r = await m.call('mining.submit', [ALICE, 'ffff', hex8(i), job.ntime, '00000000']);
      assert.equal(r.error[0], 21);
    }
  } finally {
    await s.done();
  }
});

test('attack: invalid messages counted per address survive reconnects, the address is refused for a minute, an honest connection from it keeps mining', async () => {
  let clock = Date.now();
  const s = await setup(HARD, {}, { now: () => clock, limits: { ipInvalidLimit: 30, ipWindowMs: 60_000, banMs: 60_000 } });
  try {
    const honest = await s.miner();
    const job = await honest.join(ALICE);
    const x1 = await s.miner();
    for (let i = 0; i < 20; i++) assert.equal((await x1.call('mining.nonsense', [])).error[0], 20);
    assert.equal(x1.closed, false, 'a streak of 20 is under the per connection limit of 25');
    x1.close();
    const x2 = await s.miner();
    for (let i = 0; i < 9; i++) await x2.call('mining.nonsense', []);
    assert.equal(x2.closed, false);
    void x2.call('mining.nonsense', []);
    await waitFor('drop at the address limit', () => x2.closed);
    const x3 = await s.miner();
    await waitFor('address refused', () => x3.closed);
    assert.equal(honest.closed, false);
    const t = scryptShareTarget(job.difficulty);
    assert.equal((await honest.submit(ALICE, job, '00000001', job.ntime, honest.find(job, '00000001', (h) => h <= t))).result, true);
    clock += 61_000;
    const x4 = await s.miner();
    assert.equal((await x4.call('mining.subscribe', [])).error, null, 'the refusal is over after a minute');
    assert.equal(x4.closed, false);
  } finally {
    await s.done();
  }
});

test('attack: a client that sends in a loop and never reads is closed once 1 MB waits for it', async () => {
  const s = await setup(HARD);
  try {
    const honest = await s.miner();
    await honest.join(ALICE);
    const x = await s.miner();
    x.socket.pause();
    const id = 'i'.repeat(3900);
    const line = JSON.stringify({ id, method: 'mining.configure', params: [] }) + '\n';
    for (let i = 0; i < 8000; i++) x.socket.write(line);
    const conns = (s.pool as any).conns as Map<number, unknown>;
    await waitFor('the reader that never reads is closed', () => conns.size === 1);
    assert.equal(honest.closed, false);
  } finally {
    await s.done();
  }
});

test('attack: repeated mining.authorize is capped at 8 workers per connection, and unknown methods count as invalid', async () => {
  const s = await setup(HARD);
  try {
    const m = await s.miner();
    await m.call('mining.subscribe', []);
    for (let i = 0; i < 8; i++) assert.equal((await m.call('mining.authorize', [`${ALICE}.w${i}`, 'x'])).result, true);
    const ninth = await m.call('mining.authorize', [`${ALICE}.w8`, 'x']);
    assert.equal(ninth.result, false);
    assert.equal(ninth.error[0], 20);
    assert.equal((await m.call('mining.authorize', [`${ALICE}.w3`, 'x'])).result, true, 'a worker already known is still fine');
    for (let i = 9; i < 60; i++) void m.call('mining.authorize', [`${ALICE}.w${i}`, 'x']);
    await waitFor('dropped after 25 refused workers', () => m.closed);
  } finally {
    await s.done();
  }
  // A new pool, since the drop above refuses the test's address for a minute.
  const s2 = await setup(HARD);
  try {
    const u = await s2.miner();
    for (let i = 0; i < 24; i++) await u.call('mining.ping', []);
    assert.equal(u.closed, false);
    void u.call('mining.ping', []);
    await waitFor('unknown methods are not free', () => u.closed);
  } finally {
    await s2.done();
  }
});

// Small scrypt settings keep these tests fast. Real wallet files use the default.
// Outside regtest the keystore demands at least MIN_SCRYPT_N.
const FAST_SCRYPT = { N: 1 << 10, r: 8, p: 1 };
const LOWEST_REAL_SCRYPT = { N: MIN_SCRYPT_N, r: 8, p: 1 };
const POOL_PASSWORD = 'Tabby7Whiskers!Purr9Gate';

function keyDir(): string {
  return mkdtempSync(join(tmpdir(), 'lmeow-pool-key-'));
}

function writeWallet(dir: string, network: 'main' | 'testnet' | 'regtest', phrase = MNEMONIC): string {
  const ks = encryptKeystore(getParams(network), phrase, POOL_PASSWORD, network === 'regtest' ? FAST_SCRYPT : LOWEST_REAL_SCRYPT);
  writeKeystore(join(dir, 'pool-key.json'), ks);
  return ks.address;
}

function writePoolConfig(dir: string, over: Record<string, unknown>): string {
  const path = join(dir, 'pool.json');
  writeFileSync(path, JSON.stringify({ nodeUrl: 'http://127.0.0.1:1', minerPort: 0, statusPort: 0, dataDir: 'data', pollMs: 50, ...over }));
  return path;
}

test('an encrypted key file with the right password starts the pool with the right payout address', async () => {
  const dir = keyDir();
  const node = new FakeNode(params, HARD);
  await node.start();
  node.advance(3);
  let pool: Pool | undefined;
  try {
    const address = writeWallet(dir, 'regtest');
    const prompts: string[] = [];
    const cfg = await loadConfig(writePoolConfig(dir, { network: 'regtest', nodeUrl: node.url, keyFile: 'pool-key.json' }), async (prompt) => {
      prompts.push(prompt);
      return POOL_PASSWORD;
    });
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /pool-key\.json/);
    assert.equal(encodeAddress(params, cfg.key.address), address);
    assert.equal('mnemonic' in cfg, false);
    pool = new Pool(cfg, { log: () => {} });
    assert.equal(pool.address, address);
    await pool.start();
    const stats = await (await fetch(`http://127.0.0.1:${pool.statusPort}/stats`)).json();
    assert.equal(stats.poolAddress, address);
  } finally {
    await pool?.stop();
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an encrypted key file with a wrong password is refused, and parseConfig without a password refuses it too', async () => {
  const dir = keyDir();
  try {
    writeWallet(dir, 'regtest');
    const cfgPath = writePoolConfig(dir, { network: 'regtest', keyFile: 'pool-key.json' });
    await assert.rejects(loadConfig(cfgPath, async () => 'Tabby7Whiskers!Purr9Gatf'), /wrong password for keyFile/);
    assert.throws(() => parseConfig({ network: 'regtest', nodeUrl: 'http://127.0.0.1:1', keyFile: 'pool-key.json' }, dir), /no password was given/);
    assert.equal(parseConfig({ network: 'regtest', nodeUrl: 'http://127.0.0.1:1', keyFile: 'pool-key.json' }, dir, POOL_PASSWORD).params.name, 'regtest');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a wallet file for another network is refused before the password is asked', async () => {
  const dir = keyDir();
  try {
    writeWallet(dir, 'testnet');
    let asked = 0;
    const ask = async () => {
      asked++;
      return POOL_PASSWORD;
    };
    await assert.rejects(loadConfig(writePoolConfig(dir, { network: 'regtest', keyFile: 'pool-key.json' }), ask), /wallet file for the testnet network, but this pool runs on regtest/);
    await assert.rejects(loadConfig(writePoolConfig(dir, { network: 'main', keyFile: 'pool-key.json' }), ask), /wallet file for the testnet network, but this pool runs on main/);
    assert.equal(asked, 0);
    assert.throws(
      () => parseConfig({ network: 'regtest', nodeUrl: 'http://127.0.0.1:1', keyFile: 'pool-key.json' }, dir, POOL_PASSWORD),
      /wallet file for the testnet network/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a plain phrase key file is refused on main and accepted on regtest', async () => {
  const dir = keyDir();
  try {
    writeFileSync(join(dir, 'phrase.txt'), `  ${MNEMONIC.split(' ').join('\n')}\n`);
    const expected = encodeAddress(params, keyFromMnemonic(MNEMONIC).address);
    const base = { nodeUrl: 'http://127.0.0.1:1', keyFile: 'phrase.txt' };
    let err: Error | undefined;
    try {
      parseConfig({ ...base, network: 'main' }, dir);
    } catch (e) {
      err = e as Error;
    }
    assert.ok(err, 'a plain phrase file must be refused on main');
    assert.match(err.message, /plain recovery phrase/);
    assert.match(err.message, /restore --network main --wallet/);
    assert.equal(err.message.includes(MNEMONIC.split(' ')[0] + ' ' + MNEMONIC.split(' ')[1]), false);
    let asked = 0;
    await assert.rejects(
      loadConfig(writePoolConfig(dir, { network: 'main', keyFile: 'phrase.txt' }), async () => {
        asked++;
        return POOL_PASSWORD;
      }),
      /plain recovery phrase/,
    );
    assert.equal(asked, 0);

    const cfg = parseConfig({ ...base, network: 'regtest' }, dir);
    assert.equal(encodeAddress(params, cfg.key.address), expected);
    const loaded = await loadConfig(writePoolConfig(dir, { network: 'regtest', keyFile: 'phrase.txt' }), async () => {
      throw new Error('a plain file must not ask for a password');
    });
    assert.equal(encodeAddress(params, loaded.key.address), expected);
    assert.equal(parseConfig({ ...base, network: 'testnet' }, dir).params.name, 'testnet');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('devMnemonic is still refused on main and still works on regtest', () => {
  assert.throws(() => parseConfig({ network: 'main', nodeUrl: 'http://127.0.0.1:1', devMnemonic: MNEMONIC }, tmpdir()), /devMnemonic is refused on main/);
  const cfg = parseConfig({ network: 'regtest', nodeUrl: 'http://127.0.0.1:1', devMnemonic: MNEMONIC }, tmpdir());
  assert.equal(encodeAddress(params, cfg.key.address), encodeAddress(params, keyFromMnemonic(MNEMONIC).address));
});

test('an encrypted main wallet file starts a main pool config with its own address', async () => {
  const dir = keyDir();
  try {
    const address = writeWallet(dir, 'main');
    const cfg = await loadConfig(writePoolConfig(dir, { network: 'main', keyFile: 'pool-key.json' }), async () => POOL_PASSWORD);
    assert.equal(cfg.params.name, 'main');
    assert.equal(encodeAddress(cfg.params, cfg.key.address), address);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a pool payout in the backup era is a type 3, and the status shows its fee', async () => {
  const S = 40;
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20, pplnsWindow: 1 }, { params: { ...params, backupSwitchHeight: S } });
  try {
    s.node.advance(S - s.node.height);
    const shareId = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, shareId, 1);
    await s.pool.settle();
    assert.equal(s.node.received.length, 1);
    const tx = s.node.received[0];
    assert.equal(tx.type, 3);
    assert.equal(tx.fee, BACKUP_FEE);
    assert.equal(tx.amount + tx.fee, s.node.reward - s.node.reward / 100n);
    await waitFor('a template in the backup era', () => (s.pool.tpl?.height ?? 0) > S);
    const stats = await (await fetch(`http://127.0.0.1:${s.pool.statusPort}/stats`)).json();
    assert.equal(stats.payoutTxFee, '0.16366');
    assert.equal(stats.backupPayoutTxFee, '0.16366');
  } finally {
    await s.done();
  }
});

test('a payout signed before the switch and refused after it is dropped only once no reorg can undo the switch, then paid as type 3', async () => {
  const S = 40;
  const net = { ...params, backupSwitchHeight: S };
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20, pplnsWindow: 1 }, { params: net });
  try {
    s.node.advance(S - 2 - s.node.height);
    const shareId = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, shareId, 1);
    // The type 0 is signed for the next block, height S - 1, but does not arrive.
    s.node.txFaults = ['refuse'];
    await s.pool.settle();
    assert.equal(s.node.received.length, 0);
    assert.equal(s.pool.ledger.recentPayouts(1)[0].status, 'signed');

    // Now the next block is in the backup era. The node refuses the old bytes for their era.
    s.node.advance(2);
    await s.pool.settle();
    assert.equal(s.node.received.length, 0);
    assert.equal(s.pool.ledger.recentPayouts(1)[0].status, 'signed', 'kept while a reorg could still go below the switch');

    s.node.advance(net.maxReorgDepth);
    await s.pool.settle();
    const payouts = s.pool.ledger.recentPayouts(5);
    assert.deepEqual(payouts.map((p) => p.status).sort(), ['failed', 'sent']);
    assert.equal(s.node.received.length, 1);
    assert.equal(s.node.received[0].type, 3);
    assert.equal(s.node.received[0].nonce, 0);
    assert.equal(s.node.received[0].fee, BACKUP_FEE);
  } finally {
    await s.done();
  }
});
