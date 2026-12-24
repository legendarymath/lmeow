import { createServer as createTcpServer } from 'node:net';
import type { Server as TcpServer, Socket } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import {
  decodeAddress,
  encodeAddress,
  equal,
  founderKeys,
  fromHex,
  isValidAddress,
  parseHeader,
  powHash,
  powMeetsTarget,
  serializeHeader,
  serializeTx,
  toHex,
  txId,
  blockId,
} from '../core/index.ts';
import type { BlockHeader, WalletKey } from '../core/index.ts';
import type { PoolConfig } from './config.ts';
import { Ledger } from './ledger.ts';
import { NodeClient, NodeError } from './node-client.ts';
import { retarget } from './vardiff.ts';
import type { VardiffWindow } from './vardiff.ts';
import { startStatusServer } from './status.ts';
import { payoutFee, payoutKind, signPayout } from './payout-tx.ts';
import type { PayoutKind } from './payout-tx.ts';
import { EXTRANONCE2_SIZE, leInt, notifyParts, shareTarget, stratumDifficultyOfBlock, workOfTarget } from './stratum.ts';
import type { NotifyParts } from './stratum.ts';

const MAX_LINE = 4096;
// Jobs each connection keeps, with the difficulty it was sent at. Only that
// connection's own messages and new templates add to its list.
const JOBS_PER_CONN = 64;
const TEMPLATE_MAX_AGE_MS = 30_000;
const HASHRATE_WINDOW_S = 600;
const NTIME_AHEAD_S = 60;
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
}
export const DEFAULT_LIMITS: PoolLimits = {
  submitBurst: 100,
  submitPerSecond: 50,
  ipInvalidLimit: 1000,
  ipWindowMs: 60_000,
  banMs: 60_000,
};

export interface Template {
  seq: number;
  templateId: string;
  header: BlockHeader;
  height: number;
  difficulty: bigint;
  reward: bigint;
  prevIdHex: string;
  fetchedAt: number;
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
  submitAt: number;
  invalidStreak: number;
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
  // Every node refuses a transfer to the reserve for good (core/state.ts, to-reserve).
  // It is the only address that core refuses as a recipient.
  private reserve: Uint8Array;
  // Addresses that already have their held back line in the log of this run.
  private heldLogged = new Set<string>();
  // The newest job made, handed to a connection that starts work.
  private lastJob: Job | null = null;
  private connSeq = 0;
  private jobSeq = 0;
  private tplSeq = 0;
  private extranonceBase = randomBytes(4).readUInt32BE(0);
  private instance = randomBytes(8);
  private timers: NodeJS.Timeout[] = [];
  private polling: Promise<void> | null = null;
  private nodeOkAt = 0;
  private refreshing: Promise<unknown> = Promise.resolve();
  private settleChain: Promise<void> = Promise.resolve();
  private settleQueued: Promise<void> | null = null;
  private startedAt = 0;
  // Last value the node reported, for the status page only. Payouts ask the node each round.
  private keyKnown = false;
  // Further solutions for a height the pool already won would only be siblings
  // that orphan each other, so they count as shares and are not sent.
  private solvedHeight = -1;
  tpl: Template | null = null;

  constructor(cfg: PoolConfig, opts: PoolOptions = {}) {
    this.cfg = cfg;
    this.node = new NodeClient(cfg.nodeUrl);
    this.key = cfg.key;
    this.address = encodeAddress(cfg.params, this.key.address);
    this.reserve = founderKeys(cfg.params).reserveAddress;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((line) => console.log(`${new Date().toISOString()} ${line}`));
    this.limits = { ...DEFAULT_LIMITS, ...opts.limits };
  }

  get minerPort(): number {
    const a = this.tcp.address();
    return typeof a === 'object' && a ? a.port : 0;
  }

  get statusPort(): number {
    const a = this.http.address();
    return typeof a === 'object' && a ? a.port : 0;
  }

