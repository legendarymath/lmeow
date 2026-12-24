// The node's verdict in the checker's format. Its answers are the bytes the rattle program must give.
// Protocol 1 (no switch height): every rule comes from the node's own functions in src/core, as on
// launch day. Only the block reader is a copy here, the one of launch day, because the node's
// reader now reads the merged mining frame.
// Protocol 2 (a switch height): the block reader and the header rule are this file's own copy of
// the rule (readBlock, judgeHeader, guardDifficulty), written from docs/design/MERGED_MINING_WP3_ORDER.md
// and tested against src/core. They call only the node's hash, work, proof and base difficulty functions.
import type { Account, Block, BlockHeader, Bytes, Params, StateDelta, StateReader, Tx } from '../core/index.ts';
import {
  ConsensusError,
  GUARD_GRACE_T,
  GUARD_STEP_T,
  HEADER_BYTES,
  MAX_AUXPOW_BYTES,
  Reader,
  Writer,
  applyBlock,
  backupVerify,
  blockId,
  checkAuxPow,
  checkAuxSwitchHeight,
  equal,
  founderKeys,
  genesisBlock,
  genesisState,
  isBackupTx,
  isRelease,
  medianTimePast,
  nextDifficulty,
  parseAuxPow,
  parseHeader,
  powHash,
  powHashOfWorkHeader,
  powMeetsTarget,
  readHeader,
  readTx,
  tagged,
  toHex,
  txSender,
  txSigningHash,
  validateBlockBody,
  validateHeader,
  verify,
  verifyTxSignature,
  workHeader,
} from '../core/index.ts';
import type { PrepareEntry } from './protocol.ts';
import { KIND, NO_TX, STATUS, U64_MAX, decodeApply, decodeInit, encodeFrame, encodeHelloAnswer, encodeInit, encodePrepareAnswer, refusePayload } from './protocol.ts';
import { blockDigest, initDigest } from './digest.ts';

// The node checks a header against at most this many headers before it (src/node/chain.ts).
const CONTEXT_HEADERS = 91;
const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const U32_LIMIT = 2 ** 32;
const U32_MAX = 0xffffffffn;
export const FIXED = Object.freeze({
  blockReward: 999_900_000_000n,
  halvingInterval: 2_100_000n,
  slowStartBlocks: 20_160n,
  premine: 5_000_000_000_000_000_000n,
  pawsPerTicketUnit: 50n,
  maxReleasesPerBlock: 50,
  maxBlockBodyBytes: 4_000_000,
  maxMemoBytes: 80,
  difficultyWindow: 90,
  medianTimeSpan: 11,
});
// A longer payload is skipped and gets BAD (CHECKER.md, Framing).
export const MAX_PAYLOAD = 67_108_864;

// Codes the node gives for the block as a whole inside applyBlock, before the loop over transactions.
const BLOCK_LEVEL_APPLY_CODES = new Set(['miner-is-reserve', 'too-many-releases']);

// ---- the block reader and the header rule, this file's own copy ----

function fail(code: string, message: string): never {
  throw new ConsensusError(code, message);
}

// Dogecoin's VERSION_AUXPOW bit. A block whose version has it carries a proof.
const PROOF_BIT = 0x100;
// The chain id every network has (params.auxChainId). A protocol 2 INIT must carry it.
export const AUX_CHAIN_ID = 77;
// A transaction is far larger than this, so a larger count cannot fit (the node's MIN_TX_BYTES).
const MIN_TX_BYTES = 1000;

