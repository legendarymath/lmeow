import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { Socket } from 'node:net';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { blockId,
  COIN,
  decodeAddress,
  encodeAddress,
  fromHex,
  getParams,
  keyFromMnemonic,
  walletKeyFromSeed,
  newMnemonic,
  parseHeader,
  serializeTx,
  sha3,
  targetFromDifficulty,
  toHex,
  txId,
  utf8,
  workHeader,
} from '../core/index.ts';
import { signPayout } from './payout-tx.ts';
import type { BlockHeader, Params } from '../core/index.ts';
import { loadConfig, parseConfig } from './config.ts';
import { MIN_SCRYPT_N, encryptKeystore, writeKeystore } from '../wallet/keystore.ts';
import type { PoolConfig } from './config.ts';
import { DEFAULT_LIMITS, Pool, formatLmeow } from './pool.ts';
import type { PoolLimits } from './pool.ts';
import { Ledger } from './ledger.ts';
import { splitReward } from './pplns.ts';
import { retarget } from './vardiff.ts';
import { stratumPrevhash } from './stratum.ts';
import { FakeNode } from './fake-node.ts';
import { requestPath } from './status.ts';
import { checkPool, guardLedgerKey } from './check.ts';
import { capShareDifficulty } from './vardiff.ts';
import { stratumDifficultyOfBlock, workOfTarget } from './stratum.ts';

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
    // Bounded: the search is synchronous, so no test timeout could stop it.
    for (let n = start; n < start + 5_000_000; n++) if (ok(this.hash(job, en2, job.ntime, n))) return n;
    throw new Error(`no nonce from ${start} on meets the condition`);
  }

  close(): void {
    this.socket.destroy();
  }
}

async function setup(netDifficulty: bigint, over: Record<string, unknown> = {}, opts: { now?: () => number; params?: Params; limits?: Partial<PoolLimits>; log?: (l: string) => void; node?: (n: FakeNode) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-pool-'));
  const net = opts.params ?? params;
  const node = new FakeNode(net, netDifficulty);
  await node.start();
  node.advance(3);
  opts.node?.(node);
  const parsed = parseConfig(
    { network: 'regtest', nodeUrl: node.url, devMnemonic: MNEMONIC, minerPort: 0, statusPort: 0, dataDir: 'data', pollMs: 50, startDifficulty: 0.01, ...over },
    dir,
  );
  // A test network with a switch height is a copy of regtest, so it is set after parsing.
  const cfg: PoolConfig = { ...parsed, params: net };
  const pool = new Pool(cfg, { log: opts.log ?? (() => {}), now: opts.now, limits: opts.limits });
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
    while (m.hash(job, '00000004', rolled, n) > target) if (++n >= 5_000_000) throw new Error('no share at the rolled ntime');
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
  // Round 10: the pool's log is kept, so a wait that runs out (seen once on a loaded rented machine) shows why.
  const logs: string[] = [];
  const s = await setup(5000n, {}, { log: (l) => logs.push(`${new Date().toISOString().slice(11, 23)} ${l}`) });
  try {
    const m = await s.miner();
    const job = await m.join(ALICE);
    const blockTarget = targetFromDifficulty(5000n);
    const a = m.find(job, '0000aaaa', (h) => h <= blockTarget);
    const b = m.find(job, '0000aaaa', (h) => h <= blockTarget, a + 1);
    const [r1, r2] = await Promise.all([m.submit(ALICE, job, '0000aaaa', job.ntime, a), m.submit(ALICE, job, '0000aaaa', job.ntime, b)]);
    assert.equal(r1.result, true);
    assert.equal(r2.result, true);
    await waitFor('block at the node', () => s.node.submitted.length === 1 && s.pool.ledger.recentBlocks(1).filter((b) => (b.status as string) !== 'submitted').length === 1);
    const sent = parseHeader(fromHex(s.node.submitted[0].headerHex));
    const want = expectedHeader(s.node, job, m.extranonce1, '0000aaaa', job.ntime, a, s.node.submitted[0].templateId);
    assert.equal(toHex(workHeader(sent)), toHex(workHeader(want)));
    assert.equal(sent.nonce, BigInt(a));
    assert.equal(s.node.height, sent.height);
    // The bound: the pool asks for a new template right after the node's answer, and its poll every
    // 50 ms sees the new tip as well. Each request has a 10 s limit, so 20 s covers a node that hangs.
    await waitFor('job for the next height', () => m.job.clean && m.job.prevhash !== job.prevhash, 20_000).catch((e) => {
      throw new Error(`${(e as Error).message}. Last job ${JSON.stringify(m.job).slice(0, 200)}, miner closed ${m.closed}. Pool log:\n${logs.slice(-30).join('\n')}`);
    });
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
    await waitFor('block recorded', () => s.pool.ledger.recentBlocks(1).filter((b) => (b.status as string) !== 'submitted').length === 1);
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
    assert.equal(ledger.creditBlock('aa'.repeat(32), 20, 100), true);
    assert.equal(ledger.creditBlock('aa'.repeat(32), 21, 100), false);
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
    await waitFor('block recorded', () => s.pool.ledger.recentBlocks(1).filter((b) => (b.status as string) !== 'submitted').length === 1);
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
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 });
  try {
    s.node.advance(40);
    let shareId = 0;
    const payRound = async (height: number, who: string) => {
      shareId = s.pool.ledger.addShare(who, 'w', 1000n, height, 1);
      s.pool.ledger.addBlock(s.node.ids[height], height, s.node.reward, shareId, 1, 1000n);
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
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { params: { ...params, backupSwitchHeight: S } });
  try {
    s.node.advance(S - s.node.height);
    const shareId = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, shareId, 1, 1000n);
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
  // Round 10c: the pool's log and the fake node's request and connection log with times, printed
  // when a check fails.
  const logs: string[] = [];
  const t0 = Date.now();
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { params: net, log: (l) => logs.push(`${Date.now() - t0} ${l}`) });
  try {
    s.node.advance(S - 2 - s.node.height);
    const shareId = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, shareId, 1, 1000n);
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
  } catch (e) {
    console.log(`TYPE3 DIAG pool log:\n${logs.join('\n')}\nTYPE3 DIAG node:\n${s.node.connLog.slice(-300).join('\n')}\nTYPE3 DIAG rows ${JSON.stringify(s.pool.ledger.recentPayouts(5).map((p) => [p.nonce, p.status, p.proof, p.hex.slice(0, 6)]))}`);
    throw e;
  } finally {
    await s.done();
  }
});

// Round 7: the ledger is checked against the node's best chain at start and before every payout round.
const ledgerLines = (logs: string[]) => logs.filter((l) => l.startsWith('MUST ACT: the pool ledger does not match'));
const posts = (node: FakeNode) => node.requests.filter((r) => r.startsWith('POST /tx')).length;

test('a ledger moved to a node on another chain holds every payout with one must act line, and after the README repair the pool pays again', async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 });
  const node2 = new FakeNode(params, HARD);
  await node2.start();
  try {
    s.node.advance(40);
    let shareId = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, shareId, 1, 1000n);
    await s.pool.settle();
    s.node.advance(25);
    await s.pool.settle();
    shareId = s.pool.ledger.addShare(BOB, 'w', 1000n, 30, 1);
    s.pool.ledger.addBlock(s.node.ids[30], 30, s.node.reward, shareId, 1, 1000n);
    await s.pool.settle();
    const pays = s.pool.ledger.recentPayouts(5).sort((a, b) => a.nonce - b.nonce);
    assert.deepEqual(pays.map((p) => [p.nonce, p.status]), [[0, 'confirmed'], [1, 'sent']]);
    assert.deepEqual(s.node.received.map((t) => t.type), [0, 2]);
    await s.pool.stop();

    // The same chain up to height 19, another one from 20 on: block 5 is real, block 30 and both payouts are not.
    node2.advance(68);
    assert.equal(node2.ids[19], s.node.ids[19]);
    node2.reorgFrom(20);
    node2.fund(s.pool.address, 1_000_000n * COIN);
    const logs: string[] = [];
    const cfg2: PoolConfig = { ...s.cfg, nodeUrl: node2.url };
    const pool2 = new Pool(cfg2, { log: (l) => logs.push(l) });
    await pool2.start();
    try {
      assert.equal(ledgerLines(logs).length, 1);
      const line = ledgerLines(logs)[0];
      assert.match(line, /final block 44 /);
      assert.match(line, new RegExp(`block 30 ${s.node.ids[30].slice(0, 16)} is credited, the node has ${node2.ids[30].slice(0, 16)}`));
      assert.match(line, new RegExp(`payout nonce 0 tx ${pays[0].txid.slice(0, 16)} to ${ALICE} of [0-9.]+ LMEOW is marked confirmed, the node does not know it`));
      assert.match(line, /payout nonce 1 waits, but the node's next nonce is 0/);
      assert.doesNotMatch(line, /block 5 /);
      const before = dumpDb(pool2.ledger);
      await pool2.settle();
      await pool2.settle();
      assert.equal(posts(node2), 0, 'a payout was sent while the ledger did not match');
      assert.equal(node2.received.length, 0);
      assert.equal(ledgerLines(logs).length, 1, 'the line comes at most once a minute');
      assert.ok(String(pool2.ledgerMismatch).includes('block 30'));
      assert.equal(dumpDb(pool2.ledger), before, 'a pass with a hard mismatch changed a row');
    } finally {
      await pool2.stop();
    }

    // The repair steps of the README as written, with the pool stopped and node2 running.
    const led = new Ledger(s.cfg.dataDir);
    // Step 1: each named block.
    led.db.prepare("UPDATE blocks SET status = 'orphaned' WHERE block_id = ?").run(s.node.ids[30]);
    led.db.prepare('DELETE FROM credits WHERE block_id = ?').run(s.node.ids[30]);
    led.close();
    // Step 2: each named payout, through the command.
    const file = join(s.dir, 'pool2.json');
    writeFileSync(file, JSON.stringify({ network: 'regtest', nodeUrl: node2.url, devMnemonic: MNEMONIC, dataDir: s.cfg.dataDir, minerPort: 0, statusPort: 0, payoutThreshold: '1', confirmations: 20 }));
    const r = await runTool('src/pool/resend.ts', ['--config', file, '--txid', pays[0].txid]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /the node took payout nonce 0/);
    assert.deepEqual(node2.received.map((t) => [t.type, t.nonce, encodeAddress(params, t.to)]), [[0, 0, ALICE]]);
    // Step 3.
    const led3 = new Ledger(s.cfg.dataDir);
    led3.db.exec("DELETE FROM final WHERE kind IN ('block', 'payout')");
    led3.close();

    // Step 4.
    const logs3: string[] = [];
    const pool3 = new Pool(cfg2, { log: (l) => logs3.push(l) });
    await pool3.start();
    try {
      await pool3.settle();
      assert.equal(ledgerLines(logs3).length, 0, logs3.join('\n'));
      // BOB's transfer was signed, so it stands: its stored bytes go out once the check is clean.
      assert.deepEqual(node2.received.map((t) => [t.type, t.nonce, encodeAddress(params, t.to)]), [[0, 0, ALICE], [2, 1, BOB]]);
      node2.advance(25);
      await pool3.settle();
      await pool3.settle();
      // Paid once each. BOB's credit is gone and his payout stands: an advance, below zero by exactly its amount.
      assert.deepEqual(node2.received.map((t) => [t.type, t.nonce, encodeAddress(params, t.to)]), [[0, 0, ALICE], [2, 1, BOB]]);
      assert.equal(pool3.ledger.balances().get(BOB), -BigInt(pays[1].amount));
      assert.deepEqual(pool3.ledger.recentPayouts(5).map((p) => p.status).sort(), ['confirmed', 'confirmed']);
      // A later credit below the payout pays BOB nothing.
      const sid = pool3.ledger.addShare(BOB, 'w', 1000n, 40, 1);
      pool3.ledger.addBlock(node2.ids[40], 40, BigInt(pays[1].amount) / 2n, sid, 1, 1000n);
      await pool3.settle();
      assert.equal(node2.received.length, 2, 'BOB was paid while his balance is below zero');
      assert.ok(pool3.ledger.balances().get(BOB)! < 0n);
    } finally {
      await pool3.stop();
    }
  } finally {
    await node2.stop();
    await s.node.stop();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

// The whole database as text, to show that a pass changed nothing.
function dumpDb(ledger: Ledger): string {
  const out: Record<string, unknown[]> = {};
  for (const t of ['shares', 'blocks', 'credits', 'payouts', 'final']) out[t] = ledger.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all();
  return JSON.stringify(out);
}

// Runs one of the pool's command line tools as the operator would, without blocking this process.
function runTool(script: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((res) => {
    // The script of this copy of the code, wherever the tests run from.
    const file = fileURLToPath(new URL(`../../${script}`, import.meta.url));
    const child = spawn(process.execPath, [file, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const t = setTimeout(() => child.kill(), 60_000);
    child.on('exit', (code) => {
      clearTimeout(t);
      res({ code, out, err });
    });
  });
}

test('a waiting type 2 payout while the node has no key for the pool holds payouts, and a credited block above the node tip holds them until the node catches up', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    s.node.advance(30);
    const { tx, fee } = signPayout(params, s.pool.key, 2, s.node.height + 1, 0, decodeAddress(params, ALICE), 2n * COIN);
    s.pool.ledger.addPayout({ address: ALICE, amount: (2n * COIN).toString(), fee: fee.toString(), nonce: 0, txid: toHex(txId(tx)), hex: toHex(serializeTx(tx, true)), created: 1 });
    await s.pool.settle();
    assert.equal(ledgerLines(logs).length, 1);
    assert.match(ledgerLines(logs)[0], /payout nonce 0 is a type 2, but the node has no key stored for the pool/);
    assert.equal(posts(s.node), 0);
    s.pool.ledger.setPayoutStatus(toHex(txId(tx)), 'failed');

    // A credited row for a height the node does not have yet.
    s.pool.ledger.db.prepare("INSERT INTO blocks (block_id, height, reward, last_share, found_at, status) VALUES (?, ?, '1', 0, 1, 'credited')").run('ab'.repeat(32), 40);
    await s.pool.settle();
    assert.ok(String(s.pool.ledgerMismatch).includes('block 40 abababababababab is credited, the node has no block there (tip 33)'));
    assert.equal(posts(s.node), 0);
  } finally {
    await s.done();
  }
});

test('on a pruning node a confirmed payout counts as on the chain only when the node has used its nonce', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    s.node.advance(40);
    const shareId = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, shareId, 1, 1000n);
    await s.pool.settle();
    s.node.advance(25);
    await s.pool.settle();
    const p0 = s.pool.ledger.recentPayouts(1)[0];
    assert.equal(p0.status, 'confirmed');
    s.node.prunedTx = true;
    await s.pool.settle();
    assert.equal(ledgerLines(logs).length, 0);
    // A pruned answer for a confirmed row whose nonce the node has not used is a mismatch.
    s.pool.ledger.db.prepare("UPDATE payouts SET nonce = 5 WHERE txid = ?").run(p0.txid);
    s.pool.ledger.db.prepare("DELETE FROM final WHERE kind = 'payout'").run();
    await s.pool.settle();
    assert.equal(ledgerLines(logs).length, 1);
    assert.match(ledgerLines(logs)[0], /payout nonce 5 .* the node pruned it and its next nonce is 1/);
  } finally {
    await s.done();
  }
});

