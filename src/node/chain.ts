import { EventEmitter } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import {
  ConsensusError,
  GUARD_GRACE_T,
  GUARD_STEP_T,
  Writer,
  auxEraAt,
  auxVersion,
  checkAuxSwitchHeight,
  blockSize,
  checkVersion,
  checkWork,
  difficultyStepEnd,
  requiredDifficulty,
  soloVersion,
  txSender,
  applyBlock,
  blockId,
  blockSubsidy,
  checkpointsActiveAt,
  fixedCheckpoints,
  concat,
  equal,
  founderKeys,
  fromHex,
  genesisBlock,
  genesisState,
  maxSupply,
  medianTimePast,
  merkleRoot,
  minedSupplyAt,
  parseBlock,
  parseCert,
  parseCheckpoint,
  parseHeader,
  parseTx,
  serializeBody,
  serializeCert,
  serializeCheckpoint,
  serializeHeader,
  serializeTx,
  signedCheckpointsOpen,
  toHex,
  txFee,
  txId,
  validateBlockBody,
  validateHeader,
  verifyCert,
  verifyCheckpoint,
} from '../core/index.ts';
import type {
  Account,
  Block,
  BlockHeader,
  Bytes,
  Checkpoint,
  CheckpointKeyCert,
  Params,
  StateDelta,
  StateReader,
  Tx,
} from '../core/index.ts';
import { STATUS_INVALID, STATUS_VALID, Store, auxSum } from './store.ts';
import type { UndoRecord } from './store.ts';
import { Mempool } from './mempool.ts';
import type { WatchEvent, WatchRecord } from '../checker/host.ts';

// The second checker's watch (src/checker/host.ts). It only observes: it gets
// each change of the best chain after the node has judged it, and nothing it
// does changes what the node does.
export interface ChainWatch {
  batch(events: WatchEvent[], rolledBack: boolean): void;
}

export interface ChainOptions {
  params: Params;
  dataDir: string;
  now?: () => number;
  // Body size cap for block templates. Default TEMPLATE_BODY_BYTES, never
  // above params.maxBlockBodyBytes. Blocks from others may use the full limit.
  blockMaxBytes?: number;
  // Pruning: keep full blocks only for the newest pruneKeep blocks. Undefined
  // means an archive node that keeps everything. The command line refuses
  // values below PRUNE_KEEP_MIN, tests use small values.
  pruneKeep?: number;
  // Receives progress lines when a large pruning backlog is worked off at open.
  log?: (line: string) => void;
  // The second checker's watch. Unset (the default): the node runs exactly as without it.
  watch?: ChainWatch;
  // Far forks (spec section 6, Far forks): how many bytes of one weighed fork
  // wait in memory, and how many weighed blocks the node holds ids for in all.
  // The defaults are PROBE_BODY_BYTES and PROBE_BLOCKS. Tests use small values.
  farFork?: { bodyBytes?: number; blocks?: number };
  // For tests only: how many bytes the results of checked side blocks may take (HELD_BYTES).
  heldBytes?: number;
  // Round 7b, for tests only: the two bounds of the template store (buildTemplate). The defaults
  // are TEMPLATE_LISTS and TEMPLATE_BYTES. No command line flag sets them.
  templateStore?: { lists?: number; bytes?: number };
}

export type AcceptResult =
  | { status: 'accepted'; height: number; newTip: boolean; reorgDepth: number }
  | { status: 'known' }
  | { status: 'orphan' }
  // A valid block on a far fork: one that leaves the best chain more than
  // maxReorgDepth below the top. The node counts its work and does not store
  // it. refetchFrom is set once the fork has shown the work it needs and its
  // blocks, which the node did not keep, have to be sent again from that height.
  // started: this block began a new weighed fork in the caller's slot, or made
  // the fork there step back a second time before it had grown past its
  // highest block. Both count toward the caller's limit of far fork starts.
  | { status: 'weighed'; height: number; refetchFrom?: number; started?: boolean }
  | { status: 'rejected'; code: string; message: string };

// Where one caller's far fork is weighed. The peer to peer layer keeps one per
// peer, so no peer can disturb the fork another peer is showing. Callers that
// pass none share the node's own slot.
export interface ForkSlot {
  probe: object | null;
}

export type TxResult =
  | { status: 'accepted'; txid: Bytes }
  | { status: 'known'; txid: Bytes }
  | { status: 'rejected'; code: string; message: string };

// 'checkpoints-closed': the settings leave no height for a signed checkpoint
// (the backup switch is set, or the fixed checkpoints reach the end). The node
// takes no signed checkpoint and no certificate, whatever its best block is.
// 'bad-signature': the signature does not verify. Every node gives this answer
// for the same bytes, so whoever sent them is at fault. 'rejected' covers the
// refusals that depend on what this node holds: an unknown or retired key, a
// height with no checkpoints, a second certificate for a serial.
export type CheckpointResult = 'accepted' | 'known' | 'pending' | 'rejected' | 'bad-signature' | 'alarm' | 'checkpoints-closed';

export interface Template {
  templateId: string;
  header: BlockHeader;
  txs: Tx[];
  reward: bigint;
  // The first timestamp at which the required difficulty is another one, or null when it never
  // changes. Always null below auxSwitchHeight.
  difficultyUntil: number | null;
}

interface Entry {
  id: Bytes;
  header: BlockHeader;
  work: bigint;
  status: number;
}

// A far fork while it is weighed. None of it is on disk.
interface Probe {
  slot: ForkSlot;
  // The stored block the fork's first weighed block builds on.
  anchorId: Bytes;
  firstHeight: number;
  // The last weighed block and the chain work up to it.
  tipId: Bytes;
  work: bigint;
  // The work of the weighed blocks alone.
  gain: bigint;
  // The headers the next block is checked against, oldest first, and up to
  // maxReorgDepth more below them, so the fork can step back over a race.
  recent: BlockHeader[];
  // The ids of the weighed blocks in order, 32 bytes each.
  ids: Uint8Array;
  count: number;
  // The blocks themselves while they fit in PROBE_BODY_BYTES, then null.
  blocks: Block[] | null;
  bytes: number;
  // The lowest height at which a checkpoint names a block of the fork, as of pinEpoch.
  pinned: number | null;
  pinEpoch: number;
  // True once the fork is no longer weighed (see retire).
  dead: boolean;
  // The highest height the fork has reached, and whether it has stepped back
  // since it last passed that height. One step back is a race. A second one
  // before the fork has grown past its highest block counts as a new start.
  peak: number;
  stepped: boolean;
  // The value of tipEpoch when the fork was last compared with the best chain (see lead).
  seen: number;
  // The id of the fork's first block, kept when the fork is retired and its ids are let go.
  first: Bytes | null;
  // True for a near fork weighed under W6 (connect): it is stored once its work is above the tip's.
  near?: boolean;
  // Round 7: the value of tipEpoch when weigh last judged the fork against the tip. A block of the
  // fork sent again after the tip changed has the fork judged again (acceptBlock, judge).
  judged: number;
}

// The blocks of a far fork that showed its work while the node held only their
// ids. A block listed here is stored when it is sent again.
interface Admission {
  firstHeight: number;
  ids: Uint8Array;
  count: number;
}

// Spec section 5: templates stay at 1,000,000 bytes unless the operator raises it.
export const TEMPLATE_BODY_BYTES = 1_000_000;

// The difficulty rule reads a window of 90 block times, so 91 headers.
const CONTEXT_HEADERS = 91;
const HEADER_CACHE_LIMIT = 4096;
const ORPHAN_LIMIT = 200;
const ORPHAN_BYTES_LIMIT = 32 * 1024 * 1024;
// A block with no known parent is kept in memory only if its own proof of work
// holds and its difficulty is at least the tip's divided by this. The divisor
// is wide on purpose. From one block to the next the difficulty falls by a
// third at most, and rises by 60/53 at most on main.
const ORPHAN_DIFFICULTY_DIVISOR = 64n;
// The work rule of isFar from auxSwitchHeight on: the replaced work times FAR_WORK_DEN must be more
// than FAR_WORK_NUM times M2, so more than 35/4 = 8.75 times M2. Whole numbers only. Round 7: M2 is
// the highest difficulty among the CONTEXT_HEADERS (91) headers the difficulty rule reads at the tip,
// the tip and the 90 below it, each below the tip only while at most 35/4 of its own difficulty lies
// on it (farRef). Before round 7 it was the tip's own difficulty, and one cheap tip after a guard cut
// turned everything below it far at once (attacker G1c). M2 depends on the tip's own chain only, and
// it is at least the tip's difficulty.
// Why 35/4. The fastest climb raises the difficulty by at most r = 60/53 a block (dampedTime: a block
// time of 1 s reads as 53 s, so the next difficulty is the last times 60/53). A run of blocks at that
// climb sums to less than r/(r - 1) = 60/7 = 8.571 times its last block, however long it is. Any
// factor above 60/7 therefore never calls a climbing run far: honest groups that each make blocks
// faster than the network carries them (after a stall, or big pools at the switch block) still join
// by most work. The factor 10 (maxReorgDepth) was habit. The slack between 60/7 and 10 let a miner
// with most of the power replace the top 2 blocks with 2 tightly stamped ones and then rewrite 11
// blocks for 1.21 times their work. With 35/4 that path costs at least 1.5 times at every depth.
const FAR_WORK_NUM = 35n;
const FAR_WORK_DEN = 4n;
// Round 7, the reference of the work rule (farRef), called M2 in the report: the highest
// difficulty among the CONTEXT_HEADERS headers of the window at the tip (the tip and the 90 below
// it), where a header below the tip counts only while the work on top of it is at most
// FAR_WORK_NUM / FAR_WORK_DEN times its own difficulty. So a heavy header stops counting once 8.75
// times its weight lies on it, or when it leaves the window. It is never below the tip's difficulty.
// It depends on the tip's own chain only. isFar, the weighing, switchTo and settledAt all use it.
// How many ids of checked and not kept orphans the node remembers (see keepOrphan).
const PASSED_ORPHAN_LIMIT = 2048;
// How many senders an orphan remembers (see keepOrphan). Later senders past it are not noted.
const ORPHAN_SENDERS = 8;
// Far forks (spec section 6, Far forks). The blocks of one weighed fork wait in
// memory up to this many bytes. Past it only their ids are kept.
const PROBE_BODY_BYTES = 1024 * 1024;
const PROBE_BODY_BLOCKS = 2048;
// The most weighed blocks the node holds ids for, over all forks: 32 MiB of
// ids, about two years of blocks.
const PROBE_BLOCKS = 1_048_576;
const ADMISSION_LIMIT = 2;
const FORK_MEMO_LIMIT = 1024;
// Signatures of certificates and checkpoints already checked, remembered by a hash of their bytes.
const VERIFIED_LIMIT = 2048;
const TEMPLATE_LIMIT = 4096;
// Round 7 (H1, K2): the bound of the store of transaction lists for the current tip's templates. A
// list handed out is never dropped before the tip changes. At the bound no new list is made, and an
// ask gets the newest list: a valid template that only lacks the newest transactions.
// Why these numbers. A new list is made at most once a second, and once every TEMPLATE_SLOW_S
// seconds when the store is half full. So 256 lists take 4 minutes and the other 256 take 2 hours
// 8 minutes: a stall of two hours with a busy waiting list does not reach the bound. The lists hold
// the mempool's own transaction objects (pool.select), so each transfer is held once however many
// lists name it. TEMPLATE_BYTES bounds the serialized bytes of the distinct transfers the lists of
// this tip hold, those that left the mempool included: that is what the store can keep alive. A
// list itself is an array of references, 8 bytes a transfer. Measured (MERGED_MINING_WP4_ROUND6.md,
// Round 7): at the bound the store adds well under 256 MB to the process.
const TEMPLATE_LISTS = 512;
const TEMPLATE_BYTES = 96 * 1000 * 1000;
const TEMPLATE_SLOW_S = 30;
// W6: how many stored children off the best chain a block of the best chain takes before a
// further side block on it is weighed and not stored.
const SIDE_CHILDREN = 2;
const BEST_CANDIDATES = 64;
// Spec section 8, Pruning: the smallest number of newest blocks a pruned node keeps.
export const PRUNE_KEEP_MIN = 20_160;
// Heights pruned per sqlite transaction, so one step is short and a kill loses little.
const PRUNE_STEP = 100;
// A backlog of more than this many steps gets start, progress and end lines.
const PRUNE_REPORT_STEPS = 3;
const PRUNE_REPORT_MS = 5000;
const HASHRATE_WINDOW = 60;
// The meta key that remembers the backupSwitchHeight a data folder was last run with.
const SWITCH_MARKER = 'backupSwitchHeight';
// The same for auxSwitchHeight.
const AUX_SWITCH_MARKER = 'auxSwitchHeight';
const FRESH_FOLDER = 'Start this node with a fresh data folder.';

function rejected(code: string, message: string): AcceptResult {
  return { status: 'rejected', code, message };
}

// The result of a block that a switch applied without fault before a later block of the same branch
// failed (fault NN2, 2026-12-23): what the ledger holds after it at every address it touches. It
// follows from the block and the blocks below it alone, so it stays right whatever the tip is.
interface Held {
  // The block id in hex.
  id: string;
  height: number;
  accounts: Map<string, Account>;
  burns: string[];
  // Address to the place in the block of the type 0 that stored its key.
  keys: Map<string, number>;
  bytes: number;
  // The value of heldClock when a branch through this block was last looked at.
  used: number;
}

// The bound of all held results together, counted as below. 90 full blocks, as many as a near fork
// can hold after a stall, take about 53 MB. Past the bound the results least recently used go, of one
// branch the highest first, and only the blocks that lost theirs are checked again.
const HELD_BYTES = 64 * 1024 * 1024;
const HELD_BLOCK_BYTES = 512;
const HELD_ENTRY_BYTES = 256;
// The bound of the ids of damaged transaction rows that were logged.
const DAMAGE_LOGGED = 1024;

// Stored bytes of this node that do not read back, or a stored proof that fails the work check.
// It is damage to this node's disk, never a fault of a block or of a peer: a plain Error (no
// ConsensusError), so no caller marks a block invalid and no peer is blamed. id is the block id in
// hex, height its height when the stored header row still reads, else -1. For a damaged row of the
// transaction index (tx, history) id is the transaction id and height the height in that row.
export class StoreDamage extends Error {
  readonly id: string;
  readonly height: number;
  constructor(id: string, height: number, message: string) {
    super(message);
    this.id = id;
    this.height = height;
  }
}

