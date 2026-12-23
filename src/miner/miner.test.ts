import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { equal, getParams, powHash, powHashOfWorkHeader, powMeetsTarget, sha3, targetFromDifficulty, workHeader } from '../core/index.ts';
import { Engine } from './engine.ts';
import type { Found, Job } from './engine.ts';
import { parseArgs, startMiner } from './cli.ts';
import { SoloMiner } from './solo.ts';
import type { SoloWork } from './solo.ts';
import type { PoolWork } from './pool.ts';
import { buildWorkHeader, parseNotify, shareTarget } from './stratum.ts';
import { NONCE_OFFSET, TIME_OFFSET, formatRate, hashToNumber, meetsTarget, nonceRange, setWorkField, targetToBytes } from './work.ts';
import { FakeNode, FakeStratum, notifyFields, poolHeader, regtest, testAddress, waitFor } from './test-helpers.ts';

const quiet = (): void => {};
const everything = (1n << 256n) - 1n;

function testEngine<C>(threads: number, onFound: (f: Found<C>) => void, extra: { onExhausted?: (j: Job<C>) => void; nonceSpace?: number; params?: ReturnType<typeof getParams> } = {}): Engine<C> {
  const e = new Engine<C>({ params: extra.params ?? regtest, threads, log: quiet, onFound, onExhausted: extra.onExhausted ?? (() => {}), nonceSpace: extra.nonceSpace });
  e.start();
  return e;
}

function workAt(fill: number, time: number): Uint8Array {
  return setWorkField(new Uint8Array(80).fill(fill), TIME_OFFSET, time);
}

test('nonce ranges of different threads are disjoint and cover the u32 space', () => {
  for (const n of [1, 2, 3, 7, 10, 20, 64]) {
    let expectStart = 0;
    for (let i = 0; i < n; i++) {
      const r = nonceRange(i, n);
      assert.equal(r.start, expectStart);
      assert.ok(r.end > r.start);
      expectStart = r.end;
    }
    assert.equal(expectStart, 2 ** 32);
  }
});

test('target check reads the puzzle hash as a little endian number', () => {
  const t = targetFromDifficulty(1000n);
  for (let i = 0; i < 300; i++) {
    const h = sha3(new Uint8Array([i, 7]));
    assert.equal(meetsTarget(h, targetToBytes(t)), hashToNumber(h) <= t);
    assert.equal(meetsTarget(h, targetToBytes(t)), powMeetsTarget(h, 1000n));
  }
});

test('hash rates are printed in H/s, kH/s or MH/s', () => {
  assert.equal(formatRate(12.34), '12.3 H/s');
  assert.equal(formatRate(4567), '4.57 kH/s');
  assert.equal(formatRate(2_500_000), '2.50 MH/s');
});

test('threads hash inside their own nonce range and never repeat a nonce', async () => {
  const found: Found<null>[] = [];
  const engine = testEngine<null>(2, (f) => found.push(f));
  const work = workAt(3, Math.floor(Date.now() / 1000));
  engine.setJob({ id: 'a', work, target: shareTarget(0.0005), maxAhead: 0, ctx: null });
  await waitFor(() => new Set(found.map((f) => f.thread)).size === 2 && found.length >= 100, 20_000, 'results from both threads');
  await engine.stop();
  const seen = new Set<number>();
  for (const f of found) {
    const r = nonceRange(f.thread, 2);
    assert.ok(f.nonce >= r.start && f.nonce < r.end, `nonce ${f.nonce} outside thread ${f.thread} range`);
    assert.ok(!seen.has(f.nonce), `nonce ${f.nonce} found twice`);
    seen.add(f.nonce);
    assert.ok(equal(f.hash, powHashOfWorkHeader(regtest, setWorkField(work, NONCE_OFFSET, f.nonce))));
  }
  assert.equal(engine.liveThreads, 0);
});

