// The merged mining proof, read and checked the way Dogecoin reads and checks its CAuxPow, with
// the differences named below. Steps 2 to 9 of section 1 of docs/design/MERGED_MINING.md.
// Nothing here runs Scrypt or knows a target. The caller hashes parentHeader after checkAuxPow.
//
// Deliberate differences from Dogecoin, decided by the lead on 2026-12-22:
// - The parent coinbase must be in the plain form. Dogecoin also reads the witness form. A relayer
//   could turn a plain coinbase into the witness form and add witness bytes without breaking the
//   proof, so anyone could pad every merge mined block.
// - The mark fabe6d6d is required, exactly once, right before the root. Dogecoin also accepts no
//   mark with the root in the first 20 bytes. With the mark one parent carries one LMEOW block only.
// - Our own limits on the proof, the coinbase and input 0's script, and input 0 must spend nothing.
import { createHash } from 'node:crypto';
import type { Bytes } from './types.ts';
import {
  HASH_BYTES,
  MAX_AUXPOW_BYTES,
  MAX_AUX_BRANCH,
  MAX_PARENT_COINBASE_BYTES,
  MAX_PARENT_COINBASE_SCRIPT_BYTES,
} from './params.ts';
import { ConsensusError } from './errors.ts';

export const PARENT_HEADER_BYTES = 80;
// Dogecoin's pchMergedMiningHeader.
export const MERGED_MINING_MARK: Bytes = Uint8Array.of(0xfa, 0xbe, 0x6d, 0x6d);
// Dogecoin's MAX_SIZE for a CompactSize value.
const MAX_COMPACT_SIZE = 0x0200_0000;
// The smallest input is 32 + 4 + 1 + 4 bytes, the smallest output 8 + 1.
const MIN_INPUT_BYTES = 41;
const MIN_OUTPUT_BYTES = 9;

export interface AuxPow {
  // The parent coinbase transaction, always in the plain form.
  coinbase: Bytes;
  // sha256d of the coinbase, in internal byte order.
  coinbaseTxid: Bytes;
  // Input 0's prevout: 32 bytes of hash, then the index as u32 LE.
  firstPrevout: Bytes;
  // Input 0's scriptSig.
  firstScript: Bytes;
  // Dogecoin's hashBlock. Read and ignored.
  parentHashField: Bytes;
  coinbaseBranch: Bytes[];
  coinbaseIndex: number;
  chainBranch: Bytes[];
  chainIndex: number;
  parentHeader: Bytes;
}

function bad(reason: string): never {
  throw new ConsensusError('bad-auxpow', reason);
}

function sha256d(data: Bytes): Bytes {
  const once = createHash('sha256').update(data).digest();
  return new Uint8Array(createHash('sha256').update(once).digest());
}

// A reader over the proof. `limit` is where the current part must end. While the coinbase is
// read it is the end of the bytes the coinbase may take.
class Cursor {
  readonly b: Bytes;
  pos = 0;
  limit: number;

  constructor(b: Bytes) {
    this.b = b;
    this.limit = b.length;
  }

  left(): number {
    return this.limit - this.pos;
  }

  need(n: number): void {
    if (n > this.limit - this.pos) {
      if (this.limit < this.b.length) bad(`parent coinbase over ${MAX_PARENT_COINBASE_BYTES} bytes`);
      bad('proof too short');
    }
  }

  take(n: number): Bytes {
    this.need(n);
    const at = this.pos;
    this.pos += n;
    return this.b.subarray(at, at + n);
  }

  skip(n: number): void {
    this.need(n);
    this.pos += n;
  }

  u8(): number {
    this.need(1);
    return this.b[this.pos++];
  }

  u16(): number {
    this.need(2);
    const v = this.b[this.pos] | (this.b[this.pos + 1] << 8);
    this.pos += 2;
    return v;
  }

  u32(): number {
    this.need(4);
    const p = this.pos;
    const v = (this.b[p] | (this.b[p + 1] << 8) | (this.b[p + 2] << 16) | (this.b[p + 3] << 24)) >>> 0;
    this.pos += 4;
    return v;
  }

  i32(): number {
    return this.u32() | 0;
  }

  // Dogecoin's ReadCompactSize: the shortest encoding only, and never above MAX_SIZE.
  compactSize(): number {
    const first = this.u8();
    let v: number;
    if (first < 0xfd) {
      v = first;
    } else if (first === 0xfd) {
      v = this.u16();
      if (v < 0xfd) bad('non canonical CompactSize');
    } else if (first === 0xfe) {
      v = this.u32();
      if (v < 0x1_0000) bad('non canonical CompactSize');
    } else {
      this.u32(); // low half
      if (this.u32() === 0) bad('non canonical CompactSize');
      bad('CompactSize too large');
    }
    if (v > MAX_COMPACT_SIZE) bad('CompactSize too large');
    return v;
  }