// Reads block bytes. framed false: the layout of launch day, header then body, whatever the
// version says. framed true (protocol 2): when the version has the proof bit, at any height,
// the header is followed by u32 proofLength and the proof, then the body. Codes as src/core/block.ts.
export function readBlock(bytes: Bytes, framed: boolean): Block {
  if (bytes.length < HEADER_BYTES + 4) fail('bad-block', 'block too short');
  const r = new Reader(bytes);
  const header = readHeader(r);
  let frame = 0;
  let auxpow: Bytes | undefined;
  if (framed && (header.version & PROOF_BIT) !== 0) {
    const n = r.u32();
    if (n === 0) fail('bad-block', 'the version has the proof bit and the block has no proof');
    if (n > MAX_AUXPOW_BYTES) fail('bad-block', `proof of ${n} bytes, at most ${MAX_AUXPOW_BYTES}`);
    // The length, the proof and the 4 byte transaction count must fit.
    if (n > bytes.length - HEADER_BYTES - 8) fail('bad-block', `proof of ${n} bytes does not fit in ${bytes.length} bytes`);
    auxpow = r.bytes(n);
    frame = 4 + n;
  }
  const count = r.u32();
  if (count > (bytes.length - HEADER_BYTES - frame - 4) / MIN_TX_BYTES) fail('bad-block', `transaction count ${count} does not fit in ${bytes.length} bytes`);
  const txs: Tx[] = [];
  for (let i = 0; i < count; i++) txs.push(readTx(r));
  r.assertDone();
  return auxpow === undefined ? { header, txs } : { header, auxpow, txs };
}

// The guard (docs/design/MERGED_MINING.md section 8): from the switch height the difficulty a
// header must carry depends on its own timestamp. Below it, and with no switch height, it is the
// base rule, nextDifficulty, unchanged.
export function guardDifficulty(params: Params, prev: BlockHeader[], height: number, timestamp: number): bigint {
  const base = nextDifficulty(params, prev);
  if (params.auxSwitchHeight === null || height < params.auxSwitchHeight || prev.length === 0) return base;
  // The highest stamp among the same last n + 1 headers the base rule reads.
  const n = Math.min(params.difficultyWindow, prev.length - 1);
  let top = 0;
  for (let i = prev.length - 1 - n; i < prev.length; i++) if (prev[i].timestamp > top) top = prev[i].timestamp;
  const T = BigInt(params.targetBlockTime);
  const gap = BigInt(timestamp) - BigInt(top);
  if (gap < BigInt(GUARD_GRACE_T + GUARD_STEP_T) * T) return base;
  // gap is at least 16 T here, so k is at least 1 and the division rounds down.
  const k = (gap - BigInt(GUARD_GRACE_T) * T) / (BigInt(GUARD_STEP_T) * T);
  if (base <= params.minDifficulty) return base;
  if (k >= 128n) return params.minDifficulty;
  const d = base >> k;
  return d < params.minDifficulty ? params.minDifficulty : d;
}

const U32_LIMIT_N = 2 ** 32;

