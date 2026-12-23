// Model test for deep forks (far forks), written on the night of 2026-12-20.
// Report: docs/reviews/far-fork-model.md.
//
// What this file does. It mines two block trees once (one fork family that
// starts above height 100, one that starts a few blocks above the genesis
// block) and then runs many random delivery schedules over them. Each schedule
// opens a fresh node, gives it its own chain, lets several senders deliver
// blocks in random order through their own ForkSlot, and then lets each sender
// sync its chain once more in order. After every single acceptBlock call the
// file checks the properties below against a simple reference: the block tree
// itself, where every block carries its height, its parent and its chain work,
// and where every block was checked once, at build time, the way a node that
// sees the chain in order checks it.
//
// The reference rules (spec section 6 rule 1, "Far forks", "Far forks, repeats
// and races", "Blocks with no known parent"), with D = maxReorgDepth = 10:
//   top        = max(tip height, highWater)
//   fork point = the highest common block of a chain and the best chain
//   a chain C with fork point f is FAR when top - height(f) > D.
//   A far chain wins only when work(C) - work(f) >= 2 * (work(tip) - work(f)).
//   A near chain wins when work(C) > work(tip).
//
// Properties. Every one is checked after every call unless it says otherwise.
//
// 1. Soundness.
//   1a. At the end of every schedule, every block of the node's best chain is
//       a block of the tree that is valid in its place, and a fresh node fed
//       only that chain, in order, accepts every block of it as a new tip and
//       ends with the same tip and the same chain work. (The replay is done
//       once per distinct tip and remembered.)
//   1b. The node never answers `rejected` for a block that a fresh in order
//       node accepts in the same place. Every block of the tree that is not
//       marked forged was accepted that way at build time. One code is left
//       out, and only in the "tight" mode: `fork-too-long`. It is policy (the
//       node holds ids for only so many weighed blocks) and says nothing about
//       the block. `checkpoint-conflict` is the other policy code in p2p.ts; no
//       checkpoints exist here, so it may not appear at all.
//   1c. The node never answers `accepted`, `weighed` or `known` for a forged
//       block (a block whose difficulty comes from the wrong window of headers,
//       which is exactly what a node with the wrong context would take) or for
//       a child of one. A forged block never reaches the weighing step, is never
//       stored, and never appears in a probe.
//   1d. Every switch of the best chain obeys the reference rule above, counted
//       from the tip and highWater the node had just before that switch. The
//       tip's chain work never goes down. highWater stays in [tip, tip + D].
//   1e. Where the reference decides alone, the node does the same. A valid
//       block whose parent is stored: if the parent's fork is near, the block
//       is stored (`accepted`); if far and not admitted by an earlier weighing,
//       the block is weighed (never stored on its own). A valid block whose
//       parent is unknown and not on the slot's fork waits (`orphan`).
//       `accepted` means stored, `weighed` and `orphan` mean not stored,
//       `known` means it was stored before.
//   1f. The weighing step ends where the reference says. When the delivered
//       block is weighed and the answer is a plain `weighed`, the block's chain
//       must be far and short of twice the work, both counted from the block
//       where that chain leaves the best chain now. A request to send the fork
//       again (refetchFrom) needs a near chain or one with the work. One known
//       exception is counted and not failed while KNOWN_F1 is true: finding F1,
//       where the node still counts from the probe's old anchor.
//
// 2. Liveness. After the random part each sender sends its whole chain once
//    more, in order, through its own slot, from the last block of it the node
//    holds. As in the peer to peer sync, an `orphan` answer does not stop the
//    pass. When a pass ends and the node holds the chain's last block neither
//    stored nor as the end of the slot's fork, the sender starts over from the
//    last block the node holds. When the node answers with refetchFrom the
//    sender resends from that height. Afterwards: if the sender's chain
//    wins against the node's final state by the reference rule (far: twice the
//    work, near: more work), the node failed to adopt a chain that wins, which
//    is a stall. A sync needing more than MAX_PASSES passes is a stall too. Not
//    checked in the tight mode, where a fork can be dropped by policy.
//
// 3. Bookkeeping. probeBlocks equals the sum of count over the live probes;
//    every live probe is the probe of its slot and is not dead; every slot holds
//    no probe, a dead probe outside the live set, or a live one in it. Each live
//    probe is a chain of valid tree blocks on a stored anchor, with tipId, gain,
//    work, blocks, bytes and the last header of recent all agreeing with it.
//    The orphan pool stays within 200 blocks and 32 MiB and its three maps agree.
//    At most 2 admissions, at most 2048 remembered passed orphans. At the end,
//    after releaseFork on every slot, nothing is left: no live probe and a
//    probeBlocks of 0.
//
// 4. farWork. Before every call the file asks farWork(header, slot) and checks
//    that the call changed nothing (tip, highWater, all probes, orphans,
//    admissions; the forkMemo and header caches are left out, they are caches).
//    Then: whenever the call weighed the delivered block (the weigh step ran for
//    it, which covers `weighed` for a block the slot had not weighed and an
//    adoption through the weighing path), farWork was true exactly when the
//    block's chain is a far fork by the reference, counted from where it leaves
//    the best chain now (a fork too long to weigh: always true). When the call
//    refused the block with bad-difficulty on the far fork path, farWork was
//    true. farWork is never true for a block that
//    is then stored as an ordinary block. For a block with a stored parent
//    farWork must equal the reference answer exactly (far and not admitted).
//
// Modes. Each schedule runs one of: "memory" (default limits, a fork waits in
// memory and is stored the moment it has the work), "ids" (farFork.bodyBytes 0,
// only ids are kept and the blocks are fetched again), "mixed" (bodyBytes for
// 15 empty blocks, so a fork moves from memory to ids part way), "tight" (farFork.blocks
// 24, so forks are dropped by policy and fork-too-long answers appear).
//
// Replay. Every failure message starts with the seed. Run one seed with
//   FARFORK_SEED=<seed> node --test src/node/far-fork-model.test.ts
// FARFORK_SCHEDULES=<n> changes how many schedules run per tree, and
// FARFORK_TIGHT=<n> the farFork.blocks limit of the tight mode (default 24).
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  ConsensusError,
  HEADER_BYTES,
  blockId,
  equal,
  merkleRoot,
  nextDifficulty,
  serializeBody,
  toHex,
  validateBlockBody,
  validateHeader,
} from '../core/index.ts';
import type { Block, BlockHeader, Bytes } from '../core/index.ts';
import { ChainState } from './chain.ts';
import type { AcceptResult, ChainOptions, ForkSlot } from './chain.ts';
import { addr, grind, regtest } from './testkit.ts';

const D = regtest.maxReorgDepth;
const CONTEXT = 91;
const MAX_PASSES = 30;
// Finding F1 was fixed on 2026-12-20 (settle in chain.ts), so 1f is strict everywhere.
const KNOWN_F1 = false;
const TIGHT_BLOCKS = Number(process.env.FARFORK_TIGHT ?? 24);
// Far beyond every timestamp in the trees, so no block is ever too new.
const NOW = regtest.genesisTimestamp + 50_000_000;

// ---------------------------------------------------------------- random

interface Rng {
  int(n: number): number;
  chance(p: number): boolean;
  pick<T>(a: T[]): T;
  shuffle<T>(a: T[]): T[];
}

// mulberry32: integer only, built on Math.imul.
function makeRng(seed: number): Rng {
  let a = seed | 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const int = (n: number): number => (n <= 1 ? 0 : next() % n);
  return {
    int,
    chance: (p) => next() % 1_000_000 < Math.round(p * 1_000_000),
    pick: (arr) => arr[int(arr.length)],
    shuffle: (arr) => {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = int(i + 1);
        const x = arr[i];
        arr[i] = arr[j];
        arr[j] = x;
      }
      return arr;
    },
  };
}

// ---------------------------------------------------------------- the tree

type Kind = 'valid' | 'forged' | 'forged-child';

interface TB {
  key: string;
  id: Bytes;
  block: Block;
  parent: string;
  height: number;
  work: bigint;
  kind: Kind;
}

let minerCache: Bytes | null = null;
function miner(): Bytes {
  return (minerCache ??= addr('far-fork-model'));
}

class Tree {
  readonly map = new Map<string, TB>();
  readonly genesis: string;
  private counter = 0;
  private readonly tag: number;