test('auxSwitchHeight in the pool config: taken on regtest and testnet, refused on main', () => {
  const base = { network: 'regtest', nodeUrl: 'http://127.0.0.1:1', devMnemonic: MNEMONIC };
  assert.equal(parseConfig(base, tmpdir()).params.auxSwitchHeight, getParams('regtest').auxSwitchHeight);
  assert.equal(parseConfig({ ...base, auxSwitchHeight: 7 }, tmpdir()).params.auxSwitchHeight, 7);
  assert.equal(parseConfig({ ...base, network: 'testnet', auxSwitchHeight: 9 }, tmpdir()).params.auxSwitchHeight, 9);
  assert.throws(() => parseConfig({ ...base, auxSwitchHeight: 0 }, tmpdir()), /auxSwitchHeight must be a whole number/);
  assert.throws(() => parseConfig({ ...base, network: 'main', auxSwitchHeight: 7 }, tmpdir()), /auxSwitchHeight is refused on main/);
  assert.equal(getParams('regtest').auxSwitchHeight, null, 'regtest itself is unchanged');
});

// Round 8: a block is credited, and a payout marked confirmed, only when the count has reached
// confirmations and the node calls it settled. From S on, after a stall, cheap fast blocks can stack
// 20 deep in seconds and still be dropped by a heavier run. These tests drive the node's answer.
function poolBlock(s: { pool: Pool; node: FakeNode }, height: number, who = ALICE): string {
  const sid = s.pool.ledger.addShare(who, 'w', 1000n, height, 1);
  s.pool.ledger.addBlock(s.node.ids[height], height, s.node.reward, sid, 1, 1000n);
  return s.node.ids[height];
}

test('a fast climb: the pool block 30 deep stays pending while the node does not call it settled, then a heavier run drops it and nobody is credited', async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 });
  try {
    s.node.advance(2);
    s.node.settledRule = () => false;
    const id = poolBlock(s, 5);
    s.node.advance(30);
    await s.pool.settle();
    let b = s.pool.ledger.recentBlocks(1)[0];
    assert.equal(b.status, 'pending');
    assert.equal(b.confirmations, 31);
    assert.equal(s.pool.ledger.creditsFor(id).size, 0);
    s.node.reorgFrom(5);
    s.node.advance(5);
    await s.pool.settle();
    b = s.pool.ledger.recentBlocks(1)[0];
    assert.equal(b.status, 'orphaned');
    assert.equal(s.pool.ledger.creditsFor(id).size, 0);
    assert.equal(s.pool.ledger.balances().size, 0);
    assert.equal(s.node.received.length, 0);
  } finally {
    await s.done();
  }
});

test('the same climb without the drop: credited once the node calls the block settled', async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 });
  try {
    s.node.advance(2);
    let settled = false;
    s.node.settledRule = () => settled;
    const id = poolBlock(s, 5);
    s.node.advance(30);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'pending');
    settled = true;
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'credited');
    assert.ok(s.pool.ledger.creditsFor(id).size > 0);
  } finally {
    await s.done();
  }
});

test('a steady chain: settled from 11 confirmations, so the block is credited at 20 as before', async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 });
  try {
    s.node.advance(2);
    poolBlock(s, 5);
    s.node.advance(18);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'pending');
    assert.equal(s.pool.ledger.recentBlocks(1)[0].confirmations, 19);
    s.node.advance(1);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'credited');
  } finally {
    await s.done();
  }
});

test('a payout mined in a fast climb is not marked confirmed until the node calls it settled', async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 });
  try {
    s.node.advance(30);
    let climbFrom = Infinity;
    s.node.settledRule = (h, c) => c >= 11 && h < climbFrom;
    poolBlock(s, 5);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'credited');
    assert.equal(s.node.received.length, 1);
    climbFrom = s.node.height + 1;
    s.node.advance(25);
    await s.pool.settle();
    const p = s.pool.ledger.recentPayouts(1)[0];
    assert.equal(p.status, 'sent', 'a payout 25 deep in blocks the node does not call settled was marked confirmed');
    climbFrom = Infinity;
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentPayouts(1)[0].status, 'confirmed');
  } finally {
    await s.done();
  }
});

test('confirmations under 11: the node calls a block settled from 11 on, so the pool credits at 11, not earlier', async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 3 });
  try {
    s.node.advance(2);
    poolBlock(s, 5);
    s.node.advance(9);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'pending');
    assert.equal(s.pool.ledger.recentBlocks(1)[0].confirmations, 10);
    s.node.advance(1);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'credited');
  } finally {
    await s.done();
  }
});

test('a node without the settled field: one line at start, and settled means more than 10 confirmations, as on launch day', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 3 }, { log: (l) => logs.push(l), node: (n) => (n.settledRule = null) });
  try {
    const line = (l: string) => l.startsWith('the node does not serve the settled field');
    assert.equal(logs.filter(line).length, 1);
    s.node.advance(2);
    poolBlock(s, 5);
    s.node.advance(9);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'pending');
    s.node.advance(1);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'credited', 'at 11 confirmations');
    assert.equal(logs.filter(line).length, 1);
  } finally {
    await s.done();
  }
});

test('settled going back to false after a credit undoes nothing: the credit and the confirmed payout stay, and the ledger check stays quiet while the rows are on the chain', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    s.node.advance(30);
    const id = poolBlock(s, 5);
    await s.pool.settle();
    s.node.advance(25);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'credited');
    assert.equal(s.pool.ledger.recentPayouts(1)[0].status, 'confirmed');
    const credits = s.pool.ledger.creditsFor(id);
    s.node.settledRule = () => false;
    await s.pool.settle();
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'credited');
    assert.deepEqual(s.pool.ledger.creditsFor(id), credits);
    assert.equal(s.pool.ledger.recentPayouts(1)[0].status, 'confirmed');
    assert.equal(ledgerLines(logs).length, 0);
  } finally {
    await s.done();
  }
});

// Round 8b: a given up row is reopened when its settled rival is replaced later.
test('a given up block whose settled rival is later replaced is reopened, turns pending, and is credited once settled', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    s.node.advance(2);
    const id = poolBlock(s, 5);
    const ours = s.node.ids.slice();
    s.node.reorgFrom(5);
    s.node.advance(15);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'orphaned');
    assert.equal(s.pool.ledger.openBlocks().length, 0, 'not given up once its rival is settled');
    assert.ok(logs.some((l) => l.includes('is given up')));
    // A heavier branch with the pool's block comes back, as a branch with twice the work would.
    s.node.ids = ours;
    s.node.advance(5);
    await s.pool.settle();
    assert.equal(logs.filter((l) => l.includes('is looked at again')).length, 1);
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'pending');
    s.node.advance(15);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'credited');
    assert.ok(s.pool.ledger.creditsFor(id).size > 0);
  } finally {
    await s.done();
  }
});

test('a given up block whose rival stays: one block read per pass and nothing else', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    s.node.advance(2);
    poolBlock(s, 5);
    s.node.reorgFrom(5);
    s.node.advance(15);
    await s.pool.settle();
    assert.equal(s.pool.ledger.openBlocks().length, 0);
    for (let i = 0; i < 3; i++) {
      s.node.advance(1);
      const from = s.node.requests.length;
      await s.pool.settle();
      const reads = s.node.requests.slice(from).filter((r) => r.startsWith('GET /block/'));
      assert.deepEqual(reads, ['GET /block/5 '], `pass ${i}`);
    }
    assert.equal(logs.filter((l) => l.includes('is looked at again')).length, 0);
    assert.equal(s.pool.ledger.recentBlocks(1)[0].status, 'orphaned');
  } finally {
    await s.done();
  }
});

test('with two given up rows only the higher rival is read, and when it is replaced only the row whose rival is gone is reopened', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    s.node.advance(2);
    poolBlock(s, 5);
    s.node.reorgFrom(5);
    s.node.advance(4);
    const id9 = poolBlock(s, 9);
    const keep = s.node.ids.slice(0, 9);
    s.node.reorgFrom(9);
    s.node.advance(15);
    await s.pool.settle();
    assert.equal(s.pool.ledger.openBlocks().length, 0);
    const from = s.node.requests.length;
    await s.pool.settle();
    assert.deepEqual(s.node.requests.slice(from).filter((r) => r.startsWith('GET /block/')), ['GET /block/9 ']);
    // Height 9 gets the pool's block back. Height 5 keeps its rival.
    s.node.ids = [...keep, id9];
    s.node.advance(3);
    await s.pool.settle();
    const again = logs.filter((l) => l.includes('is looked at again'));
    assert.equal(again.length, 1);
    assert.match(again[0], /^block 9 /);
    assert.deepEqual(s.pool.ledger.openBlocks().map((b) => b.height), [9]);
  } finally {
    await s.done();
  }
});

// Round 9 F1: one HTTP request target used to stop the whole pool process (new URL threw in the handler).
function rawGet(port: number, target: string): Promise<string> {
  return new Promise((res) => {
    const s = connect(port, '127.0.0.1');
    let out = '';
    s.setEncoding('utf8');
    s.on('data', (d: string) => (out += d));
    s.on('error', () => res(out));
    s.on('close', () => res(out));
    s.write(`GET ${target} HTTP/1.1\r\nHost: pool\r\nConnection: close\r\n\r\n`);
    setTimeout(() => s.destroy(), 5000);
  });
}

test('round 9 F1: request targets that made new URL throw answer 400, the pool keeps running, a miner stays connected and gets work', async () => {
  const s = await setup(HARD);
  try {
    const m = await s.miner();
    await m.join(ALICE);
    const bad = ['//', '/\\', '//[', '//[/../stats', '//x', '/\\x', '/' + 'a'.repeat(600), 'stats', '*', 'http://x/stats'];
    for (const t of bad) {
      const answer = await rawGet(s.pool.statusPort, t);
      assert.match(answer, /^HTTP\/1\.1 400 /, `target ${JSON.stringify(t)} answered ${JSON.stringify(answer.slice(0, 40))}`);
    }
    assert.match(await rawGet(s.pool.statusPort, '/stats?x=1'), /^HTTP\/1\.1 200 /);
    assert.match(await rawGet(s.pool.statusPort, '/'), /^HTTP\/1\.1 200 /);
    assert.match(await rawGet(s.pool.statusPort, '/nothing'), /^HTTP\/1\.1 404 /);
    assert.equal(m.closed, false);
    const jobs = m.jobs.length;
    s.node.advance(1);
    await waitFor('a job after the bad requests', () => m.jobs.length > jobs);
  } finally {
    await s.done();
  }
});

