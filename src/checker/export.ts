// Writes test chains for lmeow-check. Each chain is a folder with
// requests.bin, expected.bin (the reference's answers) and summary.txt.
// Run: node src/checker/export.ts <outdir> [--sigs none|mldsa|both] [chain names]
// Random chains: node src/checker/export.ts <outdir> --fuzz <seed> <count> [--sigs none|mldsa|both] [--pairs]
// (--pairs: the rule pair family of fuzz.ts instead of the usual broken blocks)
// Merged mining (protocol 2): node src/checker/export.ts <outdir> --aux [chain names]
// writes the chains of AUX_CHAINS, and --fuzz ... --aux the random chains with a switch height.
// Every byte is fixed by the seeds below, so two runs write the same files.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_shake_192s } from '@noble/post-quantum/slh-dsa.js';
import type { Block, BlockHeader, Bytes, Params, Tx, WalletKey } from '../core/index.ts';
import {
  COIN,
  MAX_AUXPOW_BYTES,
  Writer,
  auxEraAt,
  auxVersion,
  backupEraAt,
  backupKeyHash,
  blockId,
  devSecretKeys,
  equal,
  everydayKeyHash,
  expectedIndex,
  founderKeys,
  getParams,
  medianTimePast,
  merkleRoot,
  parseAuxPow,
  powHashOfWorkHeader,
  powMeetsTarget,
  requiredDifficulty,
  serializeBlock,
  soloVersion,
  tagged,
  txId,
  txSigningHash,
  utf8,
  walletKeyFromSeed,
  workHeader,
} from '../core/index.ts';
import { ALL_CODES, CODES, KIND, STATUS, U64_MAX, codeName, encodeApply, encodeFrame, encodeInit } from './protocol.ts';
import type { Answer, SigsInside } from './reference.ts';
import { MAX_PAYLOAD, Reference, encodeAnswer, runStream } from './reference.ts';
import { osslVerifyEntry } from './verify-openssl.ts';
import type { AuxBuildOptions } from './testkit.ts';
import { craftProof, frameBytes, proofFor } from './testkit.ts';

// ---- fixed randomness ----

export class Rng {
  private counter = 0;
  private readonly seed: Bytes;
  constructor(seed: string) {
    this.seed = utf8(seed);
  }
  bytes(n: number): Bytes {
    const out = new Uint8Array(n);
    for (let off = 0; off < n; off += 32) {
      const h = tagged('LMEOW-CHECK-EXPORT-RNG', this.seed, new Writer().u64(this.counter++).finish());
      out.set(h.subarray(0, Math.min(32, n - off)), off);
    }
    return out;
  }
  int(n: number): number {
    const b = this.bytes(4);
    return (((b[0] | (b[1] << 8) | (b[2] << 16)) >>> 0) + b[3] * 2 ** 24) % n;
  }
  pick<T>(list: readonly T[]): T {
    return list[this.int(list.length)];
  }
}

const keyCache = new Map<string, WalletKey>();
// Test keys only: made from public seeds.
export function testKey(name: string): WalletKey {
  let k = keyCache.get(name);
  if (!k) {
    k = walletKeyFromSeed(tagged('LMEOW-CHECK-TEST-KEY', utf8(name)));
    keyCache.set(name, k);
  }
  return k;
}

// Deterministic signatures, so two runs give the same bytes. The node's own
// sign() draws fresh randomness each time, which is fine for the node but not for a fixed test file.
export function signTx<T extends Tx>(params: Params, tx: T, key: WalletKey): T {
  const h = txSigningHash(params, tx);
  tx.signature =
    tx.type === 3 || tx.type === 4
      ? slh_dsa_shake_192s.sign(h, key.backupSecretKey, { extraEntropy: false })
      : ml_dsa65.sign(h, key.secretKey, { extraEntropy: false });
  return tx;
}

export function grind(params: Params, header: BlockHeader): BlockHeader {
  const wh = workHeader({ ...header, nonce: 0n });
  const view = new DataView(wh.buffer, wh.byteOffset, wh.byteLength);
  for (let nonce = 0; nonce < 2 ** 32; nonce++) {
    view.setUint32(wh.length - 4, nonce, true);
    if (powMeetsTarget(powHashOfWorkHeader(params, wh), header.difficulty)) return { ...header, nonce: BigInt(nonce) };
  }
  throw new Error('no nonce solves this header');
}

// ---- the stream ----

export interface Draft {
  height: number;
  txs: Tx[];
  nonce: Map<string, number>;
  bal: Map<string, bigint>;
  keyed: Set<string>;
}

interface BlockOpts {
  miner?: Bytes;
  dt?: number;
  timestamp?: number;
  extra?: Bytes;
  pre?: (h: BlockHeader) => BlockHeader;
  post?: (h: BlockHeader) => BlockHeader;
  grind?: boolean;
  // A merge mined block: version auxVersion, nonce 0 and a proof built for the header after pre.
  aux?: AuxBuildOptions | true;
}

// What a test sees of every APPLY a stream sends through submit: the block bytes, the clock,
// the headers the block is judged on and the answer. Off unless a test sets it.
export interface ApplyTrace {
  params: Params;
  bytes: Bytes;
  now: bigint;
  prev: BlockHeader[];
  answer: Answer;
}
let applyTrace: ((t: ApplyTrace) => void) | null = null;
export function setApplyTrace(f: ((t: ApplyTrace) => void) | null): void {
  applyTrace = f;
}

const hex = (b: Bytes) => Buffer.from(b).toString('hex');
const NOW_REPLAY = U64_MAX;

// The signatures inside mode of every stream made from now on (CHECKER.md, 3 APPLY).
// 'none' gives the first set of chains, exactly as before.
let sigsMode: SigsInside = 'none';
export function setSigsInside(mode: SigsInside): void {
  sigsMode = mode;
}

export class Stream {
  readonly params: Params;
  readonly ref: Reference;
  readonly rng: Rng;
  private readonly requests: Bytes[] = [];
  private readonly answers: Bytes[] = [];
  readonly kinds = new Map<number, number>();
  readonly statuses = new Map<number, number>();
  readonly codes = new Map<string, number>();
  readonly notes: string[] = [];
  private nowFlip = 0;
  osslChecks = 0;
  readonly txTypes = new Map<number, number>();

  constructor(params: Params, seed: string) {
    this.params = params;
    this.ref = new Reference(params, { sigsInside: sigsMode });
    this.rng = new Rng(seed);
  }

  send(kind: number, payload: Bytes = new Uint8Array(0)): Answer {
    this.requests.push(encodeFrame(kind, payload));
    const a = this.ref.handle(kind, payload);
    this.answers.push(encodeAnswer(a));
    this.kinds.set(kind, (this.kinds.get(kind) ?? 0) + 1);
    this.statuses.set(a.status, (this.statuses.get(a.status) ?? 0) + 1);
    if (a.status === STATUS.REFUSE) {
      const c = codeName(a.payload[0]) ?? `?${a.payload[0]}`;
      this.codes.set(c, (this.codes.get(c) ?? 0) + 1);
    }
    return a;
  }

  // A request given as raw bytes with the answer the program must give.
  sendRaw(bytes: Bytes, status: number): void {
    this.requests.push(bytes);
    this.answers.push(encodeFrame(status));
    this.statuses.set(status, (this.statuses.get(status) ?? 0) + 1);
  }

  init(): void {
    // Protocol 2 starts as the host does: HELLO first.
    if (this.params.auxSwitchHeight !== null && this.send(KIND.HELLO).status !== STATUS.OK) throw new Error('HELLO failed');
    const a = this.send(KIND.INIT, encodeInit(this.params));
    if (a.status !== STATUS.OK) throw new Error('INIT failed');
  }

  status(): Answer {
    return this.send(KIND.STATUS);
  }

  undo(): Answer {
    return this.send(KIND.UNDO);
  }

  get reserve(): WalletKey {
    return devSecretKeys(this.params).reserve;
  }

  draft(): Draft {
    return { height: this.ref.height + 1, txs: [], nonce: new Map(), bal: new Map(), keyed: new Set() };
  }

  balance(d: Draft, a: Bytes): bigint {
    return d.bal.get(hex(a)) ?? this.ref.account(a).balance;
  }

  private nonceOf(d: Draft, a: Bytes): number {
    return d.nonce.get(hex(a)) ?? this.ref.account(a).nonce;
  }

  private book(d: Draft, from: Bytes, to: Bytes, amount: bigint, fee: bigint): void {
    d.nonce.set(hex(from), this.nonceOf(d, from) + 1);
    d.bal.set(hex(from), this.balance(d, from) - amount - fee);
    d.bal.set(hex(to), this.balance(d, to) + amount);
  }

  // A payment of the right type for the draft's height. Not added to the draft when add is false.
  pay(d: Draft, key: WalletKey, to: Bytes, amount: bigint, fee: bigint, memo: Bytes = new Uint8Array(0), o: { nonce?: number; add?: boolean; type?: 0 | 2 | 3 } = {}): Tx {
    const nonce = o.nonce ?? this.nonceOf(d, key.address);
    const known = this.ref.storedKey(key.address) !== undefined || d.keyed.has(hex(key.address));
    const type = o.type ?? (backupEraAt(this.params, d.height) ? 3 : known ? 2 : 0);
    const none = new Uint8Array(0);
    let tx: Tx;
    if (type === 0) {
      tx = { version: 1, type: 0, nonce, fromPubKey: key.publicKey, fromBackupHash: backupKeyHash(key.backupPublicKey), to, amount, fee, memo, signature: none };
    } else if (type === 2) {
      tx = { version: 1, type: 2, nonce, from: key.address, to, amount, fee, memo, signature: none };
    } else {
      tx = { version: 1, type: 3, nonce, fromKeyHash: everydayKeyHash(key.publicKey), fromBackupPubKey: key.backupPublicKey, to, amount, fee, memo, signature: none };
    }
    signTx(this.params, tx, key);
    if (o.add !== false) {
      d.txs.push(tx);
      this.book(d, key.address, to, amount, fee);
      if (type === 0) d.keyed.add(hex(key.address));
    }
    return tx;
  }

  release(d: Draft, to: Bytes, tickets: bigint, o: { burnId?: Bytes; add?: boolean; key?: WalletKey; type?: 1 | 4; amount?: bigint } = {}): Tx {
    const key = o.key ?? this.reserve;
    const nonce = this.nonceOf(d, key.address);
    const burnId = o.burnId ?? this.rng.bytes(64);
    const amount = o.amount ?? tickets * this.params.pawsPerTicketUnit;
    const type = o.type ?? (backupEraAt(this.params, d.height) ? 4 : 1);
    const none = new Uint8Array(0);
    const tx: Tx =
      type === 1
        ? { version: 1, type: 1, nonce, fromPubKey: key.publicKey, fromBackupHash: backupKeyHash(key.backupPublicKey), to, amount, burnId, burnTickets: tickets, signature: none }
        : { version: 1, type: 4, nonce, fromKeyHash: everydayKeyHash(key.publicKey), fromBackupPubKey: key.backupPublicKey, to, amount, burnId, burnTickets: tickets, signature: none };
    signTx(this.params, tx, key);
    if (o.add !== false) {
      d.txs.push(tx);
      this.book(d, key.address, to, amount, 0n);
    }
    return tx;
  }