  // A count of items of at least `each` bytes. It must fit in what remains.
  count(each: number, what: string): number {
    const n = this.compactSize();
    if (n > Math.floor(this.left() / each)) bad(`${what} count ${n} does not fit in the bytes left`);
    return n;
  }

  // CompactSize length, then that many bytes.
  varBytes(): Bytes {
    return this.take(this.compactSize());
  }
}

interface ParsedTx {
  coinbase: Bytes;
  firstPrevout: Bytes;
  firstScript: Bytes;
}

// One Bitcoin transaction in the plain form (transaction.h, UnserializeTransaction).
function readCoinbase(c: Cursor): ParsedTx {
  const start = c.pos;
  c.limit = Math.min(c.b.length, start + MAX_PARENT_COINBASE_BYTES);
  c.skip(4); // version
  const nIn = c.count(MIN_INPUT_BYTES, 'input');
  // An input count of 0 is the marker of the witness form. Dogecoin reads that form. We refuse it.
  if (nIn === 0) bad('parent coinbase in the witness form');
  let firstPrevout: Bytes = new Uint8Array(0);
  let firstScript: Bytes = new Uint8Array(0);
  for (let i = 0; i < nIn; i++) {
    const prevout = c.take(36);
    const len = c.compactSize();
    if (i === 0 && len > MAX_PARENT_COINBASE_SCRIPT_BYTES) {
      bad(`parent coinbase script of ${len} bytes, at most ${MAX_PARENT_COINBASE_SCRIPT_BYTES}`);
    }
    const script = c.take(len);
    c.skip(4); // sequence
    if (i === 0) {
      firstPrevout = prevout.slice();
      firstScript = script.slice();
    }
  }
  const nOut = c.count(MIN_OUTPUT_BYTES, 'output');
  for (let i = 0; i < nOut; i++) {
    c.skip(8); // value
    c.varBytes(); // script
  }
  c.skip(4); // locktime
  const end = c.pos;
  c.limit = c.b.length;
  return { coinbase: c.b.slice(start, end), firstPrevout, firstScript };
}

function readBranch(c: Cursor, what: string): Bytes[] {
  const n = c.compactSize();
  if (n > MAX_AUX_BRANCH) bad(`${what} has ${n} hashes, at most ${MAX_AUX_BRANCH}`);
  if (n > Math.floor(c.left() / HASH_BYTES)) bad(`${what} count ${n} does not fit in the bytes left`);
  const out: Bytes[] = [];
  for (let i = 0; i < n; i++) out.push(c.take(HASH_BYTES).slice());
  return out;
}

// Step 2: the proof parses exactly within the limits.
export function parseAuxPow(proof: Bytes): AuxPow {
  if (!(proof instanceof Uint8Array)) bad('proof must be bytes');
  if (proof.length > MAX_AUXPOW_BYTES) bad(`proof of ${proof.length} bytes, at most ${MAX_AUXPOW_BYTES}`);
  const c = new Cursor(proof);
  const tx = readCoinbase(c);
  const parentHashField = c.take(HASH_BYTES).slice();
  const coinbaseBranch = readBranch(c, 'coinbase branch');
  const coinbaseIndex = c.i32();
  const chainBranch = readBranch(c, 'chain branch');
  const chainIndex = c.i32();
  const parentHeader = c.take(PARENT_HEADER_BYTES).slice();
  if (c.pos !== proof.length) bad(`${proof.length - c.pos} trailing bytes after the proof`);
  return {
    coinbase: tx.coinbase,
    coinbaseTxid: sha256d(tx.coinbase),
    firstPrevout: tx.firstPrevout,
    firstScript: tx.firstScript,
    parentHashField,
    coinbaseBranch,
    coinbaseIndex,
    chainBranch,
    chainIndex,
    parentHeader,
  };
}

// The leaf our block id gives in the chain tree: the id with its bytes reversed. Dogecoin's
// GetHex() of this leaf is then the hex of the id, the text the explorer shows.
export function auxLeafOfBlockId(id: Bytes): Bytes {
  if (!(id instanceof Uint8Array) || id.length !== HASH_BYTES) bad(`block id must be ${HASH_BYTES} bytes`);
  return id.slice().reverse();
}

// Dogecoin's getExpectedIndex, in 32 bit unsigned arithmetic.
export function expectedIndex(nonce: number, chainId: number, height: number): number {
  if (!Number.isInteger(nonce) || nonce < 0 || nonce > 0xffff_ffff) throw new RangeError(`nonce must be a u32: ${nonce}`);
  if (!Number.isInteger(chainId) || chainId < 0 || chainId > 0xffff_ffff) throw new RangeError(`chain id must be a u32: ${chainId}`);
  if (!Number.isInteger(height) || height < 0 || height > MAX_AUX_BRANCH) throw new RangeError(`height must be 0 to ${MAX_AUX_BRANCH}: ${height}`);
  let r = nonce >>> 0;
  r = (Math.imul(r, 1103515245) + 12345) >>> 0;
  r = (r + chainId) >>> 0;
  r = (Math.imul(r, 1103515245) + 12345) >>> 0;
  return r % 2 ** height;
}