test('after a new job every result belongs to the new work header', async () => {
  const found: Found<string>[] = [];
  const engine = testEngine<string>(2, (f) => found.push(f));
  const now = Math.floor(Date.now() / 1000);
  engine.setJob({ id: 'a', work: workAt(1, now), target: everything, maxAhead: 0, ctx: 'a' });
  await waitFor(() => found.length >= 50, 5000, 'results for job a');
  const b = workAt(2, now);
  engine.setJob({ id: 'b', work: b, target: everything, maxAhead: 0, ctx: 'b' });
  const switchedAt = found.length;
  await waitFor(() => found.length >= switchedAt + 50, 5000, 'results for job b');
  await engine.stop();
  for (const f of found.slice(switchedAt)) {
    assert.equal(f.job.ctx, 'b');
    assert.ok(equal(f.hash, powHashOfWorkHeader(regtest, setWorkField(b, NONCE_OFFSET, f.nonce))));
  }
});

test('used up nonces move the time forward while allowed, then ask for new work', async () => {
  const found: Found<null>[] = [];
  let exhausted = 0;
  const engine = testEngine<null>(2, (f) => found.push(f), { nonceSpace: 16, onExhausted: () => { exhausted++; } });
  const start = Math.floor(Date.now() / 1000) - 2;
  const work = workAt(5, start);
  engine.setJob({ id: 'a', work, target: everything, maxAhead: 0, ctx: null });
  await waitFor(() => exhausted > 0, 5000, 'exhaustion');
  await engine.stop();
  const pairs = new Set(found.map((f) => `${f.time}:${f.nonce}`));
  assert.equal(pairs.size, found.length, 'no time and nonce pair twice');
  const times = new Set(found.map((f) => f.time));
  assert.ok(times.has(start) && times.has(start + 1) && times.has(start + 2), `times seen: ${[...times].join(', ')}`);
  for (const f of found) {
    assert.ok(f.time <= Math.floor(Date.now() / 1000));
    const wh = setWorkField(setWorkField(work, TIME_OFFSET, f.time), NONCE_OFFSET, f.nonce);
    assert.ok(equal(f.hash, powHashOfWorkHeader(regtest, wh)));
  }
});

test('the Stratum work header equals core workHeader byte for byte', () => {
  for (let i = 0; i < 20; i++) {
    const header = poolHeader();
    header.version = i === 0 ? 1 : 0x20000000 + i;
    header.difficulty = BigInt(1 + i * 7919) ** BigInt(1 + (i % 5));
    const en1 = new Uint8Array(randomBytes(4));
    const en2 = new Uint8Array(randomBytes(4));
    const full = { ...header, extra: header.extra.slice() };
    full.extra.set(en1, 16);
    full.extra.set(en2, 20);
    const notify = parseNotify(notifyFields(header, `job${i}`, true));
    assert.deepEqual(buildWorkHeader(notify, en1, en2), workHeader(full));
    const rolled = { ...full, timestamp: full.timestamp + 17, nonce: 0xdeadbeefn };
    assert.deepEqual(buildWorkHeader(notify, en1, en2, rolled.timestamp, 0xdeadbeef), workHeader(rolled));
  }
});

test('share difficulty uses the Scrypt convention', () => {
  assert.equal(shareTarget(1), 0xffffn << 224n);
  assert.equal(shareTarget(65536), (0xffffn << 224n) / 65536n);
  assert.equal(shareTarget(0.5), (0xffffn << 225n));
});

test('solo mode finds a block and the node accepts a header that meets the difficulty', async () => {
  const node = new FakeNode();
  await node.listen();
  const addr = testAddress();
  const miner = startMiner({ params: regtest, address: addr.text, threads: 1, node: node.url, worker: 't' }, quiet);
  try {
    await waitFor(() => node.submissions.some((s) => s.accepted), 30_000, 'an accepted block');
    const sub = node.submissions.find((s) => s.accepted)!;
    assert.ok(powMeetsTarget(powHash(regtest, sub.header), sub.header.difficulty));
    assert.ok(hashToNumber(powHash(regtest, sub.header)) <= targetFromDifficulty(sub.header.difficulty));
    assert.ok(sub.header.nonce < 2n ** 32n && sub.header.timestamp < 2 ** 32);
    assert.ok(equal(sub.header.miner, addr.hash));
    assert.equal(sub.header.height, 1);
    await waitFor(() => miner.solo!.stats.blocks >= 1, 5000, 'block counted');
  } finally {
    await miner.stop();
    await node.close();
  }
});

