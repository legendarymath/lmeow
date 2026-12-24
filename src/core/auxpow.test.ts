import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, scryptSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { Bytes } from './types.ts';
import { ConsensusError } from './errors.ts';
import { MAX_AUXPOW_BYTES, MAX_PARENT_COINBASE_BYTES, MAX_PARENT_COINBASE_SCRIPT_BYTES } from './params.ts';
import {
  auxLeafOfBlockId,
  checkAuxPow,
  climb,
  expectedIndex,
  MERGED_MINING_MARK,
  parentChainId,
  parseAuxPow,
} from './auxpow.ts';

// Test helpers. Everything here is test code. Hashes stand in for randomness, so every run is the same.

const sha256 = (b: Bytes): Bytes => new Uint8Array(createHash('sha256').update(b).digest());
const sha256d = (b: Bytes): Bytes => sha256(sha256(b));
const hex = (h: string): Bytes => new Uint8Array(Buffer.from(h, 'hex'));
const toHex = (b: Bytes): string => Buffer.from(b).toString('hex');
const rev = (b: Bytes): Bytes => b.slice().reverse();
const cat = (...parts: Bytes[]): Bytes => new Uint8Array(Buffer.concat(parts));
const u32 = (n: number): Bytes => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return new Uint8Array(b); };
const filler = (tag: string, n: number): Bytes => {
  const out = new Uint8Array(n);
  for (let i = 0; i * 32 < n; i++) out.set(sha256(new TextEncoder().encode(`${tag}/${i}`)).subarray(0, Math.min(32, n - i * 32)), i * 32);
  return out;
};
const hashes = (tag: string, n: number): Bytes[] => Array.from({ length: n }, (_, i) => sha256(new TextEncoder().encode(`${tag}#${i}`)));

// CompactSize, canonical or in a wider form than needed.
type Wide = 'fd' | 'fe' | 'ff';
function cs(n: number, wide?: Wide): Bytes {
  if (wide === 'fd') return cat(Uint8Array.of(0xfd), Uint8Array.of(n & 0xff, (n >> 8) & 0xff));
  if (wide === 'fe') return cat(Uint8Array.of(0xfe), u32(n));
  if (wide === 'ff') return cat(Uint8Array.of(0xff), u32(n), u32(0));
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
  return cat(Uint8Array.of(0xfe), u32(n));
}

// The places a CompactSize occurs in a proof.
type Place = 'nIn' | 'script' | 'nOut' | 'outScript' | 'witItems' | 'witLen' | 'cbBranch' | 'chainBranch';
const PLACES: Place[] = ['nIn', 'script', 'nOut', 'outScript', 'witItems', 'witLen', 'cbBranch', 'chainBranch'];
interface Wider { place: Place; wide: Wide }
const at = (w: Wider | undefined, p: Place): Wide | undefined => (w && w.place === p ? w.wide : undefined);

const NULL_PREVOUT = cat(new Uint8Array(32), u32(0xffffffff));

interface CoinbaseOpts {
  script: Bytes;
  prevout?: Bytes;
  outputs?: Bytes[];
  witness?: Bytes[][] | null; // one stack per input, null for the plain form
  noInputs?: boolean; // witness form with an empty input list
  flag?: number;
  // A second input. With first set it becomes input 0 and the main script moves to input 1.
  extraInput?: { prevout: Bytes; script: Bytes; first?: boolean };
  wider?: Wider;
}

// A coinbase in the plain form and in the form the proof carries.
function buildCoinbase(o: CoinbaseOpts): { plain: Bytes; carried: Bytes } {
  const version = u32(1);
  const inputs = o.noInputs
    ? cs(0, at(o.wider, 'nIn'))
    : o.extraInput
      ? (() => {
          const main = cat(o.prevout ?? NULL_PREVOUT, cs(o.script.length), o.script, u32(0xffffffff));
          const x = o.extraInput;
          const extra = cat(x.prevout, cs(x.script.length), x.script, u32(0xffffffff));
          return cat(cs(2), x.first ? extra : main, x.first ? main : extra);
        })()
      : cat(cs(1, at(o.wider, 'nIn')), o.prevout ?? NULL_PREVOUT, cs(o.script.length, at(o.wider, 'script')), o.script, u32(0xffffffff));
  const outs = o.outputs ?? [hex('76a9145da2560b857f5ba7874de4a1173e67b4d509c46688ac')];
  const outputs = cat(cs(outs.length, at(o.wider, 'nOut')), ...outs.map((s) => cat(new Uint8Array(8).fill(1), cs(s.length, at(o.wider, 'outScript')), s)));
  const lock = u32(0);
  const plain = cat(version, inputs, outputs, lock);
  if (!o.witness && !o.noInputs) return { plain, carried: plain };
  const stacks = o.witness ?? [];
  const wit = cat(...stacks.map((st) => cat(cs(st.length, at(o.wider, 'witItems')), ...st.map((it) => cat(cs(it.length, at(o.wider, 'witLen')), it)))));
  return { plain, carried: cat(version, Uint8Array.of(0, o.flag ?? 1), inputs, outputs, wit, lock) };
}