  constructor(genesis: Block, genesisWork: bigint, tag: number) {
    this.tag = tag;
    const id = blockId(genesis.header);
    this.genesis = toHex(id);
    this.map.set(this.genesis, { key: this.genesis, id, block: genesis, parent: '', height: 0, work: genesisWork, kind: 'valid' });
  }

  get(key: string): TB {
    const b = this.map.get(key);
    if (!b) throw new Error(`block ${key} is not in the tree`);
    return b;
  }

  // Up to n headers ending with this block, oldest first.
  headersTo(key: string, n = CONTEXT): BlockHeader[] {
    const out: BlockHeader[] = [];
    let cur: TB | undefined = this.get(key);
    while (cur && out.length < n) {
      out.push(cur.block.header);
      cur = cur.parent === '' ? undefined : this.get(cur.parent);
    }
    return out.reverse();
  }

  ancestorAt(key: string, height: number): string {
    let cur = this.get(key);
    while (cur.height > height) cur = this.get(cur.parent);
    return cur.key;
  }

  lca(a: string, b: string): string {
    let x = this.get(a);
    let y = this.get(b);
    while (x.height > y.height) x = this.get(x.parent);
    while (y.height > x.height) y = this.get(y.parent);
    while (x.key !== y.key) {
      x = this.get(x.parent);
      y = this.get(y.parent);
    }
    return x.key;
  }

  // Keys from height 0 to this block.
  path(key: string): string[] {
    const out: string[] = [];
    for (let cur: TB | undefined = this.get(key); cur; cur = cur.parent === '' ? undefined : this.get(cur.parent)) out.push(cur.key);
    return out.reverse();
  }

  mine(parentKey: string, gap: number, kind: Kind = 'valid'): string {
    const parent = this.get(parentKey);
    const anc = this.headersTo(parentKey);
    const right = nextDifficulty(regtest, anc);
    let difficulty = right;
    if (kind === 'forged') {
      // The difficulty a node gets from a shorter window of headers. Near the
      // genesis block every window is shorter than 91, so this differs there too.
      difficulty = right + 7n;
      for (const k of [10, 1, 5, 20, 40]) {
        if (anc.length - k < 2) continue;
        const d = nextDifficulty(regtest, anc.slice(k));
        if (d !== right) {
          difficulty = d;
          break;
        }
      }
    }
    const extra = new Uint8Array(32);
    const n = ++this.counter;
    extra[0] = n & 0xff;
    extra[1] = (n >>> 8) & 0xff;
    extra[2] = (n >>> 16) & 0xff;
    extra[3] = this.tag;
    const header: BlockHeader = {
      version: 1,
      height: parent.height + 1,
      prevId: parent.id,
      txRoot: merkleRoot([]),
      timestamp: parent.block.header.timestamp + gap,
      difficulty,
      miner: miner(),
      extra,
      nonce: 0n,
    };
    const block: Block = { header: grind(regtest, header), txs: [] };
    const id = blockId(block.header);
    const key = toHex(id);
    // The in order check, with exactly the 91 headers below the block.
    let code: string | null = null;
    try {
      validateHeader(regtest, block.header, { prevHeaders: anc, now: NOW });
      validateBlockBody(regtest, block);
    } catch (err) {
      if (!(err instanceof ConsensusError)) throw err;
      code = err.code;
    }
    if (kind === 'forged') assert.equal(code, 'bad-difficulty', 'set up: a forged block fails the in order check');
    else assert.equal(code, null, 'set up: a block of the tree passes the in order check');
    this.map.set(key, { key, id, block, parent: parentKey, height: header.height, work: parent.work + difficulty, kind });
    return key;
  }

  chain(parentKey: string, count: number, gap: (i: number) => number): string[] {
    const out: string[] = [];
    let p = parentKey;
    for (let i = 0; i < count; i++) out.push((p = this.mine(p, gap(i))));
    return out;
  }
}

// ---------------------------------------------------------------- worlds

interface Branch {
  // Index in main of the block the branch builds on, -1 for the anchor.
  parentIdx: number;
  keys: string[];
}

interface SenderSpec {
  name: string;
  role: string;
  anchor: string;
  main: string[];
  branches: Branch[];
  // [forged block, its child] pairs, each built on a block of this sender's tree.
  forged: [string, string][];
}

interface World {
  name: string;
  tree: Tree;
  base: string[];
  senders: SenderSpec[];
  allKeys: string[];
  forgedKeys: string[];
  blocks: number;
  buildMs: number;
}

function freshNode(farFork?: ChainOptions['farFork']): ChainState {
  return ChainState.open({ params: regtest, dataDir: ':memory:', now: () => NOW, farFork });
}

function newTree(tag: number): Tree {
  const g = freshNode();
  try {
    return new Tree(g.blockAt(0)!, g.tip().chainWork, tag);
  } finally {
    g.close();
  }
}

function spec(tree: Tree, name: string, role: string, anchor: string, main: string[]): SenderSpec {
  return { name, role, anchor, main, branches: [], forged: [] };
}

function addBranch(tree: Tree, s: SenderSpec, parentIdx: number, len: number, gap = 2): void {
  const parent = parentIdx < 0 ? s.anchor : s.main[parentIdx];
  s.branches.push({ parentIdx, keys: tree.chain(parent, len, () => gap) });
}

// The sender's own chain must be the heaviest leaf of its tree, so that an
// abandoned branch never wins over it.
function mainHeaviest(tree: Tree, s: SenderSpec): void {
  const leafWork = () => Math.max(...s.branches.map((b) => Number(tree.get(b.keys[b.keys.length - 1]).work)));
  while (s.branches.length > 0 && Number(tree.get(s.main[s.main.length - 1]).work) <= leafWork()) {
    s.main.push(tree.mine(s.main[s.main.length - 1], 1));
  }
}

function addForged(tree: Tree, s: SenderSpec, rng: Rng, randomSpots: number): void {
  const parents = new Set<string>();
  // Right at the race points: a forged sibling of the first block after the branch point.
  for (const b of s.branches) parents.add(b.parentIdx < 0 ? s.anchor : s.main[b.parentIdx]);
  // Just after each race: the block the fork goes on with after a step back.
  for (const b of s.branches) if (b.parentIdx + 1 < s.main.length) parents.add(s.main[b.parentIdx + 1]);
  for (let i = 0; i < randomSpots; i++) parents.add(s.main[rng.int(s.main.length)]);
  for (const p of parents) {
    const f = tree.mine(p, 2, 'forged');
    const c = tree.mine(f, 2, 'forged-child');
    s.forged.push([f, c]);
  }
}

function finishWorld(name: string, tree: Tree, base: string[], senders: SenderSpec[], started: number): World {
  const allKeys = [...tree.map.keys()].filter((k) => k !== tree.genesis);
  const forgedKeys = allKeys.filter((k) => tree.get(k).kind !== 'valid');
  // Control: every sender's own chain, fed alone and in order to a fresh node, is
  // accepted block by block. This is the "in order node" the properties refer to.
  for (const s of senders) {
    const f = freshNode();
    try {
      for (const k of tree.path(s.main[s.main.length - 1]).slice(1)) {
        const r = f.acceptBlock(tree.get(k).block);
        assert.ok(r.status === 'accepted' && r.newTip, `set up: ${name}/${s.name} in order: ${JSON.stringify(r)}`);
      }
    } finally {
      f.close();
    }
  }
  return { name, tree, base, senders, allKeys, forgedKeys, blocks: allKeys.length, buildMs: Date.now() - started };
}