  async start(): Promise<void> {
    this.ledger = new Ledger(this.cfg.dataDir);
    this.startedAt = this.now();
    await this.refreshTemplate();

    this.tcp = createTcpServer((s) => this.onConnection(s));
    this.tcp.maxConnections = 10_000;
    await new Promise<void>((res, rej) => {
      this.tcp.once('error', rej);
      this.tcp.listen(this.cfg.minerPort, this.cfg.bindHost, () => res());
    });
    this.http = await startStatusServer(this, this.cfg.bindHost, this.cfg.statusPort);

    this.timers.push(setInterval(() => void this.poll().catch((e) => this.log(`node poll failed: ${(e as Error).message}`)), this.cfg.pollMs));
    this.timers.push(setInterval(() => {
      this.vardiffTick();
      this.sweep();
    }, 5000));
    this.log(`pool ${this.address} on ${this.cfg.params.name}, stratum+tcp://${this.cfg.bindHost}:${this.minerPort}, status http://${this.cfg.bindHost}:${this.statusPort}/`);
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const c of this.conns.values()) c.socket.destroy();
    await Promise.allSettled([this.polling, this.settleChain, this.refreshing]);
    await new Promise<void>((res) => this.tcp.close(() => res()));
    this.http.closeAllConnections();
    await new Promise<void>((res) => this.http.close(() => res()));
    this.ledger.close();
  }

  // Template fetches run one at a time in call order, so a fetch started
  // after a block is accepted always lands last and wins.
  refreshTemplate(): Promise<boolean> {
    const next = this.refreshing.then(() => this.fetchTemplate());
    this.refreshing = next.catch(() => false);
    return next;
  }

  private async fetchTemplate(): Promise<boolean> {
    const t = await this.node.template(this.address);
    const header = parseHeader(fromHex(t.headerHex));
    const prevIdHex = toHex(header.prevId);
    const tipChanged = !this.tpl || this.tpl.prevIdHex !== prevIdHex;
    const sameWork = !tipChanged && toHex(serializeHeader(this.tpl!.header)) === t.headerHex && this.tpl!.templateId === t.templateId;
    if (sameWork) {
      this.tpl!.fetchedAt = this.now();
      return false;
    }
    this.tpl = {
      seq: ++this.tplSeq,
      templateId: t.templateId,
      header,
      height: t.height,
      difficulty: BigInt(t.difficulty),
      reward: BigInt(t.reward),
      prevIdHex,
      fetchedAt: this.now(),
    };
    if (this.solvedHeight >= t.height) this.solvedHeight = t.height - 1;
    const job = this.makeJob();
    for (const c of this.conns.values()) {
      if (!this.working(c)) continue;
      this.sendNotify(c, job, tipChanged);
    }
    if (tipChanged) this.log(`new job for height ${t.height}, network difficulty ${t.difficulty}, pushed to ${this.onlineCount()} miners`);
    return tipChanged;
  }

  poll(): Promise<void> {
    if (!this.polling) {
      this.polling = (async () => {
        const st = await this.node.status();
        this.nodeOkAt = this.now();
        const stale = !this.tpl || st.tipId !== this.tpl.prevIdHex;
        if (stale || this.now() - this.tpl!.fetchedAt > TEMPLATE_MAX_AGE_MS) await this.refreshTemplate();
        if (stale) await this.settle();
      })().finally(() => {
        this.polling = null;
      });
    }
    return this.polling;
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
      invalidStreak: 0,
      accepted: 0,
      rejected: 0,
    };
    this.conns.set(id, c);
    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    socket.setTimeout(10 * 60_000, () => socket.destroy());
    socket.on('data', (chunk: string) => this.onData(c, chunk));
    socket.on('error', () => {});
    socket.on('close', () => {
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
  }

  private reply(c: Conn, id: unknown, result: unknown, error: StratumError | null = null): void {
    this.send(c, { id, result, error });
  }

  private onData(c: Conn, chunk: string): void {
    c.buf += chunk;
    let nl: number;
    while ((nl = c.buf.indexOf('\n')) >= 0) {
      const line = c.buf.slice(0, nl).trim();
      c.buf = c.buf.slice(nl + 1);
      if (line.length > MAX_LINE) return this.drop(c, 'line too long');
      if (line) this.onLine(c, line);
      if (c.socket.destroyed) return;
    }
    if (c.buf.length > MAX_LINE) this.drop(c, 'line too long');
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
  private countInvalid(c: Conn): void {
    const now = this.now();
    let r = this.ipInvalid.get(c.ip);
    if (!r || now - r.since >= this.limits.ipWindowMs) {
      r = { since: now, invalid: 0 };
      this.ipInvalid.set(c.ip, r);
    }
    r.invalid++;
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
  }

  // Token bucket per connection. False when the connection sends shares faster than any miner should.
  private takeSubmitToken(c: Conn): boolean {
    const now = this.now();
    const elapsed = Math.max(0, now - c.submitAt);
    c.submitAt = now;
    c.submitTokens = Math.min(this.limits.submitBurst, c.submitTokens + (elapsed * this.limits.submitPerSecond) / 1000);
    if (c.submitTokens < 1) return false;
    c.submitTokens -= 1;
    return true;
  }

  private onLine(c: Conn, line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      this.reply(c, null, null, err(20, 'each line must be one JSON object'));
      return this.countInvalid(c);
    }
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
        this.reply(c, id, null, err(20, `method ${String(msg?.method).slice(0, 40)} is not supported`));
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
    if (this.isReserve(address)) {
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
    const d = Number(p[0]);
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
    if (!this.takeSubmitToken(c)) {
      c.rejected++;
      this.reply(c, id, null, err(20, `too many shares, at most ${this.limits.submitPerSecond} a second`));
      return this.countInvalid(c);
    }
    const e = this.checkShare(c, p);
    if (e) {
      c.rejected++;
      this.reply(c, id, null, e);
      if (e[0] !== 21 && e[0] !== 22) this.countInvalid(c);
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
    const target = shareTarget(difficulty);
    if (leInt(hash) > target) return err(23, `low difficulty share, above the target for difficulty ${difficulty}`);

    seen.add(key);
    c.invalidStreak = 0;
    const shareId = this.ledger.addShare(user.address, user.worker, workOfTarget(target), job.tpl.height, Math.floor(this.now() / 1000));
    c.window.shares++;
    if (job.tpl.height > this.solvedHeight && powMeetsTarget(hash, job.tpl.difficulty)) void this.submitBlock(job, header, shareId, user);
    this.checkVardiff(c);
    return null;
  }

  // The height is claimed before the node answers, so a second solution that
  // arrives while the first is in flight is kept as a share only.
  private async submitBlock(job: Job, header: BlockHeader, shareId: number, user: User): Promise<void> {
    const before = this.solvedHeight;
    this.solvedHeight = job.tpl.height;
    let res: { accepted: boolean; blockId?: string; error?: string };
    try {
      res = await this.node.submit(job.tpl.templateId, toHex(serializeHeader(header)));
    } catch (e) {
      res = { accepted: false, error: (e as Error).message };
    }
    if (!res.accepted) {
      if (this.solvedHeight === job.tpl.height) this.solvedHeight = before;
      this.log(`block at height ${job.tpl.height} from ${user.address.slice(0, 16)}.. refused by node: ${res.error}`);
      return;
    }
    const id = res.blockId ?? toHex(blockId(header));
    this.ledger.addBlock(id, job.tpl.height, job.tpl.reward, shareId, Math.floor(this.now() / 1000));
    this.log(`BLOCK ${job.tpl.height} ${id} found by ${user.address.slice(0, 16)}../${user.worker}, reward ${formatLmeow(job.tpl.reward)} LMEOW`);
    void this.refreshTemplate()
      .then(() => this.settle())
      .catch((e) => this.log(`job refresh after block failed: ${(e as Error).message}`));
  }

  private clampDifficulty(d: number): number {
    const max = this.tpl ? stratumDifficultyOfBlock(this.tpl.difficulty) : Infinity;
    return Math.max(this.cfg.minDifficulty, Math.min(d, max));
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
    const st = await this.node.status();
    for (const b of this.ledger.openBlocks()) {
      const depth = st.height - b.height + 1;
      if (b.status === 'orphaned' && depth >= this.cfg.confirmations) continue;
      const id = await this.node.blockIdAt(b.height);
      if (id === null) continue;
      if (id !== b.block_id) {
        if (b.status !== 'orphaned') this.log(`block ${b.height} ${b.block_id.slice(0, 16)} is no longer on the best chain, it pays nobody`);
        this.ledger.setBlockState(b.block_id, 'orphaned', 0);
      } else if (depth >= this.cfg.confirmations) {
        if (this.ledger.creditBlock(b.block_id, depth, this.cfg.feeBps, this.cfg.pplnsWindow)) {
          this.log(`block ${b.height} matured at ${depth} confirmations, credited ${this.ledger.creditsFor(b.block_id).size} miners`);
        }
      } else {
        this.ledger.setBlockState(b.block_id, 'pending', depth);
      }
    }
    await this.payouts();
  }

  // Compares the decoded bytes. An address in capital letters is the same address.
  private isReserve(address: string): boolean {
    return equal(decodeAddress(this.cfg.params, address), this.reserve);
  }

  // A ledger from before this check can hold credits for the reserve. They stay in the ledger and are never signed.
  private heldBack(address: string, bal: bigint): boolean {
    if (!this.isReserve(address)) return false;
    if (!this.heldLogged.has(address)) {
      this.heldLogged.add(address);
      this.log(`payout held back: ${formatLmeow(bal)} LMEOW credited to the reserve address ${address}, which no transfer can pay. The credits stay in the ledger`);
    }
    return true;
  }

  private async payouts(): Promise<void> {
    if (!(await this.resolveOutstanding())) return;

    const due = [...this.ledger.balances()]
      .filter(([address, bal]) => bal >= this.cfg.payoutThreshold && !this.heldBack(address, bal))
      .sort((a, b) => (a[0] < b[0] ? -1 : 1));
    if (due.length === 0) return;

    const acct = await this.node.account(this.address);
    // A transaction is judged by the height of the block that holds it: the tip plus 1.
    const nextHeight = (await this.node.status()).height + 1;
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
    const keyComing = outstanding.some((p) => p.nonce >= acct.nonce && p.hex.slice(2, 4) === '00');
    let kind: PayoutKind = payoutKind(this.cfg.params, nextHeight, acct.keyKnown || keyComing);
    const rows: { address: string; amount: string; fee: string; nonce: number; txid: string; hex: string; created: number }[] = [];
    for (const [address, bal] of due) {
      if (bal > spendable) {
        this.log(`payout round stopped: pool wallet holds ${formatLmeow(spendable)} LMEOW spendable, next payout needs ${formatLmeow(bal)}`);
        break;
      }
      const { tx, fee } = signPayout(this.cfg.params, this.key, kind, nextHeight, nonce, decodeAddress(this.cfg.params, address), bal);
      // After a type 0 the key is coming, so the rest of the round is type 2. Type 3 stays type 3.
      if (kind === 0) kind = 2;
      rows.push({ address, amount: bal.toString(), fee: fee.toString(), nonce, txid: toHex(txId(tx)), hex: toHex(serializeTx(tx, true)), created: Math.floor(this.now() / 1000) });
      spendable -= bal;
      nonce++;
    }
    if (rows.length === 0) return;
    // Every row is on disk before the first broadcast. After a crash the same
    // signed bytes are re-sent, and one nonce can only ever be spent once.
    this.ledger.tx(() => {
      for (const r of rows) this.ledger.addPayout(r);
    });
    this.log(`payout round: ${rows.length} transfers signed, nonces ${rows[0].nonce} to ${rows[rows.length - 1].nonce}`);
    await this.resolveOutstanding();
  }

  // True once the switch to the backup key lies deeper than the longest reorg. Until then a
  // payout refused for its era may still fit the chain after a reorg, so it is kept.
  private async eraSettled(): Promise<boolean> {
    const s = this.cfg.params.backupSwitchHeight;
    if (s === null) return false;
    const tip = (await this.node.status()).height;
    return tip >= s + this.cfg.params.maxReorgDepth;
  }

  // Returns true when no signed payout is left waiting for broadcast.
  private async resolveOutstanding(): Promise<boolean> {
    for (const p of this.ledger.outstandingPayouts()) {
      if (p.status === 'signed') {
        try {
          await this.node.sendTx(p.hex);
          this.ledger.setPayoutStatus(p.txid, 'sent');
          this.log(`paid ${formatLmeow(BigInt(p.amount) - BigInt(p.fee))} LMEOW to ${p.address} nonce ${p.nonce} tx ${p.txid}`);
        } catch (e) {
          if (!(e instanceof NodeError)) {
            this.log(`payout tx ${p.txid.slice(0, 16)} not delivered, will retry: ${(e as Error).message}`);
            return false;
          }
          if (await this.node.tx(p.txid)) {
            this.ledger.setPayoutStatus(p.txid, 'sent');
            continue;
          }
          const acct = await this.node.account(this.address);
          if (acct.nonce > p.nonce) {
            this.ledger.setPayoutStatus(p.txid, 'failed');
            this.log(`payout tx ${p.txid.slice(0, 16)} failed: nonce ${p.nonce} was used by another transaction. ${p.address} keeps the balance`);
            continue;
          }
          if (e.code === 'wrong-era' && (await this.eraSettled())) {
            // The switch is deeper than any reorg, so these bytes can never be mined. The balance goes back to the miner.
            this.ledger.setPayoutStatus(p.txid, 'failed');
            this.log(`payout tx ${p.txid.slice(0, 16)} failed: it was signed for the other key era. ${p.address} keeps the balance and is paid in the next round`);
            continue;
          }
          this.log(`payout tx ${p.txid.slice(0, 16)} refused by node, will retry: ${e.code} ${e.message}`);
          return false;
        }
      } else {
        const t = await this.node.tx(p.txid);
        if (t && t.height !== null && t.confirmations >= this.cfg.confirmations) {
          this.ledger.setPayoutStatus(p.txid, 'confirmed');
        } else if (!t) {
          const acct = await this.node.account(this.address);
          this.ledger.setPayoutStatus(p.txid, acct.nonce > p.nonce ? 'failed' : 'signed');
        }
      }
    }
    return this.ledger.outstandingPayouts().every((p) => p.status !== 'signed');
  }


  stats(): Record<string, unknown> {
    const nowS = Math.floor(this.now() / 1000);
    const span = Math.max(1, Math.min(HASHRATE_WINDOW_S, nowS - Math.floor(this.startedAt / 1000)));
    const byAddr = new Map<string, bigint>();
    let work = 0n;
    // Count only shares from this run. Shares from before a restart would be divided by the short time since start.
    const since = Math.max(nowS - HASHRATE_WINDOW_S, Math.floor(this.startedAt / 1000));
    for (const s of this.ledger.sharesSince(since)) {
      const d = BigInt(s.difficulty);
      work += d;
      byAddr.set(s.address, (byAddr.get(s.address) ?? 0n) + d);
    }
    const online = new Map<string, string[]>();
    for (const c of this.conns.values()) {
      if (!this.working(c) || !c.address) continue;
      online.set(c.address, [...(online.get(c.address) ?? []), c.worker]);
    }
    const balances = this.ledger.balances();
    return {
      network: this.cfg.params.name,
      poolAddress: this.address,
      height: this.tpl?.height ?? null,
      nodeOkAt: this.nodeOkAt ? Math.floor(this.nodeOkAt / 1000) : null,
      networkDifficulty: this.tpl?.difficulty.toString() ?? null,
      hashrate: Number(work) / span,
      hashrateWindowSeconds: span,
      minersOnline: online.size,
      workersOnline: this.onlineCount(),
      miners: [...online].map(([address, workers]) => ({
        address,
        workers,
        hashrate: Number(byAddr.get(address) ?? 0n) / span,
        balance: formatLmeow(balances.get(address) ?? 0n),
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
      pplnsWindow: this.cfg.pplnsWindow,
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
    };
  }
}