interface ProofOpts {
  coinbase: { plain: Bytes; carried: Bytes };
  hashField?: Bytes;
  cbBranch?: Bytes[];
  cbIndex?: number;
  chainBranch: Bytes[];
  chainIndex: number;
  parentVersion?: number;
  wider?: Wider;
}

function buildProof(o: ProofOpts): Bytes {
  const cbBranch = o.cbBranch ?? hashes('cb', 2);
  const root = climb(sha256d(o.coinbase.plain), cbBranch, 0);
  const parent = cat(u32(o.parentVersion ?? 0x20000000), filler('prev', 32), root, u32(1_700_000_000), u32(0x1b01a7f2), u32(12345));
  return cat(
    o.coinbase.carried,
    o.hashField ?? filler('hashBlock', 32),
    cs(cbBranch.length, at(o.wider, 'cbBranch')),
    ...cbBranch,
    u32(o.cbIndex ?? 0),
    cs(o.chainBranch.length, at(o.wider, 'chainBranch')),
    ...o.chainBranch,
    u32(o.chainIndex),
    parent,
  );
}

const CHAIN = 77;
const LEAF = auxLeafOfBlockId(sha256(new TextEncoder().encode('an LMEOW block id')));

interface MadeUp {
  slots?: number; // tree size, a power of two
  nonce?: number;
  form?: 'mark' | 'nomark';
  prefix?: Bytes; // bytes before the mark, or before the root without a mark
  between?: Bytes; // bytes between the mark and the root
  size?: number; // size written into the script
  scriptNonce?: number; // nonce written into the script
  tail?: Bytes; // bytes after size and nonce
  cut?: number; // bytes to drop from the end of size and nonce
  leaf?: Bytes;
  chainIndex?: number;
  witness?: Bytes[][] | null;
  prevout?: Bytes;
  outputs?: Bytes[];
  parentVersion?: number;
  cbIndex?: number;
  cbBranch?: Bytes[];
  wider?: Wider;
  noInputs?: boolean;
  flag?: number;
  rootFirst?: boolean; // the root also stands before the mark
  chainId?: number;
  extraInput?: { prevout: Bytes; script: Bytes; first?: boolean };
}

function madeUp(m: MadeUp = {}): { proof: Bytes; plain: Bytes; carried: Bytes } {
  const slots = m.slots ?? 8;
  const h = Math.log2(slots);
  const nonce = m.nonce ?? 7;
  const branch = hashes('chain', h);
  const index = m.chainIndex ?? expectedIndex(nonce, m.chainId ?? CHAIN, h);
  const root = climb(m.leaf ?? LEAF, branch, index);
  const sizeAndNonce = cat(u32(m.size ?? slots), u32(m.scriptNonce ?? nonce));
  const trailer = sizeAndNonce.subarray(0, 8 - (m.cut ?? 0));
  const prefix = m.rootFirst ? cat(hex('01'), rev(root)) : m.prefix ?? hex('0350c90d');
  const script = m.form === 'nomark'
    ? cat(prefix, rev(root), trailer, m.tail ?? new Uint8Array(0))
    : cat(prefix, MERGED_MINING_MARK, m.between ?? new Uint8Array(0), rev(root), trailer, m.tail ?? hex('0d2f6e6f64655374726174756d2f'));
  const coinbase = buildCoinbase({ script, witness: m.witness, prevout: m.prevout, outputs: m.outputs, wider: m.wider, noInputs: m.noInputs, flag: m.flag, extraInput: m.extraInput });
  const proof = buildProof({ coinbase, chainBranch: branch, chainIndex: index, parentVersion: m.parentVersion, cbIndex: m.cbIndex, cbBranch: m.cbBranch, wider: m.wider });
  return { proof, ...coinbase };
}

function refused(f: () => unknown, reason: RegExp, label = ''): void {
  assert.throws(f, (e: unknown) => {
    assert.ok(e instanceof ConsensusError, `${label} expected a ConsensusError, got ${String(e)}`);
    assert.equal(e.code, 'bad-auxpow', label);
    assert.match(e.message, reason, label);
    return true;
  });
}

// The nine real Dogecoin proofs.

interface Fixture {
  name: string;
  header: string;
  proof: string;
  bits: number;
  coinbaseBytes: number;
  coinbaseScriptBytes: number;
  coinbaseBranch: number;
  chainBranch: number;
  chainIndex: number;
  treeSize: number;
  treeNonce: number;
  parentVersion: number;
  markAt: number;
  rootAt: number;
}

const DIR = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'tests', 'vectors', 'doge_auxpow');
const FIXTURES: Fixture[] = readdirSync(DIR).filter((f) => f.endsWith('.json')).sort().map((f) => ({ name: f, ...JSON.parse(readFileSync(join(DIR, f), 'utf8')) }));

function targetFromBits(bits: number): bigint {
  const size = bits >>> 24;
  const mant = BigInt(bits & 0x007fffff);
  return size <= 3 ? mant >> BigInt(8 * (3 - size)) : mant << BigInt(8 * (size - 3));
}
const leInt = (b: Bytes): bigint => BigInt('0x' + toHex(rev(b)));
const scryptMeets = (parent: Bytes, bits: number): boolean => leInt(new Uint8Array(scryptSync(parent, parent, 32, { N: 1024, r: 1, p: 1 }))) <= targetFromBits(bits);