// Above height 100. The node holds 160 blocks.
//   H, H2: one heavy far fork from height 100 with two senders. It has twice the
//          work of the blocks it replaces even after NF has won. Races of 1, 2,
//          3, 10, 11 blocks, two races on one block, a 25 block branch from a
//          point 14 blocks into the fork (far more than 10 below its end).
//   M:     a far fork from height 125 that reaches twice the work with its last block.
//   L:     a far fork from height 135 with more work than the tip and less than twice.
//   NF:    a near fork from height 152 with more work than the tip.
//   NF2:   a near fork from height 156 with less work.
function buildHigh(): World {
  const started = Date.now();
  const tree = newTree(1);
  const rng = makeRng(0x1001);
  const base = [tree.genesis, ...tree.chain(tree.genesis, 160, (i) => (i < 10 ? 12 : 1 + rng.int(3)))];
  const at = (h: number) => tree.get(base[h]);
  const tip = at(160);

  const nf = spec(tree, 'NF', 'near, heavier', base[152], tree.chain(base[152], 10, () => 1 + rng.int(3)));
  while (tree.get(nf.main[nf.main.length - 1]).work <= tip.work) nf.main.push(tree.mine(nf.main[nf.main.length - 1], 1));
  addBranch(tree, nf, 1, 2);
  addBranch(tree, nf, 5, 3);
  mainHeaviest(tree, nf);

  const nf2 = spec(tree, 'NF2', 'near, lighter', base[156], tree.chain(base[156], 3, () => 3));
  assert.ok(tree.get(nf2.main[2]).work < tip.work, 'set up: NF2 is lighter than the tip');

  const nfTop = tree.get(nf.main[nf.main.length - 1]).work;
  const hNeed = ((nfTop - at(100).work) * 2n * 11n) / 10n;
  const h = spec(tree, 'H', 'far from 100, heavy', base[100], [tree.mine(base[100], 1)]);
  while (tree.get(h.main[h.main.length - 1]).work - at(100).work < hNeed) h.main.push(tree.mine(h.main[h.main.length - 1], 1));
  for (let i = 0; i < 4; i++) h.main.push(tree.mine(h.main[h.main.length - 1], 1));
  const hl = h.main.length;
  addBranch(tree, h, -1, 2);
  addBranch(tree, h, 3, 2);
  addBranch(tree, h, 14, 25);
  addBranch(tree, h, 20, 10);
  addBranch(tree, h, 20, 3);
  addBranch(tree, h, 30, 11);
  addBranch(tree, h, 40, 1);
  addBranch(tree, h, 41, 2);
  // Race points less than 10 apart, so two steps back in a row can use up the
  // spare headers (spec: the fork is then given up and weighed again).
  addBranch(tree, h, 45, 1);
  addBranch(tree, h, 50, 2);
  addBranch(tree, h, 54, 1);
  addBranch(tree, h, 58, 3);
  addBranch(tree, h, hl - 12, 5);
  addBranch(tree, h, hl - 8, 7);
  mainHeaviest(tree, h);
  // The long branch alone never has the work (so no abandoned branch can win).
  const long = h.branches[2].keys;
  assert.ok(tree.get(long[long.length - 1]).work - at(100).work < 2n * (tip.work - at(100).work), 'set up: the long branch of H is light');
  addForged(tree, h, rng, 4);
  const h2: SenderSpec = { ...h, name: 'H2', role: 'same fork as H, second sender' };

  const mNeed = 2n * (tip.work - at(125).work);
  const m = spec(tree, 'M', 'far from 125, marginal', base[125], [tree.mine(base[125], 1)]);
  while (tree.get(m.main[m.main.length - 1]).work - at(125).work < mNeed) m.main.push(tree.mine(m.main[m.main.length - 1], 1));
  addBranch(tree, m, 5, 3);
  addBranch(tree, m, 15, 10);
  mainHeaviest(tree, m);
  addForged(tree, m, rng, 1);

  const l = spec(tree, 'L', 'far from 135, ahead of the tip, less than twice', base[135], [tree.mine(base[135], 1)]);
  while (tree.get(l.main[l.main.length - 1]).work <= tip.work) l.main.push(tree.mine(l.main[l.main.length - 1], 1 + rng.int(2)));
  l.main.push(tree.mine(l.main[l.main.length - 1], 2));
  addBranch(tree, l, 8, 2);
  mainHeaviest(tree, l);
  assert.ok(tree.get(l.main[l.main.length - 1]).work - at(135).work < 2n * (tip.work - at(135).work), 'set up: L has less than twice the work');
  addForged(tree, l, rng, 1);

  return finishWorld('HIGH', tree, base, [h, h2, m, l, nf, nf2], started);
}

// Near the genesis block. The node holds 45 blocks. Every far fork here has
// fewer than 91 headers below its first blocks.
//   HL, HL2: a heavy far fork from height 3 with two senders, races and a 14 block branch.
//   LL: a light far fork from height 15.
//   NL: a near fork from height 37 with more work than the tip.
function buildLow(): World {
  const started = Date.now();
  const tree = newTree(2);
  const rng = makeRng(0x2002);
  const base = [tree.genesis, ...tree.chain(tree.genesis, 45, (i) => (i < 10 ? 12 : 1 + rng.int(3)))];
  const at = (h: number) => tree.get(base[h]);
  const tip = at(45);

  const nl = spec(tree, 'NL', 'near, heavier', base[37], tree.chain(base[37], 9, () => 1 + rng.int(3)));
  while (tree.get(nl.main[nl.main.length - 1]).work <= tip.work) nl.main.push(tree.mine(nl.main[nl.main.length - 1], 1));
  addBranch(tree, nl, 2, 2);
  mainHeaviest(tree, nl);

  const nlTop = tree.get(nl.main[nl.main.length - 1]).work;
  const need = ((nlTop - at(3).work) * 2n * 11n) / 10n;
  const hl = spec(tree, 'HL', 'far from 3, heavy', base[3], [tree.mine(base[3], 1)]);
  while (tree.get(hl.main[hl.main.length - 1]).work - at(3).work < need) hl.main.push(tree.mine(hl.main[hl.main.length - 1], 1));
  for (let i = 0; i < 3; i++) hl.main.push(tree.mine(hl.main[hl.main.length - 1], 1));
  const n = hl.main.length;
  addBranch(tree, hl, -1, 3);
  addBranch(tree, hl, 4, 3);
  addBranch(tree, hl, 10, 14);
  addBranch(tree, hl, 12, 10);
  addBranch(tree, hl, 12, 2);
  addBranch(tree, hl, Math.min(16, n - 12), 1);
  addBranch(tree, hl, Math.min(20, n - 10), 2);
  addBranch(tree, hl, Math.min(25, n - 15), 11);
  addBranch(tree, hl, Math.min(30, n - 9), 1);
  addBranch(tree, hl, Math.min(31, n - 8), 1);
  addBranch(tree, hl, n - 6, 4);
  mainHeaviest(tree, hl);
  addForged(tree, hl, rng, 3);

  const ll = spec(tree, 'LL', 'far from 15, light', base[15], tree.chain(base[15], 16, () => 2));
  addBranch(tree, ll, 6, 3);
  mainHeaviest(tree, ll);
  assert.ok(tree.get(ll.main[ll.main.length - 1]).work - at(15).work < 2n * (tip.work - at(15).work), 'set up: LL is light');
  addForged(tree, ll, rng, 1);

  const hl2: SenderSpec = { ...hl, name: 'HL2', role: 'same fork as HL, second sender' };
  return finishWorld('LOW', tree, base, [hl, hl2, ll, nl], started);
}

// ---------------------------------------------------------------- one schedule

type Mode = 'memory' | 'ids' | 'mixed' | 'tight';
const MODES: Mode[] = ['memory', 'ids', 'mixed', 'tight'];
// An empty block takes 172 + 4 bytes: in the mixed mode a fork's first 15 blocks wait in memory, then only ids are kept.
const MIXED_BYTES = 176 * 15;

interface Stats {
  schedules: Record<Mode, number>;
  calls: number;
  results: Record<string, number>;
  weighs: number;
  rewinds: number;
  giveUps: number;
  giveUpsShallow: number;
  refetches: number;
  started: number;
  forgedRefused: number;
  forgedOrphan: number;
  deepSwitches: Record<Mode, number>;
  nearSwitches: number;
  farWorkTrue: number;
  farWorkTrueNoWeigh: Record<string, number>;
  liveWins: number;
  liveFarWins: number;
  liveNotQualified: number;
  liveOvertaken: number;
  maxPasses: number;
  replays: number;
  tooLong: number;
  orphanPeak: number;
  f1: number;
}

function newStats(): Stats {
  return {
    schedules: { memory: 0, ids: 0, mixed: 0, tight: 0 },
    calls: 0,
    results: {},
    weighs: 0,
    rewinds: 0,
    giveUps: 0,
    giveUpsShallow: 0,
    refetches: 0,
    started: 0,
    forgedRefused: 0,
    forgedOrphan: 0,
    deepSwitches: { memory: 0, ids: 0, mixed: 0, tight: 0 },
    nearSwitches: 0,
    farWorkTrue: 0,
    farWorkTrueNoWeigh: {},
    liveWins: 0,
    liveFarWins: 0,
    liveNotQualified: 0,
    liveOvertaken: 0,
    maxPasses: 0,
    replays: 0,
    tooLong: 0,
    orphanPeak: 0,
    f1: 0,
  };
}