test('round 9 F1 sweep: stratum lines whose handling could throw close only their own connection, other miners keep their work', async () => {
  const s = await setup(HARD);
  try {
    const good = await s.miner();
    await good.join(ALICE);
    const lines = [
      '{"id":1,"method":{"toString":1}}',
      '{"id":2,"method":"mining.suggest_difficulty","params":[{"toString":1,"valueOf":1}]}',
      'null',
      '5',
      '[]',
    ];
    for (const line of lines) {
      const bad = await s.miner();
      await bad.call('mining.subscribe', []);
      bad.socket.write(line + '\n');
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(good.closed, false);
    const jobs = good.jobs.length;
    s.node.advance(1);
    await waitFor('a job after the odd lines', () => good.jobs.length > jobs);
    const probe = await s.miner();
    await probe.join(BOB);
  } finally {
    await s.done();
  }
});

test('round 9 F1: requestPath takes the text before the first question mark and refuses targets with two leading slashes', () => {
  assert.equal(requestPath('/stats?x'), '/stats');
  assert.equal(requestPath('/'), '/');
  for (const t of ['', '//', '/\\', 'x', undefined, '/' + 'a'.repeat(512)]) assert.equal(requestPath(t), null, JSON.stringify(t));
  assert.equal(requestPath('/' + 'a'.repeat(511))?.length, 512);
});

// ---------------------------------------------------------------- Round 9 (second attacker) ----

// One payout to ALICE for a credited block at height 5, sent and in the node's mempool.
async function oneSentPayout(s: Awaited<ReturnType<typeof setup>>, who = ALICE) {
  s.node.advance(40);
  const sid = s.pool.ledger.addShare(who, 'w', 1000n, 5, 1);
  s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, sid, 1, 1000n);
  await s.pool.settle();
  const p = s.pool.ledger.recentPayouts(1)[0];
  assert.equal(p.status, 'sent');
  return p;
}

const poolAcct = (s: Awaited<ReturnType<typeof setup>>) => s.node.accounts.get(toHex(decodeAddress(params, s.pool.address)))!;

test('round 9 F2: a sent payout the node answers as pruned while its nonce is used stays open, nothing goes back to a balance, one must act line', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    const p0 = await oneSentPayout(s);
    s.node.advance(1);
    const once = s.node.balanceOf(ALICE);
    s.node.prunedTx = true;
    for (let i = 0; i < 3; i++) {
      await s.pool.settle();
      s.node.advance(1);
    }
    assert.equal(s.pool.ledger.recentPayouts(5).find((r) => r.txid === p0.txid)!.status, 'sent');
    assert.equal(s.pool.ledger.balances().get(ALICE) ?? 0n, 0n, 'the amount went back to the balance');
    assert.equal(s.node.balanceOf(ALICE), once, 'paid again');
    assert.equal(logs.filter((l) => l.startsWith('MUST ACT: payout nonce 0')).length, 1);
  } finally {
    await s.done();
  }
});

test('round 9 F2: a sent payout whose nonce another transfer used turns failed only once the tip where that was seen is settled', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    const p0 = await oneSentPayout(s);
    // Another transfer of the pool's key took nonce 0 in a block; the pool's own one is gone.
    s.node.pending = [];
    poolAcct(s).nonce += 1;
    s.node.advance(1);
    await s.pool.settle();
    const status = () => s.pool.ledger.recentPayouts(5).find((r) => r.txid === p0.txid)!.status;
    assert.equal(status(), 'sent', 'failed at once on a block that can still be replaced');
    s.node.advance(3);
    await s.pool.settle();
    assert.equal(status(), 'sent', 'failed before the noted tip is settled');
    s.node.advance(12);
    await s.pool.settle();
    assert.equal(status(), 'failed');
    assert.ok(logs.some((l) => l.includes('is held by another transaction in a settled block')));
  } finally {
    await s.done();
  }
});

test('round 9 F2: when another row of the pool at the same nonce is the one in the chain, that row turns confirmed and the amount is owed once', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    const p0 = await oneSentPayout(s);
    // A second row at nonce 0 (as resign.ts writes), whose bytes are the ones mined.
    const m = s.node.pending[0];
    s.pool.ledger.db.prepare("UPDATE payouts SET txid = ?, status = 'failed' WHERE txid = ?").run('ff'.repeat(32), p0.txid);
    s.pool.ledger.addPayout({ address: p0.address, amount: p0.amount, fee: p0.fee, nonce: 0, txid: p0.txid, hex: p0.hex, created: 1 });
    s.pool.ledger.db.prepare("UPDATE payouts SET status = 'sent' WHERE txid = ?").run(p0.txid);
    s.pool.ledger.db.prepare("UPDATE payouts SET status = 'sent' WHERE txid = ?").run('ff'.repeat(32));
    s.pool.ledger.db.prepare("UPDATE payouts SET status = 'sent' WHERE txid = ?").run(p0.txid);
    void m;
    s.node.advance(25);
    await s.pool.settle();
    await s.pool.settle();
    // The pool's own bytes are in a block. The other row is judged once the tip where its nonce was seen used settles.
    s.node.advance(25);
    await s.pool.settle();
    const rows = s.pool.ledger.payoutsAtNonce(0);
    assert.deepEqual(rows.map((r) => [r.txid === p0.txid, r.status]).sort(), [[false, 'failed'], [true, 'confirmed']].sort(), logs.join('\n'));
    assert.equal(s.pool.ledger.balances().get(ALICE) ?? 0n, 0n);
  } finally {
    await s.done();
  }
});

test('round 9 F3: a block the node took but answered after the 10 s limit is in the ledger from before the submit, and is credited once settled', { timeout: 120_000 }, async () => {
  const logs: string[] = [];
  const s = await setup(5000n, {}, { log: (l) => logs.push(l) });
  try {
    s.node.answerDelay = (path) => (path === '/mining/submit' ? 10_500 : 0);
    const m = await s.miner();
    const job = await m.join(ALICE);
    const n = m.find(job, '0000aaaa', (h) => h <= targetFromDifficulty(5000n));
    assert.equal((await m.submit(ALICE, job, '0000aaaa', job.ntime, n)).result, true);
    const row = s.pool.ledger.recentBlocks(1)[0];
    assert.equal(row.status, 'submitted');
    assert.equal(BigInt(row.window_work!), 2n * workOfTarget(targetFromDifficulty(5000n)));
    await waitFor('the pool gave up on the answer', () => logs.some((l) => l.includes('no answer from the node')), 30_000);
    s.node.answerDelay = null;
    // The row stays. A settle pass may already have seen the block on the chain and made it pending.
    assert.ok(['submitted', 'pending'].includes(s.pool.ledger.recentBlocks(1)[0].status));
    s.node.advance(25);
    await s.pool.settle();
    const row2 = s.pool.ledger.recentBlocks(1)[0];
    assert.equal(row2.status, 'credited');
    assert.ok((s.pool.ledger.creditsFor(row2.block_id).get(ALICE) ?? 0n) > 0n);
  } finally {
    await s.done();
  }
});

test('round 9 F3: a block the node clearly refuses leaves no row', async () => {
  const logs: string[] = [];
  const s = await setup(5000n, {}, { log: (l) => logs.push(l) });
  try {
    const m = await s.miner();
    const job = await m.join(ALICE);
    const n = m.find(job, '0000aaab', (h) => h <= targetFromDifficulty(5000n));
    s.node.submitFaults = ['bad-block'];
    assert.equal((await m.submit(ALICE, job, '0000aaab', job.ntime, n)).result, true);
    await waitFor('the refusal', () => logs.some((l) => l.includes('refused by node')));
    assert.equal(s.pool.ledger.recentBlocks(5).length, 0);
  } finally {
    await s.done();
  }
});

test('round 9 F4: a held solution after 10,000 floor shares pays the attacker only its real share of the work', () => {
  const real = new Ledger(':memory:');
  try {
    // The dump: 10,000 floor shares worth 650 work each, then the held solution, against a block worth
    // 70,000,000 (a block on main is worth far more, which only makes the dump smaller). The window is twice the block.
    for (let i = 0; i < 2000; i++) real.addShare(i % 2 ? ALICE : BOB, 'w', 100_000n, 10, 1);
    let sid = 0;
    for (let i = 0; i < 10_000; i++) sid = real.addShare(CAROL, 'w', 650n, 10, 1);
    const reward = 5_000_000_000_000n;
    real.addBlock('cc'.repeat(32), 10, reward, sid, 1, 2n * 70_000_000n);
    real.creditBlock('cc'.repeat(32), 20, 100);
    const c = real.creditsFor('cc'.repeat(32));
    const pot = reward - reward / 100n;
    const share = (c.get(CAROL)! * 10_000n) / pot;
    // 6,500,000 of 140,000,000 is 4.64 percent.
    assert.ok(share >= 463n && share <= 465n, `the attacker got ${share} of 10,000`);
    assert.equal(c.get(ALICE)! + c.get(BOB)! + c.get(CAROL)!, pot);
  } finally {
    real.close();
  }
});

// A seeded generator for the simulation below. Not used by the pool.
function lcg(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

test('round 9 F4: honest miners with different share difficulties are paid in proportion to their work over 200 blocks', () => {
  const ledger = new Ledger(':memory:');
  try {
    const rnd = lcg(7);
    // Hash rates 1 : 2 : 5, share work 50, 400 and 3,000. A block is worth 20,000 on average.
    const miners = [
      { a: ALICE, rate: 1, work: 50 },
      { a: BOB, rate: 2, work: 400 },
      { a: CAROL, rate: 5, work: 3000 },
    ];
    const blockWork = 20_000;
    const acc = [0, 0, 0];
    let found = 0;
    let lastShare = 0;
    for (let step = 0; found < 200 && step < 50_000_000; step++) {
      // One unit of work, done by a miner in proportion to its rate.
      const r = rnd() * 8;
      const i = r < 1 ? 0 : r < 3 ? 1 : 2;
      acc[i]++;
      if (acc[i] >= miners[i].work) {
        acc[i] = 0;
        lastShare = ledger.addShare(miners[i].a, 'w', BigInt(miners[i].work), 1, 1);
      }
      if (rnd() < 1 / blockWork && lastShare > 0) {
        const id = found.toString(16).padStart(64, '0');
        ledger.addBlock(id, found + 1, 1_000_000_000n, lastShare, 1, 2n * BigInt(blockWork));
        ledger.creditBlock(id, 20, 0);
        found++;
      }
    }
    assert.equal(found, 200);
    const b = ledger.balances();
    const total = Number(b.get(ALICE)! + b.get(BOB)! + b.get(CAROL)!);
    const got = [ALICE, BOB, CAROL].map((a) => Number(b.get(a)!) / total);
    const want = [1 / 8, 2 / 8, 5 / 8];
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(got[i] - want[i]) < 0.03, `miner ${i}: ${got[i].toFixed(4)} of the pay, ${want[i]} of the work`);
  } finally {
    ledger.close();
  }
});

test('round 9 F4: a config with pplnsWindow is refused with a line that names pplnsBlocks', () => {
  assert.throws(() => parseConfig({ network: 'regtest', nodeUrl: 'http://127.0.0.1:1', devMnemonic: MNEMONIC, pplnsWindow: 10000 }, tmpdir()), /pplnsWindow counted shares.*Use pplnsBlocks/);
  assert.equal(parseConfig({ network: 'regtest', nodeUrl: 'http://127.0.0.1:1', devMnemonic: MNEMONIC }, tmpdir()).pplnsBlocks, 2);
});

test('round 9 F6: a flood of lines on one connection closes it and counts against its address, and an honest miner is answered quickly meanwhile', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, {}, { log: (l) => logs.push(l) });
  try {
    const honest = await s.miner();
    await honest.join(ALICE);
    const flood = await s.miner();
    const lines = '{"id":1,"method":"mining.configure","params":[]}\n'.repeat(5000) + 'not json\n'.repeat(1000);
    flood.socket.write(lines);
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = Date.now();
      await honest.call('mining.configure', []);
      times.push(Date.now() - t0);
    }
    await waitFor('the flood connection is closed', () => flood.closed);
    assert.ok(logs.some((l) => l.includes('lines a second')));
    assert.ok(Math.max(...times) < 300, `honest answer times ${times.join(', ')} ms`);
    assert.equal(honest.closed, false);
  } finally {
    await s.done();
  }
});

test('round 9 F6: an honest miner at the highest honest pace never runs dry of line tokens', async () => {
  let now = 1_000_000_000;
  const s = await setup(HARD, {}, { now: () => now });
  try {
    const m = await s.miner();
    await m.join(ALICE);
    // 100 lines a second for 30 s of pool time, above what a miner sends: shares at the vardiff pace of one
    // in 10 s, a burst of a few after each job, and the odd keepalive. Lines that are not shares, so that no
    // share check closes the connection for another reason.
    for (let i = 0; i < 3000; i++) {
      now += 10;
      await m.call(i % 2 === 0 ? 'mining.extranonce.subscribe' : 'mining.configure', []);
    }
    // And a burst of 250 at once on top.
    await Promise.all(Array.from({ length: 250 }, () => m.call('mining.configure', [])));
    assert.equal(m.closed, false);
  } finally {
    await s.done();
  }
});

test('round 9 F7: a confirmed payout put back into the mempool by a reorg heals without the operator and is paid once', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    const p0 = await oneSentPayout(s);
    s.node.advance(25);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentPayouts(1)[0].status, 'confirmed');
    const once = s.node.balanceOf(ALICE);
    s.node.settledRule = () => false;
    s.pool.ledger.db.prepare('DELETE FROM final').run();
    const m = s.node.mined.get(p0.txid)!;
    s.node.mined.delete(p0.txid);
    s.node.pending.push(m.tx);
    poolAcct(s).nonce -= 1;
    poolAcct(s).balance += m.tx.amount + m.tx.fee;
    s.node.accounts.get(toHex(decodeAddress(params, ALICE)))!.balance -= m.tx.amount;
    await s.pool.settle();
    assert.equal(ledgerLines(logs).length, 0);
    assert.ok(logs.some((l) => l.includes('left the node\'s blocks in a reorg and is in the node\'s mempool')));
    assert.equal(s.pool.ledger.recentPayouts(1)[0].status, 'sent');
    s.node.settledRule = (_h, c) => c >= 11;
    s.node.advance(25);
    await s.pool.settle();
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentPayouts(1)[0].status, 'confirmed');
    assert.equal(s.node.balanceOf(ALICE), once);
    assert.equal(s.pool.ledger.recentPayouts(5).length, 1);
  } finally {
    await s.done();
  }
});