  // A block on the reference's tip.
  block(txs: Tx[], o: BlockOpts = {}): Block {
    const prev = this.ref.headers();
    const parent = prev[prev.length - 1];
    const mtp = medianTimePast(this.params, prev);
    const ts = o.timestamp ?? Math.max(parent.timestamp + (o.dt ?? 1 + this.rng.int(12)), mtp + 1);
    const height = parent.height + 1;
    // The version by height and the guard's difficulty for the block's own stamp. Without a
    // switch height these are 1 and nextDifficulty, as before.
    let header: BlockHeader = {
      version: o.aux ? auxVersion(this.params) : auxEraAt(this.params, height) ? soloVersion(this.params) : 1,
      height,
      prevId: blockId(parent),
      txRoot: merkleRoot(txs.map((tx) => txId(tx))),
      timestamp: ts,
      difficulty: requiredDifficulty(this.params, prev, height, ts),
      miner: o.miner ?? this.rng.bytes(32),
      extra: o.extra ?? this.rng.bytes(32),
      nonce: 0n,
    };
    if (o.pre) header = o.pre(header);
    if (o.aux) {
      // The work is the parent's. The proof commits to the header as it stands now.
      const auxpow = proofFor(this.params, header, o.aux === true ? {} : o.aux);
      if (o.post) header = o.post(header);
      return { header, txs, auxpow };
    }
    if (o.grind !== false) header = grind(this.params, header);
    if (o.post) header = o.post(header);
    return { header, txs };
  }

  // PREPARE (when asked) then APPLY with the true host answers.
  // answers: bytes to send in place of the true ones (the sigs chain lies on purpose).
  submit(block: Block, o: { prepare?: boolean; now?: bigint; bytes?: Bytes; powHash?: Bytes; answers?: number[] } = {}): Answer {
    const bytes = o.bytes ?? serializeBlock(block);
    if (o.prepare !== false) this.send(KIND.PREPARE, bytes);
    let answers: number[] = [];
    let powHash: Bytes = new Uint8Array(32);
    try {
      const parsed = this.ref.parse(bytes);
      answers = this.ref.trueAnswers(parsed);
      // Cross check: Node's built in OpenSSL must give the same answers as the node's own library.
      const entries = this.ref.prepareEntries(parsed);
      entries.forEach((e, i) => {
        const o = osslVerifyEntry(e.scheme, e.key, e.message, e.signature) ? 1 : 0;
        if (o !== answers[i]) throw new Error(`OpenSSL says ${o} and the node says ${answers[i]} for transaction ${i}`);
        this.osslChecks++;
      });
      if (this.params.pow === 'scrypt') {
        try {
          powHash = powHashOfWorkHeader(this.params, parsed.auxpow ? parseAuxPow(parsed.auxpow).parentHeader : workHeader(parsed.header));
        } catch {
          // No work header: the block is refused before the proof of work is read.
        }
      }
    } catch {
      // Not a block: the answers do not matter.
    }
    if (o.powHash) powHash = o.powHash;
    if (o.answers) answers = o.answers;
    const now = o.now ?? (this.nowFlip++ % 2 === 0 ? NOW_REPLAY : BigInt(block.header.timestamp));
    const prev = applyTrace ? this.ref.headers() : [];
    const a = this.send(KIND.APPLY, encodeApply(now, powHash, answers, bytes));
    if (applyTrace) applyTrace({ params: this.params, bytes, now, prev, answer: a });
    if (a.status === STATUS.OK) for (const tx of block.txs) this.txTypes.set(tx.type, (this.txTypes.get(tx.type) ?? 0) + 1);
    return a;
  }

  // Builds the draft into a block and applies it. Throws unless the answer is OK.
  commit(d: Draft, o: BlockOpts = {}): Block {
    const b = this.block(d.txs, o);
    const a = this.submit(b);
    if (a.status !== STATUS.OK) throw new Error(`block at height ${b.header.height} was not accepted: status ${a.status} code ${codeName(a.payload[0])}`);
    return b;
  }

  // Applies a block that must be refused with `code`. Records whether it was.
  expectRefuse(label: string, code: string, block: Block | null, o: { bytes?: Bytes; now?: bigint; txIndex?: number } = {}): boolean {
    const a = this.submit(block ?? ({ header: { timestamp: 0 } } as Block), { bytes: o.bytes, now: o.now });
    const got = a.status === STATUS.REFUSE ? codeName(a.payload[0]) : `status ${a.status}`;
    const idx = a.status === STATUS.REFUSE ? new DataView(a.payload.buffer, a.payload.byteOffset).getUint32(1, true) : -1;
    const ok = got === code && (o.txIndex === undefined || idx === o.txIndex);
    this.notes.push(`${ok ? 'ok  ' : 'MISS'} ${label}: wanted ${code}${o.txIndex !== undefined ? ` at ${o.txIndex}` : ''}, got ${got} at ${idx === 0xffffffff ? 'block' : idx}`);
    return ok;
  }

  // Bytes written so far, requests and answers.
  size(): number {
    let n = 0;
    for (const b of this.requests) n += b.length;
    for (const b of this.answers) n += b.length;
    return n;
  }

  requestCount(): number {
    return this.requests.length;
  }

  requestBytes(): Bytes {
    return Buffer.concat(this.requests);
  }

  answerBytes(): Bytes {
    return Buffer.concat(this.answers);
  }

  write(dir: string, extra: string[] = []): void {
    mkdirSync(dir, { recursive: true });
    const req = Buffer.concat(this.requests);
    const exp = Buffer.concat(this.answers);
    writeFileSync(join(dir, 'requests.bin'), req);
    writeFileSync(join(dir, 'expected.bin'), exp);
    const kindName: Record<number, string> = { 1: 'INIT', 2: 'PREPARE', 3: 'APPLY', 4: 'UNDO', 5: 'STATUS' };
    const statusName: Record<number, string> = { 0: 'OK', 1: 'REFUSE', 2: 'BAD', 3: 'OVERFLOW' };
    const lines = [
      `network magic ${this.params.magic}, pow ${this.params.pow}`,
      ...(this.ref.sigsInside === 'none' ? [] : [`signatures inside: ${this.ref.sigsInside}`]),
      `requests.bin ${req.length} bytes, ${this.requests.length} requests`,
      `expected.bin ${exp.length} bytes, ${this.answers.length} answers`,
      `final height ${this.ref.height}`,
      `signature answers cross checked with OpenSSL: ${this.osslChecks}`,
      `transactions in accepted blocks by type: ${[...this.txTypes].sort((a, b) => a[0] - b[0]).map(([t, n]) => `type ${t}: ${n}`).join(', ') || 'none'}`,
      '',
      'requests by kind:',
      ...[...this.kinds].sort((a, b) => a[0] - b[0]).map(([k, n]) => `  ${kindName[k] ?? `unknown kind ${k}`} ${n}`),
      'answers by status:',
      ...[...this.statuses].sort((a, b) => a[0] - b[0]).map(([k, n]) => `  ${statusName[k]} ${n}`),
      'refusals by code:',
      ...[...this.codes].sort().map(([k, n]) => `  ${k} ${n}`),
    ];
    if (this.notes.length) lines.push('', 'cases:', ...this.notes.map((n) => `  ${n}`));
    if (extra.length) lines.push('', ...extra);
    writeFileSync(join(dir, 'summary.txt'), lines.join('\n') + '\n');
  }
}

// ---- networks ----

export const regtest = getParams('regtest');

export function variant(base: Params, change: Partial<Params>): Params {
  return { ...base, ...change };
}

const memo = (rng: Rng) => rng.bytes(rng.pick([0, 0, 1, 5, 17, 32, 64, 79, 80]));

// ---- chains ----

export function chainBasic(blocks = 300): Stream {
  const s = new Stream(regtest, 'basic');
  s.init();
  const users = Array.from({ length: 10 }, (_, i) => testKey(`basic-user-${i}`));
  const strangers = Array.from({ length: 40 }, () => s.rng.bytes(32));
  for (let i = 0; i < blocks; i++) {
    const d = s.draft();
    const empty = i > 3 && s.rng.int(4) === 0;
    if (!empty) {
      // Releases fund the users, a few per block.
      const releases = i < 4 ? 3 : s.rng.int(3);
      for (let r = 0; r < releases; r++) s.release(d, s.rng.pick(users).address, BigInt(1 + s.rng.int(5000)) * 1_000_000n);
      const transfers = s.rng.int(5);
      for (let t = 0; t < transfers; t++) {
        const from = s.rng.pick(users);
        const bal = s.balance(d, from.address);
        if (bal < 10_000n) continue;
        const to = s.rng.int(3) === 0 ? s.rng.pick(users).address : s.rng.pick(strangers);
        const amount = 1n + (bal / 4n) * BigInt(s.rng.int(1000)) / 1000n;
        const fee = BigInt(s.rng.int(4)) * 1000n;
        if (amount + fee > bal) continue;
        s.pay(d, from, to, amount, fee, memo(s.rng));
      }
    }
    const miner = s.rng.int(3) === 0 ? s.rng.pick(users).address : s.rng.pick(strangers);
    s.commit(d, { miner });
    if ((i + 1) % 50 === 0) s.status();
  }
  s.status();
  return s;
}

export function chainRewrites(): Stream {
  const s = new Stream(regtest, 'rewrites');
  s.init();
  const users = Array.from({ length: 4 }, (_, i) => testKey(`rewrite-user-${i}`));
  const busy = (tag: number) => {
    const d = s.draft();
    if (tag % 2 === 0) s.release(d, s.rng.pick(users).address, BigInt(100 + s.rng.int(100)) * 1_000_000n);
    for (const u of users) {
      const bal = s.balance(d, u.address);
      if (bal > 1_000_000n && s.rng.int(2) === 0) s.pay(d, u, s.rng.pick(users).address === u.address ? s.rng.bytes(32) : s.rng.pick(users).address, bal / 3n, 2000n, memo(s.rng));
    }
    return d;
  };
  for (let i = 0; i < 12; i++) s.commit(busy(0), { miner: s.rng.pick(users).address });
  s.status();
  for (const depth of [1, 2, 3, 5, 8, 1, 4]) {
    for (let i = 0; i < depth; i++) s.commit(busy(i), { miner: s.rng.pick(users).address });
    s.status();
    for (let i = 0; i < depth; i++) {
      const a = s.undo();
      if (a.status !== STATUS.OK) throw new Error('undo failed');
      if (i % 2 === 1) s.status();
    }
    s.status();
    for (let i = 0; i <= depth; i++) s.commit(busy(i + 1), { miner: s.rng.pick(users).address });
    s.status();
  }
  // A block that brings new addresses (a new miner, a new receiver), then UNDO: STATUS counts drop back.
  {
    const count = (a: Answer) => new DataView(a.payload.buffer, a.payload.byteOffset).getBigUint64(8 + 32 + 32, true);
    const before = s.status();
    const d = s.draft();
    s.pay(d, users[0], s.rng.bytes(32), 1000n, 0n);
    s.release(d, s.rng.bytes(32), 7n);
    s.commit(d, { miner: s.rng.bytes(32) });
    const during = s.status();
    s.undo();
    const after = s.status();
    if (count(during) !== count(before) + 3n || Buffer.compare(Buffer.from(after.payload), Buffer.from(before.payload)) !== 0) {
      throw new Error('STATUS counts around UNDO are not as CHECKER.md says');
    }
    s.notes.push(`accounts ${count(before)} -> ${count(during)} with the new block -> ${count(after)} after UNDO`);
  }
  // The same block off and on again.
  const b = s.commit(busy(1));
  s.undo();
  s.submit(b);
  s.status();
  return s;
}