// Offsets inside a real proof, found from the parse.
function layout(f: Fixture) {
  const proof = hex(f.proof);
  const a = parseAuxPow(proof);
  const scriptAt = 4 + 1 + 36 + 1; // version, one input, prevout, a script length below 253
  assert.equal(a.coinbase[4], 1);
  assert.equal(a.coinbase[41], a.firstScript.length);
  assert.ok(a.firstScript.length < 0xfd);
  const hashField = a.coinbase.length;
  const cbBranch = hashField + 32 + 1;
  const cbIndex = cbBranch + 32 * a.coinbaseBranch.length;
  const chainBranch = cbIndex + 4 + 1;
  const chainIndex = chainBranch + 32 * a.chainBranch.length;
  const parent = chainIndex + 4;
  assert.equal(parent + 80, proof.length);
  return { proof, a, scriptAt, hashField, cbBranch, cbIndex, chainBranch, chainIndex, parent };
}

function flip(b: Bytes, i: number): Bytes {
  const c = b.slice();
  c[i] ^= 0x01;
  return c;
}

test('there are nine real proofs', () => {
  assert.equal(FIXTURES.length, 9);
});

test('every real proof is accepted with chain id 98 and its parent meets the target from bits', () => {
  for (const f of FIXTURES) {
    const leaf = sha256d(hex(f.header));
    const a = checkAuxPow(leaf, 98, hex(f.proof));
    assert.ok(scryptMeets(a.parentHeader, f.bits), f.name);
    assert.equal(a.coinbase.length, f.coinbaseBytes, f.name);
    assert.equal(a.firstScript.length, f.coinbaseScriptBytes, f.name);
    assert.equal(a.coinbaseBranch.length, f.coinbaseBranch, f.name);
    assert.equal(a.chainBranch.length, f.chainBranch, f.name);
    assert.equal(a.chainIndex, f.chainIndex, f.name);
    assert.equal(a.coinbaseIndex, 0, f.name);
    assert.equal(Buffer.from(a.parentHeader).readUInt32LE(0), f.parentVersion, f.name);
    // Size and nonce are read after the root, which the parse output gives.
    const rootInScript = rev(climb(leaf, a.chainBranch, a.chainIndex));
    const rootAt = Buffer.from(a.firstScript).indexOf(Buffer.from(rootInScript));
    assert.equal(rootAt, f.rootAt, f.name);
    const s = Buffer.from(a.firstScript);
    assert.equal(s.readUInt32LE(rootAt + 32), f.treeSize, f.name);
    assert.equal(s.readUInt32LE(rootAt + 36), f.treeNonce, f.name);
    assert.equal(f.treeSize, 2 ** f.chainBranch, f.name);
    // The txid is sha256d of the coinbase, which is in the plain form here.
    assert.equal(toHex(a.coinbaseTxid), toHex(sha256d(a.coinbase)), f.name);
  }
});

test('a real proof is refused after one changed byte in each checked place', () => {
  for (const f of FIXTURES) {
    const leaf = sha256d(hex(f.header));
    const L = layout(f);
    // Mark, root, size and nonce sit inside the coinbase, so a flip there changes the txid. The parent
    // merkle root is computed again after the flip, so step 9 is what refuses, not step 8.
    const inScript: [string, number, RegExp | null][] = [];
    for (let i = 0; i < 4; i++) inScript.push([`mark ${i}`, L.scriptAt + f.markAt + i, /no merged mining mark/]);
    for (let i = 0; i < 32; i++) inScript.push([`root ${i}`, L.scriptAt + f.rootAt + i, /missing chain merkle root/]);
    for (let i = 0; i < 4; i++) inScript.push([`size ${i}`, L.scriptAt + f.rootAt + 32 + i, /size does not match/]);
    for (let i = 0; i < 4; i++) {
      const at = L.scriptAt + f.rootAt + 36 + i;
      const changed = flip(L.proof, at);
      const nonce = Buffer.from(changed).readUInt32LE(L.scriptAt + f.rootAt + 36);
      // A changed nonce that gives the same slot is accepted, as in Dogecoin. In a tree of one slot
      // every nonce gives slot 0.
      const same = expectedIndex(nonce, 98, f.chainBranch) === f.chainIndex;
      inScript.push([`nonce ${i}`, at, same ? null : /wrong index/]);
    }
    for (const [label, i, reason] of inScript) {
      const changed = flip(L.proof, i);
      const cb = changed.subarray(0, L.a.coinbase.length);
      changed.set(climb(sha256d(cb), L.a.coinbaseBranch, 0), L.parent + 36);
      if (reason) refused(() => checkAuxPow(leaf, 98, changed), reason, `${f.name} ${label}`);
      else {
        checkAuxPow(leaf, 98, changed);
      }
    }
    const places: [string, number][] = [];
    for (let k = 0; k < L.a.coinbaseBranch.length; k++) for (const i of [0, 17, 31]) places.push([`coinbase branch ${k} byte ${i}`, L.cbBranch + 32 * k + i]);
    for (let k = 0; k < L.a.chainBranch.length; k++) for (const i of [0, 17, 31]) places.push([`chain branch ${k} byte ${i}`, L.chainBranch + 32 * k + i]);
    for (let i = 0; i < 4; i++) places.push([`coinbase index ${i}`, L.cbIndex + i]);
    for (let i = 0; i < 4; i++) places.push([`chain index ${i}`, L.chainIndex + i]);
    for (let i = 0; i < 32; i++) places.push([`parent merkle root ${i}`, L.parent + 36 + i]);
    for (const [label, i] of places) {
      assert.throws(() => checkAuxPow(leaf, 98, flip(L.proof, i)), (e: unknown) => e instanceof ConsensusError && e.code === 'bad-auxpow', `${f.name} ${label}`);
    }
  }
});