// The anchor is the final payout's block. Replacing only that block keeps every row on the chain.
async function anchoredPool(logs: string[]) {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  const p0 = await oneSentPayout(s);
  s.node.advance(25);
  await s.pool.settle();
  await s.pool.settle();
  const anchor = s.pool.ledger.finalAnchor()!;
  return { s, p0, anchor };
}

test('round 9 F8: a settled block replaced by one that holds the same payout moves the anchor with one line, and payouts go on in the same pass', async () => {
  const logs: string[] = [];
  const { s, anchor } = await anchoredPool(logs);
  try {
    s.node.ids[anchor.height!] = 'ab'.repeat(32);
    const sid = s.pool.ledger.addShare(BOB, 'w', 1000n, 6, 1);
    s.pool.ledger.addBlock(s.node.ids[6], 6, s.node.reward, sid, 1, 1000n);
    await s.pool.settle();
    assert.equal(ledgerLines(logs).length, 0);
    assert.equal(logs.filter((l) => l.startsWith('a settled block was replaced')).length, 1);
    assert.match(logs.find((l) => l.startsWith('a settled block was replaced'))!, new RegExp(`final block ${anchor.height} was ${anchor.chain_id!.slice(0, 16)}, the node now has abababab`));
    assert.equal(s.pool.ledger.finalAnchor()!.chain_id, 'ab'.repeat(32));
    assert.ok(s.node.received.some((t) => encodeAddress(params, t.to) === BOB), 'BOB was not paid');
    // Replaced a second time.
    s.node.ids[anchor.height!] = 'cd'.repeat(32);
    await s.pool.settle();
    assert.equal(logs.filter((l) => l.startsWith('a settled block was replaced')).length, 2);
    assert.equal(s.pool.ledger.finalAnchor()!.chain_id, 'cd'.repeat(32));
    assert.equal(ledgerLines(logs).length, 0);
  } finally {
    await s.done();
  }
});

test('round 9 F8: an anchor replaced while one row no longer matches still stops payouts with a must act line that names the row', async () => {
  const logs: string[] = [];
  const { s, anchor } = await anchoredPool(logs);
  try {
    s.node.ids[anchor.height!] = 'ab'.repeat(32);
    s.node.ids[5] = 'ee'.repeat(32);
    const before = dumpDb(s.pool.ledger);
    const sent = s.node.received.length;
    await s.pool.settle();
    assert.equal(ledgerLines(logs).length, 1);
    assert.match(ledgerLines(logs)[0], /block 5 .* is credited, the node has eeeeeeee/);
    assert.equal(s.node.received.length, sent);
    assert.equal(dumpDb(s.pool.ledger), before);
  } finally {
    await s.done();
  }
});

test('round 9 F8: a restart between the replacement and the next pass moves the anchor at start', async () => {
  const logs: string[] = [];
  const { s, anchor } = await anchoredPool(logs);
  try {
    await s.pool.stop();
    s.node.ids[anchor.height!] = 'ab'.repeat(32);
    const logs2: string[] = [];
    const pool2 = new Pool(s.cfg, { log: (l) => logs2.push(l) });
    await pool2.start();
    try {
      assert.equal(logs2.filter((l) => l.startsWith('a settled block was replaced')).length, 1);
      assert.equal(ledgerLines(logs2).length, 0);
      assert.equal(pool2.ledger.finalAnchor()!.chain_id, 'ab'.repeat(32));
    } finally {
      await pool2.stop();
    }
  } finally {
    await s.node.stop();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('round 9 F9: a full node restarted with an empty mempool gets the stored bytes again, and the miner is paid once', async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, {});
  try {
    const p0 = await oneSentPayout(s);
    s.node.pending = [];
    await s.pool.settle();
    assert.equal(s.node.pending.length, 1, 'the stored bytes were not sent again');
    assert.equal(toHex(txId(s.node.pending[0])), p0.txid);
    s.node.advance(25);
    await s.pool.settle();
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentPayouts(1)[0].status, 'confirmed');
    assert.equal(s.node.balanceOf(ALICE), BigInt(p0.amount) - BigInt(p0.fee));
  } finally {
    await s.done();
  }
});

test('round 9 F9: a pool refuses to start on a node that prunes or does not say', async () => {
  for (const pruning of [true, undefined]) {
    const dir = mkdtempSync(join(tmpdir(), 'lmeow-pool-prune-'));
    const node = new FakeNode(params, HARD);
    node.pruning = pruning;
    await node.start();
    node.advance(3);
    const pool = new Pool({ ...parseConfig({ network: 'regtest', nodeUrl: node.url, devMnemonic: MNEMONIC, minerPort: 0, statusPort: 0, dataDir: 'data' }, dir), params }, { log: () => {} });
    try {
      await assert.rejects(pool.start(), /The node prunes old blocks, or does not say that it keeps them all/);
    } finally {
      await node.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('round 9 F9: a node that starts to prune under a running pool stops payouts with a must act line, and miners keep getting work', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    const m = await s.miner();
    await m.join(ALICE);
    s.node.pruning = true;
    s.node.advance(40);
    const sid = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, sid, 1, 1000n);
    await s.pool.settle();
    assert.equal(s.node.received.length, 0);
    assert.match(ledgerLines(logs)[0], /the node prunes old blocks/);
    const jobs = m.jobs.length;
    s.node.advance(1);
    await waitFor('a new job', () => m.jobs.length > jobs);
  } finally {
    await s.done();
  }
});

test('round 9 F11: a block below the share floor caps the share difficulty, at connect, at suggest and in vardiff', async () => {
  const s = await setup(5000n, { minDifficulty: 0.5, startDifficulty: 0.5 });
  try {
    const block = stratumDifficultyOfBlock(5000n);
    assert.ok(block < 0.5);
    const m = await s.miner();
    await m.join(ALICE);
    assert.equal(m.difficulty, block);
    const m2 = await s.miner();
    await m2.call('mining.subscribe', []);
    await m2.call('mining.suggest_difficulty', [100]);
    await m2.call('mining.authorize', [BOB, 'x']);
    await waitFor('a job', () => m2.jobs.length > 0);
    assert.equal(m2.difficulty, block);
    assert.equal(retarget({ difficulty: 1, since: 0, shares: 6 }, 6, { targetSeconds: 10, minDifficulty: 0.5, maxDifficulty: block }), block);
    assert.equal(capShareDifficulty(1, 0.5, block), block);
  } finally {
    await s.done();
  }
});

test('round 9 F11: at a share difficulty equal to the block every share is a solution, and a burst of them never closes or bans the rig, and the first one per height reaches the node', async () => {
  const logs: string[] = [];
  const s = await setup(5000n, { minDifficulty: 0.5, startDifficulty: 0.5 }, { log: (l) => logs.push(l) });
  try {
    const m = await s.miner();
    for (let round = 0; round < 3; round++) {
      const job = round === 0 ? await m.join(ALICE) : m.job;
      const target = targetFromDifficulty(5000n);
      const sends: Promise<any>[] = [];
      let n = -1;
      for (let k = 0; k < 250; k++) {
        n = m.find(job, '000000' + round.toString(16).padStart(2, '0'), (h) => h <= target, n + 1);
        sends.push(m.submit(ALICE, job, '000000' + round.toString(16).padStart(2, '0'), job.ntime, n));
      }
      const answers = await Promise.all(sends);
      assert.equal(answers[0].result, true);
      assert.ok(answers.every((a) => a.result === true || a.error?.[0] === 21), JSON.stringify(answers.find((a) => a.result !== true && a.error?.[0] !== 21)));
      await waitFor('the block at the node', () => s.node.submitted.length >= round + 1, 30_000);
      await waitFor('the next job', () => m.job.jobId !== job.jobId);
    }
    assert.equal(m.closed, false);
    // One block per height reached the node, and the first solution of each height was the one sent.
    const heights = s.node.submitted.map((b) => parseHeader(fromHex(b.headerHex)).height);
    assert.equal(new Set(heights).size, 3, `heights sent: ${heights.join(', ')}`);
    assert.ok(!logs.some((l) => l.includes('dropped connection')), logs.filter((l) => l.includes('dropped')).join('\n'));
  } finally {
    await s.done();
  }
});

test('round 9 F13: with 200 open rows and 100 ms a block read, a new tip reaches the miner within the poll time plus a small bound', { timeout: 120_000 }, async () => {
  const s = await setup(HARD, {}, {});
  try {
    const m = await s.miner();
    await m.join(ALICE);
    s.node.advance(300);
    for (let h = 1; h <= 200; h++) {
      const sid = s.pool.ledger.addShare(ALICE, 'w', 1000n, h, 1);
      s.pool.ledger.addBlock('aa'.repeat(31) + h.toString(16).padStart(2, '0').slice(-2) + '', h, 1n, sid, 1, 1000n);
    }
    s.node.answerDelay = (p) => (p.startsWith('/block/') ? 100 : 0);
    for (let i = 0; i < 2; i++) {
      const jobs = m.jobs.length;
      const t0 = Date.now();
      s.node.advance(1);
      await waitFor('the new job', () => m.jobs.length > jobs, 20_000);
      assert.ok(Date.now() - t0 < 50 + 1000, `tip ${i} reached the miner after ${Date.now() - t0} ms`);
    }
  } finally {
    s.node.answerDelay = null;
    await s.done();
  }
});

test('round 9 F13: a settle pass that throws does not stop the polling', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, {}, { log: (l) => logs.push(l) });
  try {
    const m = await s.miner();
    await m.join(ALICE);
    s.node.answerDelay = null;
    const orig = (s.pool as any).settleOnce.bind(s.pool);
    (s.pool as any).settleOnce = async () => {
      throw new Error('broken pass');
    };
    for (let i = 0; i < 3; i++) {
      const jobs = m.jobs.length;
      s.node.advance(1);
      await waitFor('the new job', () => m.jobs.length > jobs);
    }
    assert.ok(logs.some((l) => l.includes('settle failed: broken pass')));
    (s.pool as any).settleOnce = orig;
  } finally {
    await s.done();
  }
});

test('round 9: check mode refuses the launch style config with a line that names pplnsBlocks, passes the fixed one, and leaves the database byte for byte the same', async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, {});
  try {
    await oneSentPayout(s);
    await s.pool.stop();
    const db = join(s.cfg.dataDir, 'pool.sqlite');
    const bytes = () => [db, db + '-wal', db + '-shm'].map((f) => (existsSync(f) ? createHash('sha256').update(readFileSync(f)).digest('hex') : '-')).join(',');
    const before = bytes();
    const base = { network: 'regtest', nodeUrl: s.node.url, devMnemonic: MNEMONIC, dataDir: s.cfg.dataDir, payoutThreshold: '1', confirmations: 20 };
    const oldFile = join(s.dir, 'old.json');
    writeFileSync(oldFile, JSON.stringify({ ...base, pplnsWindow: 10000 }));
    const lines1: string[] = [];
    assert.equal(await checkPool(oldFile, (l) => lines1.push(l)), false);
    assert.ok(lines1.some((l) => l.startsWith('PROBLEM:') && l.includes('pplnsBlocks')), lines1.join('\n'));
    const newFile = join(s.dir, 'new.json');
    writeFileSync(newFile, JSON.stringify({ ...base, pplnsBlocks: 2 }));
    const lines2: string[] = [];
    assert.equal(await checkPool(newFile, (l) => lines2.push(l)), true, lines2.join('\n'));
    assert.ok(lines2.some((l) => l.includes('the ledger matches')));
    // Through the command line too.
    const r = await runTool('src/pool/main.ts', ['--config', newFile, '--check']);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /CHECK PASSED/);
    assert.equal(bytes(), before, 'the check changed the database');
  } finally {
    await s.node.stop();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('round 9: a connection that does not authorize within 30 s is closed, an authorized one silent for an hour is closed, a miner that sends a share now and then is kept', async () => {
  let now = 1_000_000_000;
  const logs: string[] = [];
  const s = await setup(HARD, {}, { now: () => now, log: (l) => logs.push(l) });
  try {
    const idle = await s.miner();
    await idle.call('mining.subscribe', []);
    const slow = await s.miner();
    await slow.join(ALICE);
    const quiet = await s.miner();
    await quiet.join(BOB);
    now += 29_000;
    (s.pool as any).sweep();
    assert.equal(idle.closed, false);
    now += 2_000;
    (s.pool as any).sweep();
    await waitFor('the idle connection is closed', () => idle.closed);
    assert.ok(logs.some((l) => l.includes('no mining.authorize within 30 seconds')));
    // A slow rig sends one line every 50 minutes, the quiet one nothing.
    for (let i = 0; i < 3; i++) {
      now += 50 * 60_000;
      await slow.call('mining.extranonce.subscribe', []);
      (s.pool as any).sweep();
    }
    await waitFor('the silent connection is closed', () => quiet.closed);
    assert.equal(slow.closed, false);
    assert.ok(logs.some((l) => l.includes('nothing from the miner for 60 minutes')));
  } finally {
    await s.done();
  }
});

test('round 9 F10: a confirmed payout back in the mempool is not opened again while another row is a hard mismatch, and the pass changes no row', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    const p0 = await oneSentPayout(s);
    s.node.advance(25);
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentPayouts(1)[0].status, 'confirmed');
    // Confirmed but not yet final, as before the node calls its block settled.
    s.node.settledRule = () => false;
    s.pool.ledger.db.prepare('DELETE FROM final').run();
    // A reorg puts the payout back in the mempool, and block 5 is gone from the chain.
    const m = s.node.mined.get(p0.txid)!;
    s.node.mined.delete(p0.txid);
    s.node.pending.push(m.tx);
    poolAcct(s).nonce -= 1;
    s.node.ids[5] = 'ee'.repeat(32);
    const before = dumpDb(s.pool.ledger);
    const posted = posts(s.node);
    await s.pool.settle();
    assert.equal(ledgerLines(logs).length, 1);
    assert.equal(dumpDb(s.pool.ledger), before, 'the pass changed a row');
    assert.equal(posts(s.node), posted, 'something was sent in a pass whose check did not pass');
  } finally {
    await s.done();
  }
});

