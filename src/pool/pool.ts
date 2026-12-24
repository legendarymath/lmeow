import { createServer as createTcpServer } from 'node:net';
import type { Server as TcpServer, Socket } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import {
  ConsensusError,
  auxEraAt,
  checkTxStateless,
  decodeAddress,
  encodeAddress,
  equal,
  founderKeys,
  fromHex,
  isValidAddress,
  parseHeader,
  parseTx,
  powHash,
  powMeetsTarget,
  serializeHeader,
  serializeTx,
  soloVersion,
  targetFromDifficulty,
  toHex,
  txId,
  blockId,
} from '../core/index.ts';
import type { BlockHeader, Params, WalletKey } from '../core/index.ts';
import type { PoolConfig } from './config.ts';
import { Ledger } from './ledger.ts';
import type { PayoutRow } from './ledger.ts';
import { NodeClient, NodeError } from './node-client.ts';
import { capShareDifficulty, retarget } from './vardiff.ts';
import { FOUND_WINDOW, foundPairs } from './found.ts';
import type { VardiffWindow } from './vardiff.ts';
import { startStatusServer } from './status.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { judgeLedgerKey } from './startguard.ts';
import { payoutFee, payoutKind, signPayout } from './payout-tx.ts';
import type { PayoutKind } from './payout-tx.ts';
import { EXTRANONCE2_SIZE, leInt, notifyParts, shareTarget, stratumDifficultyOfBlock, workOfTarget } from './stratum.ts';
import type { NotifyParts } from './stratum.ts';

// Round 10 (L4, c): the longest honest line is about 400 bytes (a submit with a 32 character worker
// and a version mask, or a rental's mining.configure). A longer line closes the connection before
// any parse.
const MAX_LINE = 1024;
// Jobs each connection keeps, with the difficulty it was sent at. Only that
// connection's own messages and new templates add to its list.
const JOBS_PER_CONN = 64;
const TEMPLATE_MAX_AGE_MS = 30_000;
const HASHRATE_WINDOW_S = 600;
const NTIME_AHEAD_S = 60;
// From the switch height on a job's difficulty holds only for ntime below its difficultyUntil.
// The pool asks the node again on every poll from BORDER_LEAD_S before that border, since the
// node's clock may run ahead of the pool's. A template still stamped below the border leaves the
// jobs alone. After BORDER_RETRY_S past the border the pool stops asking early and waits for the
// usual refresh, so a node whose clock is far behind is not asked every poll.
const BORDER_LEAD_S = 5;
const BORDER_RETRY_S = 30;
// Accepted shares remembered per job, to refuse duplicates. A job that is full answers "job not found".
const MAX_SEEN_PER_JOB = 50_000;
// A connection waiting this much unsent output does not read, so it is closed.
const MAX_UNSENT_BYTES = 1 << 20;
const MAX_USERS_PER_CONN = 8;

// Limits against cheap floods. The pool aims at one share per 10 s per
// connection, so no honest miner comes near them. Many renters can share one
// rental proxy address, so the address limit is high and a refusal lasts one minute.
export interface PoolLimits {
  submitBurst: number;
  submitPerSecond: number;
  ipInvalidLimit: number;
  ipWindowMs: number;
  banMs: number;
  // Round 9 (F6): every line takes one of these, whatever its method, also a line that does not parse.
  lineBurst: number;
  linePerSecond: number;
  // Round 9: a connection that has not authorized within this is closed.
  authorizeMs: number;
  // Round 10 (note 1): unsent bytes over all miner connections. Past it the connection with the most
  // unsent bytes is closed and counted against its address, until the pool is under the bound.
  unsentTotalBytes: number;
  // Round 9: an authorized connection that sends no line for this long is closed.
  idleMs: number;
}
export const DEFAULT_LIMITS: PoolLimits = {
  submitBurst: 100,
  submitPerSecond: 50,
  // Round 10b (L4): 1,500 at once. A fast rig at a cut block with 1,200 shares in flight (the
  // attacker's CHECK C12) needs about 1,250, so this leaves a fifth of margin. A flood is closed
  // after at most 1,500 lines plus the refill.
  lineBurst: 1500,
  linePerSecond: 120,
  authorizeMs: 30_000,
  unsentTotalBytes: 256 * 1024 * 1024,
  idleMs: 60 * 60_000,
  ipInvalidLimit: 1000,
  ipWindowMs: 60_000,
  banMs: 60_000,
};

// Text of an outside value for a log line. String() of an object can throw (a toString that is
// not a function), so only strings and numbers are shown.
export function safeText(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : `(${typeof v})`;
}

// The work a share is credited with, or null for a low share. A share is judged and credited at
// the difficulty its job went out with, as on launch day, so a job's threshold never moves after
// the job is sent. A hash that meets the block target is never refused, whatever rounding did to
// the share target, and is credited at the job's difficulty too.
export function shareWork(hash: bigint, jobDifficulty: number, solution: boolean): bigint | null {
  const target = shareTarget(jobDifficulty);
  return hash <= target || solution ? workOfTarget(target) : null;
}

export interface Template {
  seq: number;
  templateId: string;
  header: BlockHeader;
  height: number;
  difficulty: bigint;
  reward: bigint;
  prevIdHex: string;
  fetchedAt: number;
  // The first ntime at which this template's difficulty is no longer the required one. Null
  // below the switch height, and for a node from before the guard that does not send it.
  difficultyUntil: number | null;
}

interface Job {
  jobId: string;
  tpl: Template;
  jobBytes: Uint8Array;
  parts: NotifyParts;
}

interface User {
  address: string;
  worker: string;
}

interface SentJob {
  job: Job;
  difficulty: number;
  seen: Set<string>;
}

interface Conn {
  id: number;
  socket: Socket;
  ip: string;
  buf: string;
  extranonce1: Uint8Array;
  subscribed: boolean;
  users: Map<string, User>;
  address: string | null;
  worker: string;
  difficulty: number;
  window: VardiffWindow;
  jobs: Map<string, SentJob>;
  suggested: boolean;
  submitTokens: number;
  lineTokens: number;
  lineAt: number;
  // The unsent bytes last seen on this socket, counted in the pool's total.
  unsentSeen: number;
  connectedAt: number;
  lastLineAt: number;
  submitAt: number;
  invalidStreak: number;
  // Set once the connection got its first set_difficulty and job.
  started: boolean;
  accepted: number;
  rejected: number;
}

interface IpRecord {
  since: number;
  invalid: number;
}

// Stratum error codes, spec section 9.
type StratumError = [number, string, null];
const err = (code: number, msg: string): StratumError => [code, msg, null];

export interface PoolOptions {
  now?: () => number;
  log?: (line: string) => void;
  // For tests only. A running pool uses DEFAULT_LIMITS.
  limits?: Partial<PoolLimits>;
}