test('two solo miners with the same address get different extra and so different work', async () => {
  const node = new FakeNode();
  node.difficulty = 1n << 100n;
  await node.listen();
  const cfg = { params: regtest, address: testAddress().text, threads: 1, node: node.url, worker: 't' };
  const a = startMiner(cfg, quiet);
  const b = startMiner(cfg, quiet);
  try {
    await waitFor(() => a.engine.currentJob !== null && b.engine.currentJob !== null, 5000, 'two jobs');
    assert.ok(!equal(a.engine.currentJob!.work, b.engine.currentJob!.work));
  } finally {
    await a.stop();
    await b.stop();
    await node.close();
  }
});

test('a template change makes the threads drop the old work', async () => {
  const node = new FakeNode();
  node.height = 5;
  node.difficulty = 1n << 120n;
  await node.listen();
  const miner = startMiner({ params: regtest, address: testAddress().text, threads: 1, node: node.url, worker: 't' }, quiet);
  const height = (): number | undefined => (miner.engine.currentJob?.ctx as SoloWork | undefined)?.header.height;
  try {
    await waitFor(() => height() === 5, 5000, 'work at height 5');
    const hashesBefore = miner.engine.totalHashes;
    await waitFor(() => miner.engine.totalHashes > hashesBefore, 5000, 'hashing at height 5');
    node.height = 6;
    node.difficulty = 1000n;
    await waitFor(() => height() === 6, 4000, 'switch to height 6');
    await waitFor(() => node.submissions.some((s) => s.accepted), 20_000, 'a block at height 6');
    for (const s of node.submissions) assert.ok(s.header.height >= 6, `submitted stale work at height ${s.header.height}`);
  } finally {
    await miner.stop();
    await node.close();
  }
});

test('a solution for a forgotten template leads to a new template and an accepted block', async () => {
  const node = new FakeNode();
  node.forgetBeforeNextSubmit = true;
  await node.listen();
  const lines: string[] = [];
  const miner = startMiner({ params: regtest, address: testAddress().text, threads: 1, node: node.url, worker: 't' }, (l) => lines.push(l));
  try {
    await waitFor(() => node.submissions.some((s) => s.accepted), 30_000, 'an accepted block after the lost template');
    const first = node.submissions[0];
    const ok = node.submissions.find((s) => s.accepted)!;
    assert.equal(first.accepted, false);
    assert.notEqual(ok.templateId, first.templateId);
    assert.equal(ok.header.height, 1);
    assert.equal(miner.solo!.stats.rejected, 0);
    assert.ok(lines.some((l) => l.includes('no longer has that template')));
  } finally {
    await miner.stop();
    await node.close();
  }
});

test('on a long height the miner moves to a fresh template every 20 s and when transactions change', async () => {
  const node = new FakeNode();
  node.difficulty = 1n << 120n;
  await node.listen();
  let fakeNow = 0;
  node.onTemplate = () => { fakeNow += 1000; };
  const lines: string[] = [];
  let solo: SoloMiner;
  const engine = testEngine<SoloWork>(1, () => {}, { onExhausted: (j) => solo.onExhausted(j) });
  const addr = testAddress();
  solo = new SoloMiner({ engine, nodeUrl: node.url, address: addr.text, minerHash: addr.hash, log: (l) => lines.push(l), pollMs: 5, now: () => fakeNow });
  solo.start();
  try {
    await waitFor(() => fakeNow >= 70_000, 20_000, '70 s of fake time');
    const fresh = lines.filter((l) => l.startsWith('fresh template at height 1')).length;
    assert.ok(fresh >= 3, `only ${fresh} template changes in 70 s`);
    assert.equal(lines.filter((l) => l.startsWith('new work')).length, 1);
    const jobBefore = engine.currentJob!.id;
    node.txCount = 2;
    await waitFor(() => engine.currentJob!.id !== jobBefore, 2000, 'switch on a new transaction count');
    assert.ok(lines.some((l) => l === 'fresh template at height 1, 2 transactions'));
  } finally {
    solo.stop();
    await engine.stop();
    await node.close();
  }
});

