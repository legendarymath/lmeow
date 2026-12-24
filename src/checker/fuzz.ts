// Random test chains for lmeow-check. A seeded generator: the same seed gives the same bytes.
// Every answer comes from the Reference, and every chain is replayed by a fresh Reference.
// Run through export.ts: node src/checker/export.ts <outdir> --fuzz <seed> <count> [--sigs none|mldsa|both] [--aux]
// --aux: chains with a merged mining switch height (protocol 2). Without it no draw changes, so
// old seeds give the same bytes as before.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Block, BlockHeader, Bytes, Params, Tx, WalletKey } from '../core/index.ts';
import {
  MAX_AUXPOW_BYTES,
  auxEraAt,
  auxVersion,
  backupEraAt,
  backupKeyHash,
  everydayKeyHash,
  founderKeys,
  getParams,
  medianTimePast,
  merkleRoot,
  minFeeForTx,
  powHashOfWorkHeader,
  powMeetsTarget,
  requiredDifficulty,
  serializeBlock,
  serializeHeader,
  soloVersion,
  toHex,
  txId,
  txSignatureBytes,
  workHeader,
} from '../core/index.ts';
import type { Draft } from './export.ts';
import { Rng, Stream, auxShape, grind, guardTop, regtest, setSigsInside, testKey, variant } from './export.ts';
import { ALL_CODES, CODES, KIND, STATUS, codeName, encodeApply } from './protocol.ts';
import { frameBytes, proofFor } from './testkit.ts';
import type { Answer, SigsInside } from './reference.ts';
import { Reference, runStream } from './reference.ts';

// Codes no block bytes can reach under the fixed settings (see export.ts, UNREACHABLE).
export const UNREACHABLE_CODES = ['memo-too-long', 'bad-tx-field', 'bad-tx-size', 'amount-overflow', 'bad-fee'];
export const REACHABLE_CODES = Object.keys(CODES).filter((c) => !UNREACHABLE_CODES.includes(c));
export const REACHABLE_AUX_CODES = Object.keys(ALL_CODES).filter((c) => !UNREACHABLE_CODES.includes(c));

const WALLETS = 20;
const MAX_REQUESTS = 200;
const BACKUP_SIGN_BUDGET = 4;
const hex = (b: Bytes) => Buffer.from(b).toString('hex');

// Weights for the steps and for the rule a broken block breaks.
const STEP_WEIGHTS: [string, number][] = [
  ['block', 40],
  ['empty', 8],
  ['break', 24],
  ['undo', 5],
  ['status', 4],
  ['prepare-only', 3],
  ['malformed', 5],
  ['twice', 3],
];
export const BREAK_WEIGHTS: Record<string, number> = {
  'bad-block': 3,
  'bad-encoding': 4,
  'trailing-bytes': 3,
  'bad-tx-version': 3,
  'bad-tx-type': 3,
  'bad-version': 3,
  'time-over-u32': 3,
  'nonce-over-u32': 3,
  'bad-height': 3,
  'bad-prev': 3,
  'time-too-old': 3,
  'time-too-new': 3,
  'bad-difficulty': 3,
  'bad-pow': 3,
  'bad-txroot': 3,
  'body-too-large': 0.1,
  'too-many-releases': 0.4,
  'duplicate-tx': 3,
  'bad-nonce': 4,
  'zero-amount': 3,
  'to-reserve': 3,
  'release-not-reserve': 3,
  'bad-release-amount': 3,
  'reserve-transfer': 3,
  'wrong-era': 3,
  'bad-signature': 4,
  'unknown-key': 3,
  'burn-reused': 3,
  'insufficient-balance': 4,
  'miner-is-reserve': 3,
};

// The rule pair family (--pairs): broken blocks whose bad transaction breaks two transaction rules at once,
// plus sometimes a wrong nonce and an amount above any balance. The node refuses with the code of the first
// rule in its order (rattle/ledger5/RULES.md). Off by default: then no draw changes and old seeds give the same bytes.
const pairsHit = new Map<string, number>();
// With a switch height: the usual steps, plus valid blocks after a silence long enough for the guard.
const AUX_STEP_WEIGHTS: [string, number][] = [...STEP_WEIGHTS, ['guard', 4]];
// The usual rules plus the rules of protocol 2. Keys name the breaker, Broken.code the code.
export const AUX_BREAK_WEIGHTS: Record<string, number> = {
  ...BREAK_WEIGHTS,
  'late-legacy-block': 3,
  'bad-chain-id': 3,
  'bad-nonce-header': 3,
  'bad-auxpow': 5,
  'bad-pow-aux': 3,
  'bad-difficulty-guard': 3,
  'bad-block-frame': 3,
};
const PAIR_STEP_WEIGHTS: [string, number][] = [
  ['block', 30],
  ['empty', 5],
  ['break', 60],
  ['undo', 3],
  ['status', 2],
];

function weighted<T extends string>(rng: Rng, list: [T, number][]): T {
  const total = list.reduce((a, [, w]) => a + w, 0);
  // Fine grained draw so that small weights still count.
  let x = (rng.int(1_000_000) / 1_000_000) * total;
  for (const [k, w] of list) {
    if (x < w) return k;
    x -= w;
  }
  return list[list.length - 1][0];
}

interface Broken {
  block?: Block;
  bytes?: Bytes;
  now?: bigint;
  prepare?: boolean;
  code: string;
  index?: number;
}

export interface FuzzChain {
  stream: Stream;
  network: string;
  lines: string[];
}