interface SenderRun {
  spec: SenderSpec;
  slot: ForkSlot;
  queue: string[];
  lastMain: number;
  reactions: number;
}

const replayed = new Set<string>();

class Schedule {
  readonly w: World;
  readonly tree: Tree;
  readonly seed: number;
  readonly mode: Mode;
  readonly rng: Rng;
  readonly stats: Stats;
  readonly node: ChainState;
  // Private fields are read through this.
  readonly n: any;
  readonly slots: ForkSlot[] = [];
  phase = 'base';
  step = 0;
  weighedNow: string[] = [];

  constructor(w: World, seed: number, stats: Stats) {
    this.w = w;
    this.tree = w.tree;
    this.seed = seed;
    this.stats = stats;
    this.rng = makeRng(seed);
    this.mode = MODES[seed % MODES.length];
    stats.schedules[this.mode]++;
    const farFork =
      this.mode === 'ids' ? { bodyBytes: 0 } : this.mode === 'mixed' ? { bodyBytes: MIXED_BYTES } : this.mode === 'tight' ? { blocks: TIGHT_BLOCKS } : undefined;
    this.node = freshNode(farFork);
    this.n = this.node as any;
    for (const k of w.base.slice(1)) {
      const r = this.node.acceptBlock(this.tree.get(k).block);
      assert.ok(r.status === 'accepted' && r.newTip, this.msg(`base block: ${JSON.stringify(r)}`));
    }
    this.hook();
  }

  msg(s: string): string {
    return `[seed ${this.seed} tree ${this.w.name} mode ${this.mode} phase ${this.phase} step ${this.step}] ${s}`;
  }

  tipKey(): string {
    return toHex(this.node.tip().id);
  }

  // Observers on three private steps. They only record and check; each calls
  // the real step unchanged.
  hook(): void {
    const n = this.n;
    const self = this;
    const weigh = n.weigh;
    n.weigh = function (this: any, probe: any, block: Block, id: Bytes) {
      const key = toHex(id);
      self.weighedNow.push(key);
      self.stats.weighs++;
      const tb = self.tree.map.get(key);
      assert.ok(tb && tb.kind === 'valid', self.msg(`1c: a block that fails the in order check reached the weighing step (${tb?.kind ?? 'unknown'})`));
      assert.ok(equal(block.header.prevId, probe.tipId), self.msg('3: a weighed block builds on the last block of its probe'));
      return weigh.call(this, probe, block, id);
    };
    const rewind = n.rewind;
    n.rewind = function (this: any, probe: any, back: number) {
      self.stats.rewinds++;
      assert.ok(back >= 1 && back <= D, self.msg(`a step back of ${back}`));
      return rewind.call(this, probe, back);
    };
    const switchTo = n.switchTo;
    n.switchTo = function (this: any, target: any, reportHeight: number) {
      const oldKey = toHex(this.tipEntry.id);
      const hw: number = this.highWaterValue;
      const r = switchTo.call(this, target, reportHeight);
      const newKey = toHex(this.tipEntry.id);
      if (newKey !== oldKey) self.checkSwitch(oldKey, hw, newKey);
      return r;
    };
  }

  // 1d: the reference rule for a switch of the best chain.
  checkSwitch(oldKey: string, hw: number, newKey: string): void {
    const t = this.tree;
    const old = t.map.get(oldKey)!;
    const nw = t.map.get(newKey);
    assert.ok(nw, this.msg('1a: the new tip is a block of the tree'));
    const f = t.get(t.lca(oldKey, newKey));
    for (let cur = nw; cur.key !== f.key; cur = t.get(cur.parent)) {
      assert.equal(cur.kind, 'valid', this.msg('1a: a forged block on the new best chain'));
    }
    const top = Math.max(old.height, hw);
    if (top - f.height > D) {
      assert.ok(nw.work - f.work >= 2n * (old.work - f.work), this.msg(`1d: a far switch from fork height ${f.height} (top ${top}) without twice the work`));
      this.stats.deepSwitches[this.mode]++;
    } else {
      assert.ok(nw.work > old.work, this.msg(`1d: a near switch from fork height ${f.height} without more work`));
      this.stats.nearSwitches++;
    }
  }

  // The reference answer to "is a block on this parent on a far fork".
  farModel(parentKey: string): boolean {
    const tip = this.tipKey();
    const f = this.tree.lca(parentKey, tip);
    if (f === tip) return false;
    const top = Math.max(this.node.tip().height, this.node.highWater());
    return top - this.tree.get(f).height > D;
  }

  inIds(holder: any, b: TB): boolean {
    if (!holder || holder.dead) return false;
    const i = b.height - holder.firstHeight;
    return i >= 0 && i < holder.count && equal(holder.ids.subarray(i * 32, i * 32 + 32), b.id);
  }

  admittedBefore(b: TB): boolean {
    return (this.n.admissions as any[]).some((a) => this.inIds(a, b));
  }

  allSlots(): ForkSlot[] {
    return [...this.slots, this.n.localSlot as ForkSlot];
  }

  fingerprint(): string {
    const n = this.n;
    const parts: string[] = [this.tipKey(), String(this.node.highWater()), String(n.probes.size), String(n.probeBlocks)];
    for (const s of this.allSlots()) {
      const p = s.probe as any;
      parts.push(
        p === null
          ? '-'
          : [p.dead, p.count, toHex(p.tipId), p.stepped, p.peak, p.recent.length, p.work, p.gain, p.blocks?.length ?? 'x', p.bytes, p.firstHeight].join(','),
      );
    }
    parts.push(String(n.orphans.size), String(n.orphanBytes), String(n.passedOrphans.size));
    for (const a of n.admissions) parts.push(`${a.firstHeight}/${a.count}`);
    return parts.join('|');
  }