// The header rule of protocol 2, check for check in the order of MERGED_MINING_WP3_ORDER.md.
// Throws a ConsensusError with the code of the first check that fails. auxpow: the proof the
// block carries, undefined for a block without one.
export function judgeHeader(params: Params, h: BlockHeader, auxpow: Bytes | undefined, prev: BlockHeader[], now: number): void {
  const era = params.auxSwitchHeight !== null && h.height >= params.auxSwitchHeight;
  const solo = ((params.auxChainId << 16) | 1) >>> 0;
  const merged = (solo | PROOF_BIT) >>> 0;
  const hasBit = (h.version & PROOF_BIT) !== 0;
  // 1. The version, by the header's own height.
  if (!era) {
    if (h.version !== 1) fail('bad-version', `header version must be 1, got ${h.version}`);
  } else if (h.version !== solo && h.version !== merged) {
    if (h.version === 1) fail('late-legacy-block', `version 1 is not allowed from height ${params.auxSwitchHeight}`);
    fail('bad-chain-id', `header version ${h.version} does not carry chain id ${params.auxChainId}`);
  }
  // 2 and 3.
  if (h.timestamp >= U32_LIMIT_N) fail('time-over-u32', `timestamp ${h.timestamp} is not below 2^32`);
  if (h.nonce >= BigInt(U32_LIMIT_N)) fail('nonce-over-u32', `nonce ${h.nonce} is not below 2^32`);
  // 4. A merge mined header has nonce 0.
  if (era && hasBit && h.nonce !== 0n) fail('bad-nonce', `a merge mined header must have nonce 0, got ${h.nonce}`);
  // 5 to 9.
  const parent = prev[prev.length - 1];
  if (!parent) fail('no-parent', 'header validation needs at least the parent header');
  if (h.height !== parent.height + 1) fail('bad-height', `height ${h.height} does not follow ${parent.height}`);
  if (!equal(h.prevId, blockId(parent))) fail('bad-prev', 'prevId is not the id of the parent block');
  const mtp = medianTimePast(params, prev);
  if (h.timestamp <= mtp) fail('time-too-old', `timestamp ${h.timestamp} is not above median time past ${mtp}`);
  if (h.timestamp > now + params.futureTimeLimit) fail('time-too-new', `timestamp ${h.timestamp} is too far ahead of ${now}`);
  // 10. The difficulty, by the guard from the switch height.
  const expected = guardDifficulty(params, prev, h.height, h.timestamp);
  if (h.difficulty !== expected) fail('bad-difficulty', `difficulty ${h.difficulty} should be ${expected}`);
  // 11. The work. Version and nonce have passed, so a header with the bit is merge mined here.
  if (!hasBit) {
    // The reader gives no proof for such a version. Kept so the rule is whole.
    if (auxpow !== undefined) fail('bad-block', 'a proof with a version that has no proof bit');
    if (!powMeetsTarget(powHash(params, h), h.difficulty)) fail('bad-pow', 'proof of work does not meet the target');
    return;
  }
  if (auxpow === undefined || auxpow.length === 0) fail('bad-block', 'the version has the proof bit and no proof was given');
  // The commitment to this block id comes before the parent header's hash is looked at.
  const a = checkAuxPow(blockId(h).slice().reverse(), params.auxChainId, auxpow);
  if (!powMeetsTarget(powHashOfWorkHeader(params, a.parentHeader), h.difficulty)) fail('bad-pow', 'the parent header does not meet the target');
}

interface Undo {
  accounts: Map<string, Account | undefined>;
  keys: string[];
  burns: string[];
}

interface Link {
  header: BlockHeader;
  id: Bytes;
  d: Bytes;
  undo: Undo | null;
  // Addresses this block made count for STATUS for the first time.
  added: string[];
}

export interface Answer {
  status: number;
  payload: Bytes;
}

function answer(status: number, payload: Bytes = new Uint8Array(0)): Answer {
  return { status, payload };
}

export function encodeAnswer(a: Answer): Bytes {
  return encodeFrame(a.status, a.payload);
}

function codeOf(err: unknown): string {
  if (err instanceof ConsensusError) return err.code;
  throw err;
}

export type SigsInside = 'none' | 'mldsa' | 'both';

// A copy of tx whose signature no longer verifies, same length. Used to make
// applyBlock refuse at the place where a trusted answer byte says 0.
function spoilSignature(params: Params, tx: Tx, key: Bytes): Tx {
  for (let at = 0; at < tx.signature.length; at++) {
    // A real copy: on a Buffer, slice() is a view and the flip would change the request bytes.
    const signature = new Uint8Array(tx.signature);
    signature[at] ^= 1;
    const copy = { ...tx, signature } as Tx;
    if (!verifyTxSignature(params, copy, key)) return copy;
  }
  throw new Error('no single bit flip spoils this signature');
}

export class Reference {
  readonly params: Params;
  private inited = false;
  private readonly accounts = new Map<string, Account>();
  private readonly keys = new Map<string, Bytes>();
  private readonly burns = new Set<string>();
  private readonly chain: Link[] = [];
  // STATUS accounts: the reserve, every sender, receiver and miner on the present chain.
  private readonly counted = new Set<string>();

