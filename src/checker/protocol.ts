// The byte protocol between the host and lmeow-check. See rattle/CHECKER.md.
// All numbers are little endian.
import type { Bytes, Params } from '../core/index.ts';
import { HEADER_BYTES, Reader, Writer, everydayKeyHash, founderKeys, genesisBlock, serializeHeader } from '../core/index.ts';

// HELLO is protocol 2 only. A program of protocol 1 answers it BAD, as any unknown kind.
export const KIND = { INIT: 1, PREPARE: 2, APPLY: 3, UNDO: 4, STATUS: 5, HELLO: 6 } as const;
export const STATUS = { OK: 0, REFUSE: 1, BAD: 2, OVERFLOW: 3 } as const;
export const NO_TX = 0xffffffff;
export const U64_MAX = (1n << 64n) - 1n;

// Protocol 1 is the program of launch day. Protocol 2 knows merged mining and the guard.
// A host speaks protocol 2 only when its network has a switch height (src/checker/NOTES.md).
export const PROTOCOL_V2 = 2;

// The refusal codes of protocol 1 (CHECKER.md), name to byte. This table does not change.
export const CODES: Readonly<Record<string, number>> = Object.freeze({
  'bad-block': 1,
  'bad-encoding': 2,
  'trailing-bytes': 3,
  'bad-tx-version': 4,
  'bad-tx-type': 5,
  'bad-tx-field': 6,
  'bad-version': 7,
  'time-over-u32': 8,
  'nonce-over-u32': 9,
  'bad-height': 10,
  'bad-prev': 11,
  'time-too-old': 12,
  'time-too-new': 13,
  'bad-difficulty': 14,
  'bad-pow': 15,
  'bad-txroot': 16,
  'body-too-large': 17,
  'too-many-releases': 18,
  'duplicate-tx': 19,
  'bad-tx-size': 21,
  'bad-nonce': 22,
  'zero-amount': 23,
  'amount-overflow': 24,
  'to-reserve': 25,
  'release-not-reserve': 26,
  'bad-release-amount': 27,
  'bad-fee': 28,
  'memo-too-long': 29,
  'reserve-transfer': 30,
  'wrong-era': 31,
  'bad-signature': 32,
  'unknown-key': 33,
  'burn-reused': 34,
  'insufficient-balance': 35,
  'miner-is-reserve': 36,
  'no-undo': 40,
});

// The codes protocol 2 adds. bad-block (1) and bad-nonce (22) keep their bytes and gain
// meanings: bad-block also for a frame that cannot be read, bad-nonce also for a merge mined
// header whose nonce is not 0 (then with place 0xffffffff).
export const AUX_CODES: Readonly<Record<string, number>> = Object.freeze({
  'late-legacy-block': 41,
  'bad-chain-id': 42,
  'bad-auxpow': 43,
});

// Both tables. Every name and every byte is used once.
export const ALL_CODES: Readonly<Record<string, number>> = Object.freeze({ ...CODES, ...AUX_CODES });

const NAMES = new Map<number, string>(Object.entries(ALL_CODES).map(([k, v]) => [v, k]));

// Throws for a name that is not in the table. Such a name is a fault in the table.
export function codeByte(name: string): number {
  const v = ALL_CODES[name];
  if (v === undefined) throw new Error(`refusal code ${name} is not in the code table of CHECKER.md`);
  return v;
}

export function codeName(byte: number): string | undefined {
  return NAMES.get(byte);
}

export interface Frame {
  kind: number;
  payload: Bytes;
}

// A request and an answer have the same shape: one byte, a u32 length, the payload.
export function encodeFrame(kind: number, payload: Bytes = new Uint8Array(0)): Bytes {
  return new Writer().u8(kind).u32(payload.length).bytes(payload).finish();
}

// Splits a stream into frames. Throws if the stream ends inside a frame.
export function decodeFrames(stream: Bytes): Frame[] {
  const out: Frame[] = [];
  const r = new Reader(stream);
  while (!r.done()) {
    const kind = r.u8();
    const len = r.u32();
    out.push({ kind, payload: r.bytes(len) });
  }
  return out;
}

export function refusePayload(code: string, txIndex: number): Bytes {
  return new Writer().u8(codeByte(code)).u32(txIndex).finish();
}

// ---- INIT ----

export interface InitSettings {
  magic: Bytes;
  pow: number;
  targetBlockTime: bigint;
  minDifficulty: bigint;
  blockReward: bigint;
  halvingInterval: bigint;
  slowStartBlocks: bigint;
  premine: bigint;
  pawsPerTicketUnit: bigint;
  maxReleasesPerBlock: number;
  maxBlockBodyBytes: number;
  maxMemoBytes: number;
  difficultyWindow: number;
  medianTimeSpan: number;
  futureTimeLimit: bigint;
  hasSwitch: number;
  backupSwitchHeight: bigint;
  reserveAddress: Bytes;
  masterKeyHash: Bytes;
  genesisHeader: Bytes;
  // Protocol 2 only: the two fields after the first block's header. Null for a protocol 1 INIT.
  aux: { switchHeight: bigint; chainId: number } | null;
}

