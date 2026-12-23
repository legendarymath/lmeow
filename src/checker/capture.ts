// Captures what host.ts really sends to a checker and what it gets back.
// node src/checker/capture.ts <outdir>
// A regtest node with a backup era from height 48 runs about 60 blocks with
// all five transaction types, a reorganisation, refused blocks from a peer and
// a restart of the watch in the middle (same store on disk). The watch talks
// to the stand-in through record.ts, so each start of the checker gives one
// folder with requests.bin and expected.bin exactly as they crossed the pipe.
//
// node src/checker/capture.ts <outdir> --program '<json list>'
// The same run against another checker program in place of the stand-in, for
// example the real one: '["wsl.exe","-d","lmeow-check","--exec","/mnt/c/.../lmeow-check"]'.
// The watch must stay clean, and a fresh reference must give the recorded
// answers from the recorded requests, so the program's live answers are
// compared with the node's verdict twice.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COIN,
  blockId,
  devSecretKeys,
  signBackupRelease,
  signBackupTransfer,
  signKnownKeyTransfer,
  signReserveRelease,
  signTransfer,
  tagged,
  toHex,
  utf8,
} from '../core/index.ts';
import type { Block, BlockHeader, Bytes, Params, Tx } from '../core/index.ts';
import { ChainState } from '../node/chain.ts';
import { CheckerWatch } from '../node/checker-watch.ts';
import { Clock, STEP, addr, forgeBlock, mineOne, regtest, tempDir, testKey } from '../node/testkit.ts';
import { KIND, STATUS, codeName, decodeApply, decodeFrames } from './protocol.ts';
import { parseBlock } from '../core/index.ts';
import { Reference, runStream } from './reference.ts';

const SWITCH = 48;
const params: Params = { ...regtest, backupSwitchHeight: SWITCH };
const RECORD = fileURLToPath(new URL('./record.ts', import.meta.url));
const STAND_IN = fileURLToPath(new URL('./stand-in.ts', import.meta.url));
// The checker behind record.ts: the stand-in, or the program given with --program.
const PROGRAM: string[] = (() => {
  const i = process.argv.indexOf('--program');
  if (i < 0) return [process.execPath, STAND_IN, '--network', 'regtest', '--backup-switch', String(SWITCH)];
  let list: unknown;
  try {
    list = JSON.parse(process.argv[i + 1] ?? '');
  } catch {
    list = null;
  }
  if (!Array.isArray(list) || list.length === 0 || list.some((x) => typeof x !== 'string')) throw new Error('--program needs a JSON list of strings');
  return list as string[];
})();
const FEE = COIN / 2n;
const reserve = devSecretKeys(params).reserve;
const users = ['alice', 'bob', 'carol'].map((n) => testKey(`capture-${n}`));

let burnCounter = 0;
function burnId(): Bytes {
  const a = tagged('capture-burn', utf8(String(burnCounter)));
  const b = tagged('capture-burn-2', utf8(String(burnCounter++)));
  const out = new Uint8Array(64);
  out.set(a);
  out.set(b, 32);
  return out;
}

interface Node {
  chain: ChainState;
  watch: CheckerWatch;
  clock: Clock;
  logs: string[];
  events: string[];
}

function open(dir: string, clock: Clock, session: string): Node {
  const logs: string[] = [];
  const events: string[] = [];
  const command = [process.execPath, RECORD, session, ...PROGRAM];
  const watch = new CheckerWatch({ params, command, dataDir: dir, timeoutMs: 60_000, restartDelayMs: 0, log: (l) => logs.push(l) });
  const chain = ChainState.open({ params, dataDir: join(dir, 'chain'), now: clock.now, watch });
  watch.attach(chain);
  for (const name of ['checker-disagreement', 'checker-down', 'checker-ok']) watch.on(name, () => events.push(name));
  return { chain, watch, clock, logs, events };
}

function headersTo(chain: ChainState, height: number): BlockHeader[] {
  const out: BlockHeader[] = [];
  for (let h = Math.max(0, height - 90); h <= height; h++) out.push(chain.headerAt(h)!);
  return out;
}

// After the reorganisation the undone blocks' transactions may be back in the pool, so a
// new one with the same number can be refused. That is the node's business: it is counted.
let poolRefusals = 0;
function add(n: Node, tx: Tx): void {
  const r = n.chain.addTx(tx);
  if (r.status === 'rejected') poolRefusals++;
}