// The header checks that need no parent and no hashing: the version rule by height (below
// auxSwitchHeight version 1 only), time and nonce below 2^32, and no less than the lowest
// difficulty. keepOrphan and the peer gate (puzzleOk in p2p.ts) run it before the one work check,
// so a header that no valid block can have buys no work check and no place. Throws ConsensusError.
export function headerFloorCheck(params: Params, h: BlockHeader): void {
  checkVersion(params, h);
  if (h.timestamp >= 2 ** 32) throw new ConsensusError('time-over-u32', `timestamp ${h.timestamp} is not below 2^32`);
  if (h.nonce >= 2n ** 32n) throw new ConsensusError('nonce-over-u32', `nonce ${h.nonce} is not below 2^32`);
  if (h.difficulty < params.minDifficulty) {
    throw new ConsensusError('bad-difficulty', `difficulty ${h.difficulty} is below the lowest difficulty ${params.minDifficulty}`);
  }
}

function asRejection(err: unknown): AcceptResult {
  if (err instanceof ConsensusError) return rejected(err.code, err.message);
  throw err;
}

export class ChainState extends EventEmitter {
  readonly params: Params;
  private readonly store: Store;
  private readonly clock: () => number;
  private readonly templateBytes: number;
  // The bounds of the template store (ChainOptions.templateStore).
  private readonly storeLists: number;
  private readonly storeBytes: number;
  private readonly pruneKeep: number | undefined;
  private lowest: number;
  private readonly log: (line: string) => void;
  private readonly pool: Mempool;
  private readonly reader: StateReader;
  private readonly headers = new Map<string, Entry>();
  private readonly orphans = new Map<string, Block>();
  private readonly orphansByParent = new Map<string, Set<string>>();
  // Ids of blocks with no known parent that passed their checks and were not
  // worth keeping. A repeat gets the same answer without a second check, so
  // one cheap block cannot buy a puzzle check each time it is sent.
  private readonly passedOrphans = new Set<string>();
  private readonly orphanSizes = new Map<string, number>();
  private orphanBytes = 0;
  // Round 5, R1: the slots each orphan came from, at most ORPHAN_SENDERS. From auxSwitchHeight on,
  // connectOrphans puts an orphan into a weighed fork only for a slot that sent it.
  private readonly orphanFrom = new Map<string, Set<ForkSlot>>();
  // Templates built on the current tip only. Cleared whenever the tip changes.
  // Round 7 (H1, H2, K2): the transaction lists of the current tip's templates, by list id, oldest
  // first. One list per transaction root (templateRoots). A template id is a list id and 4 bytes more.
  private readonly templates = new Map<string, { txs: Tx[]; txRoot: Bytes; prevId: Bytes; height: number }>();
  private readonly templateRoots = new Map<string, string>();
  private templateBytesHeld = 0;
  // The ids of the distinct transfers the lists hold, for templateBytesHeld.
  private readonly templateTxs = new Set<string>();
  // The newest list, the second the last new list was picked, and the pool's revision then.
  private lastList: string | null = null;
  private lastPick = -Infinity;
  private lastPickRevision = -1;
  // Grows with each transaction the pool takes, so a template ask after it may pick a new list.
  private poolRevision = 0;
  private readonly checkpoints = new Map<number, Checkpoint>();
  private readonly certs = new Map<number, CheckpointKeyCert>();
  // Fixed checkpoints from the settings: height to block id. They need no signature and nothing drops them.
  private fixed = new Map<number, Bytes>();
  private readonly reserveAddress: Bytes;
  private tipEntry!: Entry;
  private alarmReason: string | null;
  private alarmHeightValue: number | null;
  // Spec section 6 rule 1: the highest tip height the rewrite limit counts
  // from. Kept so that tip height <= highWaterValue <= tip height + maxReorgDepth.
  private highWaterValue = 0;
  private readonly watch: ChainWatch | undefined;
  // Events for the watch, collected inside one switch of the best chain.
  private watchEvents: WatchEvent[] | null = null;
  // The clock value each block's header check used, until the block is applied.
  private readonly watchNow = new Map<string, number>();
  // The slot for callers that bring none: the API and the node's own code.
  private readonly localSlot: ForkSlot = { probe: null };
  private readonly admissions: Admission[] = [];
  // The forks being weighed, and how many blocks they hold ids for in all.
  private readonly probes = new Set<Probe>();
  private probeBlocks = 0;
  private readonly farBodyBytes: number;
  private readonly farBlocks: number;
  // Changes whenever the tip or the set of checkpoints changes.
  private pinEpoch = 0;
  // Grows each time the best chain's last block is read again after a change.
  private tipEpoch = 0;
  // farRef for the best chain's tip, as of tipEpoch.
  private windowMemo: { epoch: number; id: Bytes; m: bigint } | null = null;
  // Block id to the height where its branch leaves the best chain. Emptied whenever the tip changes.
  private readonly forkMemo = new Map<string, number>();
  private readonly verified = new Set<string>();
  // Results of side blocks that applied without fault, by block id (see Held).
  private readonly held = new Map<string, Held>();
  private heldTotal = 0;
  private heldClock = 0;
  private readonly heldLimit: number;
  private readonly damageLogged = new Set<string>();

  private constructor(opts: ChainOptions) {
    super();
    this.watch = opts.watch;
    // A bad merged mining switch height stops the node here, before the store opens and the
    // marker is read, with a message that names the value. It never reaches a peer path.
    checkAuxSwitchHeight(opts.params);
    this.params = opts.params;
    this.clock = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.templateBytes = opts.blockMaxBytes ?? TEMPLATE_BODY_BYTES;
    this.pruneKeep = opts.pruneKeep;
    this.log = opts.log ?? (() => {});
    this.storeLists = opts.templateStore?.lists ?? TEMPLATE_LISTS;
    this.storeBytes = opts.templateStore?.bytes ?? TEMPLATE_BYTES;
    this.farBodyBytes = opts.farFork?.bodyBytes ?? PROBE_BODY_BYTES;
    this.farBlocks = opts.farFork?.blocks ?? PROBE_BLOCKS;
    this.heldLimit = opts.heldBytes ?? HELD_BYTES;
    if (!Number.isSafeInteger(this.farBodyBytes) || this.farBodyBytes < 0 || !Number.isSafeInteger(this.farBlocks) || this.farBlocks < 1) {
      throw new Error('far fork limits must be whole numbers: bodyBytes from 0, blocks from 1');
    }
    if (this.pruneKeep !== undefined && (!Number.isSafeInteger(this.pruneKeep) || this.pruneKeep < 1)) {
      throw new Error(`prune keep must be a positive whole number of blocks, got ${this.pruneKeep}`);
    }
    if (!Number.isSafeInteger(this.templateBytes) || this.templateBytes < 4 || this.templateBytes > this.params.maxBlockBodyBytes) {
      throw new Error(`block max bytes must be a whole number from 4 to ${this.params.maxBlockBodyBytes}, got ${opts.blockMaxBytes}`);
    }
    this.reserveAddress = founderKeys(this.params).reserveAddress;
    this.store = new Store(opts.dataDir);
    const lockProblem = this.store.lockProblem();
    if (lockProblem !== null) {
      this.log(`LOCK-WEAK the data folder is locked by its file node.lock alone (${lockProblem}). While this node runs, do not remove or rename that file.`);
    }
    this.pool = new Mempool(this.params);
    this.reader = {
      getAccount: (a) => this.store.getAccount(a),
      hasBurn: (b) => this.store.hasBurn(b),
      getPubKey: (a) => this.store.getPubKey(a),
    };
    try {
      this.initGenesis();
      for (const f of fixedCheckpoints(this.params)) this.fixed.set(f.height, f.blockId);
      this.checkFixedAgainstStore();
      this.checkSwitchMarker();
    } catch (err) {
      // Release the data folder, so the caller can open it again or delete it.
      this.store.close();
      throw err;
    }
    // Stored signed checkpoints and certificates count only while the settings
    // leave room for them, and a checkpoint only at an active height. The rows
    // stay in the store either way.
    if (signedCheckpointsOpen(this.params)) {
      for (const raw of this.store.allCerts()) {
        const c = parseCert(raw);
        this.certs.set(c.serial, c);
      }
      for (const raw of this.store.allCheckpoints()) {
        const cp = parseCheckpoint(raw);
        if (checkpointsActiveAt(this.params, cp.height)) this.checkpoints.set(cp.height, cp);
      }
    }
    this.alarmReason = this.store.getMeta('alarm') ?? null;
    const disputed = this.store.getMeta('alarmHeight');
    this.alarmHeightValue = this.alarmReason === null ? null : disputed === undefined ? 0 : Number(disputed);
    this.lowest = Number(this.store.getMeta('lowestBlock') ?? '0');
    try {
      this.reloadTip();
      this.loadHighWater();
      // A crash between storing a block and adopting it leaves a heavier block stored.
      this.selectBest();
      this.prune();
      for (const cp of this.checkpoints.values()) {
        const best = this.store.bestId(cp.height);
        if (best && !equal(best, cp.blockId)) this.raiseAlarm(`best chain conflicts with the stored checkpoint at height ${cp.height}`, cp.height);
      }
    } catch (err) {
      // The same release when the adoption of a stored heavier block or pruning fails (reader N,
      // finding 2).
      this.store.close();
      throw err;
    }
  }

  static open(opts: ChainOptions): ChainState {
    return new ChainState(opts);
  }

  close(): void {
    this.store.close();
  }

  private initGenesis(): void {
    const g = genesisBlock(this.params);
    const id = blockId(g.header);
    const stored = this.store.bestId(0);
    if (stored) {
      if (!equal(stored, id)) {
        throw new Error(
          `This data folder belongs to another chain. Its first block is ${toHex(stored)}, the first block of ${this.params.name} is ${toHex(id)}. ` +
            'It may come from another network or an older version of LMEOW. Use another data folder.',
        );
      }
      return;
    }
    const delta = genesisState(this.params);
    this.store.atomic(() => {
      this.store.putBlock(id, 0, g.header.prevId, g.header.difficulty, serializeHeader(g.header), serializeBody(g.txs));
      for (const [hex, acct] of delta.accounts) this.store.putAccount(fromHex(hex), acct);
      this.store.setBest(0, id);
      this.store.putMeta('released', '0');
    });
  }

  // Every fixed checkpoint at or below the stored best height must be on the stored best chain.
  private checkFixedAgainstStore(): void {
    const best = this.store.bestHeight();
    for (const [height, id] of this.fixed) {
      if (height > best) continue;
      const stored = this.store.bestId(height);
      if (!stored || !equal(stored, id)) {
        throw new Error(
          `This data folder holds block ${stored ? toHex(stored) : 'none'} at height ${height}, but the fixed checkpoint there is ${toHex(id)}. ${FRESH_FOLDER}`,
        );
      }
    }
  }

  // The backup switch changes which transactions a block may hold. Blocks the
  // folder already checked under another switch setting cannot be trusted, so
  // a changed setting is refused once the stored chain reaches the lowest
  // height whose rules changed.
  // The merged mining switch changes the version and difficulty rules and what a block's bytes
  // hold. It is remembered and refused in exactly the same way. Both settings are checked before
  // either marker is written.
  private checkSwitchMarker(): void {
    const writes = [
      this.switchMarkerWrite(SWITCH_MARKER, 'backupSwitchHeight', this.params.backupSwitchHeight),
      this.switchMarkerWrite(AUX_SWITCH_MARKER, 'auxSwitchHeight', this.params.auxSwitchHeight),
    ];
    this.checkVersionsFromSwitch();
    this.setAsideOldSideRows();
    for (const w of writes) w?.();
  }

  // A node of launch day knows no switch. Run on this folder in between, it writes version 1
  // blocks at auxSwitchHeight and above, and the marker cannot show that. Every block this node
  // takes from that height on has the version of a block mined alone or of a merge mined block,
  // so the whole stored best chain from that height to the tip is read, not one header: the old
  // node may also have extended a chain that was already past the switch. SQLite compares the
  // first four header bytes itself, so no header is parsed here.
  // Only a row of the best chain stops the start. A healthy launch day folder below the switch can
  // hold a side branch that reaches it (setAsideOldSideRows, fault SIDE_PAST_S).
  private checkVersionsFromSwitch(): void {
    const S = this.params.auxSwitchHeight;
    if (S === null) return;
    const row = this.store.oldVersionRows(S, [soloVersion(this.params), auxVersion(this.params)], 'best')[0];
    if (row === undefined) return;
    throw new Error(
      `This data folder holds a block of the old version at height ${row.height}, at or above auxSwitchHeight ${S}. ` +
        `A node that knows no merged mining switch ran on it. ${FRESH_FOLDER}`,
    );
  }

