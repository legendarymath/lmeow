// Test code only, for the generators (export.ts, fuzz.ts) and the tests of src/checker.
// The running node never loads it: host.ts, reference.ts and protocol.ts do not import it.
// It is the one file here that reaches the proof builder of src/core/testing. The import walk in
// src/core/auxrule.test.ts allows files named testkit.ts, and src/checker/aux.test.ts checks
// that no file of the running node imports this one.
import { createHash } from 'node:crypto';
import type { BlockHeader, Bytes, Params, Tx } from '../core/index.ts';
import { MERGED_MINING_MARK, Writer, auxLeafOfBlockId, blockId, climb, expectedIndex, powHashOfWorkHeader, powMeetsTarget, serializeBody, serializeHeader } from '../core/index.ts';
import { buildAuxProof } from '../core/testing/auxbuild.ts';
import type { AuxBuildOptions } from '../core/testing/auxbuild.ts';

export type { AuxBuildOptions };

// A proof for this header that checkWork accepts, unless opts break it.
export function proofFor(params: Params, header: BlockHeader, opts: AuxBuildOptions = {}): Bytes {
  return buildAuxProof(params, blockId(header), header.difficulty, opts);
}

// ---- proofs made by hand, for the cases of docs/design/MERGED_MINING.md section 9 ----

const sha256 = (b: Bytes): Bytes => new Uint8Array(createHash('sha256').update(b).digest());
const sha256d = (b: Bytes): Bytes => sha256(sha256(b));
const text = (s: string): Bytes => new TextEncoder().encode(s);
function cat(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
function u32(n: number): Bytes {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}
function compact(n: number): Bytes {
  if (n < 0xfd) return Uint8Array.of(n);
  return Uint8Array.of(0xfd, n & 0xff, n >> 8);
}

export interface CraftOptions {
  treeHeight?: number;
  treeNonce?: number;
  // The script of input 0, given the root as it goes into the script, the tree size and the nonce.
  // Default: 03 010203, the mark, the root, size, nonce, as a pool writes it.
  script?: (rootInScript: Bytes, size: number, nonce: number) => Bytes;
  // Input 0's prevout. Default 32 zero bytes and index 0xffffffff.
  prevout?: Bytes;
  // The written chain index. Default the expected one.
  chainIndex?: number;
  coinbaseIndex?: number;
  // Write the coinbase in the witness form, with one witness item.
  witness?: boolean;
  parentVersion?: number;
  tag?: string;
}

// A proof built piece by piece. The parent header always meets the target, so a refusal comes
// from the piece the options change.
export function craftProof(params: Params, header: BlockHeader, o: CraftOptions = {}): Bytes {
  const tag = o.tag ?? 'craft';
  const h = o.treeHeight ?? 2;
  const nonce = o.treeNonce ?? 7;
  const chainBranch = Array.from({ length: h }, (_, i) => sha256(text(`${tag}/chain#${i}`)));
  // A branch longer than the limit has no expected index. Slot 0 then.
  const want = h <= 30 ? expectedIndex(nonce, params.auxChainId, h) : 0;
  const root = climb(auxLeafOfBlockId(blockId(header)), chainBranch, want);
  const rootIn = root.slice().reverse();
  const script = o.script ? o.script(rootIn, 2 ** h, nonce) : cat(Uint8Array.of(0x03, 1, 2, 3), MERGED_MINING_MARK, rootIn, u32(2 ** h), u32(nonce));
  const prevout = o.prevout ?? cat(new Uint8Array(32), u32(0xffff_ffff));
  const input = cat(prevout, compact(script.length), script, u32(0xffff_ffff));
  const output = cat(new Uint8Array(8).fill(1), Uint8Array.of(1, 0x51));
  const plain = cat(u32(1), compact(1), input, compact(1), output, u32(0));
  const coinbase = o.witness ? cat(u32(1), Uint8Array.of(0, 1), compact(1), input, compact(1), output, compact(1), compact(32), new Uint8Array(32), u32(0)) : plain;
  const coinbaseBranch = [sha256(text(`${tag}/cb#0`))];
  const merkle = climb(sha256d(plain), coinbaseBranch, 0);
  const parent = new Uint8Array(80);
  parent.set(cat(u32(o.parentVersion ?? 0x2000_0000), sha256(text(`${tag}/prev`)), merkle), 0);
  parent.set(u32(0x1b01_a7f2), 72);
  search: for (let time = 1_700_000_000; ; time++) {
    parent.set(u32(time), 68);
    for (let n = 0; n <= 0xffff_ffff; n++) {
      parent.set(u32(n), 76);
      if (powMeetsTarget(powHashOfWorkHeader(params, parent), header.difficulty)) break search;
    }
  }
  return cat(
    coinbase,
    sha256(text(`${tag}/hashBlock`)),
    compact(1),
    ...coinbaseBranch,
    u32(o.coinbaseIndex ?? 0),
    compact(h),
    ...chainBranch,
    u32(o.chainIndex ?? want),
    parent,
  );
}

// Block bytes written by hand: header, then u32 length and proof when a proof is given, then the
// body. Unlike serializeBlock it writes any version with or without a proof, so the generators can
// make frames the rule must refuse.
export function frameBytes(header: BlockHeader, proof: Bytes | null, txs: Tx[]): Bytes {
  const w = new Writer().bytes(serializeHeader(header));
  if (proof) w.u32(proof.length).bytes(proof);
  return w.bytes(serializeBody(txs)).finish();
}
