import { createServer, connect as tcpConnect } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import {
  ConsensusError,
  blockId,
  equal,
  fromHex,
  parseBlock,
  parseCert,
  parseCheckpoint,
  parseTx,
  powHash,
  powMeetsTarget,
  serializeBlock,
  serializeCert,
  serializeCheckpoint,
  serializeTx,
  toHex,
  txId,
} from '../core/index.ts';
import type { Block, BlockHeader, Checkpoint, CheckpointKeyCert } from '../core/index.ts';
import type { AcceptResult, ForkSlot, NetControl, NodeChain, PeerInfo } from './api.ts';

const PROTOCOL_VERSION = 1;
const SYNC_BATCH = 50;

// One line holds one JSON message. The largest honest message is a single block:
// 172 header bytes and a body of up to 4,000,000 bytes including its count, so
// 8,000,344 hex characters plus the JSON around it. 10 MiB leaves room for that
// and for a `blocks` reply, which the sender trims to fit under this cap.
export const MAX_LINE_CHARS = 10 * 1024 * 1024;
const BLOCKS_REPLY_BUDGET = MAX_LINE_CHARS - 64 * 1024;

const MAX_INBOUND = 32;
// Guards at the edges of this file, against strangers on the open port. Each
// limit sits far above what an honest node of this code sends or needs.
// An inbound connection that has not said hello this long is let go. An
// honest node sends its hello the moment the connection opens.
const HELLO_TIMEOUT_MS = 10_000;
// Extra inbound slots, beyond MAX_INBOUND, kept for the addresses this node
// dials itself (the --connect list) and for the addresses in P2POptions.keep.
const KEEP_SLOTS = 4;
// The line before hello is the hello itself, about 250 characters.
const MAX_HELLO_CHARS = 64 * 1024;
// A peer whose unsent bytes pass this is let go. The largest honest backlog is
// two getblocks answers of up to 10 MiB each plus one relayed block of up to
// 8 MB: about 28 MB. A peer that asks and never reads would grow it without end.
const MAX_SEND_BACKLOG = 48 * 1024 * 1024;
// Ids in one inv or getdata list. An honest node names one id per inv and asks
// only for ids it was offered, so its lists hold one id.
const MAX_LIST_IDS = 1_000;
// Blocks in one blocks answer. An honest answer holds at most SYNC_BATCH.
const MAX_BLOCKS_LIST = 1_000;
// A host from a peers message: a host name or an IP address.
const PEER_HOST = /^[A-Za-z0-9.:-]{1,253}$/;
// A text from a stranger in a log line is cut to this many characters.
const LOG_VALUE_CHARS = 80;

// A text from a stranger, fit for one log line: control characters (line
// breaks and escape sequences among them) and Unicode line and direction marks
// become '?', and the text is cut to LOG_VALUE_CHARS.
export function logSafe(v: unknown): string {
  const s = String(v);
  const cut = s.length > LOG_VALUE_CHARS ? s.slice(0, LOG_VALUE_CHARS) + '...' : s;
  return cut.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '?');
}
// A peer that leaves a getblocks unanswered this long is dropped and sync moves to another peer.
const SYNC_TIMEOUT_MS = { main: 20_000, testnet: 20_000, regtest: 5_000 } as const;
const MAX_KNOWN_IDS = 20_000;

// Refusal codes that follow from a transaction's bytes alone, so the peer that
// sent it is at fault. An honest peer relays only what its own mempool took,
// and every node gives these codes for the same bytes. A type 2 signature is
// checked against the key this node stored for the sender. Only an applied
// type 0 stores a key, and it stores it under its own computed sender, whose
// address hash covers that key. So every node that stored a key for the
// sender stored the same one, and a node with no key answers unknown-key. Codes that
// depend on this node's state or policy never drop: unknown-key, bad-nonce,
// insufficient-balance, burn-reused, low-fee, mempool-full, wrong-era. A
// wrong-era depends on the height of the next block, and honest nodes near the
// switch height can disagree about it for a moment. A bad signature drops the
// peer for every type, the backup types 3 and 4 included. A bad-nonce can
// also mean a nonce out of range, but the code is shared with a stale nonce.
// A transaction that does not parse drops the peer before it gets here.
// Block refusals that say nothing against the peer: its chain conflicts with a
// checkpoint this node holds, or its far fork is longer than the node weighs.
// The peer stays connected and is not asked again until it has a new block.
const REFUSAL_CODES: ReadonlySet<string> = new Set(['checkpoint-conflict', 'fork-too-long']);

export const PEER_FAULT_TX_CODES: ReadonlySet<string> = new Set([
  'bad-tx-version',
  'bad-tx-type',
  'bad-tx-size',
  'zero-amount',
  'amount-overflow',
  'bad-fee',
  'to-reserve',
  'reserve-transfer',
  'release-not-reserve',
  'memo-too-long',
  'bad-release-amount',
  'bad-signature',
]);
const MAX_ADDRESSES = 1_000;

// Node review L2. A peer that breaks a rule every honest node keeps is dropped
// and its address is kept out for this long. Without it the peer is back the
// moment it is dropped, and each visit costs the node another signature check.
const BAN_MS = 10 * 60_000;
const MAX_BANNED = 10_000;
// A far fork short of the work it needs is a refusal, not a fault. The second
// one the same address starts is a fault: the node checked every block of that
// fork twice and kept nothing (node review M2). A start is counted when it
// happens, in a sync or with a loose block, so a peer that hangs up, times out
// or is put off is counted all the same.
const FAR_SYNC_LIMIT = 2;
// The ban for it lasts this many times the processor time the forks took, and
// never less than the usual ban. One address can then keep the node busy with
// far forks for about one part in FAR_BAN_FACTOR of the time, however long
// its fork is.
const FAR_BAN_FACTOR = 20;
const FAR_BAN_MAX_MS = 24 * 60 * 60_000;
// Far forks that took less processor time than this never lead to a ban, however
// often they were started. A split of a few hours between honest nodes costs
// far less, so no order of events there ends in a ban.
const FAR_FREE_MS = 2_000;
// And never before the address has wasted this many of its longest passes. Two
// honest nodes behind one address, or an honest peer after two races in a row
// on a long split, waste about two passes.
const FAR_PASSES = 4;

// Far fork checks and checks of blocks with no known parent add nothing to the
// stored chain. Together they may take at most FAR_SHARE of one processor on
// the whole node, whoever sends them: a token bucket in milliseconds of
// processor time that starts full, refills by FAR_SHARE of the time that
// passes and holds at most FAR_BURST_MS. One block may take it below zero.
const FAR_SHARE = 0.2;
const FAR_BURST_MS = 2_000;
// A waiting peer gets its turn once the bucket holds this much, so turns are
// not tiny. Never more than the burst.
const FAR_TURN_MS = 50;
// At most one line per peer this often about waiting for the budget.
const WAIT_LOG_MS = 60_000;
// The wake up timer for waiting peers never sleeps longer than this.
const WAKE_MAX_MS = 1_000;
// A turn ends once it has lasted this long and another peer waits. Its holder
// then waits again and keeps its fork.
const FAR_TURN_MAX_MS = 2_000;
// A sync that ended because it stopped moving leaves its peer last in line for
// this long. It is still asked when no other peer can be.
const SLOW_MS = 10 * 60_000;
// The slow mark is also kept under the address key, for at most this many keys,
// so a peer that dials again does not start clean.
const SLOW_KEYS = 1_024;
// The node remembers this many headers whose own puzzle it has checked, so a
// block sent again and again costs one puzzle check, not one each time.
const PUZZLED_LIMIT = 2_048;
// A peer that hangs up while a far fork is weighed in its slot leaves the slot
// parked under its address key, so a new connection from there goes on with it.
const PARK_LIMIT = 64;
const PARK_MS = 30 * 60_000;

export function farBanMs(usualMs: number, spentMs: number): number {
  if (usualMs <= 0) return 0;
  return Math.min(Math.max(usualMs, FAR_BAN_MAX_MS), Math.max(usualMs, Math.ceil(FAR_BAN_FACTOR * spentMs)));
}

// What the far forks from one address cost this node and led to nothing: how
// many were started, and the processor time spent on their blocks. It is kept
// by address, so a peer that hangs up and dials again does not start clean.
// longest is the longest single pass: the processor time from a block that
// started a far fork (result started: true) up to the next such block. pass is
// the time of the pass that runs now.
export interface FarBill {
  starts: number;
  ms: number;
  since: number;
  longest: number;
  pass: number;
}

// A bill is forgotten once the ban it could have earned would be over.
export function farBillOver(bill: Omit<FarBill, 'longest' | 'pass'>, now: number): boolean {
  return now >= bill.since + farBanMs(BAN_MS, bill.ms);
}

// A broken rule in a message, found by this file. A ConsensusError from the
// parsers counts the same. Any other error is this node's own trouble.
class PeerFault extends Error {}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

// True for an IPv4 address that is reachable on the internet, given its first
// three bytes. Not one of these: unspecified (0/8), private (10/8, 172.16/12,
// 192.168/16), shared (100.64/10), loopback (127/8), link local (169.254/16),
// protocol and documentation blocks (192.0.0/24, 192.0.2/24, 198.51.100/24,
// 203.0.113/24), benchmarking (198.18/15), multicast (224/4) or reserved (240/4).
function globalV4(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b < 128) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b < 32) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