export function formatLmeow(paws: bigint): string {
  const neg = paws < 0n;
  const a = neg ? -paws : paws;
  const frac = (a % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${a / 100_000_000n}${frac ? '.' + frac : ''}`;
}

// A missing field is a node from before the guard and means the same as null. A value that is not
// a whole number of seconds above the template's own stamp is unusable: the border is then unknown
// and treated as null, so block solutions go to the node and the node judges them.
export function readDifficultyUntil(v: unknown, stamp: number): { until: number | null; unusable: boolean } {
  if (v === undefined || v === null) return { until: null, unusable: false };
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > stamp) return { until: v, unusable: false };
  return { until: null, unusable: true };
}

const UNUSABLE_LOG_MS = 60_000;

// The version a block mined alone must carry at this height, by the pool's own params: 1 below
// the switch height, soloVersion from it on, and always 1 while no switch height is set. A
// template with any other version comes from a node that runs another rule than this pool.
export function expectedVersion(params: Params, height: number): number {
  return auxEraAt(params, height) ? soloVersion(params) : 1;
}

const hexVersion = (v: number) => '0x' + (v >>> 0).toString(16).padStart(8, '0').toUpperCase();

// True when the last line was logged less than a minute ago. A clock that went back counts as a minute gone.
// Node refusals that mean the work itself is dead: the template is not known, or its bytes do not
// fit the template. Any later solution on that job is refused the same way.
// Round 10c (L5): waits before each try of one block submit, 7.6 s in all plus the answer times
// (each request has the client's 10 s limit), so at most 6 tries and at most about 68 s.
export const SUBMIT_WAITS_MS = [0, 100, 250, 500, 1250, 5500];
export const DEAD_WORK_CODES = new Set(['unknown-template', 'template-mismatch', 'bad-template', 'stale']);
// The node's codes for a block that is bad in itself (ConsensusError in src/core and src/node).
export function badBlockCode(code: unknown): boolean {
  const c = String(code);
  if (DEAD_WORK_CODES.has(c)) return false;
  return c.startsWith('bad-') || c === 'late-legacy-block' || c === 'trailing-bytes' || c === 'wrong-network';
}

// The answer to a good share the ledger could not take. Not the miner's fault, so it is never counted.
const BOOKS_DOWN: StratumError = [20, 'the pool cannot write its books right now, this share was not counted', null];
// How long a node poll may hold the next one back. A slow answer is still used when it lands.
const POLL_PATIENCE_MS = 1000;
// A close for the line rate or for unread output counts as this many bad messages of its address.
const FLOOD_WEIGHT = 50;
// Payouts signed and written in one go, and how long signing may hold the thread before it lets work through.
const PAYOUTS_PER_ROUND = 200;
const SIGN_SLICE_MS = 10;
// After a failed read of the node the waiting payouts are offered again, at most this often.
const OFFER_AGAIN_MS = 30_000;
// How many templates the pool asks for because of one block the node lost the template of.
const RESCUE_ASKS = 5;
// The node picks a new list of transfers at most once a second.
const RESCUE_ASK_MS = 2_000;
// A payout the node does not take in this many passes in a row is a must act.
const STUCK_PASSES = 3;

// The recipients no block may ever pay, by core's own refusal code (src/core/state.ts, checkTxShape).
// Only a refusal that rests on the recipient alone belongs here. Any other failure of stored bytes means
// the ledger's copy is damaged, and good bytes of the same payout may still be out there.
export const NEVER_PAID_CODES: ReadonlySet<string> = new Set(['to-reserve']);
const NEVER_VALID = 'never-valid:';

const breathe = () => new Promise<void>((r) => setImmediate(r));

// Round 10 (L4, b): the answer echoes the request's id only when it is a safe whole number or a
// string of at most 64 characters. Anything else is answered with id null, so nothing the pool
// writes is sized by the miner.
export function safeId(id: unknown): number | string | null {
  if (typeof id === 'number' && Number.isSafeInteger(id)) return id;
  if (typeof id === 'string' && id.length <= 64) return id;
  return null;
}

export const PRUNING_NODE = 'The node prunes old blocks, or does not say that it keeps them all. The pool needs a node that keeps every block: start the node without pruning. Nothing was started.';

function loggedRecently(at: number | null, now: number): boolean {
  return at !== null && now - at >= 0 && now - at < UNUSABLE_LOG_MS;
}

export class Pool {
  readonly cfg: PoolConfig;
  readonly node: NodeClient;
  readonly key: WalletKey;
  readonly address: string;
  ledger!: Ledger;
  private tcp!: TcpServer;
  private http!: HttpServer;
  private now: () => number;
  private log: (line: string) => void;
  private conns = new Map<number, Conn>();
  private perIp = new Map<string, number>();
  private banned = new Map<string, number>();
  private ipInvalid = new Map<string, IpRecord>();
  private limits: PoolLimits;
  // The newest job made, handed to a connection that starts work.
  private lastJob: Job | null = null;
  private connSeq = 0;
  private jobSeq = 0;
  private tplSeq = 0;
  private extranonceBase = randomBytes(4).readUInt32BE(0);
  // Round 9 (F2): for a sent payout the node does not show while its nonce is used, the tip it was first seen so.
  private goneSince = new Map<string, { height: number; id: string }>();
  // Round 9 (F2): when the pruned must act line was last logged, per payout.
  private prunedLoggedAt = new Map<string, number>();
  // Round 9 (F7): payouts a reorg took out of the blocks, until they are settled again.
  private backInMempool = new Set<string>();
  private instance = randomBytes(8);
  private timers: NodeJS.Timeout[] = [];
  private polling: Promise<void> | null = null;
  private nodeOkAt = 0;
  private fetches = new Set<Promise<unknown>>();
  private settleChain: Promise<void> = Promise.resolve();
  private settleQueued: Promise<void> | null = null;
  private nodeFailedRead = false;
  private startedAt = 0;
  // Last value the node reported, for the status page only. Payouts ask the node each round.
  private keyKnown = false;
  // Further solutions for a height the pool already won would only be siblings
  // that orphan each other, so they count as shares and are not sent.
  private solvedHeight = -1;
  // Block submissions with the refresh and settle after them, so stop() can wait for them.
  private blockSends = new Set<Promise<void>>();
  // While the node's value is unusable, and when each of the two lines about it was last logged.
  private untilBad = false;
  private loudLoggedAt: number | null = null;
  private againLoggedAt: number | null = null;
  // While the node's templates carry another version than this pool's rule gives: no work, no payouts.
  private ruleBad = false;
  private ruleLoggedAt: number | null = null;
  private ruleOkLoggedAt: number | null = null;
  // Set while the ledger does not match the node's best chain: no payout is signed or sent.
  private ledgerFault: string | null = null;
  private ledgerLoggedAt: number | null = null;
  private ledgerOkLoggedAt: number | null = null;
  private settledProbed = false;
  // Every node refuses a transfer to the reserve for good. It is the only recipient core refuses.
  private reserve: Uint8Array;
  private heldLogged = new Set<string>();
  // Set by a ledger check that matched: the first nonce that needs the operator's fill.ts. Nothing at
  // that nonce or above it is sent.
  private stopAt: { nonce: number; line: string } | null = null;
  // The rows whose stored bytes were checked in this run, by txid, with the bytes that were checked.
  private bytesChecked = new Map<string, string>();
  // Passes in a row in which the node did not take a payout, by txid.
  private notTaken = new Map<string, number>();
  private stuckLoggedAt: number | null = null;
  // Set when a pass delivered a payout, so the job is refreshed once after it.
  private delivered = false;
  // Template fetches: the newest started, the newest landed, and the fetch from which on clean jobs are due.
  private fetchSeq = 0;
  private fetchLanded = 0;
  private renewFrom: number | null = null;
  // Set after a failed read of the node, until the waiting payouts were offered again.
  private offerDue = false;
  private offeredAt: number | null = null;
  // Blocks whose ledger row could not be written (a full disk). Kept here and written when it works again.
  private unsaved = new Map<string, { height: number; reward: bigint; lastShare: number; foundAt: number; windowWork: bigint; status: 'submitted' | 'pending' }>();
  private bookLoggedAt: number | null = null;
  // A second solution for a height whose first one is still on its way to the node.
  private spare: { job: Job; header: BlockHeader; shareId: number; user: User } | null = null;
  // A solved block the node answered unknown-template to (it restarted). The header names the tip and
  // the list of transfers, not the template, so the block is still good. It goes out once more under a
  // new template that fits it (rescue). asks counts the templates asked for because of it (pollOnce).
  // unknown: earlier tries had no answer, so the block may be at the node already.
  private homeless: { job: Job; header: BlockHeader; shareId: number; user: User; asks: number; unknown: boolean } | null = null;
  tpl: Template | null = null;

  constructor(cfg: PoolConfig, opts: PoolOptions = {}) {
    this.cfg = cfg;
    this.node = new NodeClient(cfg.nodeUrl);
    // Round 9 (L1, b): a read of the node that failed may be a restart, after which the node holds none
    // of its templates. The next good poll fetches a new one and sends clean jobs, even on the same tip.
    this.node.onFailedRead = () => {
      this.nodeFailedRead = true;
    };
    this.key = cfg.key;
    this.address = encodeAddress(cfg.params, this.key.address);
    this.reserve = founderKeys(cfg.params).reserveAddress;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((line) => console.log(`${new Date().toISOString()} ${line}`));
    this.limits = { ...DEFAULT_LIMITS, ...opts.limits };
  }

  // Round 9 (F9): true when the node says it keeps every block (pruned: false), as the bridge asks.
  private async nodeKeepsAll(): Promise<boolean> {
    return (await this.node.status()).pruned === false;
  }

  // Check mode (round 9): the ledger check on a ledger opened from a copy, writing nothing.
  // Round 10: also the notes, money a real start moves that the old pool never moved.
  async checkLedgerOnly(ledger: Ledger): Promise<{ ok: boolean; fault: string | null; faults: string[]; credited: string[]; creditTotal: bigint; paid: string[]; stopped: string | null }> {
    this.ledger = ledger;
    this.notes = [];
    try {
      const ok = await this.ledgerMatches(false, true);
      const paid = this.notes;
      // Rows the old pool marked orphaned whose block is on the best chain after all: settleOnce
      // credits them once the node calls them settled, under the window the row was written with.
      const credited: string[] = [];
      let creditTotal = 0n;
      for (const b of ledger.openBlocks()) {
        if (b.status !== 'orphaned') continue;
        if ((await this.node.blockIdAt(b.height)) !== b.block_id) continue;
        creditTotal += BigInt(b.reward);
        credited.push(`block ${b.height} ${b.block_id.slice(0, 16)} of ${formatLmeow(BigInt(b.reward))} LMEOW is marked orphaned but is on the best chain: it will be credited at the first start, once the node calls it settled`);
      }
      return { ok, fault: this.ledgerFault, faults: this.ledgerFault === null ? [] : this.ledgerFault.split('; '), credited, creditTotal, paid, stopped: this.stopAt?.line ?? null };
    } finally {
      this.notes = null;
    }
  }

  // Check mode collects these. A running pool logs the same facts when it acts on them.
  private notes: string[] | null = null;
  private note(line: string): void {
    this.notes?.push(line);
  }

  // For the repair tools resign.ts, resend.ts and fill.ts: the ledger only, with no ports, timers or
  // work. It never makes a ledger, since an empty one would let a key with a history start on it, and
  // it refuses a ledger of another key.
  openLedgerOnly(): void {
    if (this.ledger) return;
    const file = join(this.cfg.dataDir, 'pool.sqlite');
    if (!existsSync(file)) throw new Error(`there is no ledger at ${file}. Point dataDir at the folder with the ledger. Nothing was made`);
    const ledger = new Ledger(this.cfg.dataDir);
    const k = judgeLedgerKey(this.cfg.params, this.address, ledger.recentPayouts(1_000_000));
    if (!k.ok) {
      ledger.close();
      throw new Error(k.line);
    }
    this.ledger = ledger;
  }

  get minerPort(): number {
    const a = this.tcp.address();
    return typeof a === 'object' && a ? a.port : 0;
  }

  // Must act states, for tests and the operator's own tools. The status page stays as on launch day.
  get pausedForNodeRule(): boolean {
    return this.ruleBad;
  }

  get ledgerMismatch(): string | null {
    return this.ledgerFault;
  }

  get statusPort(): number {
    const a = this.http.address();
    return typeof a === 'object' && a ? a.port : 0;
  }

  async start(): Promise<void> {
    // Round 9 (F9): every answer about money rests on whether a transaction is on the chain, and a
    // pruning node cannot say. The pool needs a node that keeps every block, as the bridge does.
    // Asked before the ledger is opened, so a refused start writes nothing.
    if (!(await this.nodeKeepsAll())) throw new Error(PRUNING_NODE);
    this.ledger ??= new Ledger(this.cfg.dataDir);
    this.startedAt = this.now();
    await this.refreshTemplate();
    if (!this.ruleBad) {
      try {
        if ((await this.ledgerMatches()) && this.stopAt !== null) this.sayStuck(this.stopAt.line);
      } catch (e) {
        this.log(`ledger check at start failed, it runs again before every payout round: ${(e as Error).message}`);
      }
    }

    this.tcp = createTcpServer((s) => this.onConnection(s));
    this.tcp.maxConnections = 10_000;
    await new Promise<void>((res, rej) => {
      this.tcp.once('error', rej);
      this.tcp.listen(this.cfg.minerPort, this.cfg.bindHost, () => {
        this.tcp.off('error', rej);
        // Round 9 (F1 sweep): an 'error' on the listening server with no listener would stop the process.
        this.tcp.on('error', (e) => this.log(`stratum server error: ${e.message}`));
        res();
      });
    });
    this.http = await startStatusServer(this, this.cfg.bindHost, this.cfg.statusPort, (l) => this.log(l));

    this.timers.push(setInterval(() => void this.poll().catch((e) => this.log(`node poll failed: ${(e as Error).message}`)), this.cfg.pollMs));
    this.timers.push(setInterval(() => {
      this.vardiffTick();
      this.sweep();
      this.saveBlocks();
    }, 5000));
    this.log(`pool ${this.address} on ${this.cfg.params.name}, stratum+tcp://${this.cfg.bindHost}:${this.minerPort}, status http://${this.cfg.bindHost}:${this.statusPort}/`);
  }

  // Round 10c: set by stop, so a block submit that is trying again ends after its current try, or after one more when it was waiting.
  private closing = false;

  async stop(): Promise<void> {
    this.closing = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const c of this.conns.values()) c.socket.destroy();
    // A block answered while stopping still writes the ledger and settles, so that comes first.
    await Promise.allSettled([...this.blockSends]);
    this.noRescue('the pool stops');
    await Promise.allSettled([this.polling, ...this.fetches]);
    await Promise.allSettled([this.settleChain, ...this.fetches]);
    this.saveBlocks();
    await new Promise<void>((res) => this.tcp.close(() => res()));
    this.http.closeAllConnections();
    await new Promise<void>((res) => this.http.close(() => res()));
    this.ledger.close();
  }

  // Template fetches run side by side, so one slow answer never holds back work on a new tip. They are
  // numbered in call order. An answer that lands after the answer of a later call is dropped, so a
  // fetch started after a block is accepted always wins.
  refreshTemplate(border = false, renew = false): Promise<boolean> {
    const n = ++this.fetchSeq;
    // The next answer of this call or a later one goes out as clean jobs, also when this call fails.
    if (renew) this.renewFrom = n;
    const next = this.fetchTemplate(border, n);
    const held = next.catch(() => false).finally(() => this.fetches.delete(held));
    this.fetches.add(held);
    return next;
  }

  // renew (round 9, L1): the old template is dead at the node. The new one goes out as clean jobs to
  // every miner even when the tip and the bytes are the same.
  private async fetchTemplate(border: boolean, n: number): Promise<boolean> {
    const t = await this.node.template(this.address);
    if (n < this.fetchLanded || this.closing) return false;
    // Round 9 (F1 sweep): a template the timers and share checks could later throw on is refused here.
    if (t === null || typeof t !== 'object' || typeof t.templateId !== 'string' || typeof t.headerHex !== 'string' || !Number.isSafeInteger(t.height)) {
      throw new Error('node sent a template that is not understood');
    }
    if (!/^[0-9]+$/.test(String(t.difficulty)) || BigInt(String(t.difficulty)) < 1n || !/^[0-9]+$/.test(String(t.reward))) {
      throw new Error('node sent a template with a difficulty or reward that is not a whole number, difficulty at least 1');
    }
    const header = parseHeader(fromHex(t.headerHex));
    this.fetchLanded = n;
    if (!this.versionFits(header)) return false;
    const renew = this.renewFrom !== null && n >= this.renewFrom;
    const read = readDifficultyUntil(t.difficultyUntil, header.timestamp);
    this.noteDifficultyUntil(t.difficultyUntil, read.unusable, t.height, header.timestamp);
    const difficultyUntil = read.until;
    const prevIdHex = toHex(header.prevId);
    const old = this.tpl;
    const tipChanged = !old || old.prevIdHex !== prevIdHex;
    if (border && !renew && !tipChanged && old!.difficultyUntil !== null && header.timestamp < old!.difficultyUntil) return false;
    const sameWork = !renew && !tipChanged && toHex(serializeHeader(this.tpl!.header)) === t.headerHex && this.tpl!.templateId === t.templateId;
    if (sameWork) {
      this.tpl!.fetchedAt = this.now();
      return false;
    }
    if (renew) this.renewFrom = null;
    this.tpl = {
      seq: ++this.tplSeq,
      templateId: t.templateId,
      header,
      height: t.height,
      difficulty: BigInt(t.difficulty),
      reward: BigInt(t.reward),
      prevIdHex,
      fetchedAt: this.now(),
      difficultyUntil,
    };
    if (this.solvedHeight >= t.height) this.solvedHeight = t.height - 1;
    // The same tip at another difficulty: the clock passed the old job's border. Miners
    // should drop that job, because its shares from the border on are never blocks.
    const crossed = !tipChanged && old!.difficultyUntil !== null && old!.difficulty !== this.tpl.difficulty;
    const job = this.makeJob();
    for (const c of this.conns.values()) {
      if (!this.working(c)) continue;
      // A connection that joined while the pool had no work gets its first difficulty and job now.
      if (!c.started) {
        this.startWork(c);
        continue;
      }
      // A new block difficulty can fall below a connection's share difficulty, at a border or on a new tip.
      // A share difficulty lowered by the fit comes with clean jobs, so a machine drops the old job.
      const lowered = this.fitShareDifficulty(c);
      this.sendNotify(c, job, tipChanged || crossed || lowered || renew);
    }
    // After the new jobs went out, so miners never wait for it.
    this.rescue();
    if (renew && !tipChanged) this.log(`new job for height ${t.height} on the same tip, the node's last template is gone, pushed to ${this.onlineCount()} miners`);
    if (crossed) this.log(`new job for height ${t.height} at the difficulty border, network difficulty ${t.difficulty}, pushed to ${this.onlineCount()} miners`);
    if (tipChanged) this.log(`new job for height ${t.height}, network difficulty ${t.difficulty}, pushed to ${this.onlineCount()} miners`);
    return tipChanged;
  }

  // One poll at a time, but a poll that waits for a slow answer holds the next one back for
  // POLL_PATIENCE_MS only. Its answer is still used when it lands (refreshTemplate orders them).
  poll(): Promise<void> {
    if (!this.polling) {
      const free = () => {
        if (this.polling === run) this.polling = null;
      };
      const run: Promise<void> = this.pollOnce().finally(() => {
        clearTimeout(patience);
        free();
      });
      const patience = setTimeout(free, POLL_PATIENCE_MS);
      patience.unref();
      this.polling = run;
      this.fetches.add(run);
      void run.catch(() => {}).finally(() => this.fetches.delete(run));
    }
    return this.polling;
  }

  // Two polls side by side, or a poll and the refresh after a block of the pool, share a young fetch
  // for the same tip. So miners get one job for it, and that job is the clean one.
  private tipFetch: { tip: string; at: number; done: Promise<boolean> } | null = null;

  private fetchForTip(tip: string): Promise<boolean> {
    const f = this.tipFetch;
    if (f !== null && f.tip === tip && performance.now() - f.at < POLL_PATIENCE_MS) return f.done;
    const done = this.refreshTemplate();
    const mine = { tip, at: performance.now(), done };
    this.tipFetch = mine;
    void done.catch(() => {}).finally(() => {
      if (this.tipFetch === mine) this.tipFetch = null;
    });
    return done;
  }

  private async pollOnce(): Promise<void> {
    const failedBefore = this.nodeFailedRead;
    const st = await this.node.status();
    this.nodeOkAt = this.now();
    const stale = !this.tpl || st.tipId !== this.tpl.prevIdHex;
    if (failedBefore) this.offerDue = true;
    if (failedBefore && this.tpl) {
      // A read failed since the last good poll: the node may have restarted and dropped its templates.
      this.nodeFailedRead = false;
      await this.refreshTemplate(false, true);
    } else if (stale || this.now() - this.tpl!.fetchedAt > TEMPLATE_MAX_AGE_MS) await this.fetchForTip(st.tipId);
    else if (this.nearBorder()) await this.refreshTemplate(true);
    else if (this.homeless !== null && this.now() - this.tpl!.fetchedAt >= RESCUE_ASK_MS) {
      const w = this.homeless;
      if (w.asks++ < RESCUE_ASKS) await this.refreshTemplate();
      else this.noRescue(`no template of the node has its transfers, ${RESCUE_ASKS} were asked for`);
    }
    // A restarted node has an empty waiting list, so the waiting payouts are offered again now and not
    // at the next block. At most every OFFER_AGAIN_MS, since a node that fails one kind of read for
    // long would else start a pass on every poll. The mark stays until the pass is started.
    const now = this.now();
    const offer = this.offerDue && (this.offeredAt === null || now < this.offeredAt || now - this.offeredAt >= OFFER_AGAIN_MS);
    if (offer) {
      this.offerDue = false;
      this.offeredAt = now;
    }
    // Round 9 (F13): work for miners never waits for bookkeeping. The settle pass runs beside
    // the polling, one at a time, with its own catch (settle), so the next tick sees new tips.
    if ((stale || offer) && !this.closing) void this.settle();
  }

  // One loud line while a node sends an unusable difficultyUntil, and one when it is good again.
  // Each of the two lines comes at most once a minute, however often the node alternates.
  private noteDifficultyUntil(v: unknown, unusable: boolean, height: number, stamp: number): void {
    if (unusable) {
      const now = this.now();
      this.untilBad = true;
      // A clock that went back counts as a minute gone.
      if (this.loudLoggedAt !== null && now - this.loudLoggedAt >= 0 && now - this.loudLoggedAt < UNUSABLE_LOG_MS) return;
      this.loudLoggedAt = now;
      const shown = (JSON.stringify(v) ?? String(v)).slice(0, 40);
      this.log(`NODE SENT AN UNUSABLE difficultyUntil ${shown} for height ${height}, template stamped ${stamp}. The difficulty border is unknown, so every block solution goes to the node and the node judges it`);
    } else if (this.untilBad) {
      this.untilBad = false;
      const now = this.now();
      if (this.againLoggedAt !== null && now - this.againLoggedAt >= 0 && now - this.againLoggedAt < UNUSABLE_LOG_MS) return;
      this.againLoggedAt = now;
      this.log('node sends a usable difficultyUntil again');
    }
  }

  // A template whose version is not the one this pool's rule gives at its height drops the pool's
  // work: miners get no new job and their shares are answered as stale, so nothing is mined on a
  // chain the pool does not follow. The pool keeps polling and goes back to work by itself.
  private versionFits(header: BlockHeader): boolean {
    const want = expectedVersion(this.cfg.params, header.height);
    const now = this.now();
    if (header.version !== want) {
      this.ruleBad = true;
      this.noRescue('the templates of the node carry another block version');
      this.tpl = null;
      this.lastJob = null;
      if (loggedRecently(this.ruleLoggedAt, now)) return false;
      this.ruleLoggedAt = now;
      const s = this.cfg.params.auxSwitchHeight;
      this.log(
        `MUST ACT: the node sent a template for height ${header.height} with block version ${hexVersion(header.version)}, ` +
          `this pool expects ${hexVersion(want)} there (switch height ${s ?? 'not set'}). The node runs another rule than this pool. ` +
          'No work is handed out and no payout is made until its templates fit. Update the node to the release of this pool',
      );
      return false;
    }
    if (this.ruleBad) {
      this.ruleBad = false;
      if (!loggedRecently(this.ruleOkLoggedAt, now)) {
        this.ruleOkLoggedAt = now;
        this.log(`node templates fit this pool's rule again at height ${header.height}, back to work`);
      }
    }
    return true;
  }

  // Checks the ledger against the node's best chain. Rows not yet final are checked one by one:
  // every credited block must be the node's block at its height, every confirmed payout must be
  // in a block of the node, and the payouts still waiting must start at the node's next nonce
  // with no gap. A row the node calls settled is final and not looked at one by one again. That is
  // not a promise that it can never go: a branch with twice the work, a step back under a signed
  // checkpoint, or from S on a heavier run across cheap fast blocks can still replace it. So final
  // rows are checked through the highest of them on every pass, since a block id fixes every block
  // below it, and a final row that went stops payouts. False, with one must act line a minute,
  // while anything does not match.
  // readOnly (check mode): judges only, writes nothing, not even the bookkeeping of a clean pass.
  private async ledgerMatches(again = false, readOnly = false): Promise<boolean> {
    const faults: string[] = [];
    const st = await this.node.status();
    const tip = st.height;
    if (st.pruned !== false) faults.push('the node prunes old blocks or does not say that it keeps them all, so it cannot show whether a payout is on the chain. Point the pool at a node that keeps every block');
    // Once per run, at the first check, which is at start: does the node serve settled at all.
    if (!this.settledProbed) {
      const top = await this.node.blockAt(tip);
      this.settledProbed = true;
      if (top && typeof top.settled !== 'boolean') {
        this.log(`the node does not serve the settled field, so the pool takes a block or payout as settled once it is more than ${this.cfg.params.maxReorgDepth} blocks deep. Update the node`);
      }
    }
    const anchor = this.ledger.finalAnchor();
    let all = false;
    let gone: { height: number; old: string; now: string | null } | null = null;
    if (anchor) {
      const id = await this.node.blockIdAt(anchor.height);
      if (id !== anchor.chain_id) {
        // Round 9 (F8): a gone anchor is a reason to look at every row, not a fault by itself.
        // The line, if any, names each row that does not match.
        gone = { height: anchor.height, old: anchor.chain_id, now: id };
        all = true;
      }
    }
    // Round 9 (F10): read only unless the whole pass matches. What the pass would write is kept
    // here and done only when no row is a hard mismatch.
    const books: (() => void)[] = [];
    for (const b of this.ledger.creditedBlocksToCheck(all)) {
      const info = await this.node.blockAt(b.height);
      const id = info?.id ?? null;
      if (id !== b.block_id) {
        faults.push(`block ${b.height} ${b.block_id.slice(0, 16)} is credited, the node has ${id === null ? `no block there (tip ${tip})` : id.slice(0, 16)}`);
      } else if (!all && this.settledOf(info!, tip - b.height + 1)) books.push(() => this.ledger.markFinal('block', b.block_id, b.height, b.block_id));
    }
    const acct = await this.node.account(this.address);
    const reopen: PayoutRow[] = [];
    for (const p of this.ledger.confirmedPayoutsToCheck(all)) {
      const t = await this.node.txLookup(p.txid);
      if (t.state === 'found' && t.height !== null) {
        if (!all && this.settledOf(t, t.confirmations)) {
          const id = await this.node.blockIdAt(t.height);
          if (id !== null) books.push(() => this.ledger.markFinal('payout', p.txid, t.height, id));
        }
        continue;
      }
      // A pruning node keeps no old transactions. Its nonce shows the payout's nonce is spent.
      if (t.state === 'pruned' && acct.nonce > p.nonce) {
        if (!all) books.push(() => this.ledger.markFinal('payout', p.txid, null, null));
        continue;
      }
      if (t.state === 'found') {
        // Round 9 (F7, F10): the node itself holds it in its mempool, the reorg case. Not a must act.
        // When the whole pass matches the row turns open again, and the same bytes stay owed.
        reopen.push(p);
        continue;
      }
      // Round 9 (F10): a confirmed payout the node does not know at all is a hard mismatch.
      const amount = formatLmeow(BigInt(p.amount) - BigInt(p.fee));
      faults.push(
        t.state === 'pruned'
          ? `payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} of ${amount} LMEOW is marked confirmed, the node pruned it and its next nonce is ${acct.nonce}`
          : `payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} of ${amount} LMEOW is marked confirmed, the node does not know it`,
      );
    }
    // Round 10 (L2): one nonce is one debt, for rows the launch day pool wrote too. A failed row frees
    // its amount only with proof that another transfer of the pool holds its nonce. A failed row with
    // no proof is judged here. Its own transfer in a block: it was paid, the row turns sent and the
    // normal settled rule confirms it. Another row of the pool at that nonce in a settled block: the
    // row is truly failed and gets that proof. Anything else is an unknown, and an unknown is a fault.
    const revive: PayoutRow[] = [];
    // Round 10b: a failed row whose nonce the best chain has not used yet was never mined. Its stored
    // bytes go out again (one nonce is spent once, so that is always safe). The send pass then marks it
    // sent, or failed with the proof wrong-era when its era is settled. Launch day wrote such rows
    // for a wrong-era refusal.
    const resend: PayoutRow[] = [];
    const unmined: PayoutRow[] = [];
    const prove: { p: PayoutRow; proof: string }[] = [];
    for (const p of this.ledger.failedWithoutProof()) {
      const amount = formatLmeow(BigInt(p.amount) - BigInt(p.fee));
      const t = await this.node.txLookup(p.txid);
      if (t.state === 'found') {
        revive.push(p);
        this.note(`failed payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} of ${amount} LMEOW is ${t.height === null ? "in the node's mempool" : `in block ${t.height}`}: it will be marked paid (sent, then confirmed once settled), and is not paid again`);
        continue;
      }
      let by: PayoutRow | null = null;
      for (const o of this.ledger.payoutsAtNonce(p.nonce)) {
        if (o.txid === p.txid) continue;
        const ot = await this.node.txLookup(o.txid);
        if (ot.state === 'found' && ot.height !== null && this.settledOf(ot, ot.confirmations)) by = o;
      }
      if (by === null && acct.nonce <= p.nonce) {
        // Round 10c fence (6): only when every other row of the pool at this nonce is failed too.
        const live = this.ledger.payoutsAtNonce(p.nonce).find((o) => o.txid !== p.txid && o.status !== 'failed');
        if (live) {
          faults.push(`failed payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} of ${amount} LMEOW was never mined, but tx ${live.txid.slice(0, 16)} of the pool at the same nonce is ${live.status}. Its bytes are not sent again`);
          continue;
        }
        unmined.push(p);
        continue;
      }
      if (by !== null) {
        prove.push({ p, proof: `tx:${by.txid}` });
        this.note(`failed payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} of ${amount} LMEOW: its nonce is held by the pool's tx ${by.txid.slice(0, 16)} in a settled block. It stays failed with that proof, and the amount is paid once from the balance`);
        continue;
      }
      faults.push(
        `failed payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} of ${amount} LMEOW carries no proof, and the node ${t.state === 'pruned' ? 'pruned it' : 'does not know it'} and shows no other transfer of the pool at that nonce in a settled block. The pool cannot tell whether it was paid`,
      );
    }
    // Round 10c fence (7): only when its amount is still owed. Launch day freed a failed row's
    // amount at once, so a later row may have paid it already. Counted as paid, the balance must
    // not go below zero. Judged after every row was looked at, so the rows of the same address that
    // turn out to be paid (revive) count too, whatever their nonce.
    for (const p of unmined) {
      const amount = formatLmeow(BigInt(p.amount) - BigInt(p.fee));
      const owed = this.ledger.balanceOf(p.address) - [...resend, ...revive].filter((r) => r.address === p.address).reduce((t, r) => t + BigInt(r.amount), 0n);
      if (owed < BigInt(p.amount)) {
        faults.push(`failed payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} of ${amount} LMEOW was never mined, but the address is owed only ${formatLmeow(owed > 0n ? owed : 0n)} LMEOW, so a later payout may have paid it already. Its bytes are not sent again`);
        continue;
      }
      resend.push(p);
      this.note(`failed payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} of ${amount} LMEOW was never mined: the chain has not used nonce ${p.nonce} yet (next ${acct.nonce}). Its stored bytes are sent again, and if its key era is over it stays failed with that proof and the amount is paid once from the balance`);
    }
    // A payout waiting behind a nonce nothing will fill, or a type 2 the chain has no key for, is refused for ever.
    const waiting = [...this.ledger.outstandingPayouts(), ...reopen, ...resend].filter((p) => p.nonce >= acct.nonce).sort((a, b) => a.nonce - b.nonce);
    // The stored bytes of every waiting row, before any of them is sent. Judged once per run.
    const never = new Map<string, string>();
    const open = new Set(waiting.map((p) => p.txid));
    for (const txid of this.bytesChecked.keys()) if (!open.has(txid)) this.bytesChecked.delete(txid);
    let slice = performance.now();
    for (const p of waiting) {
      if (this.bytesChecked.get(p.txid) === p.hex) continue;
      if (performance.now() - slice > SIGN_SLICE_MS) {
        await breathe();
        slice = performance.now();
      }
      const j = this.judgeBytes(p);
      if (j.never !== null) never.set(p.txid, j.never);
      else if (j.damaged !== null) {
        faults.push(
          `the stored bytes of payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} are damaged: ${j.damaged}. The transfer as it was signed may still be on some node, so the row stays as it is, its nonce is not filled and nothing is signed again`,
        );
      } else this.bytesChecked.set(p.txid, p.hex);
    }
    // The waiting nonces must follow each other. The one gap that is allowed is a nonce whose rows core
    // never allows (freedNonce): no block can ever hold them, so fill.ts may put another transfer there.
    let expected = acct.nonce;
    let hole: number | null = null;
    let gap = -1;
    for (let i = 0; i < waiting.length && gap < 0; i++) {
      while (expected < waiting[i].nonce && this.freedNonce(expected)) {
        hole ??= expected;
        expected++;
      }
      if (waiting[i].nonce !== expected) gap = i;
      else expected++;
    }
    if (gap >= 0) {
      // Round 9 (F7): never fill a gap with a new transfer at another nonce. Only the stored bytes of
      // that nonce, or a transfer signed again at that same nonce (resignAtNonce), may fill it.
      const missing = expected;
      const there = this.ledger.payoutsAtNonce(missing);
      const last = there[there.length - 1];
      faults.push(
        there.length === 0
          ? `payout nonce ${waiting[gap].nonce} waits, but the node's next nonce is ${acct.nonce} and the ledger holds no transfer at all for nonce ${missing}`
          : last.status === 'failed'
            ? `payout nonce ${waiting[gap].nonce} waits, but the node's next nonce is ${acct.nonce} and the only transfer for nonce ${missing} (${last.txid.slice(0, 16)}) is failed. Sign it again at the same nonce: node src/pool/resign.ts --config <file> --nonce ${missing}`
            : `payout nonce ${waiting[gap].nonce} waits, but the node's next nonce is ${acct.nonce} and the transfer for nonce ${missing} (${last.txid.slice(0, 16)}) is not on the node`,
      );
    }
    else if (waiting.length > 0 && !acct.keyKnown && !(hole !== null && hole < waiting[0].nonce) && waiting[0].hex.slice(2, 4) === '02') {
      faults.push(`payout nonce ${waiting[0].nonce} is a type 2, but the node has no key stored for the pool and no type 0 comes before it`);
    }
    // The first nonce the operator must look at. Nothing at it or above it is sent.
    const dead = waiting.find((p) => never.has(p.txid));
    this.stopAt = null;
    if (faults.length === 0 && (dead || hole !== null)) {
      const useHole = hole !== null && (!dead || hole < dead.nonce);
      const row = useHole ? this.ledger.payoutsAtNonce(hole!)[0] : dead!;
      const code = useHole ? row.proof!.slice(NEVER_VALID.length) : never.get(row.txid)!;
      const behind = waiting.filter((p) => p.nonce > row.nonce).length;
      this.stopAt = {
        nonce: row.nonce,
        line:
          `payout nonce ${row.nonce} tx ${row.txid.slice(0, 16)} to ${row.address} can never be paid, every node refuses its recipient (${code})${useHole ? '. It is marked failed, but nothing fills its nonce yet' : ''}. ` +
          `${behind} signed payouts and every new one wait behind it, and none of them is sent. Stop the pool, run: node src/pool/fill.ts --config <file> --txid ${row.txid} and start the pool again`,
      };
    }

    if (faults.length === 0 && gone !== null && !again && !readOnly) {
      // Every row matches the chain as the node shows it now. The old final rows are stale: they are
      // dropped and marked again from the node's current answers, which moves the anchor.
      this.ledger.dropFinalRows();
      this.log(
        `a settled block was replaced: final block ${gone.height} was ${gone.old.slice(0, 16)}, the node now has ${gone.now === null ? 'no block' : gone.now.slice(0, 16)} there. ` +
          'Every credited block and confirmed payout still matches the chain, so the final rows were marked again from the node and payouts go on',
      );
      return this.ledgerMatches(true);
    }
    if (faults.length === 0 && !readOnly) {
      for (const w of books) w();
      for (const p of revive) {
        this.ledger.setPayoutStatus(p.txid, 'sent');
        this.log(`failed payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} is on the node after all: it is marked sent and is not paid again`);
      }
      for (const p of resend) {
        this.ledger.setPayoutStatus(p.txid, 'signed');
        this.log(`failed payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} was never mined: its stored bytes are sent again`);
      }
      for (const { p, proof } of prove) {
        this.ledger.setPayoutFailed(p.txid, proof);
        this.log(`failed payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} is failed with proof ${proof.slice(0, 19)}: its amount is owed once`);
      }
      for (const p of reopen) {
        this.ledger.unmarkFinalPayout(p.txid);
        this.ledger.setPayoutStatus(p.txid, 'sent');
        this.backInMempool.add(p.txid);
        this.log(`payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} left the node's blocks in a reorg and is in the node's mempool. It stays owed, the pool sends the same bytes again until they are settled, and pays ${p.address} nothing new until then`);
      }
    }
    if (faults.length > 0 && gone !== null) {
      faults.unshift(`final block ${gone.height} ${gone.old.slice(0, 16)} is not on the node's best chain (it has ${gone.now === null ? 'no block' : gone.now.slice(0, 16)} there)`);
    }
    const now = this.now();
    if (faults.length > 0) {
      this.ledgerFault = faults.join('; ');
      if (!loggedRecently(this.ledgerLoggedAt, now)) {
        this.ledgerLoggedAt = now;
        const shown = faults.slice(0, 5).join('; ') + (faults.length > 5 ? `; and ${faults.length - 5} more` : '');
        this.log(`MUST ACT: the pool ledger does not match the node's best chain: ${shown}. No payout is signed or sent until it matches. See "Ledger does not match the chain" in src/pool/README.md`);
      }
      return false;
    }
    if (this.ledgerFault !== null) {
      this.ledgerFault = null;
      if (!loggedRecently(this.ledgerOkLoggedAt, now)) {
        this.ledgerOkLoggedAt = now;
        this.log('the pool ledger matches the node\'s best chain again, payouts go on');
      }
    }
    return true;
  }

  // The node's own word on whether a block or a transaction can still be replaced cheaply. A node
  // from before node round 6 sends no settled field. Then settled means more than maxReorgDepth
  // confirmations, the meaning of launch day.
  private settledOf(answer: { settled?: unknown }, confirmations: number): boolean {
    if (typeof answer.settled === 'boolean') return answer.settled;
    return confirmations > this.cfg.params.maxReorgDepth;
  }

  private nearBorder(): boolean {
    const until = this.tpl?.difficultyUntil ?? null;
    if (until === null) return false;
    const s = Math.floor(this.now() / 1000);
    return s >= until - BORDER_LEAD_S && s < until + BORDER_RETRY_S;
  }

  // A share difficulty above the block's would make a block solution a low share.
  // True when it lowered the share difficulty, and then the caller's job must go out clean.
  private fitShareDifficulty(c: Conn): boolean {
    const d = this.clampDifficulty(c.difficulty);
    if (d === c.difficulty) return false;
    c.difficulty = d;
    c.window = { difficulty: d, since: this.now(), shares: 0 };
    this.send(c, { id: null, method: 'mining.set_difficulty', params: [d] });
    return true;
  }

  private working(c: Conn): boolean {
    return c.subscribed && c.users.size > 0;
  }

  private onlineCount(): number {
    let n = 0;
    for (const c of this.conns.values()) if (this.working(c)) n++;
    return n;
  }

  private onConnection(socket: Socket): void {
    const ip = socket.remoteAddress ?? '?';
    if (this.isBanned(ip)) {
      socket.destroy();
      return;
    }
    if ((this.perIp.get(ip) ?? 0) >= this.cfg.maxConnectionsPerIp) {
      socket.destroy();
      return;
    }
    this.perIp.set(ip, (this.perIp.get(ip) ?? 0) + 1);

    const id = ++this.connSeq;
    const extranonce1 = new Uint8Array(4);
    new DataView(extranonce1.buffer).setUint32(0, (this.extranonceBase + id) >>> 0);
    const c: Conn = {
      id,
      socket,
      ip,
      buf: '',
      extranonce1,
      subscribed: false,
      users: new Map(),
      address: null,
      worker: 'default',
      difficulty: this.cfg.startDifficulty,
      window: { difficulty: this.cfg.startDifficulty, since: this.now(), shares: 0 },
      jobs: new Map(),
      suggested: false,
      submitTokens: this.limits.submitBurst,
      submitAt: this.now(),
      lineTokens: this.limits.lineBurst,
      unsentSeen: 0,
      lineAt: this.now(),
      connectedAt: this.now(),
      lastLineAt: this.now(),
      invalidStreak: 0,
      started: false,
      accepted: 0,
      rejected: 0,
    };
    this.conns.set(id, c);
    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    socket.setTimeout(10 * 60_000, () => socket.destroy());
    socket.on('data', (chunk: string) => this.onData(c, chunk));
    socket.on('error', () => {});
    socket.on('drain', () => this.noteUnsent(c));
    socket.on('close', () => {
      this.unsentTotal -= c.unsentSeen;
      c.unsentSeen = 0;
      this.conns.delete(id);
      const n = (this.perIp.get(ip) ?? 1) - 1;
      if (n <= 0) this.perIp.delete(ip);
      else this.perIp.set(ip, n);
      if (c.address) this.log(`miner left: ${c.address.slice(0, 16)}../${c.worker} from ${ip}, ${c.accepted} accepted, ${c.rejected} rejected`);
    });
  }

  private send(c: Conn, msg: unknown): void {
    if (c.socket.destroyed) return;
    if (c.socket.writableLength > MAX_UNSENT_BYTES) return this.drop(c, 'it does not read what the pool sends');
    c.socket.write(JSON.stringify(msg) + '\n');
    this.noteUnsent(c);
    if (this.unsentTotal > this.limits.unsentTotalBytes) this.shedUnsent();
  }

  private unsentTotal = 0;

  private noteUnsent(c: Conn): void {
    const now = c.socket.destroyed ? 0 : c.socket.writableLength;
    this.unsentTotal += now - c.unsentSeen;
    c.unsentSeen = now;
  }

  // Closes the connections with the most unsent bytes until the total is under the bound.
  private shedUnsent(): void {
    for (let guard = 0; guard < 10_000 && this.unsentTotal > this.limits.unsentTotalBytes; guard++) {
      let worst: Conn | null = null;
      for (const c of this.conns.values()) if (!c.socket.destroyed && (worst === null || c.unsentSeen > worst.unsentSeen)) worst = c;
      if (worst === null || worst.unsentSeen === 0) return;
      this.unsentTotal -= worst.unsentSeen;
      worst.unsentSeen = 0;
      this.dropFlood(worst, `the pool holds more than ${Math.round(this.limits.unsentTotalBytes / 1048576)} MB unsent over all miners, and this one holds the most`);
    }
  }

  private reply(c: Conn, id: unknown, result: unknown, error: StratumError | null = null): void {
    this.send(c, { id: safeId(id), result, error });
  }

  private onData(c: Conn, chunk: string): void {
    c.buf += chunk;
    let nl: number;
    while ((nl = c.buf.indexOf('\n')) >= 0) {
      const line = c.buf.slice(0, nl).trim();
      c.buf = c.buf.slice(nl + 1);
      if (line.length > MAX_LINE) return this.drop(c, 'line too long');
      // Round 9 (F1 sweep): a line that makes its handler throw closes its own connection only.
      // Everything a line does happens inside this call, so nothing is left half done elsewhere.
      // A blank line does nothing, but it takes a token like every other line.
      if (!line) {
        if (!this.takeLineToken(c, false)) return this.outOfLines(c);
      } else {
        c.lastLineAt = this.now();
        try {
          this.onLine(c, line);
        } catch (e) {
          return this.drop(c, `a line made the pool fail, ${safeText((e as Error)?.message)}`);
        }
      }
      if (c.socket.destroyed) return;
    }
    if (c.buf.length > MAX_LINE) this.drop(c, 'line too long');
  }

  // Round 9 (F6): a connection that sends lines faster than any miner should is closed, and counted
  // against its address as a bad share is.
  private outOfLines(c: Conn): void {
    this.dropFlood(c, `more than ${this.limits.linePerSecond} lines a second`);
  }

  // Counted before the close: a closed connection is not dropped again, so its address could not be
  // refused any more.
  private dropFlood(c: Conn, reason: string): void {
    this.countInvalid(c, FLOOD_WEIGHT);
    this.drop(c, reason);
  }

  private drop(c: Conn, reason: string, ban = false): void {
    if (c.socket.destroyed) return;
    const secs = Math.round(this.limits.banMs / 1000);
    this.log(`dropped connection ${c.id} from ${c.ip}: ${reason}${ban ? `, address refused for ${secs} seconds` : ''}`);
    if (ban) this.banned.set(c.ip, this.now() + this.limits.banMs);
    c.socket.destroy();
  }

  private isBanned(ip: string): boolean {
    const until = this.banned.get(ip);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.banned.delete(ip);
    return false;
  }

  // The streak is per connection. The address count survives reconnects and
  // starts over after its window. Reaching it closes the connection that sent
  // the last bad message and refuses new connections from the address for a
  // minute. Other open connections from the address stay, so an honest renter
  // behind the same proxy keeps mining. Each still has its own streak.
  private countInvalid(c: Conn, weight = 1): void {
    const now = this.now();
    let r = this.ipInvalid.get(c.ip);
    if (!r || now - r.since >= this.limits.ipWindowMs) {
      r = { since: now, invalid: 0 };
      this.ipInvalid.set(c.ip, r);
    }
    r.invalid += weight;
    if (r.invalid >= this.limits.ipInvalidLimit && !this.isBanned(c.ip)) {
      return this.drop(c, `${r.invalid} bad messages from this address within ${Math.round(this.limits.ipWindowMs / 1000)} seconds`, true);
    }
    if (++c.invalidStreak >= this.cfg.maxInvalidStreak) this.drop(c, `${c.invalidStreak} bad messages in a row`, true);
  }

  // Removes records that have run out, so the maps do not grow with every address ever seen.
  private sweep(): void {
    const now = this.now();
    for (const [ip, until] of this.banned) if (until <= now) this.banned.delete(ip);
    for (const [ip, r] of this.ipInvalid) if (now - r.since >= this.limits.ipWindowMs) this.ipInvalid.delete(ip);
    // Round 9: idle connections cannot fill the pool. Not authorized in time, or silent for an hour.
    for (const c of this.conns.values()) {
      if (c.users.size === 0 && now - c.connectedAt >= this.limits.authorizeMs) this.drop(c, `no mining.authorize within ${Math.round(this.limits.authorizeMs / 1000)} seconds`);
      else if (c.users.size > 0 && now - c.lastLineAt >= this.limits.idleMs) this.drop(c, `nothing from the miner for ${Math.round(this.limits.idleMs / 60_000)} minutes`);
    }
  }

  // Token bucket per connection. False when the connection sends shares faster than any miner should.
  private takeSubmitToken(c: Conn, keepHalf = false): boolean {
    const now = this.now();
    const elapsed = Math.max(0, now - c.submitAt);
    c.submitAt = now;
    c.submitTokens = Math.min(this.limits.submitBurst, c.submitTokens + (elapsed * this.limits.submitPerSecond) / 1000);
    if (c.submitTokens < (keepHalf ? this.limits.submitBurst / 2 + 1 : 1)) return false;
    c.submitTokens -= 1;
    return true;
  }

  // Round 9 (F6). keepHalf: a share for a height that is solved or gone may only take tokens while
  // more than half the bucket is left, so the first share of a new job always finds one.
  private takeLineToken(c: Conn, keepHalf: boolean): boolean {
    const now = this.now();
    const elapsed = Math.max(0, now - c.lineAt);
    c.lineAt = now;
    c.lineTokens = Math.min(this.limits.lineBurst, c.lineTokens + (elapsed * this.limits.linePerSecond) / 1000);
    if (c.lineTokens < (keepHalf ? this.limits.lineBurst / 2 + 1 : 1)) return false;
    c.lineTokens -= 1;
    return true;
  }

  // Round 9 (F11): a share for a job whose height the pool has already solved, or that the chain has
  // left. At a share difficulty equal to the block's every share is a solution, so a big rig sends
  // many of these between its first solution and its new job. Cheap to tell, never counted as bad.
  private solvedOrGone(c: Conn, p: unknown[]): boolean {
    if (!this.tpl) return false;
    const jobId = p[1];
    const sent = typeof jobId === 'string' ? c.jobs.get(jobId) : undefined;
    if (!sent) return false;
    return sent.job.tpl.height < this.tpl.height || sent.job.tpl.height <= this.solvedHeight;
  }

  private onLine(c: Conn, line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      if (!this.takeLineToken(c, false)) return this.outOfLines(c);
      this.reply(c, null, null, err(20, 'each line must be one JSON object'));
      return this.countInvalid(c);
    }
    // Round 10 (L4, a): every line takes a token, with no exception. A share for a solved or gone
    // height keeps one thing only (onSubmit): it is not counted as a bad share.
    if (!this.takeLineToken(c, false)) return this.outOfLines(c);
    const id = msg?.id ?? null;
    const params: unknown[] = Array.isArray(msg?.params) ? msg.params : [];
    switch (msg?.method) {
      case 'mining.subscribe':
        return this.onSubscribe(c, id);
      case 'mining.authorize':
        return this.onAuthorize(c, id, params);
      case 'mining.submit':
        return this.onSubmit(c, id, params);
      case 'mining.extranonce.subscribe':
        return this.reply(c, id, false);
      case 'mining.configure':
        return this.reply(c, id, {});
      case 'mining.suggest_difficulty':
        return this.onSuggest(c, id, params);
      default:
        this.reply(c, id, null, err(20, `method ${safeText(msg?.method).slice(0, 40)} is not supported`));
        return this.countInvalid(c);
    }
  }

  private onSubscribe(c: Conn, id: unknown): void {
    const sid = c.id.toString(16);
    this.reply(c, id, [[['mining.set_difficulty', sid], ['mining.notify', sid]], toHex(c.extranonce1), EXTRANONCE2_SIZE]);
    const first = !c.subscribed;
    c.subscribed = true;
    if (first && this.working(c)) this.startWork(c);
  }

  private onAuthorize(c: Conn, id: unknown, p: unknown[]): void {
    const username = typeof p[0] === 'string' ? p[0] : '';
    const dot = username.indexOf('.');
    const address = dot < 0 ? username : username.slice(0, dot);
    const workerText = dot < 0 ? '' : username.slice(dot + 1);
    if (!isValidAddress(this.cfg.params, address)) {
      this.reply(c, id, false, err(20, `username must be your ${this.cfg.params.addressPrefix}1... address, optionally followed by .worker`));
      return this.countInvalid(c);
    }
    if (this.neverPaid(address)) {
      this.reply(c, id, false, err(20, 'this is the reserve address of the network, no transfer can pay it. Use your own address'));
      return this.countInvalid(c);
    }
    if (!c.users.has(username) && c.users.size >= MAX_USERS_PER_CONN) {
      this.reply(c, id, false, err(20, `at most ${MAX_USERS_PER_CONN} workers per connection`));
      return this.countInvalid(c);
    }
    const worker = /^[\w-]{1,32}$/.test(workerText) ? workerText : 'default';
    const first = c.users.size === 0;
    c.users.set(username, { address, worker });
    if (first) {
      c.address = address;
      c.worker = worker;
      this.log(`miner joined: ${address.slice(0, 16)}../${worker} from ${c.ip}`);
    }
    this.reply(c, id, true);
    if (first && this.working(c)) this.startWork(c);
  }

  // Acted on once per connection. Later ones get the same answer and change nothing.
  private onSuggest(c: Conn, id: unknown, p: unknown[]): void {
    // Only a number or a numeric string: Number() of an object can run or throw on its toString.
    const d = typeof p[0] === 'number' ? p[0] : typeof p[0] === 'string' ? Number(p[0]) : NaN;
    if (Number.isFinite(d) && d > 0 && c.accepted === 0 && !c.suggested) {
      c.suggested = true;
      c.difficulty = this.clampDifficulty(d);
      c.window = { difficulty: c.difficulty, since: this.now(), shares: 0 };
      if (this.working(c) && this.tpl) {
        this.send(c, { id: null, method: 'mining.set_difficulty', params: [c.difficulty] });
        this.sendNotify(c, this.makeJob(), false);
      }
    }
    this.reply(c, id, true);
  }

  private startWork(c: Conn): void {
    if (!this.tpl) return;
    c.started = true;
    c.difficulty = this.clampDifficulty(c.difficulty);
    c.window = { difficulty: c.difficulty, since: this.now(), shares: 0 };
    this.send(c, { id: null, method: 'mining.set_difficulty', params: [c.difficulty] });
    const current = this.lastJob;
    this.sendNotify(c, current && current.tpl === this.tpl ? current : this.makeJob(), true);
  }

  private makeJob(): Job {
    const tpl = this.tpl!;
    const jobId = (++this.jobSeq).toString(16);
    const jobBytes = new Uint8Array(16);
    new DataView(jobBytes.buffer).setBigUint64(0, BigInt(this.jobSeq));
    jobBytes.set(this.instance, 8);
    const extra = new Uint8Array(32);
    extra.set(jobBytes, 0);
    const job: Job = { jobId, tpl, jobBytes, parts: notifyParts({ ...tpl.header, extra }) };
    this.lastJob = job;
    return job;
  }

  // The connection's own list is the only place a share's job is looked up.
  private sendNotify(c: Conn, job: Job, clean: boolean): void {
    const had = c.jobs.get(job.jobId);
    c.jobs.delete(job.jobId);
    c.jobs.set(job.jobId, { job, difficulty: c.difficulty, seen: had?.seen ?? new Set() });
    while (c.jobs.size > JOBS_PER_CONN) c.jobs.delete(c.jobs.keys().next().value as string);
    const p = job.parts;
    this.send(c, { id: null, method: 'mining.notify', params: [job.jobId, p.prevhash, p.coinb1, p.coinb2, [], p.version, p.nbits, p.ntime, clean] });
  }

  private onSubmit(c: Conn, id: unknown, p: unknown[]): void {
    const cheap = this.solvedOrGone(c, p);
    if (!this.takeSubmitToken(c, cheap)) {
      if (cheap) {
        c.rejected++;
        return this.reply(c, id, null, err(21, 'stale job, this height is solved or gone, mine the newest job'));
      }
      c.rejected++;
      this.reply(c, id, null, err(20, `too many shares, at most ${this.limits.submitPerSecond} a second`));
      return this.countInvalid(c);
    }
    const e = this.checkShare(c, p);
    if (e) {
      c.rejected++;
      this.reply(c, id, null, e);
      if (e[0] !== 21 && e[0] !== 22 && e !== BOOKS_DOWN) this.countInvalid(c);
      return;
    }
    c.accepted++;
    this.reply(c, id, true);
  }

  // Scrypt with N = 1024 costs a few milliseconds, so shares are checked inline.
  private checkShare(c: Conn, p: unknown[]): StratumError | null {
    const [username, jobId, en2, ntimeHex, nonceHex] = p;
    const user = typeof username === 'string' ? c.users.get(username) : undefined;
    if (!user) return err(24, 'unauthorized worker, send mining.authorize first');
    // Not counted as invalid: the miner did nothing wrong.
    if (this.ruleBad) return err(21, 'stale job, the pool is paused because its node runs another block version rule');
    if (!this.tpl) return err(20, 'the pool has no work from its node yet');
    const sent = typeof jobId === 'string' ? c.jobs.get(jobId) : undefined;
    if (!sent) return err(21, 'job not found');
    const { job, difficulty, seen } = sent;
    if (job.tpl.height < this.tpl.height) return err(21, `stale job, the chain moved on to height ${this.tpl.height}`);
    const hex8 = /^[0-9a-fA-F]{8}$/;
    if (typeof en2 !== 'string' || !hex8.test(en2)) return err(20, 'extranonce2 must be 8 hex digits');
    if (typeof ntimeHex !== 'string' || !hex8.test(ntimeHex)) return err(20, 'ntime must be 8 hex digits');
    if (typeof nonceHex !== 'string' || !hex8.test(nonceHex)) return err(20, 'nonce must be 8 hex digits');
    const ntime = parseInt(ntimeHex, 16);
    if (ntime < job.tpl.header.timestamp) return err(20, 'ntime is older than the job');
    if (ntime > Math.floor(this.now() / 1000) + NTIME_AHEAD_S) return err(20, `ntime is more than ${NTIME_AHEAD_S} s ahead of the pool clock`);
    // Past its border a job's shares are never blocks. Once a newer job for the height is out
    // they are not counted either, so a miner cannot keep mining the dead job and look normal.
    const pastBorder = job.tpl.difficultyUntil !== null && ntime >= job.tpl.difficultyUntil;
    if (pastBorder && this.tpl.seq > job.tpl.seq) return err(21, `stale job, its difficulty ends at ntime ${job.tpl.difficultyUntil} and a newer job is out`);

    // Only accepted shares are remembered, so the set grows with real work only.
    // A set is never cleared while its job can still be submitted to.
    const key = `${en2.toLowerCase()}:${ntimeHex.toLowerCase()}:${nonceHex.toLowerCase()}`;
    if (seen.has(key)) return err(22, 'duplicate share');
    if (seen.size >= MAX_SEEN_PER_JOB) return err(21, 'job not found, this job is used up, mine a newer one');

    const extra = new Uint8Array(32);
    extra.set(job.jobBytes, 0);
    extra.set(c.extranonce1, 16);
    extra.set(fromHex(en2), 20);
    const header: BlockHeader = { ...job.tpl.header, extra, timestamp: ntime, nonce: BigInt(parseInt(nonceHex, 16)) };
    const hash = powHash(this.cfg.params, header);
    const solution = powMeetsTarget(hash, job.tpl.difficulty);
    const work = shareWork(leInt(hash), difficulty, solution);
    if (work === null) return err(23, `low difficulty share, above the target for difficulty ${difficulty}`);

    c.invalidStreak = 0;
    // A ledger that cannot be written (a full disk) never holds a solved block back.
    let shareId: number | null = null;
    try {
      shareId = this.ledger.addShare(user.address, user.worker, work, job.tpl.height, Math.floor(this.now() / 1000));
      this.lastShare = shareId;
      seen.add(key);
    } catch (e) {
      this.bookFault('a share was not written', e);
    }
    c.window.shares++;
    // From its border on the header's difficulty is not the required one, so the node would refuse it.
    if (solution && pastBorder && job.tpl.height > this.solvedHeight) this.log(`solution at height ${job.tpl.height} from ${user.address.slice(0, 16)}.. stamped ${ntime}, past border ${job.tpl.difficultyUntil}, not sent`);
    else if (solution && !pastBorder) {
      const found = { job, header, shareId: shareId ?? this.newestShare(), user };
      if (job.tpl.height > this.solvedHeight) this.sendBlock(found);
      // The first solution of this height is still on its way. This one goes out if that one fails.
      else if (this.sending.has(job.tpl.height)) this.spare = found;
    }
    this.checkVardiff(c);
    return shareId === null ? BOOKS_DOWN : null;
  }

  private lastShare = 0;
  private newestShare(): number {
    if (this.lastShare > 0) return this.lastShare;
    try {
      return this.ledger.lastShareId();
    } catch {
      return 0;
    }
  }

  // One must act line a minute while the ledger cannot be written.
  private bookFault(what: string, e: unknown): void {
    const now = this.now();
    if (loggedRecently(this.bookLoggedAt, now)) return;
    this.bookLoggedAt = now;
    this.log(`MUST ACT: the pool cannot write its ledger in ${this.cfg.dataDir}: ${what} (${safeText((e as Error)?.message)}). Shares are not counted while this lasts. Solved blocks still go to the node. Free space on that disk`);
  }

  // Writes the row of a solved block, or keeps it in memory with one line that holds all of it.
  private keepBlock(id: string, row: { height: number; reward: bigint; lastShare: number; foundAt: number; windowWork: bigint; status: 'submitted' | 'pending' }): void {
    try {
      this.ledger.addBlock(id, row.height, row.reward, row.lastShare, row.foundAt, row.windowWork, row.status);
    } catch (e) {
      this.unsaved.set(id, row);
      this.log(
        `MUST ACT: the row of block ${row.height} ${id} could not be written to the ledger (${safeText((e as Error)?.message)}). The block goes to the node. The pool keeps the row in memory and writes it as soon as the ledger works. ` +
          `If the pool stops before that, the row is: reward ${row.reward}, last_share ${row.lastShare}, found_at ${row.foundAt}, window_work ${row.windowWork}`,
      );
    }
  }

  // Runs every 5 s, before every settle pass and at stop.
  private saveBlocks(): void {
    for (const [id, row] of this.unsaved) {
      try {
        this.ledger.addBlock(id, row.height, row.reward, row.lastShare, row.foundAt, row.windowWork, row.status);
      } catch (e) {
        return this.bookFault(`the rows of ${this.unsaved.size} solved blocks are only in memory`, e);
      }
      this.unsaved.delete(id);
      this.log(`the row of block ${row.height} ${id.slice(0, 16)} is in the ledger now`);
    }
  }

  // Heights with a block submit on its way.
  private sending = new Set<number>();

  private sendBlock(f: { job: Job; header: BlockHeader; shareId: number; user: User }): void {
    const height = f.job.tpl.height;
    this.sending.add(height);
    const sent = this.submitBlock(f.job, f.header, f.shareId, f.user);
    this.blockSends.add(sent);
    void sent
      .catch((e) => {
        this.log(`block submit failed: ${safeText((e as Error)?.message)}`);
        this.sendOver(height, false);
      })
      .finally(() => this.blockSends.delete(sent));
  }

  // Called when a template lands and when a submit is over. Without a template that fits the solved
  // header nothing is sent. With one the block goes out once, and nothing waits for the answer.
  private rescue(): void {
    const w = this.homeless;
    const t = this.tpl;
    if (w === null || t === null || this.closing) return;
    const h = w.header;
    if (t.height > h.height || t.prevIdHex !== toHex(h.prevId)) {
      this.noRescue('the node is on another tip now');
      return;
    }
    if (t.templateId === w.job.tpl.templateId || t.height !== h.height || t.header.version !== h.version || !equal(t.header.txRoot, h.txRoot)) return;
    if (this.sending.has(h.height) || this.solvedHeight >= h.height) return;
    this.homeless = null;
    this.sending.add(h.height);
    const sent = this.rescueBlock(w, t.templateId);
    this.blockSends.add(sent);
    void sent
      .catch((e) => {
        this.log(`block rescue failed: ${safeText((e as Error)?.message)}`);
        this.sendOver(h.height, false);
      })
      .finally(() => this.blockSends.delete(sent));
  }

  // Every rescue ends with one line that starts with the word rescue, so a refusal in the log is never
  // the last word on a block. This one is for a block that is not handed in again.
  private noRescue(why: string): void {
    const w = this.homeless;
    if (w === null) return;
    this.homeless = null;
    this.log(`rescue of block at height ${w.header.height} ${toHex(blockId(w.header)).slice(0, 16)}: not handed in again, ${why}. ${w.unknown ? 'Its first tries had no answer, so the row stays and the chain decides' : 'The block is lost and has no row'}`);
  }

  // One try. Accepted: the row is pending. No answer: an unknown, so the row stays submitted. Refused:
  // the row is as it was before this try. A refusal here says nothing about earlier tries without an answer.
  private async rescueBlock(w: NonNullable<Pool['homeless']>, templateId: string): Promise<void> {
    const { job, header, user } = w;
    const height = job.tpl.height;
    const id = toHex(blockId(header));
    const name = `rescue of block at height ${height} ${id.slice(0, 16)}`;
    const before = this.solvedHeight;
    this.solvedHeight = height;
    const windowWork = BigInt(this.cfg.pplnsBlocks) * workOfTarget(targetFromDifficulty(job.tpl.difficulty));
    this.keepBlock(id, { height, reward: job.tpl.reward, lastShare: w.shareId, foundAt: Math.floor(this.now() / 1000), windowWork, status: 'submitted' });
    this.log(`${name}: handed in again under template ${safeText(templateId)}, which has the same tip and the same transfers`);
    let res: { accepted: boolean; blockId?: string; error?: string; code?: string } | null = null;
    try {
      res = await this.node.submit(templateId, toHex(serializeHeader(header)));
    } catch (e) {
      this.log(`${name}: no answer from the node (${safeText((e as Error)?.message)}). The row stays and the chain decides`);
    }
    const taken = res !== null && (res.accepted || res.code === 'duplicate');
    if (!taken) {
      if (this.solvedHeight === height) this.solvedHeight = before;
      if (res !== null) {
        this.log(`${name}: refused again with ${safeText(res.code)}. ${w.unknown ? 'Its first tries had no answer, so the row stays and the chain decides' : 'The block is lost and has no row'}`);
        if (!w.unknown) this.dropRefused(id);
      }
      this.sendOver(height, false);
      return;
    }
    if (typeof res!.blockId === 'string' && res!.blockId !== id) {
      this.log(`MUST ACT: ${name}: the node took it and names it ${safeText(res!.blockId).slice(0, 64)}, the pool computed ${id}. The row stays submitted and the chain decides on the pool's id`);
    } else {
      this.bookTaken(id);
      this.log(`${name}: handed in again under the new template and taken`);
      this.log(`BLOCK ${height} ${id} found by ${user.address.slice(0, 16)}../${user.worker}, reward ${formatLmeow(job.tpl.reward)} LMEOW`);
    }
    this.sendOver(height, true);
    await this.fetchForTip(id)
      .then(() => this.settle())
      .catch((e) => this.log(`job refresh after block failed: ${(e as Error).message}`));
  }

  // The row of a block the node clearly refused goes.
  private dropRefused(id: string): void {
    this.unsaved.delete(id);
    try {
      this.ledger.removeSubmitted(id);
    } catch (e) {
      // The row stays and the chain decides on it.
      this.bookFault('the row of a refused block was not removed', e);
    }
  }

  // The row of a block the node took turns pending.
  private bookTaken(id: string): void {
    const waits = this.unsaved.get(id);
    if (waits) waits.status = 'pending';
    try {
      this.ledger.submittedTaken(id);
    } catch (e) {
      // A row that stays submitted is judged like a pending one.
      this.bookFault('a taken block stays marked submitted', e);
    }
  }

  // The submit of this height is over. A second solution that waited goes out if the first did not make it.
  private sendOver(height: number, taken: boolean): void {
    this.sending.delete(height);
    const s = this.spare;
    if (s === null || s.job.tpl.height !== height) return;
    this.spare = null;
    if (!taken && !this.closing && this.solvedHeight < height && this.tpl !== null && this.tpl.height === height) {
      this.log(`the second solution at height ${height} goes to the node now`);
      this.sendBlock(s);
    }
  }

  // The height is claimed before the node answers, so a second solution that
  // arrives while the first is in flight waits in spare (sendOver).
  private async submitBlock(job: Job, header: BlockHeader, shareId: number, user: User): Promise<void> {
    const before = this.solvedHeight;
    this.solvedHeight = job.tpl.height;
    // Round 9 (F3): the row is written before the node is asked, with the locally computed id and
    // the share window of this solution, so a slow answer, a broken link or a crash loses nothing.
    // settleOnce judges a submitted row by the rules of round 8, as any open row.
    const id = toHex(blockId(header));
    const windowWork = BigInt(this.cfg.pplnsBlocks) * workOfTarget(targetFromDifficulty(job.tpl.difficulty));
    this.keepBlock(id, { height: job.tpl.height, reward: job.tpl.reward, lastShare: shareId, foundAt: Math.floor(this.now() / 1000), windowWork, status: 'submitted' });
    // Round 10c (L5, rule 15): a solved block is always handed to the node. With no answer (a reset,
    // a timeout, a 5xx, an answer that is not JSON) the same template id and header go again, at once
    // and then after growing waits, until a clear answer, until the pool's tip is past this height,
    // or until SUBMIT_WAITS_MS is used up. Nothing else waits: this runs on its own promise.
    const headerHex = toHex(serializeHeader(header));
    let res: { accepted: boolean; blockId?: string; error?: string; code?: string } | null = null;
    let tries = 0;
    let lastError = '';
    for (const wait of SUBMIT_WAITS_MS) {
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      if (tries > 0 && this.tpl !== null && this.tpl.height > job.tpl.height) break;
      // A stop that came during the wait still gets this one try, since nothing sends the block later.
      tries++;
      try {
        res = await this.node.submit(job.tpl.templateId, headerHex);
        break;
      } catch (e) {
        lastError = safeText((e as Error)?.message);
        this.log(`block at height ${job.tpl.height} ${id.slice(0, 16)} try ${tries}: no answer from the node (${lastError})${tries < SUBMIT_WAITS_MS.length && !this.closing ? ', sent again' : ''}`);
        if (this.closing) break;
      }
    }
    if (res === null) {
      // Still no answer: an unknown. The row stays submitted and the chain decides.
      if (this.solvedHeight === job.tpl.height) this.solvedHeight = before;
      this.log(`block at height ${job.tpl.height} ${id.slice(0, 16)} from ${user.address.slice(0, 16)}.. sent, no answer from the node after ${tries} tries (${lastError}). The row stays and the chain decides`);
      this.sendOver(job.tpl.height, false);
      await this.refreshTemplate()
        .then(() => this.settle())
        .catch((e2) => this.log(`job refresh after block failed: ${(e2 as Error).message}`));
      return;
    }
    // The node holds this block already: an earlier try arrived. Taken as accepted.
    if (!res.accepted && res.code === 'duplicate') {
      this.log(`block at height ${job.tpl.height} ${id.slice(0, 16)}: the node already holds it (try ${tries}), so an earlier try arrived`);
      res = { accepted: true, blockId: id };
    }
    if (!res.accepted) {
      const dead = DEAD_WORK_CODES.has(String(res.code));
      if (tries > 1 && !badBlockCode(res.code)) {
        // A later try refused for anything but the block itself (the node restarted and forgot the
        // template, or moved on) is an unknown: the first try may have arrived. The row stays.
        if (this.solvedHeight === job.tpl.height) this.solvedHeight = before;
        this.log(`block at height ${job.tpl.height} ${id.slice(0, 16)}: try ${tries} refused with ${safeText(res.code)}, earlier tries had no answer. The row stays and the chain decides`);
      } else {
        // A clear refusal of the first try, or of the block itself: the row goes.
        this.dropRefused(id);
        if (this.solvedHeight === job.tpl.height) this.solvedHeight = before;
        this.log(`block at height ${job.tpl.height} from ${user.address.slice(0, 16)}.. refused by node: ${safeText(res.error)}`);
      }
      // Round 9 (L1, a): a refusal that says the template is gone ends it. A new template and clean
      // jobs go out in the same pass, so the next solution is on live work.
      if (String(res.code) === 'unknown-template') {
        // The node restarted, so its waiting list is empty too. The waiting payouts are offered again at
        // the next poll, and with them back the node's list can match this block's again.
        this.offerDue = true;
        if (this.homeless === null || this.homeless.job.tpl.height < job.tpl.height) {
          this.noRescue('a solved block of a higher height waits now');
          this.homeless = { job, header, shareId, user, asks: 0, unknown: tries > 1 };
        } else this.log(`rescue of block at height ${job.tpl.height} ${id.slice(0, 16)}: not handed in again, another solved block of this height waits for that already`);
      }
      if (dead && job.tpl.templateId === this.tpl?.templateId) {
        await this.refreshTemplate(false, true).catch((e) => this.log(`job refresh after a dead template failed: ${(e as Error).message}`));
      }
      this.sendOver(job.tpl.height, false);
      this.rescue();
      return;
    }
    if (this.homeless !== null && this.homeless.header.height <= job.tpl.height) this.noRescue('another solved block of the pool was taken');
    if (typeof res.blockId === 'string' && res.blockId !== id) this.log(`the node names block ${job.tpl.height} ${safeText(res.blockId).slice(0, 16)}, the pool computed ${id.slice(0, 16)}. The chain decides on the pool's id`);
    // The node has the block, so nothing from here on may stop the new job.
    this.bookTaken(id);
    this.sendOver(job.tpl.height, true);
    this.log(`BLOCK ${job.tpl.height} ${id} found by ${user.address.slice(0, 16)}../${user.worker}, reward ${formatLmeow(job.tpl.reward)} LMEOW`);
    await this.fetchForTip(id)
      .then(() => this.settle())
      .catch((e) => this.log(`job refresh after block failed: ${(e as Error).message}`));
  }

  private clampDifficulty(d: number): number {
    const max = this.tpl ? stratumDifficultyOfBlock(this.tpl.difficulty) : Infinity;
    return capShareDifficulty(d, this.cfg.minDifficulty, max);
  }

  private checkVardiff(c: Conn): void {
    if (!this.tpl || !this.working(c)) return;
    const next = retarget(c.window, this.now(), {
      targetSeconds: this.cfg.shareTargetSeconds,
      minDifficulty: this.cfg.minDifficulty,
      maxDifficulty: stratumDifficultyOfBlock(this.tpl.difficulty),
    });
    if (next === null) return;
    c.window = { difficulty: next, since: this.now(), shares: 0 };
    if (next !== c.difficulty) {
      // Not clean, as on launch day: shares on the old job stay judged at its own difficulty.
      c.difficulty = next;
      this.send(c, { id: null, method: 'mining.set_difficulty', params: [next] });
      this.sendNotify(c, this.makeJob(), false);
    }
  }

  vardiffTick(): void {
    for (const c of this.conns.values()) this.checkVardiff(c);
  }

  // A call made while a pass is running queues one more pass, so the caller
  // always sees a pass that started after its call. Calls while one is queued share it.
  settle(): Promise<void> {
    if (this.settleQueued) return this.settleQueued;
    const next = this.settleChain.then(() => {
      this.settleQueued = null;
      return this.settleOnce();
    }).catch((e) => this.log(`settle failed: ${(e as Error).message}`));
    this.settleQueued = next;
    this.settleChain = next;
    return next;
  }

  private async settleOnce(): Promise<void> {
    // A node on another rule may sit on another chain, so nothing is credited or paid from it.
    if (this.ruleBad) return;
    this.saveBlocks();
    const st = await this.node.status();
    await this.reopenReplaced();
    for (const b of this.ledger.openBlocks()) {
      const depth = st.height - b.height + 1;
      // A node that has no block at this height yet is behind: the row stays open.
      const info = await this.node.blockAt(b.height);
      if (info === null) continue;
      const id = info.id;
      if (id !== b.block_id) {
        if (b.status !== 'orphaned') this.log(`block ${b.height} ${b.block_id.slice(0, 16)} is no longer on the best chain, it pays nobody`);
        this.ledger.setBlockState(b.block_id, 'orphaned', 0);
        // Given up for good only when the block that holds the height now is settled. Until then
        // runs of cheap blocks can flip back, so the row is looked at every pass and turns pending
        // again when its id is back at its height.
        if (this.settledOf(info, info.confirmations)) {
          this.ledger.markFinal('orphan', b.block_id, b.height, id);
          this.log(`block ${b.height} ${b.block_id.slice(0, 16)} is given up: ${id.slice(0, 16)} holds the height and the node calls it settled`);
        }
      } else {
        if (b.status === 'orphaned') this.log(`block ${b.height} ${b.block_id.slice(0, 16)} is back on the best chain`);
        if (depth >= this.cfg.confirmations && this.settledOf(info, depth)) {
          // Credited only when the node calls it settled too. Until then it stays pending and is looked at every pass.
          if (this.ledger.creditBlock(b.block_id, depth, this.cfg.feeBps)) {
            this.log(`block ${b.height} matured at ${depth} confirmations, credited ${this.ledger.creditsFor(b.block_id).size} miners`);
          }
        } else {
          this.ledger.setBlockState(b.block_id, 'pending', depth);
        }
      }
    }
    try {
      await this.payouts();
    } finally {
      // The payouts just delivered are not in the job the miners have. One fresh template takes them
      // into the next block. Nothing waits for it.
      if (this.delivered && !this.closing) {
        this.delivered = false;
        void this.refreshTemplate().catch((e) => this.log(`job refresh after payouts failed: ${safeText((e as Error)?.message)}`));
      }
    }
  }

  // A given up row comes back if its settled rival is replaced later (a branch with twice the work,
  // or a checkpoint step back). One read per pass: the rival of the highest given up row. While it
  // holds its height every lower rival does too. If it does not, every given up row whose rival is
  // gone from its height is reopened, and the normal pass judges it like any other block.
  private async reopenReplaced(): Promise<void> {
    const rows = this.ledger.givenUp();
    if (rows.length === 0) return;
    if ((await this.node.blockIdAt(rows[0].height)) === rows[0].chain_id) return;
    for (const r of rows) {
      const now = r === rows[0] ? null : await this.node.blockIdAt(r.height);
      if (r !== rows[0] && now === r.chain_id) continue;
      this.ledger.reopen(r.id);
      this.log(`block ${r.height} ${r.id.slice(0, 16)} is looked at again: the block that replaced it, ${r.chain_id.slice(0, 16)}, is no longer at that height`);
    }
  }

  // Compares the decoded bytes: an address in capital letters is the same address.
  private neverPaid(address: string): boolean {
    return equal(decodeAddress(this.cfg.params, address), this.reserve);
  }

  // A ledger from before the check in onAuthorize can hold credits for the reserve. They stay and are never signed.
  private heldBack(address: string, bal: bigint): boolean {
    if (!this.neverPaid(address)) return false;
    if (!this.heldLogged.has(address)) {
      this.heldLogged.add(address);
      this.log(`payout held back: ${formatLmeow(bal)} LMEOW credited to the reserve address ${address}, which no transfer can pay. The credits stay in the ledger`);
    }
    return true;
  }

  // Judges the stored bytes of a payout by core's own rules, without the chain. never: core refuses the
  // recipient itself, on every chain and at every height. damaged: anything else that is wrong with the
  // bytes. The txid covers every byte, the signature too, so a changed byte always shows.
  private judgeBytes(p: PayoutRow): { never: string | null; damaged: string | null } {
    const damaged = (why: string) => ({ never: null, damaged: why });
    try {
      const tx = parseTx(fromHex(p.hex));
      if (toHex(txId(tx)) !== p.txid) return damaged('they do not give its txid');
      if (tx.type === 1 || tx.type === 4) return damaged('they are not a payment');
      if (tx.nonce !== p.nonce) return damaged(`they carry nonce ${tx.nonce}`);
      if (!equal(tx.to, decodeAddress(this.cfg.params, p.address))) return damaged('they pay another address');
      if (tx.amount + tx.fee !== BigInt(p.amount)) return damaged('they carry another amount');
      checkTxStateless(this.cfg.params, tx);
      return { never: null, damaged: null };
    } catch (e) {
      if (e instanceof ConsensusError && NEVER_PAID_CODES.has(e.code)) return { never: e.code, damaged: null };
      return damaged(safeText((e as Error)?.message));
    }
  }

  // True when every row at this nonce is failed because core never allows its recipient.
  private freedNonce(nonce: number): boolean {
    const rows = this.ledger.payoutsAtNonce(nonce);
    return rows.length > 0 && rows.every((r) => r.status === 'failed' && (r.proof ?? '').startsWith(NEVER_VALID));
  }

  // One must act line a minute for payouts that do not move.
  private sayStuck(line: string): void {
    const now = this.now();
    if (loggedRecently(this.stuckLoggedAt, now)) return;
    this.stuckLoggedAt = now;
    this.log(`MUST ACT: ${line}`);
  }

  private countNotTaken(p: PayoutRow, why: string): void {
    const n = (this.notTaken.get(p.txid) ?? 0) + 1;
    this.notTaken.set(p.txid, n);
    if (n < STUCK_PASSES) return;
    const behind = this.ledger.outstandingPayouts().filter((o) => o.nonce > p.nonce).length;
    this.sayStuck(
      `the node did not take payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} in ${n} passes in a row (${why}). ${behind} signed payouts and every new one wait behind it. ` +
        'The row keeps its nonce and is sent again every pass. See "A payout the node does not take" in src/pool/README.md',
    );
  }

  private taken(p: PayoutRow): void {
    this.notTaken.delete(p.txid);
    this.delivered = true;
  }

  private async payouts(): Promise<void> {
    if (!(await this.ledgerMatches())) return;
    if (this.stopAt !== null) this.sayStuck(this.stopAt.line);
    if (!(await this.resolveOutstanding())) return;
    if (this.stopAt !== null) return;

    // An address whose payout left the blocks in a reorg gets nothing new until that one is settled.
    const held = new Set(this.ledger.outstandingPayouts().filter((p) => this.backInMempool.has(p.txid)).map((p) => p.address));
    const due = this.ledger.dueBalances(this.cfg.payoutThreshold).filter(([address, bal]) => !held.has(address) && !this.heldBack(address, bal));
    if (due.length === 0) return;

    const acct = await this.node.account(this.address);
    const outstanding = this.ledger.outstandingPayouts();
    let nonce = acct.pendingNonce;
    let spendable = BigInt(acct.balance);
    for (const p of outstanding) {
      nonce = Math.max(nonce, p.nonce + 1);
      if (p.nonce >= acct.nonce) spendable -= BigInt(p.amount);
    }

    // Type 2 needs the pool's key on chain, or a type 0 of ours with a lower
    // nonce still waiting, which then stores the key first.
    this.keyKnown = acct.keyKnown;
    let keyComing = acct.keyKnown || outstanding.some((p) => p.nonce >= acct.nonce && p.hex.slice(2, 4) === '00');
    for (let at = 0; at < due.length; at += PAYOUTS_PER_ROUND) {
      if (this.closing) return;
      // A transaction is judged by the height of the block that holds it: the tip plus 1.
      const nextHeight = (await this.node.status()).height + 1;
      const rows: { address: string; amount: string; fee: string; nonce: number; txid: string; hex: string; created: number }[] = [];
      let short = false;
      let slice = performance.now();
      for (const [address, bal] of due.slice(at, at + PAYOUTS_PER_ROUND)) {
        if (bal > spendable) {
          this.log(`payout round stopped: pool wallet holds ${formatLmeow(spendable)} LMEOW spendable, next payout needs ${formatLmeow(bal)}`);
          short = true;
          break;
        }
        // Shares, jobs and solved blocks get the thread between signatures.
        if (performance.now() - slice > SIGN_SLICE_MS) {
          await breathe();
          slice = performance.now();
        }
        // ROUND 10d FINDING, NOT FIXED: in the backup key era (kind 3) every signature holds the pool's
        // one thread for seconds (src/core/keys.ts: a backup signature takes a few seconds). The pause
        // above comes between signatures, not inside one, which breaks rule 7 (work for miners never
        // waits for bookkeeping). No network sets backupSwitchHeight today. Standing rule: no release
        // sets the backup switch before signing runs off this thread. Measured in
        // docs/design/MERGED_MINING_WP6_ROUND7.md, Round 10d.
        const kind: PayoutKind = payoutKind(this.cfg.params, nextHeight, keyComing);
        const { tx, fee } = signPayout(this.cfg.params, this.key, kind, nextHeight, nonce, decodeAddress(this.cfg.params, address), bal);
        // After a type 0 the key is coming, so the rest is type 2. Type 3 stays type 3.
        if (kind === 0) keyComing = true;
        rows.push({ address, amount: bal.toString(), fee: fee.toString(), nonce, txid: toHex(txId(tx)), hex: toHex(serializeTx(tx, true)), created: Math.floor(this.now() / 1000) });
        spendable -= bal;
        nonce++;
      }
      if (rows.length === 0) return;
      // Every row is on disk before its first broadcast. After a crash the same
      // signed bytes are re-sent, and one nonce can only ever be spent once.
      this.ledger.tx(() => {
        for (const r of rows) this.ledger.addPayout(r);
      });
      this.log(`payout round: ${rows.length} transfers signed, nonces ${rows[0].nonce} to ${rows[rows.length - 1].nonce}`);
      if (!(await this.resolveOutstanding(true)) || short) return;
    }
  }

  // True once the switch to the backup key lies deeper than the longest reorg. Until then a
  // payout refused for its era may still fit the chain after a reorg, so it is kept.
  private async eraSettled(): Promise<boolean> {
    const s = this.cfg.params.backupSwitchHeight;
    if (s === null) return false;
    // Round 10c: the node's settled answer for the block at the switch height, as everywhere else
    // (settledOf). A node without the field: more than maxReorgDepth confirmations, as before.
    const info = await this.node.blockAt(s);
    if (info === null) return false;
    return this.settledOf(info, info.confirmations);
  }

  // Returns true when no signed payout is left waiting for broadcast.
  //
  // Round 9 (F2, F7): one nonce is one debt, and an unknown is never a no. A payout row is over
  // only when its own transaction is in a settled block, or when another transaction at the same
  // nonce is (judgeGone). Pruned, not found on a node that is behind, an error or a timeout leave
  // the row as it is and nothing goes back to a balance.
  // signedOnly: only the rows not sent yet, for the rounds after the first look of a pass.
  private async resolveOutstanding(signedOnly = false): Promise<boolean> {
    for (const p of this.ledger.outstandingPayouts()) {
      if (signedOnly && p.status !== 'signed') continue;
      if (this.stopAt !== null && p.nonce >= this.stopAt.nonce) return false;
      if (p.status === 'signed') {
        try {
          await this.node.sendTx(p.hex);
          this.taken(p);
          this.ledger.setPayoutStatus(p.txid, 'sent');
          this.log(`paid ${formatLmeow(BigInt(p.amount) - BigInt(p.fee))} LMEOW to ${p.address} nonce ${p.nonce} tx ${p.txid}`);
        } catch (e) {
          if (!(e instanceof NodeError)) {
            this.log(`payout tx ${p.txid.slice(0, 16)} not delivered, will retry: ${(e as Error).message}`);
            this.countNotTaken(p, safeText((e as Error)?.message));
            return false;
          }
          const t = await this.node.txLookup(p.txid);
          if (t.state === 'found') {
            this.notTaken.delete(p.txid);
            this.ledger.setPayoutStatus(p.txid, 'sent');
            continue;
          }
          const acct = await this.node.account(this.address);
          if (acct.nonce > p.nonce) {
            // The nonce is used. The row turns sent, and the next passes judge it (judgeGone).
            this.ledger.setPayoutStatus(p.txid, 'sent');
            continue;
          }
          if (e.code === 'wrong-era' && (await this.eraSettled())) {
            // The switch is deeper than any reorg, so these bytes can never be mined. The balance goes back to the miner.
            this.ledger.setPayoutFailed(p.txid, 'wrong-era');
            this.log(`payout tx ${p.txid.slice(0, 16)} failed: it was signed for the other key era. ${p.address} keeps the balance and is paid in the next round`);
            continue;
          }
          this.log(`payout tx ${p.txid.slice(0, 16)} refused by node, will retry: ${e.code} ${e.message}`);
          this.countNotTaken(p, `${e.code} ${e.message}`);
          return false;
        }
      } else {
        // An error or a timeout is an unknown: the row stays, and its bytes still go out again below.
        const t = await this.node.txLookup(p.txid).catch(() => null);
        if (t !== null && t.state === 'found') this.notTaken.delete(p.txid);
        if (t !== null && t.state === 'found' && t.height !== null) {
          this.goneSince.delete(p.txid);
          if (t.confirmations >= this.cfg.confirmations && this.settledOf(t, t.confirmations)) {
            this.ledger.setPayoutStatus(p.txid, 'confirmed');
            this.backInMempool.delete(p.txid);
          }
          continue;
        }
        if (t !== null && t.state === 'found') continue; // in the mempool
        const acct = await this.node.account(this.address);
        if (acct.nonce <= p.nonce) {
          // Round 9 (F9): nothing used the nonce, so the same bytes go out again, whatever /tx said
          // (missing, pruned, an error). One nonce is spent once, so this is always safe.
          this.goneSince.delete(p.txid);
          try {
            await this.node.sendTx(p.hex);
            this.taken(p);
            this.log(`payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} sent again: the node did not show it`);
          } catch (e) {
            this.log(`payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} not taken when sent again, it is sent again next pass: ${(e as Error)?.message}`);
            this.countNotTaken(p, safeText((e as Error)?.message));
          }
          continue;
        }
        if (t === null) continue;
        await this.judgeGone(p, t.state);
      }
    }
    return this.ledger.outstandingPayouts().every((p) => p.status !== 'signed');
  }

  // A sent payout the node does not show while its nonce is used. Failed only on proof that another
  // transaction holds the nonce in a settled block: the node keeps every transaction (it answers
  // missing, not pruned), the nonce was already used at a tip the pool noted, and that tip block is
  // now settled with the same id. Another row of the pool at the same nonce that the node shows in a
  // block is the transfer that was mined: it turns confirmed, so the amount is owed once.
  private async judgeGone(p: PayoutRow, state: 'missing' | 'pruned'): Promise<void> {
    const now = this.now();
    if (state === 'pruned') {
      if (!loggedRecently(this.prunedLoggedAt.get(p.txid) ?? null, now)) {
        this.prunedLoggedAt.set(p.txid, now);
        this.log(
          `MUST ACT: payout nonce ${p.nonce} tx ${p.txid.slice(0, 16)} to ${p.address} is not shown by the node, which prunes old transactions, and its nonce is used. ` +
            'The pool cannot tell whether this transfer or another one used the nonce, so the row stays open and nothing goes back to a balance. ' +
            'See "The node must keep every block" in src/pool/README.md',
        );
      }
      return;
    }
    const st = await this.node.status();
    const seen = this.goneSince.get(p.txid);
    if (!seen) {
      const id = await this.node.blockIdAt(st.height);
      if (id !== null) this.goneSince.set(p.txid, { height: st.height, id });
      return;
    }
    const info = await this.node.blockAt(seen.height);
    if (info === null || info.id !== seen.id) {
      // The chain moved under the noted tip: note the tip again.
      this.goneSince.delete(p.txid);
      return;
    }
    if (!this.settledOf(info, info.confirmations)) return;
    let proof = `settled-tip:${seen.height}:${seen.id}`;
    for (const other of this.ledger.payoutsAtNonce(p.nonce)) {
      if (other.txid === p.txid) continue;
      const o = await this.node.txLookup(other.txid);
      if (o.state === 'found' && o.height !== null) {
        this.ledger.setPayoutStatus(other.txid, 'confirmed');
        proof = `tx:${other.txid}`;
        this.log(`payout nonce ${p.nonce}: tx ${other.txid.slice(0, 16)} to ${other.address} is the one in the chain, it is confirmed`);
      }
    }
    // Round 10 (L2): the failed mark carries its proof, so it is never judged again.
    this.ledger.setPayoutFailed(p.txid, proof);
    this.goneSince.delete(p.txid);
    this.log(`payout tx ${p.txid.slice(0, 16)} failed: nonce ${p.nonce} is held by another transaction in a settled block. ${p.address} keeps the balance`);
  }

  // For src/pool/fill.ts, the repair for a signed payout to a recipient core never allows. No block can
  // ever hold those bytes, so the row turns failed with the proof never-valid:<code>. When signed payouts
  // wait above its nonce, a transfer of 1 paw to the pool's own address takes the nonce, so the waiting
  // rows can go out with their stored bytes. The mark and the fill are one write, before anything is
  // sent. Safe to run again at any point. Throws with the reason when nothing may be done.
  async fillNeverPaid(txid: string): Promise<string> {
    const row = this.ledger.recentPayouts(1_000_000).find((r) => r.txid === txid);
    if (!row) throw new Error(`the ledger holds no payout with tx ${txid}`);
    const j = this.judgeBytes(row);
    if (j.damaged !== null) throw new Error(`the stored bytes of payout nonce ${row.nonce} are damaged (${j.damaged}). The transfer as it was signed may still be on some node. Nothing is changed`);
    if (j.never === null) throw new Error(`payout nonce ${row.nonce} to ${row.address} is a transfer the network allows, so it stays owed at its nonce. Nothing is changed`);
    if (row.status === 'confirmed') throw new Error(`payout nonce ${row.nonce} is marked confirmed. Nothing is changed`);
    if (!(await this.ledgerMatches(false, true))) throw new Error(`the ledger does not match the node's best chain: ${this.ledgerFault}. Nothing is changed`);
    const proof = `${NEVER_VALID}${j.never}`;
    const name = `payout nonce ${row.nonce} tx ${txid.slice(0, 16)}`;
    const acct = await this.node.account(this.address);
    const same = this.ledger.payoutsAtNonce(row.nonce).filter((r) => r.txid !== txid && r.status !== 'failed');
    let fill = same[0];
    if (!fill) {
      const above = this.ledger.outstandingPayouts().filter((p) => p.nonce > row.nonce).length;
      if (above === 0 || acct.nonce > row.nonce) {
        this.ledger.setPayoutFailed(txid, proof);
        return `${name} is marked failed (${proof}). ${above === 0 ? 'No payout waits behind it, so the next payout takes its nonce' : 'Its nonce is used already'}. Nothing was sent`;
      }
      const nextHeight = (await this.node.status()).height + 1;
      const keyComing = this.ledger.outstandingPayouts().some((p) => p.nonce >= acct.nonce && p.nonce < row.nonce && p.hex.slice(2, 4) === '00');
      const kind = payoutKind(this.cfg.params, nextHeight, acct.keyKnown || keyComing);
      const amount = payoutFee(this.cfg.params, this.key, kind) + 1n;
      const { tx, fee } = signPayout(this.cfg.params, this.key, kind, nextHeight, row.nonce, this.key.address, amount);
      const id = toHex(txId(tx));
      this.ledger.tx(() => {
        this.ledger.setPayoutFailed(txid, proof);
        this.ledger.addPayout({ address: this.address, amount: amount.toString(), fee: fee.toString(), nonce: row.nonce, txid: id, hex: toHex(serializeTx(tx, true)), created: Math.floor(this.now() / 1000) });
      });
      fill = this.ledger.payoutsAtNonce(row.nonce).find((r) => r.txid === id)!;
    } else if (fill.status !== 'signed') return `${name} was filled before by tx ${fill.txid} (${fill.status}). Nothing was changed and nothing was sent`;
    const done = `${name} is marked failed (${proof}). Tx ${fill.txid} of 1 paw to the pool's own address takes nonce ${row.nonce}, fee ${fill.fee} paws`;
    try {
      await this.node.sendTx(fill.hex);
      this.ledger.setPayoutStatus(fill.txid, 'sent');
      return `${done}. The node took it`;
    } catch (e) {
      return `${done}. The node did not take it now (${safeText((e as Error)?.message)}), the pool sends it at its next start`;
    }
  }

  // Bytes that must not go out or be signed again are refused here, for the repair tools.
  private refuseBadBytes(row: PayoutRow): void {
    const j = this.judgeBytes(row);
    if (j.never !== null) throw new Error(`payout nonce ${row.nonce} goes to ${row.address}, which every node refuses (${j.never}). Use: node src/pool/fill.ts --config <file> --txid ${row.txid}`);
    if (j.damaged !== null) throw new Error(`the stored bytes of payout nonce ${row.nonce} are damaged (${j.damaged}). The transfer as it was signed may still be on some node`);
  }

  // Round 9 (F10): the repair for a confirmed payout the node does not know. Sends the row's stored
  // bytes to the node and opens the row again (sent), so the pool follows it from then on. The debt
  // stands either way: the books assume the bytes land. Returns the node's answer in words.
  async resendStored(txid: string): Promise<string> {
    const row = this.ledger.recentPayouts(1_000_000).find((r) => r.txid === txid);
    if (!row) throw new Error(`the ledger holds no payout with tx ${txid}`);
    if (row.status === 'failed') throw new Error(`payout tx ${txid.slice(0, 16)} is failed: its nonce is held by another transfer in a settled block. Nothing is sent`);
    this.refuseBadBytes(row);
    this.ledger.unmarkFinalPayout(txid);
    this.ledger.setPayoutStatus(txid, 'sent');
    try {
      await this.node.sendTx(row.hex);
      return `the node took payout nonce ${row.nonce} to ${row.address}`;
    } catch (e) {
      return `the node did not take payout nonce ${row.nonce} now (${(e as Error)?.message}). The row is open: the pool follows it and sends it again while its nonce is unused`;
    }
  }

  // Round 9 (F7): the one safe repair for a nonce gap the pool cannot fill with stored bytes. Signs
  // a transfer again AT THE SAME NONCE for the recipient and amount of the newest row there, at
  // today's fee and kind, and stores it as a new signed row. At most one transfer per nonce can be
  // mined, and judgeGone keeps the debt on whichever one is. Throws with the reason when it cannot.
  async resignAtNonce(nonce: number): Promise<PayoutRow> {
    if (!Number.isSafeInteger(nonce) || nonce < 0) throw new Error('the nonce must be a whole number from 0');
    const rows = this.ledger.payoutsAtNonce(nonce);
    if (rows.length === 0) throw new Error(`the ledger holds no transfer at nonce ${nonce}, so the recipient and amount are unknown`);
    const last = rows[rows.length - 1];
    if (rows.some((r) => r.status !== 'failed')) throw new Error(`nonce ${nonce} already has a row that is not failed (${last.txid.slice(0, 16)}, ${last.status}). Nothing is signed`);
    this.refuseBadBytes(last);
    const acct = await this.node.account(this.address);
    if (acct.nonce > nonce) throw new Error(`the node's next nonce is ${acct.nonce}, nonce ${nonce} is used. Nothing is signed`);
    const nextHeight = (await this.node.status()).height + 1;
    const keyComing = this.ledger.outstandingPayouts().some((p) => p.nonce >= acct.nonce && p.nonce < nonce && p.hex.slice(2, 4) === '00');
    const kind = payoutKind(this.cfg.params, nextHeight, acct.keyKnown || keyComing);
    const { tx, fee } = signPayout(this.cfg.params, this.key, kind, nextHeight, nonce, decodeAddress(this.cfg.params, last.address), BigInt(last.amount));
    const txid = toHex(txId(tx));
    if (rows.some((r) => r.txid === txid)) {
      // The same bytes as a stored row: that row is sent again.
      this.ledger.setPayoutStatus(txid, 'signed');
    } else {
      this.ledger.addPayout({ address: last.address, amount: last.amount, fee: fee.toString(), nonce, txid, hex: toHex(serializeTx(tx, true)), created: Math.floor(this.now() / 1000) });
    }
    this.log(`payout nonce ${nonce} signed again for ${last.address}, tx ${txid.slice(0, 16)}, the old row ${last.txid.slice(0, 16)} stays failed`);
    return this.ledger.payoutsAtNonce(nonce).find((r) => r.txid === txid)!;
  }

  stats(): Record<string, unknown> {
    const nowS = Math.floor(this.now() / 1000);
    const span = Math.max(1, Math.min(HASHRATE_WINDOW_S, nowS - Math.floor(this.startedAt / 1000)));
    let work = 0;
    // Count only shares from this run. Shares from before a restart would be divided by the short time since start.
    const since = Math.max(nowS - HASHRATE_WINDOW_S, Math.floor(this.startedAt / 1000));
    const byAddr = this.ledger.workSince(since);
    for (const w of byAddr.values()) work += w;
    const online = new Map<string, string[]>();
    for (const c of this.conns.values()) {
      if (!this.working(c) || !c.address) continue;
      online.set(c.address, [...(online.get(c.address) ?? []), c.worker]);
    }
    return {
      network: this.cfg.params.name,
      poolAddress: this.address,
      height: this.tpl?.height ?? null,
      nodeOkAt: this.nodeOkAt ? Math.floor(this.nodeOkAt / 1000) : null,
      networkDifficulty: this.tpl?.difficulty.toString() ?? null,
      hashrate: work / span,
      hashrateWindowSeconds: span,
      minersOnline: online.size,
      workersOnline: this.onlineCount(),
      miners: [...online].map(([address, workers]) => ({
        address,
        workers,
        hashrate: (byAddr.get(address) ?? 0) / span,
        balance: formatLmeow(this.ledger.balanceOf(address)),
      })),
      blocks: this.ledger.blockCounts(),
      recentBlocks: this.ledger.recentBlocks(10).map((b) => ({
        height: b.height,
        id: b.block_id,
        status: b.status,
        confirmations: b.confirmations,
        reward: formatLmeow(BigInt(b.reward)),
        foundAt: b.found_at,
      })),
      recentPayouts: this.ledger.recentPayouts(10).map((p) => ({
        address: p.address,
        amount: formatLmeow(BigInt(p.amount) - BigInt(p.fee)),
        txid: p.txid,
        nonce: p.nonce,
        status: p.status,
        createdAt: p.created,
      })),
      feePercent: this.cfg.feeBps / 100,
      pplnsBlocks: this.cfg.pplnsBlocks,
      payoutThreshold: formatLmeow(this.cfg.payoutThreshold),
      // The fee of the kind the pool would sign now. The template's height is the next block.
      payoutTxFee: formatLmeow(payoutFee(this.cfg.params, this.key, payoutKind(this.cfg.params, this.tpl?.height ?? 0, this.keyKnown))),
      firstPayoutTxFee: formatLmeow(payoutFee(this.cfg.params, this.key, 0)),
      repeatPayoutTxFee: formatLmeow(payoutFee(this.cfg.params, this.key, 2)),
      backupPayoutTxFee: formatLmeow(payoutFee(this.cfg.params, this.key, 3)),
      poolKeyKnown: this.keyKnown,
      confirmations: this.cfg.confirmations,
      shareTargetSeconds: this.cfg.shareTargetSeconds,
      minerPort: this.minerPort,
      startDifficulty: this.cfg.startDifficulty,
      // Round 10: the owner's alarm station tells the pool's own blocks from others by this list. Added
      // last, so every field above stays byte for byte as it was. A read that fails leaves it out.
      ...this.foundField(),
    };
  }

  private foundField(): { found?: [number, string][] } {
    try {
      if (!this.tpl) return {};
      const tip = this.tpl.height - 1;
      return { found: foundPairs(this.ledger.blocksAbove(tip - FOUND_WINDOW, 2 * FOUND_WINDOW), tip) };
    } catch {
      return {};
    }
  }
}