// Dogecoin's CheckMerkleBranch: for each hash in turn, an odd index puts it on the left.
export function climb(hash: Bytes, branch: Bytes[], index: number): Bytes {
  if (!Number.isInteger(index) || index < -0x8000_0000 || index > 0x7fff_ffff) throw new RangeError(`index must be an i32: ${index}`);
  let h = hash;
  let ix = index | 0;
  for (const other of branch) {
    const pair = new Uint8Array(h.length + other.length);
    if (ix & 1) {
      pair.set(other, 0);
      pair.set(h, other.length);
    } else {
      pair.set(h, 0);
      pair.set(other, h.length);
    }
    h = sha256d(pair);
    ix >>= 1;
  }
  return h;
}

// The parent version's upper 16 bits, read as Dogecoin does: nVersion >> 16 on an int32.
export function parentChainId(parentHeader: Bytes): number {
  if (parentHeader.length !== PARENT_HEADER_BYTES) bad(`parent header must be ${PARENT_HEADER_BYTES} bytes`);
  const v = parentHeader[0] | (parentHeader[1] << 8) | (parentHeader[2] << 16) | (parentHeader[3] << 24);
  return v >> 16;
}

function indexOf(hay: Bytes, needle: Bytes, from: number): number {
  const last = hay.length - needle.length;
  outer: for (let i = from; i <= last; i++) {
    for (let k = 0; k < needle.length; k++) if (hay[i + k] !== needle[k]) continue outer;
    return i;
  }
  return -1;
}

function readU32(b: Bytes, at: number): number {
  return (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
}

// Steps 2 to 9. `leaf` is the 32 bytes that go into the chain tree: for an LMEOW block that is
// auxLeafOfBlockId(blockId). Returns the parsed proof. The work check is the caller's.
export function checkAuxPow(leaf: Bytes, chainId: number, proof: Bytes): AuxPow {
  if (!(leaf instanceof Uint8Array) || leaf.length !== HASH_BYTES) bad(`leaf must be ${HASH_BYTES} bytes`);
  if (!Number.isInteger(chainId) || chainId < 0 || chainId > 0xffff) bad(`chain id must be 0 to 65535: ${chainId}`);
  const a = parseAuxPow(proof);

  // 3
  if (a.coinbaseIndex !== 0) bad('AuxPow is not a generate');
  // 4
  if (parentChainId(a.parentHeader) === chainId) bad('Aux POW parent has our chain ID');
  // 5 is enforced by the parse, before the branch is read into memory.
  // 6. The parse refuses an empty input list, so input 0 exists.
  for (let i = 0; i < 32; i++) if (a.firstPrevout[i] !== 0) bad('parent coinbase input 0 spends a real output');
  if (readU32(a.firstPrevout, 32) !== 0xffff_ffff) bad('parent coinbase input 0 spends a real output');
  // 7
  const root = climb(leaf, a.chainBranch, a.chainIndex);
  const rootInScript = root.slice().reverse();
  // 8
  const parentRoot = a.parentHeader.subarray(36, 68);
  const got = climb(a.coinbaseTxid, a.coinbaseBranch, a.coinbaseIndex);
  for (let i = 0; i < HASH_BYTES; i++) if (got[i] !== parentRoot[i]) bad('Aux POW merkle root incorrect');
  // 9
  const script = a.firstScript;
  const head = indexOf(script, MERGED_MINING_MARK, 0);
  const at = indexOf(script, rootInScript, 0);
  if (at < 0) bad('Aux POW missing chain merkle root in parent coinbase');
  // Dogecoin accepts no mark with the root in the first 20 bytes. We refuse it.
  if (head < 0) bad('no merged mining mark in the parent coinbase');
  if (indexOf(script, MERGED_MINING_MARK, head + 1) >= 0) bad('Multiple merged mining headers in coinbase');
  if (head + MERGED_MINING_MARK.length !== at) bad('Merged mining header is not just before chain merkle root');
  const after = at + HASH_BYTES;
  if (script.length - after < 8) bad('Aux POW missing chain merkle tree size and nonce in parent coinbase');
  const size = readU32(script, after);
  const nonce = readU32(script, after + 4);
  const height = a.chainBranch.length;
  if (size !== 2 ** height) bad('Aux POW merkle branch size does not match parent coinbase');
  if (a.chainIndex !== expectedIndex(nonce, chainId, height)) bad('Aux POW wrong index');
  return a;
}