test('a real proof with chain id 99 is refused, except in a tree of one slot', () => {
  for (const f of FIXTURES) {
    const leaf = sha256d(hex(f.header));
    if (f.chainBranch === 0) {
      // A tree of one slot has a single place, index 0, for every chain id. 2^0 is 1 and any
      // number modulo 1 is 0. So the proof is accepted for 99 as well. A one slot tree commits
      // to one chain only, so nothing is shared.
      assert.equal(expectedIndex(f.treeNonce, 99, 0), 0);
      checkAuxPow(leaf, 99, hex(f.proof));
    } else {
      refused(() => checkAuxPow(leaf, 99, hex(f.proof)), /wrong index/, f.name);
    }
  }
  assert.ok(FIXTURES.some((f) => f.chainBranch === 0), 'one real proof has a tree of one slot');
});

test('the ignored 32 byte field changes nothing', () => {
  for (const f of FIXTURES) {
    const leaf = sha256d(hex(f.header));
    const L = layout(f);
    for (const i of [0, 1, 15, 31]) checkAuxPow(leaf, 98, flip(L.proof, L.hashField + i));
    const zeroed = L.proof.slice();
    zeroed.fill(0, L.hashField, L.hashField + 32);
    checkAuxPow(leaf, 98, zeroed);
  }
});

test('a changed parent byte outside the merkle root passes checkAuxPow and fails the work check', () => {
  // checkAuxPow does not hash the parent for work. The work check of the consensus code does,
  // and with any changed byte of the 80 the Scrypt hash misses the target.
  for (const f of FIXTURES) {
    const leaf = sha256d(hex(f.header));
    const L = layout(f);
    for (let i = 0; i < 80; i++) {
      if (i >= 36 && i < 68) continue;
      const a = checkAuxPow(leaf, 98, flip(L.proof, L.parent + i));
      assert.equal(scryptMeets(a.parentHeader, f.bits), false, `${f.name} parent byte ${i}`);
    }
  }
});

test('a real parent whose upper version bits name the child chain is refused', () => {
  for (const f of FIXTURES) {
    const leaf = sha256d(hex(f.header));
    const L = layout(f);
    const p = L.proof.slice();
    p[L.parent + 2] = 98;
    p[L.parent + 3] = 0;
    refused(() => checkAuxPow(leaf, 98, p), /parent has our chain ID/, f.name);
  }
});

// Made up proofs.

test('made up proofs with trees of 1, 2, 8 and 2^30 slots are accepted', () => {
  for (const slots of [1, 2, 8, 2 ** 30]) {
    for (const nonce of [0, 7, 0xffffffff]) {
      const { proof } = madeUp({ slots, nonce });
      const a = checkAuxPow(LEAF, CHAIN, proof);
      assert.equal(a.chainBranch.length, Math.log2(slots));
      assert.equal(a.chainIndex, expectedIndex(nonce, CHAIN, Math.log2(slots)));
    }
  }
});

test('the form without a mark, as Dogecoin initAuxPow builds it, is refused (a deliberate difference)', () => {
  // initAuxPow: the script is one push of 40 bytes: the reversed hash, then 1 and seven zero bytes.
  // The root starts at byte 1. Tree of one slot, nonce 0. Dogecoin accepts it. We require the mark.
  const root = LEAF;
  const script = cat(Uint8Array.of(40), rev(root), Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0));
  const coinbase = buildCoinbase({ script });
  const proof = buildProof({ coinbase, chainBranch: [], chainIndex: 0, parentVersion: 1 });
  refused(() => checkAuxPow(LEAF, CHAIN, proof), /no merged mining mark/);
  for (const n of [0, 20, 21]) {
    refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ form: 'nomark', prefix: filler('p', n) }).proof), /no merged mining mark/, `root at ${n}`);
  }
});

test('a real proof with its four mark bytes cut out is refused, its merkle root made right again', () => {
  // The cut coinbase gets a new txid. The parent merkle root is computed again from it, so only
  // the missing mark is wrong. The root then starts within the first 20 bytes, which Dogecoin accepts.
  let tried = 0;
  for (const f of FIXTURES) {
    const leaf = sha256d(hex(f.header));
    const L = layout(f);
    const rebuild = (cut: boolean): Bytes => {
      const cb = L.a.coinbase;
      const s = L.scriptAt + f.markAt;
      const coinbase = cut ? cat(cb.subarray(0, 41), Uint8Array.of(cb[41] - 4), cb.subarray(42, s), cb.subarray(s + 4)) : cb;
      const root = climb(sha256d(coinbase), L.a.coinbaseBranch, 0);
      const rest = L.proof.subarray(cb.length, L.parent);
      const parent = cat(L.a.parentHeader.subarray(0, 36), root, L.a.parentHeader.subarray(68));
      return cat(coinbase, rest, parent);
    };
    checkAuxPow(leaf, 98, rebuild(false));
    refused(() => checkAuxPow(leaf, 98, rebuild(true)), /no merged mining mark/, f.name);
    if (f.rootAt - 4 <= 20) tried++;
  }
  assert.ok(tried >= 3, 'some real proofs have the root within 20 bytes once the mark is cut');
});