  // Signatures inside (CHECKER.md, 3 APPLY): which answer bytes the checker works out itself.
  // 'none' trusts every byte, as version 1 of the program does. 'mldsa' recomputes every
  // entry with scheme 0 and a key. 'both' also recomputes scheme 1.
  readonly sigsInside: SigsInside;

  // Protocol 2: the network has a switch height. Without one this is the program of launch day.
  readonly v2: boolean;

  // params: the network the test stream is made for. INIT must carry exactly its settings.
  constructor(params: Params, opts: { sigsInside?: SigsInside } = {}) {
    // A switch height that is not null or a safe whole number of at least 1 is a fault of the
    // setup, not of a block. The reference refuses it here, at start, with the core's plain Error.
    checkAuxSwitchHeight(params);
    this.params = params;
    this.sigsInside = opts.sigsInside ?? 'none';
    this.v2 = params.auxSwitchHeight !== null;
  }

  // Block bytes the way this protocol reads them.
  parse(bytes: Bytes): Block {
    return readBlock(bytes, this.v2);
  }

  // Whether the checker recomputes this entry in the present mode.
  recomputes(e: PrepareEntry): boolean {
    if (!e.key) return false;
    if (e.scheme === 0) return this.sigsInside !== 'none';
    if (e.scheme === 1) return this.sigsInside === 'both';
    return false;
  }

  // The checker's own answer for an entry: the node's verify on the entry's bytes.
  entryVerdict(e: PrepareEntry): number {
    if (!e.key) return 0;
    if (e.scheme === 0) return verify(e.signature, e.message, e.key) ? 1 : 0;
    return backupVerify(e.signature, e.message, e.key) ? 1 : 0;
  }

  // The answer bytes the checker goes by: recomputed entries replace the host's bytes.
  usedAnswers(block: Block, given: ArrayLike<number>): number[] {
    const out = Array.from(given);
    if (this.sigsInside === 'none') return out;
    const entries = this.prepareEntries(block);
    return out.map((b, i) => (this.recomputes(entries[i]) ? this.entryVerdict(entries[i]) : b));
  }

  // ---- views for the stream builder ----

  get height(): number {
    return this.chain.length - 1;
  }

  headers(): BlockHeader[] {
    return this.chain.slice(-CONTEXT_HEADERS).map((l) => l.header);
  }

  account(address: Bytes): Account {
    return this.accounts.get(toHex(address)) ?? { balance: 0n, nonce: 0 };
  }

  storedKey(address: Bytes): Bytes | undefined {
    return this.keys.get(toHex(address));
  }

  burnUsed(burnId: Bytes): boolean {
    return this.burns.has(toHex(burnId));
  }

  private reader(): StateReader {
    return {
      getAccount: (a) => this.accounts.get(toHex(a)),
      hasBurn: (b) => this.burns.has(toHex(b)),
      getPubKey: (a) => this.keys.get(toHex(a)),
    };
  }

  // The list PREPARE gives: stored keys are followed through the block, as if
  // every earlier transaction applies (applyTx stores the first type 0 key of an address).
  prepareEntries(block: Block): PrepareEntry[] {
    const added = new Map<string, Bytes>();
    const out: PrepareEntry[] = [];
    for (const tx of block.txs) {
      let key: Bytes | null;
      if (tx.type === 0 || tx.type === 1) key = tx.fromPubKey;
      else if (tx.type === 3 || tx.type === 4) key = tx.fromBackupPubKey;
      else {
        const h = toHex(tx.from);
        key = this.keys.get(h) ?? added.get(h) ?? null;
      }
      if (tx.type === 0) {
        const h = toHex(txSender(tx));
        if (!this.keys.has(h) && !added.has(h)) added.set(h, tx.fromPubKey);
      }
      out.push({ scheme: isBackupTx(tx) ? 1 : 0, key, message: txSigningHash(this.params, tx), signature: tx.signature });
    }
    return out;
  }