test('round 9 F1 sweep: a handler that throws on a line closes only that connection, the process and other miners go on', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, {}, { log: (l) => logs.push(l) });
  try {
    const good = await s.miner();
    await good.join(ALICE);
    const bad = await s.miner();
    await bad.join(BOB);
    const orig = (s.pool as any).onSuggest.bind(s.pool);
    (s.pool as any).onSuggest = () => {
      throw new Error('handler broke');
    };
    bad.socket.write('{"id":9,"method":"mining.suggest_difficulty","params":[1]}\n');
    await waitFor('the line closes its connection', () => bad.closed);
    (s.pool as any).onSuggest = orig;
    assert.ok(logs.some((l) => l.includes('a line made the pool fail, handler broke')));
    const jobs = good.jobs.length;
    s.node.advance(1);
    await waitFor('the other miner gets the next job', () => good.jobs.length > jobs);
    assert.equal(good.closed, false);
  } finally {
    await s.done();
  }
});

// A second process that commits shares into a ledger until it is stopped, as a running pool does: 20
// commits a second, a pool with about 200 rigs at one share in 10 s each.
function ledgerWriter(dataDir: string): { stop: () => Promise<void> } {
  const url = new URL('./ledger.ts', import.meta.url).href;
  const code = `import { Ledger } from ${JSON.stringify(url)};
const l = new Ledger(${JSON.stringify(dataDir)});
let i = 0;
const t = setInterval(() => l.addShare('w' + (i++ % 7), 'x', 1000n, 5, 1), 50);
process.stdin.on('data', () => { clearInterval(t); l.close(); process.exit(0); });
process.stdout.write('ready\\n');`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['pipe', 'pipe', 'inherit'] });
  const ready = new Promise<void>((r) => child.stdout.once('data', () => r()));
  return {
    stop: async () => {
      await ready;
      const gone = new Promise<void>((r) => child.once('exit', () => r()));
      child.stdin.write('x');
      await gone;
    },
    ...{ ready },
  } as { stop: () => Promise<void>; ready: Promise<void> };
}

test('round 9: check mode while another process commits to the ledger, 20 runs, never a false problem and never a crash', { timeout: 300_000 }, async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, {});
  try {
    await oneSentPayout(s);
    await s.pool.stop();
    const file = join(s.dir, 'new.json');
    writeFileSync(file, JSON.stringify({ network: 'regtest', nodeUrl: s.node.url, devMnemonic: MNEMONIC, dataDir: s.cfg.dataDir, payoutThreshold: '1', confirmations: 20 }));
    const w = ledgerWriter(s.cfg.dataDir) as { stop: () => Promise<void>; ready: Promise<void> };
    await w.ready;
    let passed = 0;
    let noCopy = 0;
    try {
      for (let i = 0; i < 20; i++) {
        const lines: string[] = [];
        const ok = await checkPool(file, (l) => lines.push(l));
        assert.ok(!lines.some((l) => l.startsWith('PROBLEM:')), lines.join('\n'));
        if (ok) {
          passed++;
          assert.ok(lines.some((l) => l.includes('read from a copy taken a moment ago')));
        } else {
          noCopy++;
          assert.ok(lines.some((l) => l.includes('could not take a clean copy of the ledger while the pool writes')), lines.join('\n'));
        }
      }
    } finally {
      await w.stop();
    }
    assert.ok(passed >= 1, `no run got a clean copy (${noCopy} could not)`);
  } finally {
    await s.node.stop();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

const launchLedger = join(dirname(fileURLToPath(import.meta.url)), '../../launch_day_code/src/pool/ledger.ts');
test('round 9: check mode on a ledger made by the launch day pool runs the schema change on the copy only and passes', { skip: existsSync(launchLedger) ? false : 'no launch_day_code', timeout: 120_000 }, async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, {});
  try {
    s.node.advance(40);
    await s.pool.stop();
    // A ledger of launch day, made by the launch code, in a fresh data folder.
    const dataDir = join(s.dir, 'launch-data');
    const { Ledger: LaunchLedger } = (await import(pathToFileURL(launchLedger).href)) as { Ledger: new (d: string) => any };
    const old = new LaunchLedger(dataDir);
    const sid = old.addShare(ALICE, 'w', 1000n, 5, 1);
    old.addBlock(s.node.ids[5], 5, s.node.reward, sid, 1);
    old.close();
    const cols = () => {
      const l = new DatabaseSync(join(dataDir, 'pool.sqlite'), { readOnly: true });
      try {
        return (l.prepare('PRAGMA table_info(blocks)').all() as { name: string }[]).map((c) => c.name);
      } finally {
        l.close();
      }
    };
    assert.ok(!cols().includes('window_work'));
    const db = join(dataDir, 'pool.sqlite');
    const bytes = () => [db, db + '-wal', db + '-shm'].map((f) => (existsSync(f) ? createHash('sha256').update(readFileSync(f)).digest('hex') : '-')).join(',');
    const before = bytes();
    const file = join(s.dir, 'launch.json');
    writeFileSync(file, JSON.stringify({ network: 'regtest', nodeUrl: s.node.url, devMnemonic: MNEMONIC, dataDir, payoutThreshold: '1', confirmations: 20 }));
    const lines: string[] = [];
    assert.equal(await checkPool(file, (l) => lines.push(l)), true, lines.join('\n'));
    assert.equal(bytes(), before, 'the check changed the launch day ledger');
    assert.ok(!cols().includes('window_work'), 'the schema change ran on the live file');
  } finally {
    await s.node.stop();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('round 9 F10: nothing is sent again in a pass whose check did not pass, even a stored payout the node lost from its mempool', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    await oneSentPayout(s);
    // The node lost the payout from its mempool, and block 5 is no longer on the chain.
    s.node.pending = [];
    s.node.ids[5] = 'ee'.repeat(32);
    const posted = posts(s.node);
    const before = dumpDb(s.pool.ledger);
    await s.pool.settle();
    await s.pool.settle();
    assert.equal(ledgerLines(logs).length, 1);
    assert.equal(posts(s.node), posted, 'the stored payout was sent in a pass whose check did not pass');
    assert.equal(s.node.pending.length, 0);
    assert.equal(dumpDb(s.pool.ledger), before);
  } finally {
    await s.done();
  }
});

// The end of this test was changed on the lead's word of 2026-12-24: the refused block is now handed in again.
// The old end, the next solution taken at the same height, is kept in live-faults.test.ts for a block no rescue settles.
test('round 9 L1: a restart too fast to see, the first solution is refused as unknown-template, clean jobs go out in the same pass, the block is handed in again and taken, and the next solution is taken at the next height', async () => {
  const logs: string[] = [];
  const s = await setup(5000n, {}, { log: (l) => logs.push(l) });
  try {
    const a = await s.miner();
    const jobA = await a.join(ALICE);
    const b = await s.miner();
    await b.join(BOB);
    const target = targetFromDifficulty(5000n);
    const before = s.pool.tpl!.templateId;
    const jobsB = b.jobs.length;
    s.node.templates.clear();
    const na = a.find(jobA, '0000a001', (h) => h <= target);
    assert.equal((await a.submit(ALICE, jobA, '0000a001', jobA.ntime, na)).result, true);
    await waitFor('the refusal', () => logs.some((l) => l.includes('refused by node: unknown-template')));
    // In the same pass, not at a later poll: by the time the refusal is logged and the refresh is done.
    await waitFor('a clean job for miner B', () => b.jobs.length > jobsB && b.job.clean, 2000);
    assert.notEqual(s.pool.tpl!.templateId, before);
    assert.ok(logs.some((l) => l.includes('on the same tip, the node\'s last template is gone')));
    await waitFor('the end of the rescue', () => logs.some((l) => l.startsWith('rescue of block at height 4') && l.endsWith('handed in again under the new template and taken')), 5000);
    const id = toHex(blockId(parseHeader(fromHex(s.node.submitted[0].headerHex))));
    assert.equal(s.node.ids[4], id);
    assert.equal(s.node.ids.filter((x) => x === id).length, 1);
    assert.deepEqual(s.pool.ledger.recentBlocks(50).map((r) => [r.height, r.status, r.block_id]), [[4, 'pending', id]]);
    const tip = stratumPrevhash(fromHex(id));
    await waitFor('a clean job for miner B on the new tip', () => b.job.prevhash === tip && b.jobs.some((j) => j.clean && j.prevhash === tip), 5000);
    const nb = b.find(b.job, '0000b001', (h) => h <= target);
    assert.equal((await b.submit(BOB, b.job, '0000b001', b.job.ntime, nb)).result, true);
    await waitFor('the next block at the node', () => s.node.height === 5, 5000);
  } finally {
    await s.done();
  }
});

test('round 9 L1: a restart seen as one failed read, the next good poll sends clean jobs on the same tip before any solution is lost', async () => {
  const logs: string[] = [];
  const s = await setup(5000n, { pollMs: 200 }, { log: (l) => logs.push(l) });
  try {
    const a = await s.miner();
    await a.join(ALICE);
    const before = s.pool.tpl!.templateId;
    const jobs = a.jobs.length;
    // The node is down for one poll, then back with no templates and the same tip.
    s.node.down = () => true;
    await waitFor('a failed poll', () => logs.some((l) => l.startsWith('node poll failed')), 3000);
    s.node.templates.clear();
    s.node.down = null;
    await waitFor('a clean job on the same tip', () => a.jobs.length > jobs && a.job.clean, 3000);
    assert.notEqual(s.pool.tpl!.templateId, before);
    assert.equal(s.node.submitted.length, 0);
    const target = targetFromDifficulty(5000n);
    const n = a.find(a.job, '0000a002', (h) => h <= target);
    assert.equal((await a.submit(ALICE, a.job, '0000a002', a.job.ntime, n)).result, true);
    await waitFor('the block at the node', () => s.node.height === 4);
    assert.ok(!logs.some((l) => l.includes('refused by node')));
  } finally {
    s.node.down = null;
    await s.done();
  }
});

// ---------------------------------------------------------------- Round 10 (L2) ----

// The ledger as the launch day pool leaves it: a failed row with no proof (the column is new, null).
const launchFailed = (ledger: Ledger, txid: string) => ledger.db.prepare("UPDATE payouts SET status = 'failed', proof = NULL WHERE txid = ?").run(txid);

async function checkLines(s: Awaited<ReturnType<typeof setup>>): Promise<{ ok: boolean; lines: string[] }> {
  const file = join(s.dir, 'check.json');
  writeFileSync(file, JSON.stringify({ network: 'regtest', nodeUrl: s.node.url, devMnemonic: MNEMONIC, dataDir: s.cfg.dataDir, payoutThreshold: '1', confirmations: 20 }));
  const lines: string[] = [];
  const ok = await checkPool(file, (l) => lines.push(l));
  return { ok, lines };
}