test('two marks are refused', () => {
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ tail: cat(hex('00'), MERGED_MINING_MARK) }).proof), /Multiple merged mining headers/);
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ prefix: cat(MERGED_MINING_MARK, hex('0350c90d')) }).proof), /Multiple merged mining headers/);
});

test('a mark that is not right before the root is refused', () => {
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ between: hex('00') }).proof), /not just before/);
  // The mark after the root.
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ form: 'nomark', prefix: hex('01'), tail: MERGED_MINING_MARK }).proof), /not just before/);
});

test('a root that is not in the script is refused', () => {
  const other = auxLeafOfBlockId(sha256(new TextEncoder().encode('another block')));
  refused(() => checkAuxPow(other, CHAIN, madeUp().proof), /missing chain merkle root/);
});

test('fewer than 8 bytes after the root are refused', () => {
  for (const cut of [1, 4, 8]) refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ cut, tail: new Uint8Array(0) }).proof), /size and nonce/, `cut ${cut}`);
  checkAuxPow(LEAF, CHAIN, madeUp({ tail: new Uint8Array(0) }).proof);
});

test('a size that does not match the branch is refused', () => {
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ slots: 8, size: 16 }).proof), /size does not match/);
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ slots: 1, size: 0 }).proof), /size does not match/);
});

test('a slot other than the one the nonce and chain id give is refused', () => {
  const good = expectedIndex(7, CHAIN, 3);
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ chainIndex: (good + 1) % 8 }).proof), /wrong index/);
  const otherNonce = [8, 9, 10, 11, 12].find((n) => expectedIndex(n, CHAIN, 3) !== good) as number;
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ scriptNonce: otherNonce }).proof), /wrong index/);
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ chainIndex: good + 8 }).proof), /wrong index/);
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ chainIndex: -1 }).proof), /wrong index/);
  refused(() => checkAuxPow(LEAF, 78, madeUp().proof), /wrong index/);
});

test('a coinbase index other than 0 is refused', () => {
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ cbIndex: 1 }).proof), /not a generate/);
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ cbIndex: -1 }).proof), /not a generate/);
});

test('branches of 31 are refused, 30 are accepted', () => {
  checkAuxPow(LEAF, CHAIN, madeUp({ slots: 2 ** 30, cbBranch: hashes('cb', 30) }).proof);
  // A chain branch of 31 hashes, built by hand because 2^31 does not fit the size field the same way.
  const { proof: p30 } = madeUp({ slots: 2 ** 30 });
  const a = parseAuxPow(p30);
  const L = a.coinbase.length + 32 + 1 + 32 * a.coinbaseBranch.length + 4;
  const p31 = cat(p30.subarray(0, L), Uint8Array.of(31), ...a.chainBranch, hashes('x', 1)[0], p30.subarray(L + 1 + 32 * 30));
  refused(() => parseAuxPow(p31), /chain branch has 31 hashes, at most 30/);
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ cbBranch: hashes('cb', 31) }).proof), /coinbase branch has 31 hashes, at most 30/);
});

test('a branch count larger than the bytes left is refused', () => {
  const { proof } = madeUp({ slots: 1 });
  const a = parseAuxPow(proof);
  const L = a.coinbase.length + 32 + 1 + 32 * a.coinbaseBranch.length + 4;
  // A chain branch of 30 claimed with no hashes after it: 4 + 80 bytes are left.
  const p = cat(proof.subarray(0, L), Uint8Array.of(30), proof.subarray(L + 1));
  refused(() => parseAuxPow(p), /chain branch count 30 does not fit/);
});

test('a non canonical CompactSize is refused in every place one occurs', () => {
  // The witness form is refused, so its two places do not occur in an accepted proof.
  for (const place of PLACES.filter((p) => p !== 'witItems' && p !== 'witLen')) {
    // The canonical build is accepted.
    checkAuxPow(LEAF, CHAIN, madeUp().proof);
    for (const wide of ['fd', 'fe', 'ff'] as Wide[]) {
      refused(() => parseAuxPow(madeUp({ wider: { place, wide } }).proof), /non canonical CompactSize/, `${place} ${wide}`);
    }
  }
});

test('canonical CompactSize at each width boundary', () => {
  // 0xfc is the largest one byte value. 0xfd takes fd fd 00.
  checkAuxPow(LEAF, CHAIN, madeUp({ outputs: [filler('o', 0xfc)] }).proof);
  checkAuxPow(LEAF, CHAIN, madeUp({ outputs: [filler('o', 0xfd)] }).proof);
  checkAuxPow(LEAF, CHAIN, madeUp({ outputs: [filler('o', 19_000)] }).proof);
});