export function chainRefused(): Stream {
  // Plain regtest. maxMemoBytes is fixed at 80, the parser's own limit, so
  // memo-too-long cannot fire: a memo over 80 bytes is bad-encoding in the parser.
  const params = regtest;
  const s = new Stream(params, 'refused');
  s.init();
  s.undo(); // no-undo at the first block
  s.status();
  const reserveAddr = founderKeys(params).reserveAddress;
  const A = testKey('refused-A');
  const B = testKey('refused-B');
  const C = testKey('refused-C'); // never sends type 0, so no key is stored for it
  const usedBurn = s.rng.bytes(64);
  {
    const d = s.draft();
    s.release(d, A.address, 1_000_000n * 1000n, { burnId: usedBurn });
    s.release(d, B.address, 1_000_000n * 1000n);
    s.release(d, C.address, 1_000_000n * 1000n);
    s.commit(d);
  }
  {
    const d = s.draft();
    s.pay(d, A, B.address, 100n * COIN, 1000n); // stores A's key
    s.commit(d);
  }
  for (let i = 0; i < 8; i++) s.commit(s.draft(), { miner: A.address });
  s.status();

  const filler = () => s.commit(s.draft(), { miner: B.address });
  const okTx = (d = s.draft()) => s.pay(d, B, A.address, 5n * COIN, 1000n, utf8('ok'), { add: false });
  const bytesOf = (b: Block) => serializeBlock(b);
  const report: string[] = [];
  const triggered = new Set<string>();
  const run = (label: string, code: string, f: () => boolean) => {
    if (f()) triggered.add(code);
    filler();
  };

  // Parse codes.
  run('block shorter than a header', 'bad-block', () => s.expectRefuse('short block', 'bad-block', null, { bytes: s.rng.bytes(100) }));
  run('count too large', 'bad-block', () => {
    const b = bytesOf(s.block([]));
    new DataView(b.buffer).setUint32(172, 5, true);
    return s.expectRefuse('count 5 in an empty block', 'bad-block', null, { bytes: b });
  });
  run('truncated transaction', 'bad-encoding', () => {
    const b = bytesOf(s.block([okTx()]));
    return s.expectRefuse('truncated tx', 'bad-encoding', null, { bytes: b.slice(0, b.length - 10) });
  });
  run('memo length over the parser limit', 'bad-encoding', () => {
    // A has a stored key, so this is a type 2.
    const tx = s.pay(s.draft(), A, B.address, COIN, 1000n, new Uint8Array(0), { add: false });
    const b = bytesOf(s.block([tx]));
    // type 2: version, type, nonce(8), from(32), to(32), amount(8), fee(8), then the memo length.
    new DataView(b.buffer).setUint32(176 + 2 + 8 + 32 + 32 + 8 + 8, 81, true);
    return s.expectRefuse('memo length 81', 'bad-encoding', null, { bytes: b });
  });
  // The parser reads a transaction nonce, a header height and a header time
  // into a JavaScript number and refuses any value above 2^53 - 1 with bad-encoding.
  run('transaction nonce 2^53', 'bad-encoding', () => {
    const b = bytesOf(s.block([okTx()]));
    new DataView(b.buffer).setBigUint64(176 + 2, 2n ** 53n, true);
    return s.expectRefuse('tx nonce 2^53', 'bad-encoding', null, { bytes: b });
  });
  run('header height 2^53', 'bad-encoding', () => {
    const b = bytesOf(s.block([]));
    new DataView(b.buffer).setBigUint64(4, 2n ** 53n, true);
    return s.expectRefuse('height 2^53', 'bad-encoding', null, { bytes: b });
  });
  run('header time 2^53', 'bad-encoding', () => {
    const b = bytesOf(s.block([]));
    new DataView(b.buffer).setBigUint64(76, 2n ** 53n, true);
    return s.expectRefuse('timestamp 2^53, not time-over-u32', 'bad-encoding', null, { bytes: b });
  });
  run('transaction nonce 2^53 - 1', 'bad-nonce', () => {
    // The largest nonce the parser takes. It parses and then fails the account's number.
    const tx = s.pay(s.draft(), A, B.address, COIN, 1000n, new Uint8Array(0), { add: false, nonce: Number.MAX_SAFE_INTEGER });
    return s.expectRefuse('tx nonce 2^53 - 1', 'bad-nonce', s.block([tx]), { txIndex: 0 });
  });
  run('one byte too many', 'trailing-bytes', () => {
    const b = bytesOf(s.block([]));
    const c = new Uint8Array(b.length + 1);
    c.set(b);
    return s.expectRefuse('trailing byte', 'trailing-bytes', null, { bytes: c });
  });
  run('transaction version 2', 'bad-tx-version', () => {
    const b = bytesOf(s.block([okTx()]));
    b[176] = 2;
    return s.expectRefuse('tx version 2', 'bad-tx-version', null, { bytes: b });
  });
  run('transaction type 7', 'bad-tx-type', () => {
    const b = bytesOf(s.block([okTx()]));
    b[177] = 7;
    return s.expectRefuse('tx type 7', 'bad-tx-type', null, { bytes: b });
  });

  // Header codes.
  run('header version 2', 'bad-version', () => s.expectRefuse('version 2', 'bad-version', s.block([], { pre: (h) => ({ ...h, version: 2 }) })));
  run('timestamp 2^32', 'time-over-u32', () => s.expectRefuse('timestamp 2^32', 'time-over-u32', s.block([], { timestamp: 2 ** 32, grind: false })));
  run('nonce 2^32', 'nonce-over-u32', () => s.expectRefuse('nonce 2^32', 'nonce-over-u32', s.block([], { post: (h) => ({ ...h, nonce: 2n ** 32n }) })));
  run('height skips one', 'bad-height', () => s.expectRefuse('height + 1', 'bad-height', s.block([], { pre: (h) => ({ ...h, height: h.height + 1 }) })));
  run('wrong parent', 'bad-prev', () => s.expectRefuse('random prevId', 'bad-prev', s.block([], { pre: (h) => ({ ...h, prevId: s.rng.bytes(32) }) })));
  run('time at the median', 'time-too-old', () =>
    s.expectRefuse('timestamp = median time past', 'time-too-old', s.block([], { timestamp: medianTimePast(params, s.ref.headers()) })),
  );
  run('time too far ahead', 'time-too-new', () => {
    const parent = s.ref.headers().at(-1)!;
    const now = parent.timestamp + 10;
    const b = s.block([], { timestamp: now + params.futureTimeLimit + 1 });
    return s.expectRefuse('timestamp now + limit + 1', 'time-too-new', b, { now: BigInt(now) });
  });
  run('difficulty one too high', 'bad-difficulty', () => s.expectRefuse('difficulty + 1', 'bad-difficulty', s.block([], { pre: (h) => ({ ...h, difficulty: h.difficulty + 1n }) })));
  run('proof of work misses', 'bad-pow', () => {
    let b = s.block([], { grind: false });
    for (let n = 0n; ; n++) {
      const h = { ...b.header, nonce: n };
      if (!powMeetsTarget(powHashOfWorkHeader(params, workHeader(h)), h.difficulty)) {
        b = { header: h, txs: [] };
        break;
      }
    }
    return s.expectRefuse('nonce that misses the target', 'bad-pow', b);
  });

  // Body codes.
  run('wrong transaction root', 'bad-txroot', () => s.expectRefuse('random txRoot', 'bad-txroot', s.block([okTx()], { pre: (h) => ({ ...h, txRoot: s.rng.bytes(32) }) })));
  run('body over the limit', 'body-too-large', () => {
    // Type 3 transactions with junk signatures: the size rule fires before any signature is read.
    const txs: Tx[] = [];
    let size = 4;
    for (let i = 0; size <= params.maxBlockBodyBytes; i++) {
      const tx: Tx = {
        version: 1, type: 3, nonce: i, fromKeyHash: s.rng.bytes(32), fromBackupPubKey: s.rng.bytes(48), to: s.rng.bytes(32),
        amount: 1n, fee: 0n, memo: new Uint8Array(0), signature: new Uint8Array(16224),
      };
      txs.push(tx);
      size += 2 + 8 + 32 + 48 + 32 + 8 + 8 + 4 + 16224;
    }
    return s.expectRefuse(`${txs.length} transactions, ${size} body bytes`, 'body-too-large', s.block(txs));
  });
  run('too many releases', 'too-many-releases', () => {
    const d = s.draft();
    const txs: Tx[] = [];
    for (let i = 0; i <= params.maxReleasesPerBlock; i++) {
      txs.push({ ...(s.release(d, A.address, 1n, { add: false }) as Extract<Tx, { type: 1 }>), nonce: i, signature: new Uint8Array(3309) });
    }
    return s.expectRefuse(`${txs.length} releases`, 'too-many-releases', s.block(txs));
  });
  run('too many releases and the reserve as miner', 'too-many-releases', () => {
    // The body check runs before applyBlock, so too-many-releases beats miner-is-reserve.
    const d = s.draft();
    const txs: Tx[] = [];
    for (let i = 0; i <= params.maxReleasesPerBlock; i++) {
      txs.push({ ...(s.release(d, A.address, 1n, { add: false }) as Extract<Tx, { type: 1 }>), nonce: i, signature: new Uint8Array(3309) });
    }
    return s.expectRefuse(`${txs.length} releases, miner is the reserve`, 'too-many-releases', s.block(txs, { miner: reserveAddr }));
  });
  run('same transaction twice', 'duplicate-tx', () => {
    const tx = okTx();
    return s.expectRefuse('duplicate tx', 'duplicate-tx', s.block([tx, tx]));
  });

  // Ledger codes.
  run('reserve as miner', 'miner-is-reserve', () => s.expectRefuse('miner is the reserve', 'miner-is-reserve', s.block([okTx()], { miner: reserveAddr })));
  const second = (label: string, code: string, make: (d: Draft) => Tx) => {
    const d = s.draft();
    const first = s.pay(d, B, A.address, 5n * COIN, 1000n, utf8('first'));
    const bad = make(d);
    return s.expectRefuse(label, code, s.block([first, bad]), { txIndex: 1 });
  };
  run('type 3 in the everyday era', 'wrong-era', () =>
    second('type 3 before the switch', 'wrong-era', () => ({
      version: 1, type: 3, nonce: 0, fromKeyHash: everydayKeyHash(C.publicKey), fromBackupPubKey: C.backupPublicKey, to: A.address,
      amount: 1n, fee: 0n, memo: new Uint8Array(0), signature: new Uint8Array(16224),
    })),
  );
  run('damaged type 0 signature', 'bad-signature', () =>
    second('type 0 with a damaged signature', 'bad-signature', (d) => {
      const tx = s.pay(d, C, A.address, COIN, 1000n, new Uint8Array(0), { add: false, type: 0 });
      tx.signature = tx.signature.slice();
      tx.signature[100] ^= 1;
      return tx;
    }),
  );
  run('damaged type 2 signature', 'bad-signature', () =>
    second('type 2 with a damaged signature', 'bad-signature', (d) => {
      const tx = s.pay(d, A, B.address, COIN, 1000n, new Uint8Array(0), { add: false });
      tx.signature = tx.signature.slice();
      tx.signature[3000] ^= 0x80;
      return tx;
    }),
  );
  run('type 2 without a stored key', 'unknown-key', () =>
    second('type 2 from C', 'unknown-key', (d) => s.pay(d, C, A.address, COIN, 1000n, new Uint8Array(0), { add: false, type: 2 })),
  );
  run('nonce one too high', 'bad-nonce', () =>
    second('nonce + 1', 'bad-nonce', () => s.pay(s.draft(), A, B.address, COIN, 1000n, new Uint8Array(0), { add: false, nonce: s.ref.account(A.address).nonce + 1 })),
  );
  run('amount zero', 'zero-amount', () => second('amount 0', 'zero-amount', (d) => s.pay(d, A, B.address, 0n, 1000n, new Uint8Array(0), { add: false })));
  run('payment to the reserve', 'to-reserve', () => second('to the reserve', 'to-reserve', (d) => s.pay(d, A, reserveAddr, COIN, 1000n, new Uint8Array(0), { add: false })));
  run('release from a user', 'release-not-reserve', () =>
    second('type 1 from A', 'release-not-reserve', (d) => s.release(d, B.address, 10n, { add: false, key: A })),
  );
  run('release amount differs', 'bad-release-amount', () =>
    second('amount not tickets times paws', 'bad-release-amount', (d) => s.release(d, B.address, 10n, { add: false, amount: 501n })),
  );
  run('release of zero tickets', 'bad-release-amount', () =>
    second('zero tickets', 'bad-release-amount', (d) => s.release(d, B.address, 0n, { add: false, amount: 50n })),
  );
  run('type 0 from the reserve', 'reserve-transfer', () =>
    second('reserve sends a transfer', 'reserve-transfer', (d) => s.pay(d, s.reserve, B.address, COIN, 1000n, new Uint8Array(0), { add: false, type: 0 })),
  );
  run('burn used before', 'burn-reused', () => second('old burn id', 'burn-reused', (d) => s.release(d, B.address, 10n, { add: false, burnId: usedBurn })));
  run('burn used twice in one block', 'burn-reused', () => {
    const d = s.draft();
    const burnId = s.rng.bytes(64);
    const r1 = s.release(d, A.address, 10n, { burnId });
    const r2 = s.release(d, B.address, 20n, { burnId, add: false });
    return s.expectRefuse('same burn in one block', 'burn-reused', s.block([r1, r2]), { txIndex: 1 });
  });
  run('more than the balance', 'insufficient-balance', () =>
    second('amount over balance', 'insufficient-balance', (d) => s.pay(d, A, B.address, s.balance(d, A.address), 1n, new Uint8Array(0), { add: false })),
  );
  run('type 0 then type 2 in one block', 'insufficient-balance', () => {
    // A key stored by a type 0 earlier in the block serves a type 2 after it; the second fails on balance only.
    const D = testKey('refused-D');
    const d0 = s.draft();
    s.release(d0, D.address, 1000n);
    s.commit(d0);
    const d = s.draft();
    const t0 = s.pay(d, D, A.address, 100n, 0n);
    const t2 = s.pay(d, D, A.address, 10n ** 12n, 0n, new Uint8Array(0), { add: false });
    return s.expectRefuse('type 2 after type 0 of the same address', 'insufficient-balance', s.block([t0, t2]), { txIndex: 1 });
  });
  s.status();

  const seen = new Set(s.codes.keys());
  report.push(`codes triggered (${seen.size} of ${Object.keys(CODES).length}):`, `  ${[...seen].sort().join(', ')}`);
  const missing = Object.keys(CODES).filter((c) => !seen.has(c));
  report.push(`codes not triggered: ${missing.join(', ') || 'none'}`);
  void triggered;
  return Object.assign(s, { report });
}