  // The true answers to the PREPARE list, from the node's own signature code.
  trueAnswers(block: Block): number[] {
    const entries = this.prepareEntries(block);
    return block.txs.map((tx, i) => {
      const key = entries[i].key;
      if (!key) return 0;
      return verifyTxSignature(this.params, tx, key) ? 1 : 0;
    });
  }

  // ---- requests ----

  handle(kind: number, payload: Bytes): Answer {
    if (payload.length > MAX_PAYLOAD) return answer(STATUS.BAD);
    if (kind === KIND.INIT) return this.init(payload);
    // HELLO: protocol 2, before INIT, with no payload. Changes nothing.
    if (kind === KIND.HELLO && this.v2 && !this.inited) return payload.length === 0 ? answer(STATUS.OK, encodeHelloAnswer()) : answer(STATUS.BAD);
    if (!this.inited) return answer(STATUS.BAD);
    if (kind === KIND.PREPARE) return this.prepare(payload);
    if (kind === KIND.APPLY) return this.apply(payload);
    if (kind === KIND.UNDO) return payload.length === 0 ? this.undo() : answer(STATUS.BAD);
    if (kind === KIND.STATUS) return payload.length === 0 ? this.status() : answer(STATUS.BAD);
    return answer(STATUS.BAD);
  }

  private init(payload: Bytes): Answer {
    if (this.inited) return answer(STATUS.BAD);
    const s = decodeInit(payload);
    if (!s) return answer(STATUS.BAD);
    if (s.magic.length < 1 || s.magic.some((b) => b > 0x7f)) return answer(STATUS.BAD);
    if (s.pow > 1 || s.hasSwitch > 1) return answer(STATUS.BAD);
    if (s.hasSwitch === 0 && s.backupSwitchHeight !== 0n) return answer(STATUS.BAD);
    if (s.hasSwitch === 1 && (s.backupSwitchHeight < 1n || s.backupSwitchHeight > SAFE)) return answer(STATUS.BAD);
    // The two fields of protocol 2. A protocol 1 program has no such fields: the payload is too long.
    if (s.aux && !this.v2) return answer(STATUS.BAD);
    if (s.aux && (s.aux.switchHeight < 1n || s.aux.switchHeight > SAFE || s.aux.chainId !== AUX_CHAIN_ID)) return answer(STATUS.BAD);
    // The settings every network shares are fixed (CHECKER.md, INIT).
    const f = FIXED;
    if (
      s.blockReward !== f.blockReward || s.halvingInterval !== f.halvingInterval || s.slowStartBlocks !== f.slowStartBlocks ||
      s.premine !== f.premine || s.pawsPerTicketUnit !== f.pawsPerTicketUnit || s.maxReleasesPerBlock !== f.maxReleasesPerBlock ||
      s.maxBlockBodyBytes !== f.maxBlockBodyBytes || s.maxMemoBytes !== f.maxMemoBytes || s.difficultyWindow !== f.difficultyWindow ||
      s.medianTimeSpan !== f.medianTimeSpan
    ) {
      return answer(STATUS.BAD);
    }
    if (s.targetBlockTime < 1n || s.targetBlockTime > U32_MAX || s.minDifficulty < 1n || s.futureTimeLimit > U32_MAX) return answer(STATUS.BAD);
    let header: BlockHeader;
    try {
      header = parseHeader(s.genesisHeader);
    } catch {
      return answer(STATUS.BAD);
    }
    if (header.height !== 0 || header.difficulty < 1n) return answer(STATUS.BAD);
    const extra = tagged('LMEOW-GENESIS', s.magic, s.reserveAddress, s.masterKeyHash, new Writer().u64(s.premine).finish());
    if (!equal(extra, header.extra)) return answer(STATUS.BAD);

    // A well formed INIT for some other network: this reference cannot judge it.
    if (!equal(payload, encodeInit(this.params))) {
      throw new Error('INIT is well formed but does not carry the settings this reference was made with');
    }
    const g = genesisState(this.params);
    for (const [k, v] of g.accounts) this.accounts.set(k, v);
    const gh = genesisBlock(this.params).header;
    const id = blockId(gh);
    const d = initDigest(payload);
    // The first block is given, not judged: only the reserve counts, not its miner.
    const added: string[] = [];
    for (const a of [founderKeys(this.params).reserveAddress]) {
      const h = toHex(a);
      if (!this.counted.has(h)) {
        this.counted.add(h);
        added.push(h);
      }
    }
    this.chain.push({ header: gh, id, d, undo: null, added });
    this.inited = true;
    return answer(STATUS.OK, new Writer().bytes(id).bytes(d).finish());
  }

