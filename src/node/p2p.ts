import { createServer, connect as tcpConnect } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import {
  ConsensusError,
  HEADER_BYTES,
  blockId,
  equal,
  parseBlock,
  parseCert,
  parseCheckpoint,
  parseHeader,
  parseTx,
  serializeBlock,
  serializeCert,
  serializeCheckpoint,
  serializeTx,
  sha3,
  txId,
  txSender,
  workOk,
} from '../core/index.ts';
import type { Block, BlockHeader, Checkpoint, CheckpointKeyCert, Tx } from '../core/index.ts';
import type { AcceptResult, ForkSlot, NetControl, NodeChain, PeerInfo } from './api.ts';
import { StoreDamage, headerFloorCheck } from './chain.ts';
import { MEMPOOL_MAX_RELEASES, MEMPOOL_MAX_TXS } from './mempool.ts';

// Hex in one piece. The core version joins a text from its digits, and the engine keeps every
// part of such a text for as long as the text lives, so a set of ids cost many times its length.
function toHex(b: Uint8Array): string {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex');
}

// The same answers and the same refusals as fromHex in src/core/bytes.ts, in less time.
export function fromHex(hex: string): Uint8Array {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new ConsensusError('bad-hex', 'expected an even number of hex digits');
  }
  return new Uint8Array(Buffer.from(hex, 'hex'));
}

// The key Peer.known holds for a checkpoint or a certificate: a digest of its bytes, so what a
// peer sends is not kept whole (PP11).
function knownKey(prefix: string, hex: string): string {
  return prefix + toHex(sha3(fromHex(hex)));
}

const PROTOCOL_VERSION = 1;
const SYNC_BATCH = 50;

// One line holds one JSON message. The largest honest message is a single block:
// 172 header bytes and a body of up to 4,000,000 bytes including its count, so
// 8,000,344 hex characters plus the JSON around it. A merge mined block also
// carries a 4 byte proof length and a proof of at most 22,100 bytes: 172 + 4 +
// 22,100 + 4,000,000 bytes is 8,044,552 hex characters. 10 MiB leaves room for
// that and for a `blocks` reply, which the sender trims to fit under this cap.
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
// A peer whose unsent bytes pass this is let go. The node answers nothing more
// a peer asks while more than SEND_LOW_MARK of its bytes wait (round 7, H7), so
// what waits is at most the low mark, one answer of up to 10 MiB and the small
// lines every peer is sent (inv, checkpoint, cert): about 12 MiB.
const MAX_SEND_BACKLOG = 24 * 1024 * 1024;
// While more than this waits unsent for a peer, or while one blocks answer to
// it has not drained, the node answers nothing more that peer asks (see
// ASK_QUEUE). A blocks answer of today's chain is far smaller. A full one is
// larger, so it waits alone.
const SEND_LOW_MARK = 1024 * 1024;
// Unsent bytes of all peers together. Past it the peer with the most is let go.
// 36 inbound peers can hold at most 36 times 11 MiB under the low mark, about
// 400 MiB, only when every answer is a full 10 MiB one. 256 MiB of strings
// stays inside the heap of a node on a server with 2 GB of memory.
const MAX_SEND_TOTAL = 256 * 1024 * 1024;
// Text a held peer may leave waiting to be read: one line of the size cap and
// one more chunk. The socket is paused while the peer is held, so an honest
// peer never passes this.
const MAX_INPUT_WAIT = MAX_LINE_CHARS + 1024 * 1024;
// Each peer pays for the work its lines cost the node: one token a line, one
// for each id it names in an inv or getdata, one for each block read for its
// getblocks. Tokens come back at READ_RATE a second up to READ_BURST. A peer
// with none left is held as above until it has one again. An honest node
// syncing at 1,000 blocks a second is never held. 36 peers at this rate cost the
// node what 36 honest peers syncing from it at once cost.
const READ_RATE = 1_000;
// Round 8 (f): one full waiting list (MEMPOOL_MAX_TXS, 5,000 transfers) relayed
// by one launch day peer costs 5,000 inv lines of one id (1 for the line, 1 for
// the id, 1 for the end of the list) and 5,000 tx lines (1 each): 20,000. A
// block inv (3) and the block line (1) come on top. The burst holds all of it
// and 476 more, so an honest full list never runs a reader dry.
const READ_BURST = 20_480;
// Round 8 (d): a line that announces or carries a block is read while the
// peer's tokens are above minus this, so it never waits for the refill. The
// refill is the same, so over time the peer pays for these lines too.
const BLOCK_RESERVE = 64;
// Round 8c (ruling on H7 and H10): block id steps (a lookup for an inv, a read
// from disk for a getdata) also draw on a second bucket per peer, of
// BLOCK_ID_BURST refilled at READ_RATE. So the one time burst of block work stays
// at its round 7 size while transfers keep READ_BURST. A block line we are handed
// never draws on it. An honest peer sends 1 block id per inv (launch day) and
// at most 16 per getdata, far under it.
const BLOCK_ID_BURST = 2_000;
// Round 8 (a, b, c): transactions are announced per peer from a queue, not
// written at once. Lists of at most TX_INV_IDS ids leave it every TX_INV_MS,
// and only while the peer has less than TX_LOW_MARK bytes unsent. A tx answer
// is written only under the same mark, so a block line written now waits
// behind at most TX_LOW_MARK bytes and one transaction.
// The reader pays 1 + 16 + 1 = 18 tokens for one full list and 1 a tx line for
// the 16 it then asks for: 34 tokens each 64 ms, 531 a second, 53% of
// READ_RATE. A full waiting list of 5,000 transfers and 1,000 reserve releases takes
// 6,000 / 16 x 64 ms = 24 s. Its reader pays 12,750 of the READ_BURST of 20,480.
const TX_INV_IDS = 16;
const TX_INV_MS = 64;
const TX_LOW_MARK = 64 * 1024;
// Ids waiting to be announced to one peer, and ids one peer offered that wait
// to be asked for: at most the waiting list, the oldest dropped. Relay of a
// transaction to one peer is best effort: the peer hears of it from another
// peer or in a block. This is the one place where dropping is right.
const TX_QUEUE_IDS = MEMPOOL_MAX_TXS + MEMPOOL_MAX_RELEASES;
// Round 8 (g): transfers asked of one peer and not yet received. 1 MiB of
// transfers of the mean size the waiting list allows (MEMPOOL_MAX_BYTES /
// MEMPOOL_MAX_TXS = 5,355 bytes, 10,710 hex characters and a 32 character
// frame) is 97, fewer than 128, so the window is 97.
const TX_WINDOW = Math.min(128, Math.floor((1024 * 1024) / (2 * 5_355 + 32)));
// Transaction getdata lists of one peer that wait for an answer. A full queue
// drops the newest list: the asker is not held for it.
const TX_ASK_QUEUE = 64;
// Round 8c (P18). An honest node of either version sends a tx line only as the
// answer to a getdata. A peer owes a transfer while an ask of this node to it
// is not answered. A tx line from a peer that owes none is dropped unread, and
// more than UNASKED_TX_LIMIT of those in UNASKED_TX_MS is a fault. A transfer
// whose id was not asked of the peer is a fault.
// Build round 6 (PP3): an ask that timed out keeps its place in the window
// until its answer comes, until the peer answers a later ask (answers come in
// the order of the asks in both versions), or for TX_LATE_MS. So asks do not
// grow faster than answers, and an open ask is not forgotten. At most
// TX_LATE_IDS asks of one peer are remembered.
const TX_LATE_MS = 5 * 60_000;
const TX_LATE_IDS = 1_024;
const UNASKED_TX_LIMIT = 4;
const UNASKED_TX_MS = 60_000;
// An ask for a transfer that is not answered in this time frees its place, and
// the id is asked of another peer that offered it. Never more than the sync
// timeout. Each peer keeps its own offers (at most TX_QUEUE_IDS), so no peer
// can push out what another one offered (PP12, PP17).
const TX_ASK_MS = 5_000;
// Ids the waiting list refused, node wide, cleared when a block comes. An id
// here is not asked for again from anyone.
const REJECTED_IDS = 20_000;
// After TX_REJECT_LIMIT refused transfers from one peer in TX_REJECT_MS, it is
// asked for at most TX_SLOW_RATE transfers a second for TX_PAUSE_MS. This is no
// fault: a launch day peer at a full waiting list relays transfers the new
// eviction step refuses, and an outsider can hand an honest peer transfers that
// conflict with ours (PP13). So what it offers meanwhile is kept and asked for,
// and a transfer that is taken gives its place back at once. A refused transfer
// costs no signature check: the signature is checked last.
const TX_REJECT_LIMIT = 32;
const TX_REJECT_MS = 60_000;
const TX_PAUSE_MS = 60_000;
const TX_SLOW_RATE = 4;
const TX_SLOW_BURST = 8;
// PP1. A transfer whose nonce is ahead of what this node knows of its sender
// came too early. Its id waits until the nonces before it are here, then at
// most TX_GAP_RUN of the sender's waiting ids are asked for again in order.
// After a block TX_GAP_STEP waiting ids are looked at per turn of the event loop.
const TX_GAP_RUN = 16;
const TX_GAP_STEP = 200;
// While a sync stores new blocks, transfers are not asked for: a node behind
// would refuse transfers that are good at the peer's tip. The hold lasts only
// while blocks really arrive: SYNC_TX_QUIET_MS after the last block a sync
// stored, transfers are asked again whatever any peer claims. Ids offered
// meanwhile wait in the want queues.
const SYNC_TX_QUIET_MS = 5_000;
const SYNC_TX_START_MS = 60_000;
// Round 8c (P19). A line longer than this is read only as the answer to an
// open ask of this node (blocks, a block, a transfer, peers). The largest honest line
// that is not such an answer is a cert, 5,273 bytes or 10,546 hex characters
// with its frame. An inv or getdata holds at most MAX_LIST_IDS ids.
const SMALL_LINE_CHARS = 16 * 1024;
// Build round 6. The largest type, a type 3 of 16,366 bytes, is 32,732 hex characters.
const MAX_TX_CHARS = 64 * 1024;
// The answer to the one getpeers of a connection (PP18). An honest one names at most the
// peers of a node, 36 inbound ones and those it dialed, each up to 283 characters.
const MAX_PEERS_CHARS = 128 * 1024;
// Input of all peers together that waits, unfinished lines included (PP10), in characters. A
// character takes one or two bytes, so this is at most 256 MiB of memory. Past it one of
// the peers that hold more than INPUT_LARGE has its unfinished block answer left unread, or is
// let go without a ban when it holds something else.
const MAX_INPUT_TOTAL = 128 * 1024 * 1024;
const INPUT_LARGE = 1024 * 1024;
const INPUT_STEP = 64 * 1024;
// Bytes of answers one address may take (PP16), as buckets that start full. An answer that
// finds its bucket empty waits, it is never refused. The transfers of one full waiting list
// are 54 MB of hex and its reserve releases 33 MB. The chain takes at most one block of 4 MB in 75 s, 107 KB of hex a second.
// A transfer served more than SERVE_REPEATS times on one connection costs SERVE_REPEAT_COST
// times its size: an honest node asks again only for one that came before its turn.
const SERVE_TX_BURST = 96 * 1024 * 1024;
const SERVE_TX_RATE = 1024 * 1024;
const SERVE_BLOCK_BURST = 256 * 1024 * 1024;
const SERVE_BLOCK_RATE = 8 * 1024 * 1024;
const SERVE_REPEATS = 2;
const SERVE_REPEAT_COST = 16;
// A line longer than this is checked for its bracket depth before the parse.
// An honest line goes 3 deep (a peers answer). Past MAX_DEPTH it is a fault.
const DEPTH_CHECK_CHARS = 4 * 1024;
const MAX_DEPTH = 8;
// Lines and ids handled for one peer before the event loop gets a turn.
const PUMP_STEPS = 64;
// What a peer asks of the node (getblocks, getdata, getpeers) waits in a queue
// of at most ASK_QUEUE while the peer is held, and its inv lists in one of
// LOOK_QUEUE while it has no read token. The node goes on reading the peer's
// other lines, its answers to our own requests among them, so two nodes that
// are held by each other still read each other and drain. Only a full queue
// stops the reading. An honest node has one getblocks open and a getdata for
// each item it was offered and lacks.
const ASK_QUEUE = 64;
const LOOK_QUEUE = 64;
// A peer whose ask queue stays full while it is held for one sync timeout is
// let go without a ban: it asks and does not read. An honest node reads what
// it asked for, so its answer drains long before that.
const ASK_STUCK = 1;
// PP2: a peer that took at least this much from the node in that time does read, only slowly.
const ASK_STUCK_BYTES = 64 * 1024;
// Inbound connections from one address key (hostKey), keep list addresses
// aside (round 7, H4).
// An IPv6 address counts here by its /32 (see slotKey), because a /48 with
// 65,536 keys of hostKey costs nothing at a tunnel broker.
const PER_ADDRESS = 4;
// The inbound peers connected longest that were useful (see P2P.useful)
// never give their slot up to a newcomer.
const PROTECTED_SLOTS = 8;
// Round 8 (h): the inbound peers connected longest that sent a valid line after
// their hello also keep their slot. With PROTECTED_SLOTS at most 16 of the 32
// inbound slots are protected, and at least 16 turn over.
const AGED_SLOTS = 8;
// Ids in one inv or getdata list. An honest node names one id per inv and asks
// only for ids it was offered, so its lists hold one id. This is true of the
// launch day code too (announce and onInv there).
const MAX_LIST_IDS = 16;
// The largest block in hex, as in MAX_LINE_CHARS. A blocks answer whose text
// plus this still fits under BLOCKS_REPLY_BUDGET was not cut for its size.
const MAX_BLOCK_CHARS = 8_044_552;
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