test('round 10 L2: a launch day failed payout whose own transfer is 30 deep is marked paid at start and never paid again, and check mode says so ahead', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    const p0 = await oneSentPayout(s);
    s.node.advance(30);
    await s.pool.settle();
    await s.pool.stop();
    const led = new Ledger(s.cfg.dataDir);
    launchFailed(led, p0.txid);
    // The old pool's balance shows the amount unpaid, which is what a second payout would be made from.
    assert.equal(led.balances().get(ALICE), BigInt(p0.amount));
    led.close();
    const c = await checkLines(s);
    assert.equal(c.ok, true, c.lines.join('\n'));
    assert.ok(c.lines.some((l) => l.startsWith('NOTE will be paid or marked paid:') && l.includes(`tx ${p0.txid.slice(0, 16)}`) && l.includes('will be marked paid')), c.lines.join('\n'));
    const received = s.node.received.length;
    const pool2 = new Pool(s.cfg, { log: (l) => logs.push(l) });
    await pool2.start();
    try {
      await pool2.settle();
      s.node.advance(5);
      await pool2.settle();
      await pool2.settle();
      assert.equal(s.node.received.length, received, 'the payout went out a second time');
      assert.equal(pool2.ledger.payoutsAtNonce(0)[0].status, 'confirmed');
      assert.equal(pool2.ledger.balances().get(ALICE) ?? 0n, 0n);
    } finally {
      await pool2.stop();
    }
  } finally {
    await s.node.stop();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('round 10 L2: a launch day failed payout whose nonce another settled payout of the pool holds gets that proof, and its amount is owed once', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    const p0 = await oneSentPayout(s);
    s.node.advance(30);
    await s.pool.settle();
    await s.pool.stop();
    // A second row at nonce 0, signed earlier by the old pool and marked failed by it, never mined.
    const led = new Ledger(s.cfg.dataDir);
    const other = signPayout(params, s.pool.key, 0, 4, 0, decodeAddress(params, BOB), 3n * COIN).tx;
    const otherId = toHex(txId(other));
    led.db.prepare("INSERT INTO payouts (address, amount, fee, nonce, txid, hex, status, created) VALUES (?, ?, ?, 0, ?, ?, 'failed', 0)").run(BOB, p0.amount, p0.fee, otherId, toHex(serializeTx(other, true)));
    led.close();
    const c = await checkLines(s);
    assert.equal(c.ok, true, c.lines.join('\n'));
    assert.ok(c.lines.some((l) => l.startsWith('NOTE will be paid or marked paid:') && l.includes(`its nonce is held by the pool's tx ${p0.txid.slice(0, 16)}`)), c.lines.join('\n'));
    const pool2 = new Pool(s.cfg, { log: (l) => logs.push(l) });
    await pool2.start();
    try {
      const row = pool2.ledger.payoutsAtNonce(0).find((r) => r.txid === otherId)!;
      assert.equal(row.status, 'failed');
      assert.equal(row.proof, `tx:${p0.txid}`);
      assert.equal(pool2.ledger.failedWithoutProof().length, 0);
    } finally {
      await pool2.stop();
    }
  } finally {
    await s.node.stop();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('round 10 L2: a launch day failed payout the node cannot place is a must act line, nothing is sent, no row changes, and check mode names it as a problem', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    const p0 = await oneSentPayout(s);
    s.node.advance(30);
    await s.pool.settle();
    await s.pool.stop();
    // A pruning node would answer pruned. Here the node does not know the row at all, and nonce 1 is
    // used on the chain by a transfer the ledger does not hold (the launch day "nonce used" origin).
    poolAcct(s).nonce += 1;
    const led = new Ledger(s.cfg.dataDir);
    const lost = signPayout(params, s.pool.key, 2, 4, 1, decodeAddress(params, BOB), 3n * COIN).tx;
    const lostId = toHex(txId(lost));
    led.db.prepare("INSERT INTO payouts (address, amount, fee, nonce, txid, hex, status, created) VALUES (?, ?, ?, 1, ?, ?, 'failed', 0)").run(BOB, p0.amount, p0.fee, lostId, toHex(serializeTx(lost, true)));
    led.close();
    const c = await checkLines(s);
    assert.equal(c.ok, false);
    assert.ok(c.lines.some((l) => l.startsWith(`PROBLEM: failed payout nonce 1 tx ${lostId.slice(0, 16)}`) && l.includes('carries no proof')), c.lines.join('\n'));
    const received = s.node.received.length;
    const logs2: string[] = [];
    const pool2 = new Pool(s.cfg, { log: (l) => logs2.push(l) });
    await pool2.start();
    try {
      const before = dumpDb(pool2.ledger);
      await pool2.settle();
      assert.equal(ledgerLines(logs2).length, 1);
      assert.match(ledgerLines(logs2)[0], new RegExp(`failed payout nonce 1 tx ${lostId.slice(0, 16)} to .* carries no proof`));
      assert.equal(s.node.received.length, received);
      assert.equal(dumpDb(pool2.ledger), before);
    } finally {
      await pool2.stop();
    }
  } finally {
    await s.node.stop();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('round 10 L2: the new pool writes its own failed marks with a proof', async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, {});
  try {
    const p0 = await oneSentPayout(s);
    s.node.pending = [];
    poolAcct(s).nonce += 1;
    s.node.advance(1);
    await s.pool.settle();
    s.node.advance(30);
    await s.pool.settle();
    const row = s.pool.ledger.payoutsAtNonce(0)[0];
    assert.equal(row.status, 'failed');
    assert.match(String(row.proof), /^settled-tip:\d+:[0-9a-f]{64}$/);
    assert.equal(s.pool.ledger.failedWithoutProof().length, 0);
    void p0;
  } finally {
    await s.done();
  }
});

test('round 10: check mode notes a launch day orphaned row whose block is on the best chain, with height, reward and a total', async () => {
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, {});
  try {
    s.node.advance(40);
    const sid = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, sid, 1, null);
    s.pool.ledger.setBlockState(s.node.ids[5], 'orphaned', 3);
    await s.pool.stop();
    const c = await checkLines(s);
    assert.equal(c.ok, true, c.lines.join('\n'));
    assert.ok(c.lines.some((l) => l.startsWith('NOTE will be credited: block 5 ') && l.includes('will be credited at the first start')), c.lines.join('\n'));
    assert.ok(c.lines.some((l) => l.startsWith(`NOTE will be credited: 1 blocks, ${formatLmeow(s.node.reward)} LMEOW in all`)), c.lines.join('\n'));
  } finally {
    await s.node.stop();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Round 10 (L3) ----

// Starts the pool as the operator does and stops it once it is up or has given up.
function startTool(args: string[], untilOut: RegExp): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((res) => {
    const file = fileURLToPath(new URL('../../src/pool/main.ts', import.meta.url));
    const child = spawn(process.execPath, [file, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const t = setTimeout(() => child.kill(), 60_000);
    child.stdout.on('data', (d) => {
      out += d;
      if (untilOut.test(out)) child.kill();
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code) => {
      clearTimeout(t);
      res({ code, out, err });
    });
  });
}

async function l3Setup(prep?: (node: FakeNode, address: string) => void, nodeUrl?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-pool-l3-'));
  const node = new FakeNode(params, HARD);
  await node.start();
  node.advance(3);
  const raw = { network: 'regtest', nodeUrl: nodeUrl ?? node.url, devMnemonic: MNEMONIC, minerPort: 0, statusPort: 0, dataDir: 'data' };
  const address = new Pool(parseConfig(raw, dir)).address;
  prep?.(node, address);
  const file = join(dir, 'pool.json');
  writeFileSync(file, JSON.stringify(raw));
  const check = async (flags: { newLedger: boolean; forAddress: string | null }) => {
    const lines: string[] = [];
    const ok = await checkPool(file, (l) => lines.push(l), flags);
    return { ok, lines };
  };
  const done = async () => {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, node, address, file, data: join(dir, 'data'), check, done };
}

test('round 10 L3: no ledger and a key the chain has never seen, refused without --new-ledger and nothing is made, starts with it', { timeout: 180_000 }, async () => {
  const s = await l3Setup();
  try {
    const c = await s.check({ newLedger: false, forAddress: null });
    assert.equal(c.ok, false);
    assert.ok(c.lines.includes('start case: first-start-no-flag'), c.lines.join('\n'));
    const r = await startTool(['--config', s.file], /stratum\+tcp/);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /A first start needs the flag --new-ledger/);
    assert.deepEqual(readdirSync(s.dir).sort(), ['pool.json'], 'a refused start made something in the folder');
    const c2 = await s.check({ newLedger: true, forAddress: null });
    assert.equal(c2.ok, true, c2.lines.join('\n'));
    assert.ok(c2.lines.includes('start case: first-start'));
    const r2 = await startTool(['--config', s.file, '--new-ledger'], /stratum\+tcp/);
    assert.match(r2.out, /is new to the chain and --new-ledger was given/);
    assert.match(r2.out, /stratum\+tcp/);
    assert.ok(existsSync(join(s.data, 'pool.sqlite')));
  } finally {
    await s.done();
  }
});

test('round 10 L3: no ledger and a key with nonce 7 is refused with and without --new-ledger, and passes only when --new-ledger-for names the address', { timeout: 180_000 }, async () => {
  const s = await l3Setup((node, address) => {
    node.acct(toHex(decodeAddress(params, address))).nonce = 7;
  });
  try {
    for (const flags of [{ newLedger: false, forAddress: null }, { newLedger: true, forAddress: null }, { newLedger: true, forAddress: ALICE }]) {
      const c = await s.check(flags);
      assert.equal(c.ok, false, JSON.stringify(flags));
      assert.ok(c.lines.some((l) => l.startsWith('PROBLEM:') && l.includes('has paid or earned before, but there is no ledger in this folder. Point dataDir at the folder with the ledger')), c.lines.join('\n'));
      assert.ok(c.lines.includes('start case: key-has-history'));
    }
    const r = await startTool(['--config', s.file, '--new-ledger'], /stratum\+tcp/);
    assert.equal(r.code, 1);
    assert.ok(r.err.includes(resolve(s.data)), 'the line names the full dataDir path');
    assert.deepEqual(readdirSync(s.dir).sort(), ['pool.json']);
    const c = await s.check({ newLedger: true, forAddress: s.address });
    assert.equal(c.ok, true, c.lines.join('\n'));
    assert.ok(c.lines.includes('start case: history-confirmed'));
  } finally {
    await s.done();
  }
});

test('round 10 L3: no ledger and a node that cannot be read is refused at a real start, and nothing is made', { timeout: 120_000 }, async () => {
  const s = await l3Setup(undefined, 'http://127.0.0.1:1');
  try {
    const r = await startTool(['--config', s.file, '--new-ledger'], /stratum\+tcp/);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /could not tell whether pool key .* has paid or earned before/);
    assert.deepEqual(readdirSync(s.dir).sort(), ['pool.json']);
  } finally {
    await s.done();
  }
});

test('round 10 L3: a ledger whose payouts another key signed is refused in check mode and at a real start', { timeout: 120_000 }, async () => {
  const s = await l3Setup();
  try {
    const other = keyFromMnemonic(newMnemonic());
    const { tx, fee } = signPayout(params, other, 0, 4, 0, decodeAddress(params, ALICE), 2n * COIN);
    const led = new Ledger(s.data);
    led.addPayout({ address: ALICE, amount: (2n * COIN).toString(), fee: fee.toString(), nonce: 0, txid: toHex(txId(tx)), hex: toHex(serializeTx(tx, true)), created: 1 });
    led.close();
    const c = await s.check({ newLedger: false, forAddress: null });
    assert.equal(c.ok, false);
    assert.ok(c.lines.some((l) => l.startsWith('PROBLEM: payout row 1') && l.includes('This ledger belongs to another key')), c.lines.join('\n'));
    const r = await startTool(['--config', s.file], /stratum\+tcp/);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /This ledger belongs to another key/);
  } finally {
    await s.done();
  }
});