export function chainBackup(): Stream {
  const params = variant(regtest, { backupSwitchHeight: 8 });
  const s = new Stream(params, 'backup');
  s.init();
  const users = Array.from({ length: 3 }, (_, i) => testKey(`backup-user-${i}`));
  // Everyday era: fund the users and store a key.
  for (let i = 0; i < 4; i++) {
    const d = s.draft();
    s.release(d, users[i % 3].address, 1_000_000n * 1000n);
    if (i >= 1) s.pay(d, users[(i + 1) % 3 === 0 ? 1 : 0], users[2].address, COIN, 1000n, utf8(`e${i}`));
    s.commit(d, { miner: users[i % 3].address });
  }
  // A type 3 and a type 4 before the switch: wrong-era. Junk signatures are enough, the era comes first.
  for (const type of [3, 4] as const) {
    const t: Tx =
      type === 3
        ? { version: 1, type: 3, nonce: s.ref.account(users[0].address).nonce, fromKeyHash: everydayKeyHash(users[0].publicKey), fromBackupPubKey: users[0].backupPublicKey, to: users[1].address, amount: 5n, fee: 0n, memo: new Uint8Array(0), signature: new Uint8Array(16224) }
        : { version: 1, type: 4, nonce: s.ref.account(s.reserve.address).nonce, fromKeyHash: everydayKeyHash(s.reserve.publicKey), fromBackupPubKey: s.reserve.backupPublicKey, to: users[1].address, amount: 500n, burnId: s.rng.bytes(64), burnTickets: 10n, signature: new Uint8Array(16224) };
    s.expectRefuse(`type ${type} before the switch`, 'wrong-era', s.block([t]), { txIndex: 0 });
    s.commit(s.draft());
  }
  while (s.ref.height + 1 < 8) s.commit(s.draft());
  s.status();
  // Backup era. Types 0, 1, 2 are refused there.
  {
    const d = s.draft();
    const t0 = s.pay(d, users[1], users[0].address, COIN, 0n, new Uint8Array(0), { add: false, type: 0 });
    s.expectRefuse('type 0 after the switch', 'wrong-era', s.block([t0]), { txIndex: 0 });
    const t2 = s.pay(d, users[0], users[1].address, COIN, 0n, new Uint8Array(0), { add: false, type: 2 });
    s.expectRefuse('type 2 after the switch', 'wrong-era', s.block([t2]), { txIndex: 0 });
    const t1 = s.release(d, users[0].address, 10n, { add: false, type: 1 });
    s.expectRefuse('type 1 after the switch', 'wrong-era', s.block([t1]), { txIndex: 0 });
  }
  let made = 0;
  for (let i = 0; made < 9; i++) {
    const d = s.draft();
    if (i % 3 === 0) {
      s.release(d, users[i % 3].address, 1000n);
      made++;
    }
    const from = users[(i + 1) % 3];
    s.pay(d, from, users[i % 3].address, COIN / 10n, 500n, utf8(`b${i}`));
    made++;
    s.commit(d, { miner: users[2].address });
    if (i === 2) {
      const a = s.undo();
      if (a.status !== STATUS.OK) throw new Error('undo failed');
      s.status();
      s.commit(d, { miner: users[1].address });
    }
  }
  {
    // A damaged backup signature.
    const d = s.draft();
    const t3 = s.pay(d, users[0], users[1].address, COIN / 10n, 0n, new Uint8Array(0), { add: false });
    t3.signature = t3.signature.slice();
    t3.signature[5000] ^= 4;
    s.expectRefuse('damaged backup signature', 'bad-signature', s.block([t3]), { txIndex: 0 });
    s.commit(s.draft());
  }
  s.status();
  return s;
}

export function chainSlowstart(blocks = 200): Stream {
  // Regtest, empty blocks only: the first steps of the slow start reward, (height + 1) / 20160 of the full reward.
  const s = new Stream(regtest, 'slowstart');
  s.init();
  const miners = Array.from({ length: 5 }, () => s.rng.bytes(32));
  for (let i = 0; i < blocks; i++) {
    s.commit(s.draft(), { miner: miners[i % 5] });
    if ((i + 1) % 20 === 0) s.status();
  }
  s.status();
  return s;
}

export function chainScrypt(blocks = 60): Stream {
  // Testnet settings with minDifficulty 1 and a first block of difficulty 16,
  // so grinding takes a few Scrypt hashes and a hash can miss the target.
  // Each APPLY carries the real Scrypt hash unless a case says otherwise.
  // The checker ignores the field and must compute Scrypt itself.
  const params = variant(getParams('testnet'), { magic: 'LMEOW-CHECK-SCRYPT', genesisDifficulty: 16n, minDifficulty: 1n });
  const s = new Stream(params, 'scrypt');
  s.init();
  const key = testKey('scrypt-user');
  // A good block sent with a given powHash that is not its own. The checker
  // ignores the field, so the block must be applied.
  const givenCase = (label: string, given: Bytes): void => {
    const b = s.block([], { dt: params.targetBlockTime });
    const real = powHashOfWorkHeader(params, workHeader(b.header));
    if (equal(real, given)) throw new Error(`${label}: the given hash is the real one`);
    const a = s.submit(b, { powHash: given });
    s.notes.push(`${a.status === STATUS.OK ? 'ok  ' : 'MISS'} good block with ${label} as powHash: wanted OK, got status ${a.status}`);
    if (a.status !== STATUS.OK) throw new Error(`${label}: the block was not applied`);
  };
  for (let i = 0; i < blocks; i++) {
    const d = s.draft();
    if (i % 6 === 0) s.release(d, key.address, 1000n + BigInt(i));
    if (i % 6 === 3) s.pay(d, key, s.rng.bytes(32), 100n, 10n, utf8(`s${i}`));
    const last = s.commit(d, { dt: params.targetBlockTime + s.rng.int(30) - 15 });
    if (i === 20) givenCase('32 bytes 0xff', new Uint8Array(32).fill(0xff));
    if (i === 25) givenCase('32 zero bytes', new Uint8Array(32));
    if (i === 30) {
      // The true hash of a different valid block: the block applied just before.
      givenCase('the true hash of the previous block', powHashOfWorkHeader(params, workHeader(last.header)));
    }
    if (i === 40) {
      // A nonce whose real hash is the smallest one above the target among 3000 tries.
      const b = s.block([], { dt: params.targetBlockTime, grind: false });
      const target = ((1n << 256n) - 1n) / b.header.difficulty;
      let best: { n: bigint; v: bigint } | null = null;
      for (let n = 0n; n < 3000n; n++) {
        const h = powHashOfWorkHeader(params, workHeader({ ...b.header, nonce: n }));
        let v = 0n;
        for (let j = 31; j >= 0; j--) v = (v << 8n) | BigInt(h[j]);
        if (v > target && (!best || v < best.v)) best = { n, v };
      }
      const blk = { header: { ...b.header, nonce: best!.n }, txs: [] };
      s.notes.push(`hash above the target by ${best!.v - target} (target ${target})`);
      s.expectRefuse('real hash just above the target', 'bad-pow', blk);
    }
  }
  s.status();
  return s;
}

// One INIT whose only fault is a shared setting with another value. The first
// block is made from the changed settings, so its extra fits them.
export function chainBadInit(change: Partial<Params>, seed: string): Stream {
  const params = variant(regtest, change);
  const s = new Stream(regtest, seed);
  const a = s.send(KIND.INIT, encodeInit(params));
  if (a.status !== STATUS.BAD) throw new Error(`${seed}: INIT was not BAD`);
  return s;
}