  private prepare(payload: Bytes): Answer {
    let block: Block;
    try {
      block = this.parse(payload);
    } catch (e) {
      return answer(STATUS.REFUSE, refusePayload(codeOf(e), NO_TX));
    }
    const wh = this.workHeaderOrCode(block);
    if (typeof wh === 'string') return answer(STATUS.REFUSE, refusePayload(wh, NO_TX));
    return answer(STATUS.OK, encodePrepareAnswer(wh, this.prepareEntries(block)));
  }

  // The work header, or the code that says why the header cannot have one.
  // The codes are the ones validateHeader gives for the same fields.
  // Protocol 2, a block that carries a proof: the 80 bytes are the parent header of the proof,
  // and a proof that does not parse gives bad-auxpow.
  private workHeaderOrCode(block: Block): Bytes | string {
    const h = block.header;
    if (h.timestamp >= U32_LIMIT) return 'time-over-u32';
    if (h.nonce >= BigInt(U32_LIMIT)) return 'nonce-over-u32';
    if (h.difficulty < 1n) return 'bad-difficulty';
    if (block.auxpow !== undefined) {
      try {
        return parseAuxPow(block.auxpow).parentHeader;
      } catch (e) {
        return codeOf(e);
      }
    }
    try {
      return workHeader(h);
    } catch (e) {
      return codeOf(e);
    }
  }

  private apply(payload: Bytes): Answer {
    const req = decodeApply(payload);
    if (!req) return answer(STATUS.BAD);
    if (req.answers.some((b) => b > 1)) return answer(STATUS.BAD);
    let block: Block;
    try {
      block = this.parse(req.block);
    } catch (e) {
      return answer(STATUS.REFUSE, refusePayload(codeOf(e), NO_TX));
    }
    if (req.answers.length !== block.txs.length) return answer(STATUS.BAD);

    // Self checks. With sigsInside 'none' every stream we make carries the true host answers.
    // In the other modes a recomputed byte may lie (it is replaced), and so may a byte of an
    // entry with no key (unknown-key comes before that signature is looked at). A trusted
    // byte of an entry with a key may lie only as 0 for a good signature: the block is then
    // refused with bad-signature at that transaction, as the checker does. A trusted 1 for a
    // bad signature would need applyBlock to skip a check, which src/core has no way to do.
    const truth = this.trueAnswers(block);
    const used = this.usedAnswers(block, req.answers);
    const entries = this.sigsInside === 'none' ? [] : this.prepareEntries(block);
    let target = block;
    for (let i = 0; i < truth.length; i++) {
      if (truth[i] === used[i]) continue;
      if (this.sigsInside === 'none') throw new Error(`APPLY carries signature answer ${req.answers[i]} for transaction ${i}, the truth is ${truth[i]}`);
      const e = entries[i];
      if (this.recomputes(e)) throw new Error(`transaction ${i}: the entry verify gives ${used[i]}, verifyTxSignature gives ${truth[i]}`);
      if (!e.key) continue;
      if (used[i] === 1) throw new Error(`APPLY trusts answer 1 for a bad signature at transaction ${i}: the reference cannot model it`);
      // A trusted 0 for a good signature: hand applyBlock a copy whose signature fails at the same place.
      if (target === block) target = { header: block.header, txs: block.txs.slice() };
      target.txs[i] = spoilSignature(this.params, block.txs[i], e.key);
    }
    // The puzzle hash: the given powHash is ignored on every network.
    // validateHeader computes the real hash of the work header and judges that one.
    const now = req.now > SAFE ? Number.POSITIVE_INFINITY : Number(req.now);
    try {
      if (this.v2) judgeHeader(this.params, block.header, block.auxpow, this.headers(), now);
      else validateHeader(this.params, block.header, { prevHeaders: this.headers(), now });
    } catch (e) {
      return answer(STATUS.REFUSE, refusePayload(codeOf(e), NO_TX));
    }
    try {
      validateBlockBody(this.params, block);
    } catch (e) {
      return answer(STATUS.REFUSE, refusePayload(codeOf(e), NO_TX));
    }

    let delta: StateDelta;
    try {
      delta = applyBlock(this.params, target, this.reader());
    } catch (e) {
      const code = codeOf(e);
      if (BLOCK_LEVEL_APPLY_CODES.has(code)) return answer(STATUS.REFUSE, refusePayload(code, NO_TX));
      const index = this.failingIndex(target, code);
      if (this.overflows(block, index, false)) return answer(STATUS.OVERFLOW);
      return answer(STATUS.REFUSE, refusePayload(code, index));
    }
    if (target !== block) throw new Error('a block with a spoiled signature applied');
    if (this.overflows(block, block.txs.length, true, delta)) return answer(STATUS.OVERFLOW);
    return this.commit(block, delta);
  }