// One random chain. n is the chain's number inside the run.
export function fuzzChain(seed: string, n: number, pairs = false, aux = false): FuzzChain {
  const pre = new Rng(`${aux ? 'fuzz-aux' : 'fuzz'}-${seed}-${n}-network`);
  const r = pre.int(100);
  let params: Params;
  let network: string;
  if (aux) {
    const S = 1 + pre.int(30);
    if (r < 8) {
      params = variant(getParams('testnet'), { magic: 'LMEOW-FUZZ-AUX-SCRYPT', genesisDifficulty: 16n, minDifficulty: 1n, auxSwitchHeight: S });
      network = `testnet magic, Scrypt, merged mining from height ${S}`;
    } else if (r < 20) {
      const sw = 6 + pre.int(30);
      params = variant(regtest, { backupSwitchHeight: sw, auxSwitchHeight: S });
      network = `regtest, backup era from height ${sw}, merged mining from height ${S}`;
    } else {
      params = variant(regtest, { auxSwitchHeight: S });
      network = `regtest, merged mining from height ${S}`;
    }
  } else if (r < 5) {
    params = variant(getParams('testnet'), { magic: 'LMEOW-FUZZ-SCRYPT', genesisDifficulty: 16n, minDifficulty: 1n });
    network = 'testnet magic, Scrypt';
  } else if (r < 15) {
    const sw = 6 + pre.int(30);
    params = variant(regtest, { backupSwitchHeight: sw });
    network = `regtest, backup era from height ${sw}`;
  } else {
    params = regtest;
    network = 'regtest';
  }
  const scrypt = params.pow === 'scrypt';
  const s = new Stream(params, `${aux ? 'fuzz-aux' : 'fuzz'}-${seed}-${n}`);
  const rng = s.rng;
  const mode = s.ref.sigsInside;
  const wallets: WalletKey[] = Array.from({ length: WALLETS }, (_, i) => testKey(`fuzz-wallet-${i}`));
  const strangers = Array.from({ length: 8 }, () => rng.bytes(32));
  const reserveAddr = founderKeys(params).reserveAddress;
  const reserve = s.reserve;
  const target = scrypt ? 20 + rng.int(40) : 30 + rng.int(MAX_REQUESTS - 40);
  const byteCap = mode === 'none' ? 450_000 : 900_000;
  let backupBudget = BACKUP_SIGN_BUDGET;
  const burns: Bytes[] = [];
  let last: Block | null = null;
  const lines: string[] = [];
  let lies = 0;

  const room = () => s.requestCount() < target - 8 && s.size() < byteCap;
  const era = (height: number) => backupEraAt(params, height);
  const dt = () => (scrypt ? params.targetBlockTime + rng.int(30) - 15 : 1 + rng.int(12));
  const someone = (): Bytes => (rng.int(3) === 0 ? rng.pick(strangers) : rng.pick(wallets).address);
  const minerOf = (): Bytes => (rng.int(2) === 0 ? rng.pick(wallets).address : rng.pick(strangers));
  const memoOf = (): Bytes => rng.bytes(rng.pick([0, 0, 0, 1, rng.int(81), rng.int(81), 79, 80]));
  const known = (d: Draft, w: WalletKey) => s.ref.storedKey(w.address) !== undefined || d.keyed.has(hex(w.address));
  const nonceOf = (d: Draft, a: Bytes) => d.nonce.get(hex(a)) ?? s.ref.account(a).nonce;

  // A transaction with a signature of zeros: for rules checked before the signature.
  const junk = (type: 0 | 1 | 2 | 3 | 4, w: WalletKey, f: { nonce?: number; to?: Bytes; amount?: bigint; fee?: bigint; tickets?: bigint; burnId?: Bytes } = {}): Tx => {
    const signature = new Uint8Array(txSignatureBytes(type));
    const nonce = f.nonce ?? s.ref.account(w.address).nonce;
    const to = f.to ?? someone();
    const amount = f.amount ?? 1000n;
    const fee = f.fee ?? 0n;
    const memo = new Uint8Array(0);
    const tickets = f.tickets ?? 20n;
    const burnId = f.burnId ?? rng.bytes(64);
    if (type === 0) return { version: 1, type, nonce, fromPubKey: w.publicKey, fromBackupHash: backupKeyHash(w.backupPublicKey), to, amount, fee, memo, signature };
    if (type === 1) return { version: 1, type, nonce, fromPubKey: w.publicKey, fromBackupHash: backupKeyHash(w.backupPublicKey), to, amount, burnId, burnTickets: tickets, signature };
    if (type === 2) return { version: 1, type, nonce, from: w.address, to, amount, fee, memo, signature };
    if (type === 3) return { version: 1, type, nonce, fromKeyHash: everydayKeyHash(w.publicKey), fromBackupPubKey: w.backupPublicKey, to, amount, fee, memo, signature };
    return { version: 1, type, nonce, fromKeyHash: everydayKeyHash(w.publicKey), fromBackupPubKey: w.backupPublicKey, to, amount, burnId, burnTickets: tickets, signature };
  };

  // The fee: zero, at the minimum, one either side of it, double, or small.
  const feeFor = (tx: Tx): bigint => {
    const m = minFeeForTx(params, tx);
    const f = rng.pick([0n, m, m - 1n, m + 1n, m, 2n * m, BigInt(rng.int(5000))]);
    return f < 0n ? 0n : f;
  };

  // Answer bytes that lie at random on entries the checker recomputes (and on entries with no key).
  const answersFor = (b: Block): number[] | undefined => {
    if (mode === 'none') return undefined;
    const truth = s.ref.trueAnswers(b);
    const entries = s.ref.prepareEntries(b);
    return truth.map((t, i) => {
      if (!(s.ref.recomputes(entries[i]) || !entries[i].key) || rng.int(4) !== 0) return t;
      lies++;
      return 1 - t;
    });
  };

  const put = (b: Block, o: { bytes?: Bytes; now?: bigint; prepare?: boolean } = {}): Answer =>
    s.submit(b, { bytes: o.bytes, now: o.now, prepare: o.prepare ?? rng.int(2) === 0, answers: o.bytes ? undefined : answersFor(b) });

  const verdict = (a: Answer): { got: string; idx: number } => {
    if (a.status === STATUS.OK) return { got: 'OK', idx: -1 };
    if (a.status !== STATUS.REFUSE) return { got: `status ${a.status}`, idx: -1 };
    return { got: codeName(a.payload[0]) ?? `?${a.payload[0]}`, idx: new DataView(a.payload.buffer, a.payload.byteOffset).getUint32(1, true) };
  };

  const mustApply = (b: Block, label: string): void => {
    const a = put(b);
    const v = verdict(a);
    if (v.got !== 'OK') throw new Error(`${label} at height ${b.header.height}: wanted OK, got ${v.got} at ${v.idx}`);
    last = b;
  };

  // A valid draft with up to maxTx transactions whose balances really cover them.
  const fill = (maxTx: number): Draft => {
    const d = s.draft();
    const backup = era(d.height);
    // Mostly small blocks, sometimes up to maxTx: the files stay small and the chains long.
    const r = rng.int(20);
    const count = r < 16 ? rng.int(Math.min(3, maxTx + 1)) : r < 19 ? rng.int(Math.min(9, maxTx + 1)) : rng.int(maxTx + 1);
    for (let t = 0; t < count; t++) {
      if (backup) {
        if (backupBudget <= 0) break;
        backupBudget--;
      }
      if (rng.int(10) < 3 || t === 0 && s.ref.height < 2) {
        const tickets = BigInt(rng.pick([1, 1 + rng.int(1000), 1 + rng.int(2 ** 31)]));
        const burnId = rng.bytes(64);
        burns.push(burnId);
        s.release(d, someone(), tickets, { burnId });
        continue;
      }
      const from = rng.pick(wallets);
      const bal = s.balance(d, from.address);
      const memo = memoOf();
      const type = backup ? 3 : known(d, from) ? 2 : 0;
      const fee = feeFor({ ...junk(type, from, { fee: 0n }), memo } as Tx);
      if (bal < fee + 1n) continue;
      const rest = bal - fee;
      const amount = rng.pick([rest, 1n, 1n + BigInt(rng.int(1000)), 1n + (rest * BigInt(rng.int(1000))) / 1000n]);
      if (amount < 1n || amount > rest) continue;
      let to = someone();
      if (equalBytes(to, from.address) && rng.int(2) === 0) to = rng.pick(strangers);
      s.pay(d, from, to, amount, fee, memo);
    }
    return d;
  };

  const auxEra = (height: number) => auxEraAt(params, height);
  // With a switch height, half the blocks from that height on are merge mined. Without one no draw is made.
  const blockOf = (d: Draft, o: { miner?: Bytes } = {}): Block =>
    s.block(d.txs, { dt: dt(), miner: o.miner ?? minerOf(), aux: aux && auxEra(d.height) && rng.int(2) === 0 ? auxShape(rng) : undefined });

  // A copy of b with a changed header, ground again unless told not to. A merge mined block
  // gets a new proof for the changed header in place of the grinding.
  const reheader = (b: Block, change: (h: BlockHeader) => BlockHeader, again = true): Block => {
    let h = change({ ...b.header });
    if (b.auxpow) return { header: h, txs: b.txs, auxpow: again ? proofFor(params, h) : b.auxpow };
    if (again) h = grind(params, h);
    return { header: h, txs: b.txs };
  };
  // Where the body starts in the bytes of b: after the header and, for a merge mined block, the frame.
  const bodyAt = (b: Block) => 172 + (b.auxpow ? 4 + b.auxpow.length : 0);
  const withTxs = (b: Block, txs: Tx[]): Block => reheader({ header: b.header, txs, auxpow: b.auxpow }, (h) => ({ ...h, txRoot: merkleRoot(txs.map((t) => txId(t))) }));
  // A block whose transactions are d's plus bad at the end, so the bad one is refused at that place.
  const appendBad = (b: Block, bad: Tx, code: string): Broken => ({ block: withTxs(b, [...b.txs, bad]), code, index: b.txs.length });

  // The breakers. Each returns null when the rule cannot be broken here.
  const breakers: Record<string, (d: Draft, b: Block) => Broken | null> = {
    'bad-block': (_d, b) => {
      if (b.txs.length === 0 && rng.int(2) === 0) {
        const bytes = serializeBlock(b);
        new DataView(bytes.buffer, bytes.byteOffset).setUint32(bodyAt(b), 1 + rng.int(9), true);
        return { bytes, code: 'bad-block' };
      }
      return { bytes: rng.bytes(rng.int(172)), code: 'bad-block' };
    },
    'bad-encoding': (_d, b) => {
      const bytes = serializeBlock(b);
      if (b.txs.length > 0 && rng.int(2) === 0) return { bytes: bytes.slice(0, bytes.length - 1 - rng.int(20)), code: 'bad-encoding' };
      new DataView(bytes.buffer, bytes.byteOffset).setBigUint64(4, 2n ** 53n + BigInt(rng.int(1000)), true);
      return { bytes, code: 'bad-encoding' };
    },
    'trailing-bytes': (_d, b) => {
      const bytes = serializeBlock(b);
      const out = new Uint8Array(bytes.length + 1 + rng.int(5));
      out.set(bytes);
      return { bytes: out, code: 'trailing-bytes' };
    },
    'bad-tx-version': (_d, b) => {
      const blk = b.txs.length ? b : withTxs(b, [junk(0, rng.pick(wallets))]);
      const bytes = serializeBlock(blk);
      bytes[bodyAt(blk) + 4] = 2 + rng.int(254);
      return { bytes, code: 'bad-tx-version' };
    },
    'bad-tx-type': (_d, b) => {
      const blk = b.txs.length ? b : withTxs(b, [junk(0, rng.pick(wallets))]);
      const bytes = serializeBlock(blk);
      bytes[bodyAt(blk) + 5] = 5 + rng.int(251);
      return { bytes, code: 'bad-tx-type' };
    },
    'bad-version': (d, b) => {
      if (!aux) return { block: reheader(b, (h) => ({ ...h, version: 2 + rng.int(100) })), code: 'bad-version' };
      // Below the switch height only. The versions of protocol 2, and versions with the proof bit
      // in a frame with a proof, are bad-version there too (finding S1).
      if (auxEra(d.height)) return null;
      const v = rng.pick([2 + rng.int(100), soloVersion(params), auxVersion(params), 0x100, 0x101, 0x0100_0101, 0xffff_ffff]);
      if ((v & 0x100) === 0) return { block: reheader({ header: b.header, txs: b.txs }, (h) => ({ ...h, version: v })), code: 'bad-version' };
      const h = { ...b.header, version: v, nonce: 0n };
      return { bytes: frameBytes(h, rng.int(2) === 0 ? proofFor(params, h) : rng.bytes(81 + rng.int(300)), b.txs), code: 'bad-version' };
    },
    'time-over-u32': (_d, b) => ({ block: reheader(b, (h) => ({ ...h, timestamp: 2 ** 32 + rng.int(1000) }), false), code: 'time-over-u32' }),
    'nonce-over-u32': (_d, b) => ({ block: { header: { ...b.header, nonce: 2n ** 32n + BigInt(rng.int(1000)) }, txs: b.txs }, code: 'nonce-over-u32' }),
    'bad-height': (_d, b) => {
      const to = b.header.height + rng.pick([1, 2, -1]);
      // A height on the other side of the switch height would fail the version first.
      if (aux && auxEra(to) !== auxEra(b.header.height)) return null;
      return { block: reheader(b, (h) => ({ ...h, height: to })), code: 'bad-height' };
    },
    'bad-prev': (_d, b) => ({ block: reheader(b, (h) => ({ ...h, prevId: rng.bytes(32) })), code: 'bad-prev' }),
    'time-too-old': (_d, b) => {
      const mtp = medianTimePast(params, s.ref.headers());
      return { block: reheader(b, (h) => ({ ...h, timestamp: mtp - rng.int(3) })), code: 'time-too-old' };
    },
    'time-too-new': (_d, b) => {
      const parent = s.ref.headers().at(-1)!;
      const now = Math.max(parent.timestamp, b.header.timestamp) + rng.int(5);
      return { block: reheader(b, (h) => ({ ...h, timestamp: now + params.futureTimeLimit + 1 + rng.int(50) })), now: BigInt(now), code: 'time-too-new' };
    },
    'bad-difficulty': (_d, b) => {
      // Never 0: grinding divides by the difficulty.
      const delta = b.header.difficulty > 1n ? rng.pick([1n, -1n, 7n]) : rng.pick([1n, 7n]);
      return { block: reheader(b, (h) => ({ ...h, difficulty: h.difficulty + delta })), code: 'bad-difficulty' };
    },
    'bad-pow': (_d, b) => {
      if (b.auxpow) return { block: { ...b, auxpow: proofFor(params, b.header, { weak: true }) }, code: 'bad-pow' };
      for (let i = 0; i < 300; i++) {
        const h = { ...b.header, nonce: BigInt(rng.int(2 ** 31)) };
        if (!powMeetsTarget(powHashOfWorkHeader(params, workHeader(h)), h.difficulty)) return { block: { header: h, txs: b.txs }, code: 'bad-pow' };
      }
      return null;
    },
    'bad-txroot': (_d, b) => ({ block: reheader(b, (h) => ({ ...h, txRoot: rng.bytes(32) })), code: 'bad-txroot' }),
    'body-too-large': (_d, b) => {
      const txs: Tx[] = [];
      let size = 4;
      for (let i = 0; size <= params.maxBlockBodyBytes; i++) {
        const tx = junk(3, rng.pick(wallets), { nonce: i, to: rng.bytes(32), amount: 1n });
        txs.push(tx);
        size += 2 + 8 + 32 + 48 + 32 + 8 + 8 + 4 + 16224;
      }
      return { block: withTxs(b, txs), code: 'body-too-large', prepare: false };
    },
    'too-many-releases': (_d, b) => {
      const txs: Tx[] = [];
      for (let i = 0; i <= params.maxReleasesPerBlock; i++) txs.push(junk(1, reserve, { nonce: i, to: rng.pick(wallets).address, amount: 50n, tickets: 1n }));
      return { block: withTxs(b, txs), code: 'too-many-releases', prepare: false };
    },
    'duplicate-tx': (_d, b) => {
      const one = b.txs.length ? rng.pick(b.txs) : junk(0, rng.pick(wallets));
      const base = b.txs.length ? b.txs : [one];
      return { block: withTxs(b, [...base, one]), code: 'duplicate-tx' };
    },
    'bad-nonce': (d, b) => {
      if (era(d.height)) return null;
      const w = rng.pick(wallets);
      const bal = s.balance(d, w.address);
      if (bal < 10n ** 8n) return null;
      const tx = s.pay(d, w, someone(), 1n, minFeeForTx(params, junk(known(d, w) ? 2 : 0, w)), new Uint8Array(0), { add: false, nonce: nonceOf(d, w.address) + rng.pick([1, 2, 5]) });
      return appendBad(b, tx, 'bad-nonce');
    },
    'zero-amount': (d, b) => appendBad(b, junk(era(d.height) ? 3 : 0, rng.pick(wallets), { amount: 0n }), 'zero-amount'),
    'to-reserve': (d, b) => {
      const type = era(d.height) ? rng.pick([3, 4] as const) : rng.pick([0, 1] as const);
      return appendBad(b, junk(type, type === 1 || type === 4 ? reserve : rng.pick(wallets), { to: reserveAddr }), 'to-reserve');
    },
    'release-not-reserve': (d, b) => appendBad(b, junk(era(d.height) ? 4 : 1, rng.pick(wallets), { amount: 1000n, tickets: 20n }), 'release-not-reserve'),
    'bad-release-amount': (d, b) => {
      const tickets = BigInt(rng.int(3));
      const amount = tickets === 0n ? 50n : tickets * 50n + 1n;
      return appendBad(b, junk(era(d.height) ? 4 : 1, reserve, { amount, tickets }), 'bad-release-amount');
    },
    'reserve-transfer': (d, b) => appendBad(b, junk(era(d.height) ? 3 : 0, reserve), 'reserve-transfer'),
    'wrong-era': (d, b) => {
      const type = era(d.height) ? rng.pick([0, 1, 2] as const) : rng.pick([3, 4] as const);
      return appendBad(b, junk(type, type === 1 || type === 4 ? reserve : rng.pick(wallets)), 'wrong-era');
    },
    'bad-signature': (d, b) => {
      // Releases come from the reserve and transfers from a wallet, so only the signature is wrong.
      const w = rng.pick(wallets);
      if (era(d.height)) return appendBad(b, rng.int(2) ? junk(4, reserve) : junk(3, w), 'bad-signature');
      if (known(d, w) && rng.int(2) === 0) return appendBad(b, junk(2, w), 'bad-signature');
      return appendBad(b, rng.int(2) ? junk(1, reserve) : junk(0, w), 'bad-signature');
    },
    'unknown-key': (d, b) => {
      if (era(d.height)) return null;
      const fresh = wallets.filter((w) => !known(d, w));
      if (!fresh.length) return appendBad(b, junk(2, { ...rng.pick(wallets), address: rng.bytes(32) }), 'unknown-key');
      return appendBad(b, junk(2, rng.pick(fresh)), 'unknown-key');
    },
    'burn-reused': (d, b) => {
      if (era(d.height)) return null;
      const used = burns.filter((x) => s.ref.burnUsed(x));
      const inBlock = d.txs.filter((t) => t.type === 1) as Extract<Tx, { type: 1 }>[];
      let burnId: Bytes;
      if (used.length && (rng.int(2) === 0 || !inBlock.length)) burnId = rng.pick(used);
      else if (inBlock.length) burnId = rng.pick(inBlock).burnId;
      else return null;
      const tx = s.release(d, rng.pick(wallets).address, 3n, { add: false, burnId });
      return appendBad(b, tx, 'burn-reused');
    },
    'insufficient-balance': (d, b) => {
      if (era(d.height)) return null;
      const w = rng.pick(wallets);
      const type = known(d, w) ? 2 : 0;
      const fee = minFeeForTx(params, junk(type, w));
      const bal = s.balance(d, w.address);
      const amount = bal - fee + 1n + BigInt(rng.int(3));
      if (amount < 1n) return null;
      return appendBad(b, s.pay(d, w, someone(), amount, fee, new Uint8Array(0), { add: false }), 'insufficient-balance');
    },
    'miner-is-reserve': (_d, b) => ({ block: reheader(b, (h) => ({ ...h, miner: reserveAddr })), code: 'miner-is-reserve' }),
  };

  // ---- the rules of protocol 2, from the switch height on ----
  // b as a merge mined block: the same transactions, version auxVersion, nonce 0, a fresh proof.
  const merged = (b: Block, o: { weak?: boolean } = {}): Block => {
    const h = { ...b.header, version: auxVersion(params), nonce: 0n };
    return { header: h, txs: b.txs, auxpow: proofFor(params, h, o) };
  };
  const auxBreakers: Record<string, (d: Draft, b: Block) => Broken | null> = {
    ...breakers,
    'late-legacy-block': (d, b) => {
      if (!auxEra(d.height)) return null;
      return { block: reheader({ header: b.header, txs: b.txs }, (h) => ({ ...h, version: 1 })), code: 'late-legacy-block' };
    },
    'bad-chain-id': (d, b) => {
      if (!auxEra(d.height)) return null;
      let v = rng.pick([0x004d_0002, 0x004e_0001, 2, 0x2000_0001, 0x004e_0101, 0x101, 0x004d_0103, 0x004d_0100, (rng.int(2 ** 16) * 2 ** 16 + rng.int(2 ** 16)) >>> 0]);
      if (v === 1 || v === soloVersion(params) || v === auxVersion(params)) v = 0x004d_0002;
      if ((v & 0x100) === 0) return { block: reheader({ header: b.header, txs: b.txs }, (h) => ({ ...h, version: v })), code: 'bad-chain-id' };
      const h = { ...b.header, version: v, nonce: 0n };
      return { bytes: frameBytes(h, rng.int(2) === 0 ? proofFor(params, h) : rng.bytes(81 + rng.int(300)), b.txs), code: 'bad-chain-id' };
    },
    'bad-nonce-header': (d, b) => {
      if (!auxEra(d.height)) return null;
      const h = { ...b.header, version: auxVersion(params), nonce: BigInt(1 + rng.int(2 ** 32 - 1)) };
      // The proof is for this header, so only the nonce is wrong. Sometimes it is no proof at all.
      return { bytes: frameBytes(h, rng.int(3) === 0 ? rng.bytes(81 + rng.int(300)) : proofFor(params, h), b.txs), code: 'bad-nonce' };
    },
    'bad-auxpow': (d, b) => {
      if (!auxEra(d.height)) return null;
      const m = merged(b);
      const proof = m.auxpow!;
      const pick = rng.int(7);
      let bad: Bytes;
      if (pick === 0) bad = proofFor(params, { ...m.header, extra: rng.bytes(32) });
      else if (pick === 1) bad = proofFor(params, m.header, { chainId: rng.pick([98, 63, 74, 1]) });
      else if (pick === 2) bad = proofFor(params, m.header, { parentVersion: ((params.auxChainId << 16) | rng.int(0x10000)) >>> 0 });
      else if (pick === 3) bad = rng.bytes(1 + rng.int(400));
      else if (pick === 4) bad = proof.slice(0, proof.length - 1 - rng.int(40));
      else if (pick === 5) {
        bad = new Uint8Array(proof.length + 1 + rng.int(8));
        bad.set(proof);
      } else {
        bad = proof.slice();
        bad[bad.length - 80 + 36 + rng.int(32)] ^= 1 << rng.int(8);
      }
      return { bytes: frameBytes(m.header, bad, b.txs), code: 'bad-auxpow' };
    },
    'bad-pow-aux': (d, b) => (auxEra(d.height) ? { block: merged(b, { weak: true }), code: 'bad-pow' } : null),
    'bad-difficulty-guard': (d, b) => {
      if (!auxEra(d.height)) return null;
      const prev = s.ref.headers();
      const T = params.targetBlockTime;
      const ts = guardTop(params, prev) + 16 * T + rng.int(30 * T);
      const want = requiredDifficulty(params, prev, d.height, ts);
      const uncut = requiredDifficulty(params, prev, d.height, ts - 16 * T);
      const wrong = rng.int(2) === 0 && uncut !== want ? uncut : want + 1n;
      const blk = rng.int(2) === 0 ? merged(b) : b;
      return { block: reheader(blk, (h) => ({ ...h, timestamp: ts, difficulty: wrong })), code: 'bad-difficulty' };
    },
    'bad-block-frame': (d, b) => {
      if (!auxEra(d.height)) return null;
      const m = merged(b);
      const bytes = serializeBlock(m);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      // A wrong count is refused by the reader only when the body has no room for it: an empty body.
      const pick = rng.int(m.txs.length === 0 ? 4 : 3);
      if (pick === 0) view.setUint32(172, 0, true);
      else if (pick === 1) view.setUint32(172, MAX_AUXPOW_BYTES + 1 + rng.int(1000), true);
      else if (pick === 2) view.setUint32(172, bytes.length - 172 - 8 + 1 + rng.int(4), true);
      else view.setUint32(bodyAt(m), m.txs.length + 1 + rng.int(9), true);
      return { bytes, code: 'bad-block' };
    },
  };

  // The rule pair family. Each entry breaks rules i and j of the node's order (i first, its code expected).
  // Junk transactions carry a zero signature, so a signature rule fails too, after i and j.
  const U64 = 2n ** 64n - 1n;
  const offNonce = (w: WalletKey) => s.ref.account(w.address).nonce + rng.pick([1, 2, 7]);
  // Sometimes a wrong nonce, sometimes an amount above any balance (only where the pair leaves them free).
  type JunkFields = { nonce?: number; to?: Bytes; amount?: bigint; fee?: bigint; tickets?: bigint; burnId?: Bytes };
  const extra = (w: WalletKey, f: JunkFields, amountFree: boolean): JunkFields => {
    if (rng.int(2) === 0) f.nonce = offNonce(w);
    if (amountFree && rng.int(2) === 0) f.amount = U64;
    return f;
  };
  const tT = (d: Draft) => (era(d.height) ? 3 : 0) as 0 | 3;
  const tR = (d: Draft) => (era(d.height) ? 4 : 1) as 1 | 4;
  const wrongT = (d: Draft) => (era(d.height) ? rng.pick([0, 1, 2] as const) : rng.pick([3, 4] as const));
  const wrongTransfer = (d: Draft) => (era(d.height) ? rng.pick([0, 2] as const) : 3);
  const wrongRelease = (d: Draft) => (era(d.height) ? 1 : 4);
  const isRel = (t: number) => t === 1 || t === 4;
  const pairBreakers: Record<string, (d: Draft, b: Block) => Broken | null> = {
    'zero+to-reserve': (d, b) => {
      const t = rng.pick([tT(d), tR(d)]);
      const w = isRel(t) ? reserve : rng.pick(wallets);
      return appendBad(b, junk(t, w, extra(w, { amount: 0n, to: reserveAddr }, false)), 'zero-amount');
    },
    'zero+release-not-reserve': (d, b) => { const w = rng.pick(wallets); return appendBad(b, junk(tR(d), w, extra(w, { amount: 0n }, false)), 'zero-amount'); },
    'zero+release-tickets': (d, b) => appendBad(b, junk(tR(d), reserve, extra(reserve, { amount: 0n, tickets: 0n }, false)), 'zero-amount'),
    'zero+release-amount': (d, b) => appendBad(b, junk(tR(d), reserve, extra(reserve, { amount: 0n, tickets: BigInt(1 + rng.int(1000)) }, false)), 'zero-amount'),
    'zero+reserve-transfer': (d, b) => appendBad(b, junk(era(d.height) ? 3 : rng.pick([0, 2] as const), reserve, extra(reserve, { amount: 0n }, false)), 'zero-amount'),
    'zero+wrong-era': (d, b) => {
      const t = wrongT(d);
      const w = isRel(t) ? reserve : rng.pick(wallets);
      return appendBad(b, junk(t, w, extra(w, { amount: 0n }, false)), 'zero-amount');
    },
    'zero+nonce': (d, b) => { const w = rng.pick(wallets); return appendBad(b, junk(tT(d), w, { amount: 0n, nonce: offNonce(w) }), 'zero-amount'); },
    'to-reserve+release-not-reserve': (d, b) => { const w = rng.pick(wallets); return appendBad(b, junk(tR(d), w, extra(w, { to: reserveAddr, amount: 1000n, tickets: 20n }, false)), 'to-reserve'); },
    'to-reserve+release-tickets': (d, b) => appendBad(b, junk(tR(d), reserve, extra(reserve, { to: reserveAddr, amount: 50n, tickets: 0n }, false)), 'to-reserve'),
    'to-reserve+release-amount': (d, b) => appendBad(b, junk(tR(d), reserve, extra(reserve, { to: reserveAddr, amount: 51n, tickets: 1n }, false)), 'to-reserve'),
    'to-reserve+reserve-transfer': (d, b) => appendBad(b, junk(era(d.height) ? 3 : rng.pick([0, 2] as const), reserve, extra(reserve, { to: reserveAddr }, true)), 'to-reserve'),
    'to-reserve+wrong-era': (d, b) => {
      const t = wrongT(d);
      const w = isRel(t) ? reserve : rng.pick(wallets);
      return appendBad(b, junk(t, w, extra(w, isRel(t) ? { to: reserveAddr, amount: 50n, tickets: 1n } : { to: reserveAddr }, !isRel(t))), 'to-reserve');
    },
    'to-reserve+nonce-balance': (d, b) => { const w = rng.pick(wallets); return appendBad(b, junk(tT(d), w, extra(w, { to: reserveAddr }, true)), 'to-reserve'); },
    'release-not-reserve+tickets': (d, b) => { const w = rng.pick(wallets); return appendBad(b, junk(tR(d), w, extra(w, { amount: 50n, tickets: 0n }, false)), 'release-not-reserve'); },
    'release-not-reserve+amount': (d, b) => { const w = rng.pick(wallets); return appendBad(b, junk(tR(d), w, extra(w, { amount: 51n, tickets: 1n }, false)), 'release-not-reserve'); },
    'release-not-reserve+wrong-era': (d, b) => { const w = rng.pick(wallets); return appendBad(b, junk(wrongRelease(d), w, extra(w, { amount: 1000n, tickets: 20n }, false)), 'release-not-reserve'); },
    'release-tickets+wrong-era': (d, b) => appendBad(b, junk(wrongRelease(d), reserve, extra(reserve, { amount: 50n, tickets: 0n }, false)), 'bad-release-amount'),
    'release-amount+wrong-era': (d, b) => appendBad(b, junk(wrongRelease(d), reserve, extra(reserve, { amount: 51n, tickets: 1n }, false)), 'bad-release-amount'),
    'release-amount+nonce': (d, b) => appendBad(b, junk(tR(d), reserve, { amount: 50n * BigInt(1 + rng.int(9)) + 1n, tickets: 1n, nonce: offNonce(reserve) }), 'bad-release-amount'),
    'reserve-transfer+wrong-era': (d, b) => appendBad(b, junk(wrongTransfer(d), reserve, extra(reserve, {}, true)), 'reserve-transfer'),
    'reserve-transfer+nonce-balance': (d, b) => appendBad(b, junk(era(d.height) ? 3 : rng.pick([0, 2] as const), reserve, extra(reserve, {}, true)), 'reserve-transfer'),
    'wrong-era+signature': (d, b) => {
      const t = era(d.height) ? rng.pick([0, 1] as const) : rng.pick([3, 4] as const);
      const w = isRel(t) ? reserve : rng.pick(wallets);
      return appendBad(b, junk(t, w, extra(w, isRel(t) ? { amount: 50n, tickets: 1n } : {}, !isRel(t))), 'wrong-era');
    },
    'wrong-era+unknown-key': (d, b) => {
      if (!era(d.height)) return null;
      const w = { ...rng.pick(wallets), address: rng.bytes(32) };
      return appendBad(b, junk(2, w, { amount: rng.int(2) ? U64 : 1000n }), 'wrong-era');
    },
    'signature+nonce-balance': (d, b) => {
      const t = rng.pick([tT(d), tR(d)]);
      const w = isRel(t) ? reserve : rng.pick(wallets);
      return appendBad(b, junk(t, w, isRel(t) ? { amount: 50n, tickets: 1n, nonce: offNonce(w) } : extra(w, { nonce: offNonce(w) }, true)), 'bad-signature');
    },
    'unknown-key+nonce-balance': (d, b) => {
      if (era(d.height)) return null;
      const w = { ...rng.pick(wallets), address: rng.bytes(32) };
      return appendBad(b, junk(2, w, { nonce: 1 + rng.int(9), amount: rng.int(2) ? U64 : 1000n }), 'unknown-key');
    },
  };
  const PAIR_WEIGHTS: [string, number][] = Object.keys(pairBreakers).map((k) => [k, 1]);

  // ---- the chain ----
  s.init();
  if (rng.int(3) === 0) s.undo(); // UNDO on the first block: no-undo
  // A first funding block, so transfers have balances to spend.
  {
    const d = s.draft();
    for (let i = 0; i < 3; i++) {
      const burnId = rng.bytes(64);
      burns.push(burnId);
      s.release(d, rng.pick(wallets).address, BigInt(1 + rng.int(2 ** 31)), { burnId });
    }
    mustApply(blockOf(d), 'funding block');
  }
  const steps = pairs ? PAIR_STEP_WEIGHTS : aux ? AUX_STEP_WEIGHTS : STEP_WEIGHTS;
  while (room()) {
    const step = weighted(rng, steps);
    if (step === 'block') mustApply(blockOf(fill(25)), 'random block');
    else if (step === 'empty') mustApply(blockOf(s.draft()), 'empty block');
    else if (step === 'status') s.status();
    else if (step === 'prepare-only') s.send(KIND.PREPARE, serializeBlock(blockOf(fill(4))));
    else if (step === 'guard') {
      // A valid block after a silence: its difficulty is the guard's for its own stamp.
      const d = fill(3);
      const ts = guardTop(params, s.ref.headers()) + params.targetBlockTime * (14 + rng.int(40));
      mustApply(s.block(d.txs, { timestamp: ts, miner: minerOf(), aux: auxEra(d.height) && rng.int(2) === 0 ? auxShape(rng) : undefined }), 'guard block');
    }
    else if (step === 'twice') {
      if (!last || s.ref.height === 0) continue;
      const a = put(last);
      if (a.status !== STATUS.REFUSE) throw new Error(`a block sent twice gave status ${a.status}`);
    } else if (step === 'undo') {
      const k = 1 + rng.int(5);
      for (let i = 0; i < k; i++) {
        const a = s.undo();
        if (a.status !== STATUS.OK) {
          if (s.ref.height !== 0 || verdict(a).got !== 'no-undo') throw new Error(`UNDO gave ${verdict(a).got} at height ${s.ref.height}`);
          break;
        }
      }
      if (rng.int(2) === 0) s.status();
      // A different branch.
      const more = 1 + rng.int(k + 2);
      for (let i = 0; i < more && room(); i++) mustApply(blockOf(fill(6)), 'branch block');
      last = null;
    } else if (step === 'malformed') {
      const b = blockOf(fill(3));
      const bytes = serializeBlock(b);
      const truth = s.ref.trueAnswers(b);
      const kind = rng.int(7);
      let a: Answer;
      let what: string;
      if (kind === 0) {
        what = 'unknown kind';
        a = s.send(rng.pick([0, 6, 7, 99, 255]), rng.bytes(rng.int(40)));
      } else if (kind === 1) {
        what = 'APPLY payload shorter than 44 bytes';
        a = s.send(KIND.APPLY, rng.bytes(rng.int(44)));
      } else if (kind === 2) {
        what = 'wrong answer count';
        const wrong = rng.int(2) === 0 || truth.length === 0 ? [...truth, 1] : truth.slice(1);
        a = s.send(KIND.APPLY, encodeApply(2n ** 64n - 1n, new Uint8Array(32), wrong, bytes));
      } else if (kind === 3) {
        what = 'answer byte above 1';
        const wrong = truth.length ? truth.slice() : [];
        if (!wrong.length) {
          a = s.send(KIND.APPLY, encodeApply(2n ** 64n - 1n, new Uint8Array(32), [2 + rng.int(254)], bytes));
        } else {
          wrong[rng.int(wrong.length)] = 2 + rng.int(254);
          a = s.send(KIND.APPLY, encodeApply(2n ** 64n - 1n, new Uint8Array(32), wrong, bytes));
        }
      } else if (kind === 4) {
        what = 'UNDO or STATUS with a payload';
        a = s.send(rng.pick([KIND.UNDO, KIND.STATUS]), rng.bytes(1 + rng.int(8)));
      } else if (kind === 5) {
        what = 'INIT a second time';
        a = s.send(KIND.INIT, rng.bytes(rng.int(60)));
      } else {
        what = 'APPLY count past the end';
        const p = encodeApply(2n ** 64n - 1n, new Uint8Array(32), truth, bytes);
        new DataView(p.buffer, p.byteOffset).setUint32(40, truth.length + bytes.length + 1 + rng.int(100), true);
        a = s.send(KIND.APPLY, p);
      }
      if (a.status !== STATUS.BAD) throw new Error(`${what} gave status ${a.status}`);
    } else if (step === 'break') {
      const d = fill(6);
      const b = blockOf(d);
      const list = pairs ? PAIR_WEIGHTS : (Object.entries(aux ? AUX_BREAK_WEIGHTS : BREAK_WEIGHTS) as [string, number][]);
      const table = pairs ? pairBreakers : aux ? auxBreakers : breakers;
      let br: Broken | null = null;
      for (let tries = 0; tries < 20 && !br; tries++) {
        const name = weighted(rng, list);
        br = table[name](d, b);
        if (br && pairs) pairsHit.set(name, (pairsHit.get(name) ?? 0) + 1);
      }
      if (!br) continue;
      // A breaker of launch day builds its block from the header and the transactions only.
      // A merge mined block keeps its proof, or gets a new one when the header changed.
      if (br.block && b.auxpow && !br.block.auxpow && (br.block.header.version & 0x100) !== 0) {
        const same = toHex(serializeHeader(br.block.header)) === toHex(serializeHeader(b.header));
        // A new header was ground, so its nonce is not 0. A merge mined header keeps nonce 0.
        const h = same || br.block.header.nonce >= 2n ** 32n ? br.block.header : { ...br.block.header, nonce: 0n };
        br = { ...br, block: { header: h, txs: br.block.txs, auxpow: same ? b.auxpow : proofFor(params, h) } };
      }
      const a = br.block ? put(br.block, { now: br.now, prepare: br.prepare }) : put(b, { bytes: br.bytes, prepare: br.prepare });
      const v = verdict(a);
      const want = br.index === undefined ? 0xffffffff : br.index;
      if (v.got !== br.code || v.idx !== want) throw new Error(`broken block for ${br.code} at ${want === 0xffffffff ? 'block' : want}: got ${v.got} at ${v.idx}`);
      mustApply(b, `the same block repaired after ${br.code}`);
    }
  }
  s.status();
  if (mode !== 'none') lines.push(`answer bytes that lied: ${lies}`);
  // Some chains end on a cut frame, as bad_cut does.
  if (rng.int(10) === 0) {
    const cut = new Uint8Array(5 + 10);
    cut[0] = KIND.APPLY;
    new DataView(cut.buffer).setUint32(1, 1000, true);
    s.sendRaw(cut, STATUS.BAD);
    lines.push('ends on a cut frame');
  }
  return { stream: s, network, lines };
}