export function chainBad(): Stream {
  const s = new Stream(regtest, 'bad');
  const good = encodeInit(regtest);
  s.send(KIND.STATUS);
  s.send(KIND.PREPARE, s.rng.bytes(300));
  s.send(KIND.APPLY, s.rng.bytes(60));
  s.send(KIND.UNDO);
  const variantInit = (f: (b: Uint8Array) => Uint8Array) => s.send(KIND.INIT, f(good.slice()));
  const magicLen = good[0];
  const at = 1 + magicLen; // the pow byte
  const switchAt = at + 1 + 8 + 16 + 8 * 5 + 4 * 5 + 8;
  const headerAt = good.length - 172;
  variantInit((b) => b.slice(0, b.length - 1)); // one byte short
  variantInit((b) => {
    const c = new Uint8Array(b.length + 1);
    c.set(b);
    return c;
  }); // one byte too many
  variantInit((b) => ((b[at] = 2), b)); // pow 2
  variantInit((b) => ((b[switchAt + 1] = 5), b)); // no switch but a height
  variantInit((b) => ((b[switchAt] = 2), b)); // hasSwitch 2
  variantInit((b) => ((b[headerAt + 4] = 1), b)); // first block at height 1
  variantInit((b) => ((b[headerAt + 132 + 5] ^= 1), b)); // extra does not fit the settings
  variantInit((b) => ((b[at + 1 + 8 + 16 + 8 * 3 + 2] ^= 1), b)); // premine changed, so the extra does not fit
  variantInit((b) => (b.fill(0, at + 1 + 8 + 16 + 8, at + 1 + 8 + 16 + 16), b)); // halvingInterval 0
  variantInit((b) => ((b[0] = 0), b)); // empty magic, so every field after it is shifted
  s.send(KIND.INIT, new Uint8Array(0));
  // Varying settings out of range, each in an INIT whose first block fits it.
  for (const change of [
    { targetBlockTime: 0 },
    { targetBlockTime: 2 ** 32 },
    { futureTimeLimit: 2 ** 32 },
    { backupSwitchHeight: 0 },
    { maxReleasesPerBlock: 51 },
    { difficultyWindow: 60 },
  ] as Partial<Params>[]) {
    s.send(KIND.INIT, encodeInit(variant(regtest, change)));
  }
  // The INITs of the two chains that the fixed shared settings ruled out.
  s.send(KIND.INIT, encodeInit(variant(getParams('testnet'), { magic: 'LMEOW-CHECK-REWARD', genesisDifficulty: 1n, minDifficulty: 1n, halvingInterval: 5, slowStartBlocks: 12 })));
  s.send(KIND.INIT, encodeInit(variant(regtest, { magic: 'LMEOW-CHECK-OVERFLOW', premine: U64_MAX - 10n })));
  s.send(KIND.INIT, good);
  s.send(KIND.INIT, good);
  s.send(0, new Uint8Array(3));
  s.send(6);
  s.send(255, s.rng.bytes(10));
  s.send(KIND.UNDO, new Uint8Array(1));
  s.send(KIND.STATUS, new Uint8Array(2));
  s.send(KIND.APPLY, new Uint8Array(10));
  {
    const b = serializeBlock(s.block([]));
    s.send(KIND.APPLY, encodeApply(NOW_REPLAY, new Uint8Array(32), [], b).slice(0, 43)); // too short
    const p = encodeApply(NOW_REPLAY, new Uint8Array(32), [], b);
    new DataView(p.buffer).setUint32(40, p.length, true); // count beyond the payload
    s.send(KIND.APPLY, p);
    s.send(KIND.APPLY, encodeApply(NOW_REPLAY, new Uint8Array(32), [1], b)); // wrong count
    s.send(KIND.APPLY, encodeApply(NOW_REPLAY, new Uint8Array(32), [], new Uint8Array(0))); // no block at all: bad-block
    s.send(KIND.PREPARE, new Uint8Array(0));
    s.status();
    s.submit(s.ref.parse(b));
  }
  {
    const key = testKey('bad-user');
    const d = s.draft();
    s.release(d, key.address, 100n);
    const blk = s.block(d.txs);
    const bytes = serializeBlock(blk);
    s.send(KIND.APPLY, encodeApply(NOW_REPLAY, new Uint8Array(32), [2], bytes)); // answer byte 2
    s.send(KIND.APPLY, encodeApply(NOW_REPLAY, new Uint8Array(32), [1, 1], bytes)); // two answers for one tx
    s.submit(blk);
  }
  s.status();
  return s;
}

export function chainBadCut(): Stream {
  const s = new Stream(regtest, 'bad_cut');
  s.init();
  s.commit(s.draft());
  // A payload over 64 MiB: skipped and BAD. Its bytes are in the file.
  const big = new Uint8Array(5 + MAX_PAYLOAD + 1);
  big[0] = KIND.PREPARE;
  new DataView(big.buffer).setUint32(1, MAX_PAYLOAD + 1, true);
  s.sendRaw(big, STATUS.BAD);
  s.status();
  s.commit(s.draft());
  s.status();
  // The last request is cut short: its length says 1000 bytes and 10 follow. One BAD, then the end.
  const cut = new Uint8Array(5 + 10);
  cut[0] = KIND.APPLY;
  new DataView(cut.buffer).setUint32(1, 1000, true);
  s.sendRaw(cut, STATUS.BAD);
  return s;
}

export const CHAINS: Record<string, () => Stream> = {
  basic: () => chainBasic(),
  rewrites: chainRewrites,
  refused: chainRefused,
  backup: chainBackup,
  slowstart: () => chainSlowstart(),
  scrypt: () => chainScrypt(),
  bad: chainBad,
  bad_cut: chainBadCut,
  bad_init_halving: () => chainBadInit({ halvingInterval: 5 }, 'bad_init_halving'),
  bad_init_premine: () => chainBadInit({ premine: 5_000_000_000_000_000_001n }, 'bad_init_premine'),
  bad_init_memo: () => chainBadInit({ maxMemoBytes: 40 }, 'bad_init_memo'),
};

// Signatures inside: the answer bytes lie in both directions. Made only with
// sigsInside 'mldsa' or 'both'. Scheme 0 bytes are recomputed in both modes;
// scheme 1 bytes are trusted in 'mldsa' and recomputed in 'both'.
export function chainSigs(): Stream {
  const SWITCH = 30;
  const params = variant(regtest, { backupSwitchHeight: SWITCH });
  const s = new Stream(params, 'sigs');
  const mode = s.ref.sigsInside;
  if (mode === 'none') throw new Error('the sigs chain needs sigsInside mldsa or both');
  s.init();
  const [A, B, C, D, E] = ['A', 'B', 'C', 'D', 'E'].map((n) => testKey(`sigs-${n}`));
  const sink = s.rng.bytes(32);

  // Sends block b with the true answers changed by `send`, and checks the verdict.
  const lie = (label: string, b: Block, send: (t: number[]) => number[], want: string, txIndex?: number): boolean => {
    const truth = s.ref.trueAnswers(b);
    const given = send(truth.slice());
    const a = s.submit(b, { answers: given });
    const got = a.status === STATUS.OK ? 'OK' : a.status === STATUS.REFUSE ? codeName(a.payload[0]) : `status ${a.status}`;
    const idx = a.status === STATUS.REFUSE ? new DataView(a.payload.buffer, a.payload.byteOffset).getUint32(1, true) : -1;
    const ok = got === want && (txIndex === undefined || idx === txIndex);
    const where = a.status === STATUS.REFUSE ? ` at ${idx === 0xffffffff ? 'block' : idx}` : '';
    s.notes.push(`${ok ? 'ok  ' : 'MISS'} ${label}: sent ${given.join('')}, true ${truth.join('')}, wanted ${want}${txIndex !== undefined ? ` at ${txIndex}` : ''}, got ${got}${where}`);
    if (!ok) throw new Error(`sigs: ${label} gave ${got}${where}`);
    return a.status === STATUS.OK;
  };
  const set = (v: number, ...at: number[]) => (t: number[]) => {
    for (const i of at) t[i] = v;
    return t;
  };
  const truthful = (t: number[]) => t;
  // A trusted scheme 1 byte that lies: refused in 'mldsa', applied in 'both'. If refused, the
  // same block goes again with the true bytes, so the chain goes on in both modes.
  const backupLie = (label: string, b: Block, send: (t: number[]) => number[], at: number): void => {
    if (mode === 'both') {
      lie(`${label} (recomputed)`, b, send, 'OK');
    } else {
      lie(`${label} (byte trusted)`, b, send, 'bad-signature', at);
      lie(`${label}, again with the true bytes`, b, truthful, 'OK');
    }
  };
  const flip = (tx: Tx, at = 1234): Tx => {
    const signature = new Uint8Array(tx.signature);
    signature[at] ^= 8;
    return { ...tx, signature } as Tx;
  };

  // Everyday era. Fund everyone; truthful bytes.
  {
    const d = s.draft();
    for (const k of [A, B, C, E]) s.release(d, k.address, 1_000_000n);
    s.commit(d);
  }
  {
    const d = s.draft();
    s.pay(d, A, B.address, 1000n, 10n);
    lie('good type 0 sent with 0', s.block(d.txs), set(0, 0), 'OK');
  }
  {
    const d = s.draft();
    s.release(d, B.address, 500n);
    lie('good type 1 sent with 0', s.block(d.txs), set(0, 0), 'OK');
  }
  {
    const d = s.draft();
    s.pay(d, A, sink, 1000n, 10n, utf8('k'));
    lie('good type 2 sent with 0', s.block(d.txs), set(0, 0), 'OK');
  }
  {
    const d = s.draft();
    s.release(d, A.address, 7n);
    const bad = flip(s.pay(d, A, sink, 1000n, 10n, new Uint8Array(0), { add: false }));
    lie('flipped bit in a type 2 signature sent with 1', s.block([...d.txs, bad]), set(1, 1), 'bad-signature', 1);
  }
  {
    const d = s.draft();
    s.pay(d, A, sink, 1000n, 10n);
    const other = signTx(params, s.pay(d, C, sink, 1000n, 10n, new Uint8Array(0), { add: false }), B);
    lie('type 0 signed under another key sent with 1', s.block([...d.txs, other]), set(1, 0, 1), 'bad-signature', 1);
  }
  {
    const d = s.draft();
    const other = signTx(params, s.pay(d, A, sink, 1000n, 10n, new Uint8Array(0), { add: false }), B);
    lie('type 2 signed under another key sent with 1', s.block([other]), set(1, 0), 'bad-signature', 0);
  }
  {
    const d = s.draft();
    s.release(d, C.address, 9n);
    const changed = s.pay(d, A, sink, 1000n, 10n, new Uint8Array(0), { add: false });
    const moved = { ...changed, amount: changed.amount + 1n } as Tx;
    lie('message changed after signing sent with 1', s.block([...d.txs, moved]), set(1, 1), 'bad-signature', 1);
  }
  {
    const d = s.draft();
    s.pay(d, B, sink, 1000n, 10n);
    const unknown = s.pay(d, D, sink, 1000n, 10n, new Uint8Array(0), { add: false, type: 2 });
    lie('type 2 with an unknown key sent with 1', s.block([...d.txs, unknown]), set(1, 0, 1), 'unknown-key', 1);
  }
  s.status();
  // One block mixing the everyday cases, then the same block without the bad ones.
  {
    const d = s.draft();
    s.pay(d, E, sink, 1000n, 10n); // type 0, stores E's key
    s.pay(d, E, sink, 1000n, 10n); // type 2 against the key stored one step earlier
    s.pay(d, A, sink, 1000n, 10n); // type 2
    s.release(d, B.address, 11n); // type 1
    const good = [...d.txs];
    const other = signTx(params, s.pay(d, C, sink, 1000n, 10n, new Uint8Array(0), { add: false }), A);
    const unknown = s.pay(d, D, sink, 1000n, 10n, new Uint8Array(0), { add: false, type: 2 });
    lie('mixed block, bad signature at 4', s.block([...good, other, unknown]), (t) => [0, 0, 1, 0, 1, 1].map((v, i) => (i < t.length ? v : 0)), 'bad-signature', 4);
    lie('mixed block without the bad ones', s.block(good), set(0, 0, 1, 3), 'OK');
  }
  while (s.ref.height + 1 < SWITCH) s.commit(s.draft());
  s.status();

  // Backup era: scheme 1.
  {
    const d = s.draft();
    s.pay(d, A, sink, 1000n, 10n);
    lie('good type 3 sent with 1', s.block(d.txs), truthful, 'OK');
  }
  {
    const d = s.draft();
    s.pay(d, B, sink, 1000n, 10n);
    backupLie('good type 3 sent with 0', s.block(d.txs), set(0, 0), 0);
  }
  {
    const d = s.draft();
    s.release(d, C.address, 13n);
    backupLie('good type 4 sent with 0', s.block(d.txs), set(0, 0), 0);
  }
  {
    const d = s.draft();
    s.pay(d, A, sink, 1000n, 10n);
    const bad = flip(s.pay(d, B, sink, 1000n, 10n, new Uint8Array(0), { add: false }), 9000);
    if (mode === 'both') lie('flipped bit in a type 3 signature sent with 1 (recomputed)', s.block([...d.txs, bad]), set(1, 1), 'bad-signature', 1);
    else lie('flipped bit in a type 3 signature sent with 0 (byte trusted, true)', s.block([...d.txs, bad]), truthful, 'bad-signature', 1);
  }
  {
    // Mixed: a lying scheme 1 byte between two true ones.
    const d = s.draft();
    s.release(d, E.address, 17n);
    s.pay(d, A, sink, 1000n, 10n);
    s.pay(d, B, sink, 1000n, 10n);
    backupLie('mixed backup block, good type 3 sent with 0 at 1', s.block(d.txs), set(0, 1), 1);
  }
  s.commit(s.draft());
  s.status();
  return s;
}