// The key bans, far fork bills and parked forks are kept under. An IPv4
// address is its own key, also when it arrives as ::ffff:1.2.3.4 or through
// NAT64 as 64:ff9b::1.2.3.4. NAT64 maps only a global IPv4 address, so a
// gateway cannot make a peer look like loopback. An IPv6 address stands for its whole /64, because
// one host usually holds all of it: 2001:db8:0:1::5 and 2001:db8:0:1::6 both
// give 2001:db8:0:1::/64. A link local address (fe80::/10) keeps its whole
// address without the zone, because every host on a link shares one /64 there.
// The loopback ::1 stays ::1. Anything that is not an IP address, such as a
// host name, is kept as it is, in lower case.
export function hostKey(host: string): string {
  let h = host.toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  const zone = h.indexOf('%');
  if (zone !== -1) h = h.slice(0, zone);
  if (!h.includes(':')) return h;
  const g = ipv6Groups(h);
  if (g === null) return host.toLowerCase();
  const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
  const v4 = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (zeros(5) && g[5] === 0xffff) return v4();
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0) && globalV4(g[6] >> 8, g[6] & 255, g[7] >> 8)) return v4();
  if (zeros(7) && g[7] === 1) return '::1';
  if ((g[0] & 0xffc0) === 0xfe80) return g.map((x) => x.toString(16)).join(':');
  return g.slice(0, 4).map((x) => x.toString(16)).join(':') + '::/64';
}