  // One call of acceptBlock with every per call check.
  deliver(key: string, slot: ForkSlot | null): AcceptResult {
    const t = this.tree;
    const b = t.get(key);
    const h = b.block.header;
    const useSlot = slot ?? (this.n.localSlot as ForkSlot);
    this.step++;
    this.stats.calls++;

    const before = this.fingerprint();
    const fw = this.node.farWork(h, useSlot);
    assert.equal(this.fingerprint(), before, this.msg('4: farWork changed the state'));
    if (fw) this.stats.farWorkTrue++;

    const storedBefore = this.node.hasBlock(b.id);
    const parentStored = this.node.hasBlock(h.prevId);
    const probe = useSlot.probe as any;
    const inIdsBefore = this.inIds(probe, b);
    const extendsBefore = this.node.extendsFork(h, useSlot);
    const farParent = parentStored ? this.farModel(b.parent) : false;
    const admitted = this.admittedBefore(b);
    const tipWorkBefore = this.node.tip().chainWork;
    const ref = this.reference(key);
    const anchorFork = probe && !probe.dead ? this.tree.get(this.tree.lca(toHex(probe.anchorId), this.tipKey())).height : -1;

    this.weighedNow = [];
    const r = slot === null ? this.node.acceptBlock(b.block) : this.node.acceptBlock(b.block, { slot });
    const selfWeighed = this.weighedNow.includes(key);
    const storedAfter = this.node.hasBlock(b.id);
    const code = r.status === 'rejected' ? `rejected:${r.code}` : r.status;
    this.stats.results[code] = (this.stats.results[code] ?? 0) + 1;
    if (r.status === 'weighed' && r.started) this.stats.started++;
    if (r.status === 'weighed' && r.refetchFrom !== undefined) this.stats.refetches++;

    // 1b and 1c.
    if (b.kind === 'valid') {
      if (r.status === 'rejected') {
        assert.ok(r.code === 'fork-too-long' && this.mode === 'tight', this.msg(`1b: a block a fresh in order node accepts was rejected: ${JSON.stringify(r)} (h ${b.height})`));
        this.stats.tooLong++;
      }
    } else {
      assert.ok(r.status === 'rejected' || r.status === 'orphan', this.msg(`1c: a ${b.kind} block got ${JSON.stringify(r)}`));
      assert.ok(!storedAfter, this.msg(`1c: a ${b.kind} block was stored`));
      if (r.status === 'rejected') this.stats.forgedRefused++;
      else this.stats.forgedOrphan++;
    }
    // 1e: what each answer says about storage.
    if (r.status === 'accepted') assert.ok(storedAfter, this.msg('1e: accepted but not stored'));
    if (r.status === 'weighed' || r.status === 'orphan') assert.ok(!storedAfter, this.msg(`1e: ${r.status} but stored`));
    if (r.status === 'known') assert.ok(storedBefore, this.msg('1e: known for a block that was not stored'));
    if (storedBefore) assert.equal(r.status, 'known', this.msg('1e: a stored block is known'));

    // 1e: the cases the reference decides alone.
    if (b.kind === 'valid' && !storedBefore && !inIdsBefore) {
      if (parentStored && !farParent) {
        assert.equal(r.status, 'accepted', this.msg(`1e: a valid block on a near fork (h ${b.height}) was not stored: ${JSON.stringify(r)}`));
        assert.ok(!selfWeighed, this.msg('1e: a near block was weighed'));
      }
      if (parentStored && farParent && !admitted) {
        assert.ok(selfWeighed, this.msg(`1e: a valid far fork block (h ${b.height}) was not weighed: ${JSON.stringify(r)}`));
      }
      if (parentStored && farParent && admitted) {
        assert.equal(r.status, 'accepted', this.msg('1e: an admitted block is stored on the second pass'));
      }
      if (!parentStored && !extendsBefore) {
        assert.equal(r.status, 'orphan', this.msg(`1e: a block with no known parent off the slot's fork got ${JSON.stringify(r)}`));
      }
    }
    if (inIdsBefore && !storedBefore) assert.equal(r.status, 'weighed', this.msg('a block the slot weighed already is answered from the ids'));

    // 1f: the weighing step ends exactly where the reference says. A plain
    // 'weighed' answer for the block itself is right only when its chain is far
    // and short of twice the work, both counted from the block where the chain
    // really leaves the best chain. A request to send the fork again is right
    // only when the chain is near or has the work.
    if (selfWeighed && r.status === 'weighed') {
      const plain = r.refetchFrom === undefined;
      if (plain && (!ref.far || ref.wins)) {
        // Finding F1 (see the FINDING test below): the node measures from the
        // probe's anchor even after the best chain has moved onto blocks of the
        // fork, so it asks for more work than the reference does.
        const stale = probe !== null && !probe.dead && anchorFork < ref.forkHeight;
        if (KNOWN_F1 && stale) this.stats.f1++;
        else assert.fail(this.msg(`1f: block at height ${b.height} weighed although its chain is ${ref.far ? 'far with twice the work' : 'near'} (fork height ${ref.forkHeight})`));
      }
      if (!plain && this.weighedNow.length === 1) {
        assert.ok(!ref.far || ref.wins, this.msg(`1f: a far chain without twice the work was admitted (fork height ${ref.forkHeight})`));
      }
    }

    // 4: farWork against what happened.
    // Since the fix of finding F1 and of review 4 finding 1, farWork measures a
    // fork from where it leaves the best chain now, as the weighing step does.
    // A weighed block of a fork that stopped being far is stored or asked for
    // again at once, and farWork is false for it. A fork too long to weigh
    // costs a full check per block whatever its place, and farWork stays true.
    if (selfWeighed) {
      const retired = !parentStored && probe !== null && probe.dead;
      assert.equal(fw, retired || ref.far, this.msg(`4: the block was weighed and farWork was ${fw} (reference: ${ref.far ? 'far' : 'near'}, fork height ${ref.forkHeight}): ${JSON.stringify(r)}`));
    }
    if (r.status === 'weighed' && !inIdsBefore) assert.ok(selfWeighed, this.msg('4: weighed for a block the slot had not weighed, without the weighing step'));
    if (r.status === 'rejected' && r.code === 'bad-difficulty' && (parentStored ? farParent : probe !== null && (probe.dead || ref.far))) {
      assert.ok(fw, this.msg('4: a full check on the far fork path ran while farWork was false'));
    }
    if (!storedBefore && storedAfter && !selfWeighed) assert.ok(!fw, this.msg('4: farWork was true for a block stored as an ordinary block'));
    if (parentStored && !storedBefore && !inIdsBefore && b.kind === 'valid') {
      assert.equal(fw, farParent && !admitted, this.msg('4: farWork for a block with a stored parent is the reference answer'));
    }
    if (fw && !selfWeighed) {
      const why =
        r.status === 'orphan' && extendsBefore && useSlot.probe === null ? 'gave the fork up' : r.status === 'rejected' ? `rejected ${r.code}` : `other ${r.status}`;
      this.stats.farWorkTrueNoWeigh[why] = (this.stats.farWorkTrueNoWeigh[why] ?? 0) + 1;
    }

    // Giving a fork up. A give up with a step back of at most 10 means the node
    // no longer held 91 headers below the place.
    if (r.status === 'orphan' && extendsBefore && probe && useSlot.probe === null) {
      this.stats.giveUps++;
      const j = h.height - 1 - probe.firstHeight;
      const back = equal(probe.tipId, h.prevId) ? 0 : probe.count - 1 - j;
      if (back <= D) this.stats.giveUpsShallow++;
    }

    assert.ok(this.node.tip().chainWork >= tipWorkBefore, this.msg('1d: the chain work of the tip went down'));
    this.checkBook();
    return r;
  }

  // 3: bookkeeping.
  checkBook(): void {
    const n = this.n;
    const t = this.tree;
    let sum = 0;
    for (const p of n.probes as Set<any>) {
      sum += p.count;
      assert.ok(!p.dead, this.msg('3: a dead probe is in the live set'));
      assert.ok(p.slot.probe === p, this.msg('3: a live probe is no longer the probe of its slot, its count is never given back'));
      this.checkProbe(p);
    }
    assert.equal(n.probeBlocks, sum, this.msg('3: probeBlocks is the sum of the counts of the live probes'));
    for (const s of this.allSlots()) {
      const p = s.probe as any;
      if (p === null) continue;
      assert.ok(p.slot === s, this.msg('3: a probe belongs to the slot that holds it'));
      assert.equal(n.probes.has(p), !p.dead, this.msg('3: a slot probe is in the live set exactly when it is not dead'));
    }
    const orphans = n.orphans as Map<string, Block>;
    assert.ok(orphans.size <= 200, this.msg('3: orphan pool over 200 blocks'));
    if (orphans.size > this.stats.orphanPeak) this.stats.orphanPeak = orphans.size;
    let bytes = 0;
    for (const [k, b] of orphans) {
      const size = n.orphanSizes.get(k);
      assert.equal(size, HEADER_BYTES + serializeBody(b.txs).length, this.msg('3: orphan size'));
      bytes += size;
      assert.ok(n.orphansByParent.get(toHex(b.header.prevId))?.has(k), this.msg('3: an orphan is listed under its parent'));
    }
    assert.equal(n.orphanSizes.size, orphans.size, this.msg('3: orphanSizes matches the pool'));
    assert.equal(n.orphanBytes, bytes, this.msg('3: orphanBytes is the sum of the sizes'));
    assert.ok(bytes <= 32 * 1024 * 1024, this.msg('3: orphan pool over 32 MiB'));
    let listed = 0;
    for (const set of (n.orphansByParent as Map<string, Set<string>>).values()) {
      assert.ok(set.size > 0, this.msg('3: an empty set in orphansByParent'));
      for (const k of set) assert.ok(orphans.has(k), this.msg('3: orphansByParent lists a block that is not in the pool'));
      listed += set.size;
    }
    assert.equal(listed, orphans.size, this.msg('3: every orphan listed once'));
    assert.ok(n.admissions.length <= 2, this.msg('3: more than 2 admissions'));
    assert.ok(n.passedOrphans.size <= 2048, this.msg('3: more than 2048 passed orphans'));
    const tip = this.node.tip();
    const hw = this.node.highWater();
    assert.ok(hw >= tip.height && hw <= tip.height + D, this.msg(`1d: highWater ${hw} outside [${tip.height}, ${tip.height + D}]`));
    const tb = t.map.get(toHex(tip.id));
    assert.ok(tb && tb.kind === 'valid', this.msg('1a: the tip is a valid block of the tree'));
    assert.equal(tip.chainWork, tb.work, this.msg('1a: the chain work of the tip'));
  }