// The key inbound slots are counted under (round 7, H4): hostKey, except that
// a global IPv6 address stands for its whole /32. A link local address and ::1
// keep their hostKey.
export function slotKey(host: string): string {
  const key = hostKey(host);
  if (!key.endsWith('::/64')) return key;
  const g = key.slice(0, -5).split(':');
  return `${g[0]}:${g[1]}::/32`;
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
  // Unsent bytes of all peers together, in bytes. Default MAX_SEND_TOTAL.
  sendTotal?: number;
  // Input of all peers together that waits, in characters. Default MAX_INPUT_TOTAL.
  inputTotal?: number;
  // The byte buckets for answers. Defaults SERVE_TX_BURST and its neighbours.
  serve?: { txBurst?: number; txRate?: number; blockBurst?: number; blockRate?: number };
  // Inbound connections from one address key (slotKey). Default PER_ADDRESS.
  // Tests of other rules that open many loopback peers set it high.
  inboundPerAddress?: number;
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
  // The pace check (see outpaced): when its window began and how many blocks
  // this sync stored in it.
  // A sync that a turn started has none until its first check.
  windowAt?: number;
  windowStored?: number;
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
  // Round 8 (P17). Input is kept so that no character is copied or searched
  // twice: whole lines wait in lines (from lineAt on, linesChars characters
  // together), and the start of a line with no end yet waits in parts, chunk
  // by chunk, partChars characters together. Only a new chunk is searched for
  // a line end, and the parts are joined once, when the end comes.
  lines: string[] = [];
  lineAt = 0;
  linesChars = 0;
  parts: string[] = [];
  partChars = 0;
  // The most characters the unfinished line may have, from its first ones. null: not looked at yet.
  partCap: number | null = null;
  // Set while the rest of a block answer is left unread (see inputTotal): its length so far and
  // the id of its block, or null when its header does not read.
  unread: { chars: number; id: string | null } | null = null;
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
  // The height this peer claims for the choice of the sync place and for short
  // answers: from its hello, raised only by a block from it that this node
  // stored. height above may also be raised by blocks that were only checked.
  claimed = 0;
  // A write to this peer was refused by the socket and its 'drain' has not come yet.
  drainWait = false;
  // A blocks answer to this peer is still waiting for that drain.
  answerOpen = false;
  // What this peer asked of the node and is not answered yet (getblocks,
  // getdata, getpeers), and the inv lists it sent that are not looked up yet.
  asks: Msg[] = [];
  looks: Msg[] = [];
  // The getdata and the inv whose ids are being handled, one id at a time.
  askWork: IdWork | null = null;
  lookWork: IdWork | null = null;
  // Runs while the ask queue is full and the peer is held (see ASK_STUCK).
  stuckTimer: NodeJS.Timeout | null = null;
  // Its read tokens (see READ_RATE) and when they were last refilled.
  tokens = READ_BURST;
  tokensAt = performance.now();
  // Its block id tokens (see BLOCK_ID_BURST), when they were last refilled, and the
  // timer that hands its block id work on once they are back.
  blockIdTokens = BLOCK_ID_BURST;
  blockIdAt = performance.now();
  blockDryTimer: NodeJS.Timeout | null = null;
  // A timer that hands this peer's input on once it has tokens again, and
  // whether a turn of the event loop for it is already asked for.
  dryTimer: NodeJS.Timeout | null = null;
  pumpQueued = false;
  // When the connection was made, and when the peer was last useful (see
  // useful): the order inbound peers give their slots up in.
  connectedAt = 0;
  usefulAt = 0;
  // Round 7 (H6c): set once this peer has held the sync place, and the time its
  // last batch that stored blocks took per stored block, from the getblocks to
  // the last block stored. null: no such batch yet.
  tried = false;
  pace: number | null = null;
  // Round 8 (h): set by the first valid line after hello.
  spoke = false;
  // Round 8. Ids to announce to this peer and the timer that sends them.
  txOut = new Set<string>();
  // Input held when the sum over all peers was last taken.
  inputSeen = 0;
  txTimer: NodeJS.Timeout | null = null;
  // Inv lists that carry block ids, looked up before any other (see BLOCK_RESERVE).
  blockLooks: Msg[] = [];
  blockWork: IdWork | null = null;
  // Its getdata lists for transactions, answered only under TX_LOW_MARK.
  txAsks: Msg[] = [];
  txAskWork: IdWork | null = null;
  // Ids it offered that we lack (txOffers). Those of them that are to be asked of it now
  // (txWant), and those asked of it, with the time and the number of the ask.
  txOffers = new Set<string>();
  txWant = new Set<string>();
  txAsked = new Map<string, TxAsk>();
  txAskSeq = 0;
  txAskTimer: NodeJS.Timeout | null = null;
  txAskDue = 0;
  // Asks that timed out or were met by another peer, so a late answer is no fault. txLateOpen
  // counts those whose answer may still come: they keep their place in the window (PP3).
  txLate = new Map<string, TxAsk>();
  txLateOpen = 0;
  // When its last tx line came, and how many asks timed out since a transfer of it was taken.
  txLineAt = 0;
  txMisses = 0;
  // Times of tx lines it sent unasked, and of transfers of it the waiting list refused. Until
  // txPauseUntil it is asked for few (TX_SLOW_RATE), paid from txSlowTokens.
  unaskedAt: number[] = [];
  rejectsAt: number[] = [];
  txPauseUntil = 0;
  txSlowTokens = 0;
  txSlowAt = 0;
  // Answers this node still waits for: block lines, and the one peers line.
  blocksDue = 0;
  peersDue = 0;
  // How often each transfer was served on this connection, and its byte buckets when its
  // address has none (see serveOf).
  txServed = new Map<string, number>();
  serve: ServeBudget | null = null;
  serveTimer: NodeJS.Timeout | null = null;
  helloTimer: NodeJS.Timeout | null = null;
  // Round 8c (iv): the bytes written when its full txAsks queue was last seen, and the timer.
  txStuckTimer: NodeJS.Timeout | null = null;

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

// One ask for a transfer: when, its number on this connection, and whether its answer may still come.
interface TxAsk {
  at: number;
  seq: number;
  open: boolean;
}

// The byte buckets for the answers to one address (PP16).
interface ServeBudget {
  tx: number;
  block: number;
  at: number;
}

type Msg = Record<string, unknown> & { type: string };
type IdWork = { kind: 'inv' | 'getdata'; blocks: string[]; txs: string[]; i: number; wantBlocks: string[]; wantTxs: string[] };

// One pass over the line: the depth of brackets outside strings (round 8c, P19).
// A string is skipped with indexOf to its closing quote, so the long hex
// strings of an honest answer cost about what a copy costs.
export function tooDeep(line: string): boolean {
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 34) {
      let j = i + 1;
      for (;;) {
        j = line.indexOf('"', j);
        // An open string: the parse refuses the line.
        if (j === -1) return false;
        let k = j - 1;
        while (line.charCodeAt(k) === 92) k--;
        // An even run of backslashes before the quote: it ends the string.
        if ((j - 1 - k) % 2 === 0) break;
        j++;
      }
      i = j;
    } else if (c === 91 || c === 123) {
      if (++depth > MAX_DEPTH) return true;
    } else if (c === 93 || c === 125) depth--;
  }
  return false;
}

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
  // The counter for Peer.connectedAt and Peer.usefulAt.
  private connSeq = 0;
  // Address key to the slow mark of a peer from there (see SLOW_KEYS).
  private slowKeys = new Map<string, { until: number; resumeFrom: number | null }>();
  // Address key to the last pace of a peer from there (see movePlace).
  private paceKeys = new Map<string, number>();
  // Turns alternate: a work turn goes to the waiting peer with the highest
  // rank, an age turn to the one that has waited longest.
  private farKind: 'work' | 'age' = 'work';
  // True when the last choice between a normal sync and a waiting peer went to a waiting peer.
  private farLast = false;
  private wakeTimer: NodeJS.Timeout | null = null;
  // Address key to the fork slot a peer left behind when it hung up (see PARK_LIMIT).
  private parked = new Map<string, { slot: ForkSlot; at: number }>();
  // Block id to the time of the last store damage line for it (see served).
  private damageLogged = new Map<string, number>();
  private parkTimer: NodeJS.Timeout | null = null;
  private onBlock = (e: { id: Uint8Array }) => {
    // A new block may make a refused transfer good again (round 8c, P18).
    this.rejectedTx.clear();
    this.announce('block', toHex(e.id));
    this.scanGaps();
  };
  private onTx = (e: { txid: Uint8Array }) => this.announce('tx', toHex(e.txid));
  // Round 8 (g): transaction ids asked of some peer and not received yet.
  private txInFlight = new Map<string, Peer>();
  // Transaction id to the peers that hold it in their txOffers, no more and no less.
  private txAnnouncers = new Map<string, Peer[]>();
  private rejectedTx = new Set<string>();
  // PP1. Ids that came before their turn, to "sender:nonce", and back. An id is here only
  // while some peer holds it in its txOffers.
  private txGaps = new Map<string, string>();
  private gapKeys = new Map<string, string[]>();
  private gapScan: Iterator<string> | null = null;
  // Byte buckets by address key (slotKey), the least recently used first.
  private serveKeys = new Map<string, ServeBudget>();
  // When a sync last moved our tip, and the timer that asks again after the hold.
  private syncStoredAt = 0;
  private syncStartHoldAt = -Infinity;
  private txHoldTimer: NodeJS.Timeout | null = null;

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
  // this node dials and the keep list. An address key outside that list holds
  // at most PER_ADDRESS of them. When every slot is taken, the oldest
  // connection that has not said hello gives its slot up. When none is left
  // and the newcomer's address holds fewer slots than the address that holds
  // the most, a peer of that address gives its slot up: the one useful least
  // recently (see useful), and among peers never useful the oldest.
  // Round 8 (h): the one to go is the youngest connection of that address that
  // is not protected. Protected are the PROTECTED_SLOTS longest connected
  // useful peers and the AGED_SLOTS longest connected peers that sent a valid
  // line after their hello. When every address holds one slot, it is the
  // youngest unprotected connection of all. With none, the newcomer is refused.
  private admit(socket: Socket): boolean {
    const host = socket.remoteAddress ?? '?';
    if (this.isBanned(host)) return false;
    const keep = this.keepKeys();
    const key = hostKey(host);
    const ours = keep.has(key);
    const inbound = [...this.peerSet].filter((p) => p.direction === 'in' && !p.socket.destroyed);
    const count = new Map<string, Peer[]>();
    for (const p of inbound) {
      if (keep.has(this.addressKey(p))) continue;
      const k = slotKey(p.socket.remoteAddress ?? p.host);
      const list = count.get(k);
      if (list) list.push(p);
      else count.set(k, [p]);
    }
    const same = count.get(slotKey(host)) ?? [];
    if (!ours && same.length >= (this.opts.inboundPerAddress ?? PER_ADDRESS)) {
      const silent = same.find((p) => !p.ready);
      if (!silent) return false;
      this.part(silent, 'gave its slot up to a newer connection from its address, it had not said hello');
      return true;
    }
    if (inbound.length < MAX_INBOUND || (ours && inbound.length < MAX_INBOUND + KEEP_SLOTS)) return true;
    const silent = inbound.find((p) => !p.ready);
    if (silent) {
      this.part(silent, 'gave its slot up, it had not said hello');
      return true;
    }
    if (ours) return false;
    let most = 0;
    for (const list of count.values()) most = Math.max(most, list.length);
    if (same.length >= most) return false;
    const byAge = [...inbound].sort((p, q) => p.connectedAt - q.connectedAt);
    const kept = new Set([
      ...byAge.filter((p) => p.usefulAt > 0).slice(0, PROTECTED_SLOTS),
      ...byAge.filter((p) => p.ready && p.spoke).slice(0, AGED_SLOTS),
    ]);
    let out: Peer | null = null;
    for (const list of count.values()) {
      if (list.length !== most) continue;
      for (const p of list) if (!kept.has(p) && (!out || p.connectedAt > out.connectedAt)) out = p;
    }
    if (!out) return false;
    this.part(out, `gave its slot up to a newcomer, its address holds ${most} slots`);
    return true;
  }

  // A peer was useful when this node took something new from it: a block it
  // stored or a transaction it took into its waiting list. Being served blocks
  // counts for nothing, and neither does a hello.

  private useful(peer: Peer): void {
    peer.usefulAt = ++this.connSeq;
  }

  private addressKey(peer: Peer): string {
    return hostKey(peer.socket.remoteAddress ?? peer.host);
  }

  // A peer this node dialed from its --connect list, or one from an address of the keep list.
  private isOurs(peer: Peer, keep: Set<string>): boolean {
    return keep.has(this.addressKey(peer)) || (peer.direction === 'out' && keep.has(hostKey(peer.host)));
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
        // A failed accept (out of file handles) is an 'error' on the server. With no listener it
        // would stop the node. It loses one connection, so it is logged and the server goes on.
        server.on('error', (e: Error) => this.log(`p2p-server-error ${logSafe(e.message)}`));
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
    socket.once('connect', () => {
      this.helloLater(peer);
      this.sendHello(peer);
    });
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
    this.broadcast({ type: 'checkpoint', hex }, knownKey('cp:', hex));
  }

  relayCert(cert: CheckpointKeyCert): void {
    const hex = toHex(serializeCert(cert));
    this.broadcast({ type: 'cert', hex }, knownKey('cert:', hex));
  }

  private attach(socket: Socket, direction: 'in' | 'out', host: string, port: number): Peer {
    const peer = new Peer(socket, direction, host, port);
    peer.connectedAt = ++this.connSeq;
    this.peerSet.add(peer);
    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    if (direction === 'in') {
      this.helloLater(peer);
      this.sendHello(peer);
    }
    socket.on('data', (chunk: string) => this.onData(peer, chunk));
    socket.on('drain', () => {
      peer.drainWait = false;
      peer.answerOpen = false;
      this.pump(peer);
      this.flushTx(peer);
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      if (peer.helloTimer) {
        clearTimeout(peer.helloTimer);
        this.timers.delete(peer.helloTimer);
        peer.helloTimer = null;
      }
      this.clearDry(peer);
      this.clearStuck(peer);
      peer.asks = [];
      peer.looks = [];
      peer.askWork = null;
      peer.lookWork = null;
      this.clearInput(peer);
      this.peerSet.delete(peer);
      this.closeTx(peer);
      this.park(peer);
      if (peer.ready) this.log(`peer-disconnected ${peer.label()}`);
      if (peer.sync) {
        this.endSync(peer);
        this.syncFromAnotherPeer();
      }
    });
    return peer;
  }

  // A connection that has not said hello in time is let go without a ban. An inbound one has
  // this long from the moment it came, one this node dialed from the moment it was made (PP15).
  // A persistent peer is then dialed again. After a long piece of work the timers run before the
  // sockets are read, so the end is judged after the next read of the sockets: a hello that came
  // in time counts.
  private helloLater(peer: Peer): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      peer.helloTimer = null;
      setImmediate(() => {
        if (!peer.ready && !peer.socket.destroyed) this.part(peer, 'no hello in time');
      });
    }, this.opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
    peer.helloTimer = t;
    this.timers.add(t);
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
  // When the unsent bytes of all peers pass MAX_SEND_TOTAL, the peer with the
  // most is let go the same way.
  private send(peer: Peer, msg: Msg): void {
    if (peer.socket.destroyed) return;
    const line = JSON.stringify(msg) + '\n';
    if (peer.socket.writableLength + line.length > (this.opts.sendBacklog ?? MAX_SEND_BACKLOG)) {
      this.log(`peer-dropped ${peer.label()} does not read what it asked for, ${peer.socket.writableLength} bytes wait`);
      peer.socket.destroy();
      return;
    }
    if (!peer.socket.write(line)) peer.drainWait = true;
    if (peer.socket.writableLength === 0) return;
    const cap = this.opts.sendTotal ?? MAX_SEND_TOTAL;
    for (let n = 0; n <= this.peerSet.size; n++) {
      let total = 0;
      let most: Peer | null = null;
      for (const p of this.peerSet) {
        if (p.socket.destroyed) continue;
        total += p.socket.writableLength;
        if (!most || p.socket.writableLength > most.socket.writableLength) most = p;
      }
      if (!most || total <= cap) return;
      this.log(`peer-dropped ${most.label()} holds the most unsent bytes, ${most.socket.writableLength} of ${total} for all peers`);
      most.socket.destroy();
    }
  }

  // ---- input: backpressure and read tokens (round 7, H7 and H10) ----

  // The peer is held: the node answers nothing more it asks until the drain.
  private held(peer: Peer): boolean {
    return peer.drainWait && (peer.answerOpen || peer.socket.writableLength > SEND_LOW_MARK);
  }

  // Brings the peer's read tokens up to date and gives back how many it has.
  private readTokens(peer: Peer): number {
    const now = performance.now();
    if (peer.tokens < READ_BURST) peer.tokens = Math.min(READ_BURST, peer.tokens + ((now - peer.tokensAt) * READ_RATE) / 1000);
    peer.tokensAt = now;
    return peer.tokens;
  }

  private blockIdTokensOf(peer: Peer): number {
    const now = performance.now();
    if (peer.blockIdTokens < BLOCK_ID_BURST) peer.blockIdTokens = Math.min(BLOCK_ID_BURST, peer.blockIdTokens + ((now - peer.blockIdAt) * READ_RATE) / 1000);
    peer.blockIdAt = now;
    return peer.blockIdTokens;
  }

  // Block id work waits for its tokens: never dropped, never a fault.
  private blockDry(peer: Peer, need: number): void {
    if (peer.blockDryTimer !== null || this.stopped) return;
    const ms = Math.max(1, Math.ceil(((need - peer.blockIdTokens) * 1000) / READ_RATE));
    const t = setTimeout(() => {
      this.timers.delete(t);
      peer.blockDryTimer = null;
      this.pump(peer);
    }, ms);
    peer.blockDryTimer = t;
    this.timers.add(t);
  }

  // Whether the next ask is a step over block ids.
  private askIsBlockIds(peer: Peer): boolean {
    if (peer.askWork) return peer.askWork.i < peer.askWork.blocks.length;
    return peer.asks.length > 0 && peer.asks[0].type === 'getdata';
  }

  private clearDry(peer: Peer): void {
    if (peer.blockDryTimer !== null) {
      clearTimeout(peer.blockDryTimer);
      this.timers.delete(peer.blockDryTimer);
      peer.blockDryTimer = null;
    }
    if (peer.dryTimer === null) return;
    clearTimeout(peer.dryTimer);
    this.timers.delete(peer.dryTimer);
    peer.dryTimer = null;
  }

  // The peer has no read token left. Its input waits, and a timer hands it on
  // once a token is back.
  private dry(peer: Peer): void {
    if (peer.dryTimer !== null || this.stopped) return;
    const ms = Math.max(1, Math.ceil(((1 - peer.tokens) * 1000) / READ_RATE));
    const t = setTimeout(() => {
      this.timers.delete(t);
      peer.dryTimer = null;
      this.pump(peer);
    }, ms);
    peer.dryTimer = t;
    this.timers.add(t);
  }

  private pumpLater(peer: Peer): void {
    if (peer.pumpQueued) return;
    peer.pumpQueued = true;
    setImmediate(() => {
      peer.pumpQueued = false;
      this.pump(peer);
    });
  }

  // Input that waits while the peer has no read token or a full queue. The
  // socket is paused, and a peer that still makes it pass MAX_INPUT_WAIT is let
  // go without a ban.
  private hold(peer: Peer): void {
    peer.socket.pause();
    const waiting = peer.linesChars + peer.partChars;
    if (waiting > MAX_INPUT_WAIT) this.part(peer, `sends more than it reads, ${waiting} characters wait`);
  }

  private clearInput(peer: Peer): void {
    peer.lines = [];
    peer.lineAt = 0;
    peer.linesChars = 0;
    peer.parts = [];
    peer.partChars = 0;
    peer.partCap = null;
    peer.unread = null;
  }

  // The first characters of an unfinished line name its type, as those of a whole one do (see
  // lineGate). They are looked at once, when the line passes SMALL_LINE_CHARS, so a line that
  // answers nothing is a fault then and does not wait in memory up to MAX_LINE_CHARS (PP10).
  // A tx line gets room for the largest transfer: whether it is owed is judged when it ends.
  private partCapOf(peer: Peer): number {
    const head = this.partHead(peer, 32);
    if (head.startsWith('{"type":"tx",')) return MAX_TX_CHARS;
    if (head.startsWith('{"type":"peers",') && peer.peersDue > 0) return MAX_PEERS_CHARS;
    if (head.startsWith('{"type":"blocks",') && this.owesBlocks(peer)) return MAX_LINE_CHARS;
    if (head.startsWith('{"type":"block",') && peer.blocksDue > 0) return MAX_LINE_CHARS;
    return SMALL_LINE_CHARS;
  }

  // PP10. When the waiting input of all peers passes its bound, one that holds a large part of
  // it gives way: one that was never useful first, and among those the youngest. Many honest
  // peers can answer for the same full block at once, so a peer in the middle of a block answer
  // stays connected: what came of that line is let go and the rest of it is left unread.
  private inputTotal(): void {
    const cap = this.opts.inputTotal ?? MAX_INPUT_TOTAL;
    const large = Math.min(INPUT_LARGE, cap / 2);
    let total = 0;
    const holders: Peer[] = [];
    for (const p of this.peerSet) {
      const n = p.linesChars + p.partChars;
      total += n;
      if (n > large) holders.push(p);
    }
    if (total <= cap || holders.length === 0) return;
    holders.sort((p, q) => Number(p.usefulAt > 0) - Number(q.usefulAt > 0) || q.connectedAt - p.connectedAt);
    const out = holders[0];
    if (out.partChars > INPUT_LARGE && this.partHead(out, 32).startsWith('{"type":"block",')) return this.leaveUnread(out, total);
    this.part(out, `holds ${out.linesChars + out.partChars} characters of input, ${total} wait for all peers`);
    this.clearInput(out);
  }

  // The first n characters of the unfinished line.
  private partHead(peer: Peer, n: number): string {
    let head = '';
    for (const p of peer.parts) {
      head += p.slice(0, n - head.length);
      if (head.length >= n) break;
    }
    return head;
  }

  // Lets go of an unfinished block answer. Its header names the block, so the node can ask for it
  // again once the line has ended.
  private leaveUnread(peer: Peer, total: number): void {
    const frame = '{"type":"block","hex":"';
    const head = this.partHead(peer, frame.length + 2 * HEADER_BYTES);
    let id: string | null = null;
    try {
      if (head.startsWith(frame)) id = toHex(blockId(parseHeader(fromHex(head.slice(frame.length)))));
    } catch (e) {
      // Bytes that are no header. Anything else is not expected here and is said.
      if (!(e instanceof ConsensusError)) this.log(`block-unread ${peer.label()} its header does not read: ${logSafe((e as Error)?.message)}`);
    }
    this.log(`block-unread ${peer.label()} ${peer.partChars} characters of a block answer are let go, ${total} characters of input wait for all peers`);
    peer.unread = { chars: peer.partChars, id };
    peer.parts = [];
    peer.partChars = 0;
    peer.partCap = null;
  }

  // The rest of a block answer that is left unread. Gives back where the next line starts in the
  // chunk, or -1 when the chunk ends first. The line costs a token and answers one ask, like one
  // that is read. The block is looked up as one the peer announced: asked for again if still missing.
  private passUnread(peer: Peer, chunk: string): number {
    const u = peer.unread!;
    const nl = chunk.indexOf('\n');
    u.chars += nl === -1 ? chunk.length : nl;
    if (u.chars > MAX_LINE_CHARS) {
      this.drop(peer, 'line over the size cap');
      return -1;
    }
    if (nl === -1) return -1;
    peer.unread = null;
    peer.tokens -= 1;
    if (peer.blocksDue > 0) peer.blocksDue--;
    if (u.id !== null) peer.blockLooks.push({ type: 'inv', blockIds: [u.id], txIds: [] });
    return nl + 1;
  }

  // Only the new chunk is searched, each line is cut from it once, and the
  // parts of a line that came in many chunks are joined once. So the cost is
  // in proportion to what came in (round 8, P17). The caps are checked against
  // the running total of the unfinished line, so a long line is dropped as it
  // passes the cap, not when it ends.
  private onData(peer: Peer, chunk: string): void {
    if (peer.socket.destroyed) return;
    let from = 0;
    if (peer.unread !== null) {
      from = this.passUnread(peer, chunk);
      if (from === -1) return;
    }
    for (;;) {
      const nl = chunk.indexOf('\n', from);
      if (nl === -1) break;
      if (peer.partChars + (nl - from) > MAX_LINE_CHARS) return this.drop(peer, 'line over the size cap');
      let line = chunk.slice(from, nl);
      if (peer.parts.length > 0) {
        peer.parts.push(line);
        line = peer.parts.join('');
        peer.parts = [];
        peer.partChars = 0;
        peer.partCap = null;
      }
      peer.lines.push(line);
      // The line end counts too, so a run of empty lines is bounded as well.
      peer.linesChars += line.length + 1;
      from = nl + 1;
    }
    if (from < chunk.length) {
      const rest = from === 0 ? chunk : chunk.slice(from);
      peer.parts.push(rest);
      peer.partChars += rest.length;
      if (peer.partChars > MAX_LINE_CHARS) return this.drop(peer, 'line over the size cap');
      if (!peer.ready && peer.lineAt >= peer.lines.length && peer.partChars > MAX_HELLO_CHARS) return this.drop(peer, 'line before hello over the size cap');
      if (peer.ready && peer.partChars > SMALL_LINE_CHARS) {
        peer.partCap ??= this.partCapOf(peer);
        if (peer.partChars > peer.partCap) return this.drop(peer, `line of ${peer.partChars} characters that answers nothing it was asked`);
      }
    }
    // The sum over all peers is taken once for each INPUT_STEP a large input grows, not for every piece.
    const holds = peer.linesChars + peer.partChars;
    if (this.opts.inputTotal !== undefined || (holds > INPUT_LARGE && Math.abs(holds - peer.inputSeen) >= INPUT_STEP)) {
      peer.inputSeen = holds;
      this.inputTotal();
    }
    if (peer.socket.destroyed) return;
    this.pump(peer);
  }

  // The next whole line, taken from the queue without a copy. The used front
  // of the queue is let go once it is half of it, so taking a line costs the
  // same however many wait.
  private nextLine(peer: Peer): string | undefined {
    if (peer.lineAt >= peer.lines.length) return undefined;
    const line = peer.lines[peer.lineAt++];
    peer.linesChars -= line.length + 1;
    if (peer.lineAt >= peer.lines.length) {
      peer.lines = [];
      peer.lineAt = 0;
    } else if (peer.lineAt >= 1024 && peer.lineAt * 2 >= peer.lines.length) {
      peer.lines = peer.lines.slice(peer.lineAt);
      peer.lineAt = 0;
    }
    return line;
  }

  // Handles what the peer sent, one line, one ask or one id at a time, and at
  // most PUMP_STEPS of them before the event loop gets a turn. Lookups for its
  // inv lists need a read token. Its asks need a token too and wait while it is
  // held. Its other lines are read while it has a token and neither queue is
  // full. Lines come whole from onData, which is where the cost of input is
  // kept in proportion to its length.
  private pump(peer: Peer): void {
    for (let steps = 0; ; steps++) {
      if (peer.socket.destroyed || this.stopped) return;
      if (steps >= PUMP_STEPS) {
        peer.socket.pause();
        return this.pumpLater(peer);
      }
      const tokens = this.readTokens(peer);
      const paid = tokens >= 1;
      const blockIds = this.blockIdTokensOf(peer);
      // Block ids first, also on the reserve (round 8, d).
      const looksWait = peer.blockWork !== null || peer.blockLooks.length > 0;
      if (tokens > -BLOCK_RESERVE && looksWait && blockIds > -BLOCK_RESERVE) {
        if (!peer.blockWork) peer.blockWork = this.idWork(peer.blockLooks.shift()!);
        this.step(peer, peer.blockWork);
        continue;
      }
      if (looksWait && blockIds <= -BLOCK_RESERVE) this.blockDry(peer, 1 - BLOCK_RESERVE);
      if (paid && (peer.lookWork || peer.looks.length > 0)) {
        if (!peer.lookWork) peer.lookWork = this.idWork(peer.looks.shift()!);
        this.step(peer, peer.lookWork);
        continue;
      }
      if (paid && !this.held(peer) && (peer.askWork || peer.asks.length > 0) && this.mayServe(peer, 'block')) {
        if (blockIds >= 1 || !this.askIsBlockIds(peer)) {
          if (!this.askStep(peer)) return;
          continue;
        }
        this.blockDry(peer, 1);
      }
      // A transaction answer only while little waits unsent (round 8, c).
      if (paid && !this.held(peer) && peer.socket.writableLength < TX_LOW_MARK && (peer.txAskWork || peer.txAsks.length > 0) && this.mayServe(peer, 'tx')) {
        if (!peer.txAskWork) peer.txAskWork = this.idWork(peer.txAsks.shift()!);
        this.step(peer, peer.txAskWork);
        if (peer.socket.destroyed) return;
        continue;
      }
      if (peer.txAsks.length >= TX_ASK_QUEUE && peer.socket.writableLength >= TX_LOW_MARK) this.txStuckLater(peer);
      const blockNext = !paid && tokens > -BLOCK_RESERVE && this.blockLineNext(peer);
      if (!paid && !blockNext) this.dry(peer);
      if ((!paid && !blockNext) || peer.asks.length >= ASK_QUEUE || peer.looks.length >= LOOK_QUEUE || peer.blockLooks.length >= LOOK_QUEUE) {
        if (peer.asks.length >= ASK_QUEUE && this.held(peer)) this.stuckLater(peer);
        // A full queue stops the reading of a block line too, so the refill has to wake the peer (PP5).
        if (!paid) this.dry(peer);
        return this.hold(peer);
      }
      const line = this.nextLine(peer);
      if (line === undefined) {
        if (!peer.ready && peer.partChars > MAX_HELLO_CHARS) return this.drop(peer, 'line before hello over the size cap');
        peer.socket.resume();
        return;
      }
      peer.tokens -= 1;
      if (line.length > MAX_LINE_CHARS) return this.drop(peer, 'line over the size cap');
      if (!peer.ready && line.length > MAX_HELLO_CHARS) return this.drop(peer, 'line before hello over the size cap');
      if (line.trim() === '') continue;
      const gate = this.lineGate(peer, line);
      if (gate === 'skip') continue;
      if (gate !== null) return this.drop(peer, gate);
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        return this.drop(peer, 'line is not JSON');
      }
      if (msg === null || typeof msg !== 'object' || typeof (msg as Msg).type !== 'string') {
        return this.drop(peer, 'message has no type');
      }
      if (!this.guarded(peer, msg as Msg, () => this.handle(peer, msg as Msg))) return;
    }
  }

  // Runs one piece of work for a peer. A broken rule drops it, any other error
  // parts it. False when the peer is gone.
  private guarded(peer: Peer, msg: Msg, run: () => void): boolean {
    try {
      run();
    } catch (e) {
      const reason = `bad ${logSafe(msg.type)} message: ${logSafe((e as Error)?.message)}`;
      if (e instanceof ConsensusError || e instanceof PeerFault) this.drop(peer, reason);
      else this.part(peer, reason);
      return false;
    }
    return !peer.socket.destroyed;
  }

  // One id of a list. The ids were checked when the line was read, so an error here is this
  // node's own trouble, such as a damaged store: it is logged, the id is left out, and the peer
  // that named it is not blamed. It never ends the process (PP4).
  private step(peer: Peer, w: IdWork): void {
    const id = w.blocks[w.i] ?? w.txs[w.i - w.blocks.length] ?? '';
    try {
      this.idStep(peer, w);
    } catch (e) {
      this.damage(id, `block or transfer ${id}, named by a peer, is left out`, e);
    }
  }

  // The byte buckets of the peer's address, brought up to date (PP16). An address that is never
  // banned has them on the connection.
  private serveOf(peer: Peer): ServeBudget {
    const now = performance.now();
    const o = this.opts.serve ?? {};
    const txBurst = o.txBurst ?? SERVE_TX_BURST;
    const blockBurst = o.blockBurst ?? SERVE_BLOCK_BURST;
    const key = this.farBillKey(peer) === null ? null : slotKey(peer.socket.remoteAddress ?? peer.host);
    const b = (key === null ? peer.serve : this.serveKeys.get(key)) ?? { tx: txBurst, block: blockBurst, at: now };
    if (key === null) peer.serve = b;
    else {
      this.serveKeys.delete(key);
      if (this.serveKeys.size >= SLOW_KEYS) this.serveKeys.delete(this.serveKeys.keys().next().value!);
      this.serveKeys.set(key, b);
    }
    const s = (now - b.at) / 1000;
    b.tx = Math.min(txBurst, b.tx + s * (o.txRate ?? SERVE_TX_RATE));
    b.block = Math.min(blockBurst, b.block + s * (o.blockRate ?? SERVE_BLOCK_RATE));
    b.at = now;
    return b;
  }

  // Whether an answer of this kind may go now. One answer may take its bucket below zero. When
  // it may not, a timer hands the asks on once the bucket is above zero again.
  private mayServe(peer: Peer, kind: 'tx' | 'block'): boolean {
    const have = this.serveOf(peer)[kind];
    if (have > 0) return true;
    if (peer.serveTimer !== null || this.stopped) return false;
    const o = this.opts.serve ?? {};
    const rate = kind === 'tx' ? (o.txRate ?? SERVE_TX_RATE) : (o.blockRate ?? SERVE_BLOCK_RATE);
    const t = setTimeout(() => {
      this.timers.delete(t);
      peer.serveTimer = null;
      this.pump(peer);
    }, Math.max(10, Math.min(1000, Math.ceil((-have * 1000) / rate) + 1)));
    peer.serveTimer = t;
    this.timers.add(t);
    return false;
  }

  // Bytes of this connection the kernel took. A large write counts as it goes out, not only once
  // it is done.
  private sentBytes(peer: Peer): number {
    const s = peer.socket;
    const h = (s as unknown as { _handle?: { bytesWritten?: number; writeQueueSize?: number } | null })._handle;
    if (typeof h?.bytesWritten === 'number' && typeof h.writeQueueSize === 'number') return h.bytesWritten - h.writeQueueSize;
    return s.bytesWritten - s.writableLength;
  }

  // One ask: a getblocks or a getpeers whole, or one id of a getdata.
  private askStep(peer: Peer): boolean {
    if (peer.askWork) {
      this.step(peer, peer.askWork);
      return !peer.socket.destroyed;
    }
    const msg = peer.asks.shift()!;
    if (msg.type === 'getdata') {
      peer.askWork = this.idWork(msg);
      return true;
    }
    return this.guarded(peer, msg, () => (msg.type === 'getblocks' ? this.onGetBlocks(peer, msg) : this.onGetPeers(peer)));
  }

  // An ask is checked when it is read, so a broken one drops the peer at once,
  // and it waits in the queue until the peer is not held.
  private ask(peer: Peer, msg: Msg): void {
    if (msg.type === 'getblocks') {
      const from = msg.fromHeight;
      if (typeof from !== 'number' || !Number.isSafeInteger(from) || from < 0) throw new PeerFault('fromHeight');
      // Round 8c (P16): only the fields that are used wait in the queue.
      peer.asks.push({ type: 'getblocks', fromHeight: from, count: typeof msg.count === 'number' ? msg.count : undefined });
      return;
    }
    if (msg.type === 'getpeers') {
      peer.asks.push({ type: 'getpeers' });
      return;
    }
    if (msg.type === 'getdata') {
      const blocks = hexList(msg.blockIds);
      const txs = hexList(msg.txIds);
      // Round 8 (c): block ids are answered as asks, transaction ids wait for TX_LOW_MARK.
      if (txs.length > 0 && peer.txAsks.length < TX_ASK_QUEUE) peer.txAsks.push({ type: 'getdata', blockIds: [], txIds: txs });
      if (blocks.length > 0) peer.asks.push({ type: 'getdata', blockIds: blocks, txIds: [] });
      return;
    }
    peer.asks.push(msg);
  }

  private idWork(msg: Msg): IdWork {
    return { kind: msg.type === 'inv' ? 'inv' : 'getdata', blocks: hexList(msg.blockIds), txs: hexList(msg.txIds), i: 0, wantBlocks: [], wantTxs: [] };
  }

  private clearStuck(peer: Peer): void {
    if (peer.stuckTimer === null) return;
    clearTimeout(peer.stuckTimer);
    this.timers.delete(peer.stuckTimer);
    peer.stuckTimer = null;
  }

  private stuckLater(peer: Peer): void {
    if (peer.stuckTimer !== null || this.stopped) return;
    const sent = this.sentBytes(peer);
    const t = setTimeout(() => {
      this.timers.delete(t);
      peer.stuckTimer = null;
      if (peer.socket.destroyed || peer.asks.length < ASK_QUEUE || !this.held(peer)) return;
      // It reads, only slowly (PP2). The next look comes after the same time.
      if (this.sentBytes(peer) - sent >= ASK_STUCK_BYTES) return this.stuckLater(peer);
      this.part(peer, `does not read what it asked for, ${peer.asks.length} asks wait`);
    }, ASK_STUCK * this.syncTimeout());
    peer.stuckTimer = t;
    this.timers.add(t);
  }

  // One id of an inv or getdata. An inv's ids are looked up, and what the node
  // lacks is asked for in one getdata once the list is done. A getdata is
  // answered block by block, each under the same hold.
  private idStep(peer: Peer, w: IdWork): void {
    peer.tokens -= 1;
    const nb = w.blocks.length;
    if (w.i < nb) peer.blockIdTokens -= 1;
    if (w.i >= nb + w.txs.length) {
      if (peer.blockWork === w) peer.blockWork = null;
      else if (peer.lookWork === w) peer.lookWork = null;
      else if (peer.txAskWork === w) peer.txAskWork = null;
      else peer.askWork = null;
      if (w.kind === 'inv' && w.wantBlocks.length) {
        peer.blocksDue += w.wantBlocks.length;
        this.send(peer, { type: 'getdata', blockIds: w.wantBlocks, txIds: [] });
      }
      if (w.kind === 'inv' && w.wantTxs.length) this.wantTxs(peer, w.wantTxs);
      return;
    }
    const i = w.i++;
    if (w.kind === 'inv') {
      if (i < nb) {
        const id = w.blocks[i];
        peer.remember('block:' + id);
        if (this.chain.hasBlock(fromHex(id))) return;
        peer.refused = false;
        w.wantBlocks.push(id);
      } else {
        const id = w.txs[i - nb];
        peer.remember('tx:' + id);
        if (!this.rejectedTx.has(id) && !this.holdsTx(id)) w.wantTxs.push(id);
      }
      return;
    }
    if (i < nb) {
      const id = w.blocks[i];
      // A block that does not read back from this node's damaged store is left out.
      const found = this.served(() => this.chain.blockById(fromHex(id)));
      if (!found) return;
      peer.remember('block:' + id);
      const hex = toHex(serializeBlock(found.block));
      this.serveOf(peer).block -= hex.length;
      this.send(peer, { type: 'block', hex });
    } else {
      const id = w.txs[i - nb];
      const found = this.txOf(id);
      if (!found) return;
      const hex = toHex(serializeTx(found.tx));
      const times = (peer.txServed.get(id) ?? 0) + 1;
      if (times === 1 && peer.txServed.size >= TX_QUEUE_IDS) peer.txServed.delete(peer.txServed.keys().next().value!);
      peer.txServed.set(id, times);
      this.serveOf(peer).tx -= times > SERVE_REPEATS ? SERVE_REPEAT_COST * hex.length : hex.length;
      this.send(peer, { type: 'tx', hex });
    }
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

  private handle(peer: Peer, msg: Msg): void {
    if (!peer.ready) {
      if (msg.type !== 'hello') return this.drop(peer, `sent ${logSafe(msg.type)} before hello`);
      return this.onHello(peer, msg);
    }
    peer.spoke = true;
    switch (msg.type) {
      case 'getblocks':
      case 'getdata':
      case 'getpeers':
        return this.ask(peer, msg);
      case 'blocks':
        // A guard before the sync code: no honest answer holds more than SYNC_BATCH blocks.
        if (Array.isArray(msg.blocks) && msg.blocks.length > MAX_BLOCKS_LIST) {
          throw new PeerFault(`answer of ${msg.blocks.length} blocks, at most ${MAX_BLOCKS_LIST}`);
        }
        return this.onBlocks(peer, msg);
      case 'inv':
        return this.onInv(peer, msg);
      case 'block':
        return this.onBlockMsg(peer, msg);
      case 'tx':
        return this.onTxMsg(peer, msg);
      case 'checkpoint':
        return this.onCheckpoint(peer, msg);
      case 'cert':
        return this.onCert(peer, msg);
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
    const key = this.farBillKey(peer);
    const pace = key === null ? undefined : this.paceKeys.get(key);
    if (pace !== undefined) {
      peer.tried = true;
      peer.pace = pace;
    }
    peer.height = msg.height;
    peer.claimed = msg.height;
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
    peer.peersDue = 1;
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
    peer.remember(knownKey(prefix, hex));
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
    peer.tried = true;
    peer.sync = { from, back: 1, timer: null, movedAt: Date.now(), paid: false, windowAt: Date.now(), windowStored: 0 };
    // The first blocks of a sync are not here yet: the hold on transfer asks starts
    // now, but a start counts for this at most once per SYNC_TX_START_MS, so peers
    // that open sync after sync and deliver nothing hold the node 5 s a minute at most.
    if (Date.now() - this.syncStartHoldAt >= SYNC_TX_START_MS) {
      this.syncStartHoldAt = Date.now();
      this.syncStoredAt = Math.max(this.syncStoredAt, this.syncStartHoldAt);
    }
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
  // Round 7 (H6): the height a peer claims here is Peer.claimed, and peers this
  // node dialed from its --connect list or from the keep list come first.
  private syncFromAnotherPeer(): void {
    if (this.stopped || this.syncing()) return;
    const tipHeight = this.chain.tip().height;
    const { slow, pruned, ...c } = this.candidates(null);
    const best = c.best ?? slow;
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

  // The peers a normal sync can go to, but not this one: the best of those not
  // marked slow, the best of those marked slow, and one that is pruned too far.
  private candidates(but: Peer | null): { best: Peer | null; slow: Peer | null; pruned: Peer | null } {
    const tipHeight = this.chain.tip().height;
    const now = Date.now();
    const keep = this.keepKeys();
    let best: Peer | null = null;
    let slow: Peer | null = null;
    let pruned: Peer | null = null;
    let bestOurs = false;
    for (const p of this.peerSet) {
      if (p === but || !p.ready || p.wait || p.sync || p.socket.destroyed) continue;
      // A peer that showed a block we could not place is a choice like a taller one.
      if (!p.wants && (p.refused || p.claimed <= tipHeight)) continue;
      if (p.wants?.from !== undefined ? p.lowest > p.wants.from : !this.canServe(p)) {
        pruned = p;
        continue;
      }
      if (p.slowUntil > now) {
        if (!slow || this.servedBefore(p, slow)) slow = p;
        continue;
      }
      const ours = this.isOurs(p, keep);
      if (!best || (ours && !bestOurs) || (ours === bestOurs && this.servedBefore(p, best))) {
        best = p;
        bestOurs = ours;
      }
    }
    return { best, slow, pruned };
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
    // As chain.blocksFrom, one block at a time, so a block that does not read back from this
    // node's damaged store ends the batch before it. The asker is not blamed: it gets the blocks
    // below it, then an empty answer, ends its sync here and syncs from another peer.
    const end = Math.min(this.chain.tip().height, from + count - 1);
    for (let h = from < this.chain.lowestBlock() ? end + 1 : from; h <= end; h++) {
      const b = this.served(() => this.chain.blockAt(h));
      if (!b) break;
      const hex = toHex(serializeBlock(b));
      if (out.length > 0 && size + hex.length > BLOCKS_REPLY_BUDGET) break;
      out.push(hex);
      size += hex.length + 3;
    }
    // Each block read costs the asker a read token, the line itself paid one.
    peer.tokens -= Math.max(0, out.length - 1);
    this.serveOf(peer).block -= size;
    this.send(peer, { type: 'blocks', blocks: out, lowestBlock: this.chain.lowestBlock() });
    // At most one blocks answer is open: the next line waits for its drain.
    if (peer.drainWait) peer.answerOpen = true;
  }

  // Runs a read of a block for a peer. Damage to this node's store is never the asker's fault:
  // the read gives undefined, the peer is not dropped, banned or scored, and one loud line names
  // the block, at most once a minute per block. The reads take only a checked id or a height, so
  // any error of theirs is this node's own trouble.
  private served<T>(read: () => T | undefined): T | undefined {
    try {
      return read();
    } catch (e) {
      if (e instanceof StoreDamage) this.damage(e.id, `block ${e.id} at height ${e.height} is not served to peers`, e);
      else this.damage('block', 'a block is not served to peers', e);
      return undefined;
    }
  }

  // A waiting or mined transfer, for a peer or a timer of this file. undefined as well when the
  // stored row does not read back (PP4). The chain has said so then (StoreDamage), anything else
  // is said here.
  private txOf(id: string): ReturnType<NodeChain['tx']> {
    try {
      return this.chain.tx(fromHex(id));
    } catch (e) {
      if (!(e instanceof StoreDamage)) this.damage(id, `transfer ${id} is not served to peers`, e);
      return undefined;
    }
  }

  // Whether this node holds the transfer. A damaged row is held too: the node would not take the
  // transfer again, so it is not asked for.
  private holdsTx(id: string): boolean {
    try {
      const key = fromHex(id);
      return this.chain.hasTx ? this.chain.hasTx(key) : this.chain.tx(key) !== undefined;
    } catch (e) {
      if (!(e instanceof StoreDamage)) this.damage(id, `transfer ${id} is not asked for`, e);
      return true;
    }
  }

  private damage(key: string, what: string, e: unknown): void {
    this.loud(key, `STORE-DAMAGED ${what}: ${(e as Error)?.message}. Restore this node's data folder or sync it again.`);
  }

  // One line a minute for a key.
  private loud(key: string, line: string): void {
    const now = Date.now();
    const last = this.damageLogged.get(key);
    if (last !== undefined && now - last < 60_000) return;
    this.damageLogged.delete(key);
    this.damageLogged.set(key, now);
    if (this.damageLogged.size > 1024) this.damageLogged.delete(this.damageLogged.keys().next().value!);
    this.log(line);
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
    let stored = 0;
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
        stored++;
        this.stored(peer, r, b.header.height);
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
    if (this.shortAnswer(peer, sync, msg.blocks as unknown[], last.header.height)) return;
    if (this.movePlace(peer, stored)) return;
    if (this.outpaced(peer, sync, stored)) return;
    this.requestBlocks(peer, sync);
  }

  // A block from this peer was stored. A new tip from it raises the height it
  // claims for the sync place, and the peer was useful.
  private stored(peer: Peer, r: AcceptResult, height: number): void {
    this.useful(peer);
    if (r.status === 'accepted' && r.newTip && height > peer.claimed) peer.claimed = height;
    if (r.status === 'accepted' && r.newTip && peer.sync) this.syncStoredAt = Date.now();
  }

  // Milliseconds left of the hold on transfer asks (see SYNC_TX_QUIET_MS).
  private txHoldLeft(): number {
    if (!this.syncing()) return 0;
    return Math.max(0, SYNC_TX_QUIET_MS - (Date.now() - this.syncStoredAt));
  }

  private txHoldLater(ms: number): void {
    if (this.txHoldTimer !== null || this.stopped) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      this.txHoldTimer = null;
      for (const p of this.peerSet) if (p.ready && (p.txWant.size > 0 || p.txAsked.size > 0)) this.askTxs(p);
    }, ms + 1);
    this.txHoldTimer = t;
    this.timers.add(t);
  }

  // The rules below hold for a normal sync. A turn, and a sync that weighs a
  // far fork, keep the far rules alone (stalled, turnOver, cut).
  private normalSync(peer: Peer): boolean {
    return this.turn !== peer && !this.chain.weighing(peer.slot);
  }

  // A short answer (round 7, H6): fewer blocks than were asked for, not cut for
  // its size, and short of the height the peer claims. An honest peer answers in
  // full up to its tip. The peer is marked slow as when its sync stalls, with
  // no fault, and the sync goes on from another peer. When no other peer can
  // serve, the slow peer is asked again from where it stood.
  private shortAnswer(peer: Peer, sync: SyncState, hexes: unknown[], top: number): boolean {
    if (!this.normalSync(peer) || hexes.length >= SYNC_BATCH || top >= peer.claimed) return false;
    let size = 0;
    for (const h of hexes) size += String(h).length + 3;
    if (size + MAX_BLOCK_CHARS > BLOCKS_REPLY_BUDGET) return false;
    this.markSlow(peer, sync.from);
    this.log(`sync-short ${peer.label()} sent ${hexes.length} blocks up to ${top}, it claims ${peer.claimed}`);
    this.endSync(peer);
    this.syncFromAnotherPeer();
    return true;
  }

  // The place goes where blocks come fastest (round 7, H6c). After each batch
  // of a normal sync the holder's pace is noted. A candidate for the place that
  // is not slow and has never held it gets it for a batch, the node's own
  // dialed and kept peers first. Otherwise the place moves only to a candidate
  // whose last pace was at least twice as good, so two peers of like speed do
  // not swap it back and forth. This is no fault: the holder stays a candidate.
  private movePlace(peer: Peer, stored: number): boolean {
    if (!this.normalSync(peer)) return false;
    if (stored > 0) this.notePace(peer, (Date.now() - peer.askedAt) / stored);
    const next = this.fasterCandidate(peer);
    if (!next) return false;
    this.log(`sync-move ${peer.label()} gives the place to ${next.label()}, ${next.tried ? `${next.pace!.toFixed(1)} ms a block against ${peer.pace?.toFixed(1)}` : 'not tried yet'}`);
    this.endSync(peer);
    this.startSync(next, next.wants?.from);
    return true;
  }

  private fasterCandidate(holder: Peer): Peer | null {
    const tipHeight = this.chain.tip().height;
    const now = Date.now();
    const keep = this.keepKeys();
    let fresh: Peer | null = null;
    let freshOurs = false;
    let fast: Peer | null = null;
    for (const p of this.peerSet) {
      if (p === holder || !p.ready || p.wait || p.sync || p.socket.destroyed || p.slowUntil > now) continue;
      if (!p.wants && (p.refused || p.claimed <= tipHeight)) continue;
      if (p.wants?.from !== undefined ? p.lowest > p.wants.from : !this.canServe(p)) continue;
      if (!p.tried) {
        const ours = this.isOurs(p, keep);
        if (!fresh || (ours && !freshOurs) || (ours === freshOurs && this.servedBefore(p, fresh))) {
          fresh = p;
          freshOurs = ours;
        }
      } else if (p.pace !== null && (!fast || p.pace < fast.pace!)) {
        fast = p;
      }
    }
    if (fresh) return fresh;
    if (fast && holder.pace !== null && 2 * fast.pace! <= holder.pace) return fast;
    return null;
  }

  // The pace is also kept under the address key, for at most SLOW_KEYS keys, so a
  // peer that dials again is not new to the place.
  private notePace(peer: Peer, ms: number): void {
    peer.pace = ms;
    const key = this.farBillKey(peer);
    if (key === null) return;
    if (this.paceKeys.size >= SLOW_KEYS) this.paceKeys.delete(this.paceKeys.keys().next().value!);
    this.paceKeys.delete(key);
    this.paceKeys.set(key, ms);
  }

  // The pace rule (round 7, H6). Each window of one sync timeout, a sync must
  // store at least SYNC_BATCH blocks or bring the node level with every other
  // candidate for the place. When it does not and another peer can take the
  // place, or a peer waits for the far budget, the holder is marked slow, with
  // no fault, and the place moves on. The holder may get it back later.
  private outpaced(peer: Peer, sync: SyncState, stored: number): boolean {
    if (!this.normalSync(peer)) return false;
    const now = Date.now();
    if (sync.windowAt === undefined) {
      sync.windowAt = now;
      sync.windowStored = 0;
    }
    sync.windowStored = (sync.windowStored ?? 0) + stored;
    if (now - sync.windowAt < this.syncTimeout()) return false;
    const fast = sync.windowStored >= SYNC_BATCH;
    sync.windowAt = now;
    sync.windowStored = 0;
    if (fast) return false;
    const other = this.candidates(peer).best ?? this.nextWaiter('age');
    if (!other) return false;
    this.markSlow(peer, sync.from);
    this.log(`sync-outpaced ${peer.label()} stored too few blocks in ${this.syncTimeout()} ms, ${other.label()} can serve`);
    this.endSync(peer);
    this.syncFromAnotherPeer();
    return true;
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
    // From auxSwitchHeight on a near block (W6) is far fork work as well (chain.farWork,
    // round 6), so it is gated, paid and billed here like a far one.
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

  // The block's own work against the difficulty its header claims, through the one work check.
  // For a merge mined block the proof must commit to the block id. The cache is keyed by the
  // block id for both kinds of block, and an id goes in only after its work passed. So one id
  // costs one work check however often it is sent and with whatever proof, and variants of one
  // id cannot push other entries out. A cached id that comes with another proof gains nothing
  // here: the header, and so its height and difficulty, are those that were checked, the block
  // is not kept at this gate, and acceptBlock checks the proof it travels with in full.
  private puzzleOk(block: Block): boolean {
    const h = block.header;
    const proof = block.auxpow;
    const key = toHex(blockId(h));
    if (this.puzzled.has(key)) return true;
    // The checks keepOrphan runs before its work check, so a header no valid block can have (no
    // work floor, a time or nonce of 2^32 or more) is refused here too and raises no height.
    try {
      headerFloorCheck(this.chain.params, h);
    } catch (err) {
      if (err instanceof ConsensusError) return false;
      throw err;
    }
    if (!workOk(this.chain.params, h, proof)) return false;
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
      if (!checked && !this.puzzleOk(block)) return this.refuseBlock(peer, h.height, 'bad-pow');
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
    // A near fork (W6) is cheap to start, so it is never parked: it ends when its peer leaves.
    const near = (peer.slot.probe as { near?: boolean } | null)?.near === true;
    if (key === null || limit <= 0 || this.stopped || banned || !this.chain.weighing(peer.slot) || near) {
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

  // The ids are looked up one by one in idStep, each paid with a read token.
  private onInv(peer: Peer, msg: Msg): void {
    const blocks = hexList(msg.blockIds);
    const txs = hexList(msg.txIds);
    if (blocks.length > 0) peer.blockLooks.push({ type: 'inv', blockIds: blocks, txIds: [] });
    // A line that mixes block ids with transfer ids (no honest node of either version
    // sends one) pays its transfer ids and its line out of the block id bucket too.
    if (blocks.length > 0 && txs.length > 0) peer.blockIdTokens -= txs.length + 2;
    if (txs.length > 0) peer.looks.push({ type: 'inv', blockIds: [], txIds: txs });
  }

  private onGetPeers(peer: Peer): void {
    this.send(peer, {
      type: 'peers',
      peers: [...this.peerSet].filter((p) => p !== peer && p.ready && p.listenPort).map((p) => ({ host: p.host, port: p.listenPort })),
    });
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
      if (!this.puzzleOk(block)) return this.refuseBlock(peer, h.height, 'bad-pow');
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
    if (r.status === 'accepted') this.stored(peer, r, block.header.height);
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
    // A line that got past lineGate with another head is checked here too.
    if (!this.owesTx(peer)) throw new PeerFault('a transfer it was not asked for');
    const tx = parseTx(fromHex(String(msg.hex)));
    const id = toHex(txId(tx));
    const ask = peer.txAsked.get(id) ?? peer.txLate.get(id);
    if (!ask) throw new PeerFault('a transfer whose id it was not asked for');
    peer.remember('tx:' + id);
    peer.txOut.delete(id);
    this.answered(peer, id, ask);
    const r = this.chain.addTx(tx);
    if (r.status !== 'rejected') {
      peer.txMisses = 0;
      peer.txSlowTokens = Math.min(TX_SLOW_BURST, peer.txSlowTokens + 1);
      if (r.status === 'accepted') this.useful(peer);
      this.settleTx(id);
    } else if (PEER_FAULT_TX_CODES.has(r.code)) {
      this.settleTx(id);
      return this.drop(peer, `invalid transaction: ${r.code}`);
    } else {
      this.refused(peer, id, tx, r.code);
    }
    this.askTxs(peer);
  }

  private onCheckpoint(peer: Peer, msg: Msg): void {
    const hex = String(msg.hex).toLowerCase();
    const key = knownKey('cp:', hex);
    peer.remember(key);
    const result = this.chain.addCheckpoint(parseCheckpoint(fromHex(hex)));
    // An honest peer relays a checkpoint only after it has checked the signature itself.
    if (result === 'bad-signature') return this.drop(peer, 'checkpoint with a bad signature');
    if (result === 'accepted' || result === 'pending') {
      this.broadcast({ type: 'checkpoint', hex }, key);
    }
  }

  private onCert(peer: Peer, msg: Msg): void {
    const hex = String(msg.hex).toLowerCase();
    const key = knownKey('cert:', hex);
    peer.remember(key);
    const result = this.chain.addCert(parseCert(fromHex(hex)));
    if (result === 'bad-signature') return this.drop(peer, 'certificate with a bad signature');
    if (result === 'accepted') this.broadcast({ type: 'cert', hex }, key);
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

  // ---- transaction relay (round 8) ----

  // A new transaction goes into each peer's queue, not onto the wire. A block
  // inv is written at once (announce), so it never waits behind these.
  private announceTx(id: string, key: string): void {
    this.settleTx(id);
    const t = this.txGaps.size > 0 ? this.txOf(id) : undefined;
    if (t) this.releaseGaps(toHex(txSender(t.tx)));
    for (const p of this.peerSet) {
      if (!p.ready || p.known.has(key)) continue;
      p.remember(key);
      if (p.txOut.size >= TX_QUEUE_IDS) p.txOut.delete(p.txOut.values().next().value!);
      p.txOut.add(id);
      this.txLater(p);
    }
  }

  private txLater(peer: Peer): void {
    if (peer.txTimer !== null || this.stopped || peer.socket.destroyed) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      peer.txTimer = null;
      this.flushTx(peer);
    }, TX_INV_MS);
    peer.txTimer = t;
    this.timers.add(t);
  }

  // One list of at most TX_INV_IDS ids, at most every TX_INV_MS, under TX_LOW_MARK.
  private flushTx(peer: Peer): void {
    if (peer.txTimer !== null || peer.socket.destroyed || this.stopped || peer.txOut.size === 0) return;
    if (peer.socket.writableLength < TX_LOW_MARK) {
      const ids: string[] = [];
      const gone: string[] = [];
      for (const id of peer.txOut) {
        // An id that left the waiting list (mined or evicted) is not announced (round 8c, i).
        const f = this.txOf(id);
        if (!f || f.height !== null) gone.push(id);
        else ids.push(id);
        if (ids.length >= TX_INV_IDS || gone.length >= 4 * TX_INV_IDS) break;
      }
      for (const id of ids) peer.txOut.delete(id);
      for (const id of gone) peer.txOut.delete(id);
      if (ids.length > 0) this.send(peer, { type: 'inv', blockIds: [], txIds: ids });
    }
    if (peer.txOut.size > 0) this.txLater(peer);
  }

  // Ids a peer offered that we lack. Each peer keeps its own offers until the transfer is here or
  // refused, so an announcer that never answers only delays it (PP12, PP17). At most TX_WINDOW
  // ids are asked of one peer at a time (round 8, g).
  private wantTxs(peer: Peer, ids: string[]): void {
    for (const id of ids) {
      this.noteOffer(peer, id);
      // An id that came before its turn waits for the nonces before it (PP1), and one this peer
      // was asked for already waits for its answer.
      if (this.txGaps.has(id) || peer.txAsked.has(id) || peer.txLate.get(id)?.open) continue;
      peer.txWant.add(id);
    }
    this.askTxs(peer);
  }

  private noteOffer(peer: Peer, id: string): void {
    if (peer.txOffers.has(id)) return;
    if (peer.txOffers.size >= TX_QUEUE_IDS) this.forgetOffer(peer, peer.txOffers.values().next().value!);
    peer.txOffers.add(id);
    const list = this.txAnnouncers.get(id);
    if (list) list.push(peer);
    else this.txAnnouncers.set(id, [peer]);
  }

  private forgetOffer(peer: Peer, id: string): void {
    peer.txWant.delete(id);
    if (!peer.txOffers.delete(id)) return;
    const list = this.txAnnouncers.get(id)!;
    list.splice(list.indexOf(peer), 1);
    if (list.length > 0) return;
    this.txAnnouncers.delete(id);
    this.dropGap(id);
  }

  // The transfer is here or refused: nobody is asked for it any more. An answer to an open ask
  // may still come and is no fault.
  private settleTx(id: string): void {
    for (const p of this.txAnnouncers.get(id) ?? []) {
      p.txOffers.delete(id);
      p.txWant.delete(id);
    }
    this.txAnnouncers.delete(id);
    this.dropGap(id);
    const flying = this.txInFlight.get(id);
    if (!flying) return;
    this.lateTx(flying, id);
    this.askTxs(flying);
  }

  private askTxs(peer: Peer): void {
    if (peer.socket.destroyed || this.stopped) return;
    // A node whose sync is storing blocks asks for no transfers (SYNC_TX_QUIET_MS).
    const hold = this.txHoldLeft();
    if (hold > 0) return this.txHoldLater(hold);
    const now = Date.now();
    const wait = this.txAskMs();
    // An ask with no answer in TX_ASK_MS goes to the other peers that offered the id (round 8c,
    // ii). A late answer is no fault. Until it comes the ask keeps its place in this peer's window.
    const again: string[] = [];
    for (const [id, ask] of peer.txAsked) {
      if (now - ask.at < wait) break;
      this.lateTx(peer, id);
      this.forgetOffer(peer, id);
      peer.txMisses++;
      again.push(id);
    }
    let room = 0;
    if (peer.txWant.size > 0) room = Math.min(this.txRoom(peer, now, wait), Math.floor(this.slowTokens(peer, now)));
    let list: string[] = [];
    for (const id of peer.txWant) {
      if (room <= 0) break;
      peer.txWant.delete(id);
      const flying = this.txInFlight.get(id);
      if (flying) {
        // It stays in this peer's offers. An ask at a peer that left asks unanswered is not
        // waited for by a peer that answers its own.
        if (flying === peer || flying.txMisses === 0 || peer.txMisses > 0 || peer.txPauseUntil > now) continue;
        this.lateTx(flying, id);
      }
      if (this.rejectedTx.has(id) || this.holdsTx(id)) {
        this.settleTx(id);
        continue;
      }
      list.push(id);
      peer.txAsked.set(id, { at: now, seq: ++peer.txAskSeq, open: true });
      this.txInFlight.set(id, peer);
      peer.txSlowTokens -= 1;
      room--;
      if (list.length >= MAX_LIST_IDS) {
        this.send(peer, { type: 'getdata', blockIds: [], txIds: list });
        list = [];
      }
    }
    if (list.length > 0) this.send(peer, { type: 'getdata', blockIds: [], txIds: list });
    if (again.length > 0) this.retryTxs(again);
    this.askLater(peer, now, wait);
  }

  // Places free in the peer's window. Asks that timed out and may still be answered count. When
  // they fill it and no transfer came from the peer for a whole ask timeout, one list is asked
  // all the same: a peer sends nothing for a transfer it no longer has. All asks that wait for an
  // answer together never pass TX_LATE_IDS, so none is forgotten.
  private txRoom(peer: Peer, now: number, wait: number): number {
    if (peer.txAsked.size + peer.txLateOpen >= TX_WINDOW) {
      for (const a of peer.txLate.values()) {
        if (!a.open || now - a.at < TX_LATE_MS) continue;
        a.open = false;
        peer.txLateOpen--;
      }
    }
    const used = peer.txAsked.size + peer.txLateOpen;
    if (used < TX_WINDOW) return TX_WINDOW - used;
    if (peer.txLateOpen === 0 || now - peer.txLineAt < wait || used + TX_INV_IDS > TX_LATE_IDS) return 0;
    peer.txLineAt = now;
    return TX_INV_IDS;
  }

  // The asks a peer may be sent now by its slow rate, without a bound when it has none.
  private slowTokens(peer: Peer, now: number): number {
    if (peer.txPauseUntil <= now) return Infinity;
    peer.txSlowTokens = Math.min(TX_SLOW_BURST, peer.txSlowTokens + ((now - peer.txSlowAt) * TX_SLOW_RATE) / 1000);
    peer.txSlowAt = now;
    return peer.txSlowTokens;
  }

  // One timer per peer: the oldest open ask runs out, a slow peer has a place again, or a full
  // window may be tried again.
  private askLater(peer: Peer, now: number, wait: number): void {
    let ms = Infinity;
    const first = peer.txAsked.values().next().value;
    if (first) ms = first.at + wait - now;
    if (peer.txWant.size > 0) {
      const slow = peer.txPauseUntil > now && peer.txSlowTokens < 1;
      ms = Math.min(ms, slow ? ((1 - peer.txSlowTokens) * 1000) / TX_SLOW_RATE : wait);
    }
    if (ms === Infinity || peer.socket.destroyed) return;
    const due = now + Math.max(1, Math.ceil(ms));
    if (peer.txAskTimer !== null) {
      if (peer.txAskDue <= due) return;
      clearTimeout(peer.txAskTimer);
      this.timers.delete(peer.txAskTimer);
    }
    const t = setTimeout(() => {
      this.timers.delete(t);
      peer.txAskTimer = null;
      this.askTxs(peer);
    }, due - now);
    peer.txAskTimer = t;
    peer.txAskDue = due;
    this.timers.add(t);
  }

  // Asks for these ids again, of the best peers that offered them: first those that are not slow,
  // left no ask unanswered since their last good transfer and were useful, then those connected
  // longest. The first one with room takes the ask, the others keep their offer.
  private retryTxs(ids: string[]): void {
    if (this.stopped) return;
    const now = Date.now();
    const peers = new Set<Peer>();
    for (const id of ids) {
      if (this.txInFlight.has(id) || this.rejectedTx.has(id)) continue;
      for (const p of this.txAnnouncers.get(id) ?? []) {
        if (p.socket.destroyed || !p.ready || p.txLate.get(id)?.open) continue;
        p.txWant.add(id);
        peers.add(p);
      }
    }
    const rank = (p: Peer) => (p.txPauseUntil > now ? 4 : 0) + (p.txMisses > 0 ? 2 : 0) + (p.usefulAt === 0 ? 1 : 0);
    for (const p of [...peers].sort((a, b) => rank(a) - rank(b) || a.connectedAt - b.connectedAt)) this.askTxs(p);
  }

  // The peer answered this ask. Both versions answer in the order of the asks, so what it was
  // asked for before and did not send will not come. Those give their places back, and stay
  // remembered as long as there is room.
  private answered(peer: Peer, id: string, ask: TxAsk): void {
    peer.txLineAt = Date.now();
    peer.txAsked.delete(id);
    if (peer.txLate.delete(id) && ask.open) peer.txLateOpen--;
    if (this.txInFlight.get(id) === peer) this.txInFlight.delete(id);
    if (peer.txLateOpen === 0) return;
    for (const a of peer.txLate.values()) {
      if (!a.open || a.seq > ask.seq) continue;
      a.open = false;
      peer.txLateOpen--;
    }
  }

  private txAskMs(): number {
    return Math.min(TX_ASK_MS, this.syncTimeout());
  }

  // An open ask becomes a late one: the id is free for others, the answer may still come.
  private lateTx(peer: Peer, id: string): void {
    if (this.txInFlight.get(id) === peer) this.txInFlight.delete(id);
    const ask = peer.txAsked.get(id);
    if (!ask) return;
    peer.txAsked.delete(id);
    if (peer.txLate.get(id)?.open) peer.txLateOpen--;
    peer.txLate.delete(id);
    if (peer.txLate.size >= TX_LATE_IDS) {
      for (const [old, a] of peer.txLate) {
        if (a.open) continue;
        peer.txLate.delete(old);
        break;
      }
    }
    peer.txLate.set(id, ask);
    peer.txLateOpen++;
  }

  // The peer owes a transfer: an ask to it is open, or one timed out or was met elsewhere.
  private owesTx(peer: Peer): boolean {
    return peer.txAsked.size > 0 || peer.txLate.size > 0;
  }

  // Each getblocks gets one answer, however late it comes.
  private owesBlocks(peer: Peer): boolean {
    return peer.asked > 0;
  }

  // The waiting list refused a transfer this peer was asked for (round 8c, P18).
  private refused(peer: Peer, id: string, tx: Tx, code: string): void {
    const sender = txSender(tx);
    if ((code === 'bad-nonce' || code === 'unknown-key') && tx.nonce > this.chain.pendingNonce(sender)) {
      this.noteGap(id, toHex(sender), tx.nonce, peer);
    } else {
      this.settleTx(id);
      if (this.rejectedTx.size >= REJECTED_IDS) this.rejectedTx.delete(this.rejectedTx.values().next().value!);
      this.rejectedTx.add(id);
    }
    const now = Date.now();
    peer.rejectsAt.push(now);
    while (peer.rejectsAt.length > TX_REJECT_LIMIT || now - peer.rejectsAt[0] > TX_REJECT_MS) peer.rejectsAt.shift();
    if (peer.rejectsAt.length < TX_REJECT_LIMIT || peer.txPauseUntil > now) return;
    peer.txPauseUntil = now + TX_PAUSE_MS;
    peer.txSlowTokens = 0;
    peer.txSlowAt = now;
    this.log(`tx-pause ${peer.label()} ${TX_REJECT_LIMIT} of its transfers were refused in ${TX_REJECT_MS / 1000} s, at most ${TX_SLOW_RATE} a second are asked of it for ${TX_PAUSE_MS / 1000} s`);
  }

  // ---- transfers that came before their turn (PP1) ----

  // Not a refusal for good: the transfer is asked for again once the nonces before it are here.
  // Only its id is kept, with the peers that offered it.
  private noteGap(id: string, sender: string, nonce: number, peer: Peer): void {
    this.noteOffer(peer, id);
    if (this.txGaps.has(id)) return;
    const key = `${sender}:${nonce}`;
    this.txGaps.set(id, key);
    const ids = this.gapKeys.get(key);
    if (ids) ids.push(id);
    else this.gapKeys.set(key, [id]);
  }

  private dropGap(id: string): void {
    const key = this.txGaps.get(id);
    if (key === undefined) return;
    this.txGaps.delete(id);
    const ids = this.gapKeys.get(key)!;
    ids.splice(ids.indexOf(id), 1);
    if (ids.length === 0) this.gapKeys.delete(key);
  }

  // Runs inside the chain's own event for a transfer it took, so nothing may throw out of it.
  // Gives back the sender's next nonce, 0 when it does not read.
  private releaseGaps(sender: string): number {
    let read = false;
    try {
      const next = this.chain.pendingNonce(fromHex(sender));
      read = true;
      const ids: string[] = [];
      for (let n = next; n < next + TX_GAP_RUN; n++) ids.push(...(this.gapKeys.get(`${sender}:${n}`) ?? []));
      for (const id of ids) this.dropGap(id);
      this.retryTxs(ids);
      return next;
    } catch (e) {
      if (read) this.loud(`gaps:${sender}`, `RELAY-ERROR the early transfers of ${sender} were not all asked for again: ${logSafe((e as Error)?.message)}. This is not expected, please report it.`);
      else this.damage(sender, `account ${sender} does not read`, e);
      return 0;
    }
  }

  // A block moves nonces too. The waiting ids are looked at in steps after the block went out,
  // so a long list holds nobody up.
  private scanGaps(): void {
    if (this.gapKeys.size === 0) return;
    const running = this.gapScan !== null;
    this.gapScan = this.gapKeys.keys();
    if (!running) setImmediate(() => this.gapStep());
  }

  private gapStep(): void {
    const scan = this.gapScan;
    if (!scan || this.stopped) return;
    const nexts = new Map<string, number>();
    const keys: string[] = [];
    for (let i = 0; i < TX_GAP_STEP; i++) {
      const next = scan.next();
      if (next.done) {
        this.gapScan = null;
        break;
      }
      keys.push(next.value);
    }
    for (const key of keys) {
      const [sender, nonce] = key.split(':');
      if (!nexts.has(sender)) nexts.set(sender, this.releaseGaps(sender));
      // A nonce that was used: the transfer can never be taken.
      if (Number(nonce) < nexts.get(sender)!) for (const id of [...(this.gapKeys.get(key) ?? [])]) this.settleTx(id);
    }
    if (this.gapScan) setImmediate(() => this.gapStep());
  }

  // A tx line from a peer that owes none: dropped unread, and a fault past UNASKED_TX_LIMIT.
  private unaskedTx(peer: Peer): string {
    const now = Date.now();
    peer.unaskedAt.push(now);
    while (peer.unaskedAt.length > 0 && now - peer.unaskedAt[0] > UNASKED_TX_MS) peer.unaskedAt.shift();
    if (peer.unaskedAt.length > UNASKED_TX_LIMIT) return `sent ${peer.unaskedAt.length} transfers it was not asked for in ${UNASKED_TX_MS / 1000} s`;
    return 'skip';
  }

  // Before the parse (round 8c, P18 and P19). 'skip': leave the line unread.
  // A text: the fault. null: parse it. Every send of both versions puts the
  // type first (JSON.stringify keeps the order of the object literal), so the
  // head of an honest line names its type. A line with another head is not
  // trusted for that: it is checked again after the parse (onTxMsg), or it is
  // small.
  private lineGate(peer: Peer, line: string): string | 'skip' | null {
    if (!peer.ready) return line.length > DEPTH_CHECK_CHARS && tooDeep(line) ? `line nested deeper than ${MAX_DEPTH}` : null;
    const isTx = line.startsWith('{"type":"tx",');
    if (isTx && !this.owesTx(peer)) return this.unaskedTx(peer);
    const isBlock = line.startsWith('{"type":"block",');
    const isPeers = line.startsWith('{"type":"peers",');
    if (line.length > SMALL_LINE_CHARS) {
      const answer =
        (isTx && line.length <= MAX_TX_CHARS) ||
        (line.startsWith('{"type":"blocks",') && this.owesBlocks(peer)) ||
        (isBlock && peer.blocksDue > 0) ||
        (isPeers && peer.peersDue > 0 && line.length <= MAX_PEERS_CHARS);
      if (!answer) return `line of ${line.length} characters that answers nothing it was asked`;
    }
    // The node asks once for peers, so a second answer is left unread (PP18). Block answers are
    // counted, not timed: a late one is no fault (PP7), and one ask opens room for one answer.
    if (isPeers) {
      if (peer.peersDue <= 0) return 'skip';
      peer.peersDue--;
    }
    if (isBlock && peer.blocksDue > 0) peer.blocksDue--;
    if (line.length > DEPTH_CHECK_CHARS && tooDeep(line)) return `line nested deeper than ${MAX_DEPTH}`;
    return null;
  }

  // Round 8c (iv): a peer whose full txAsks queue does not move for a sync timeout reads nothing.
  private txStuckLater(peer: Peer): void {
    if (peer.txStuckTimer !== null || this.stopped) return;
    const written = peer.socket.bytesWritten;
    const sent = this.sentBytes(peer);
    const t = setTimeout(() => {
      this.timers.delete(t);
      peer.txStuckTimer = null;
      if (peer.socket.destroyed || peer.txAsks.length < TX_ASK_QUEUE || peer.socket.writableLength < TX_LOW_MARK) return;
      if (peer.socket.bytesWritten !== written || this.sentBytes(peer) !== sent) return;
      this.part(peer, `does not read what it asked for, ${peer.txAsks.length} transfer asks wait`);
    }, ASK_STUCK * this.syncTimeout());
    peer.txStuckTimer = t;
    this.timers.add(t);
  }

  private closeTx(peer: Peer): void {
    const open: string[] = [];
    for (const id of peer.txAsked.keys()) {
      if (this.txInFlight.get(id) !== peer) continue;
      this.txInFlight.delete(id);
      open.push(id);
    }
    for (const id of [...peer.txOffers]) this.forgetOffer(peer, id);
    peer.txAsked.clear();
    peer.txLate.clear();
    peer.txLateOpen = 0;
    peer.txOut.clear();
    peer.txAsks = [];
    peer.txAskWork = null;
    peer.blockLooks = [];
    peer.blockWork = null;
    for (const t of [peer.txTimer, peer.txAskTimer, peer.txStuckTimer, peer.serveTimer]) {
      if (t === null) continue;
      clearTimeout(t);
      this.timers.delete(t);
    }
    peer.txTimer = null;
    peer.txAskTimer = null;
    peer.txStuckTimer = null;
    peer.serveTimer = null;
    // What it was asked for is asked of the others that offered it.
    this.retryTxs(open);
  }

  // The next whole line announces or carries a block (round 8, d).
  // The head of the first waiting line is looked at, with no search and no join.
  private blockLineNext(peer: Peer): boolean {
    const line = peer.lines[peer.lineAt];
    if (line === undefined) return false;
    // Only a block or blocks answer this node asked for, or a block announcement (round 8c, vii).
    if (line.startsWith('{"type":"inv","blockIds":["')) return true;
    if (line.startsWith('{"type":"blocks",')) return this.owesBlocks(peer);
    return line.startsWith('{"type":"block",') && peer.blocksDue > 0;
  }

  private announce(kind: 'block' | 'tx', id: string): void {
    const key = `${kind}:${id}`;
    if (kind === 'tx') return this.announceTx(id, key);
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