// One mined block with a release and, where coins allow, transfers of the right type.
function busy(n: Node, i: number): void {
  const h = n.chain.tip().height + 1;
  const backup = h >= SWITCH;
  const to = users[i % 3];
  if (!backup) {
    const tickets = 1_000_000_000n;
    add(n, signReserveRelease(params, reserve, { nonce: n.chain.account(reserve.address).nonce, to: to.address, amount: tickets * params.pawsPerTicketUnit, burnId: burnId(), burnTickets: tickets }));
    for (const from of users) {
      const acc = n.chain.account(from.address);
      if (acc.balance < 10n * COIN || (i + users.indexOf(from)) % 2 === 1) continue;
      const f = { nonce: acc.nonce, to: i % 4 === 0 ? addr(`capture-stranger-${i}`) : users[(users.indexOf(from) + 1) % 3].address, amount: COIN + BigInt(i), fee: FEE, memo: utf8(`c${i}`) };
      add(n, n.chain.keyKnown(from.address) ? signKnownKeyTransfer(params, from, f) : signTransfer(params, from, f));
    }
  }
  const { result } = mineOne(n.chain, n.clock, users[(i + 1) % 3].address, i);
  if (result.status !== 'accepted') throw new Error(`mining failed at ${h}: ${JSON.stringify(result)}`);
}

async function main(): Promise<void> {
  const out = process.argv[2];
  if (!out) throw new Error('usage: node src/checker/capture.ts <outdir>');
  const sessions = [join(out, 'regtest_session1'), join(out, 'regtest_session2')];
  const dir = tempDir();
  const clock = new Clock();
  try {
    // ---- first start of the watch ----
    let n = open(dir.dir, clock, sessions[0]);
    for (let i = 0; i < 3; i++) busy(n, i); // stored before the watch starts: replayed
    await n.watch.start();
    for (let i = 3; i < 20; i++) busy(n, i);
    // A reorganisation: four blocks from three below the tip.
    {
      const forkAt = n.chain.tip().height - 3;
      let prev = headersTo(n.chain, forkAt);
      const fork: Block[] = [];
      for (let k = 0; k < 4; k++) {
        clock.t += STEP;
        const b = forgeBlock(params, prev, addr(`capture-fork-${k}`), [], clock.t);
        fork.push(b);
        prev = [...prev, b.header].slice(-91);
      }
      for (const b of fork) n.chain.acceptBlock(b);
      if (toHex(n.chain.tip().id) !== toHex(blockId(fork[3].header))) throw new Error('the node did not switch to the fork');
    }
    for (let i = 20; i < 24; i++) busy(n, i);
    // A block from a peer with a wrong difficulty: refused on the tip.
    {
      clock.t += STEP;
      const bad = forgeBlock(params, headersTo(n.chain, n.chain.tip().height), addr('capture-peer'), [], clock.t);
      const r = n.chain.acceptBlock({ header: { ...bad.header, difficulty: bad.header.difficulty + 1n }, txs: [] });
      if (r.status !== 'rejected') throw new Error('the wrong difficulty block was not refused');
    }
    // A branch whose second block has a bad signature: undo, apply, refuse, roll back.
    {
      const tipH = n.chain.tip().height;
      let prev = headersTo(n.chain, tipH - 1);
      clock.t += STEP;
      const f1 = forgeBlock(params, prev, addr('capture-f1'), [], clock.t);
      prev = [...prev, f1.header];
      const alice = users[0];
      const badTx = signKnownKeyTransfer(params, alice, { nonce: n.chain.account(alice.address).nonce, to: addr('capture-x'), amount: 1n, fee: FEE });
      badTx.signature = new Uint8Array(badTx.signature);
      badTx.signature[10] ^= 1;
      clock.t += STEP;
      const f2 = forgeBlock(params, prev, addr('capture-f2'), [badTx], clock.t);
      n.chain.acceptBlock(f1);
      const r = n.chain.acceptBlock(f2);
      if (r.status !== 'rejected') throw new Error('the bad signature branch was not refused');
    }
    for (let i = 24; i < 30; i++) busy(n, i);
    await n.watch.idle();
    check(n, 'first start');
    await n.watch.stop();
    n.chain.close();

    // ---- restart: a new watch on the same store ----
    n = open(dir.dir, clock, sessions[1]);
    await n.watch.start();
    while (n.chain.tip().height + 1 < SWITCH) busy(n, n.chain.tip().height);
    // The first blocks of the backup era: a type 4 and a type 3, then a refused type 0.
    {
      const tickets = 1000n;
      add(n, signBackupRelease(params, reserve, { nonce: n.chain.account(reserve.address).nonce, to: users[1].address, amount: tickets * params.pawsPerTicketUnit, burnId: burnId(), burnTickets: tickets }));
      busy(n, 100);
      const alice = users[0];
      add(n, signBackupTransfer(params, alice, { nonce: n.chain.account(alice.address).nonce, to: users[2].address, amount: COIN, fee: FEE, memo: utf8('backup era') }));
      busy(n, 101);
      clock.t += STEP;
      const old = signTransfer(params, users[2], { nonce: n.chain.account(users[2].address).nonce, to: alice.address, amount: COIN, fee: FEE });
      const bad = forgeBlock(params, headersTo(n.chain, n.chain.tip().height), addr('capture-peer'), [old], clock.t);
      const r = n.chain.acceptBlock(bad);
      if (r.status !== 'rejected') throw new Error('the type 0 block in the backup era was not refused');
    }
    for (let i = 0; i < 6; i++) busy(n, 102 + i);
    await n.watch.idle();
    check(n, 'second start');
    await n.watch.stop();
    n.chain.close();
  } finally {
    dir.remove();
  }
  console.log(`transactions the pool refused: ${poolRefusals}`);
  for (const s of sessions) summarize(s);
}

