// Test code only. Builds merged mining proofs that checkWork accepts, and proofs with one thing
// broken. No file outside the tests may import it. auxrule.test.ts checks that.
// Every byte comes from counters and hashes of fixed text, so every run builds the same proof.
import { createHash } from 'node:crypto';
import type { Bytes } from '../types.ts';
import type { Params } from '../params.ts';
import { auxLeafOfBlockId, climb, expectedIndex, MERGED_MINING_MARK } from '../auxpow.ts';
import { powHashOfWorkHeader, powMeetsTarget } from '../pow.ts';

export interface AuxBuildOptions {
  // The chain id that picks our slot in the tree. Default params.auxChainId.
  chainId?: number;
  // The leaf the tree is built over. Default the leaf of blockId.
  leaf?: Bytes;
  // Length of the chain branch. The tree has 2^treeHeight slots. Default 3.
  treeHeight?: number;
  // The nonce written after the tree size in the parent coinbase. Default 0.
  treeNonce?: number;
  // Upper 16 bits of the parent version are its chain id. Default 0x20000000.
  parentVersion?: number;
  // Number of hashes in the coinbase branch. Default 2.
  coinbaseBranchLength?: number;
  // true: search for a parent header that misses the target instead of one that meets it.
  weak?: boolean;
  // A higher difficulty the parent header must miss while it meets `difficulty`. A test then
  // knows which of the two targets the rule used.
  miss?: bigint;
  // Text mixed into the made up hashes, so two proofs for one block can differ. Default ''.
  tag?: string;
}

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

// CompactSize for the small counts a test proof needs.
function count(n: number): Bytes {
  if (n >= 0xfd) throw new RangeError(`count ${n} is too large for this helper`);
  return Uint8Array.of(n);
}

function hashes(tag: string, n: number): Bytes[] {
  return Array.from({ length: n }, (_, i) => sha256(text(`${tag}#${i}`)));
}

// Proof bytes for the block with this id. With no options checkWork accepts them for a merge
// mined header with this id and this difficulty.
export function buildAuxProof(params: Params, blockId: Bytes, difficulty: bigint, opts: AuxBuildOptions = {}): Bytes {
  const chainId = opts.chainId ?? params.auxChainId;
  const treeHeight = opts.treeHeight ?? 3;
  const treeNonce = opts.treeNonce ?? 0;
  const tag = opts.tag ?? '';
  const leaf = opts.leaf ?? auxLeafOfBlockId(blockId);

  const chainBranch = hashes(`chain/${tag}`, treeHeight);
  const chainIndex = expectedIndex(treeNonce, chainId, treeHeight);
  const root = climb(leaf, chainBranch, chainIndex);
  const script = cat(
    Uint8Array.of(0x03, 0x01, 0x02, 0x03),
    MERGED_MINING_MARK,
    root.slice().reverse(),
    u32(2 ** treeHeight),
    u32(treeNonce),
    text('/auxbuild/'),
  );
  const output = Uint8Array.of(0x76, 0xa9, 0x14, ...sha256(text(`payout/${tag}`)).subarray(0, 20), 0x88, 0xac);
  const coinbase = cat(
    u32(1),
    count(1),
    new Uint8Array(32),
    u32(0xffff_ffff),
    count(script.length),
    script,
    u32(0xffff_ffff),
    count(1),
    new Uint8Array(8).fill(1),
    count(output.length),
    output,
    u32(0),
  );
  const coinbaseBranch = hashes(`coinbase/${tag}`, opts.coinbaseBranchLength ?? 2);
  const merkle = climb(sha256d(coinbase), coinbaseBranch, 0);

  const head = cat(u32(opts.parentVersion ?? 0x2000_0000), sha256(text(`parent prev/${tag}`)), merkle);
  const parent = new Uint8Array(80);
  parent.set(head, 0);
  parent.set(u32(0x1b01_a7f2), 72);
  const wantMeet = !opts.weak;
  let found = false;
  for (let time = 1_700_000_000; !found; time++) {
    parent.set(u32(time), 68);
    for (let nonce = 0; nonce <= 0xffff_ffff; nonce++) {
      parent.set(u32(nonce), 76);
      const hash = powHashOfWorkHeader(params, parent);
      if (powMeetsTarget(hash, difficulty) === wantMeet && (opts.miss === undefined || !powMeetsTarget(hash, opts.miss))) {
        found = true;
        break;
      }
    }
  }

  return cat(
    coinbase,
    sha256(text(`hashBlock/${tag}`)),
    count(coinbaseBranch.length),
    ...coinbaseBranch,
    u32(0),
    count(chainBranch.length),
    ...chainBranch,
    u32(chainIndex),
    parent,
  );
}