test('solo mode changes extra when nonces and allowed times are used up', async () => {
  const node = new FakeNode();
  node.difficulty = 1n << 120n;
  await node.listen();
  const lines: string[] = [];
  let solo: SoloMiner;
  const engine = testEngine<SoloWork>(1, () => {}, { nonceSpace: 32, onExhausted: (j) => solo.onExhausted(j) });
  const addr = testAddress();
  solo = new SoloMiner({ engine, nodeUrl: node.url, address: addr.text, minerHash: addr.hash, log: (l) => lines.push(l), pollMs: 60_000 });
  solo.start();
  try {
    await waitFor(() => engine.currentJob !== null, 5000, 'first job');
    const firstExtra = engine.currentJob!.ctx.header.extra;
    await waitFor(() => lines.some((l) => l.startsWith('nonces used up at height 1')), 10_000, 'new extra');
    const job = engine.currentJob!;
    assert.ok(!equal(job.ctx.header.extra, firstExtra));
    assert.ok(equal(job.work, workHeader(job.ctx.header)));
  } finally {
    solo.stop();
    await engine.stop();
    await node.close();
  }
});

test('Stratum: subscribe, authorize, difficulty change, shares, stale job, dropped connection', async () => {
  const pool = new FakeStratum();
  await pool.listen();
  const addr = testAddress();
  const lines: string[] = [];
  const miner = startMiner({ params: regtest, address: addr.text, threads: 1, pool: { host: '127.0.0.1', port: pool.port }, worker: 'rig1' }, (l) => lines.push(l));
  try {
    await waitFor(() => pool.shares.length >= 3, 15_000, 'three shares');
    assert.deepEqual(pool.users, [`${addr.text}.rig1`]);
    assert.ok(pool.shares.every((s) => s.accepted), `codes: ${pool.shares.map((s) => s.code).join(',')}`);
    await waitFor(() => miner.pool!.stats.accepted >= 3, 5000, 'accepted shares counted');

    pool.setDifficulty(0.02);
    await waitFor(() => miner.pool!.stats.difficulty === 0.02, 5000, 'new difficulty');
    const atChange = pool.shares.length;
    await waitFor(() => pool.shares.length >= atChange + 3, 15_000, 'shares at the new difficulty');
    assert.ok(pool.shares.every((s) => s.accepted || s.code === 21), 'no duplicate or high shares');

    pool.newBlock();
    const afterBlock = pool.shares.length;
    // Shares already on their way when the block changed come back stale (code 21).
    // How many depends on timing, so wait for three accepted shares on the new job
    // and require that no stale share follows the first of them.
    await waitFor(() => pool.shares.slice(afterBlock).filter((s) => s.accepted).length >= 3, 15_000, 'shares on the new block');
    const since = pool.shares.slice(afterBlock);
    const late = since.slice(since.findIndex((s) => s.accepted));
    assert.ok(late.every((s) => s.accepted), 'threads moved to the new job');
    assert.ok(pool.shares.every((s) => s.accepted || s.code === 21));

    pool.dropAll();
    await waitFor(() => !miner.pool!.stats.connected, 2000, 'disconnect noticed');
    await waitFor(() => pool.users.length === 2, 5000, 'second authorize');
    const before = pool.shares.length;
    await waitFor(() => pool.shares.length >= before + 3, 15_000, 'shares after reconnect');
    assert.ok(lines.some((l) => l.startsWith('pool connection closed')));
    assert.ok(lines.some((l) => l.startsWith('share accepted, difficulty 0.02')));
  } finally {
    await miner.stop();
    await pool.close();
  }
});