// The INIT payload of a network: its settings and the header of its first block.
// With a switch height the payload ends with u64 auxSwitchHeight and u32 auxChainId (protocol 2).
// Without one it is the protocol 1 payload, byte for byte.
export function encodeInit(params: Params): Bytes {
  const { masterPubKey, reserveAddress } = founderKeys(params);
  const magic = new TextEncoder().encode(params.magic);
  const w = new Writer()
    .u8(magic.length)
    .bytes(magic)
    .u8(params.pow === 'scrypt' ? 0 : 1)
    .u64(params.targetBlockTime)
    .u128(params.minDifficulty)
    .u64(params.blockReward)
    .u64(params.halvingInterval)
    .u64(params.slowStartBlocks)
    .u64(params.premine)
    .u64(params.pawsPerTicketUnit)
    .u32(params.maxReleasesPerBlock)
    .u32(params.maxBlockBodyBytes)
    .u32(params.maxMemoBytes)
    .u32(params.difficultyWindow)
    .u32(params.medianTimeSpan)
    .u64(params.futureTimeLimit)
    .u8(params.backupSwitchHeight === null ? 0 : 1)
    .u64(params.backupSwitchHeight ?? 0)
    .bytes(reserveAddress)
    .bytes(everydayKeyHash(masterPubKey))
    .bytes(serializeHeader(genesisBlock(params).header));
  if (params.auxSwitchHeight !== null) w.u64(params.auxSwitchHeight).u32(params.auxChainId);
  return w.finish();
}

// Reads an INIT payload into its fields. Returns null when the payload has the wrong shape.
// The value rules (ranges, the first block's extra) are checked by the caller.
export function decodeInit(payload: Bytes): InitSettings | null {
  try {
    const r = new Reader(payload);
    const len = r.u8();
    const s: InitSettings = {
      magic: r.bytes(len),
      pow: r.u8(),
      targetBlockTime: r.u64(),
      minDifficulty: r.u128(),
      blockReward: r.u64(),
      halvingInterval: r.u64(),
      slowStartBlocks: r.u64(),
      premine: r.u64(),
      pawsPerTicketUnit: r.u64(),
      maxReleasesPerBlock: r.u32(),
      maxBlockBodyBytes: r.u32(),
      maxMemoBytes: r.u32(),
      difficultyWindow: r.u32(),
      medianTimeSpan: r.u32(),
      futureTimeLimit: r.u64(),
      hasSwitch: r.u8(),
      backupSwitchHeight: r.u64(),
      reserveAddress: r.bytes(32),
      masterKeyHash: r.bytes(32),
      genesisHeader: r.bytes(HEADER_BYTES),
      aux: null,
    };
    if (!r.done()) {
      s.aux = { switchHeight: r.u64(), chainId: r.u32() };
      if (!r.done()) return null;
    }
    return s;
  } catch {
    return null;
  }
}

// ---- HELLO (protocol 2) ----

// The answer to HELLO is u32 protocol. decodeHelloAnswer gives null when it is not exactly 4 bytes.
export function encodeHelloAnswer(protocol: number = PROTOCOL_V2): Bytes {
  return new Writer().u32(protocol).finish();
}

export function decodeHelloAnswer(payload: Bytes): number | null {
  if (payload.length !== 4) return null;
  return new Reader(payload).u32();
}

// ---- APPLY ----

export interface ApplyRequest {
  now: bigint;
  powHash: Bytes;
  answers: Bytes;
  block: Bytes;
}

export function encodeApply(now: bigint, powHash: Bytes, answers: ArrayLike<number>, block: Bytes): Bytes {
  if (powHash.length !== 32) throw new Error('powHash must be 32 bytes');
  return new Writer().u64(now).bytes(powHash).u32(answers.length).bytes(Uint8Array.from(answers)).bytes(block).finish();
}

// Null when the payload is too short for its own count.
export function decodeApply(payload: Bytes): ApplyRequest | null {
  if (payload.length < 8 + 32 + 4) return null;
  const r = new Reader(payload);
  const now = r.u64();
  const powHash = r.bytes(32);
  const n = r.u32();
  if (payload.length - 44 < n) return null;
  const answers = r.bytes(n);
  return { now, powHash, answers, block: payload.slice(44 + n) };
}

// ---- PREPARE answer ----

export interface PrepareEntry {
  scheme: number;
  key: Bytes | null;
  message: Bytes;
  signature: Bytes;
}

export function encodePrepareAnswer(workHeader: Bytes, entries: PrepareEntry[]): Bytes {
  const w = new Writer().bytes(workHeader).u32(entries.length);
  for (const e of entries) {
    w.u8(e.scheme).u8(e.key ? 1 : 0);
    if (e.key) w.bytes(e.key);
    w.bytes(e.message).bytes(e.signature);
  }
  return w.finish();
}

export function decodePrepareAnswer(payload: Bytes): { workHeader: Bytes; entries: PrepareEntry[] } {
  const r = new Reader(payload);
  const workHeader = r.bytes(80);
  const n = r.u32();
  const entries: PrepareEntry[] = [];
  for (let i = 0; i < n; i++) {
    const scheme = r.u8();
    const hasKey = r.u8();
    const key = hasKey ? r.bytes(scheme === 0 ? 1952 : 48) : null;
    const message = r.bytes(32);
    const signature = r.bytes(scheme === 0 ? 3309 : 16224);
    entries.push({ scheme, key, message, signature });
  }
  r.assertDone();
  return { workHeader, entries };
}