function check(n: Node, label: string): void {
  const st = n.watch.status();
  if (st.state !== 'live' || st.disagreement !== null || st.compared !== st.agreed || st.lesser !== 0) {
    throw new Error(`${label}: the watch is not clean: ${JSON.stringify(st)} ${n.logs.join(' | ')}`);
  }
  console.log(`${label}: live at height ${st.height}, compared ${st.compared}, agreed ${st.agreed}, events ${n.events.join(', ')}`);
}

// A fresh Reference must give the captured answers from the captured requests alone.
function summarize(dir: string): void {
  const req = readFileSync(join(dir, 'requests.bin'));
  const exp = readFileSync(join(dir, 'expected.bin'));
  const again = runStream(new Reference(params), req);
  if (Buffer.compare(Buffer.from(again), exp) !== 0) throw new Error(`${dir}: a fresh reference gives other answers`);
  const kinds = new Map<number, number>();
  const statuses = new Map<number, number>();
  const codes = new Map<string, number>();
  const rq = decodeFrames(req);
  const an = decodeFrames(exp);
  for (const f of rq) kinds.set(f.kind, (kinds.get(f.kind) ?? 0) + 1);
  for (const f of an) {
    statuses.set(f.kind, (statuses.get(f.kind) ?? 0) + 1);
    if (f.kind === STATUS.REFUSE) codes.set(codeName(f.payload[0]) ?? '?', (codes.get(codeName(f.payload[0]) ?? '?') ?? 0) + 1);
  }
  // Transactions by type in the blocks the checker applied.
  const types = new Map<number, number>();
  rq.forEach((f, i) => {
    if (f.kind !== KIND.APPLY || an[i]?.kind !== STATUS.OK) return;
    const a = decodeApply(f.payload);
    if (!a) return;
    for (const tx of parseBlock(a.block).txs) types.set(tx.type, (types.get(tx.type) ?? 0) + 1);
  });
  const kindName: Record<number, string> = { [KIND.INIT]: 'INIT', [KIND.PREPARE]: 'PREPARE', [KIND.APPLY]: 'APPLY', [KIND.UNDO]: 'UNDO', [KIND.STATUS]: 'STATUS' };
  const statusName: Record<number, string> = { 0: 'OK', 1: 'REFUSE', 2: 'BAD', 3: 'OVERFLOW' };
  const lines = [
    `captured from host.ts through record.ts, ${process.argv.includes('--program') ? `program ${JSON.stringify(PROGRAM)}` : 'stand-in'} for regtest with the backup era from height ${SWITCH}`,
    `requests.bin ${req.length} bytes, ${rq.length} requests`,
    `expected.bin ${exp.length} bytes, ${an.length} answers`,
    `transactions in applied blocks by type: ${[...types].sort((a, b) => a[0] - b[0]).map(([t, v]) => `type ${t}: ${v}`).join(', ') || 'none'}`,
    '',
    'requests by kind:',
    ...[...kinds].sort((a, b) => a[0] - b[0]).map(([k, v]) => `  ${kindName[k] ?? k} ${v}`),
    'answers by status:',
    ...[...statuses].sort((a, b) => a[0] - b[0]).map(([k, v]) => `  ${statusName[k] ?? k} ${v}`),
    'refusals by code:',
    ...[...codes].sort().map(([k, v]) => `  ${k} ${v}`),
    '',
    'replayed by a fresh reference from requests.bin alone: same answers',
  ];
  writeFileSync(join(dir, 'summary.txt'), lines.join('\n') + '\n');
  console.log(`${dir}: ${rq.length} requests, ${req.length + exp.length} bytes`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