  checkProbe(p: any, full = false): void {
    const t = this.tree;
    const anchor = t.map.get(toHex(p.anchorId));
    assert.ok(anchor && anchor.kind === 'valid', this.msg('3: the anchor of a probe is a valid block'));
    assert.ok(this.node.hasBlock(p.anchorId), this.msg('3: the anchor of a live probe is stored'));
    assert.equal(p.firstHeight, anchor.height + 1, this.msg('3: firstHeight'));
    assert.ok(p.count * 32 <= p.ids.length, this.msg('3: count fits the ids'));
    let prev = anchor.key;
    let gain = 0n;
    for (let i = 0; i < p.count; i++) {
      const key = toHex(p.ids.subarray(i * 32, i * 32 + 32));
      const b = t.map.get(key);
      assert.ok(b && b.kind === 'valid', this.msg(`1c: probe holds a block that fails the in order check (${b?.kind ?? 'unknown'})`));
      assert.equal(b.parent, prev, this.msg('3: the ids of a probe form a chain'));
      gain += b.block.header.difficulty;
      prev = key;
    }
    assert.equal(toHex(p.tipId), prev, this.msg('3: tipId is the last weighed block'));
    assert.equal(p.gain, gain, this.msg('3: gain is the work of the weighed blocks'));
    assert.equal(p.work, anchor.work + gain, this.msg('3: work is the chain work up to the last weighed block'));
    if (p.blocks) {
      assert.equal(p.blocks.length, p.count, this.msg('3: one held block per weighed id'));
      let bytes = 0;
      for (const b of p.blocks as Block[]) bytes += HEADER_BYTES + serializeBody(b.txs).length;
      assert.equal(p.bytes, bytes, this.msg('3: bytes of the held blocks'));
    }
    const recent = p.recent as BlockHeader[];
    assert.ok(recent.length >= 1 && recent.length <= CONTEXT + D, this.msg(`3: recent holds ${recent.length} headers`));
    const last = recent[recent.length - 1];
    assert.equal(last.height, t.get(prev).height, this.msg('3: the last header of recent is at the height of the tip'));
    for (let i = 1; i < recent.length; i++) assert.equal(recent[i].height, recent[i - 1].height + 1, this.msg('3: recent heights follow'));
    if (full) {
      assert.equal(toHex(blockId(last)), prev, this.msg('3: the last header of recent is the tip of the probe'));
      for (let i = 1; i < recent.length; i++) assert.ok(equal(recent[i].prevId, blockId(recent[i - 1])), this.msg('3: recent is a chain'));
      // recent is the true ancestry of the probe's tip.
      const truth = t.headersTo(prev, recent.length);
      for (let i = 0; i < recent.length; i++) assert.ok(equal(blockId(recent[i]), blockId(truth[i])), this.msg('3: recent is the ancestry of the tip'));
    }
  }

  // ------------------------------------------------ the random part

  stream(s: SenderSpec): string[] {
    const r = this.rng;
    const t = this.tree;
    const out: string[] = [];
    const byParent = new Map<number, Branch[]>();
    for (const b of s.branches) byParent.set(b.parentIdx, [...(byParent.get(b.parentIdx) ?? []), b]);
    const forgedOn = new Map<string, [string, string][]>();
    for (const pair of s.forged) {
      const p = t.get(pair[0]).parent;
      forgedOn.set(p, [...(forgedOn.get(p) ?? []), pair]);
    }
    // Sometimes the sender begins with blocks the node holds, as a sync from below does.
    if (r.chance(0.2)) {
      const ah = t.get(s.anchor).height;
      for (let h = Math.max(1, ah - 3); h <= ah; h++) out.push(t.ancestorAt(s.anchor, h));
    }
    const raceP = 0.15 + r.int(40) / 100;
    for (let i = -1; i < s.main.length; i++) {
      if (i >= 0) out.push(s.main[i]);
      const parentKey = i < 0 ? s.anchor : s.main[i];
      // A race on the sender's side: it had a branch first, then its main chain.
      for (const b of byParent.get(i) ?? []) {
        if (r.chance(raceP)) out.push(...b.keys.slice(0, 1 + r.int(b.keys.length)));
      }
      for (const [f, c] of forgedOn.get(parentKey) ?? []) {
        if (r.chance(0.4)) {
          out.push(f);
          if (r.chance(0.7)) out.push(c);
        }
      }
      // Two steps back in a row: a branch less than 10 below, then one that
      // leaves less than 10 below that branch's own point.
      if (i >= 2 && r.chance(0.06)) {
        const first = s.branches.filter((b) => b.parentIdx < i && b.parentIdx >= i - D);
        if (first.length > 0) {
          const b1 = r.pick(first);
          const k1 = 1 + r.int(Math.min(2, b1.keys.length));
          out.push(...b1.keys.slice(0, k1));
          const second = s.branches.filter((b) => b.parentIdx < b1.parentIdx && b.parentIdx >= b1.parentIdx + k1 - D);
          if (second.length > 0) {
            const b2 = r.pick(second);
            out.push(...b2.keys.slice(0, 1 + r.int(b2.keys.length)));
          }
        }
      }
      // The sender moves to a branch that leaves its chain lower down, then back.
      if (i >= 2 && r.chance(0.03)) {
        const lower = s.branches.filter((b) => b.parentIdx < i);
        if (lower.length > 0) {
          const b = r.pick(lower);
          out.push(...b.keys.slice(0, 1 + r.int(b.keys.length)));
        }
      }
    }
    // The random part stops anywhere.
    const cut = r.chance(0.35) ? out.length : Math.max(1, Math.floor((out.length * (20 + r.int(81))) / 100));
    const arr = out.slice(0, cut);
    // Children before parents.
    const swapP = r.int(15) / 100;
    for (let i = 0; i + 1 < arr.length; i++) {
      if (r.chance(swapP)) {
        const j = Math.min(arr.length - 1, i + 1 + r.int(4));
        const x = arr[i];
        arr[i] = arr[j];
        arr[j] = x;
      }
    }
    // Repeats.
    const repP = r.int(10) / 100;
    const res: string[] = [];
    for (const k of arr) {
      res.push(k);
      if (r.chance(repP)) res.push(r.chance(0.5) ? k : res[r.int(res.length)]);
    }
    return res;
  }

  newSlot(): ForkSlot {
    const s: ForkSlot = { probe: null };
    this.slots.push(s);
    return s;
  }

  // Index in main of the highest block of the sender's chain that the node holds.
  shared(s: SenderSpec): number {
    for (let i = s.main.length - 1; i >= 0; i--) if (this.node.hasBlock(this.tree.get(s.main[i]).id)) return i;
    return -1;
  }

  mainIndex(s: SenderSpec, height: number): number {
    return Math.max(0, height - this.tree.get(s.main[0]).height);
  }