test('round 10 L3: a launch day ledger with a payout row in every state the launch day pool writes passes the key check', { skip: existsSync(launchLedger) ? false : 'no launch_day_code', timeout: 120_000 }, async () => {
  const s = await l3Setup();
  try {
    const { Ledger: LaunchLedger } = (await import(pathToFileURL(launchLedger).href)) as { Ledger: new (d: string) => any };
    const old = new LaunchLedger(s.data);
    const key = new Pool(parseConfig({ network: 'regtest', nodeUrl: s.node.url, devMnemonic: MNEMONIC }, s.dir)).key;
    const states = ['signed', 'sent', 'confirmed', 'failed'];
    states.forEach((st, n) => {
      const { tx, fee } = signPayout(params, key, 0, 4, n, decodeAddress(params, ALICE), 2n * COIN);
      old.addPayout({ address: ALICE, amount: (2n * COIN).toString(), fee: fee.toString(), nonce: n, txid: toHex(txId(tx)), hex: toHex(serializeTx(tx, true)), created: 1 });
      old.setPayoutStatus(toHex(txId(tx)), st);
    });
    old.close();
    const db = new DatabaseSync(join(s.data, 'pool.sqlite'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT id, txid, hex, status FROM payouts').all() as { hex: string; status: string }[];
      assert.deepEqual(rows.map((r) => r.status).sort(), [...states].sort());
      assert.ok(rows.every((r) => r.hex.length > 0), 'a launch day row without signed bytes');
      const k = guardLedgerKey(parseConfig({ network: 'regtest', nodeUrl: s.node.url, devMnemonic: MNEMONIC }, s.dir), s.address, db);
      assert.equal(k.ok, true, k.line);
    } finally {
      db.close();
    }
  } finally {
    await s.done();
  }
});

// ---------------------------------------------------------------- Round 10 (found) ----

test('round 10: the stats field found lists the pool blocks of the newest 300 heights, leaves out orphaned rows, and changes no other field', async () => {
  const s = await setup(HARD, {}, {});
  try {
    s.node.advance(500);
    await s.pool.poll();
    const tip = s.node.height;
    const stats = () => JSON.parse(JSON.stringify(s.pool.stats())) as Record<string, unknown>;
    assert.deepEqual(stats().found, []);
    const sid = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    for (let k = 0; k < 10; k++) s.pool.ledger.addBlock(s.node.ids[tip - k], tip - k, 1n, sid, 1, 1000n);
    assert.equal((stats().found as unknown[]).length, 10);
    for (let k = 10; k < 400; k++) s.pool.ledger.addBlock(s.node.ids[tip - k], tip - k, 1n, sid, 1, 1000n);
    const found = stats().found as [number, string][];
    assert.equal(found.length, 300);
    assert.deepEqual(found[0], [tip, s.node.ids[tip]]);
    assert.equal(found[299][0], tip - 299);
    const bytes = JSON.stringify(found).length;
    assert.ok(bytes < 25_000, `${bytes} bytes`);
    // A block the ledger knows is off the best chain is left out.
    s.pool.ledger.setBlockState(s.node.ids[tip - 1], 'orphaned', 3);
    assert.ok(!(stats().found as [number, string][]).some(([h]) => h === tip - 1));
    // The other fields are the same as without the field, and a ledger read that fails leaves it out.
    const withField = stats();
    const orig = s.pool.ledger.blocksAbove.bind(s.pool.ledger);
    (s.pool.ledger as any).blocksAbove = () => {
      throw new Error('read failed');
    };
    const without = stats();
    (s.pool.ledger as any).blocksAbove = orig;
    assert.equal('found' in without, false);
    delete withField.found;
    assert.equal(JSON.stringify(withField), JSON.stringify(without));
  } finally {
    await s.done();
  }
});

// ---------------------------------------------------------------- Round 10 (L4) ----

test('round 10 L4: an honest rig with a block change every 3 s for a simulated hour, 8 stale shares in flight at each, is never closed and no stale share counts as bad', { timeout: 300_000 }, async () => {
  let now = 1_000_000_000;
  const logs: string[] = [];
  const s = await setup(HARD, {}, { now: () => now, log: (l) => logs.push(l) });
  try {
    const m = await s.miner();
    await m.join(ALICE);
    for (let step = 0; step < 1200; step++) {
      const old = m.job;
      const jobs = m.jobs.length;
      s.node.advance(1);
      await s.pool.poll();
      await waitFor('the new job', () => m.jobs.length > jobs);
      // The shares the rig had in flight when the block changed, all for the old job.
      const answers = await Promise.all(Array.from({ length: 8 }, (_, k) => m.submit(ALICE, old, (step * 8 + k).toString(16).padStart(8, '0'), old.ntime, k)));
      assert.ok(answers.every((a) => a.error?.[0] === 21), JSON.stringify(answers[0]));
      // The rest of the 3 s: a keepalive a second.
      for (let t = 0; t < 3; t++) {
        now += 1000;
        await m.call('mining.extranonce.subscribe', []);
      }
    }
    assert.equal(m.closed, false);
    assert.ok(!logs.some((l) => l.includes('dropped')), logs.filter((l) => l.includes('dropped')).join('\n'));
    const c = [...(s.pool as any).conns.values()][0];
    assert.equal(c.invalidStreak, 0);
    assert.equal(c.rejected, 1200 * 8);
  } finally {
    await s.done();
  }
});

test('round 10 L4: stale shares for a gone height take a line token, a flood of them closes the connection, and a long id is never echoed', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, {}, { log: (l) => logs.push(l) });
  try {
    const m = await s.miner();
    const job = await m.join(ALICE);
    const jobs = m.jobs.length;
    s.node.advance(1);
    await waitFor('the new job', () => m.jobs.length > jobs);
    const id = 'x'.repeat(900);
    const r = await new Promise<any>((res) => {
      m.socket.once('data', (d) => res(JSON.parse(String(d).split('\n')[0])));
      m.socket.write(JSON.stringify({ id, method: 'mining.configure', params: [] }) + '\n');
    });
    assert.equal(r.id, null);
    const flood = Array.from({ length: 6000 }, (_, k) => JSON.stringify({ id: k, method: 'mining.submit', params: [ALICE, job.jobId, '00000000', job.ntime, k.toString(16).padStart(8, '0')] })).join('\n') + '\n';
    m.socket.write(flood);
    await waitFor('the flood is closed', () => m.closed);
    assert.ok(logs.some((l) => l.includes('lines a second')));
    const m2 = await s.miner();
    await m2.call('mining.subscribe', []);
    m2.socket.write(JSON.stringify({ id: 'y'.repeat(3800), method: 'mining.configure', params: [] }) + '\n');
    await waitFor('a line over the cap closes', () => m2.closed);
    assert.ok(logs.some((l) => l.includes('line too long')));
  } finally {
    await s.done();
  }
});

// ---------------------------------------------------------------- Round 10 (note 1) ----

test('round 10 note 1: past the bound on unsent bytes over all miners, the connections holding the most are closed until the pool is under it', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, {}, { log: (l) => logs.push(l), limits: { unsentTotalBytes: 300_000 } });
  try {
    const honest = await s.miner();
    await honest.join(ALICE);
    // Three connections whose sockets hold unsent bytes, as a miner that never reads leaves them.
    const pool = s.pool as any;
    const fakes = [150_000, 120_000, 90_000].map((n, k) => {
      const socket = { destroyed: false, writableLength: n, write() {}, destroy() { this.destroyed = true; } };
      const c = { id: 9000 + k, ip: '10.0.0.' + k, socket, unsentSeen: 0 };
      pool.conns.set(c.id, c);
      return c;
    });
    for (const c of fakes) pool.send(c, { id: 1, result: true, error: null });
    // 360,000 unsent: the one with 150,000 goes, which brings the pool under 300,000.
    assert.equal(fakes[0].socket.destroyed, true);
    assert.equal(fakes[1].socket.destroyed, false);
    assert.equal(fakes[2].socket.destroyed, false);
    assert.ok(pool.unsentTotal <= 300_000, String(pool.unsentTotal));
    assert.ok(logs.some((l) => l.includes('MB unsent over all miners, and this one holds the most')));
    assert.ok(pool.ipInvalid.get('10.0.0.0').invalid >= 1, 'not counted against its address');
    for (const c of fakes) pool.conns.delete(c.id);
    assert.equal(honest.closed, false);
  } finally {
    await s.done();
  }
});

test('round 10 note 1 (measure): memory per connection that only subscribed', { timeout: 120_000 }, async () => {
  const s = await setup(HARD, { maxConnectionsPerIp: 2000 }, {});
  try {
    (globalThis as any).gc?.();
    const before = process.memoryUsage();
    const socks: ReturnType<typeof connect>[] = [];
    for (let k = 0; k < 1000; k++) {
      const so = connect(s.pool.minerPort, '127.0.0.1');
      await new Promise<void>((r) => so.once('connect', () => r()));
      so.write('{"id":1,"method":"mining.subscribe","params":["cgminer/4.12.1"]}\n');
      socks.push(so);
    }
    await waitFor('1000 connections', () => (s.pool as any).conns.size >= 1000);
    await new Promise((r) => setTimeout(r, 300));
    const after = process.memoryUsage();
    const perConn = (after.rss - before.rss) / 1000;
    // Both ends of each connection live in this process, so this is an upper bound for the pool's side.
    console.log(`measure: rss ${(perConn / 1024).toFixed(1)} KB per connection (both ends), heap ${((after.heapUsed - before.heapUsed) / 1000 / 1024).toFixed(1)} KB`);
    assert.ok(perConn < 100 * 1024, `${perConn} bytes per connection`);
    for (const so of socks) so.destroy();
  } finally {
    await s.done();
  }
});

test('round 10 L4: real honest lines fit the 1024 byte cap: an authorize with a full address and a 32 character worker, a long agent, a submit, and numeric and short string ids echo', async () => {
  const s = await setup(HARD, {}, {});
  try {
    const m = await s.miner();
    const agent = 'NiceHash/1.0.0 ' + 'x'.repeat(120);
    const sub = await m.call('mining.subscribe', [agent, null]);
    assert.ok(Array.isArray(sub.result), JSON.stringify(sub));
    const worker = 'w'.repeat(32);
    const r = await new Promise<any>((res) => {
      m.socket.once('data', (d) => res(JSON.parse(String(d).split('\n')[0])));
      m.socket.write(JSON.stringify({ id: 'auth-1', method: 'mining.authorize', params: [`${ALICE}.${worker}`, 'x'.repeat(64)] }) + '\n');
    });
    assert.equal(r.id, 'auth-1');
    assert.equal(r.result, true);
    await waitFor('a job', () => m.jobs.length > 0);
    const line = JSON.stringify({ id: 4_000_000_000, method: 'mining.submit', params: [`${ALICE}.${worker}`, m.job.jobId, '00000000', m.job.ntime, '00000000', '1fffe000'] });
    assert.ok(line.length < 400, String(line.length));
    const a = await new Promise<any>((res) => {
      let got = '';
      const on = (d: Buffer | string) => {
        got += d;
        const hit = got.split('\n').filter(Boolean).map((x) => JSON.parse(x)).find((x: any) => x.id !== null && x.id !== undefined);
        if (hit) {
          m.socket.off('data', on);
          res(hit);
        }
      };
      m.socket.on('data', on);
      m.socket.write(line + '\n');
    });
    assert.equal(a.id, 4_000_000_000);
    assert.equal(m.closed, false);
  } finally {
    await s.done();
  }
});

// ---------------------------------------------------------------- Round 10b (launch day failed origins) ----