  // The index of the transaction whose rule failed: the shortest prefix of the
  // block that applyBlock refuses ends with it. A prefix that applies means
  // every transaction in it passed, so the search is a plain bisection.
  private failingIndex(block: Block, code: string): number {
    let lo = 1;
    let hi = block.txs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.prefixFails(block, mid)) hi = mid;
      else lo = mid + 1;
    }
    const again = this.prefixError(block, lo);
    if (again !== code) throw new Error(`prefix search found ${again} at transaction ${lo - 1}, the block gave ${code}`);
    return lo - 1;
  }

  private prefixError(block: Block, k: number): string | null {
    try {
      applyBlock(this.params, { header: block.header, txs: block.txs.slice(0, k) }, this.reader());
      return null;
    } catch (e) {
      return codeOf(e);
    }
  }

  private prefixFails(block: Block, k: number): boolean {
    return this.prefixError(block, k) !== null;
  }

  // OVERFLOW: walks the first `count` transactions in order, the way applyTx
  // moves coins, and reports whether a balance would pass 2^64 - 1. With
  // withMiner set it adds the miner's credit at the end. Only balances can
  // pass the limit: numbers stay below 2^53, fees and released are 128 bit.
  // With a delta it also checks that its own arithmetic gives the node's balances.
  private overflows(block: Block, count: number, withMiner: boolean, delta?: StateDelta): boolean {
    const bal = new Map<string, bigint>();
    const get = (a: Bytes) => bal.get(toHex(a)) ?? this.account(a).balance;
    let fees = 0n;
    let over = false;
    for (let i = 0; i < count; i++) {
      const tx = block.txs[i];
      const fee = isRelease(tx) ? 0n : tx.fee;
      const from = txSender(tx);
      bal.set(toHex(from), get(from) - tx.amount - fee);
      const to = get(tx.to) + tx.amount;
      bal.set(toHex(tx.to), to);
      fees += fee;
      if (to > U64_MAX) over = true;
    }
    if (withMiner && delta) {
      const add = delta.subsidy + delta.fees;
      if (add > 0n) {
        const m = get(block.header.miner) + add;
        bal.set(toHex(block.header.miner), m);
        if (m > U64_MAX) over = true;
      }
      if (fees !== delta.fees) throw new Error('fee sum differs from the node');
      for (const [k, v] of bal) {
        if (delta.accounts.get(k)?.balance !== v) throw new Error(`balance of ${k} differs from the node`);
      }
    }
    return over;
  }

  private commit(block: Block, delta: StateDelta): Answer {
    const undo: Undo = { accounts: new Map(), keys: [], burns: [] };
    for (const [k, v] of delta.accounts) {
      if (!undo.accounts.has(k)) undo.accounts.set(k, this.accounts.get(k));
      this.accounts.set(k, v);
    }
    for (const [k, v] of delta.keys) {
      if (this.keys.has(k)) throw new Error('the node stored a key twice');
      this.keys.set(k, v);
      undo.keys.push(k);
    }
    for (const b of delta.burns) {
      if (this.burns.has(b)) throw new Error('the node used a burn twice');
      this.burns.add(b);
      undo.burns.push(b);
    }
    const parent = this.chain[this.chain.length - 1];
    const d = blockDigest(
      parent.d,
      block,
      { subsidy: delta.subsidy, fees: delta.fees, released: delta.released, usedBurns: BigInt(this.burns.size) },
      {
        balance: (a) => this.account(a).balance,
        number: (a) => BigInt(this.account(a).nonce),
        storedKey: (a) => this.storedKey(a),
      },
    );
    const id = blockId(block.header);
    const added: string[] = [];
    for (const a of [...block.txs.flatMap((tx) => [txSender(tx), tx.to]), block.header.miner]) {
      const h = toHex(a);
      if (!this.counted.has(h)) {
        this.counted.add(h);
        added.push(h);
      }
    }
    this.chain.push({ header: block.header, id, d, undo, added });
    return answer(STATUS.OK, new Writer().bytes(id).bytes(d).u64(block.header.height).finish());
  }

  private undo(): Answer {
    if (this.chain.length <= 1) return answer(STATUS.REFUSE, refusePayload('no-undo', NO_TX));
    const link = this.chain.pop()!;
    for (const h of link.added) this.counted.delete(h);
    const u = link.undo!;
    for (const [k, v] of u.accounts) {
      if (v === undefined) this.accounts.delete(k);
      else this.accounts.set(k, v);
    }
    for (const k of u.keys) this.keys.delete(k);
    for (const b of u.burns) this.burns.delete(b);
    const tip = this.chain[this.chain.length - 1];
    return answer(STATUS.OK, new Writer().bytes(tip.id).bytes(tip.d).u64(tip.header.height).finish());
  }

  private status(): Answer {
    const tip = this.chain[this.chain.length - 1];
    return answer(
      STATUS.OK,
      new Writer()
        .u64(tip.header.height)
        .bytes(tip.id)
        .bytes(tip.d)
        .u64(this.counted.size)
        .u64(this.keys.size)
        .u64(this.burns.size)
        .finish(),
    );
  }
}

// The whole program on one input: every request gets one answer, and a
// request that the end of the input cuts short gets one BAD, then it stops.
export function runStream(ref: Reference, input: Bytes): Bytes {
  const out: Bytes[] = [];
  let pos = 0;
  while (pos < input.length) {
    if (input.length - pos < 5) {
      out.push(encodeAnswer(answer(STATUS.BAD)));
      break;
    }
    const kind = input[pos];
    const len = new DataView(input.buffer, input.byteOffset + pos + 1, 4).getUint32(0, true);
    if (input.length - pos - 5 < len) {
      out.push(encodeAnswer(answer(STATUS.BAD)));
      break;
    }
    const payload = input.subarray(pos + 5, pos + 5 + len);
    out.push(encodeAnswer(len > MAX_PAYLOAD ? answer(STATUS.BAD) : ref.handle(kind, payload)));
    pos += 5 + len;
  }
  return Buffer.concat(out);
}