export const SIG_CHAINS: Record<string, () => Stream> = { sigs: chainSigs };

// ---- merged mining and the guard (protocol 2) ----
// Every case is strict: a case that does not get its code stops the export.

export function auxNet(S: number, change: Partial<Params> = {}): Params {
  return variant(regtest, { auxSwitchHeight: S, ...change });
}

function strict(s: Stream, label: string, code: string, block: Block | null, o: { bytes?: Bytes; now?: bigint; txIndex?: number } = {}): void {
  // Raw bytes come without a block to read the clock from, so they are judged as in replay.
  if (!s.expectRefuse(label, code, block, { ...o, now: o.now ?? (block ? undefined : NOW_REPLAY) })) throw new Error(`${label}: ${s.notes[s.notes.length - 1]}`);
}

function accept(s: Stream, label: string, block: Block): Answer {
  const a = s.submit(block);
  const ok = a.status === STATUS.OK;
  s.notes.push(`${ok ? 'ok  ' : 'MISS'} ${label}: wanted OK, got ${ok ? 'OK' : a.status === STATUS.REFUSE ? codeName(a.payload[0]) : `status ${a.status}`}`);
  if (!ok) throw new Error(`${label}: ${s.notes[s.notes.length - 1]}`);
  return a;
}

// Trees of other sizes, other tree nonces and other parents, so proofs differ in shape.
export function auxShape(rng: Rng): AuxBuildOptions {
  return {
    treeHeight: rng.pick([0, 1, 2, 3, 5, 8]),
    treeNonce: rng.int(2 ** 31) * 2 + rng.int(2),
    coinbaseBranchLength: rng.pick([0, 1, 2, 4, 10]),
    parentVersion: rng.pick([0x2000_0000, 0x2000_0002, 0x0000_0002, 0x3fff_0000]),
    tag: hex(rng.bytes(4)),
  };
}

// The highest stamp among the headers the guard reads for the next block.
export function guardTop(params: Params, prev: BlockHeader[]): number {
  const n = Math.min(params.difficultyWindow, prev.length - 1);
  return Math.max(...prev.slice(prev.length - 1 - n).map((h) => h.timestamp));
}

const reportCodes = (s: Stream): string[] => {
  const seen = new Set(s.codes.keys());
  const all = Object.keys(ALL_CODES);
  return [`codes triggered (${seen.size} of ${all.length}):`, `  ${[...seen].sort().join(', ')}`, `codes not triggered: ${all.filter((c) => !seen.has(c)).join(', ') || 'none'}`];
};

// Across the switch height: version 1 blocks, then blocks mined alone and merge mined blocks with
// transactions, UNDO back below the switch and a new branch, one block off and on again, and the
// same block id with a second valid proof.
export function chainAuxSwitch(): Stream {
  const S = 10;
  const params = auxNet(S);
  const s = new Stream(params, 'aux_switch');
  s.init();
  const users = Array.from({ length: 4 }, (_, i) => testKey(`aux-user-${i}`));
  const busy = (): Draft => {
    const d = s.draft();
    if (s.ref.height < 3 || s.rng.int(2) === 0) s.release(d, s.rng.pick(users).address, BigInt(100 + s.rng.int(100)) * 1_000_000n);
    for (const u of users) {
      const bal = s.balance(d, u.address);
      if (bal > 1_000_000n && s.rng.int(3) === 0) s.pay(d, u, s.rng.bytes(32), bal / 5n, 2000n, memo(s.rng));
    }
    return d;
  };
  // Merge mined every other block from the switch height on, mined alone otherwise.
  const step = (merged: boolean): Block => s.commit(busy(), { miner: s.rng.pick(users).address, aux: merged ? auxShape(s.rng) : undefined });
  while (s.ref.height + 1 < S + 4) step(s.ref.height + 1 >= S && s.rng.int(2) === 0);
  s.status();
  // Back below the switch height, then a new branch across it.
  for (let i = 0; i < 6; i++) if (s.undo().status !== STATUS.OK) throw new Error('undo failed');
  s.status();
  while (s.ref.height + 1 < S + 14) step(s.ref.height + 1 >= S && (s.ref.height + 1) % 2 === 0);
  s.status();
  // The same merge mined block off and on, then with a second valid proof: the same id and D.
  const last = step(true);
  const first = s.status();
  s.undo();
  s.submit(last);
  const again = s.status();
  if (Buffer.compare(Buffer.from(first.payload), Buffer.from(again.payload)) !== 0) throw new Error('the same block gave another tip');
  s.undo();
  const other: Block = { header: last.header, txs: last.txs, auxpow: proofFor(params, last.header, { tag: 'a second proof', treeHeight: 4 }) };
  accept(s, 'the same block id with a second valid proof', other);
  const third = s.status();
  if (Buffer.compare(Buffer.from(first.payload), Buffer.from(third.payload)) !== 0) throw new Error('a second proof gave another tip or D');
  s.notes.push('ok   a second valid proof for one block id gives the same tip and D');
  for (let i = 0; i < 4; i++) step(i % 2 === 0);
  s.status();
  return s;
}