// The eight 16 bit groups of an IPv6 address, or null when it is not one.
function ipv6Groups(h: string): number[] | null {
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const parse = (s: string, last: boolean): number[] | null => {
    if (s === '') return [];
    const out: number[] = [];
    const parts = s.split(':');
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(p);
      if (v4 && last && i === parts.length - 1) {
        const b = v4.slice(1).map(Number);
        if (b.some((x) => x > 255)) return null;
        out.push(b[0] * 256 + b[1], b[2] * 256 + b[3]);
      } else if (/^[0-9a-f]{1,4}$/.test(p)) {
        out.push(parseInt(p, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const head = parse(halves[0], halves.length === 1);
  if (head === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parse(halves[1], true);
  if (tail === null || head.length + tail.length > 7) return null;
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

export interface P2POptions {
  chain: NodeChain;
  port: number;
  host?: string;
  connect?: { host: string; port: number }[];
  retryMs?: number;
  log?: (line: string) => void;
  // How long the address of a peer that broke a rule is kept out, in
  // milliseconds. Default BAN_MS. 0 switches the ban off.
  banMs?: number;
  // Loopback addresses are never banned unless this is set. Every node of a
  // local test network has the address 127.0.0.1.
  banLoopback?: boolean;
  // Processor time on far forks that never leads to a ban, in milliseconds.
  // Default FAR_FREE_MS. Tests set 0, because their forks cost microseconds.
  farFreeMs?: number;
  // How many of its longest passes an address must waste before a far fork
  // ban. Default FAR_PASSES. 1 gives the rule as it was before.
  farPasses?: number;
  // The node-wide budget for checks that add nothing to the stored chain:
  // the share of one processor and the burst in milliseconds. Defaults
  // FAR_SHARE and FAR_BURST_MS. Tests make it tiny.
  farShare?: number;
  farBurstMs?: number;
  // How many weighed forks of peers that hung up are parked at most. Default
  // PARK_LIMIT. 0 switches parking off.
  parkSlots?: number;
  // How long a turn may last while another peer waits, in milliseconds.
  // Default FAR_TURN_MAX_MS.
  farTurnMaxMs?: number;
  // How long a getblocks may stay unanswered, and how long a sync may go on
  // without moving, in milliseconds. Default SYNC_TIMEOUT_MS for the network.
  syncTimeoutMs?: number;
  // How long an inbound connection may stay without a hello, in milliseconds.
  // Default HELLO_TIMEOUT_MS.
  helloTimeoutMs?: number;
  // More addresses that get one of the KEEP_SLOTS inbound slots, beside the
  // hosts in connect. Give IP addresses: names are not looked up.
  keep?: string[];
  // Unsent bytes a peer may leave waiting, in bytes. Default MAX_SEND_BACKLOG.
  // Tests make it small.
  sendBacklog?: number;
}

// A peer whose far fork work was put off because the node-wide budget had no
// room. from: the height its sync goes on from. difficulty: the difficulty in
// the header of the block that was put off, whose own puzzle was checked.
// since: when it began to wait. order: a number that grows with each wait, so
// a lower one has waited longer since its last turn.
interface FarWait {
  from: number;
  difficulty: bigint;
  since: number;
  order: number;
}

interface SyncState {
  from: number;
  back: number;
  timer: NodeJS.Timeout | null;
  // When this sync last moved: a block was stored, or the chain asked for a
  // fork again. Walk back steps, weighed blocks and blocks the node holds do
  // not move it.
  movedAt: number;
  // True when this sync was paid from the far budget since it last moved.
  paid: boolean;
}

class Peer {
  socket: Socket;
  direction: 'in' | 'out';
  host: string;
  port: number;
  listenPort: number | null = null;
  ready = false;
  height = 0;
  tipId: string | null = null;
  known = new Set<string>();
  sync: SyncState | null = null;
  // Set when a sync with this peer ran to its end without our tip reaching the peer's height,
  // because the chain refused the peer's branch. Cleared when the peer announces a new block.
  refused = false;
  // Lowest height the peer still has full blocks for (from its hello). 0 for an archive node.
  lowest = 0;
  buffer = '';
  // Where a far fork this peer shows is weighed (chain.ts, ForkSlot).
  slot: ForkSlot = { probe: null };
  // The far fork bill of a peer whose address is never banned (see P2P.farBill).
  bill: FarBill | null = null;
  // Set while this peer waits for the node-wide budget. A waiting peer has no sync.
  wait: FarWait | null = null;
  // When a line about waiting was last logged for this peer.
  waitLogAt = -Infinity;
  // getblocks requests sent and not yet answered. A sync that was put off while
  // one was on its way can go on before the old answer comes in.
  asked = 0;
  // Where the next sync with this peer goes on from, after a sync that stopped
  // moving, while the slow mark lasts. null: from our tip.
  resumeFrom: number | null = null;
  // Until then this peer is asked for a sync only when no other peer can be.
  slowUntil = 0;
  // When this peer said hello and when its last sync started, as numbers from
  // one counter. The later of the two is when it was last served. Of the
  // peers a normal sync can go to, the one served least recently goes first.
  helloAt = 0;
  syncedAt = 0;
  // How long a turn waits for its first answer. 0: farTurnMaxMs.
  turnMs = 0;
  // When the request of a turn that was cut for lack of an answer went out.
  // That request stays open. null once its answer came.
  cutAt: number | null = null;
  // The height that request asked from. A later turn from the same height
  // waits for the same answer and sends no second request.
  cutFrom = 0;
  // Set when this peer showed a block we could not place while another sync
  // had the place, or while this peer was marked slow. It has something we
  // lack, also when it is not taller than we are, so it is one of the peers a
  // sync can go to. from: where to ask from, when that is not above our tip.
  wants: { from?: number } | null = null;
  // When the last getblocks went out.
  askedAt = 0;

  constructor(socket: Socket, direction: 'in' | 'out', host: string, port: number) {
    this.socket = socket;
    this.direction = direction;
    this.host = host;
    this.port = port;
  }

  remember(id: string): void {
    if (this.known.has(id)) return;
    if (this.known.size >= MAX_KNOWN_IDS) {
      const oldest = this.known.values().next().value;
      if (oldest !== undefined) this.known.delete(oldest);
    }
    this.known.add(id);
  }

  label(): string {
    return `${this.host}:${this.port}`;
  }
}

type Msg = Record<string, unknown> & { type: string };

function hexList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  if (v.length > MAX_LIST_IDS) throw new PeerFault(`list of ${v.length} ids, at most ${MAX_LIST_IDS}`);
  return v.filter((x): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x));
}

export class P2P implements NetControl {
  readonly chain: NodeChain;
  private opts: P2POptions;
  private server: Server | null = null;
  private peerSet = new Set<Peer>();
  private addresses = new Set<string>();
  private timers = new Set<NodeJS.Timeout>();
  // Address to the time its ban ends, in milliseconds.
  private banned = new Map<string, number>();
  private farBills = new Map<string, FarBill>();
  private nodeId = toHex(randomBytes(16));
  private stopped = false;
  private listenPort = 0;
  // Tip height at which "no archive peer" was last logged, so it is said once per height.
  private blockedAt = -1;
  // The node-wide budget (see FAR_SHARE): tokens in milliseconds, when it was
  // last refilled (performance.now), and all the processor time spent so far.
  private farTokens: number;
  private farAt = performance.now();
  private farSpent = 0;
  private farOrder = 0;
  private readonly puzzled = new Set<string>();
  // The waiting peer that was given the turn. It keeps it until it is put off
  // again (the bucket is empty, or the turn lasted too long while another peer
  // waits), its sync ends, or it answers with blocks that cost nothing. It
  // always has a sync running.
  private turn: Peer | null = null;
  // When the turn was given (performance.now).
  private turnAt = 0;
  // The timer for the first answer of the turn, whether that answer came, and
  // the difficulty the holder waited with.
  private turnTimer: NodeJS.Timeout | null = null;
  private turnAnswered = false;
  private turnDifficulty = 0n;
  // The counter for Peer.helloAt and Peer.syncedAt.
  private serveSeq = 0;
  // Address key to the slow mark of a peer from there (see SLOW_KEYS).
  private slowKeys = new Map<string, { until: number; resumeFrom: number | null }>();
  // Turns alternate: a work turn goes to the waiting peer with the highest
  // rank, an age turn to the one that has waited longest.
  private farKind: 'work' | 'age' = 'work';
  // True when the last choice between a normal sync and a waiting peer went to a waiting peer.
  private farLast = false;
  private wakeTimer: NodeJS.Timeout | null = null;
  // Address key to the fork slot a peer left behind when it hung up (see PARK_LIMIT).
  private parked = new Map<string, { slot: ForkSlot; at: number }>();
  private parkTimer: NodeJS.Timeout | null = null;
  private onBlock = (e: { id: Uint8Array }) => this.announce('block', toHex(e.id));
  private onTx = (e: { txid: Uint8Array }) => this.announce('tx', toHex(e.txid));

  constructor(opts: P2POptions) {
    this.opts = opts;
    this.chain = opts.chain;
    this.farTokens = this.farBurst();
  }

  get port(): number {
    return this.listenPort;
  }

  // Every line is made one line: a control character that still got in becomes '?'.
  private log(line: string): void {
    this.opts.log?.(line.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?'));
  }

  // Inbound slots: MAX_INBOUND for anyone, KEEP_SLOTS more for the addresses
  // this node dials and the keep list. When every slot is taken, the oldest
  // connection that has not said hello gives its slot up.
  private admit(socket: Socket): boolean {
    const host = socket.remoteAddress ?? '?';
    if (this.isBanned(host)) return false;
    const inbound = [...this.peerSet].filter((p) => p.direction === 'in');
    const ours = this.keepKeys().has(hostKey(host));
    if (inbound.length < MAX_INBOUND || (ours && inbound.length < MAX_INBOUND + KEEP_SLOTS)) return true;
    const silent = inbound.find((p) => !p.ready);
    if (!silent) return false;
    this.part(silent, 'gave its slot up, it had not said hello');
    return true;
  }

  private keepKeys(): Set<string> {
    const hosts = [...(this.opts.connect ?? []).map((c) => c.host), ...(this.opts.keep ?? [])];
    return new Set(hosts.map((h) => hostKey(h)));
  }

  start(): Promise<number> {
    this.chain.on('block', this.onBlock);
    this.chain.on('tx', this.onTx);
    const server = createServer((socket) => {
      if (!this.admit(socket)) {
        socket.destroy();
        return;
      }
      this.attach(socket, 'in', socket.remoteAddress ?? '?', socket.remotePort ?? 0);
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.port, this.opts.host ?? '127.0.0.1', () => {
        server.off('error', reject);
        this.listenPort = (server.address() as AddressInfo).port;
        for (const c of this.opts.connect ?? []) this.dial(c.host, c.port, true);
        resolve(this.listenPort);
      });
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.chain.off('block', this.onBlock);
    this.chain.off('tx', this.onTx);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.wakeTimer = null;
    this.parkTimer = null;
    for (const p of this.parked.values()) this.chain.releaseFork(p.slot);
    this.parked.clear();
    for (const p of this.peerSet) p.socket.destroy();
    this.peerSet.clear();
    const server = this.server;
    if (server) await new Promise<void>((done) => server.close(() => done()));
  }

  // Dials once. Used by POST /peers.
  connect(host: string, port: number): void {
    this.dial(host, port, false);
  }

  // A persistent peer (from --connect) is redialed after every disconnect until the node stops.
  private dial(host: string, port: number, persistent: boolean): void {
    if (this.stopped) return;
    const again = () => {
      if (this.stopped) return;
      const t = setTimeout(() => {
        this.timers.delete(t);
        this.dial(host, port, true);
      }, this.opts.retryMs ?? 5_000);
      this.timers.add(t);
    };
    // A banned address is not dialed. A persistent peer is tried again later.
    if (this.isBanned(host)) {
      if (persistent) again();
      return;
    }
    const socket = tcpConnect({ host, port });
    const peer = this.attach(socket, 'out', host, port);
    socket.once('connect', () => this.sendHello(peer));
    if (persistent) socket.once('close', again);
  }

  // The addresses kept out now, for the operator.
  bannedAddresses(): string[] {
    const now = Date.now();
    return [...this.banned].filter(([, until]) => until > now).map(([host]) => host);
  }

  private isBanned(host: string): boolean {
    const key = hostKey(host);
    const until = this.banned.get(key);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.banned.delete(key);
    return false;
  }

  // Gives back the address when it is kept out now, or null when it is never banned.
  private ban(host: string, ms: number): string | null {
    const key = hostKey(host);
    if (ms <= 0 || key === '?' || (isLoopback(key) && !this.opts.banLoopback)) return null;
    const now = Date.now();
    if (this.banned.size >= MAX_BANNED) {
      for (const [h, until] of this.banned) if (until <= now) this.banned.delete(h);
      if (this.banned.size >= MAX_BANNED) this.banned.delete(this.banned.keys().next().value!);
    }
    // A ban that is running is never made shorter.
    const until = Math.max(now + ms, this.banned.get(key) ?? 0);
    this.banned.delete(key);
    this.banned.set(key, until);
    return key;
  }

  peers(): PeerInfo[] {
    return [...this.peerSet]
      .filter((p) => p.ready)
      .map((p) => ({
        host: p.host,
        port: p.port,
        direction: p.direction,
        listenPort: p.listenPort,
        height: p.height,
        tipId: p.tipId,
        syncing: p.sync !== null,
      }));
  }

  knownAddresses(): string[] {
    return [...this.addresses];
  }

  syncing(): boolean {
    for (const p of this.peerSet) if (p.sync) return true;
    return false;
  }

  relayCheckpoint(cp: Checkpoint): void {
    const hex = toHex(serializeCheckpoint(cp));
    this.broadcast({ type: 'checkpoint', hex }, 'cp:' + hex);
  }

  relayCert(cert: CheckpointKeyCert): void {
    const hex = toHex(serializeCert(cert));
    this.broadcast({ type: 'cert', hex }, 'cert:' + hex);
  }

  private attach(socket: Socket, direction: 'in' | 'out', host: string, port: number): Peer {
    const peer = new Peer(socket, direction, host, port);
    this.peerSet.add(peer);
    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    // An inbound connection that has not said hello in time is let go without a ban.
    let helloTimer: NodeJS.Timeout | null = null;
    if (direction === 'in') {
      const t = setTimeout(() => {
        this.timers.delete(t);
        helloTimer = null;
        if (!peer.ready && !socket.destroyed) this.part(peer, 'no hello in time');
      }, this.opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
      helloTimer = t;
      this.timers.add(t);
    }
    if (direction === 'in') this.sendHello(peer);
    socket.on('data', (chunk: string) => this.onData(peer, chunk));
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      if (helloTimer) {
        clearTimeout(helloTimer);
        this.timers.delete(helloTimer);
        helloTimer = null;
      }
      this.peerSet.delete(peer);
      this.park(peer);
      if (peer.ready) this.log(`peer-disconnected ${peer.label()}`);
      if (peer.sync) {
        this.endSync(peer);
        this.syncFromAnotherPeer();
      }
    });
    return peer;
  }

  // Drops a peer that broke a rule and keeps its address out for a while.
  private drop(peer: Peer, reason: string, banMs = this.opts.banMs ?? BAN_MS): void {
    // An outbound peer is known by the name it was dialed under and by the address behind it.
    const kept = new Set<string | null>([this.ban(peer.host, banMs), peer.socket.remoteAddress ? this.ban(peer.socket.remoteAddress, banMs) : null]);
    this.part(peer, reason);
    for (const key of kept) if (key !== null) this.log(`peer-banned ${key} for ${(banMs / 1000).toFixed(3)} s`);
  }

  // Ends a connection without a ban: the peer may be honest.
  private part(peer: Peer, reason: string): void {
    this.log(`peer-dropped ${peer.label()} ${reason}`);
    peer.socket.destroy();
    this.peerSet.delete(peer);
    if (peer.sync) {
      this.endSync(peer);
      this.syncFromAnotherPeer();
    }
  }

  // A peer that lets its unsent bytes pile up past MAX_SEND_BACKLOG is let go,
  // as if it had hung up: the socket closes and the close handler does the rest.
  private send(peer: Peer, msg: Msg): void {
    if (peer.socket.destroyed) return;
    const line = JSON.stringify(msg) + '\n';
    if (peer.socket.writableLength + line.length > (this.opts.sendBacklog ?? MAX_SEND_BACKLOG)) {
      this.log(`peer-dropped ${peer.label()} does not read what it asked for, ${peer.socket.writableLength} bytes wait`);
      peer.socket.destroy();
      return;
    }
    peer.socket.write(line);
  }

  private sendHello(peer: Peer): void {
    const t = this.chain.tip();
    this.send(peer, {
      type: 'hello',
      magic: this.chain.params.magic,
      version: PROTOCOL_VERSION,
      height: t.height,
      tipId: toHex(t.id),
      listenPort: this.listenPort,
      nodeId: this.nodeId,
      lowestBlock: this.chain.lowestBlock(),
    });
  }

  private onData(peer: Peer, chunk: string): void {
    // Only the new chunk is searched for a line end, so a long line that comes
    // in many small chunks costs time in proportion to its length.
    let nl = chunk.indexOf('\n');
    let data = peer.buffer + chunk;
    if (nl !== -1) nl += peer.buffer.length;
    while (nl !== -1) {
      const line = data.slice(0, nl);
      data = data.slice(nl + 1);
      if (line.length > MAX_LINE_CHARS) return this.drop(peer, 'line over the size cap');
      if (!peer.ready && line.length > MAX_HELLO_CHARS) return this.drop(peer, 'line before hello over the size cap');
      if (line.trim() !== '') {
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          return this.drop(peer, 'line is not JSON');
        }
        if (msg === null || typeof msg !== 'object' || typeof (msg as Msg).type !== 'string') {
          return this.drop(peer, 'message has no type');
        }
        try {
          this.handle(peer, msg as Msg);
        } catch (e) {
          const reason = `bad ${logSafe((msg as Msg).type)} message: ${logSafe((e as Error)?.message)}`;
          return e instanceof ConsensusError || e instanceof PeerFault ? this.drop(peer, reason) : this.part(peer, reason);
        }
        if (peer.socket.destroyed) return;
      }
      nl = data.indexOf('\n');
    }
    if (data.length > MAX_LINE_CHARS) return this.drop(peer, 'line over the size cap');
    if (!peer.ready && data.length > MAX_HELLO_CHARS) return this.drop(peer, 'line before hello over the size cap');
    peer.buffer = data;
  }

  private handle(peer: Peer, msg: Msg): void {
    if (!peer.ready) {
      if (msg.type !== 'hello') return this.drop(peer, `sent ${logSafe(msg.type)} before hello`);
      return this.onHello(peer, msg);
    }
    switch (msg.type) {
      case 'getblocks':
        return this.onGetBlocks(peer, msg);
      case 'blocks':
        // A guard before the sync code: no honest answer holds more than SYNC_BATCH blocks.
        if (Array.isArray(msg.blocks) && msg.blocks.length > MAX_BLOCKS_LIST) {
          throw new PeerFault(`answer of ${msg.blocks.length} blocks, at most ${MAX_BLOCKS_LIST}`);
        }
        return this.onBlocks(peer, msg);
      case 'inv':
        return this.onInv(peer, msg);
      case 'getdata':
        return this.onGetData(peer, msg);
      case 'block':
        return this.onBlockMsg(peer, msg);
      case 'tx':
        return this.onTxMsg(peer, msg);
      case 'checkpoint':
        return this.onCheckpoint(peer, msg);
      case 'cert':
        return this.onCert(peer, msg);
      case 'getpeers':
        return this.send(peer, {
          type: 'peers',
          peers: [...this.peerSet]
            .filter((p) => p !== peer && p.ready && p.listenPort)
            .map((p) => ({ host: p.host, port: p.listenPort })),
        });
      case 'peers':
        return this.onPeers(msg);
    }
  }

  private onHello(peer: Peer, msg: Msg): void {
    if (msg.magic !== this.chain.params.magic) return this.drop(peer, `wrong magic ${logSafe(msg.magic)}`);
    if (msg.nodeId === this.nodeId) return this.part(peer, 'connected to itself');
    if (typeof msg.height !== 'number' || !Number.isSafeInteger(msg.height) || msg.height < 0) {
      return this.drop(peer, 'hello without a height');
    }
    peer.ready = true;
    peer.helloAt = ++this.serveSeq;
    this.slowFromKey(peer);
    peer.height = msg.height;
    // Only a block id is kept: it is shown on /peers and remembered per peer.
    peer.tipId = typeof msg.tipId === 'string' && /^[0-9a-f]{64}$/.test(msg.tipId) ? msg.tipId : null;
    if (typeof msg.listenPort === 'number' && msg.listenPort > 0 && msg.listenPort < 65536) peer.listenPort = msg.listenPort;
    this.noteLowest(peer, msg.lowestBlock);
    if (peer.tipId) peer.remember('block:' + peer.tipId);
    this.log(`peer-connected ${peer.label()} height=${peer.height}`);

    const cert = this.chain.currentCert();
    if (cert) this.sendKnown(peer, 'cert', toHex(serializeCert(cert)), 'cert:');
    const cp = this.chain.latestCheckpoint();
    if (cp) this.sendKnown(peer, 'checkpoint', toHex(serializeCheckpoint(cp)), 'cp:');
    this.send(peer, { type: 'getpeers' });

    if (peer.height > this.chain.tip().height && !this.syncing()) {
      if (this.canServe(peer)) this.syncWith(peer);
      else this.syncFromAnotherPeer();
    }
  }

  private noteLowest(peer: Peer, v: unknown): void {
    if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) peer.lowest = v;
  }

  // A pruned peer can only serve a sync that starts at or above its lowest block.
  private canServe(peer: Peer): boolean {
    return peer.lowest <= this.chain.tip().height + 1;
  }

  private sendKnown(peer: Peer, type: string, hex: string, prefix: string): void {
    peer.remember(prefix + hex);
    this.send(peer, { type, hex });
  }

  // A waiting peer starts no sync here. It goes on only when it gets its turn (giveTurn).
  // A sync that stopped moving goes on from where it stood.
  private startSync(peer: Peer, from?: number): void {
    if (peer.sync || peer.wait) return;
    const resume = peer.slowUntil > Date.now() ? peer.resumeFrom : null;
    if (from === undefined) from = resume ?? this.chain.tip().height + 1;
    this.clearResume(peer);
    peer.wants = null;
    peer.syncedAt = ++this.serveSeq;
    peer.sync = { from, back: 1, timer: null, movedAt: Date.now(), paid: false };
    this.log(`sync-start ${peer.label()} from=${peer.sync.from} peerHeight=${peer.height}`);
    this.requestBlocks(peer, peer.sync);
  }

  // Starts a sync because this peer has something we lack. A peer whose last
  // sync stopped moving gets no sync by asking: other peers are asked first.
  // When no other sync starts, the slow peer is asked all the same: it may be
  // heavier without being taller.
  private syncWith(peer: Peer): void {
    if (peer.slowUntil <= Date.now()) return this.startSync(peer);
    this.syncFromAnotherPeer();
    if (!this.syncing()) this.startSync(peer);
  }

  // This peer showed a block we cannot place, so it has something we lack.
  // from: the height to ask from when that is not above our tip. Hello carries
  // height and not work, so a chain with more work and fewer blocks is found
  // only this way: asking from above our tip would get an empty answer.
  // The peer gets the sync place now when the place is free and the peer is
  // not marked slow. Otherwise it is noted, and syncFromAnotherPeer counts it
  // among the peers a sync can go to. So connections that only claim a great
  // height cannot keep it from the place.
  private syncOrWant(peer: Peer, from?: number): void {
    if (peer.sync || peer.wait) return;
    if (from === undefined ? !this.canServe(peer) : peer.lowest > from) return;
    if (this.syncing()) {
      peer.wants = { from };
      return;
    }
    if (peer.slowUntil > Date.now()) {
      peer.wants = { from };
      return this.syncFromAnotherPeer();
    }
    this.startSync(peer, from);
  }

  // Where to ask a peer from after it showed a block at this height that we
  // cannot place. undefined: from our tip, as in any sync.
  private askFrom(height: number): number | undefined {
    return height <= this.chain.tip().height ? Math.max(1, height) : undefined;
  }

  private requestBlocks(peer: Peer, sync: SyncState): void {
    if (sync.timer) clearTimeout(sync.timer);
    sync.timer = setTimeout(() => {
      sync.timer = null;
      if (peer.sync === sync) this.noAnswer(peer, sync);
    }, this.syncTimeout());
    peer.asked++;
    peer.askedAt = Date.now();
    this.send(peer, { type: 'getblocks', fromHeight: sync.from, count: SYNC_BATCH });
  }

  private syncTimeout(): number {
    return this.opts.syncTimeoutMs ?? SYNC_TIMEOUT_MS[this.chain.params.name];
  }

  // Every sync ends here. A turn ends with its sync.
  private endSync(peer: Peer): void {
    if (peer.sync?.timer) clearTimeout(peer.sync.timer);
    peer.sync = null;
    if (this.turn === peer) this.endTurn();
  }

  // A peer that left a getblocks unanswered is let go without a ban, and its
  // address key is marked slow, so dialing again does not put it first.
  private noAnswer(peer: Peer, sync: SyncState): void {
    this.markSlow(peer, sync.from);
    this.part(peer, 'no answer to getblocks');
  }

  // Marks a peer slow for SLOW_MS, on the connection and under its address key.
  private markSlow(peer: Peer, from: number | null): void {
    const now = Date.now();
    peer.slowUntil = now + SLOW_MS;
    peer.resumeFrom = from;
    const key = this.farBillKey(peer);
    if (key === null) return;
    if (this.slowKeys.size >= SLOW_KEYS) {
      for (const [k, s] of this.slowKeys) if (s.until <= now) this.slowKeys.delete(k);
      if (this.slowKeys.size >= SLOW_KEYS) this.slowKeys.delete(this.slowKeys.keys().next().value!);
    }
    this.slowKeys.delete(key);
    this.slowKeys.set(key, { until: peer.slowUntil, resumeFrom: from });
  }

  // A new connection from a key that is marked slow is slow too.
  private slowFromKey(peer: Peer): void {
    const key = this.farBillKey(peer);
    const s = key === null ? undefined : this.slowKeys.get(key);
    if (!s) return;
    if (s.until <= Date.now()) {
      this.slowKeys.delete(key!);
      return;
    }
    peer.slowUntil = Math.max(peer.slowUntil, s.until);
    peer.resumeFrom = s.resumeFrom;
  }

  // A sync is starting, so the place an earlier one stood is no longer needed.
  private clearResume(peer: Peer): void {
    peer.resumeFrom = null;
    const key = this.farBillKey(peer);
    const s = key === null ? undefined : this.slowKeys.get(key);
    if (s) s.resumeFrom = null;
  }

  // A sync that has not moved for longer than the sync timeout ends here,
  // without a fault. The peer's next sync goes on from where this one stood,
  // and for SLOW_MS other peers are asked first. An honest slow peer gets the
  // node to its tip in pieces. A peer that only walks the node over blocks it
  // holds no longer keeps the single sync place.
  private stalled(peer: Peer, sync: SyncState): boolean {
    const now = Date.now();
    if (now - sync.movedAt <= this.syncTimeout()) return false;
    if (this.chain.weighing(peer.slot) && sync.paid) {
      // The sync weighs a far fork and has stored nothing for that long. It
      // gives the place up and joins the waiting peers, which get their turns
      // by the budget's rules and in turn with normal syncs. Its fork stays in
      // its slot. Otherwise a peer could hold the single sync place for as
      // long as it likes by showing one block of an old far fork at a time.
      peer.wait = { from: sync.from, difficulty: 0n, since: now, order: this.farOrder++ };
      this.waitLog(peer, `sync-wait ${peer.label()} from=${sync.from}: a far fork is weighed and nothing was stored for ${((now - sync.movedAt) / 1000).toFixed(1)} s`);
      this.endSync(peer);
      this.syncFromAnotherPeer();
      return true;
    }
    this.markSlow(peer, sync.from);
    this.log(`sync-slow ${peer.label()} from=${sync.from}: no block stored for ${((now - sync.movedAt) / 1000).toFixed(1)} s`);
    this.endSync(peer);
    this.syncFromAnotherPeer();
    return true;
  }

  // Hello carries height, not work, and a claimed height costs nothing. So of
  // the peers that claim more than our height, the one served least recently
  // is asked first (see Peer.helloAt), and among equals the taller one. A new
  // connection goes to the back of the line. A peer marked slow is asked only
  // when no other can be.
  // Waiting peers are left out of that choice. One of them gets its turn when
  // the budget has room, and when a normal sync could start too, the two kinds
  // take turns so neither keeps the other out.
  private syncFromAnotherPeer(): void {
    if (this.stopped || this.syncing()) return;
    const tipHeight = this.chain.tip().height;
    const now = Date.now();
    let best: Peer | null = null;
    let slow: Peer | null = null;
    let pruned: Peer | null = null;
    for (const p of this.peerSet) {
      if (!p.ready || p.wait || p.socket.destroyed) continue;
      // A peer that showed a block we could not place is a choice like a taller one.
      if (!p.wants && (p.refused || p.height <= tipHeight)) continue;
      if (p.wants?.from !== undefined ? p.lowest > p.wants.from : !this.canServe(p)) {
        pruned = p;
        continue;
      }
      if (p.slowUntil > now) {
        if (!slow || this.servedBefore(p, slow)) slow = p;
        continue;
      }
      if (!best || this.servedBefore(p, best)) best = p;
    }
    if (!best) best = slow;
    const waiter = this.nextWaiter(this.farKind);
    let resume = false;
    if (waiter) {
      const room = this.farRefill();
      if (room > 0 && room >= this.farTurnMs()) resume = best === null || !this.farLast;
      else this.wakeLater();
    }
    if (waiter && resume) {
      this.farLast = true;
      return this.giveTurn(waiter);
    }
    if (best) {
      if (waiter) this.farLast = false;
      return this.startSync(best, best.wants?.from);
    }
    if (pruned && this.blockedAt !== tipHeight) {
      this.blockedAt = tipHeight;
      this.log(`sync-blocked our height ${tipHeight}, taller peers are pruned (${pruned.label()} keeps blocks from ${pruned.lowest}). Connect an archive node to sync.`);
    }
  }

  private servedBefore(p: Peer, q: Peer): boolean {
    const a = Math.max(p.helloAt, p.syncedAt);
    const b = Math.max(q.helloAt, q.syncedAt);
    return a < b || (a === b && p.height > q.height);
  }

  private onGetBlocks(peer: Peer, msg: Msg): void {
    const from = msg.fromHeight;
    if (typeof from !== 'number' || !Number.isSafeInteger(from) || from < 0) throw new PeerFault('fromHeight');
    const count = typeof msg.count === 'number' ? Math.max(0, Math.min(SYNC_BATCH, Math.floor(msg.count))) : SYNC_BATCH;
    const out: string[] = [];
    let size = 0;
    for (const b of this.chain.blocksFrom(from, count)) {
      const hex = toHex(serializeBlock(b));
      if (out.length > 0 && size + hex.length > BLOCKS_REPLY_BUDGET) break;
      out.push(hex);
      size += hex.length + 3;
    }
    this.send(peer, { type: 'blocks', blocks: out, lowestBlock: this.chain.lowestBlock() });
  }

  private onBlocks(peer: Peer, msg: Msg): void {
    const sync = peer.sync;
    // The answer to a request of a sync that has ended is not read.
    const stale = peer.asked > 1;
    if (peer.asked > 0) peer.asked--;
    // The answer to the request of a turn that was cut. Answers come in the
    // order of the requests, and that request is the oldest one open. The peer
    // is slow, not silent: from now on its turns wait longer for a first answer.
    if (peer.cutAt !== null) {
      const late = Math.min(this.syncTimeout(), 2 * (Date.now() - peer.cutAt));
      peer.turnMs = Math.max(peer.turnMs || this.farTurnMaxMs(), late);
      peer.cutAt = null;
    }
    if (!sync || stale) return;
    if (this.turn === peer) this.turnAnswered = true;
    if (!Array.isArray(msg.blocks)) throw new PeerFault('blocks must be a list');
    const blocks: Block[] = msg.blocks.map((h: unknown) => parseBlock(fromHex(String(h))));
    this.noteLowest(peer, msg.lowestBlock);
    if (blocks.length === 0) {
      if (sync.from < peer.lowest) this.log(`sync-pruned ${peer.label()} keeps blocks from ${peer.lowest}, we asked from ${sync.from}`);
      return this.finishSync(peer);
    }
    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i].header.height !== sync.from + i) {
        return this.drop(peer, `sync batch does not run from the requested height ${sync.from}`);
      }
    }
    // An honest peer answers getblocks with a piece of one chain, so each block
    // after the first names the block before it as its parent.
    const ids = blocks.map((b) => blockId(b.header));
    for (let i = 1; i < blocks.length; i++) {
      if (!equal(blocks[i].header.prevId, ids[i - 1])) return this.drop(peer, 'sync batch is not one chain');
    }

    // The parent of the first block is a block we hold, or the last block of the far fork this peer is showing.
    if (!this.chain.hasBlock(blocks[0].header.prevId) && !this.chain.extendsFork(blocks[0].header, peer.slot)) {
      if (sync.from <= 1) return this.drop(peer, 'chain shares no block with ours');
      sync.from = Math.max(1, sync.from - sync.back);
      sync.back *= 2;
      if (sync.from < peer.lowest) {
        // The common block lies below what this pruned peer keeps.
        this.log(`sync-refused ${peer.label()} is pruned below ${peer.lowest}, the common block is older`);
        peer.refused = true;
        this.endSync(peer);
        return this.syncFromAnotherPeer();
      }
      // A walk back step does not move the sync. A turn goes on through it, within the turn limit.
      if (this.turnOver(peer, sync)) return;
      if (this.stalled(peer, sync)) return;
      this.requestBlocks(peer, sync);
      return;
    }
    const before = this.chain.tip();
    let fresh = 0;
    let paid = 0;
    let moved = false;
    // Paid since the last stored block of this batch.
    let paidNow = false;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      const gate = this.gate(peer, b);
      if (!gate.go) {
        // The node-wide budget has no room now. The sync stops here and goes on from this block later.
        const top = blocks[blocks.length - 1].header.height;
        if (top > peer.height) peer.height = top;
        return this.defer(peer, b);
      }
      const id = ids[i];
      peer.remember('block:' + toHex(id));
      if (!this.chain.hasBlock(id)) fresh++;
      const o = this.offer(peer, b, gate);
      // A far fork start counted in offer may have ended in a ban.
      if (peer.socket.destroyed || peer.sync !== sync) return;
      const r = o.r;
      if (o.paid) {
        paid++;
        paidNow = true;
      }
      // Only a stored block moves a sync. Weighing alone does not keep the sync place (see stalled).
      if (r.status === 'accepted') {
        moved = true;
        paidNow = false;
      }
      if (r.status === 'rejected' && REFUSAL_CODES.has(r.code)) {
        this.log(`sync-refused ${peer.label()} block at height ${b.header.height}: ${r.code}`);
        peer.refused = true;
        this.endSync(peer);
        return this.syncFromAnotherPeer();
      }
      if (r.status === 'rejected') return this.refuseBlock(peer, b.header.height, r.code);
      if (r.status === 'weighed' && r.refetchFrom !== undefined) {
        // The fork has shown the work it needs. The node kept only the ids of
        // its blocks, so it asks for them again and stores them this time.
        this.log(`sync-refetch ${peer.label()} from=${r.refetchFrom}`);
        sync.from = r.refetchFrom;
        sync.back = 1;
        sync.movedAt = Date.now();
        sync.paid = false;
        // What follows is a normal sync that stores blocks, so the turn ends.
        this.turnIdle(peer);
        return this.requestBlocks(peer, sync);
      }
    }
    if (moved) {
      sync.movedAt = Date.now();
      sync.paid = paidNow;
    } else if (paidNow) {
      sync.paid = true;
    }
    // An answer that cost the budget nothing ends a turn, and so does a slot
    // that no longer weighs a fork. The sync goes on as a normal sync.
    if (paid === 0 || !this.chain.weighing(peer.slot)) this.turnIdle(peer);
    const last = blocks[blocks.length - 1];
    const lastId = blockId(last.header);
    const after = this.chain.tip();
    if (fresh === 0 && after.chainWork === before.chainWork) {
      // Blocks we already hold. Ending at our tip means we are level with the
      // peer. Inside our own best chain below the tip they are the walk back
      // passing over shared history. Beside it they are the stored part of a
      // fork whose earlier sync was cut off, and the blocks still missing come
      // after them (review of 2026-12-20, finding 4). The sync goes on in both
      // cases. It cannot go on for ever: each batch has to hold stored blocks
      // at the next heights, and the node holds only so many.
      if (equal(lastId, after.id)) return this.finishSync(peer);
    }
    if (last.header.height > peer.height) peer.height = last.header.height;
    sync.from = last.header.height + 1;
    sync.back = 1;
    if (this.turnOver(peer, sync)) return;
    if (this.stalled(peer, sync)) return;
    this.requestBlocks(peer, sync);
  }

  // The turn ends, and the holder's sync goes on as a normal sync.
  private turnIdle(peer: Peer): void {
    if (this.turn === peer) this.endTurn();
  }

  // The turn ends. Its timer goes with it.
  private endTurn(): void {
    this.turn = null;
    if (this.turnTimer !== null) {
      clearTimeout(this.turnTimer);
      this.timers.delete(this.turnTimer);
      this.turnTimer = null;
    }
  }

  // After a batch and before the next getblocks: a turn that has lasted
  // longer than farTurnMaxMs while another peer waits ends. The holder waits
  // again from the next height and keeps its fork. Its rank is then the work
  // of its fork alone.
  private turnOver(peer: Peer, sync: SyncState): boolean {
    if (this.turn !== peer || performance.now() - this.turnAt <= this.farTurnMaxMs() || this.nextWaiter('age') === null) return false;
    peer.wait = { from: sync.from, difficulty: 0n, since: Date.now(), order: this.farOrder++ };
    this.waitLog(peer, `sync-wait ${peer.label()} from=${sync.from}: its turn is over and another peer waits`);
    this.endSync(peer);
    this.syncFromAnotherPeer();
    return true;
  }

  // Arms the timer for the first answer of a turn (Peer.turnMs). When it
  // fires before that answer and another peer waits, the holder is cut. When
  // nobody else waits, it is armed again.
  private armTurn(peer: Peer): void {
    if (this.turnTimer !== null) {
      clearTimeout(this.turnTimer);
      this.timers.delete(this.turnTimer);
    }
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (this.turnTimer === t) this.turnTimer = null;
      if (this.stopped || this.turn !== peer || this.turnAnswered) return;
      if (this.nextWaiter('age') === null) return this.armTurn(peer);
      this.cut(peer);
    }, peer.turnMs || this.farTurnMaxMs());
    this.turnTimer = t;
    this.timers.add(t);
  }

  // A turn holder that has not answered within its allowance while another
  // peer waits. It waits again from the same height with its fork kept. Its
  // request stays open, and its next turn waits for that same answer. A peer
  // whose request has been open for the whole getblocks timeout is silent, and
  // is let go. Until then each of its turns costs the others one allowance.
  private cut(peer: Peer): void {
    const sync = peer.sync!;
    // Silent for the whole getblocks timeout: let go. Before that the peer may only be slow.
    if (peer.cutAt !== null && Date.now() - peer.cutAt >= this.syncTimeout()) return this.noAnswer(peer, sync);
    if (peer.cutAt === null) {
      peer.cutAt = peer.askedAt;
      peer.cutFrom = sync.from;
    }
    peer.wait = { from: sync.from, difficulty: this.turnDifficulty, since: Date.now(), order: this.farOrder++ };
    // The turn must not go straight back to the peer just cut. That can only
    // happen on a work turn that this peer would win. Then the next turn is an
    // age turn instead: it goes to the peer that has waited longest, which is
    // never the peer just cut. In every other case work and age turns go on
    // taking turns, so a fork with real work keeps every second turn however
    // many silent peers wait (review F, finding F1).
    if (this.farKind === 'work' && this.nextWaiter('work') === peer) this.farKind = 'age';
    this.waitLog(peer, `sync-cut ${peer.label()} from=${sync.from}: no answer within ${peer.turnMs || this.farTurnMaxMs()} ms of its turn and another peer waits`);
    this.endSync(peer);
    this.syncFromAnotherPeer();
  }

  private finishSync(peer: Peer): void {
    this.endSync(peer);
    const height = this.chain.tip().height;
    if (height < peer.height) {
      peer.refused = true;
      this.log(`sync-refused ${peer.label()} height=${height} peerHeight=${peer.height}`);
    } else {
      this.log(`sync-done ${peer.label()} height=${height}`);
    }
    this.syncFromAnotherPeer();
  }

  // Hands a block from this peer to the chain and writes down the time spent
  // on far fork blocks that were weighed and led to nothing, and on blocks
  // with no known parent. gate: what gate said before the block was handed
  // over. Every block gate called far or orphan is paid from the budget,
  // whatever the chain answers, also when it rejects the block. A far fork
  // start is counted here, when it happens. paid: the budget was debited.
  private offer(peer: Peer, block: Block, gate: { far: boolean; orphan: boolean }): { r: AcceptResult; paid: boolean } {
    const had = this.chain.weighing(peer.slot);
    const t0 = performance.now();
    const r = this.chain.acceptBlock(block, { slot: peer.slot });
    const ms = performance.now() - t0;
    // A block this slot has weighed before is answered from its list of ids.
    // farWork is false for it, and it costs next to nothing, so it is billed nowhere.
    const weighed = r.status === 'weighed' && r.refetchFrom === undefined && (gate.far || r.started === true);
    const tooLong = r.status === 'rejected' && r.code === 'fork-too-long';
    const paid = gate.far || gate.orphan || weighed || tooLong || r.status === 'orphan';
    if (paid) this.farDebit(ms);
    const started = r.status === 'weighed' && r.started === true;
    if (weighed || tooLong) {
      const bill = this.farBill(peer);
      bill.ms += ms;
      if (r.status === 'weighed' && r.started) bill.pass = 0;
      bill.pass += ms;
      if (bill.pass > bill.longest) bill.longest = bill.pass;
    } else if (had && !this.chain.weighing(peer.slot) && (r.status === 'accepted' || r.status === 'weighed')) {
      // The fork showed the work it needs, so the time was not spent for nothing.
      this.clearFarBill(peer);
    }
    if (started) this.countFarStart(peer);
    return { r, paid };
  }

  // ---- the node-wide budget for checks that add nothing to the stored chain ----

  private farBurst(): number {
    return this.opts.farBurstMs ?? FAR_BURST_MS;
  }

  private farShare(): number {
    return this.opts.farShare ?? FAR_SHARE;
  }

  private farTurnMs(): number {
    return Math.min(FAR_TURN_MS, this.farBurst());
  }

  // Brings the bucket up to date and gives back the tokens in it.
  private farRefill(): number {
    const now = performance.now();
    const share = this.farShare();
    if (share > 0 && this.farTokens < this.farBurst()) {
      this.farTokens = Math.min(this.farBurst(), this.farTokens + (now - this.farAt) * share);
    }
    this.farAt = now;
    return this.farTokens;
  }

  private farDebit(ms: number): void {
    this.farRefill();
    this.farTokens -= ms;
    this.farSpent += ms;
  }

  // The processor time spent on far fork checks and on checks of blocks with
  // no known parent so far, the tokens in the bucket now, and how many peers wait.
  farStats(): { spentMs: number; tokensMs: number; waiting: number } {
    let waiting = 0;
    for (const p of this.peerSet) if (p.wait) waiting++;
    return { spentMs: this.farSpent, tokensMs: this.farRefill(), waiting };
  }

  // Asks the budget before a block from this peer is checked. far: the block
  // is far fork work (chain.farWork). orphan: a block with no known parent.
  // Both need tokens. Every other block goes at once, so blocks at the tip never wait.
  private gate(peer: Peer, block: Block): { go: boolean; far: boolean; orphan: boolean } {
    const h = block.header;
    this.claimParked(peer, h);
    if (this.chain.farWork(h, peer.slot)) return { go: this.farMayGo(peer), far: true, orphan: false };
    const orphan = !this.chain.hasBlock(blockId(h)) && !this.chain.hasBlock(h.prevId) && !this.chain.extendsFork(h, peer.slot);
    if (!orphan) return { go: true, far: false, orphan: false };
    return { go: this.farMayGo(peer), far: false, orphan: true };
  }

  // Far fork work and blocks with no known parent may go when the bucket has
  // tokens and either this peer has the turn, or nobody has the turn and no
  // peer waits. So nothing a peer sends outside a turn takes the tokens that
  // waiting peers wait for.
  private farMayGo(peer: Peer): boolean {
    if (this.farRefill() <= 0) return false;
    if (this.turn !== null) return this.turn === peer;
    return peer.wait === null && this.nextWaiter('age') === null;
  }

  // The header's own puzzle, against the difficulty it claims.
  private puzzleOk(h: BlockHeader): boolean {
    const key = toHex(blockId(h));
    if (this.puzzled.has(key)) return true;
    if (!powMeetsTarget(powHash(this.chain.params, h), h.difficulty)) return false;
    this.puzzled.add(key);
    if (this.puzzled.size > PUZZLED_LIMIT) this.puzzled.delete(this.puzzled.keys().next().value!);
    return true;
  }

  // Puts off far fork work the budget has no room for. The peer waits, its
  // sync ends, and the sync place is free for another peer. This is never a
  // fault and does not mark the peer refused. Before a wait begins, the
  // header's own puzzle is checked (checked: the caller did it already),
  // because the wait is ranked by its difficulty. A header that fails is
  // refused like any block with a bad puzzle.
  private defer(peer: Peer, block: Block, checked = false): void {
    const h = block.header;
    if (!peer.wait) {
      if (!checked && !this.puzzleOk(h)) return this.refuseBlock(peer, h.height, 'bad-pow');
      peer.wait = { from: h.height, difficulty: h.difficulty, since: Date.now(), order: this.farOrder++ };
    }
    if (peer.sync) this.endSync(peer);
    if (this.turn === peer) this.endTurn();
    this.waitLog(peer, `sync-wait ${peer.label()} from=${peer.wait.from}: the node's budget for far fork checks has no room now`);
    this.syncFromAnotherPeer();
  }

  // The waiting peer for a turn of this kind. A peer's rank is the work of the
  // fork weighed in its slot as it stands now (chain.forkWork, so step backs
  // and replays add nothing) plus the difficulty of its put off header. A
  // work turn goes to the highest rank (ties: the one that has waited
  // longest), an age turn to the peer that has waited longest since its last
  // turn. Junk cannot show real work, so a real fork gets at least every second
  // turn. A fork with real work cannot keep the others out, because each of
  // them gets an age turn in rotation.
  private nextWaiter(kind: 'work' | 'age'): Peer | null {
    let best: Peer | null = null;
    let bestRank = 0n;
    for (const p of this.peerSet) {
      const w = p.wait;
      if (!w || !p.ready || p.socket.destroyed) continue;
      const rank = this.chain.forkWork(p.slot) + w.difficulty;
      const b = best?.wait;
      const better = !b || (kind === 'age' ? w.order < b.order : rank > bestRank || (rank === bestRank && w.order < b.order));
      if (better) {
        best = p;
        bestRank = rank;
      }
    }
    return best;
  }

  private farTurnMaxMs(): number {
    return this.opts.farTurnMaxMs ?? FAR_TURN_MAX_MS;
  }

  private giveTurn(peer: Peer): void {
    const w = peer.wait!;
    peer.wait = null;
    this.turn = peer;
    this.turnAt = performance.now();
    this.turnAnswered = false;
    this.turnDifficulty = w.difficulty;
    this.farKind = this.farKind === 'work' ? 'age' : 'work';
    this.waitLog(peer, `sync-resume ${peer.label()} from=${w.from}`);
    this.clearResume(peer);
    peer.wants = null;
    peer.syncedAt = ++this.serveSeq;
    const sync: SyncState = { from: w.from, back: 1, timer: null, movedAt: Date.now(), paid: false };
    peer.sync = sync;
    if (peer.cutAt !== null) {
      // The request of the turn that was cut is still open.
      const left = this.syncTimeout() - (Date.now() - peer.cutAt);
      if (left <= 0) return this.noAnswer(peer, sync);
      if (peer.asked === 1 && peer.cutFrom === sync.from) {
        // It asked from this height. The turn waits for that answer and sends
        // no second request, so the answer of a slow peer is read, not thrown away.
        sync.timer = setTimeout(() => {
          sync.timer = null;
          if (peer.sync === sync) this.noAnswer(peer, sync);
        }, left);
        return this.armTurn(peer);
      }
    }
    this.requestBlocks(peer, sync);
    this.armTurn(peer);
  }

  // One timer wakes the scheduler when the bucket will hold enough for a turn,
  // and at least once a second while peers wait.
  private wakeLater(): void {
    if (this.wakeTimer !== null || this.stopped) return;
    const share = this.farShare();
    if (share <= 0 || this.farBurst() <= 0) return;
    const ms = Math.min(WAKE_MAX_MS, Math.max(1, Math.ceil((this.farTurnMs() - this.farTokens) / share)));
    const t = setTimeout(() => {
      this.timers.delete(t);
      this.wakeTimer = null;
      this.syncFromAnotherPeer();
    }, ms);
    this.wakeTimer = t;
    this.timers.add(t);
  }

  private waitLog(peer: Peer, line: string): void {
    const now = Date.now();
    if (now - peer.waitLogAt < WAIT_LOG_MS) return;
    peer.waitLogAt = now;
    this.log(line);
  }

  // ---- parked fork slots ----

  // A peer that hangs up while a far fork is weighed in its slot leaves the
  // slot under its address key. Otherwise the slot is freed. A connection from
  // that key gets it back only when it shows it is on that fork (claimParked).
  private park(peer: Peer): void {
    const key = this.farBillKey(peer);
    const limit = this.opts.parkSlots ?? PARK_LIMIT;
    const banned = key !== null && (this.banned.get(key) ?? 0) > Date.now();
    if (key === null || limit <= 0 || this.stopped || banned || !this.chain.weighing(peer.slot)) {
      this.chain.releaseFork(peer.slot);
      return;
    }
    const old = this.parked.get(key);
    this.parked.delete(key);
    if (old && old.slot !== peer.slot) this.chain.releaseFork(old.slot);
    this.parked.set(key, { slot: peer.slot, at: Date.now() });
    while (this.parked.size > limit) {
      const [k, p] = this.parked.entries().next().value!;
      this.parked.delete(k);
      this.chain.releaseFork(p.slot);
    }
    this.sweepParked();
  }

  // A peer whose slot weighs nothing gets the fork parked under its address
  // key when this block shows it is on that fork: the parked fork has weighed
  // this block, or the block builds on the parked fork. So another node
  // behind the same address does not take a fork that is not its own.
  private claimParked(peer: Peer, h: BlockHeader): void {
    if (this.parked.size === 0 || this.chain.weighing(peer.slot)) return;
    const key = this.farBillKey(peer);
    const p = key === null ? undefined : this.parked.get(key);
    if (!p) return;
    if (Date.now() - p.at >= PARK_MS) {
      this.parked.delete(key!);
      this.chain.releaseFork(p.slot);
      return;
    }
    const weighedThere = this.chain.farWork(h, peer.slot) && !this.chain.farWork(h, p.slot);
    const buildsOn = !this.chain.hasBlock(h.prevId) && this.chain.extendsFork(h, p.slot);
    if (!weighedThere && !buildsOn) return;
    this.parked.delete(key!);
    this.chain.releaseFork(peer.slot);
    peer.slot = p.slot;
    this.log(`fork-claimed ${peer.label()} goes on with the fork parked under ${key}`);
  }

  // Frees parked slots older than PARK_MS, and sets one timer for the next.
  // The map is in the order the slots were parked.
  private sweepParked(): void {
    const now = Date.now();
    for (const [k, p] of this.parked) {
      if (now - p.at < PARK_MS) break;
      this.parked.delete(k);
      this.chain.releaseFork(p.slot);
    }
    const first = this.parked.values().next().value;
    if (this.parkTimer !== null || this.stopped || !first) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      this.parkTimer = null;
      this.sweepParked();
    }, first.at + PARK_MS - now + 1);
    this.parkTimer = t;
    this.timers.add(t);
  }

  // The address a far fork bill is kept under, or null for an address that is
  // never banned. Such a peer has its bill on the connection.
  private farBillKey(peer: Peer): string | null {
    const key = hostKey(peer.socket.remoteAddress ?? peer.host);
    return key === '?' || (isLoopback(key) && !this.opts.banLoopback) ? null : key;
  }

  private farBill(peer: Peer): FarBill {
    const now = Date.now();
    const key = this.farBillKey(peer);
    let bill = key === null ? peer.bill : (this.farBills.get(key) ?? null);
    if (bill && !farBillOver(bill, now)) return bill;
    bill = { starts: 0, ms: 0, since: now, longest: 0, pass: 0 };
    if (key === null) {
      peer.bill = bill;
      return bill;
    }
    if (this.farBills.size >= MAX_BANNED) {
      for (const [k, b] of this.farBills) if (farBillOver(b, now)) this.farBills.delete(k);
      if (this.farBills.size >= MAX_BANNED) this.farBills.delete(this.farBills.keys().next().value!);
    }
    this.farBills.delete(key);
    this.farBills.set(key, bill);
    return bill;
  }

  private clearFarBill(peer: Peer): void {
    const key = this.farBillKey(peer);
    if (key === null) peer.bill = null;
    else this.farBills.delete(key);
  }

  // One far fork that an address starts and that leads nowhere is a refusal.
  // The next one is a fault (see FAR_SYNC_LIMIT), once the time is over the
  // free time and over farPasses times the longest single pass. The ban grows
  // with the processor time the forks took.
  private countFarStart(peer: Peer): void {
    const bill = this.farBill(peer);
    bill.starts++;
    if (bill.starts < FAR_SYNC_LIMIT || bill.ms < (this.opts.farFreeMs ?? FAR_FREE_MS)) return;
    if (bill.ms < (this.opts.farPasses ?? FAR_PASSES) * bill.longest) return;
    this.clearFarBill(peer);
    const reason = `made the node weigh a far fork again for nothing, ${bill.ms.toFixed(1)} ms spent, longest pass ${bill.longest.toFixed(1)} ms`;
    this.drop(peer, reason, farBanMs(this.opts.banMs ?? BAN_MS, bill.ms));
  }

  // A block the chain refused. time-too-new depends on this node's clock, so
  // the peer may be honest: it is dropped without a ban.
  private refuseBlock(peer: Peer, height: number, code: string): void {
    const reason = `invalid block at height ${height}: ${code}`;
    if (code === 'time-too-new') this.part(peer, reason);
    else this.drop(peer, reason);
  }

  private onInv(peer: Peer, msg: Msg): void {
    const blockIds = hexList(msg.blockIds);
    const txIds = hexList(msg.txIds);
    const wantBlocks: string[] = [];
    const wantTxs: string[] = [];
    for (const id of blockIds) {
      peer.remember('block:' + id);
      if (this.chain.hasBlock(fromHex(id))) continue;
      peer.refused = false;
      wantBlocks.push(id);
    }
    for (const id of txIds) {
      peer.remember('tx:' + id);
      if (!this.chain.tx(fromHex(id))) wantTxs.push(id);
    }
    if (wantBlocks.length || wantTxs.length) this.send(peer, { type: 'getdata', blockIds: wantBlocks, txIds: wantTxs });
  }

  private onGetData(peer: Peer, msg: Msg): void {
    const blockIds = hexList(msg.blockIds);
    const txIds = hexList(msg.txIds);
    for (const id of blockIds) {
      // A peer let go for not reading costs no more lookups.
      if (peer.socket.destroyed) return;
      const found = this.chain.blockById(fromHex(id));
      if (!found) continue;
      peer.remember('block:' + id);
      this.send(peer, { type: 'block', hex: toHex(serializeBlock(found.block)) });
    }
    for (const id of txIds) {
      if (peer.socket.destroyed) return;
      const found = this.chain.tx(fromHex(id));
      if (found) this.send(peer, { type: 'tx', hex: toHex(serializeTx(found.tx)) });
    }
  }

  private onBlockMsg(peer: Peer, msg: Msg): void {
    const block = parseBlock(fromHex(String(msg.hex)));
    const id = blockId(block.header);
    peer.remember('block:' + toHex(id));
    peer.refused = false;
    const gate = this.gate(peer, block);
    if (!gate.go) {
      // A peer that waits already gets no new wait, so its far block is put
      // off unchecked and buys nothing. This keeps a replayed block from
      // costing a puzzle check each time.
      if (gate.far && peer.wait) return this.defer(peer, block, true);
      // A block the budget has no room to check now. Its header's own puzzle
      // is checked first, so a header with no work buys nothing: no wait, no
      // height and no sync. It is refused like any block with a bad puzzle.
      const h = block.header;
      if (!this.puzzleOk(h)) return this.refuseBlock(peer, h.height, 'bad-pow');
      if (h.height > peer.height) peer.height = h.height;
      if (gate.far) return this.defer(peer, block, true);
      // A block with no known parent. As with any such block the peer is asked for what we lack.
      this.syncOrWant(peer, this.askFrom(h.height));
      return;
    }
    if (block.header.height > peer.height) peer.height = block.header.height;
    const { r } = this.offer(peer, block, gate);
    // A far fork start counted in offer may have ended in a ban.
    if (peer.socket.destroyed) return;
    if (r.status === 'rejected' && REFUSAL_CODES.has(r.code)) {
      peer.refused = true;
      return;
    }
    if (r.status === 'rejected') return this.refuseBlock(peer, block.header.height, r.code);
    if (r.status === 'weighed' && r.refetchFrom !== undefined) {
      // The fork has shown its work and is fetched again. When another sync has the place, this peer is noted for it.
      if (!this.syncing() && peer.lowest <= r.refetchFrom && !peer.sync && !peer.wait) return this.startSync(peer, r.refetchFrom);
      if (peer.lowest <= r.refetchFrom && !peer.sync && !peer.wait) peer.wants = { from: r.refetchFrom };
      return;
    }
    if (r.status === 'weighed' && r.refetchFrom === undefined) {
      // The fork is still short of the work it needs, so there is nothing to fetch from this peer.
      // A start it made was counted in offer.
      peer.refused = true;
      return;
    }
    if (r.status === 'orphan') this.syncOrWant(peer, this.askFrom(block.header.height));
  }

  private onTxMsg(peer: Peer, msg: Msg): void {
    const tx = parseTx(fromHex(String(msg.hex)));
    peer.remember('tx:' + toHex(txId(tx)));
    const r = this.chain.addTx(tx);
    if (r.status === 'rejected' && PEER_FAULT_TX_CODES.has(r.code)) this.drop(peer, `invalid transaction: ${r.code}`);
  }

  private onCheckpoint(peer: Peer, msg: Msg): void {
    const hex = String(msg.hex).toLowerCase();
    peer.remember('cp:' + hex);
    const result = this.chain.addCheckpoint(parseCheckpoint(fromHex(hex)));
    // An honest peer relays a checkpoint only after it has checked the signature itself.
    if (result === 'bad-signature') return this.drop(peer, 'checkpoint with a bad signature');
    if (result === 'accepted' || result === 'pending') {
      this.broadcast({ type: 'checkpoint', hex }, 'cp:' + hex);
    }
  }

  private onCert(peer: Peer, msg: Msg): void {
    const hex = String(msg.hex).toLowerCase();
    peer.remember('cert:' + hex);
    const result = this.chain.addCert(parseCert(fromHex(hex)));
    if (result === 'bad-signature') return this.drop(peer, 'certificate with a bad signature');
    if (result === 'accepted') this.broadcast({ type: 'cert', hex }, 'cert:' + hex);
  }

  private onPeers(msg: Msg): void {
    if (!Array.isArray(msg.peers)) return;
    for (const a of msg.peers.slice(0, 100)) {
      if (a === null || typeof a !== 'object') continue;
      const { host, port } = a as { host: unknown; port: unknown };
      if (typeof host !== 'string' || !PEER_HOST.test(host)) continue;
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) continue;
      if (this.addresses.size >= MAX_ADDRESSES) break;
      this.addresses.add(`${host}:${port}`);
    }
  }

  private announce(kind: 'block' | 'tx', id: string): void {
    const key = `${kind}:${id}`;
    const inv = kind === 'block' ? { type: 'inv', blockIds: [id], txIds: [] } : { type: 'inv', blockIds: [], txIds: [id] };
    this.broadcast(inv, key);
  }

  // Sends to every ready peer that has not already sent or received this item.
  private broadcast(msg: Msg, key: string): void {
    for (const p of this.peerSet) {
      if (!p.ready || p.known.has(key)) continue;
      p.remember(key);
      this.send(p, msg);
    }
  }
}