test('round 10b: a launch day row failed for the other key era, never mined, is sent again, failed with the proof wrong-era, and its amount is paid once as type 3', async () => {
  const S = 40;
  const net = { ...params, backupSwitchHeight: S };
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { params: net, log: (l) => logs.push(l) });
  try {
    s.node.advance(S - 2 - s.node.height);
    const shareId = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, shareId, 1, 1000n);
    // Every send of the old pool fails, its own background passes too, so the row stays signed.
    s.node.txFaults = Array(1000).fill('refuse');
    await s.pool.settle();
    await s.pool.stop();
    s.node.txFaults = [];
    // The launch day pool marked it failed once the switch was deeper than a reorg, with no proof.
    s.node.advance(2 + net.maxReorgDepth);
    const led = new Ledger(s.cfg.dataDir);
    const old = led.recentPayouts(1)[0];
    assert.equal(old.status, 'signed');
    assert.equal(s.node.received.length, 0);
    launchFailed(led, old.txid);
    led.close();
    const pool2 = new Pool(s.cfg, { log: (l) => logs.push(l) });
    await pool2.start();
    try {
      await pool2.settle();
      await pool2.settle();
      assert.equal(ledgerLines(logs).length, 0, ledgerLines(logs).join('\n'));
      assert.ok(logs.some((l) => l.includes(`tx ${old.txid.slice(0, 16)}`) && l.includes('was never mined')), logs.join('\n'));
      const rows = pool2.ledger.payoutsAtNonce(0);
      const was = rows.find((r) => r.txid === old.txid)!;
      assert.equal(was.status, 'failed');
      assert.equal(was.proof, 'wrong-era');
      assert.equal(s.node.received.length, 1);
      assert.equal(s.node.received[0].type, 3);
      assert.equal(s.node.received[0].nonce, 0);
      assert.equal(pool2.ledger.failedWithoutProof().length, 0);
    } finally {
      await pool2.stop();
    }
  } finally {
    await s.node.stop();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('round 10b: the node takes a block and restarts before its answer: the row stays, clean jobs go out on the new tip, and the block is credited once settled', async () => {
  const logs: string[] = [];
  const s = await setup(5000n, { confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    const a = await s.miner();
    const job = await a.join(ALICE);
    const target = targetFromDifficulty(5000n);
    // The node applies the block at once and would answer 300 ms later. It restarts in between.
    s.node.answerDelay = (p) => (p === '/mining/submit' ? 300 : 0);
    const n = a.find(job, '0000c001', (h) => h <= target);
    assert.equal((await a.submit(ALICE, job, '0000c001', job.ntime, n)).result, true);
    await waitFor('the block at the node', () => s.node.height === 4);
    const jobsAtRestart = a.jobs.length;
    s.node.templates.clear();
    (s.node as any).server.closeAllConnections();
    s.node.answerDelay = null;
    // Round 10c: the pool sends the block again and the node answers duplicate, or the pool has seen
    // the new tip first and stops trying. Either way the row stays.
    await waitFor('the end of the submit', () => logs.some((l) => l.includes('the node already holds it') || l.includes('The row stays and the chain decides')), 5000);
    // Any clean job since the restart: a later refresh on the same tip may push a job that is not clean.
    await waitFor('a job on the new tip', () => a.jobs.slice(jobsAtRestart).some((j) => j.clean) && (s.pool.tpl?.height ?? 0) === 5, 5000);
    const id = s.node.ids[4];
    s.node.advance(25);
    await s.pool.poll();
    await s.pool.settle();
    const row = s.pool.ledger.recentBlocks(5).find((b) => b.block_id === id);
    assert.ok(row, 'the row is gone');
    assert.equal(row!.status, 'credited');
  } finally {
    s.node.answerDelay = null;
    await s.done();
  }
});

test('round 10b: the node is restarting when a block arrives (503): the find cannot be handed on, the row pays nobody, and the pool logs it', async () => {
  const logs: string[] = [];
  const s = await setup(5000n, { confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    const a = await s.miner();
    const job = await a.join(ALICE);
    const target = targetFromDifficulty(5000n);
    s.node.down = (p) => p === '/mining/submit';
    const n = a.find(job, '0000c002', (h) => h <= target);
    assert.equal((await a.submit(ALICE, job, '0000c002', job.ntime, n)).result, true);
    await waitFor('the pool logs the block', () => logs.some((l) => l.includes('block at height 4')), 5000);
    s.node.down = null;
    s.node.templates.clear();
    s.node.advance(25);
    await s.pool.poll();
    await s.pool.settle();
    await s.pool.settle();
    assert.equal(s.pool.ledger.recentBlocks(5).filter((b) => b.status === 'credited').length, 0);
    assert.equal(s.pool.ledger.balances().get(ALICE) ?? 0n, 0n);
    console.log('restart-503 lines: ' + logs.filter((l) => l.includes('block at height 4') || l.includes('block 4')).join(' | '));
  } finally {
    s.node.down = null;
    await s.done();
  }
});

// ---------------------------------------------------------------- Round 10c (L5) ----
// Before the fix, FAULT_L5a and FAULT_L5b passed: the reset block never reached the node, and the node
// answered duplicate to a second send, which the refusal branch removed. These tests are the same
// scenarios with the fixed answers, one per row of the table in the report.

async function l5Setup(over: Record<string, unknown> = {}) {
  const logs: string[] = [];
  const s = await setup(5000n, over, { log: (l) => logs.push(l) });
  const a = await s.miner();
  const job = await a.join(ALICE);
  const send = async (en2: string) => {
    const n = a.find(job, en2, (h) => h <= targetFromDifficulty(5000n));
    assert.equal((await a.submit(ALICE, job, en2, job.ntime, n)).result, true);
  };
  const row = () => s.pool.ledger.recentBlocks(5).find((b) => b.height === 4);
  return { s, a, job, logs, send, row };
}

test('round 10c L5: a first submit reset before the node reads it is sent again at once, and the block reaches the node and is booked', async () => {
  const t = await l5Setup();
  try {
    t.s.node.submitFaults = ['reset'];
    await t.send('0000d001');
    await waitFor('the block at the node', () => t.s.node.height === 4, 5000);
    await waitFor('booked', () => t.row()?.status === 'pending', 5000);
    assert.ok(t.logs.some((l) => l.includes('try 1: no answer from the node')));
    assert.equal(t.s.node.submitted.length, 1);
  } finally {
    await t.s.done();
  }
});

test('round 10c L5: a first submit taken whose answer is lost is sent again, the node says duplicate, and the row is taken and stays', async () => {
  // A slow poll, so the pool does not see the new tip before its second try.
  const t = await l5Setup({ pollMs: 60_000 });
  try {
    t.s.node.submitFaults = ['lose-answer'];
    await t.send('0000d002');
    await waitFor('the duplicate answer', () => t.logs.some((l) => l.includes('the node already holds it (try 2)')), 5000);
    await waitFor('booked', () => t.row()?.status === 'pending', 5000);
    assert.equal(t.row()!.block_id, t.s.node.ids[4]);
    assert.ok(!t.logs.some((l) => l.includes('refused by node')));
  } finally {
    await t.s.done();
  }
});

// The end of this test was changed on the lead's word of 2026-12-24. The solved block now goes out once more
// under the new template when that one has the same tip and the same transfers (rescue in pool.ts), as here.
// The old end, a row that stays submitted, is kept in live-faults.test.ts for every case the rescue does not settle.
test('round 10c L5: a later try refused because the node forgot the template is an unknown, the block goes out once more under the new template and is taken, and clean jobs go out', async () => {
  const t = await l5Setup();
  try {
    const jobs = t.a.jobs.length;
    t.s.node.submitFaults = ['reset'];
    t.s.node.templates.clear();
    await t.send('0000d003');
    await waitFor('the later refusal', () => t.logs.some((l) => l.includes('try 2 refused with unknown-template')), 5000);
    await waitFor('the row to turn pending', () => t.row()?.status === 'pending', 5000);
    const id = toHex(blockId(parseHeader(fromHex(t.s.node.submitted[0].headerHex))));
    assert.equal(t.row()!.block_id, id);
    assert.equal(t.s.node.ids[4], id);
    assert.equal(t.s.node.ids.filter((x) => x === id).length, 1);
    assert.equal(t.s.pool.ledger.recentBlocks(50).length, 1);
    await waitFor('a clean job on the old tip', () => t.a.jobs.slice(jobs).some((j) => j.clean && j.prevhash === t.job.prevhash), 3000);
  } finally {
    await t.s.done();
  }
});

test('round 10c L5: a clear refusal of the first try removes the row, and a later try refused for a bad block removes it too', async () => {
  const t = await l5Setup();
  try {
    t.s.node.submitFaults = ['bad-block'];
    await t.send('0000d004');
    await waitFor('the refusal', () => t.logs.some((l) => l.includes('refused by node: bad-block')), 5000);
    assert.equal(t.row(), undefined);
    t.logs.length = 0;
    t.s.node.submitFaults = ['reset', 'bad-block'];
    await t.send('0000d005');
    await waitFor('the later refusal', () => t.logs.some((l) => l.includes('refused by node: bad-block')), 5000);
    assert.ok(t.logs.some((l) => l.includes('try 1: no answer')));
    assert.equal(t.row(), undefined);
  } finally {
    await t.s.done();
  }
});

test('round 10c L5: tries stop when the pool tip moves past the height, within the stated bound, and other lines are answered meanwhile', async () => {
  const t = await l5Setup();
  try {
    t.s.node.submitFaults = Array(20).fill('reset');
    const started = Date.now();
    await t.send('0000d006');
    const r = await t.a.call('mining.extranonce.subscribe', []);
    assert.ok(r);
    t.s.node.advance(1);
    await t.s.pool.poll();
    await waitFor('the end of the tries', () => t.logs.some((l) => l.includes('The row stays and the chain decides')), 10_000);
    assert.ok(Date.now() - started < 10_000);
    const tries = t.s.node.requests.filter((q) => q === 'POST /mining/submit RESET').length;
    assert.ok(tries >= 1 && tries <= 6, String(tries));
    // The row stays for the chain to judge. The block the fake node made at height 4 is another one.
    assert.ok(['submitted', 'orphaned'].includes(String(t.row()?.status)), String(t.row()?.status));
  } finally {
    t.s.node.submitFaults = [];
    await t.s.done();
  }
});

// ---------------------------------------------------------------- Round 10c (fence on the resend path) ----

async function wrongEraLaunch(prep: (led: Ledger, old: ReturnType<Ledger["recentPayouts"]>[number]) => void): Promise<{ lines: string[]; received: number; status: string }> {
  const S = 40;
  const net = { ...params, backupSwitchHeight: S };
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { params: net, log: (l) => logs.push(l) });
  try {
    s.node.advance(S - 2 - s.node.height);
    const shareId = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, shareId, 1, 1000n);
    s.node.txFaults = Array(1000).fill('refuse');
    await s.pool.settle();
    await s.pool.stop();
    s.node.txFaults = [];
    s.node.advance(2 + net.maxReorgDepth);
    const led = new Ledger(s.cfg.dataDir);
    const old = led.recentPayouts(1)[0];
    launchFailed(led, old.txid);
    prep(led, old);
    led.close();
    const pool2 = new Pool(s.cfg, { log: (l) => logs.push(l) });
    await pool2.start();
    try {
      await pool2.settle();
      await pool2.settle();
      return { lines: ledgerLines(logs), received: s.node.received.length, status: pool2.ledger.payoutsAtNonce(0).find((r) => r.txid === old.txid)!.status };
    } finally {
      await pool2.stop();
    }
  } finally {
    await s.node.stop();
    rmSync(s.dir, { recursive: true, force: true });
  }
}

test('round 10c fence: a never mined failed row is not sent again while another row of the pool at its nonce is live, with one must act line', async () => {
  const r = await wrongEraLaunch((led, old) => {
    led.db.prepare("INSERT INTO payouts (address, amount, fee, nonce, txid, hex, status, created) VALUES (?, ?, ?, 0, ?, ?, 'sent', 0)").run(old.address, old.amount, old.fee, 'ab'.repeat(32), old.hex);
  });
  assert.equal(r.lines.length, 1, r.lines.join('\n'));
  assert.match(r.lines[0], /was never mined, but tx abababababababab of the pool at the same nonce is sent\. Its bytes are not sent again/);
  assert.equal(r.received, 0);
  assert.equal(r.status, 'failed');
});

test('round 10c fence: a never mined failed row whose amount is no longer owed is not sent again, with one must act line', async () => {
  const r = await wrongEraLaunch((led) => {
    led.db.prepare("UPDATE credits SET amount = '1'").run();
  });
  assert.equal(r.lines.length, 1, r.lines.join('\n'));
  assert.match(r.lines[0], /was never mined, but the address is owed only 0\.00000001 LMEOW, so a later payout may have paid it already/);
  assert.equal(r.received, 0);
  assert.equal(r.status, 'failed');
});

test('round 10c: the key era switch counts as settled only when the node calls the switch block settled', async () => {
  const S = 40;
  const net = { ...params, backupSwitchHeight: S };
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { params: net });
  try {
    let settled = false;
    s.node.settledRule = (h) => (h === S ? settled : true);
    s.node.advance(S - 2 - s.node.height);
    const shareId = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, shareId, 1, 1000n);
    s.node.txFaults = ['refuse'];
    await s.pool.settle();
    // Deep past the count, but the node does not call the switch block settled: the row is kept.
    s.node.advance(2 + 3 * net.maxReorgDepth);
    await s.pool.settle();
    assert.deepEqual(s.pool.ledger.recentPayouts(5).map((p) => p.status), ['signed']);
    assert.equal(s.node.received.length, 0);
    settled = true;
    await s.pool.settle();
    assert.deepEqual(s.pool.ledger.recentPayouts(5).map((p) => p.status).sort(), ['failed', 'sent']);
    assert.equal(s.pool.ledger.recentPayouts(5).find((p) => p.status === 'failed')!.proof, 'wrong-era');
    assert.equal(s.node.received[0].type, 3);
  } finally {
    await s.done();
  }
});

test('round 10c item 0: a payout send with no answer stays signed, and the next settle pass, at the next new tip, sends the same bytes once', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    s.node.advance(30);
    const shareId = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, shareId, 1, 1000n);
    // The connection is closed under the send, as a keep-alive socket the node closed.
    // The connection is closed under the send, as a keep-alive socket the node closed.
    s.node.txFaults = ['refuse'];
    await s.pool.settle();
    const row = s.pool.ledger.recentPayouts(1)[0];
    assert.equal(row.status, 'signed');
    assert.equal(s.node.received.length, 0);
    assert.ok(logs.some((l) => l.includes('not delivered, will retry: fetch failed')));
    // The next new tip runs a settle pass beside the poll, which sends the stored bytes.
    s.node.advance(1);
    await s.pool.poll();
    await waitFor('the same payout sent', () => s.pool.ledger.recentPayouts(1)[0].status === 'sent', 5000);
    assert.equal(s.pool.ledger.recentPayouts(1)[0].txid, row.txid);
    assert.equal(s.node.received.length, 1);
  } finally {
    await s.done();
  }
});

// Round 10c: what one "fetch failed" does for each kind of call the pool makes to the node.

test('round 10c fetch failed: a read inside the ledger check fails the pass, nothing is sent, and the next pass pays', async () => {
  const logs: string[] = [];
  const s = await setup(HARD, { payoutThreshold: '1', confirmations: 20 }, { log: (l) => logs.push(l) });
  try {
    s.node.advance(30);
    const shareId = s.pool.ledger.addShare(ALICE, 'w', 1000n, 5, 1);
    s.pool.ledger.addBlock(s.node.ids[5], 5, s.node.reward, shareId, 1, 1000n);
    await s.pool.settle();
    const p0 = s.pool.ledger.recentPayouts(1)[0];
    assert.equal(p0.status, 'sent');
    // A second block to pay, and every block read in the check gets a closed connection once.
    const sid2 = s.pool.ledger.addShare(ALICE, 'w', 1000n, 6, 1);
    s.pool.ledger.addBlock(s.node.ids[6], 6, s.node.reward, sid2, 1, 1000n);
    let left = 1;
    s.node.reset = (p) => p.startsWith('/block/') && left-- > 0;
    await s.pool.settle();
    assert.ok(logs.some((l) => l.startsWith('settle failed')), logs.slice(-5).join('\n'));
    assert.equal(s.node.received.length, 1);
    s.node.reset = null;
    await s.pool.settle();
    assert.equal(s.node.received.length, 2);
  } finally {
    s.node.reset = null;
    await s.done();
  }
});

test('round 10c fetch failed: a status poll or a template fetch that fails leaves miners on their work, and the next good poll sends clean jobs', async () => {
  const logs: string[] = [];
  const s = await setup(5000n, { pollMs: 200 }, { log: (l) => logs.push(l) });
  try {
    const a = await s.miner();
    await a.join(ALICE);
    for (const path of ['/status', '/mining/template']) {
      const jobs = a.jobs.length;
      let left = 1;
      s.node.reset = (p) => p === path && left-- > 0;
      if (path === '/mining/template') s.node.advance(1);
      await waitFor(`the failed ${path}`, () => left < 0 || s.node.connLog.some((l) => l.includes(`reset GET ${path}`)), 3000);
      assert.equal(a.closed, false);
      await waitFor(`clean jobs after ${path}`, () => a.jobs.slice(jobs).some((j) => j.clean), 3000);
      s.node.reset = null;
    }
    assert.ok(logs.some((l) => l.startsWith('node poll failed')));
  } finally {
    s.node.reset = null;
    await s.done();
  }
});