test('input 0 script of 100 bytes passes, 101 is refused', () => {
  // prefix 4, mark 4, root 32, size and nonce 8: 48 bytes before the tail.
  const at100 = madeUp({ tail: filler('t', 100 - 48) });
  assert.equal(parseAuxPow(at100.proof).firstScript.length, MAX_PARENT_COINBASE_SCRIPT_BYTES);
  checkAuxPow(LEAF, CHAIN, at100.proof);
  refused(() => parseAuxPow(madeUp({ tail: filler('t', 101 - 48) }).proof), /script of 101 bytes, at most 100/);
  refused(() => parseAuxPow(madeUp({ tail: filler('t', 300) }).proof), /script of 348 bytes, at most 100/);
  // The real proof of Dogecoin block 2,000,000 has a script of exactly 100 bytes.
  assert.ok(FIXTURES.some((f) => f.coinbaseScriptBytes === 100));
});

test('a CompactSize above 0x02000000 is refused', () => {
  const { proof } = madeUp();
  // The input count sits right after the version.
  const p = cat(proof.subarray(0, 4), cat(Uint8Array.of(0xfe), u32(0x0200_0001)), proof.subarray(5));
  refused(() => parseAuxPow(p), /CompactSize too large/);
  const q = cat(proof.subarray(0, 4), cat(Uint8Array.of(0xff), u32(0), u32(1)), proof.subarray(5));
  refused(() => parseAuxPow(q), /CompactSize too large/);
});

test('counts that claim more inputs or outputs than bytes remain are refused', () => {
  const { proof } = madeUp();
  const nInAt = 4;
  refused(() => parseAuxPow(cat(proof.subarray(0, nInAt), cs(0x0200_0000), proof.subarray(nInAt + 1))), /input count 33554432 does not fit/);
  refused(() => parseAuxPow(cat(proof.subarray(0, nInAt), cs(1000), proof.subarray(nInAt + 1))), /input count 1000 does not fit/);
  const a = parseAuxPow(proof);
  const nOutAt = 4 + 1 + 36 + 1 + a.firstScript.length + 4;
  assert.equal(proof[nOutAt], 1);
  refused(() => parseAuxPow(cat(proof.subarray(0, nOutAt), cs(0x0200_0000), proof.subarray(nOutAt + 1))), /output count 33554432 does not fit/);
  refused(() => parseAuxPow(cat(proof.subarray(0, nOutAt), cs(1000), proof.subarray(nOutAt + 1))), /output count 1000 does not fit/);
});

test('trailing bytes are refused', () => {
  const { proof } = madeUp();
  refused(() => parseAuxPow(cat(proof, hex('00'))), /1 trailing bytes/);
  refused(() => checkAuxPow(LEAF, CHAIN, cat(proof, filler('t', 40))), /40 trailing bytes/);
});

function withCoinbase(total: number, extra: MadeUp = {}) {
  let n = total - 1_000;
  for (;;) {
    const m = madeUp({ ...extra, outputs: [filler('o', n)] });
    if (m.carried.length === total) return m;
    n += total - m.carried.length;
  }
}

test('a proof of 22,101 bytes is refused by its size, before it is read, 22,100 passes the size check', () => {
  assert.equal(MAX_AUXPOW_BYTES, 22_100);
  const { proof } = madeUp();
  const big = new Uint8Array(MAX_AUXPOW_BYTES + 1);
  big.set(proof);
  refused(() => parseAuxPow(big), /proof of 22101 bytes, at most 22100/);
  refused(() => checkAuxPow(LEAF, CHAIN, big), /proof of 22101 bytes, at most 22100/);
  // At exactly 22,100 the size is allowed and the parse goes on to find the trailing bytes.
  refused(() => parseAuxPow(big.subarray(0, MAX_AUXPOW_BYTES)), /trailing bytes/);
  // The largest proof that can be valid: a coinbase of 20,000 bytes, two branches of 30.
  // It is 22,042 bytes, so the 22,100 limit never refuses a proof that would pass otherwise.
  const largest = withCoinbase(MAX_PARENT_COINBASE_BYTES, { slots: 2 ** 30, cbBranch: hashes('cb', 30) });
  assert.equal(largest.proof.length, 22_042);
  checkAuxPow(LEAF, CHAIN, largest.proof);
});

test('a coinbase of 20,001 bytes is refused, 20,000 is accepted', () => {
  assert.equal(MAX_PARENT_COINBASE_BYTES, 20_000);
  const ok = withCoinbase(MAX_PARENT_COINBASE_BYTES);
  assert.equal(parseAuxPow(ok.proof).coinbase.length, 20_000);
  checkAuxPow(LEAF, CHAIN, ok.proof);
  const over = withCoinbase(MAX_PARENT_COINBASE_BYTES + 1);
  assert.ok(over.proof.length <= MAX_AUXPOW_BYTES);
  refused(() => parseAuxPow(over.proof), /parent coinbase over 20000 bytes/);
});