// Every refusal code of the rule, each as the first fault of its block, below the switch height,
// at it and above it, plus the attacks of docs/design/MERGED_MINING.md section 9.
export function chainAuxRefused(): Stream {
  const S = 8;
  const params = auxNet(S);
  const s = new Stream(params, 'aux_refused');
  s.init();
  const reserveAddr = founderKeys(params).reserveAddress;
  const A = testKey('aux-refused-A');
  const B = testKey('aux-refused-B');
  {
    const d = s.draft();
    s.release(d, A.address, 1_000_000n * 1000n);
    s.release(d, B.address, 1_000_000n * 1000n);
    s.commit(d);
  }
  {
    const d = s.draft();
    s.pay(d, A, B.address, 100n * COIN, 1000n); // stores A's key
    s.commit(d);
  }
  while (s.ref.height + 1 < S - 1) s.commit(s.draft());
  const rnd = (n: number) => s.rng.bytes(n);
  const okTx = () => s.pay(s.draft(), B, A.address, 5n * COIN, 1000n, utf8('ok'), { add: false });
  const bytesWith = (b: Block, proof: Bytes | null) => frameBytes(b.header, proof, b.txs);
  // Version, frame and body offsets of a block's bytes.
  const frameAt = 172;

  // ---- below the switch height (the next block is S - 1) ----
  strict(s, 'version 0x004D0001 below the switch', 'bad-version', s.block([], { pre: (h) => ({ ...h, version: soloVersion(params) }) }));
  strict(s, 'version 0x004D0101 with a valid proof below the switch', 'bad-version', s.block([], { aux: true }));
  strict(s, 'version 0x101 with a proof below the switch', 'bad-version', s.block([], { aux: true, pre: (h) => ({ ...h, version: 0x101 }) }));
  strict(s, 'version 0x100 with proof bytes that are no proof below the switch', 'bad-version', null, { bytes: bytesWith(s.block([], { grind: false, pre: (h) => ({ ...h, version: 0x100 }) }), rnd(200)) });
  strict(s, 'version 2 below the switch', 'bad-version', s.block([], { pre: (h) => ({ ...h, version: 2 }) }));
  strict(s, 'version 0x101 in the layout of launch day: no frame', 'bad-block', null, { bytes: bytesWith(s.block([], { grind: false, pre: (h) => ({ ...h, version: 0x101 }) }), null) });
  // The transaction count 1 reads as a frame of one byte, then the body is short.
  strict(s, 'version 0xffffffff in the layout of launch day, one transaction', 'trailing-bytes', null, { bytes: bytesWith(s.block([okTx()], { grind: false, pre: (h) => ({ ...h, version: 0xffff_ffff }) }), null) });
  s.commit(s.draft());
  s.status();

  // ---- at the switch height (the next block is S) ----
  strict(s, 'version 1 at the switch height', 'late-legacy-block', s.block([], { pre: (h) => ({ ...h, version: 1 }) }));
  strict(s, 'version 1 with a transaction at the switch height', 'late-legacy-block', s.block([okTx()], { pre: (h) => ({ ...h, version: 1 }) }));
  for (const v of [0x004d_0002, 0x004e_0001, 0x0001_0001, 0x2000_0001, 0x004d_0000, 0x0000_0002]) {
    strict(s, `version 0x${v.toString(16)} at the switch height`, 'bad-chain-id', s.block([], { pre: (h) => ({ ...h, version: v }) }));
  }
  for (const v of [0x004e_0101, 0x0000_0101, 0x004d_0103, 0x004d_0100, 0xffff_ffff]) {
    strict(s, `version 0x${v.toString(16)} with a proof at the switch height`, 'bad-chain-id', s.block([], { aux: true, pre: (h) => ({ ...h, version: v }) }));
  }
  strict(s, 'merge mined, timestamp 2^32', 'time-over-u32', null, { bytes: bytesWith(s.block([], { grind: false, timestamp: 2 ** 32, pre: (h) => ({ ...h, version: auxVersion(params) }) }), rnd(120)) });
  strict(s, 'merge mined, nonce 2^32', 'nonce-over-u32', s.block([], { aux: true, pre: (h) => ({ ...h, nonce: 2n ** 32n }) }));
  strict(s, 'merge mined, nonce 1', 'bad-nonce', s.block([], { aux: true, pre: (h) => ({ ...h, nonce: 1n }) }));
  strict(s, 'merge mined, nonce 2^32 - 1 and a bad proof', 'bad-nonce', null, { bytes: bytesWith(s.block([], { grind: false, pre: (h) => ({ ...h, version: auxVersion(params), nonce: 2n ** 32n - 1n }) }), rnd(90)) });
  // Header faults come before any fault of the proof.
  const junkProof = (pre: (h: BlockHeader) => BlockHeader, o: { timestamp?: number } = {}) =>
    bytesWith(s.block([], { grind: false, timestamp: o.timestamp, pre: (h) => pre({ ...h, version: auxVersion(params) }) }), rnd(150));
  strict(s, 'merge mined, height skips one, proof bytes that are no proof', 'bad-height', null, { bytes: junkProof((h) => ({ ...h, height: h.height + 1 })) });
  strict(s, 'merge mined, wrong parent, proof bytes that are no proof', 'bad-prev', null, { bytes: junkProof((h) => ({ ...h, prevId: rnd(32) })) });
  strict(s, 'merge mined, time at the median, proof bytes that are no proof', 'time-too-old', null, { bytes: junkProof((h) => h, { timestamp: medianTimePast(params, s.ref.headers()) }) });
  {
    const parent = s.ref.headers().at(-1)!;
    const now = parent.timestamp + 10;
    strict(s, 'merge mined, time too far ahead', 'time-too-new', s.block([], { aux: true, timestamp: now + params.futureTimeLimit + 1 }), { now: BigInt(now) });
  }
  strict(s, 'merge mined, difficulty one too high, proof bytes that are no proof', 'bad-difficulty', null, { bytes: junkProof((h) => ({ ...h, difficulty: h.difficulty + 1n })) });
  strict(s, 'merge mined, difficulty one too low, with a proof that meets it', 'bad-difficulty', s.block([], { aux: true, pre: (h) => ({ ...h, difficulty: h.difficulty - 1n }) }));
  // The frame.
  {
    const b = s.block([], { aux: true });
    const good = serializeBlock(b);
    const n = b.auxpow!.length;
    const view = (x: Uint8Array) => new DataView(x.buffer, x.byteOffset, x.byteLength);
    const zero = good.slice();
    view(zero).setUint32(frameAt, 0, true);
    strict(s, 'frame length 0', 'bad-block', null, { bytes: zero });
    const big = good.slice();
    view(big).setUint32(frameAt, MAX_AUXPOW_BYTES + 1, true);
    strict(s, `frame length ${MAX_AUXPOW_BYTES + 1}`, 'bad-block', null, { bytes: big });
    const past = good.slice();
    view(past).setUint32(frameAt, good.length - frameAt - 4 - 3, true);
    strict(s, 'a frame that leaves no room for the transaction count', 'bad-block', null, { bytes: past });
    const count = good.slice();
    view(count).setUint32(frameAt + 4 + n, 3, true);
    strict(s, 'transaction count 3 after the proof', 'bad-block', null, { bytes: count });
    const longer = new Uint8Array(good.length + 1);
    longer.set(good);
    strict(s, 'one byte after the body of a merge mined block', 'trailing-bytes', null, { bytes: longer });
    const withTx = serializeBlock(s.block([okTx()], { aux: true }));
    strict(s, 'a merge mined block cut inside its transaction', 'bad-encoding', null, { bytes: withTx.slice(0, withTx.length - 7) });
    const shortProof = bytesWith(b, b.auxpow!.slice(0, n - 1));
    strict(s, 'the proof one byte short, the frame fits it', 'bad-auxpow', null, { bytes: shortProof });
    const padded = new Uint8Array(n + 1);
    padded.set(b.auxpow!);
    strict(s, 'one byte after the proof, the frame fits it', 'bad-auxpow', null, { bytes: bytesWith(b, padded) });
  }
  // The proof (section 9).
  {
    const b = s.block([], { aux: true });
    const twin = s.block([], { aux: true });
    strict(s, 'the valid proof of another block id', 'bad-auxpow', null, { bytes: bytesWith(b, twin.auxpow!) });
    const a = parseAuxPow(b.auxpow!);
    const t = parseAuxPow(twin.auxpow!);
    // The parent header of another valid proof, with this block's own coinbase and branches.
    const swapped = b.auxpow!.slice();
    swapped.set(t.parentHeader, swapped.length - 80);
    strict(s, 'the parent header of another valid proof', 'bad-auxpow', null, { bytes: bytesWith(b, swapped) });
    strict(s, 'a proof built for chain id 98', 'bad-auxpow', { ...b, auxpow: proofFor(params, b.header, { chainId: 98 }) });
    strict(s, 'a parent with our chain id 77', 'bad-auxpow', { ...b, auxpow: proofFor(params, b.header, { parentVersion: (77 << 16) | 2 }) });
    strict(s, 'proof bytes that are no proof', 'bad-auxpow', null, { bytes: bytesWith(b, rnd(300)) });
    // nIndex sits after the coinbase, hashBlock and the coinbase branch.
    const idxAt = a.coinbase.length + 32 + 1 + 32 * a.coinbaseBranch.length;
    const notGen = b.auxpow!.slice();
    new DataView(notGen.buffer).setUint32(idxAt, 1, true);
    strict(s, 'nIndex 1: not a generate', 'bad-auxpow', null, { bytes: bytesWith(b, notGen) });
    const branch = b.auxpow!.slice();
    branch[idxAt + 4 + 1 + 5] ^= 1;
    strict(s, 'one bit of the chain branch', 'bad-auxpow', null, { bytes: bytesWith(b, branch) });
    const root = b.auxpow!.slice();
    root[root.length - 80 + 40] ^= 1;
    strict(s, 'one bit of the parent merkle root', 'bad-auxpow', null, { bytes: bytesWith(b, root) });
    const mark = (r: Bytes) => Uint8Array.of(0xfa, 0xbe, 0x6d, 0x6d, ...r);
    const tail = (size: number, nonce: number) => new Writer().u32(size).u32(nonce).finish();
    strict(s, 'the mark twice in the coinbase', 'bad-auxpow', { ...b, auxpow: craftProof(params, b.header, { script: (r, size, nonce) => Uint8Array.of(...mark(r), ...tail(size, nonce), ...mark(r)) }) });
    strict(s, 'no mark, the root at byte 1 as in Dogecoin initAuxPow', 'bad-auxpow', { ...b, auxpow: craftProof(params, b.header, { script: (r, size, nonce) => Uint8Array.of(0x01, ...r, ...tail(size, nonce)) }) });
    strict(s, 'the mark two bytes before the root', 'bad-auxpow', { ...b, auxpow: craftProof(params, b.header, { script: (r, size, nonce) => Uint8Array.of(0xfa, 0xbe, 0x6d, 0x6d, 0, 0, ...r, ...tail(size, nonce)) }) });
    strict(s, 'the tree size does not fit the branch', 'bad-auxpow', { ...b, auxpow: craftProof(params, b.header, { script: (r, _size, nonce) => Uint8Array.of(...mark(r), ...tail(8, nonce)) }) });
    strict(s, 'only 7 bytes after the root', 'bad-auxpow', { ...b, auxpow: craftProof(params, b.header, { script: (r, size) => Uint8Array.of(...mark(r), ...tail(size, 0).slice(0, 7)) }) });
    strict(s, 'the chain index is not the expected slot', 'bad-auxpow', { ...b, auxpow: craftProof(params, b.header, { treeHeight: 3, chainIndex: (expectedIndex(7, params.auxChainId, 3) + 1) % 8 }) });
    strict(s, 'parent coinbase input 0 spends a real output', 'bad-auxpow', { ...b, auxpow: craftProof(params, b.header, { prevout: Uint8Array.of(...rnd(32), 0, 0, 0, 0) }) });
    strict(s, 'parent coinbase in the witness form', 'bad-auxpow', { ...b, auxpow: craftProof(params, b.header, { witness: true }) });
    strict(s, 'a chain branch of 31 hashes', 'bad-auxpow', { ...b, auxpow: craftProof(params, b.header, { treeHeight: 31 }) });
    accept(s, 'a hand made proof with the mark, as a pool writes it', { ...b, auxpow: craftProof(params, b.header) });
    s.undo();
    strict(s, 'a parent header that misses the target', 'bad-pow', { ...b, auxpow: proofFor(params, b.header, { weak: true }) });
    // A proof fault never condemns the id: the same block with a good proof is applied.
    accept(s, 'the same block id after bad-auxpow and bad-pow, now with a good proof', b);
  }
  strict(s, 'mined alone above the switch height, work that misses the target', 'bad-pow', (() => {
    const b = s.block([], { grind: false });
    for (let n = 0n; ; n++) {
      const h = { ...b.header, nonce: n };
      if (!powMeetsTarget(powHashOfWorkHeader(params, workHeader(h)), h.difficulty)) return { header: h, txs: [] };
    }
  })());
  // Body and ledger rules on merge mined blocks.
  strict(s, 'merge mined, wrong transaction root', 'bad-txroot', s.block([okTx()], { aux: true, pre: (h) => ({ ...h, txRoot: rnd(32) }) }));
  {
    const tx = okTx();
    strict(s, 'merge mined, the same transaction twice', 'duplicate-tx', s.block([tx, tx], { aux: true }));
  }
  strict(s, 'merge mined, the reserve as miner', 'miner-is-reserve', s.block([okTx()], { aux: true, miner: reserveAddr }));
  {
    const d = s.draft();
    const first = s.pay(d, B, A.address, 5n * COIN, 1000n, utf8('first'));
    const bad = s.pay(d, A, B.address, COIN, 1000n, new Uint8Array(0), { add: false });
    bad.signature = bad.signature.slice();
    bad.signature[77] ^= 1;
    strict(s, 'merge mined, a damaged signature at transaction 1', 'bad-signature', s.block([first, bad], { aux: true }), { txIndex: 1 });
  }
  {
    const d = s.draft();
    s.pay(d, B, A.address, 5n * COIN, 1000n, utf8('aux pay'));
    s.commit(d, { aux: true });
  }
  s.commit(s.draft());
  s.status();
  // An UNDO back below the switch height, and the codes of both sides again on the way up.
  while (s.ref.height >= S - 1) s.undo();
  strict(s, 'after UNDO below the switch: version 0x004D0001', 'bad-version', s.block([], { pre: (h) => ({ ...h, version: soloVersion(params) }) }));
  s.commit(s.draft());
  strict(s, 'after UNDO at the switch: version 1', 'late-legacy-block', s.block([], { pre: (h) => ({ ...h, version: 1 }) }));
  s.commit(s.draft(), { aux: true });
  s.status();
  return Object.assign(s, { report: reportCodes(s) });
}