test('a stale share is refused with code 21 and counted as rejected', async () => {
  const pool = new FakeStratum();
  pool.difficulty = 0.001;
  await pool.listen();
  const lines: string[] = [];
  const miner = startMiner({ params: regtest, address: testAddress().text, threads: 1, pool: { host: '127.0.0.1', port: pool.port }, worker: 'w' }, (l) => lines.push(l));
  try {
    await waitFor(() => miner.engine.currentJob !== null, 5000, 'first job');
    const oldJob = miner.engine.currentJob as Job<PoolWork>;
    pool.newBlock();
    await waitFor(() => miner.engine.currentJob !== oldJob, 5000, 'new job');
    miner.pool!.onFound({ job: oldJob, nonce: 1, time: Math.floor(Date.now() / 1000), hash: new Uint8Array(32), thread: 0 });
    await waitFor(() => lines.some((l) => l.includes('stale job (code 21)')), 5000, 'stale answer');
    assert.ok(miner.pool!.stats.rejected >= 1);
  } finally {
    await miner.stop();
    await pool.close();
  }
});

test('stop ends every thread and all polling', async () => {
  const node = new FakeNode();
  node.difficulty = 1n << 120n;
  await node.listen();
  const miner = startMiner({ params: regtest, address: testAddress().text, threads: 2, node: node.url, worker: 't' }, quiet, 100);
  await waitFor(() => miner.engine.currentJob !== null && miner.engine.totalHashes > 0, 5000, 'mining');
  assert.equal(miner.engine.liveThreads, 2);
  await miner.stop();
  assert.equal(miner.engine.liveThreads, 0);
  const requests = node.templateRequests;
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(node.templateRequests, requests, 'no template requests after stop');
  await node.close();
});

test('Scrypt path hashes nonces on testnet params', async () => {
  const testnet = getParams('testnet');
  const found: Found<null>[] = [];
  const engine = testEngine<null>(1, (f) => found.push(f), { params: testnet });
  const work = workAt(9, Math.floor(Date.now() / 1000));
  engine.setJob({ id: 'scrypt', work, target: everything, maxAhead: 0, ctx: null });
  try {
    await waitFor(() => found.length >= 6, 30_000, 'six Scrypt hashes');
  } finally {
    await engine.stop();
  }
  for (const f of found.slice(0, 6)) {
    const wh = setWorkField(work, NONCE_OFFSET, f.nonce);
    assert.ok(equal(f.hash, powHashOfWorkHeader(testnet, wh)));
    assert.ok(!equal(f.hash, sha3(wh)));
  }
});

test('argument parsing', () => {
  const addr = testAddress().text;
  const solo = parseArgs(['--network', 'regtest', '--address', addr]);
  assert.ok(solo !== 'help');
  assert.equal(solo.node, 'http://127.0.0.1:29332');
  assert.equal(solo.threads, 1);
  const pool = parseArgs(['--network=regtest', `--address=${addr}`, '--pool', '127.0.0.1:9340', '--worker', 'w', '--threads', '2']);
  assert.ok(pool !== 'help');
  assert.deepEqual(pool.pool, { host: '127.0.0.1', port: 9340 });
  assert.equal(pool.threads, 2);
  assert.equal(parseArgs(['--help']), 'help');
  assert.throws(() => parseArgs(['--network', 'testnet', '--address', addr]), /not a valid testnet address/);
  assert.throws(() => parseArgs(['--network', 'regtest', '--address', addr, '--threads', '0']), /--threads/);
  assert.throws(() => parseArgs(['--network', 'regtest', '--address', addr, '--pool', 'nope']), /host:port/);
  assert.throws(() => parseArgs(['--network', 'regtest']), /--address is required/);
});

test('main.ts mines a block against a node from the command line', async () => {
  const node = new FakeNode();
  await node.listen();
  const main = fileURLToPath(new URL('./main.ts', import.meta.url));
  const child = spawn(process.execPath, [main, '--network', 'regtest', '--node', node.url, '--address', testAddress().text], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  try {
    await waitFor(() => /block 1 accepted/.test(out), 30_000, 'block line from main.ts');
    assert.match(out, /mining on regtest with 1 thread, sha3 puzzle/);
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
    await node.close();
  }
});