  run(): void {
    const r = this.rng;
    const t = this.tree;
    this.phase = 'random';
    const senders: SenderRun[] = this.w.senders.map((spec) => ({ spec, slot: this.newSlot(), queue: this.stream(spec), lastMain: -1, reactions: 0 }));
    // A gossip sender relays blocks of every tree in any order, through its
    // own slot or through none (the node's own slot).
    const gossipSlot = this.newSlot();
    const gossip = r.shuffle([...this.w.allKeys]).slice(0, 20 + r.int(60));
    const mainPos = new Map<SenderRun, Map<string, number>>();
    for (const s of senders) mainPos.set(s, new Map(s.spec.main.map((k, i) => [k, i])));

    // In half the schedules one sender syncs its whole chain in the middle of
    // the random part, while the other senders are halfway through theirs.
    let partnerSyncs = 0;
    let syncAt = r.chance(0.5) ? r.int(senders.reduce((n, s) => n + s.queue.length, 0) + 1) : -1;
    while (true) {
      if (syncAt-- === 0) {
        this.sync(r.pick(senders), 'early sync');
        this.phase = 'random';
      }
      const live = senders.filter((s) => s.queue.length > 0);
      const gossipLeft = gossip.length > 0;
      if (live.length === 0 && !gossipLeft) break;
      if (gossipLeft && (live.length === 0 || r.chance(0.12))) {
        this.deliver(gossip.shift()!, r.chance(0.5) ? gossipSlot : null);
        continue;
      }
      const s = r.pick(live);
      // A peer leaves and comes back with a new slot.
      if (r.chance(0.004)) {
        this.node.releaseFork(s.slot);
        assert.equal(s.slot.probe, null, this.msg('3: releaseFork empties the slot'));
        s.slot = this.newSlot();
      }
      const key = s.queue.shift()!;
      const res = this.deliver(key, s.slot);
      const i = mainPos.get(s)!.get(key);
      if (i !== undefined && i > s.lastMain) s.lastMain = i;
      // While this sender is inside a race on its side, a second sender of the
      // same fork syncs it in full now and then. The best chain then moves onto
      // blocks this sender's slot has weighed (the setting of finding F1).
      if (i === undefined && res.status === 'weighed' && partnerSyncs < 2 && r.chance(0.08)) {
        const partner = senders.find((o) => o !== s && o.spec.main === s.spec.main);
        if (partner) {
          partnerSyncs++;
          this.sync(partner, 'partner sync');
          this.phase = 'random';
        }
      }
      // The sender reacts as a sync would, now and then.
      if (s.reactions < 6 && s.lastMain >= 0) {
        if (res.status === 'orphan' && r.chance(0.3)) {
          s.reactions++;
          const again = s.spec.main.slice(this.shared(s.spec) + 1, s.lastMain + 1);
          s.queue.unshift(...(r.chance(0.4) ? again.slice(0, r.int(again.length + 1)) : again));
        } else if (res.status === 'weighed' && res.refetchFrom !== undefined && r.chance(0.6)) {
          s.reactions++;
          const again = s.spec.main.slice(this.mainIndex(s.spec, res.refetchFrom), s.lastMain + 1);
          // A second pass that is cut off leaves part of the fork stored beside the best chain.
          s.queue.unshift(...(r.chance(0.4) ? again.slice(0, r.int(again.length + 1)) : again));
        }
      }
    }

    // ------------------------------------------------ the final sync
    for (const s of r.shuffle([...senders])) this.sync(s, 'sync');
    this.phase = 'end';
    this.finish();
  }

  // One sender sends its whole chain once more, in order, through its own
  // slot, from the last block of it the node holds (property 2).
  sync(s: SenderRun, phase: string): void {
    const t = this.tree;
    this.phase = `${phase} ${s.spec.name}`;
    const main = s.spec.main;
    const cTip = main[main.length - 1];
    const startQ = this.qualifies(cTip);
    let from = this.shared(s.spec) + 1;
    let passes = 0;
    let dropped = false;
    const log: string[] = [];
    while (from < main.length) {
      passes++;
      assert.ok(passes <= MAX_PASSES, this.msg(`2: the sync of ${s.spec.name} needed more than ${MAX_PASSES} passes, the fork stalls. Passes (from index, stop index, answer): ${log.slice(-8).join('; ')}`));
      let next: number | null = null;
      for (let i = from; i < main.length; i++) {
        const res = this.deliver(main[i], s.slot);
        if (res.status === 'orphan' || res.status === 'rejected' || (res.status === 'weighed' && res.refetchFrom !== undefined)) {
          log.push(`${from}, ${i}, ${JSON.stringify(res)}`);
        }
        if (res.status === 'weighed' && res.refetchFrom !== undefined) {
          next = this.mainIndex(s.spec, res.refetchFrom);
          break;
        }
        if (res.status === 'rejected') {
          dropped = true;
          break;
        }
      }
      // As the peer to peer sync does: a block answered 'orphan' does not end
      // the batch. When the pass is over and the node holds the last block of
      // the chain neither stored nor as the last block of the slot's fork, the
      // sender shows the chain again from the last block the node holds.
      if (next === null && !dropped) {
        const p = s.slot.probe as any;
        const tipHeld = this.node.hasBlock(t.get(cTip).id) || (p !== null && toHex(p.tipId) === cTip);
        if (!tipHeld) next = this.shared(s.spec) + 1;
      }
      if (next === null || dropped) break;
      from = next;
    }
    if (passes > this.stats.maxPasses) this.stats.maxPasses = passes;
    if (this.mode === 'tight') return;
    const endQ = this.qualifies(cTip);
    assert.ok(!endQ.q, this.msg(`2: ${s.spec.name} (${s.spec.role}) wins against the node's state (${endQ.far ? 'far' : 'near'}) and the node is not on it after a full sync`));
    const onIt = t.lca(cTip, this.tipKey()) === cTip;
    if (startQ.q && onIt) {
      this.stats.liveWins++;
      if (startQ.far) this.stats.liveFarWins++;
    } else if (startQ.q) this.stats.liveOvertaken++;
    else this.stats.liveNotQualified++;
  }

  // Where the chain of this block leaves the best chain, whether that is far,
  // and whether the chain wins there, against the node's present state.
  reference(key: string): { far: boolean; wins: boolean; forkHeight: number } {
    const t = this.tree;
    const tipKey = this.tipKey();
    const tip = t.get(tipKey);
    const b = t.get(key);
    const f = t.get(t.lca(key, tipKey));
    const top = Math.max(tip.height, this.node.highWater());
    const far = f.key !== tipKey && top - f.height > D;
    return { far, wins: far ? b.work - f.work >= 2n * (tip.work - f.work) : b.work > tip.work, forkHeight: f.height };
  }

  // Does this chain win against the node's present state by the reference rule?
  qualifies(cKey: string): { q: boolean; far: boolean } {
    const t = this.tree;
    const tipKey = this.tipKey();
    const f = t.lca(cKey, tipKey);
    if (f === cKey) return { q: false, far: false };
    const tip = t.get(tipKey);
    const c = t.get(cKey);
    const fb = t.get(f);
    const top = Math.max(tip.height, this.node.highWater());
    if (top - fb.height > D) return { q: c.work - fb.work >= 2n * (tip.work - fb.work), far: true };
    return { q: c.work > tip.work, far: false };
  }

  finish(): void {
    const t = this.tree;
    // 1a: the best chain is a chain of valid tree blocks.
    const tipKey = this.tipKey();
    const path = t.path(tipKey);
    for (let h = 0; h < path.length; h++) {
      const hd = this.node.headerAt(h);
      assert.ok(hd && toHex(blockId(hd)) === path[h], this.msg(`1a: the best chain at height ${h}`));
      assert.equal(t.get(path[h]).kind, 'valid', this.msg(`1a: a forged block at height ${h} of the best chain`));
    }
    assert.equal(this.node.headerAt(path.length), undefined, this.msg('1a: nothing above the tip'));
    for (const k of this.w.forgedKeys) assert.ok(!this.node.hasBlock(t.get(k).id), this.msg('1c: a forged block is stored'));
    for (const p of this.n.probes as Set<any>) this.checkProbe(p, true);
    // 1a: a fresh node fed only this chain, in order.
    const memo = `${this.w.name}:${tipKey}`;
    if (!replayed.has(memo)) {
      const f = freshNode();
      try {
        for (const k of path.slice(1)) {
          const res = f.acceptBlock(t.get(k).block);
          assert.ok(res.status === 'accepted' && res.newTip, this.msg(`1a: a fresh node refuses block ${t.get(k).height} of the best chain: ${JSON.stringify(res)}`));
        }
        assert.equal(this.tipKey(), toHex(f.tip().id), this.msg('1a: same tip'));
        assert.equal(this.node.tip().chainWork, f.tip().chainWork, this.msg('1a: same chain work'));
      } finally {
        f.close();
      }
      replayed.add(memo);
      this.stats.replays++;
    }
    // 3: nothing is left once every slot is released.
    for (const s of this.allSlots()) this.node.releaseFork(s);
    assert.equal(this.n.probes.size, 0, this.msg('3: a live probe is left after releaseFork on every slot'));
    assert.equal(this.n.probeBlocks, 0, this.msg('3: probeBlocks is not 0 after releaseFork on every slot'));
    for (const s of this.allSlots()) assert.equal(s.probe, null, this.msg('3: a slot still holds a probe'));
    this.checkBook();
  }

  close(): void {
    this.node.close();
  }
}

// ---------------------------------------------------------------- the tests

const SEED_ENV = process.env.FARFORK_SEED;
const COUNT_ENV = process.env.FARFORK_SCHEDULES;