function equalBytes(a: Bytes, b: Bytes): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// Writes count chains into out, plus coverage.txt and findings.txt.
export function fuzzRun(out: string, seed: string, count: number, mode: SigsInside, log = console.log, pairs = false, aux = false): { findings: string[]; coverage: Map<string, number> } {
  setSigsInside(mode);
  const coverage = new Map<string, number>(Object.keys(aux ? ALL_CODES : CODES).map((c) => [c, 0]));
  const findings: string[] = [];
  let bytes = 0;
  const t0 = Date.now();
  try {
    for (let n = 0; n < count; n++) {
      const name = `f${String(n).padStart(4, '0')}`;
      let c: FuzzChain;
      try {
        c = fuzzChain(seed, n, pairs, aux);
        const again = runStream(new Reference(c.stream.params, { sigsInside: mode }), c.stream.requestBytes());
        if (Buffer.compare(Buffer.from(again), Buffer.from(c.stream.answerBytes())) !== 0) throw new Error('a fresh replay gives other answers');
      } catch (e) {
        const msg = `seed ${seed} chain ${n} (${name}): ${(e as Error).message}`;
        findings.push(msg);
        log(`FINDING ${msg}`);
        continue;
      }
      for (const [k, v] of c.stream.codes) coverage.set(k, (coverage.get(k) ?? 0) + v);
      c.stream.write(join(out, name), [
        `fuzz seed ${seed}, chain ${n}`,
        `network: ${c.network}`,
        ...(mode === 'none' ? ['signatures inside: none'] : []),
        ...(pairs ? ['family: rule pairs (--pairs)'] : []),
        ...(aux ? ['family: merged mining and the guard (--aux)'] : []),
        ...c.lines,
        'replayed by a fresh reference from requests.bin alone: same answers',
      ]);
      bytes += c.stream.size();
      if ((n + 1) % 25 === 0) log(`${n + 1} chains, ${(bytes / 1e6).toFixed(1)} MB, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    }
  } finally {
    setSigsInside('none');
  }
  mkdirSync(out, { recursive: true });
  const rows = [...coverage].sort((a, b) => a[0].localeCompare(b[0]));
  const zero = (aux ? REACHABLE_AUX_CODES : REACHABLE_CODES).filter((c) => (coverage.get(c) ?? 0) === 0);
  writeFileSync(
    join(out, 'coverage.txt'),
    [
      `fuzz seed ${seed}, ${count} chains, signatures inside: ${mode}`,
      'refusal codes hit across all chains:',
      ...rows.map(([k, v]) => `  ${k.padEnd(22)} ${v}${UNREACHABLE_CODES.includes(k) ? '  (unreachable)' : ''}`),
      zero.length ? `REACHABLE CODES HIT ZERO TIMES: ${zero.join(', ')}` : 'every reachable code was hit at least once',
      `findings: ${findings.length}`,
      ...findings.map((f) => `  ${f}`),
      ...(pairs ? ['rule pair breakers used:', ...[...pairsHit].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `  ${k.padEnd(34)} ${v}`)] : []),
    ].join('\n') + '\n',
  );
  return { findings, coverage };
}