test('a coinbase in the witness form is refused (a deliberate difference)', () => {
  // The input count 0 is the witness marker. Every flag, and an empty input list, is refused.
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ noInputs: true, witness: [] }).proof), /witness form/);
  for (const flag of [0, 1, 2, 0xff]) {
    refused(() => parseAuxPow(madeUp({ witness: [[filler('w', 32)]], flag }).proof), /witness form/, `flag ${flag}`);
  }
  // Its plain form gives the same txid, so the merkle root still matches. That is the padding attack.
  const w = madeUp({ witness: [[new Uint8Array(32)]] });
  checkAuxPow(LEAF, CHAIN, madeUp().proof);
  refused(() => checkAuxPow(LEAF, CHAIN, w.proof), /witness form/);
});

test('a real proof rewritten into the witness form with a witness stack is refused', () => {
  for (const f of FIXTURES) {
    const leaf = sha256d(hex(f.header));
    const L = layout(f);
    const cb = L.a.coinbase;
    // version | 00 01 | inputs and outputs | one stack of one 32 byte item | locktime
    const witness = cat(cb.subarray(0, 4), Uint8Array.of(0, 1), cb.subarray(4, cb.length - 4), Uint8Array.of(1, 32), new Uint8Array(32), cb.subarray(cb.length - 4));
    const rewritten = cat(witness, L.proof.subarray(cb.length));
    // The txid of its plain form is the real one, so only the form is wrong.
    assert.equal(toHex(sha256d(cb)), toHex(L.a.coinbaseTxid));
    refused(() => checkAuxPow(leaf, 98, rewritten), /witness form/, f.name);
  }
});

test('input 0 that spends a real output is refused', () => {
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ prevout: cat(filler('tx', 32), u32(0xffffffff)) }).proof), /spends a real output/);
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ prevout: cat(new Uint8Array(32), u32(0)) }).proof), /spends a real output/);
  const oneByte = cat(new Uint8Array(32), u32(0xffffffff));
  oneByte[31] = 1;
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ prevout: oneByte }).proof), /spends a real output/);
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ prevout: cat(new Uint8Array(32), u32(0x7fffffff)) }).proof), /spends a real output/);
});

test('a parent whose version carries our chain id is refused', () => {
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ parentVersion: (CHAIN << 16) | 1 }).proof), /parent has our chain ID/);
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ parentVersion: (CHAIN << 16) | 0x101 }).proof), /parent has our chain ID/);
  // Litecoin style parents and one with the top bit set pass.
  for (const v of [1, 4, 0x20000000, 0x3fffe000, 0x804d0000]) checkAuxPow(LEAF, CHAIN, madeUp({ parentVersion: v }).proof);
});

test('parentChainId reads the upper 16 bits of a signed 32 bit version', () => {
  const p = (v: number) => cat(u32(v), new Uint8Array(76));
  assert.equal(parentChainId(p(0x004d0101)), 77);
  assert.equal(parentChainId(p(0x20000000)), 0x2000);
  assert.equal(parentChainId(p(3)), 0);
  assert.equal(parentChainId(p(0x80000000)), -32768);
  assert.equal(parentChainId(p(0xffff0000)), -1);
  assert.equal(parentChainId(p(0x804d0000)), -32691);
});

test('expectedIndex matches the real proofs and values worked by hand', () => {
  for (const f of FIXTURES) assert.equal(expectedIndex(f.treeNonce, 98, f.chainBranch), f.chainIndex, f.name);
  // Worked by hand for nonce 0, chain id 98:
  // r = 0 * 1103515245 + 12345 = 12345. r + 98 = 12443.
  // 12443 * 1103515245 + 12345 = 13,731,040,205,880. Modulo 2^32 that is 29,760,568 = 0x01c61c38.
  // 0x01c61c38 mod 64 = 56, the slot of the real proof at Dogecoin height 1,000,000.
  assert.equal(expectedIndex(0, 98, 30), 0x01c61c38 % 2 ** 30);
  assert.equal(expectedIndex(0, 98, 6), 56);
  // The same arithmetic in bigint, as a second reading.
  const M = 0xffffffffn;
  const ref = (n: number, c: number, h: number): number => {
    let x = BigInt(n);
    x = (x * 1103515245n + 12345n) & M;
    x = (x + BigInt(c)) & M;
    x = (x * 1103515245n + 12345n) & M;
    return Number(x % (1n << BigInt(h)));
  };
  assert.equal(expectedIndex(0xffffffff, 98, 30), 0x3f2381cf % 2 ** 30);
  assert.equal(expectedIndex(0xffffffff, 77, 8), 222);
  assert.equal(expectedIndex(1, 77, 3), 0);
  assert.equal(expectedIndex(0, 0, 30), 333190782);
  for (const n of [0, 1, 2, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff]) {
    for (const c of [0, 1, 77, 98, 0xffff]) {
      for (const h of [0, 1, 3, 8, 17, 30]) assert.equal(expectedIndex(n, c, h), ref(n, c, h), `${n} ${c} ${h}`);
    }
  }
  // Every height of tree gives index 0 for a tree of one slot.
  assert.equal(expectedIndex(0xffffffff, 77, 0), 0);
  assert.throws(() => expectedIndex(2 ** 32, 77, 3));
  assert.throws(() => expectedIndex(-1, 77, 3));
  assert.throws(() => expectedIndex(0, 77, 31));
});