function runWorld(t: TestContext, w: World, firstSeed: number, count: number, shallowGiveUps: boolean): void {
  const stats = newStats();
  const started = Date.now();
  const seeds = SEED_ENV !== undefined ? [Number(SEED_ENV)] : Array.from({ length: count }, (_, i) => firstSeed + i);
  for (const seed of seeds) {
    const s = new Schedule(w, seed, stats);
    try {
      s.run();
    } catch (err) {
      if (err instanceof Error && !err.message.startsWith('[seed')) err.message = s.msg(err.message);
      throw err;
    } finally {
      s.close();
    }
  }
  const ms = Date.now() - started;
  t.diagnostic(`${w.name}: ${w.blocks} blocks mined in ${w.buildMs} ms; ${seeds.length} schedules (${JSON.stringify(stats.schedules)}) in ${ms} ms, ${stats.calls} calls`);
  t.diagnostic(`${w.name}: results ${JSON.stringify(stats.results)}`);
  t.diagnostic(
    `${w.name}: weighs ${stats.weighs}, steps back ${stats.rewinds}, give ups ${stats.giveUps} (with a step back of at most 10: ${stats.giveUpsShallow}), refetches ${stats.refetches}, starts ${stats.started}, fork-too-long ${stats.tooLong}`,
  );
  t.diagnostic(`${w.name}: switches far ${JSON.stringify(stats.deepSwitches)} near ${stats.nearSwitches}; forged refused ${stats.forgedRefused} kept waiting ${stats.forgedOrphan}`);
  t.diagnostic(`${w.name}: farWork true ${stats.farWorkTrue}, true without a weighing ${JSON.stringify(stats.farWorkTrueNoWeigh)}`);
  t.diagnostic(
    `${w.name}: final syncs won ${stats.liveWins} (far ${stats.liveFarWins}), overtaken ${stats.liveOvertaken}, not winning ${stats.liveNotQualified}; most passes ${stats.maxPasses}; fresh replays ${stats.replays}; orphan pool peak ${stats.orphanPeak}; finding F1 seen ${stats.f1} times`,
  );
  if (SEED_ENV !== undefined) return;
  // The generator must reach what the properties are about.
  assert.ok(stats.rewinds > 0, 'coverage: steps back happened');
  assert.ok(stats.giveUps > 0, 'coverage: forks were given up');
  // Above height 100 the node keeps 101 headers of a fork and two steps back can
  // use up the spare ones. Near the genesis block it keeps all of them down to
  // the genesis block, so that kind of give up cannot happen there.
  if (shallowGiveUps) assert.ok(stats.giveUpsShallow > 0, 'coverage: forks were given up after steps back of at most 10 (headers used up)');
  assert.ok(stats.refetches > 0, 'coverage: forks held by ids asked for a second pass');
  assert.ok(stats.deepSwitches.memory > 0 && stats.deepSwitches.ids > 0 && stats.deepSwitches.mixed > 0, 'coverage: far forks were adopted in every way of holding them');
  assert.ok(stats.nearSwitches > 0, 'coverage: near forks won');
  assert.ok(stats.forgedRefused > 0, 'coverage: forged blocks were checked and refused');
  assert.ok(stats.liveFarWins > 0, 'coverage: a far fork with twice the work won in a final sync');
  assert.ok(stats.tooLong > 0, 'coverage: the tight mode dropped forks by policy');
}

// Scaled so the whole file runs in well under 90 seconds at low priority.
const COUNT_HIGH = COUNT_ENV !== undefined ? Number(COUNT_ENV) : 120;
const COUNT_LOW = COUNT_ENV !== undefined ? Number(COUNT_ENV) : 360;

test('far fork model above height 100: random schedules keep soundness, liveness, bookkeeping and farWork', (t) => {
  runWorld(t, buildHigh(), 1_000, COUNT_HIGH, true);
});

test('far fork model near the genesis block: random schedules keep soundness, liveness, bookkeeping and farWork', (t) => {
  runWorld(t, buildLow(), 50_000, COUNT_LOW, false);
});

// Finding F1 (property 1f and the near fork part of property 2). Two senders
// show forks from the same block of the best chain, 20 below the top. Sender
// B has weighed the first m + 1 blocks of fork F and then three blocks of its
// own branch X, which leaves F at F[m]. Sender A then shows F up to F[k], the
// first block with twice the work, and the node adopts it. Now B's branch X
// leaves the best chain at F[m], only k - m = 5 blocks below the new top: by
// the rule it is a near fork, stored like any other block, and the chain with
// the most work wins. The node instead goes on weighing X in B's slot from the
// probe's old anchor, as if X still had to replace all of F. X gets more work
// than the tip and is still not stored or adopted, and the node reports a
// refused rewrite of k + 1 blocks. The right behaviour: once the best chain has
// moved onto blocks of a weighed fork, the fork's work and the work it would
// replace are counted from where it leaves the best chain now (F[m]), so X is
// stored from its next block on and adopted when it has more work than F[k].
// The same block sent through a fresh slot is handled that way (the control
// at the end). A peer to peer sync that goes on in B's slot does not restart
// from F[m], so B's honest chain is not adopted while B stays connected, and
// B's peer is billed for far fork work.
// FIXED on 2026-12-20: the fork in B's slot now moves its starting point to
// F[m] when the best chain takes F (settle in chain.ts). The test below was
// turned around and asserts the right behaviour.
test('FIXED F1: after the best chain moves onto a weighed fork, a near branch of that fork with more work is stored and adopted', () => {
  const tree = newTree(3);
  const rng = makeRng(0x3003);
  const base = [tree.genesis, ...tree.chain(tree.genesis, 40, (i) => (i < 10 ? 12 : 1 + rng.int(3)))];
  const tipWork = tree.get(base[40]).work;
  const anchorWork = tree.get(base[20]).work;
  const f = [tree.mine(base[20], 1)];
  while (tree.get(f[f.length - 1]).work - anchorWork < 2n * (tipWork - anchorWork)) f.push(tree.mine(f[f.length - 1], 1));
  const k = f.length - 1;
  const m = k - 5;
  const x = tree.chain(f[m], 8, () => 1);
  assert.ok(m >= 3, 'set up: the fork is long enough');

  const node = freshNode();
  const refused: { depth: number; reason: string }[] = [];
  node.on('reorg-refused', (e: { depth: number; reason: string }) => refused.push(e));
  try {
    for (const key of base.slice(1)) node.acceptBlock(tree.get(key).block);
    const a: ForkSlot = { probe: null };
    const b: ForkSlot = { probe: null };
    for (const key of [...f.slice(0, m + 1), ...x.slice(0, 3)]) {
      assert.equal(node.acceptBlock(tree.get(key).block, { slot: b }).status, 'weighed', 'B: weighed, short of twice the work');
    }
    let last: AcceptResult = { status: 'known' };
    for (const key of f.slice(0, k + 1)) last = node.acceptBlock(tree.get(key).block, { slot: a });
    assert.ok(last.status === 'accepted' && last.newTip, `A: F is adopted at F[k]: ${JSON.stringify(last)}`);
    assert.equal(toHex(node.tip().id), f[k]);
    const top = Math.max(node.tip().height, node.highWater());
    assert.ok(top - tree.get(f[m]).height <= D, 'X now leaves the best chain no more than 10 below the top: a near fork');

    assert.ok(tree.get(x[7]).work > node.tip().chainWork, 'set up: X has more work than the tip');
    // While F was shown it was ahead without twice the work, and the node said so. That is right.
    const before = refused.length;
    for (const key of x.slice(3)) {
      const r = node.acceptBlock(tree.get(key).block, { slot: b });
      assert.equal(r.status, 'accepted', `X block at height ${tree.get(key).height}: ${JSON.stringify(r)}`);
      assert.ok(node.hasBlock(tree.get(key).id));
    }
    // The three blocks of X that were weighed before F was adopted are stored with the rest.
    for (const key of x.slice(0, 3)) assert.ok(node.hasBlock(tree.get(key).id), 'the blocks of X weighed earlier are stored');
    assert.equal(node.weighing(b), false);
    assert.equal(toHex(node.tip().id), x[7], 'the near fork X with more work wins in the slot it was shown in');
    assert.deepEqual(refused.slice(before), [], 'no rewrite is refused once F is adopted');
  } finally {
    node.close();
  }
});