// The guard: blocks stamped one second before, at and one second after a halving border, with the
// right difficulty and with the one of the other side, mined alone and merge mined. Below the
// switch height a long silence changes nothing.
export function chainAuxGuard(): Stream {
  const S = 6;
  const params = auxNet(S);
  const T = params.targetBlockTime;
  const s = new Stream(params, 'aux_guard');
  s.init();
  // Blocks one target time apart keep the difficulty where it is, so the halvings stay above the minimum.
  while (s.ref.height + 1 < S - 1) s.commit(s.draft(), { dt: T });
  const need = (ts: number) => requiredDifficulty(params, s.ref.headers(), s.ref.height + 1, ts);
  {
    // Height S - 1: a 40 T silence. The cut value is what the guard would give at the switch height.
    const ts = guardTop(params, s.ref.headers()) + 40 * T;
    const cut = requiredDifficulty(auxNet(1), s.ref.headers(), s.ref.height + 1, ts);
    if (cut === need(ts)) throw new Error('the guard test needs a cut value that differs');
    strict(s, 'below the switch, a 40 T silence with the cut difficulty', 'bad-difficulty', s.block([], { timestamp: ts, pre: (h) => ({ ...h, difficulty: cut }) }));
    accept(s, 'below the switch, a 40 T silence with the base difficulty', s.block([], { timestamp: ts }));
  }
  for (let i = 0; i < 4; i++) s.commit(s.draft(), { dt: T, aux: i % 2 === 1 ? true : undefined });
  s.status();
  const at = (ts: number, d: bigint, aux: boolean) => s.block([], { timestamp: ts, aux: aux ? true : undefined, pre: (h) => ({ ...h, difficulty: d }) });
  const borders: [number, string][] = [
    [16 * T, 'the first halving'],
    [22 * T, 'the second halving'],
    [28 * T, 'the third halving'],
    [34 * T, 'the fourth halving'],
  ];
  for (const aux of [false, true]) {
    const kind = aux ? 'merge mined' : 'mined alone';
    for (const [gap, name] of borders) {
      const top = guardTop(params, s.ref.headers());
      for (const off of [-1, 0, 1]) {
        const ts = top + gap + off;
        const want = need(ts);
        // The difficulty of the other side of the border.
        const other = off < 0 ? need(top + gap) : need(top + gap - 1);
        const label = `${kind}, stamped ${off < 0 ? 'one second before' : off > 0 ? 'one second after' : 'at'} ${name}`;
        if (other === want) throw new Error(`${label}: both sides give ${want}`);
        strict(s, `${label}, with the difficulty of the other side`, 'bad-difficulty', at(ts, other, aux));
        accept(s, `${label}, with its own difficulty ${want}`, at(ts, want, aux));
        s.undo();
      }
    }
    {
      const ts = guardTop(params, s.ref.headers()) + 2 ** 31;
      if (need(ts) !== params.minDifficulty) throw new Error('a silence of 2^31 s must give the minimum');
      strict(s, `${kind}, 2^31 s of silence, the minimum plus one`, 'bad-difficulty', at(ts, params.minDifficulty + 1n, aux));
      accept(s, `${kind}, 2^31 s of silence, the minimum`, at(ts, params.minDifficulty, aux));
      s.undo();
    }
  }
  // A cut block that stays, and the blocks after it: the next block is judged from its stamp.
  {
    const ts = guardTop(params, s.ref.headers()) + 30 * T;
    accept(s, 'a cut block that stays', at(ts, need(ts), true));
    for (let i = 0; i < 5; i++) s.commit(s.draft(), { dt: T, aux: i % 2 === 0 ? true : undefined });
  }
  // The top is the highest stamp in the window, not the parent's.
  {
    const parent = s.ref.headers().at(-1)!;
    s.commit(s.draft(), { timestamp: parent.timestamp + params.futureTimeLimit, aux: true });
    const high = s.ref.headers().at(-1)!.timestamp;
    s.commit(s.draft(), { timestamp: high - 1 });
    const top = guardTop(params, s.ref.headers());
    if (top !== high) throw new Error('the top must be the higher stamp');
    // One second before the border of the top, and already past the border of the parent's stamp.
    const ts = top + 16 * T - 1;
    strict(s, 'one second before the border of the top, the cut difficulty', 'bad-difficulty', at(ts, need(ts + 1), false));
    accept(s, 'one second before the border of the top, the uncut difficulty', at(ts, need(ts), false));
  }
  s.commit(s.draft(), { dt: T, aux: true });
  s.status();
  return s;
}

// Scrypt: blocks of both kinds on a testnet copy, a weak parent, a weak block mined alone, a
// powHash field that is not the block's, and one guard border.
export function chainAuxScrypt(): Stream {
  const S = 4;
  const params = variant(getParams('testnet'), { magic: 'LMEOW-CHECK-AUX-SCRYPT', genesisDifficulty: 16n, minDifficulty: 1n, auxSwitchHeight: S });
  const T = params.targetBlockTime;
  const s = new Stream(params, 'aux_scrypt');
  s.init();
  const key = testKey('aux-scrypt-user');
  for (let i = 0; i < 24; i++) {
    const d = s.draft();
    if (i % 5 === 0) s.release(d, key.address, 1000n + BigInt(i));
    if (i % 5 === 3) s.pay(d, key, s.rng.bytes(32), 100n, 10n, utf8(`a${i}`));
    const merged = s.ref.height + 1 >= S && i % 2 === 1;
    s.commit(d, { dt: T + s.rng.int(30) - 15, aux: merged ? auxShape(s.rng) : undefined });
    if (i === 10) {
      const b = s.block([], { dt: T, aux: true });
      const a = s.submit(b, { powHash: new Uint8Array(32).fill(0xff) });
      s.notes.push(`${a.status === STATUS.OK ? 'ok  ' : 'MISS'} merge mined block with 32 bytes 0xff as powHash: wanted OK`);
      if (a.status !== STATUS.OK) throw new Error('the powHash field must be ignored');
    }
    if (i === 14) strict(s, 'scrypt, a parent header that misses the target', 'bad-pow', s.block([], { dt: T, aux: { weak: true } }));
    if (i === 16) {
      const b = s.block([], { dt: T, grind: false });
      let blk: Block | null = null;
      for (let n = 0n; !blk; n++) {
        const h = { ...b.header, nonce: n };
        if (!powMeetsTarget(powHashOfWorkHeader(params, workHeader(h)), h.difficulty)) blk = { header: h, txs: [] };
      }
      strict(s, 'scrypt, mined alone, work that misses the target', 'bad-pow', blk);
    }
  }
  {
    const top = guardTop(params, s.ref.headers());
    const ts = top + 16 * T;
    const need = (t: number) => requiredDifficulty(params, s.ref.headers(), s.ref.height + 1, t);
    strict(s, 'scrypt, at the first halving with the uncut difficulty', 'bad-difficulty', s.block([], { timestamp: ts, aux: true, pre: (h) => ({ ...h, difficulty: need(ts - 1) }) }));
    accept(s, 'scrypt, at the first halving with the cut difficulty', s.block([], { timestamp: ts, aux: true, pre: (h) => ({ ...h, difficulty: need(ts) }) }));
  }
  s.commit(s.draft());
  s.status();
  return s;
}

// HELLO and the INIT of protocol 2, each malformed once, then the good INIT.
export function chainAuxBadInit(): Stream {
  const params = auxNet(3);
  const s = new Stream(params, 'aux_bad_init');
  const good = encodeInit(params);
  // The two protocol 2 fields: u64 auxSwitchHeight, u32 auxChainId.
  const tail = good.length - 12;
  const changed = (f: (v: DataView) => void): Uint8Array => {
    const b = good.slice();
    f(new DataView(b.buffer, b.byteOffset, b.byteLength));
    return b;
  };
  const want = (label: string, a: Answer, status: number) => {
    s.notes.push(`${a.status === status ? 'ok  ' : 'MISS'} ${label}: wanted status ${status}, got ${a.status}`);
    if (a.status !== status) throw new Error(`${label}: status ${a.status}`);
  };
  want('HELLO with a payload', s.send(KIND.HELLO, new Uint8Array(1)), STATUS.BAD);
  want('STATUS before INIT', s.send(KIND.STATUS), STATUS.BAD);
  want('PREPARE before INIT', s.send(KIND.PREPARE, s.rng.bytes(300)), STATUS.BAD);
  want('HELLO before INIT', s.send(KIND.HELLO), STATUS.OK);
  want('switch height 0', s.send(KIND.INIT, changed((v) => v.setBigUint64(tail, 0n, true))), STATUS.BAD);
  want('switch height 2^53', s.send(KIND.INIT, changed((v) => v.setBigUint64(tail, 2n ** 53n, true))), STATUS.BAD);
  want('switch height 2^64 - 1', s.send(KIND.INIT, changed((v) => v.setBigUint64(tail, 2n ** 64n - 1n, true))), STATUS.BAD);
  for (const id of [0, 78, 98, 77 + 65536]) want(`chain id ${id}`, s.send(KIND.INIT, changed((v) => v.setUint32(tail + 8, id, true))), STATUS.BAD);
  want('INIT one byte short', s.send(KIND.INIT, good.slice(0, good.length - 1)), STATUS.BAD);
  want('INIT without the chain id', s.send(KIND.INIT, good.slice(0, good.length - 4)), STATUS.BAD);
  {
    const c = new Uint8Array(good.length + 1);
    c.set(good);
    want('INIT one byte too long', s.send(KIND.INIT, c), STATUS.BAD);
  }
  want('HELLO again before INIT', s.send(KIND.HELLO), STATUS.OK);
  want('the good INIT', s.send(KIND.INIT, good), STATUS.OK);
  want('HELLO after INIT', s.send(KIND.HELLO), STATUS.BAD);
  want('a second INIT', s.send(KIND.INIT, good), STATUS.BAD);
  s.status();
  s.commit(s.draft());
  s.commit(s.draft());
  s.commit(s.draft(), { aux: true });
  s.status();
  return s;
}

export const AUX_CHAINS: Record<string, () => Stream> = {
  aux_switch: chainAuxSwitch,
  aux_refused: chainAuxRefused,
  aux_guard: chainAuxGuard,
  aux_scrypt: chainAuxScrypt,
  aux_bad_init: chainAuxBadInit,
};

const UNREACHABLE: Record<string, string> = {
  'memo-too-long': 'maxMemoBytes is fixed at 80, the same limit the parser applies, so a longer memo is always bad-encoding first',
  'bad-tx-field': 'given only by serializeTx on a malformed in memory object; parseBlock never builds one',
  'bad-tx-size': 'checkTxShape length rules; parseBlock reads every field at its fixed length, so a parsed block always passes',
  'amount-overflow': 'amount is read as a u64, so it never exceeds 2^64 - 1',
  'bad-fee': 'fee is read as a u64, so it is never negative or above 2^64 - 1',
};

export function unreachableNote(): string[] {
  return ['codes no block bytes can trigger:', ...Object.entries(UNREACHABLE).map(([k, v]) => `  ${k}: ${v}`)];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const at = args.indexOf('--sigs');
  if (at >= 0) {
    const mode = args[at + 1];
    if (mode !== 'none' && mode !== 'mldsa' && mode !== 'both') throw new Error(`--sigs takes none, mldsa or both, not ${mode}`);
    setSigsInside(mode);
    args.splice(at, 2);
  }
  const pq = args.indexOf('--pairs');
  const pairs = pq >= 0;
  if (pairs) args.splice(pq, 1);
  const ax = args.indexOf('--aux');
  const aux = ax >= 0;
  if (aux) args.splice(ax, 1);
  const fz = args.indexOf('--fuzz');
  if (fz >= 0) {
    // Random chains: --fuzz <seed> <count>. The generator lives in fuzz.ts.
    const seed = args[fz + 1];
    const count = Number(args[fz + 2]);
    if (!seed || !Number.isSafeInteger(count) || count < 1) throw new Error('--fuzz takes a seed and a count');
    args.splice(fz, 3);
    const { fuzzRun } = await import('./fuzz.ts');
    const { findings } = fuzzRun(args[0], seed, count, sigsMode, console.log, pairs, aux);
    console.log(`fuzz done, findings: ${findings.length}`);
    return;
  }
  const [out, ...names] = args;
  if (!out) {
    console.error('usage: node src/checker/export.ts <outdir> [--sigs none|mldsa|both] [chain ...]');
    process.exit(2);
  }
  // The sigs chain lies in its answer bytes, so it exists only for a mode that recomputes them.
  // --aux: the protocol 2 chains only. Without it the chains of launch day, unchanged.
  const all: Record<string, () => Stream> = aux ? AUX_CHAINS : sigsMode === 'none' ? CHAINS : { ...CHAINS, ...SIG_CHAINS };
  for (const name of names.length ? names : Object.keys(all)) {
    const make = all[name];
    if (!make) throw new Error(`unknown chain ${name}`);
    const t0 = Date.now();
    const s = make() as Stream & { report?: string[] };
    const extra = [...(s.report ?? [])];
    if (name === 'refused') extra.push(...unreachableNote());
    // A fresh reference reads requests.bin as the program will and must give expected.bin.
    const again = runStream(new Reference(s.params, { sigsInside: s.ref.sigsInside }), s.requestBytes());
    if (Buffer.compare(Buffer.from(again), Buffer.from(s.answerBytes())) !== 0) throw new Error(`${name}: a fresh replay gives other answers`);
    extra.push('replayed by a fresh reference from requests.bin alone: same answers');
    s.write(join(out, name), extra);
    console.log(`${name}: done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop()!)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