test('climb follows Dogecoin CheckMerkleBranch', () => {
  const [a, b, c] = hashes('m', 3);
  const leaf = hashes('leaf', 1)[0];
  assert.equal(toHex(climb(leaf, [], 0)), toHex(leaf));
  assert.equal(toHex(climb(leaf, [a], 0)), toHex(sha256d(cat(leaf, a))));
  assert.equal(toHex(climb(leaf, [a], 1)), toHex(sha256d(cat(a, leaf))));
  const step1 = sha256d(cat(b, leaf));
  const step2 = sha256d(cat(step1, c));
  assert.equal(toHex(climb(leaf, [b, c], 1)), toHex(step2));
});

test('auxLeafOfBlockId: the pool writes the hex text of our id into the coinbase in its normal order', () => {
  // The hex text createauxblock hands out as `hash` is the hex of our block id.
  const idHex = toHex(sha256(new TextEncoder().encode('LMEOW block at height 20000')));
  // A pool in the one slot form (the Go pool writes fabe6d6d, the hash, size 1, nonce 0) takes
  // the hex text, turns it into bytes in the order written and puts them after the mark.
  const fromText = hex(idHex);
  const script = cat(hex('03204e00'), MERGED_MINING_MARK, fromText, u32(1), u32(0));
  const coinbase = buildCoinbase({ script });
  const proof = buildProof({ coinbase, chainBranch: [], chainIndex: 0 });
  const leaf = auxLeafOfBlockId(hex(idHex));
  assert.equal(toHex(leaf), toHex(rev(hex(idHex))));
  checkAuxPow(leaf, CHAIN, proof);
  // The reversed text is a different block.
  const wrong = cat(hex('03204e00'), MERGED_MINING_MARK, rev(fromText), u32(1), u32(0));
  const wp = buildProof({ coinbase: buildCoinbase({ script: wrong }), chainBranch: [], chainIndex: 0 });
  refused(() => checkAuxPow(leaf, CHAIN, wp), /missing chain merkle root/);
  assert.throws(() => auxLeafOfBlockId(new Uint8Array(31)));
});

test('the parse copies its output, so changing the proof later changes nothing returned', () => {
  const { proof } = madeUp();
  const a = parseAuxPow(proof);
  const before = toHex(a.parentHeader) + toHex(a.firstScript) + toHex(a.coinbase);
  proof.fill(0);
  assert.equal(toHex(a.parentHeader) + toHex(a.firstScript) + toHex(a.coinbase), before);
});

test('bad inputs to checkAuxPow are refused', () => {
  const { proof } = madeUp();
  refused(() => checkAuxPow(new Uint8Array(31), CHAIN, proof), /leaf must be 32 bytes/);
  refused(() => checkAuxPow(LEAF, -1, proof), /chain id/);
  refused(() => parseAuxPow(new Uint8Array(0)), /proof too short/);
  refused(() => parseAuxPow(proof.subarray(0, proof.length - 1)), /proof too short/);
});

test('a script that holds the root twice, before and after the mark, is refused', () => {
  // 01 | root | mark | root | size nonce. The first root is the one that counts, and the mark is not
  // right before it. Dogecoin refuses this too.
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ rootFirst: true, tail: new Uint8Array(0) }).proof), /not just before/);
});

test('a parent coinbase with two inputs: limit, script and prevout come from input 0 only', () => {
  const real = cat(filler('tx', 32), u32(3));
  // Input 1 may spend a real output and hold a long script. Accepted.
  checkAuxPow(LEAF, CHAIN, madeUp({ extraInput: { prevout: real, script: filler('long', 150) } }).proof);
  // Input 1 commits nothing: a mark and root of another block there change nothing.
  const other = auxLeafOfBlockId(sha256(new TextEncoder().encode('another block')));
  const otherScript = cat(MERGED_MINING_MARK, rev(other), u32(1), u32(0));
  const withOther = madeUp({ extraInput: { prevout: NULL_PREVOUT, script: otherScript } }).proof;
  checkAuxPow(LEAF, CHAIN, withOther);
  refused(() => checkAuxPow(other, CHAIN, withOther), /missing chain merkle root/);
  // The commitment in input 1 with a plain input 0 is refused.
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ prevout: NULL_PREVOUT, extraInput: { prevout: NULL_PREVOUT, script: hex('0350c90d'), first: true } }).proof), /missing chain merkle root/);
  // Input 0 with a real prevout and input 1 with the null one is refused.
  refused(() => checkAuxPow(LEAF, CHAIN, madeUp({ prevout: real, extraInput: { prevout: NULL_PREVOUT, script: hex('00') } }).proof), /spends a real output/);
  // A long script in input 0 is refused even when input 1 is short.
  refused(() => parseAuxPow(madeUp({ extraInput: { prevout: NULL_PREVOUT, script: filler('long', 150), first: true } }).proof), /script of 150 bytes, at most 100/);
});

test('the chain id range: 0xffff passes, 0x10000 is refused', () => {
  checkAuxPow(LEAF, 0xffff, madeUp({ chainId: 0xffff }).proof);
  refused(() => checkAuxPow(LEAF, 0x10000, madeUp({ chainId: 0x10000 }).proof), /chain id must be 0 to 65535/);
});