  // Fault SIDE_PAST_S (2026-12-24). A launch day node stores a lighter side branch past the switch
  // height like any other. Its blocks from auxSwitchHeight on have the old version, so no rule set
  // of this node can ever take them. But switchTo applies a stored block without checking its
  // version again (reader N, finding 7), so they must not stay valid here.
  // They are marked invalid, not removed. A marked row keeps saying no: the block sent again is
  // refused at once and a block on top of it gets bad-parent. With the row gone, a block on top of it
  // would be one with no known parent, and the node would wait for that parent and ask peers for it.
  // Stored rows are never deleted anywhere else either, and one status change per row is safe in a
  // crash. blockById does not hand these blocks out. Rows that are marked already are not looked at,
  // so a second start changes nothing and logs nothing.
  private setAsideOldSideRows(): void {
    const S = this.params.auxSwitchHeight;
    if (S === null) return;
    const rows = this.store.oldVersionRows(S, [soloVersion(this.params), auxVersion(this.params)], 'valid side');
    if (rows.length === 0) return;
    // Whatever stands on such a block is at or above S too and is no better.
    const queue = rows.map((r) => r.id);
    const done = new Set<string>();
    this.store.atomic(() => {
      for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
        const key = toHex(id);
        if (done.has(key)) continue;
        done.add(key);
        this.store.setStatus(id, STATUS_INVALID);
        for (const child of this.store.children(id)) if (child.status !== STATUS_INVALID) queue.push(child.id);
      }
    });
    this.log(
      `old-side-blocks set aside ${done.size} stored side blocks at or above auxSwitchHeight ${S}. ` +
        'A node of the old version stored them and the rules from that height on do not allow them. The best chain holds none of them.',
    );
  }

  // Throws when the setting changed for heights this folder already holds. Otherwise gives the
  // write that remembers the setting, or null when nothing needs writing.
  private switchMarkerWrite(key: string, name: string, now: number | null): (() => void) | null {
    const raw = this.store.getMeta(key);
    const before = raw === undefined || raw === 'none' ? null : Number(raw);
    if (before === now) {
      if (raw === undefined) return () => this.store.putMeta(key, 'none');
      return null;
    }
    const set = [before, now].filter((v): v is number => v !== null);
    const changedFrom = Math.min(...set);
    const best = this.store.bestHeight();
    if (best >= changedFrom) {
      throw new Error(
        `This data folder was run with ${name} ${before ?? 'not set'}, and the settings now say ${now ?? 'not set'}. ` +
          `Its blocks up to height ${best} were checked under the old rules from height ${changedFrom} on. ${FRESH_FOLDER}`,
      );
    }
    return () => this.store.putMeta(key, now === null ? 'none' : String(now));
  }

  // W6, round 4 (docs/design/MERGED_MINING_W6.md, "As built"). True for a block at a height of
  // auxSwitchHeight or more that would not become the tip and is not a free side child: its parent
  // is not on the best chain, or the parent already has SIDE_CHILDREN stored children besides its
  // best chain child. The count is read from the store now. Every stored row counts, whatever its
  // status and whether its body was pruned, and rows are never deleted. Price plays no part.
  // Below auxSwitchHeight it is false, so nothing changes there. Reads only.
  private nearRoute(parent: Entry, h: BlockHeader): boolean {
    if (!auxEraAt(this.params, h.height)) return false;
    if (parent.work + h.difficulty > this.tipEntry.work) return false;
    if (!this.onBest(parent)) return true;
    const bestChild = this.store.bestId(parent.header.height + 1);
    let side = 0;
    for (const row of this.store.children(parent.id)) {
      if (bestChild !== undefined && equal(row.id, bestChild)) continue;
      if (++side >= SIDE_CHILDREN) return true;
    }
    return false;
  }

  // The block id a fixed or a signed checkpoint insists on at this height, or undefined.
  private pinnedAt(height: number): Bytes | undefined {
    return this.fixed.get(height) ?? this.checkpoints.get(height)?.blockId;
  }

  // Every height with a fixed or a signed checkpoint, with its block id.
  private pins(): [number, Bytes][] {
    const out: [number, Bytes][] = [...this.fixed];
    for (const [height, cp] of this.checkpoints) out.push([height, cp.blockId]);
    return out;
  }

  tip(): { height: number; id: Bytes; header: BlockHeader; chainWork: bigint } {
    const t = this.tipEntry;
    return { height: t.header.height, id: t.id, header: t.header, chainWork: t.work };
  }

  headerAt(height: number): BlockHeader | undefined {
    const id = this.store.bestId(height);
    return id ? this.entry(id)?.header : undefined;
  }

  blockAt(height: number): Block | undefined {
    const id = this.store.bestId(height);
    return id ? this.loadBlock(id) : undefined;
  }

  // Undefined for an unknown block and for a block whose transactions were pruned. Also for a block
  // of the old version at or above auxSwitchHeight (setAsideOldSideRows), so no peer gets one from here.
  blockById(id: Bytes): { block: Block; height: number; onBestChain: boolean } | undefined {
    const e = this.entry(id);
    if (!e) return undefined;
    if (e.header.version === 1 && auxEraAt(this.params, e.header.height)) return undefined;
    const block = this.loadBlock(id);
    return block ? { block, height: e.header.height, onBestChain: this.onBest(e) } : undefined;
  }

  // Headers are never pruned, so this works for every stored block. Nor are proofs: auxpow is
  // the proof of a merge mined block and null for any other block.
  // A stored proof is checked as in loadBlock, so a damaged one is never handed out here either,
  // also for a pruned block: its header bytes, proof and sum are all the check needs.
  headerById(id: Bytes): { header: BlockHeader; height: number; onBestChain: boolean; auxpow: Bytes | null } | undefined {
    const e = this.entry(id);
    if (!e) return undefined;
    const stored = this.store.blockAux(id);
    const auxpow = stored?.aux ?? null;
    // Round 5, R5: a merge mined header, or a stored sum, with no stored proof is damage.
    if (stored && auxpow === null && (stored.auxsum !== null || e.header.version === auxVersion(this.params))) {
      throw new StoreDamage(toHex(id), e.header.height, `the store of this node is damaged: block ${toHex(id)} is merge mined and its proof is missing`);
    }
    if (stored && auxpow !== null) {
      try {
        this.storedProofCheck(e.header, stored.header, auxpow, stored.auxsum);
      } catch (err) {
        throw new StoreDamage(toHex(id), e.header.height, `the store of this node is damaged: the stored proof of block ${toHex(id)} does not read back (${(err as Error).message})`);
      }
    }
    return { header: e.header, height: e.header.height, onBestChain: this.onBest(e), auxpow };
  }

  // The check of a stored proof before it leaves the node. A block stored with a proof has the
  // sha256 of its header bytes and proof bytes beside it (Store.putBlock, after the work check
  // passed), so the bytes are compared with it. A row without the sum gets the work check a peer
  // runs (checkWork: version, nonce rule, commitment, parent Scrypt).
  private storedProofCheck(header: BlockHeader, headerBytes: Bytes, proof: Bytes, sum: Bytes | null): void {
    if (sum === null) {
      checkWork(this.params, header, proof);
      return;
    }
    if (!equal(auxSum(headerBytes, proof), sum)) throw new Error('the stored header or proof does not match its stored sum');
  }

  // Lowest height whose full block this node still has. 0 on an archive node.
  lowestBlock(): number {
    return this.lowest;
  }

  pruning(): boolean {
    return this.pruneKeep !== undefined;
  }

  hasBlock(id: Bytes): boolean {
    return this.entry(id) !== undefined;
  }

  blocksFrom(fromHeight: number, count: number): Block[] {
    const out: Block[] = [];
    const end = Math.min(this.tipEntry.header.height, fromHeight + count - 1);
    // A batch always starts at fromHeight, so nothing is returned below the pruned height.
    if (fromHeight < this.lowest) return out;
    for (let h = Math.max(0, fromHeight); h <= end; h++) out.push(this.blockAt(h)!);
    return out;
  }

  private entry(id: Bytes): Entry | undefined {
    const key = toHex(id);
    const cached = this.headers.get(key);
    if (cached) return cached;
    const row = this.store.blockRow(id);
    if (!row) return undefined;
    const e: Entry = { id: row.id, header: parseHeader(row.header), work: row.work, status: row.status };
    this.cache(e);
    return e;
  }

  private cache(e: Entry): void {
    this.headers.set(toHex(e.id), e);
    if (this.headers.size > HEADER_CACHE_LIMIT) this.headers.delete(this.headers.keys().next().value!);
  }

  // A pruned block has an empty body (an unpruned body holds at least its 4 byte count).
  // A merge mined block is rebuilt as serializeBlock writes it: header, u32 LE proof length,
  // proof, body. Stored bytes that do not read back are damage to this node's store, never a
  // fault of the block, so the error is a plain Error and no caller marks the block invalid.
  // serving: true on every path that hands the block to someone else (blockAt, blockById), which
  // then checks a stored proof. False where the node only moves its own state (applyBest,
  // undoBest, the watch event of a block that failed to apply): those need the transactions only,
  // and every stored proof was checked when its block was stored.
  private loadBlock(id: Bytes, serving = true): Block | undefined {
    const b = this.store.blockBytes(id);
    if (!b || b.body.length === 0) return undefined;
    const bytes = b.aux === null ? concat(b.header, b.body) : new Writer().bytes(b.header).u32(b.aux.length).bytes(b.aux).bytes(b.body).finish();
    try {
      // Round 5, R5: a merge mined header, or a stored sum, with no stored proof is damage.
      if (serving && b.aux === null && (b.auxsum !== null || parseHeader(b.header).version === auxVersion(this.params))) throw new Error('the block is merge mined and its proof is missing');
      const block = parseBlock(bytes);
      // A block with a proof gets the check a peer would make: the proof commits to the block id
      // and the parent's work meets the header's difficulty. So a proof damaged in any byte is
      // never served. A block without a proof has no work check here, as on launch day.
      if (serving && block.auxpow !== undefined) this.storedProofCheck(block.header, b.header, b.aux!, b.auxsum);
      return block;
    } catch (err) {
      const height = this.store.blockRow(id)?.height ?? -1;
      throw new StoreDamage(toHex(id), height, `the store of this node is damaged: block ${toHex(id)} does not read back (${(err as Error).message})`);
    }
  }

  // Deletes the transactions of blocks older than the kept range, PRUNE_STEP
  // heights per sqlite transaction, so a hard kill leaves either a finished
  // step or none.
  private prune(): void {
    if (this.pruneKeep === undefined) return;
    const target = this.tipEntry.header.height - this.pruneKeep + 1;
    const startLowest = this.lowest;
    const report = target - this.lowest > PRUNE_REPORT_STEPS * PRUNE_STEP;
    const started = Date.now();
    let said = started;
    if (report) {
      this.log(`prune-start deleting the transactions of ${target - this.lowest} blocks (heights ${this.lowest} to ${target - 1}). The node starts its API and peers when this is done.`);
    }
    while (this.lowest < target) {
      const to = Math.min(target, this.lowest + PRUNE_STEP);
      this.store.atomic(() => this.store.pruneHeights(this.lowest, to));
      this.lowest = to;
      if (report && Date.now() - said >= PRUNE_REPORT_MS) {
        said = Date.now();
        this.log(`prune-progress height ${to} of ${target}`);
      }
    }
    if (report) this.log(`prune-done pruned ${target - startLowest} blocks in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  }

  // Reads the stored high water mark and clamps it into
  // [tip height, tip height + maxReorgDepth]. A missing key means the tip height.
  private loadHighWater(): void {
    const tipHeight = this.tipEntry.header.height;
    const raw = this.store.getMeta('highWater');
    const stored = raw === undefined ? NaN : Number(raw);
    const value = Number.isSafeInteger(stored) ? Math.min(Math.max(stored, tipHeight), tipHeight + this.params.maxReorgDepth) : tipHeight;
    this.highWaterValue = value;
    if (raw !== String(value)) this.store.putMeta('highWater', String(value));
  }

  // The highest tip height the rewrite limit counts from (spec section 6 rule 1).
  highWater(): number {
    return this.highWaterValue;
  }

  private onBest(e: Entry): boolean {
    const id = this.store.bestId(e.header.height);
    return id !== undefined && equal(id, e.id);
  }

  private reloadTip(): void {
    const tip = this.entry(this.store.bestId(this.store.bestHeight())!)!;
    if (this.tipEntry && !equal(this.tipEntry.id, tip.id)) {
      this.templates.clear();
      this.templateRoots.clear();
      this.templateTxs.clear();
      this.templateBytesHeld = 0;
      this.lastList = null;
      this.lastPick = -Infinity;
      this.lastPickRevision = -1;
    }
    // A failed switch can leave the tip where it was after the best chain moved and moved back.
    this.forkMemo.clear();
    this.pinEpoch++;
    this.tipEpoch++;
    // W6, round 5: when the tip's work falls here (only a checkpoint does that: a switch to a
    // lighter named branch, or a step back below a named block that is not stored), every probe in
    // P that heldUnderTip names ends: its next block is at auxSwitchHeight or above and its anchor
    // is stored, valid and not far. A retired probe is not in P and waits for its next settle.
    // Their blocks are judged fresh when they come again, and one that would become the tip is
    // stored. A tip that keeps or gains work ends nothing here.
    const fell = this.tipEntry !== undefined && tip.work < this.tipEntry.work;
    this.tipEntry = tip;
    if (fell) for (const p of [...this.probes]) if (this.heldUnderTip(p)) this.endProbe(p);
  }

  // Round 5: a probe that the end condition of weigh keeps waiting under the tip. Its next block is
  // at a height of auxSwitchHeight or more, and its anchor is stored, not invalid and not far. With
  // auxSwitchHeight unset no probe is one. Reads only.
  private heldUnderTip(p: Probe): boolean {
    if (!auxEraAt(this.params, p.firstHeight + p.count)) return false;
    const a = this.entry(p.anchorId);
    return a !== undefined && a.status !== STATUS_INVALID && !this.farFork(a);
  }

  // True when the node's own slot holds no live fork or one whose anchor is far. POST
  // /mining/submit picks the text of a weighed answer with it. Reads only.
  ownForkIsFar(): boolean {
    const p = this.localSlot.probe as Probe | null;
    if (p === null || p.dead) return true;
    const a = this.entry(p.anchorId);
    return a === undefined || this.farFork(a);
  }

  // Tries the heaviest stored valid blocks that beat the tip, under the usual
  // rules, until one is adopted.
  private selectBest(): void {
    for (const row of this.store.heaviestBlocks(BEST_CANDIDATES)) {
      if (row.work <= this.tipEntry.work) return;
      const e = this.entry(row.id)!;
      const r = this.switchTo(e, e.header.height);
      if (r.status === 'accepted' && r.newTip) return;
    }
  }

  // Up to n headers ending with `last`, oldest first, following prevId links.
  private contextHeaders(last: Entry, n = CONTEXT_HEADERS): BlockHeader[] {
    const out: BlockHeader[] = [];
    let cur: Entry | undefined = last;
    while (cur && out.length < n) {
      out.push(cur.header);
      if (cur.header.height === 0) break;
      cur = this.entry(cur.header.prevId);
    }
    return out.reverse();
  }

  // opts.initialSync is ignored: spec section 6 rule 1 has no first sync
  // exemption any more. It stays in the signature until p2p.ts stops passing it.
  // opts.slot is where a far fork from this caller is weighed (see ForkSlot).
  acceptBlock(block: Block, opts: { initialSync?: boolean; slot?: ForkSlot } = {}): AcceptResult {
    const slot = opts.slot ?? this.localSlot;
    // The best chain may have moved onto this slot's fork since its last block (see settle).
    const held = slot.probe as Probe | null;
    if (held) this.settle(held);
    let id: Bytes;
    try {
      id = blockId(block.header);
    } catch (err) {
      return asRejection(err);
    }
    const known = this.entry(id);
    if (known) {
      return known.status === STATUS_INVALID ? rejected('invalid-block', 'this block was already found invalid') : { status: 'known' };
    }
    const key = toHex(id);
    if (this.orphans.has(key)) {
      // The block waited for its parent. When the parent is here now, stored or
      // as the last block of the far fork this caller is showing, the block is
      // connected like a new one. Without this a far fork stopped for good at a
      // block the node had heard early (review of 2026-12-20, finding 1).
      if (!this.entry(block.header.prevId) && !this.forkPlace(slot, block.header)) return { status: 'orphan' };
      // Round 8 (N19): from auxSwitchHeight on the proof is not part of the id, so a new copy may carry
      // any proof. The held copy passed its header and proof checks when it was kept, so it is the one
      // connected, and the new bytes are not used. The caller gets the result of connecting the held
      // copy. Below auxSwitchHeight a block has no proof and the id and the transaction root fix every
      // byte that matters, so the new copy is used as on launch day.
      const kept = this.orphans.get(key)!;
      if (auxEraAt(this.params, block.header.height)) block = kept;
      this.dropOrphan(key);
    }
    // A block this slot has weighed already is not weighed again, and the fork
    // it belongs to is kept (review of 2026-12-20, finding 3).
    // Round 7 (G1): from auxSwitchHeight on, whether a fork is far depends on the tip, not on the
    // count alone. A fork judged far before the tip changed can be near now, and near and heavier
    // than the tip. So when the tip has changed since the fork was last judged, a block of it sent
    // again has the fork judged again against the tip as it is now (judge). That costs no check of
    // the block: it was checked when it was weighed. It happens at most once per change of the tip.
    const probe = slot.probe as Probe | null;
    if (probe && !probe.dead) {
      const i = block.header.height - probe.firstHeight;
      if (i >= 0 && i < probe.count && equal(probe.ids.subarray(i * 32, i * 32 + 32), id)) {
        // Below auxSwitchHeight the answer stays as on launch day: weighed, with no new judgement.
        if (probe.judged === this.tipEpoch || !auxEraAt(this.params, this.tipEntry.header.height)) return { status: 'weighed', height: block.header.height };
        const result = this.judge(probe, block.header.height, id, false);
        this.prune();
        return result;
      }
    }

    let result = this.connect(block, id, slot);
    if (result.status === 'accepted') {
      this.connectOrphans(id, slot);
    } else if (result.status === 'weighed' && result.refetchFrom === undefined) {
      // Blocks that waited for this one are weighed in the same slot. One of
      // them can bring the fork to the work it needs. The caller then learns
      // what became of the fork, not that this block alone fell short.
      const later = this.connectOrphans(id, slot);
      if (later) result = later;
      else if (this.entry(id)) result = { status: 'accepted', height: block.header.height, newTip: false, reorgDepth: 0 };
    }
    // A block that waited can have brought this block's fork to a switch that
    // failed at this block or before it. The block is then stored as invalid,
    // and the caller gets the answer a second sending of it would get, not
    // accepted (finding G1 of 2026-12-21).
    if (result.status !== 'rejected' && this.entry(id)?.status === STATUS_INVALID) {
      result = rejected('invalid-block', 'this block was found invalid');
    }
    this.prune();
    return result;
  }

  // True when the parent of a block with this header is a block of the far
  // fork weighed in this slot. A sync that walks back looks no further.
  extendsFork(header: BlockHeader, slot: ForkSlot): boolean {
    const place = this.forkPlace(slot, header);
    // A fork the next call gives up (see settle) is not one to go on with.
    return place !== null && !this.over(place.probe, this.lead(place.probe));
  }

  // True while a far fork is weighed in this slot.
  weighing(slot: ForkSlot): boolean {
    return slot.probe !== null;
  }

  // The work of the far fork weighed in this slot: the difficulty of its own
  // weighed blocks added up, as the fork stands now. Blocks a step back took
  // off are not in it. 0 when no fork is weighed here, or only a retired one.
  // The peer to peer layer ranks waiting peers by it. Reads only.
  forkWork(slot: ForkSlot): bigint {
    const probe = slot.probe as Probe | null;
    return probe && !probe.dead ? probe.gain : 0n;
  }

  // True when acceptBlock would check a block with this header in full for a
  // far fork that is weighed and not stored: the block starts such a fork, or
  // it goes on with the fork in this slot. From auxSwitchHeight on the same
  // holds for a near fork (W6), which is weighed the same way (round 6, B4). False for a block the node holds,
  // for a block this slot has weighed already, and for a block that would be
  // stored or kept to wait for its parent. It reads and changes nothing. The
  // peer to peer layer asks before it spends processor time on far forks.
  // The answer is about this block alone. Blocks that waited for it and are
  // connected in the same call are not looked at, so the caller also measures
  // the call. It is also true for a block that steps back further than the
  // node follows on a fork that is still a far one: that block ends the fork
  // and is checked as one with no known parent, which costs the same (review 4
  // of 2026-12-20, findings 2 and 3). On a fork that has stopped being a far
  // one the answer for such a block is false, and the block is checked as one
  // with no known parent all the same. That is the one case where a full check
  // follows the answer false (rattle/RULES_FARFORK.md, statement W14).
  farWork(header: BlockHeader, slot: ForkSlot): boolean {
    let id: Bytes;
    try {
      id = blockId(header);
    } catch {
      return false;
    }
    if (this.entry(id)) return false;
    const probe = slot.probe as Probe | null;
    if (probe && !probe.dead) {
      const i = header.height - probe.firstHeight;
      if (i >= 0 && i < probe.count && equal(probe.ids.subarray(i * 32, i * 32 + 32), id)) return false;
    }
    const parent = this.entry(header.prevId);
    if (!parent) {
      const place = this.forkPlace(slot, header);
      if (!place) return false;
      const lead = this.lead(place.probe);
      // A fork the call gives up before anything else (see settle): the block
      // is then one with no known parent.
      if (this.over(place.probe, lead)) return false;
      // A fork too long to weigh still costs a full check per block.
      if (place.probe.dead) return true;
      // A fork that stopped being a far one is stored like any other block
      // (see weigh). It is measured from where it leaves the best chain now.
      const anchor = this.entry(lead > 0 ? place.probe.ids.slice(lead * 32 - 32, lead * 32) : place.probe.anchorId);
      if (!anchor || anchor.status === STATUS_INVALID || this.farFork(anchor)) return true;
      // Round 6 (B4): from auxSwitchHeight on, a block of a fork that is not far is weighed and
      // not stored while its branch has no more work than the tip (weigh). Such a block is far
      // fork work too. One that brings its branch above the tip is stored and never waits.
      return auxEraAt(this.params, header.height) && this.placeWork(place) + header.difficulty <= this.tipEntry.work;
    }
    if (parent.status === STATUS_INVALID) return false;
    // Round 6 (B4): a block the W6 near route weighs (nearRoute) is far fork work as well.
    if (!this.farFork(parent) && !this.nearRoute(parent, header)) return false;
    for (const a of this.admissions) {
      const i = header.height - a.firstHeight;
      if (i >= 0 && i < a.count && equal(a.ids.subarray(i * 32, i * 32 + 32), id)) return false;
    }
    return true;
  }

  // The chain work up to the parent of a block at this place: the fork's work
  // less the blocks above the parent. Reads only.
  private placeWork(place: { probe: Probe; back: number }): bigint {
    let work = place.probe.work;
    const recent = place.probe.recent;
    for (let i = recent.length - place.back; i < recent.length; i++) work -= recent[i].difficulty;
    return work;
  }

  // Frees what the node holds for the far fork in this slot. The peer to peer
  // layer calls it when the slot's peer is gone.
  releaseFork(slot: ForkSlot): void {
    const probe = slot.probe as Probe | null;
    if (probe) this.endProbe(probe);
  }

  // The number of blocks at the start of this fork that are on the best chain
  // now. More than none means the best chain moved onto the fork by way of
  // another sender. For a retired fork the answer is 1 when its first block is
  // on the best chain, because its other ids are gone. This reads and changes
  // nothing.
  private lead(probe: Probe): number {
    if (probe.seen === this.tipEpoch) return 0;
    const onBest = (height: number, id: Bytes): boolean => {
      const best = this.store.bestId(height);
      return best !== undefined && equal(best, id);
    };
    if (probe.dead) return probe.first !== null && onBest(probe.firstHeight, probe.first) ? 1 : 0;
    // The weighed blocks are one chain, so those on the best chain come first.
    let lo = 0;
    let hi = probe.count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (onBest(probe.firstHeight + mid, probe.ids.subarray(mid * 32, mid * 32 + 32))) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  // True when settle would end this fork. lead: what lead gives for it now. A
  // fork that is weighed ends when all of it is on the best chain. A retired
  // fork holds no blocks to store, so it ends when the best chain has taken its
  // first block, and also when it has stopped being a far fork: until then its
  // sender got fork-too-long for every further block, although the same blocks
  // sent from the stored chain are stored (review 5 of 2026-12-20, finding 1).
  // This reads and changes nothing.
  private over(probe: Probe, lead: number): boolean {
    if (!probe.dead) return lead > 0 && lead === probe.count;
    if (lead > 0) return true;
    // Looked at since the best chain last changed, and kept then.
    if (probe.seen === this.tipEpoch) return false;
    const anchor = this.entry(probe.anchorId);
    return anchor !== undefined && anchor.status !== STATUS_INVALID && !this.farFork(anchor);
  }

  // Brings a weighed fork up to date with the best chain. When the best chain
  // has taken the fork's first blocks, the fork leaves it higher up than where
  // it was first seen. Left alone, its work and the work it would replace were
  // counted from the old block, and a short heavier branch of it was held to
  // the rule for far forks and never stored (model test of 2026-12-20, finding
  // F1). The blocks the best chain took leave the fork here, and the last of
  // them is the block it builds on from now. A fork that is all on the best
  // chain is over. So is a retired one, which is then seen again from the
  // stored chain when its sender goes on.
  private settle(probe: Probe): void {
    const lead = this.lead(probe);
    const over = this.over(probe, lead);
    probe.seen = this.tipEpoch;
    if (over) {
      this.endProbe(probe);
      return;
    }
    if (lead === 0 || probe.dead) return;
    const anchor = this.entry(probe.ids.slice(lead * 32 - 32, lead * 32));
    if (!anchor) {
      this.endProbe(probe);
      return;
    }
    probe.anchorId = anchor.id;
    probe.firstHeight += lead;
    probe.ids.copyWithin(0, lead * 32, probe.count * 32);
    probe.count -= lead;
    this.probeBlocks -= lead;
    probe.gain = probe.work - anchor.work;
    if (probe.blocks) {
      for (const b of probe.blocks.splice(0, lead)) probe.bytes -= blockSize(b);
    }
    // The checkpoints that name its blocks are looked up again.
    probe.pinEpoch = -1;
  }

  // Where a block with this header would join the far fork weighed in this
  // slot. back is the number of weighed blocks above its parent: 0 when the
  // parent is the fork's last block.
  private forkPlace(slot: ForkSlot, h: BlockHeader): { probe: Probe; back: number } | null {
    const probe = slot.probe as Probe | null;
    if (probe === null) return null;
    if (equal(probe.tipId, h.prevId)) return { probe, back: 0 };
    if (probe.dead) return null;
    const j = h.height - 1 - probe.firstHeight;
    if (j < 0 || j >= probe.count || !equal(probe.ids.subarray(j * 32, j * 32 + 32), h.prevId)) return null;
    return { probe, back: probe.count - 1 - j };
  }

  // The headers a block at this place is checked against: the CONTEXT_HEADERS
  // below it on the fork, or all of them down to the genesis block. That is
  // what contextHeaders gives for a stored parent, so the check is the one an
  // in order node makes. Null when the fork no longer holds enough of them. Two
  // steps back in a row can use them up, and a block checked against fewer
  // headers gets another difficulty (review 2 of 2026-12-20, finding 1).
  private forkContext(place: { probe: Probe; back: number }): BlockHeader[] | null {
    const recent = place.probe.recent;
    const end = recent.length - place.back;
    if (end <= 0) return null;
    const from = Math.max(0, end - CONTEXT_HEADERS);
    if (end - from < CONTEXT_HEADERS && recent[from].height !== 0) return null;
    return recent.slice(from, end);
  }

  // Takes the last blocks off a weighed fork. The sender's side had a race and
  // now builds on a block below the one weighed last.
  private rewind(probe: Probe, back: number): void {
    let work = 0n;
    for (const h of probe.recent.splice(probe.recent.length - back, back)) work += h.difficulty;
    probe.work -= work;
    probe.gain -= work;
    probe.count -= back;
    this.probeBlocks -= back;
    probe.tipId = probe.ids.slice(probe.count * 32 - 32, probe.count * 32);
    if (probe.blocks) {
      for (const b of probe.blocks.splice(probe.count)) probe.bytes -= blockSize(b);
    }
    // A checkpoint may have named one of the blocks that left.
    probe.pinEpoch = -1;
  }

  private connect(block: Block, id: Bytes, slot: ForkSlot): AcceptResult {
    const h = block.header;
    const parent = this.entry(h.prevId);
    // A far fork that is being weighed is not stored, so its last block is no entry.
    const place = parent ? null : this.forkPlace(slot, h);
    let forkHeaders: BlockHeader[] | null = null;
    if (place) {
      forkHeaders = place.back > this.params.maxReorgDepth ? null : this.forkContext(place);
      if (!forkHeaders) {
        // The sender left its own fork deeper than the node steps back, or the
        // node no longer holds the headers to check this block exactly. The
        // fork is weighed from its start when the sender shows it again.
        this.endProbe(place.probe);
        return this.keepOrphan(block, id, slot);
      }
    }
    if (!parent && !place) return this.keepOrphan(block, id, slot);
    if (parent && parent.status === STATUS_INVALID) return rejected('bad-parent', 'parent block is invalid');

    const pin = this.pinnedAt(h.height);
    if (pin && !equal(pin, id)) {
      return rejected('checkpoint-conflict', `checkpoint at height ${h.height} names block ${toHex(pin)}`);
    }

    const now = this.clock();
    try {
      const ctx = { prevHeaders: forkHeaders ?? this.contextHeaders(parent!), now };
      validateHeader(this.params, h, ctx, block.auxpow);
      validateBlockBody(this.params, block);
    } catch (err) {
      // The watch judges blocks on the node's tip only.
      if (this.watch && parent && err instanceof ConsensusError && equal(parent.id, this.tipEntry.id)) {
        this.tellWatch([{ kind: 'refuse', block, now, code: err.code }], false);
      }
      return asRejection(err);
    }
    if (this.watch) {
      this.watchNow.set(toHex(id), now);
      if (this.watchNow.size > TEMPLATE_LIMIT) this.watchNow.delete(this.watchNow.keys().next().value!);
    }

    if (place) {
      let counts = false;
      if (place.back > 0) {
        // Two blocks on one parent, sent in turn, would otherwise buy a full
        // check each time for nothing (review 2 of 2026-12-20, finding 2).
        counts = place.probe.stepped;
        this.rewind(place.probe, place.back);
        place.probe.stepped = true;
      }
      const r = this.weigh(place.probe, block, id);
      return counts && r.status === 'weighed' && r.refetchFrom === undefined ? { ...r, started: true } : r;
    }
    // Node review M3: a far fork costs its sender one cheap block per stored
    // block, so nothing of it goes to disk until it has shown its work.
    // W6: from auxSwitchHeight on, a block that would not become the tip and is not a free side
    // child is weighed in the same way (nearRoute). admitted is asked once, and only for a block
    // that one of the two routes would weigh, so below auxSwitchHeight it is asked as on launch day.
    const far = this.farFork(parent!);
    const near = !far && this.nearRoute(parent!, h);
    const admitted = (far || near) && this.admitted(h.height, id);
    // W6: a near block is weighed in the sender's slot like a far one. Nothing is refused: weigh
    // stores it with its branch once that branch has more work than the tip. Round 6 (B4): its
    // start is counted like a far fork's, so the peer to peer layer bills it by the same rules.
    if ((far || near) && !admitted) {
      const old = slot.probe as Probe | null;
      // A fork of a few blocks that begins again on the same block is a race
      // at its start, not a new fork (review of 2026-12-20, finding 2).
      const again = old !== null && !old.dead && old.count <= this.params.maxReorgDepth && equal(old.anchorId, parent!.id);
      // The first such race is free. The next one before the fork has grown past its highest block is not.
      const counts = !again || old!.stepped;
      const probe = this.newProbe(slot, parent!);
      if (near) probe.near = true;
      if (again) {
        probe.peak = old!.peak;
        probe.stepped = true;
      }
      const r = this.weigh(probe, block, id);
      return r.status === 'weighed' && counts ? { ...r, started: true } : r;
    }

    const e: Entry = { id, header: h, work: parent!.work + h.difficulty, status: STATUS_VALID };
    this.store.putBlock(id, h.height, h.prevId, e.work, serializeHeader(h), serializeBody(block.txs), block.auxpow ?? null);
    this.cache(e);

    if (e.work <= this.tipEntry.work) return { status: 'accepted', height: h.height, newTip: false, reorgDepth: 0 };
    return this.switchTo(e, h.height);
  }

  // The last block on the best chain that this block descends from, or the block itself.
  private forkOf(e: Entry): Entry {
    let cur = e;
    let height: number | undefined;
    while ((height = this.forkMemo.get(toHex(cur.id))) === undefined && !this.onBest(cur)) {
      cur = this.entry(cur.header.prevId)!;
    }
    const fork = height === undefined ? cur : this.entry(this.store.bestId(height)!)!;
    this.forkMemo.set(toHex(e.id), fork.header.height);
    if (this.forkMemo.size > FORK_MEMO_LIMIT) this.forkMemo.delete(this.forkMemo.keys().next().value!);
    return fork;
  }

  // The height the rewrite limit counts from (spec section 6 rule 1).
  private top(): number {
    return Math.max(this.tipEntry.header.height, this.highWaterValue);
  }

  // True when a block on this parent belongs to a far fork (isFar). Such a
  // fork can only win with twice the work of what it would replace.
  private farFork(parent: Entry): boolean {
    const fork = this.forkOf(parent);
    // A block on the tip itself replaces nothing.
    if (equal(fork.id, this.tipEntry.id)) return false;
    return this.isFar(fork, this.tipEntry, this.top());
  }

  // Spec section 6 rule 1, the one test for "far" (round 6, docs/design/MERGED_MINING_WP4_ROUND6.md).
  // fork: the last block on the best chain that the fork keeps. tip: the best chain's tip, the last
  // block the fork would replace. top: the height the count starts from (top()). The count rule of
  // launch day: the fork leaves the best chain more than maxReorgDepth below the top. While the tip
  // is at a height of auxSwitchHeight or more, a work rule must hold as well (FAR_WORK_NUM): the
  // replaced work (tip work minus fork work) is more than 35/4 times farRef(tip), called M2. So
  // blocks made faster than the network carries them, after a stall or in a fast climb, do not count
  // as settled. While the tip is below auxSwitchHeight the count rule alone decides, as on launch day.
  // farFork, the weighing (weigh), switchTo and settledAt all ask this. Reads only.
  private isFar(fork: Entry, tip: Entry, top: number): boolean {
    if (top - fork.header.height <= this.params.maxReorgDepth) return false;
    if (!auxEraAt(this.params, tip.header.height)) return true;
    return (tip.work - fork.work) * FAR_WORK_DEN > FAR_WORK_NUM * this.farRef(tip);
  }

  // The reference of isFar (see FAR_WORK_NUM): the highest difficulty among the tip and the
  // CONTEXT_HEADERS - 1 headers below it (fewer near the genesis block), each below the tip only
  // while at most 35/4 of its own difficulty lies on it. These are the headers nextDifficulty reads
  // for the next block, and the node holds them (pruning keeps every header). The answer for the
  // best chain's tip is kept until the tip changes, so it costs 91 header lookups a tip. Reads only.
  private farRef(tip: Entry): bigint {
    const memo = this.windowMemo;
    if (memo && memo.epoch === this.tipEpoch && equal(memo.id, tip.id)) return memo.m;
    let m = 0n;
    let cur: Entry | undefined = tip;
    for (let n = 0; cur && n < CONTEXT_HEADERS; n++) {
      const counts = n === 0 || (tip.work - cur.work) * FAR_WORK_DEN <= FAR_WORK_NUM * cur.header.difficulty;
      if (counts && cur.header.difficulty > m) m = cur.header.difficulty;
      if (cur.header.height === 0) break;
      cur = this.entry(cur.header.prevId);
    }
    if (equal(tip.id, this.tipEntry.id)) this.windowMemo = { epoch: this.tipEpoch, id: tip.id, m };
    return m;
  }

  // True when the block at this height is on the best chain and settled: a fixed or signed
  // checkpoint on the best chain is at or above it, or a fork from its parent would be far (isFar)
  // as the chain stands now. Below auxSwitchHeight that is the count rule: settled from
  // maxReorgDepth + 1 confirmations on (fewer while the high water mark is above the tip). It can
  // turn false again for the same block: see docs/design/MERGED_MINING_WP4_ROUND6.md. Reads only.
  settledAt(height: number): boolean {
    return this.settledBy(height) !== null;
  }

  // Round 7: why the block at this height is settled. 'checkpoint' when a fixed or signed checkpoint
  // at or above it is on the best chain (the genesis block counts as one), 'work' when only the far
  // fork rule says so, null when it is not settled or not on the best chain. A block settled by work
  // that was made after the hash power fell can be undone for little work once about 90 blocks lie
  // on it (MERGED_MINING_WP4_ROUND6.md, Round 7), so a service that moves large amounts waits for
  // 'checkpoint'. Reads only.
  settledBy(height: number): 'checkpoint' | 'work' | null {
    const tip = this.tipEntry;
    if (!Number.isSafeInteger(height) || height < 0 || height > tip.header.height) return null;
    if (height === 0) return 'checkpoint';
    for (const [h, id] of this.pins()) {
      if (h < height || h > tip.header.height) continue;
      const best = this.store.bestId(h);
      if (best !== undefined && equal(best, id)) return 'checkpoint';
    }
    const fork = this.entry(this.store.bestId(height - 1)!)!;
    return this.isFar(fork, tip, this.top()) ? 'work' : null;
  }

  // True for a block of a fork that has shown its work. Such a block is stored.
  private admitted(height: number, id: Bytes): boolean {
    for (let n = 0; n < this.admissions.length; n++) {
      const a = this.admissions[n];
      const i = height - a.firstHeight;
      if (i < 0 || i >= a.count || !equal(a.ids.subarray(i * 32, i * 32 + 32), id)) continue;
      if (i === a.count - 1) this.admissions.splice(n, 1);
      return true;
    }
    return false;
  }

  private newProbe(slot: ForkSlot, parent: Entry): Probe {
    const old = slot.probe as Probe | null;
    if (old) this.endProbe(old);
    const probe: Probe = {
      slot,
      anchorId: parent.id,
      firstHeight: parent.header.height + 1,
      tipId: parent.id,
      work: parent.work,
      gain: 0n,
      recent: this.contextHeaders(parent),
      ids: new Uint8Array(32 * 64),
      count: 0,
      blocks: [],
      bytes: 0,
      pinned: null,
      pinEpoch: -1,
      dead: false,
      peak: parent.header.height,
      stepped: false,
      seen: this.tipEpoch,
      first: null,
      judged: this.tipEpoch,
    };
    slot.probe = probe;
    this.probes.add(probe);
    return probe;
  }

  // Takes a fork out of its slot and gives back the room its ids took.
  private endProbe(probe: Probe): void {
    if (probe.slot.probe === probe) probe.slot.probe = null;
    if (this.probes.delete(probe)) this.probeBlocks -= probe.count;
  }

  // Stops weighing a fork. Its slot keeps following it, so each further block
  // costs one header check and gets the same answer, and the fork is not sent
  // and weighed from its start again.
  private retire(probe: Probe): void {
    if (this.probes.delete(probe)) this.probeBlocks -= probe.count;
    this.log(`fork-too-long a fork of ${probe.count} blocks from height ${probe.firstHeight} is no longer weighed. The node holds no more than ${this.farBlocks} blocks of such forks at a time.`);
    probe.dead = true;
    // Whether it is still a far fork was not asked when it was last settled,
    // so the next call asks (over). Review 6 of 2026-12-20, finding 1.
    probe.seen = -1;
    probe.first = probe.count > 0 ? probe.ids.slice(0, 32) : null;
    probe.ids = new Uint8Array(0);
    probe.count = 0;
    probe.blocks = null;
  }

  // The weighed fork with the least work per block.
  private lightest(): Probe {
    let worst: Probe | null = null;
    for (const p of this.probes) {
      if (!worst || p.gain * BigInt(worst.count) < worst.gain * BigInt(p.count)) worst = p;
    }
    return worst!;
  }

  // Counts one more block of a far fork. The caller has checked its header and
  // body. Nothing is written until the fork has shown the work spec section 6
  // rule 1 asks for: twice the work of the blocks it would replace. A short
  // fork waits in memory and is stored and judged the moment it gets there. Of
  // a longer one only the ids are kept, and the caller is told to send the
  // blocks again.
  private weigh(probe: Probe, block: Block, id: Bytes): AcceptResult {
    const h = block.header;
    const anchor = this.entry(probe.anchorId);
    if (!anchor || anchor.status === STATUS_INVALID) {
      this.endProbe(probe);
      return rejected('bad-parent', 'the fork builds on a block this node found invalid');
    }
    probe.tipId = id;
    probe.work += h.difficulty;
    if (h.height > probe.peak) {
      probe.peak = h.height;
      probe.stepped = false;
    }
    probe.recent.push(h);
    if (probe.recent.length > CONTEXT_HEADERS + this.params.maxReorgDepth) probe.recent.shift();

    if (!probe.dead) {
      if (probe.count * 32 === probe.ids.length) {
        const grown = new Uint8Array(probe.ids.length * 2);
        grown.set(probe.ids);
        probe.ids = grown;
      }
      probe.ids.set(id, probe.count * 32);
      probe.count++;
      // A checkpoint may name the block that was just added, so the saved lookup
      // is dropped, as settle and rewind drop it (finding P1 of 2026-12-21).
      probe.pinEpoch = -1;
      probe.gain += h.difficulty;
      this.probeBlocks++;
      // When the node holds the ids of too many weighed blocks, the fork with
      // the least work per block gives way. A long cheap fork cannot crowd out
      // a heavier one.
      if (this.probeBlocks > this.farBlocks) {
        // A fork of another sender can still hold room for blocks the best
        // chain has taken since that sender's last block. That room is given
        // back first, so no fork is retired in its place (review 5 of
        // 2026-12-20, finding 2).
        for (const p of [...this.probes]) if (p !== probe) this.settle(p);
        // A fork that is no longer a far one is stored or asked for again
        // below, and its room is given back with it. Nothing is retired for
        // it (review 6 of 2026-12-20, finding 2).
        if (this.probeBlocks > this.farBlocks && this.farFork(anchor)) this.retire(this.lightest());
      }
    }
    if (probe.dead) {
      return rejected(
        'fork-too-long',
        'this fork is longer than the node weighs. If it is the right chain, sync this node again from a node that is on it.',
      );
    }
    if (probe.blocks) {
      probe.bytes += blockSize(block);
      if (probe.bytes > this.farBodyBytes || probe.blocks.length >= PROBE_BODY_BLOCKS) probe.blocks = null;
      else probe.blocks.push(block);
    }
    return this.judge(probe, h.height, id, true);
  }

  // Judges a weighed fork against the tip as it is now: it waits, it is stored, or its blocks are
  // asked for again (refetchFrom). weigh calls it for each new block. acceptBlock calls it again
  // (fresh false) for a block of the fork sent again after the tip changed (round 7, G1). The
  // refusal event of a far fork that is ahead of the tip is given for a new block only.
  private judge(probe: Probe, height: number, id: Bytes, fresh: boolean): AcceptResult {
    const anchor = this.entry(probe.anchorId);
    if (!anchor || anchor.status === STATUS_INVALID) {
      this.endProbe(probe);
      return rejected('bad-parent', 'the fork builds on a block this node found invalid');
    }
    probe.judged = this.tipEpoch;
    const h = { height };
    // The height of the fork's last weighed block. For a new block that is the block itself.
    const last = probe.firstHeight + probe.count - 1;
    const fork = this.forkOf(anchor);
    // The best chain can move while a fork is weighed. A fork that is no longer
    // a far one is stored like any other block.
    const far = this.farFork(anchor);
    const replaced = this.tipEntry.work - fork.work;
    if (far && probe.work - fork.work < 2n * replaced) {
      if (fresh && probe.work > this.tipEntry.work) this.refuseWeighed(probe, anchor, fork, h.height, id);
      return { status: 'weighed', height: h.height };
    }
    // W6, round 5: from auxSwitchHeight on, a fork whose anchor is not far is stored only once its
    // work is above the tip's, whichever route made it. Below it, as on launch day.
    if (!far && auxEraAt(this.params, last) && probe.work <= this.tipEntry.work) return { status: 'weighed', height: h.height };

    this.endProbe(probe);
    const ids = probe.ids.slice(0, probe.count * 32);
    if (!probe.blocks) {
      this.admissions.push({ firstHeight: probe.firstHeight, ids, count: probe.count });
      if (this.admissions.length > ADMISSION_LIMIT) this.admissions.shift();
      this.log(`fork-weighed a fork of ${probe.count} blocks from height ${probe.firstHeight} has shown the work it needs. Its blocks are fetched again.`);
      return { status: 'weighed', height: h.height, refetchFrom: probe.firstHeight };
    }
    const entries: Entry[] = [];
    let work = anchor.work;
    this.store.atomic(() => {
      probe.blocks!.forEach((b, i) => {
        work += b.header.difficulty;
        const e: Entry = { id: ids.slice(i * 32, i * 32 + 32), header: b.header, work, status: STATUS_VALID };
        this.store.putBlock(e.id, b.header.height, b.header.prevId, e.work, serializeHeader(b.header), serializeBody(b.txs), b.auxpow ?? null);
        entries.push(e);
      });
    });
    for (const e of entries) this.cache(e);
    const end = entries[entries.length - 1];
    if (end.work <= this.tipEntry.work) return { status: 'accepted', height: h.height, newTip: false, reorgDepth: 0 };
    return this.switchTo(end, h.height);
  }

  // A weighed fork that is ahead of the tip without the work to replace it gets
  // the answer switchTo gives a stored one: the same event, and the same alarm
  // when the fork holds a checkpointed block.
  private refuseWeighed(probe: Probe, anchor: Entry, fork: Entry, height: number, id: Bytes): void {
    const depth = this.tipEntry.header.height - fork.header.height;
    const ref = { height, id };
    if (depth > 0 && this.alarmHeightValue !== null && fork.header.height < this.alarmHeightValue) {
      this.refuse(depth, 'alarm', ref, height);
      return;
    }
    const pinned = this.pinnedOn(probe, anchor, fork);
    if (pinned !== null) this.raiseAlarm(`checkpoint at height ${pinned} conflicts with settled history`, pinned);
    this.refuse(depth, 'rewrite-limit', ref, height, this.top() - fork.header.height);
  }

  // The lowest height at which a checkpoint names a block of this fork, or null.
  // Looked up again whenever the tip or the set of checkpoints has changed.
  private pinnedOn(probe: Probe, anchor: Entry, fork: Entry): number | null {
    if (probe.pinEpoch === this.pinEpoch) return probe.pinned;
    let lowest: number | null = null;
    const note = (height: number, blockId: Bytes) => {
      const pin = this.pinnedAt(height);
      if (pin && equal(pin, blockId) && (lowest === null || height < lowest)) lowest = height;
    };
    // The stored blocks between the best chain and the weighed ones.
    for (let e = anchor; !equal(e.id, fork.id); e = this.entry(e.header.prevId)!) note(e.header.height, e.id);
    for (const height of [...this.fixed.keys(), ...this.checkpoints.keys()]) {
      const i = height - probe.firstHeight;
      if (i >= 0 && i < probe.count) note(height, probe.ids.subarray(i * 32, i * 32 + 32));
    }
    probe.pinEpoch = this.pinEpoch;
    probe.pinned = lowest;
    return lowest;
  }

  private keepOrphan(block: Block, id: Bytes, slot: ForkSlot): AcceptResult {
    const h = block.header;
    const key = toHex(id);
    if (this.passedOrphans.has(key)) return { status: 'orphan' };
    try {
      // Node review M3: an orphan has to carry its own proof of work. No valid
      // block claims less than the lowest difficulty or misses its own target.
      // The header checks that need no parent come first, as in validateHeader.
      headerFloorCheck(this.params, h);
      // The one work check, with the block's own proof. A merge mined header passes only with a
      // proof that commits to its id, so a borrowed parent header buys no place here.
      checkWork(this.params, h, block.auxpow);
      validateBlockBody(this.params, block);
    } catch (err) {
      return asRejection(err);
    }
    // A cheap block is not worth memory. The caller still learns that the parent is unknown.
    if (h.difficulty * ORPHAN_DIFFICULTY_DIVISOR < this.tipEntry.header.difficulty) {
      this.passedOrphans.add(key);
      if (this.passedOrphans.size > PASSED_ORPHAN_LIMIT) this.passedOrphans.delete(this.passedOrphans.values().next().value!);
      return { status: 'orphan' };
    }
    const parentKey = toHex(block.header.prevId);
    const from = this.orphanFrom.get(key) ?? new Set<ForkSlot>();
    if (from.size < ORPHAN_SENDERS) from.add(slot);
    this.orphanFrom.set(key, from);
    this.orphans.set(key, block);
    const size = blockSize(block);
    this.orphanSizes.set(key, size);
    this.orphanBytes += size;
    let siblings = this.orphansByParent.get(parentKey);
    if (!siblings) this.orphansByParent.set(parentKey, (siblings = new Set()));
    siblings.add(key);
    while (this.orphans.size > ORPHAN_LIMIT || this.orphanBytes > ORPHAN_BYTES_LIMIT) this.dropOrphan(this.orphans.keys().next().value!);
    return { status: 'orphan' };
  }

  private dropOrphan(key: string): void {
    const b = this.orphans.get(key);
    if (!b) return;
    this.orphans.delete(key);
    this.orphanFrom.delete(key);
    this.orphanBytes -= this.orphanSizes.get(key)!;
    this.orphanSizes.delete(key);
    const parentKey = toHex(b.header.prevId);
    const siblings = this.orphansByParent.get(parentKey);
    siblings?.delete(key);
    if (siblings && siblings.size === 0) this.orphansByParent.delete(parentKey);
  }

  // Connects the blocks that waited for this parent, and theirs in turn. Gives
  // back the last result that moved the tip or asked for a fork to be sent
  // again, or null when there was none.
  private connectOrphans(parentId: Bytes, slot: ForkSlot): AcceptResult | null {
    let out: AcceptResult | null = null;
    const queue = [toHex(parentId)];
    while (queue.length > 0) {
      const children = this.orphansByParent.get(queue.shift()!);
      if (!children) continue;
      for (const key of [...children]) {
        const block = this.orphans.get(key)!;
        // Round 5, R1: from auxSwitchHeight on, a block that waits for a weighed block (one that is
        // not stored) joins this slot's fork only when this slot sent it. Otherwise it stays here,
        // and its own sender, or any slot that sends it again, connects it.
        if (auxEraAt(this.params, block.header.height) && !this.entry(block.header.prevId) && !this.orphanFrom.get(key)?.has(slot)) continue;
        this.dropOrphan(key);
        // An earlier block of this call can have moved the best chain. So the
        // slot's fork is settled again before each waiting block, as acceptBlock
        // settles it before its own block (finding C2 of 2026-12-21).
        const held = slot.probe as Probe | null;
        if (held) this.settle(held);
        const probe = slot.probe as Probe | null;
        const stepped = probe !== null && probe.stepped;
        const r = this.connect(block, fromHex(key), slot);
        // A step back made by a block that waited is not the caller's doing. Any
        // peer can have left that block, so it does not use up the caller's
        // free step back (review 3 of 2026-12-20).
        if (probe !== null && !stepped && slot.probe === probe) probe.stepped = false;
        // A weighed block is no entry, but blocks can wait for it all the same.
        if (r.status === 'accepted' || (r.status === 'weighed' && r.refetchFrom === undefined)) queue.push(key);
        if ((r.status === 'accepted' && r.newTip) || (r.status === 'weighed' && r.refetchFrom !== undefined)) out = r;
      }
    }
    return out;
  }

  // Makes `target` the tip: undoes the best chain down to the fork point and
  // applies the branch, all in one sqlite transaction. Callers check that the
  // target has more work, except a checkpoint, which may demand a lighter
  // branch. The rewrite limit and the alarm apply to every caller.
  private switchTo(target: Entry, reportHeight: number): AcceptResult {
    const branch: Entry[] = [];
    let fork = target;
    while (!this.onBest(fork)) {
      branch.push(fork);
      fork = this.entry(fork.header.prevId)!;
    }
    branch.reverse();
    const oldTip = this.tipEntry;
    const depth = oldTip.header.height - fork.header.height;
    // The rewrite limit counts from the highest tip the node has had, so a
    // branch with fewer but heavier blocks cannot lower the tip and then let a
    // second fork reach below the limit.
    const top = Math.max(oldTip.header.height, this.highWaterValue);
    const settledDepth = top - fork.header.height;
    const ref = { height: target.header.height, id: target.id };

    // Spec section 6 rule 3: in alarm, no reorg may undo a block at or below the disputed height.
    if (depth > 0 && this.alarmHeightValue !== null && fork.header.height < this.alarmHeightValue) {
      return this.refuse(depth, 'alarm', ref, reportHeight);
    }
    // Spec section 6 rule 1: a far fork (isFar) needs twice the replaced work.
    const replaced = oldTip.work - fork.work;
    const far = this.isFar(fork, oldTip, top);
    if (far && target.work - fork.work < 2n * replaced) {
      const pinned = branch.find((e) => {
        const pin = this.pinnedAt(e.header.height);
        return pin !== undefined && equal(pin, e.id);
      });
      if (pinned) this.raiseAlarm(`checkpoint at height ${pinned.header.height} conflicts with settled history`, pinned.header.height);
      return this.refuse(depth, 'rewrite-limit', ref, reportHeight, settledDepth);
    }

    const conflict = this.checkpointConflict(fork, branch, target);
    if (conflict) return rejected('checkpoint-conflict', conflict);

    if (fork.header.height + 1 < this.lowest) {
      this.raiseAlarm(
        `a reorg from height ${fork.header.height + 1} needs blocks this pruned node deleted (it keeps blocks from ${this.lowest}). ` +
          'Sync this node again from an archive node.',
        this.lowest,
      );
      return this.refuse(depth, 'pruned', ref, reportHeight);
    }

    // A far switch that paid twice the work resets the mark to the new tip,
    // so the node is not strict afterwards. Otherwise the mark only rises, and
    // it stays within maxReorgDepth of the new tip, as loadHighWater keeps it on
    // a restart. Below auxSwitchHeight a switch that is not far starts at most
    // maxReorgDepth below the top, so that bound never takes effect there.
    const newTipHeight = target.header.height;
    const nextHighWater = far ? newTipHeight : Math.min(Math.max(this.highWaterValue, newTipHeight), newTipHeight + this.params.maxReorgDepth);
    const bad = this.judgeAhead(fork, branch, oldTip);
    if (bad) {
      // The same end as a failed switch below, only nothing was written that has to be undone.
      this.reloadTip();
      this.markInvalid(bad.failed);
      this.endProbesOnInvalid();
      this.takeWatchNow(bad.failed.id);
      if (this.watch) {
        this.log(
          `watch-skipped block ${toHex(bad.failed.id)} at height ${bad.failed.header.height} on a side branch was refused (${bad.err.code}). ` +
            'The checker is not asked about it. It was given this branch when a block on it failed first.',
        );
      }
      return asRejection(bad.err);
    }
    const disconnected: Block[] = [];
    // The results of the blocks applied so far, for a switch that fails further up. No more than
    // the node may hold, and none for the last block, which nothing can follow here.
    const applied: Held[] = [];
    let appliedBytes = 0;
    let failed: Entry | undefined;
    this.watchEvents = this.watch ? [] : null;
    try {
      this.store.atomic(() => {
        for (let h = oldTip.header.height; h > fork.header.height; h--) disconnected.push(this.undoBest(h));
        for (const e of branch) {
          failed = e;
          const block = this.loadBlock(e.id, false)!;
          const delta = this.applyBest(block, e);
          if (e === target || appliedBytes > this.heldLimit) continue;
          const held = this.heldOf(e, block, delta);
          applied.push(held);
          appliedBytes += held.bytes;
        }
        failed = undefined;
        if (nextHighWater !== this.highWaterValue) this.store.putMeta('highWater', String(nextHighWater));
      });
    } catch (err) {
      const events = this.watchEvents;
      this.watchEvents = null;
      this.reloadTip();
      if (failed && err instanceof ConsensusError) {
        this.heldPrefix(branch);
        for (const held of applied) if (!this.hold(held)) break;
        this.markInvalid(failed);
        this.endProbesOnInvalid();
        if (events) {
          events.push({ kind: 'refuse', block: this.loadBlock(failed.id, false)!, now: this.takeWatchNow(failed.id), code: err.code });
          this.tellWatch(events, true);
        }
      }
      return asRejection(err);
    }
    const watchEvents = this.watchEvents;
    this.watchEvents = null;
    this.highWaterValue = nextHighWater;
    this.reloadTip();

    const returning: Tx[] = [];
    for (let i = disconnected.length - 1; i >= 0; i--) returning.push(...disconnected[i].txs);
    // The pool now judges every entry for the block after the new tip, so
    // entries of the wrong era for that height leave here.
    this.pool.rebuild(this.reader, returning, this.tipEntry.header.height + 1);

    if (depth > 0) {
      this.emit('reorg', {
        depth,
        oldTip: { height: oldTip.header.height, id: oldTip.id },
        newTip: { height: this.tipEntry.header.height, id: this.tipEntry.id },
      });
    }
    for (const e of branch) this.emit('block', { height: e.header.height, id: e.id });
    if (watchEvents) this.tellWatch(watchEvents, false);
    return { status: 'accepted', height: reportHeight, newTip: true, reorgDepth: depth };
  }

  // Checks the blocks of a branch in memory before switchTo writes anything (fault NN2, 2026-12-23).
  // A switch that failed at one block keeps the results of the blocks below it (hold). When a branch
  // starts with such blocks, only the others are checked here, on the ledger as it would be after the
  // held ones. A bad one is found for the cost of that block, and the best chain does not move.
  // Before this every bad block on a good branch had the whole branch applied and rolled back again.
  // It also runs when the branch has fewer blocks than it would replace, so a heavy bad block is
  // found before many light ones are undone. Any other branch takes the way of launch day.
  // It only ever finds a branch bad. A branch it finds good is applied by the transaction of
  // switchTo in full, with every check against the stored ledger, so no result kept in memory is
  // ever written to disk. Null: nothing bad found, or nothing looked at.
  // With a watch and no held block the transaction runs at once, since the watch needs its events.
  private judgeAhead(fork: Entry, branch: Entry[], oldTip: Entry): { failed: Entry; err: ConsensusError } | null {
    const known = this.heldPrefix(branch);
    if (known === branch.length) return null;
    if (known === 0 && (this.watch || oldTip.header.height - fork.header.height <= branch.length)) return null;

    // The ledger at the fork: the stored one with the undo records of the best chain's blocks above
    // the fork laid over it. The lowest block that touched an address has the value to go back to.
    const accounts = new Map<string, Account | undefined>();
    const burns = new Map<string, boolean>();
    // A key itself, the held block that stored it, or undefined for no key.
    const keys = new Map<string, Bytes | Entry | undefined>();
    for (let h = oldTip.header.height; h > fork.header.height; h--) {
      const undo = this.store.getUndo(this.store.bestId(h)!);
      // The transaction meets the same gap and stops with the message for it.
      if (!undo) return null;
      for (const a of undo.accounts) accounts.set(a.addr, a.balance === null ? undefined : { balance: BigInt(a.balance), nonce: a.nonce });
      for (const b of undo.burns) burns.set(b, false);
      for (const k of undo.keys ?? []) keys.set(k, undefined);
    }
    for (const e of branch.slice(0, known)) {
      const held = this.held.get(toHex(e.id))!;
      for (const [hex, acct] of held.accounts) accounts.set(hex, acct);
      for (const b of held.burns) burns.set(b, true);
      for (const hex of held.keys.keys()) keys.set(hex, e);
    }
    // The key places of the held blocks. A block that finds no room below cannot take them away.
    const places = new Map(branch.slice(0, known).map((e) => [e, this.held.get(toHex(e.id))!.keys]));
    const reader: StateReader = {
      getAccount: (a) => {
        const hex = toHex(a);
        return accounts.has(hex) ? accounts.get(hex) : this.store.getAccount(a);
      },
      hasBurn: (b) => burns.get(toHex(b)) ?? this.store.hasBurn(b),
      getPubKey: (a) => {
        const hex = toHex(a);
        if (!keys.has(hex)) return this.store.getPubKey(a);
        const k = keys.get(hex);
        if (k === undefined || k instanceof Uint8Array) return k;
        // All keys that block stored are read together, so it is loaded once at most.
        const txs = this.loadBlock(k.id, false)!.txs;
        for (const [other, at] of places.get(k)!) {
          const tx = txs[at];
          if (tx.type === 0) keys.set(other, tx.fromPubKey);
        }
        return keys.get(hex) as Bytes;
      },
    };

    let holding = true;
    for (const e of branch.slice(known)) {
      const block = this.loadBlock(e.id, false)!;
      let delta: StateDelta;
      try {
        delta = applyBlock(this.params, block, reader);
      } catch (err) {
        if (err instanceof ConsensusError) return { failed: e, err };
        throw err;
      }
      for (const [hex, acct] of delta.accounts) accounts.set(hex, acct);
      for (const b of delta.burns) burns.set(b, true);
      for (const [hex, key] of delta.keys) keys.set(hex, key);
      if (holding) holding = this.hold(this.heldOf(e, block, delta));
    }
    return null;
  }

  // How many blocks at the start of this branch have a held result. Marks them as used now.
  private heldPrefix(branch: Entry[]): number {
    this.heldClock++;
    let n = 0;
    for (; n < branch.length; n++) {
      const held = this.held.get(toHex(branch[n].id));
      if (!held) break;
      held.used = this.heldClock;
    }
    return n;
  }

  // Keeps the result of a side block that applied without fault. The caller holds the blocks below
  // it on the branch first, and stops at the first one that finds no room (false).
  private hold(h: Held): boolean {
    if (this.held.has(h.id)) return true;
    h.used = this.heldClock;
    this.held.set(h.id, h);
    this.heldTotal += h.bytes;
    while (this.heldTotal > this.heldLimit) {
      let out: Held | undefined;
      for (const x of this.held.values()) {
        if (!out || x.used < out.used || (x.used === out.used && x.height > out.height)) out = x;
      }
      this.held.delete(out!.id);
      this.heldTotal -= out!.bytes;
    }
    return this.held.has(h.id);
  }

  private heldOf(e: Entry, block: Block, delta: StateDelta): Held {
    const keys = new Map<string, number>();
    if (delta.keys.size > 0) {
      for (const [at, tx] of block.txs.entries()) {
        if (tx.type !== 0) continue;
        const from = toHex(txSender(tx));
        if (delta.keys.has(from) && !keys.has(from)) keys.set(from, at);
      }
    }
    const bytes = HELD_BLOCK_BYTES + (delta.accounts.size + delta.burns.length + keys.size) * HELD_ENTRY_BYTES;
    return { id: toHex(e.id), height: e.header.height, accounts: delta.accounts, burns: delta.burns, keys, bytes, used: 0 };
  }

  private refuse(depth: number, reason: string, forkTip: { height: number; id: Bytes }, reportHeight: number, settledDepth?: number): AcceptResult {
    this.emit('reorg-refused', settledDepth === undefined ? { depth, reason, forkTip } : { depth, reason, forkTip, settledDepth });
    return { status: 'accepted', height: reportHeight, newTip: false, reorgDepth: 0 };
  }

  // A branch conflicts when it holds a different block at a checkpointed
  // height, or when switching to it would drop a checkpointed block.
  private checkpointConflict(fork: Entry, branch: Entry[], target: Entry): string | undefined {
    const forkHeight = fork.header.height;
    for (const [height, pin] of this.pins()) {
      if (height <= forkHeight) continue;
      if (height <= target.header.height) {
        const e = branch[height - forkHeight - 1];
        if (!equal(e.id, pin)) return `branch block at height ${height} conflicts with a checkpoint`;
      } else {
        const best = this.store.bestId(height);
        if (best && equal(best, pin)) return `branch would drop the checkpointed block at height ${height}`;
      }
    }
    return undefined;
  }

  private markInvalid(start: Entry): void {
    const queue = [start];
    while (queue.length > 0) {
      const e = queue.shift()!;
      this.store.setStatus(e.id, STATUS_INVALID);
      e.status = STATUS_INVALID;
      for (const row of this.store.children(e.id)) {
        if (row.status === STATUS_INVALID) continue;
        queue.push(this.entry(row.id)!);
      }
    }
  }

  // A fork that holds a block this node has found invalid is given up. Another
  // caller can have stored blocks that this fork holds as weighed ones, and a
  // failed switch then marks them invalid. Without this the fork went on, and
  // when it showed its work its blocks were stored as valid under the invalid
  // one (finding C1 of 2026-12-21). A stored block has a stored parent, so the
  // stored blocks of a fork are its first ones. The status is read from the
  // store itself.
  private endProbesOnInvalid(): void {
    for (const p of [...this.probes]) {
      for (let i = 0; i < p.count; i++) {
        const row = this.store.blockRow(p.ids.subarray(i * 32, i * 32 + 32));
        if (!row) break;
        if (row.status === STATUS_INVALID) {
          this.endProbe(p);
          break;
        }
      }
    }
  }

  private applyBest(block: Block, e: Entry): StateDelta {
    const delta = applyBlock(this.params, block, this.reader);
    const undo: UndoRecord = { accounts: [], burns: delta.burns, keys: [...delta.keys.keys()], released: delta.released.toString() };
    for (const [hex, acct] of delta.accounts) {
      const addr = fromHex(hex);
      const before = this.store.getAccount(addr);
      undo.accounts.push({ addr: hex, balance: before ? before.balance.toString() : null, nonce: before ? before.nonce : 0 });
      this.store.putAccount(addr, acct);
    }
    for (const b of delta.burns) this.store.addBurn(fromHex(b));
    for (const [hex, key] of delta.keys) this.store.putPubKey(fromHex(hex), key);
    this.store.putMeta('released', (this.released() + delta.released).toString());
    this.store.putUndo(e.id, undo);

    const height = e.header.height;
    this.store.setBest(height, e.id);
    for (const tx of block.txs) {
      const id = txId(tx);
      this.store.putTx(id, height, serializeTx(tx, true));
      const from = txSender(tx);
      this.store.putHistory(from, height, id);
      if (!equal(from, tx.to)) this.store.putHistory(tx.to, height, id);
    }
    if (this.watchEvents) {
      // The ledger after this block for every address the checker's digest reads.
      const records: WatchRecord[] = [];
      for (const a of [...block.txs.flatMap((tx) => [txSender(tx), tx.to]), block.header.miner]) {
        const acct = this.store.getAccount(a);
        records.push({ address: a, balance: acct?.balance ?? 0n, nonce: acct?.nonce ?? 0, key: this.store.getPubKey(a) });
      }
      this.watchEvents.push({
        kind: 'apply',
        block,
        now: this.takeWatchNow(e.id),
        subsidy: delta.subsidy,
        fees: delta.fees,
        released: delta.released,
        burns: delta.burns.length,
        records,
      });
    }
    return delta;
  }

  private takeWatchNow(id: Bytes): number | null {
    const key = toHex(id);
    const now = this.watchNow.get(key);
    this.watchNow.delete(key);
    return now ?? null;
  }

  // Hands events to the watch. Nothing it does can reach the node.
  private tellWatch(events: WatchEvent[], rolledBack: boolean): void {
    if (!this.watch) return;
    try {
      // Round 5: blocks of a state move were loaded without the proof check. A block whose stored
      // sum no longer matches is not handed over, nor anything after it in the batch.
      const cut = events.findIndex((ev) => !this.watchProofHolds(ev.block));
      if (cut >= 0) {
        const bad = events[cut].block;
        this.log(`STORE-DAMAGED block ${toHex(blockId(bad.header))} at height ${bad.header.height}: its stored proof does not match its stored sum. The watch gets no events from it on.`);
        events = events.slice(0, cut);
        if (events.length === 0) return;
      }
      this.watch.batch(events, rolledBack);
    } catch {
      // The watch never changes what the node does.
    }
  }

  // True unless the block has a proof and a stored sum that does not match it. Never throws.
  private watchProofHolds(block: Block): boolean {
    try {
      if (block.auxpow === undefined) return true;
      const stored = this.store.blockAux(blockId(block.header));
      if (!stored || stored.auxsum === null || stored.aux === null) return true;
      return equal(auxSum(stored.header, block.auxpow), stored.auxsum);
    } catch {
      return false;
    }
  }

  private undoBest(height: number): Block {
    const id = this.store.bestId(height)!;
    const block = this.loadBlock(id, false)!;
    const undo = this.store.getUndo(id);
    if (!undo) throw new Error(`undo record missing for block ${toHex(id)} at height ${height}`);
    for (const a of undo.accounts) {
      const addr = fromHex(a.addr);
      if (a.balance === null) this.store.delAccount(addr);
      else this.store.putAccount(addr, { balance: BigInt(a.balance), nonce: a.nonce });
    }
    for (const b of undo.burns) this.store.delBurn(fromHex(b));
    for (const hex of undo.keys ?? []) this.store.delPubKey(fromHex(hex));
    this.store.putMeta('released', (this.released() - BigInt(undo.released)).toString());
    this.store.dropIndexAt(height);
    this.store.delBest(height);
    this.store.delUndo(id);
    if (this.watchEvents) this.watchEvents.push({ kind: 'undo', block, burns: undo.burns.length });
    return block;
  }

  private released(): bigint {
    return BigInt(this.store.getMeta('released') ?? '0');
  }

  // Heaviest valid block that descends from (or is) `start`.
  private heaviestDescendant(start: Entry): Entry {
    let best = start;
    const queue = [start];
    while (queue.length > 0) {
      const e = queue.shift()!;
      if (e.work > best.work) best = e;
      for (const row of this.store.children(e.id)) {
        if (row.status === STATUS_VALID) queue.push(this.entry(row.id)!);
      }
    }
    return best;
  }

  account(address: Bytes): Account {
    return this.store.getAccount(address) ?? { balance: 0n, nonce: 0 };
  }

  // True once the chain holds this address's public key, so it can send type 2.
  keyKnown(address: Bytes): boolean {
    return this.store.getPubKey(address) !== undefined;
  }

  pendingNonce(address: Bytes): number {
    return this.account(address).nonce + this.pool.pendingCount(toHex(address));
  }

  addTx(tx: Tx): TxResult {
    let id: Bytes;
    try {
      id = txId(tx);
    } catch (err) {
      if (err instanceof ConsensusError) return { status: 'rejected', code: err.code, message: err.message };
      return { status: 'rejected', code: 'bad-tx', message: String(err) };
    }
    if (this.store.getTx(id)) return { status: 'known', txid: id };
    // A relayed transaction is judged for the next block.
    const r = this.pool.add(tx, id, this.reader, this.tipEntry.header.height + 1);
    if (r.status === 'accepted') {
      // The next template ask may pick a new list (buildTemplate).
      this.poolRevision++;
      this.emit('tx', { txid: id });
    }
    return r;
  }

  // True for a transaction that waits or is on the best chain. It does not parse the stored
  // transaction, so it does not throw for a damaged row and answers true.
  hasTx(id: Bytes): boolean {
    return this.pool.get(toHex(id)) !== undefined || this.store.getTx(id) !== undefined;
  }

  // A stored transaction row. Bytes that do not read back, or that are another transaction, are
  // damage to this node's store (fault PP4, 2026-12-23): StoreDamage, logged once per id.
  private storedTx(id: Bytes, height: number, raw: Bytes): Tx {
    let why = 'its bytes are another transaction';
    try {
      const tx = parseTx(raw);
      if (equal(txId(tx), id)) return tx;
    } catch (err) {
      why = (err as Error).message;
    }
    const key = toHex(id);
    const at = Number.isSafeInteger(height) ? height : -1;
    const message = `the store of this node is damaged: transaction ${key} at height ${at} does not read back (${why})`;
    if (!this.damageLogged.has(key)) {
      this.damageLogged.add(key);
      if (this.damageLogged.size > DAMAGE_LOGGED) this.damageLogged.delete(this.damageLogged.values().next().value!);
      this.log(`STORE-DAMAGED transfer ${key}: ${message}. Restore this node's data folder or sync it again.`);
    }
    throw new StoreDamage(key, at, message);
  }

  // Throws StoreDamage when the stored row does not read back.
  tx(id: Bytes): { tx: Tx; height: number | null; confirmations: number } | undefined {
    const pending = this.pool.get(toHex(id));
    if (pending) return { tx: pending, height: null, confirmations: 0 };
    const row = this.store.getTx(id);
    if (!row) return undefined;
    return { tx: this.storedTx(id, row.height, row.raw), height: row.height, confirmations: this.tipEntry.header.height - row.height + 1 };
  }

  mempool(): Tx[] {
    return this.pool.all();
  }

  // Throws StoreDamage when one of the rows does not read back.
  history(address: Bytes, limit: number, beforeHeight?: number): { txid: Bytes; height: number; tx: Tx }[] {
    const before = beforeHeight ?? Number.MAX_SAFE_INTEGER;
    return this.store.history(address, limit, before).map((r) => ({ txid: r.txid, height: r.height, tx: this.storedTx(r.txid, r.height, r.raw) }));
  }

  buildTemplate(miner: Bytes, extra: Bytes): Template {
    const tip = this.tipEntry;
    const height = tip.header.height + 1;
    const prev = this.contextHeaders(tip);
    // Round 7 (H1, K2): the store keeps transaction lists, not callers, one per transaction root, all
    // on the current tip (reloadTip empties it). An ask picks a new list only when the pool took a
    // transaction since the last pick and the last pick is a second old (TEMPLATE_SLOW_S seconds once
    // the store is half full), and the store is below its bound. A pick equal to a held list gets
    // that list. Otherwise the ask gets the newest list. No list is dropped before the tip changes,
    // so no template handed out on the tip is lost while it is the tip. Miner address, extra and
    // timestamp are not part of what is stored.
    const now = this.clock();
    let listId = this.lastList;
    let list = listId === null ? undefined : this.templates.get(listId);
    const half = this.templates.size * 2 >= this.storeLists || this.templateBytesHeld * 2 >= this.storeBytes;
    const full = this.templates.size >= this.storeLists || this.templateBytesHeld >= this.storeBytes;
    const due = now - this.lastPick >= (half ? TEMPLATE_SLOW_S : 1);
    if (!list || (this.poolRevision !== this.lastPickRevision && due && !full)) {
      const picked = this.pool.select(this.templateBytes, this.params.maxReleasesPerBlock, height);
      const txRoot = merkleRoot(picked.map((tx) => txId(tx)));
      this.lastPick = now;
      this.lastPickRevision = this.poolRevision;
      const same = this.templateRoots.get(toHex(txRoot));
      if (same !== undefined) {
        listId = same;
        list = this.templates.get(same)!;
      } else {
        listId = randomBytes(8).toString('hex');
        list = { txs: picked, txRoot, prevId: tip.id, height };
        this.templates.set(listId, list);
        this.templateRoots.set(toHex(txRoot), listId);
        for (const tx of picked) {
          const key = toHex(txId(tx));
          if (this.templateTxs.has(key)) continue;
          this.templateTxs.add(key);
          this.templateBytesHeld += serializeTx(tx, true).length;
        }
      }
      this.lastList = listId;
    }
    const txs = list.txs;
    let fees = 0n;
    for (const tx of txs) fees += txFee(tx);
    const timestamp = Math.max(this.clock(), medianTimePast(this.params, prev) + 1);
    // Below auxSwitchHeight: version 1 and nextDifficulty, as on launch day. From it on: the
    // version of a block mined alone and the guard's difficulty for this timestamp.
    const header: BlockHeader = {
      version: auxEraAt(this.params, height) ? soloVersion(this.params) : 1,
      height,
      prevId: tip.id,
      txRoot: list.txRoot,
      timestamp,
      difficulty: requiredDifficulty(this.params, prev, height, timestamp),
      miner,
      extra,
      nonce: 0n,
    };
    // The id stays opaque for its callers: the list's id, then 4 random bytes of this ask's own.
    const templateId = listId + randomBytes(4).toString('hex');
    return {
      templateId,
      header,
      txs,
      reward: blockSubsidy(this.params, height) + fees,
      difficultyUntil: difficultyStepEnd(this.params, prev, height, timestamp),
    };
  }

  // auxpow: the proof of a merge mined block. The header then carries auxVersion(params) and
  // nonce 0 in place of the template's version and nonce.
  // Round 7 (H2): the header must build on the template: its height, its parent and its
  // transaction root (the stored list) must be the template's, and its version the one for that
  // height (auxVersion for a merge mined block). Everything else is the miner's: nonce, timestamp,
  // extra and the miner field. The difficulty follows the timestamp from S on (the guard), so it is
  // not compared here: validateHeader checks it against the timestamp before any work check, and a
  // timestamp past the template's difficultyUntil is refused there (bad-difficulty) as before. A
  // header that differs is refused before any work check, so a template id no longer lets a caller
  // hand the node blocks of another branch.
  submitTemplate(templateId: string, header: BlockHeader, auxpow?: Bytes): AcceptResult {
    const list = /^[0-9a-f]{24}$/.test(templateId) ? this.templates.get(templateId.slice(0, 16)) : undefined;
    // Lists go only when the tip changes or the node restarts, so that is the cause of a known shape.
    if (!list) return rejected('unknown-template', `template ${templateId} is not held: it was made on an earlier tip or before the node restarted, or this node never made it`);
    const version = auxpow !== undefined ? auxVersion(this.params) : auxEraAt(this.params, list.height) ? soloVersion(this.params) : 1;
    const differs: string[] = [];
    if (header.height !== list.height) differs.push('height');
    if (!equal(header.prevId, list.prevId)) differs.push('prevId');
    if (!equal(header.txRoot, list.txRoot)) differs.push('txRoot');
    if (header.version !== version) differs.push('version');
    if (differs.length > 0) return rejected('template-mismatch', `the header differs from template ${templateId} in ${differs.join(', ')}`);
    return this.acceptBlock(auxpow === undefined ? { header, txs: list.txs } : { header, auxpow, txs: list.txs });
  }

  // Node review L2: a signature is checked once per distinct message. Only the
  // key holder can make a second valid signature, so sending the same bytes
  // again costs the node a hash, not a signature check.
  // The kind is part of the key, so bytes checked as one kind never pass as the other.
  private signatureHolds(kind: 'cert' | 'checkpoint', bytes: Bytes, check: () => boolean): boolean {
    const key = createHash('sha256').update(kind).update(bytes).digest('hex');
    if (this.verified.has(key)) return true;
    if (!check()) return false;
    this.verified.add(key);
    if (this.verified.size > VERIFIED_LIMIT) this.verified.delete(this.verified.values().next().value!);
    return true;
  }

  // Signed checkpoints and certificates are closed by the settings alone, never
  // by the best block, so a node that syncs from the first block is covered too.
  addCert(cert: CheckpointKeyCert): CheckpointResult {
    if (!signedCheckpointsOpen(this.params)) return 'checkpoints-closed';
    if (!this.signatureHolds('cert', serializeCert(cert), () => verifyCert(this.params, cert, founderKeys(this.params).masterPubKey))) return 'bad-signature';
    // ML-DSA signatures are randomized, so a signer that signs the same
    // certificate again produces different bytes. Same serial, key and start
    // height with a valid master signature is the same certificate.
    const same = this.certs.get(cert.serial);
    if (same) {
      const sameContent = equal(same.checkpointPubKey, cert.checkpointPubKey) && same.validFromHeight === cert.validFromHeight;
      return sameContent ? 'known' : 'rejected';
    }
    const top = this.currentCert();
    if (top && cert.serial < top.serial) return 'rejected';

    const dropped = [...this.checkpoints.values()].filter((cp) => cp.keySerial < cert.serial && cp.height >= cert.validFromHeight);
    this.store.atomic(() => {
      this.store.putCert(cert.serial, serializeCert(cert));
      for (const cp of dropped) this.store.delCheckpoint(cp.height);
    });
    this.certs.set(cert.serial, cert);
    for (const cp of dropped) this.checkpoints.delete(cp.height);
    this.pinEpoch++;
    // Blocks the node stepped back from because of a dropped checkpoint can win again.
    if (dropped.length > 0) this.selectBest();
    return 'accepted';
  }

  addCheckpoint(cp: Checkpoint): CheckpointResult {
    if (!signedCheckpointsOpen(this.params)) return 'checkpoints-closed';
    if (!checkpointsActiveAt(this.params, cp.height)) return 'rejected';
    const cert = this.certs.get(cp.keySerial);
    if (!cert) return 'rejected';
    // Keys retired by a newer certificate sign nothing new, at any height.
    if (cp.keySerial < this.currentCert()!.serial) return 'rejected';
    if (!this.signatureHolds('checkpoint', serializeCheckpoint(cp), () => verifyCheckpoint(this.params, cp, cert))) return 'bad-signature';

    const existing = this.checkpoints.get(cp.height);
    if (existing) {
      if (equal(existing.blockId, cp.blockId)) return 'known';
      this.raiseAlarm(`two valid checkpoints at height ${cp.height}: ${toHex(existing.blockId)} and ${toHex(cp.blockId)}`, cp.height);
      return 'alarm';
    }

    this.store.putCheckpoint(cp.height, serializeCheckpoint(cp));
    this.checkpoints.set(cp.height, cp);
    this.pinEpoch++;
    this.emit('checkpoint', { height: cp.height, blockId: cp.blockId });

    const bestAt = this.store.bestId(cp.height);
    if (bestAt && equal(bestAt, cp.blockId)) return 'accepted';

    const settled = `checkpoint at height ${cp.height} conflicts with settled history`;
    const named = this.entry(cp.blockId);
    // Spec section 6 rule 2: a named block this node cannot follow (found
    // invalid, or stored at another height) raises the alarm, no step back.
    if (named && (named.status === STATUS_INVALID || named.header.height !== cp.height)) {
      const why = named.status === STATUS_INVALID ? 'a block this node found invalid' : `a block this node holds at height ${named.header.height}`;
      this.raiseAlarm(`checkpoint at height ${cp.height} names ${why}`, cp.height);
      return 'alarm';
    }
    if (named && named.status === STATUS_VALID && named.header.height === cp.height) {
      const target = this.heaviestDescendant(named);
      const r = this.switchTo(target, target.header.height);
      if (r.status === 'accepted' && r.newTip) return 'accepted';
      this.raiseAlarm(r.status === 'rejected' ? `checkpointed block at height ${cp.height} failed: ${r.message}` : settled, cp.height);
      return 'alarm';
    }
    if (bestAt) {
      const below = this.entry(this.store.bestId(cp.height - 1)!)!;
      // Step back below the named height and wait for the named block. Our own
      // blocks stay stored and valid, so they return if the checkpoint goes away.
      const r = this.switchTo(below, cp.height - 1);
      if (r.status !== 'accepted' || !r.newTip) {
        this.raiseAlarm(settled, cp.height);
        return 'alarm';
      }
    }
    return 'pending';
  }

  private raiseAlarm(reason: string, height: number): void {
    if (this.alarmReason === reason && this.alarmHeightValue === height) return;
    if (this.alarmReason === null || height < this.alarmHeightValue!) {
      this.alarmReason = reason;
      this.alarmHeightValue = height;
      this.store.putMeta('alarm', reason);
      this.store.putMeta('alarmHeight', String(height));
    }
    this.emit('alarm', { reason });
  }

  clearAlarm(): void {
    this.alarmReason = null;
    this.alarmHeightValue = null;
    this.store.delMeta('alarm');
    this.store.delMeta('alarmHeight');
    // A heavier fork refused under the alarm can win now, without waiting for another block.
    this.selectBest();
  }

  latestCheckpoint(): Checkpoint | undefined {
    let top: Checkpoint | undefined;
    for (const cp of this.checkpoints.values()) if (!top || cp.height > top.height) top = cp;
    return top;
  }

  currentCert(): CheckpointKeyCert | undefined {
    let top: CheckpointKeyCert | undefined;
    for (const c of this.certs.values()) if (!top || c.serial > top.serial) top = c;
    return top;
  }

  alarm(): string | null {
    return this.alarmReason;
  }

  // The disputed height of the current alarm, or null.
  alarmHeight(): number | null {
    return this.alarmHeightValue;
  }

  supply(): { mined: bigint; reserveRemaining: bigint; released: bigint; max: bigint } {
    return {
      mined: minedSupplyAt(this.params, this.tipEntry.header.height),
      reserveRemaining: this.account(this.reserveAddress).balance,
      released: this.released(),
      max: maxSupply(this.params),
    };
  }

  hashrateEstimate(): number {
    const tip = this.tipEntry;
    const n = Math.min(HASHRATE_WINDOW, tip.header.height);
    if (n < 1) return 0;
    let window = this.contextHeaders(tip, n + 1);
    // Round 6: a silence as long as the one after which the guard starts to cut is no part of the
    // mining power now. With at least two blocks after the last such gap, only those are read.
    // Display only: no rule reads this.
    const stall = (GUARD_GRACE_T + GUARD_STEP_T) * this.params.targetBlockTime;
    for (let i = window.length - 1; i >= 1; i--) {
      if (window[i].timestamp - window[i - 1].timestamp < stall) continue;
      if (window.length - i >= 3) window = window.slice(i);
      break;
    }
    let work = 0n;
    for (let i = 1; i < window.length; i++) work += window[i].difficulty;
    const span = tip.header.timestamp - window[0].timestamp;
    return span > 0 ? Number(work) / span : 0;
  }
}
