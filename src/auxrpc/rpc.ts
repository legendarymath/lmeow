// The JSON-RPC side of the bridge: the transport of Dogecoin's httprpc.cpp and the calls of
// docs/design/MERGED_MINING.md sections 7 and 7b. A call that section does not name gets -32601.
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Params, WalletKey } from '../core/index.ts';
import { blockSubsidy, compactBits, decodeAddress, encodeAddress, fromHex, parseHeader, targetFromDifficulty, toHex } from '../core/index.ts';
import { AuxCache, auxAnswer, auxMiningCheck, decodeAuxPow, headerHex } from './auxblocks.ts';
import type { AuxBlock, AuxCacheOptions } from './auxblocks.ts';
import {
  RPC_CLIENT_IN_INITIAL_DOWNLOAD,
  RPC_CLIENT_NOT_CONNECTED,
  RPC_INVALID_ADDRESS_OR_KEY,
  RPC_INVALID_PARAMETER,
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
  RPC_MISC_ERROR,
  RPC_PARSE_ERROR,
  RPC_TYPE_ERROR,
  RpcError,
} from './errors.ts';
import { Coin, JsonNum, JsonSyntaxError, RawNumber, parseJson, writeJson } from './json.ts';
import type { JsonValue, OutValue } from './json.ts';
import { HELD_READ_MS, NodeError, SUBMIT_MEANING, codeText, errorText } from './node.ts';
import type { NodeBlock, NodeClient, NodeHistory, NodeStatus, NodeTxJson } from './node.ts';
import { claimJournal } from './identity.ts';
import type { PaymentRow, Records, RewardRow } from './records.ts';
import { BridgeWallet, DEFAULT_MAX_RECIPIENTS, LIST_REFUSED_LINE_MS, MAX_RECIPIENTS, amountFromValue, recipient } from './wallet.ts';
import type { Recipient, WalletOptions } from './wallet.ts';
import { StrangerLog, due, printable } from './quiet.ts';
import { HashblockPublisher } from './zmq.ts';
import type { ZmqOptions } from './zmq.ts';

export const MAX_BODY_BYTES = 256 * 1024;
// Room per sendmany recipient: an address of 66 characters, its quotes, a colon, an amount as a
// pool writes it (Go's shortest float form is at most 24 characters) and a comma fit in 128.
export const BODY_BYTES_PER_RECIPIENT = 128;
// The body limit for a maxRecipients setting: a full list always fits.
export function bodyLimit(maxRecipients: number): number {
  return MAX_BODY_BYTES + maxRecipients * BODY_BYTES_PER_RECIPIENT;
}
export const MAX_BATCH = 100;
// Dogecoin waits this long before it answers a wrong login, to slow down guessing.
export const AUTH_DELAY_MS = 250;
// A connection that has not finished one request with a good login waits in a pool of this many.
// When a newer one arrives the oldest is closed. Each has this long to send a whole request.
export const RPC_WAITING_MAX = 16;
export const RPC_WAITING_MS = 3_000;
// Connections that have finished one: this many idle ones at most, each closed after this long idle.
export const RPC_LOGGED_IN_MAX = 64;
// The most reward rows one listsinceblock answers, newest first.
export const LISTSINCE_REWARDS = 1000;
// Open hand over rows of solved blocks waiting for a clear answer of the node.
export const MAX_HANDOVERS = 1024;
// Of those, asked of the node in one resend tick. The next tick goes on behind them.
export const HANDOVERS_PER_TICK = 64;
// Submits of one block that wait while another submit of it is being answered. One more does not
// wait and is handed over at once. And how long one waits, real milliseconds: the Go pool's own
// timeout. Then it is handed over beside the first.
export const MAX_WAITING_SUBMITS = 8;
export const SUBMIT_WAIT_MS = 60_000;
// Parents listsinceblock follows from a block off the best chain to the fork point.
export const MAX_FORK_WALK = 1000;
// listtransactions and listsinceblock ask the node about at most this many open transfers.
export const OPEN_ENTRY_READS = 64;
// Longer than a caller keeps an idle connection for reuse (Go's net/http: 90 s), so the bridge
// never closes one just as the pool sends a POST on it, which the Go pool does not retry.
export const RPC_IDLE_MS = 120_000;
export const PRUNED_NODE = 'The node prunes old blocks, or has pruned some. The bridge needs a node that keeps every block: start the node without pruning. Nothing was started.';
// The pool's own payout rule. A reward record is `immature` below it and `generate` from it.
export const REWARD_CONFIRMATIONS = 20;
// Recipients of a sendmany checked in one step.
export const LIST_YIELD = 250;
const MAX_LIST = 500;
const HISTORY_PAGE = 500;

export interface BridgeOptions {
  params: Params;
  key: WalletKey;
  records: Records;
  node: NodeClient;
  // The operator's word that no other journal of this payout address holds a payment still owed.
  // Needed once for a journal the chain's view of the key does not fit (identity.ts).
  newJournal?: string;
  rpcUser: string;
  rpcPassword: string;
  bindHost?: string;
  port?: number;
  // null or absent: 127.0.0.1, localhost and [::1] with the listening port.
  allowedHosts?: string[] | null;
  allowFrom?: string[];
  // Recipients one sendmany may name, 1 to MAX_RECIPIENTS. Default DEFAULT_MAX_RECIPIENTS.
  maxRecipients?: number;
  // How long a payment or an unclear submit is held while the node is behind or cannot be asked.
  // Real milliseconds. Default 20,000.
  holdMs?: number;
  // How often the node is asked again during a hold. Default 1,000.
  holdStepMs?: number;
  // How long a submit waits for an earlier submit of the same block. Default SUBMIT_WAIT_MS.
  submitWaitMs?: number;
  // Milliseconds, as Date.now.
  now?: () => number;
  log?: (line: string) => void;
  // How often signed payments are sent again. 0 turns the loop off, for tests. Default 15 s.
  resendEveryMs?: number;
  authDelayMs?: number;
  wallet?: WalletOptions;
  cache?: AuxCacheOptions;
  slots?: { waitingMax?: number; waitingMs?: number; loggedInMax?: number; idleMs?: number };
  // How often the count of what strangers caused is written. Default once a minute.
  strangerSummaryMs?: number;
  // How long to wait before opening the node's event stream again. Default 1000.
  watchRetryMs?: number;
  // Rows per history page asked of the node. Default and most the node gives: 500. Tests use less.
  historyPage?: number;
  // The hashblock publisher. Absent: off. pollMs is how often the node's tip is read, default 1000.
  zmq?: Omit<ZmqOptions, 'log'> & { pollMs?: number };
}

export interface Bridge {
  port: number;
  wallet: BridgeWallet;
  cache: AuxCache;
  // The publisher's port when it is on.
  zmqPort: number | null;
  publisher: HashblockPublisher | null;
  // Reads the node's tip once and publishes it if it changed. The poll timer calls it too.
  checkTip(): Promise<void>;
  // How many blocks of this bridge are watched as still waiting.
  watched(): number;
  close(): Promise<void>;
}

// gone: true once the caller has hung up.
type Handler = (p: JsonValue[], gone: () => boolean) => Promise<OutValue>;

function sha256(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest();
}

// Dogecoin answers a call with the wrong number of parameters with its help text and code -1.
function usage(p: JsonValue[], min: number, max: number, text: string): void {
  if (p.length < min || p.length > max) throw new RpcError(RPC_MISC_ERROR, text);
}

function str(v: JsonValue | undefined, name: string): string {
  if (typeof v !== 'string') throw new RpcError(RPC_TYPE_ERROR, `${name}: expected a string`);
  return v;
}

function int(v: JsonValue | undefined, name: string): number {
  if (!(v instanceof JsonNum) || !/^-?\d{1,15}$/.test(v.text)) throw new RpcError(RPC_TYPE_ERROR, `${name}: expected a whole number`);
  return Number(v.text);
}

function bool(v: JsonValue | undefined, name: string): boolean {
  if (typeof v !== 'boolean') throw new RpcError(RPC_TYPE_ERROR, `${name}: expected true or false`);
  return v;
}

function hash64(v: JsonValue | undefined, name: string): string {
  if (typeof v !== 'string' || !/^[0-9a-fA-F]{64}$/.test(v)) throw new RpcError(RPC_INVALID_PARAMETER, `${name} must be 64 hex digits`);
  return v.toLowerCase();
}

// Dogecoin's GetDifficulty: 0xffff * 2^208 / target, the Scrypt convention, written with 8 decimals.
export function scryptDifficulty(difficulty: bigint): RawNumber {
  const target = targetFromDifficulty(difficulty);
  const scaled = (0xffffn << 208n) * 100_000_000n / target;
  return new RawNumber(`${scaled / 100_000_000n}.${(scaled % 100_000_000n).toString().padStart(8, '0')}`);
}

function chainName(params: Params): string {
  return params.name === 'testnet' ? 'test' : params.name;
}

export function startBridge(o: BridgeOptions): Promise<Bridge> {
  const params = o.params;
  const node = o.node;
  const records = o.records;
  // A log that throws never ends a timer, a handler or the process.
  // False when the line could not be written.
  const log = (line: string): boolean => {
    try {
      o.log?.(line);
      return true;
    } catch {
      return false;
    }
  };
  const nowMs = o.now ?? Date.now;
  const nowS = () => Math.floor(nowMs() / 1000);
  const holdMs = o.holdMs ?? 20_000;
  const wallet = new BridgeWallet(params, o.key, records, node, { now: nowMs, log, holdMs, holdStepMs: o.holdStepMs, ...o.wallet });
  const maxRecipients = o.maxRecipients ?? DEFAULT_MAX_RECIPIENTS;
  if (!Number.isInteger(maxRecipients) || maxRecipients < 1 || maxRecipients > MAX_RECIPIENTS) throw new Error(`maxRecipients must be a whole number from 1 to ${MAX_RECIPIENTS}`);
  let listRefusedAt = -Infinity;
  const maxBody = bodyLimit(maxRecipients);
  let limitLineAt = -Infinity;
  const cache = new AuxCache(params, node, {
    now: nowMs,
    onLimit: (addresses, blocks, bytes) => {
      if (!due(nowMs(), limitLineAt, 60_000)) return;
      limitLineAt = nowMs();
      log(`PAYOUT ADDRESS LIMIT: a new payout address was refused. On the current tip the bridge holds ${addresses} addresses and ${blocks} handed out blocks in ${bytes} bytes, and keeps every one of them. An ordinary pool uses one payout address. Check what calls createauxblock with so many.`);
    },
    ...o.cache,
  });
  const own = wallet.address;
  const ownHash = toHex(o.key.address);
  const login = sha256(`${o.rpcUser}:${o.rpcPassword}`);
  const allowFrom = new Set(o.allowFrom ?? ['127.0.0.1', '::1', '::ffff:127.0.0.1']);
  let allowedHosts = new Set<string>();
  const strangers = new StrangerLog(log, o.strangerSummaryMs);
  const historyPage = o.historyPage ?? HISTORY_PAGE;

  // Block ids and times by height, for one call.
  const blockCache = () => {
    const seen = new Map<number, NodeBlock | undefined>();
    return async (h: number) => {
      if (!seen.has(h)) seen.set(h, await node.block(String(h)));
      return seen.get(h);
    };
  };

  async function create(miner: string): Promise<OutValue> {
    const s = await ownStatus();
    auxMiningCheck(params, s);
    let hash;
    try {
      hash = decodeAddress(params, miner);
    } catch {
      throw new RpcError(RPC_INVALID_PARAMETER, 'Invalid coinbase payout address');
    }
    const b = await cache.get(encodeAddress(params, hash), hash, s);
    return auxAnswer(params, b);
  }

  // Reward rows the journal failed to take. Tried again at every submit and resend tick, and
  // lost at a restart: the node still answers for those blocks, listsinceblock does not.
  const unsaved: AuxBlock[] = [];

  // told: 0 for a block whose true is still on its way to the pool. False when the row could not be
  // written: the hand over row then stays, the one note of the block a restart leaves.
  function saveReward(b: AuxBlock, told: 0 | 1): boolean {
    try {
      records.addReward(b.hash, b.header.height, b.miner, nowS(), b.reward.toString(), headerHex(b), told);
      return true;
    } catch {
      if (unsaved.length < 1024) unsaved.push(b);
      try {
        log(`BLOCK REWARD NOT SAVED: block ${b.hash} at height ${b.header.height} for ${b.miner} was taken by the node, and the journal failed to write its reward row. The pool was told true. Check the disk.`);
      } catch {
        // The line is lost.
      }
      wallet.journalFault();
      return false;
    }
  }

  function retryRewards(): void {
    while (unsaved.length > 0) {
      const b = unsaved[0];
      try {
        records.addReward(b.hash, b.header.height, b.miner, nowS(), b.reward.toString(), headerHex(b));
        records.closeHandover(b.hash);
      } catch {
        return;
      }
      unsaved.shift();
    }
  }

  function hasReward(hash: string): boolean {
    try {
      return records.reward(hash) !== undefined;
    } catch {
      return false;
    }
  }

  // Whether the node can say that it does not hold block b. Only a node of this chain that is not
  // syncing and holds the block's parent knows at least what the bridge knew when it handed the
  // block out. A 404 of any other node, one that is behind or of another network, is unknown.
  async function inStep(b: AuxBlock): Promise<boolean> {
    try {
      const s = await node.status();
      if (!wallet.oursFrom(s) || s.syncing !== false) return false;
      return (await node.block(toHex(b.header.prevId), false, HELD_READ_MS)) !== undefined;
    } catch {
      return false;
    }
  }

  // true: the node holds it. false: a clear no, from a node in step before and after the read.
  // null: unknown, which is never a no.
  async function holdsBlock(b: AuxBlock): Promise<boolean | null> {
    const before = await inStep(b);
    try {
      if ((await node.block(b.hash, false, HELD_READ_MS)) !== undefined) return true;
    } catch {
      return null;
    }
    return before && (await inStep(b)) ? false : null;
  }

  // Blocks whose submit is being answered right now, with how many submits each has, the waiting
  // ones included. Their hand over rows belong to those submits, and the resend tick leaves them
  // alone.
  const inFlight = new Map<string, number>();
  // The one hand over that runs for a block. Resolves, never rejects, once its answer is decided:
  // whether that answer is true.
  const running = new Map<string, Promise<boolean>>();
  // Blocks whose credit is settled: the pool got true, or a BLOCK FOUND AFTER ITS ANSWER line
  // told the operator. None of them is answered true again, whatever the journal can read.
  const counted = new Set<string>();

  // Blocks whose line for the operator is written while their hand over row is still open. At most
  // one for each such row.
  const lineGiven = new Set<string>();

  // Blocks with a hand over that got no clear answer. A refusal of another proof of the same block
  // says nothing about that one, so their row stays open.
  const unclearBlocks = new Set<string>();

  function count(hash: string): void {
    if (counted.size >= 4096) counted.delete(counted.values().next().value!);
    counted.add(hash);
  }

  // Q7. Open hand over rows: at most MAX_HANDOVERS. A pool that submits proofs of the right form
  // that the node refuses costs two journal writes a submit (the row, then its removal).
  function writeHandover(b: AuxBlock): void {
    try {
      if (records.handoverCount() >= MAX_HANDOVERS) {
        log(`BLOCK REWARD NOT SAVED: ${MAX_HANDOVERS} solved blocks wait for a clear answer of the node already, so block ${b.hash} at height ${b.header.height} for ${b.miner} is handed over without a hand over row. If the bridge stops before the node answers, look for it on the node by hand.`);
        return;
      }
      records.addHandover(b.hash, b.header.height, b.miner, nowS(), b.reward.toString(), headerHex(b));
    } catch {
      wallet.journalFault();
    }
  }

  function closeHandover(hash: string): void {
    try {
      records.closeHandover(hash);
    } catch {
      wallet.journalFault();
    }
  }

  // At start and on every resend tick: open hand over rows are asked of this chain's node, up to
  // HANDOVERS_PER_TICK a tick, each tick behind the ones of the last.
  // On the best chain: the reward row, and a loud line. Off it, held or not, and that height
  // settled with another block: closed. Anything else stays open and unlisted.
  let handoverAt = 0;
  let settling = false;

  async function settleHandovers(): Promise<void> {
    if (settling) return;
    settling = true;
    try {
      await settleSome();
    } finally {
      settling = false;
    }
  }

  async function settleSome(): Promise<void> {
    let open: RewardRow[];
    try {
      const all = records.handovers(MAX_HANDOVERS);
      if (all.length === 0) return;
      if (handoverAt >= all.length) handoverAt = 0;
      open = all.slice(handoverAt, handoverAt + HANDOVERS_PER_TICK);
      handoverAt += open.length;
    } catch {
      return;
    }
    if ((await wallet.ours()) !== true) return;
    const notMine = (id: string) => inFlight.has(id) || unsaved.some((b) => b.hash === id);
    for (const h of open) {
      if (notMine(h.block_id)) continue;
      try {
        const blk = await node.block(h.block_id);
        const best = blk?.onBestChain === true;
        const at = best ? undefined : await node.block(String(h.height));
        // Rule A, asked after the reads: a node swapped in meanwhile closes no row.
        if (at && (await wallet.ours()) !== true) return;
        // A submit of this block may have begun, or ended, during the reads.
        if (notMine(h.block_id) || !records.hasHandover(h.block_id)) continue;
        if (best) {
          if (hasReward(h.block_id)) {
            records.closeHandover(h.block_id);
            continue;
          }
          // The line goes first: a stop between the two gives it twice, never not at all. If the
          // journal takes no write, a later tick marks the row and does not say it again. A line
          // that could not be written holds the mark back. No submit can answer true from here on.
          claim(h.block_id);
          if (!lineGiven.has(h.block_id) && !log(`BLOCK FOUND AFTER ITS ANSWER: the node's best chain holds block ${h.block_id} at height ${h.height} for ${h.miner}, and the journal has no record that the pool was told true for it. The pool will not ask again. Its reward row is written now, so listsinceblock shows it. Look for the block in the pool's books. If it is not counted there, credit its miners by hand once it is as deep as the pool's maturity depth. If a BLOCK REWARD NOT SAVED line names it, the pool was told true.`)) continue;
          lineGiven.add(h.block_id);
          records.handoverTaken(h.block_id);
          lineGiven.delete(h.block_id);
        } else if (at && at.onBestChain && at.settled === true && at.id !== h.block_id) {
          records.closeHandover(h.block_id);
          log(`block ${h.block_id} at height ${h.height}, handed over without a clear answer, is not on the chain: the node calls block ${at.id} there settled`);
        }
      } catch {
        // Asked again on the next tick.
      }
    }
  }

  // Blocks sent whose outcome stayed unknown. Their reward row is written already.
  const unknownOutcome = new Set<string>();

  // Whether the node holds a block: true, false, or null when no node in step could be asked
  // within the hold.
  async function outcome(b: AuxBlock): Promise<boolean | null> {
    const end = Date.now() + holdMs;
    for (;;) {
      const held = await holdsBlock(b);
      if (held !== null || Date.now() >= end) return held;
      await new Promise((res) => setTimeout(res, o.holdStepMs ?? 1000));
    }
  }

  // The answer to a solved block: whether the pool has its true. The mark was written with the
  // reward row. An answer that did not finish gets its line once.
  function blockAnswered(id: string, delivered: boolean): void {
    // Without its line the mark stays off, and the next start gives the line.
    if (!delivered && !blockAnswerLine(id, 'the connection closed before the answer finished')) return;
    try {
      records.setTold(id);
    } catch {
      wallet.journalFault();
    }
  }

  function blockAnswerLine(id: string, why: string): boolean {
    let row: RewardRow | undefined;
    try {
      row = records.reward(id);
    } catch {
      // Named by its id only.
    }
    return log(`BLOCK ANSWER NOT DELIVERED: the node took block ${id}${row ? ` at height ${row.height} for ${row.miner}` : ''}, and the pool may not have got its true: ${why}. The pool will not ask again. Look for the block in the pool's books. If it is not counted there, credit its miners by hand once it is as deep as the pool's maturity depth.`);
  }

  // At a start: blocks taken by the node whose answer was still on its way when the bridge stopped.
  function untoldAtStart(): void {
    try {
      for (const row of records.untold()) {
        if (blockAnswerLine(row.block_id, 'the bridge stopped before the answer finished')) records.setTold(row.block_id);
      }
    } catch {
      wallet.journalFault();
    }
  }

  async function submit(hash: JsonValue, auxpow: JsonValue): Promise<OutValue> {
    retryRewards();
    // A solved block is always handed to the node. Nothing read before the hand over may stop
    // it: a block in the bridge's own cache with a proof of the right form goes to the node
    // first, and the node judges it. What the bridge needs from GET /status it reads after.
    // A hash the cache does not hold is no hand over: it gets Dogecoin's answers in Dogecoin's
    // order, the node's state first (-1 before the switch, -9 without peers, -10 while syncing).
    let b: AuxBlock;
    try {
      b = cache.lookup(hash);
    } catch (e) {
      auxMiningCheck(params, await ownStatus());
      throw e;
    }
    const proof = decodeAuxPow(auxpow);
    // In merged mining the hash is the same for every parent share, so two shares close together
    // submit one block twice. The others wait for the first one's answer: after a true they get
    // -8, as any submit of a taken block. After anything else each makes its own hand over. One
    // that has waited its time, or finds the line full, is handed over beside the first: every
    // proof reaches the node. That only one of them is ever answered true does not rest on this
    // line but on the claim in handOver.
    const n = inFlight.get(b.hash) ?? 0;
    inFlight.set(b.hash, n + 1);
    try {
      const end = n > MAX_WAITING_SUBMITS ? 0 : performance.now() + (o.submitWaitMs ?? SUBMIT_WAIT_MS);
      for (let first = running.get(b.hash); first !== undefined; first = running.get(b.hash)) {
        const out = await within(first, end - performance.now());
        if (out === true) throw new RpcError(RPC_INVALID_PARAMETER, 'block hash unknown');
        if (out === undefined) {
          log(`block ${b.hash}: an earlier submit of it is still being answered, so this one is handed over beside it`);
          return await handOver(b, proof);
        }
      }
      // No await between the last look at `running` and this.
      const mine = handOver(b, proof);
      const done = mine.then((v) => v === true, () => false);
      running.set(b.hash, done);
      try {
        return await mine;
      } finally {
        running.delete(b.hash);
      }
    } finally {
      const n = (inFlight.get(b.hash) ?? 1) - 1;
      if (n > 0) inFlight.set(b.hash, n);
      else inFlight.delete(b.hash);
    }
  }

  // The value of p, or undefined once ms have passed.
  async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([p, new Promise<undefined>((res) => (timer = setTimeout(res, Math.max(0, ms), undefined)))]);
    } finally {
      clearTimeout(timer);
    }
  }

  // The one place that decides who gets the true of a block, with no await inside: true for the
  // first caller, false for every later one. The submits, and the line of the resend tick, all
  // claim here.
  function claim(hash: string): boolean {
    if (counted.has(hash)) return false;
    count(hash);
    return true;
  }

  // Another submit was answered true while this one was at work, or a line told the operator. This
  // one then ends as any submit of a taken block, and says nothing of an unknown outcome.
  function claimedElsewhere(hash: string): void {
    if (!counted.has(hash)) return;
    cache.forget(hash);
    if (hasReward(hash)) closeHandover(hash);
    throw new RpcError(RPC_INVALID_PARAMETER, 'block hash unknown');
  }

  async function handOver(b: AuxBlock, proof: string): Promise<OutValue> {
    // Q7: the journal knows of a solved block before the node does. A failed write never stops
    // the hand over: it is the journal fault state, and the answer below writes the row.
    writeHandover(b);
    let r: { accepted: boolean; code?: string; error?: string } | undefined;
    const end = Date.now() + holdMs;
    // Hand overs that got no clear answer. The node may have taken the block in each of them.
    let unclearTries = 0;
    for (;;) {
      try {
        r = await node.submitAux(b.templateId, headerHex(b), proof);
        break;
      } catch (e) {
        // No clear answer: the node may have taken the block. If it holds it now, it did. If it
        // does not, the same block is handed over again at each hold step until the node gives
        // a clear answer or the hold ends. A second copy of a block the node took is answered
        // duplicate, which the check below reads as taken. Every NodeError of a submit is unclear:
        // a clear refusal comes back as an answer.
        if (!(e instanceof NodeError)) throw e;
        unclearTries++;
        if (unclearBlocks.size >= 4096) unclearBlocks.delete(unclearBlocks.values().next().value!);
        unclearBlocks.add(b.hash);
        let held: boolean | null;
        try {
          held = (await node.block(b.hash, false, HELD_READ_MS)) !== undefined;
        } catch {
          held = null;
        }
        if (held === true) {
          // As if the node had said so: judged below, where a block counted already is no true.
          r = { accepted: false, code: 'duplicate' };
          break;
        }
        // Never given up after one hand over, however long the node let the first one hang.
        if (Date.now() < end || unclearTries < 2) {
          await new Promise((res) => setTimeout(res, o.holdStepMs ?? 1000));
          continue;
        }
        claimedElsewhere(b.hash);
        if (held === false) {
          log(`block ${b.hash} at height ${b.header.height}: no clear answer from the node in ${unclearTries} hand overs, and it does not show the block. The pool was told an error, and the bridge asks for the block again every round`);
          throw e;
        }
        // The pool never sends a submit again, so the operator must see this one. The row lets
        // gettransaction answer if the block turns out to be on the chain.
        if (saveReward(b, 1)) closeHandover(b.hash);
        if (unknownOutcome.size < 1024) unknownOutcome.add(b.hash);
        try {
          log(`BLOCK OUTCOME UNKNOWN: block ${b.hash} at height ${b.header.height} for ${b.miner} was sent to the node, which gave no clear answer and could not be asked for ${Math.round(holdMs / 1000)} s. The pool was told an error. Check on the node whether it holds this block.`);
        } catch {
          // The line is lost.
        }
        throw e;
      }
    }
    // The node holds the block already, and this bridge never saw it accepted (its answer was
    // lost). The node then answers duplicate, or unknown-template since it dropped the templates
    // of the old tip. The pool's work made the block, so it is answered as taken.
    // Q13: the node's own answer is evidence. A code that means taken (duplicate, known) for a
    // block without an answered reward row is taken, with no further read: the id is the hash of
    // our header with our payout in it. unknown-template for such a block is asked of the node
    // within the hold. A read that fails is unknown, never a no, and so is the 404 of a node that
    // is behind or of another network. Then the hand over row stays open: the resend tick writes
    // the reward row and the line once this chain's node holds the block.
    const fresh = !counted.has(b.hash) && (!hasReward(b.hash) || unknownOutcome.has(b.hash));
    if (!r.accepted && fresh && SUBMIT_MEANING[r.code ?? ''] === 'taken') r = { accepted: true };
    if (!r.accepted && fresh && r.code === 'unknown-template') {
      const held = await outcome(b);
      if (held === true) r = { accepted: true };
      else if (held === null) {
        claimedElsewhere(b.hash);
        try {
          log(`BLOCK OUTCOME UNKNOWN: block ${b.hash} at height ${b.header.height} for ${b.miner} was answered unknown-template by the node, and for ${Math.round(holdMs / 1000)} s no node of this chain that is synced could say whether it holds the block. The pool was told an error. The bridge asks again every round, and a BLOCK FOUND AFTER ITS ANSWER line comes if the block turns up on the best chain.`);
        } catch {
          // The line is lost.
        }
        throw new RpcError(RPC_MISC_ERROR, 'The node gave no clear answer about this block.');
      }
    }
    if (r.accepted) unknownOutcome.delete(b.hash);
    if (r.accepted) {
      // From here the block is on the node. Nothing below turns into an error answer.
      cache.forget(b.hash);
      // Answered true once already, or credited on a line: never a second true for one block.
      if (!claim(b.hash)) claimedElsewhere(b.hash);
      if (saveReward(b, 0)) closeHandover(b.hash);
      try {
        log(`block ${b.hash} at height ${b.header.height} accepted for ${b.miner}`);
      } catch {
        // The line is lost.
      }
      // This block is the tip now. The next submit reads the new tip first, so a second submit of
      // it answers -8, as in Dogecoin. The publisher announces it without waiting for its poll.
      void checkTip();
      return true;
    }
    // A clear refusal: the hand over row goes, and the block is never listed. It is clear only
    // when every hand over of it was answered, no other one of it is on its way, and the node that
    // refused is in step. Else the row stays
    // open, and goes once the node calls another block at that height settled. A block the node
    // only weighed is refused for now: the node counts its work, and it can still join the chain.
    const later = r.code === 'weighed' || r.code === 'far-fork';
    if (!later && (await inStep(b)) && !unclearBlocks.has(b.hash) && inFlight.get(b.hash) === 1) closeHandover(b.hash);
    log(`block ${b.hash} refused by the node: ${codeText(r.code ?? '')}`);
    // The node no longer holds this template. That block goes. If the tip is still its parent,
    // the node restarted or dropped templates, so every address gets a fresh block at its next
    // call. Blocks handed out stay, and the node judges each one when it is submitted.
    if (r.code === 'unknown-template') {
      cache.forget(b.hash);
      // Read after the hand over. A status that cannot be read changes nothing of the answer.
      try {
        const now = await ownStatus();
        if (now.tipId === toHex(b.header.prevId)) {
          cache.clear();
          log(`BLOCK REFUSED ON THE CURRENT TIP: the node refused block ${b.hash} at height ${b.header.height}, handed out on the tip that is still current, with code ${printable(r.code ?? '').slice(0, 40)} and the words "${printable(r.error ?? '').slice(0, 300)}". The pool was told -8.`);
        }
        cache.seeTip(now.tipId, now.readSeq);
      } catch {
        // The next call reads the tip.
      }
      throw new RpcError(RPC_INVALID_PARAMETER, 'block hash unknown');
    }
    // The node already has the block: the hash is stale.
    if (r.code === 'duplicate') {
      cache.forget(b.hash);
      throw new RpcError(RPC_INVALID_PARAMETER, 'block hash unknown');
    }
    return false;
  }

  async function rewardOf(blk: NodeBlock): Promise<bigint> {
    // Written at submit time since round 6, so a pruned block of ours still has its amount.
    const kept = records.reward(blk.id)?.reward;
    if (kept !== null && kept !== undefined) return BigInt(kept);
    const full = blk.txs ? blk : await node.block(blk.id, true);
    if (!full || !full.txs) throw new RpcError(RPC_MISC_ERROR, 'Block not available (pruned data)');
    let fees = 0n;
    for (const t of full.txs) fees += BigInt(t.fee);
    return blockSubsidy(params, blk.height) + fees;
  }

  // A block this bridge submitted, as the journal holds it, for when the node no longer knows it.
  // Dogecoin answers a block of its wallet that left the best chain as an orphan, so this one is
  // an orphan too: no confirmations, and no transactions known beyond the reward record.
  function journalBlock(id: string): NodeBlock | undefined {
    const row = records.reward(id);
    if (!row || row.header === null) return undefined;
    const h = parseHeader(fromHex(row.header));
    return {
      id,
      version: h.version,
      height: h.height,
      prevId: toHex(h.prevId),
      txRoot: toHex(h.txRoot),
      timestamp: h.timestamp,
      difficulty: h.difficulty.toString(),
      miner: toHex(h.miner),
      extra: toHex(h.extra),
      nonce: h.nonce.toString(),
      onBestChain: false,
      confirmations: 0,
      txIds: [],
    };
  }

  // Where a block stands, for getblock and for a reward. 'orphan' only when it cannot come back:
  // the node's best chain holds a different block at its height and calls that block settled.
  // Any other block off the best chain is 'waiting': behind, syncing, a node of another network,
  // a side branch against an unsettled one, or a second read that failed. A pool asks again.
  type State = 'best' | 'waiting' | 'orphan';
  const waitingSince = new Map<string, { ms: number; tip: number | null; lineAt: number }>();

  async function standing(id: string): Promise<{ blk: NodeBlock; state: State } | undefined> {
    // A node that is down fails here, and the call errors as it always did.
    const atNode = await node.block(id);
    // Rule A: onBestChain is believed only from this chain's node. Another node, or a status
    // that cannot be read, gives still waiting below.
    let mine: boolean | null;
    try {
      mine = wallet.oursFrom(await node.status());
    } catch {
      mine = null;
    }
    if (atNode?.onBestChain && mine === true) {
      waitingSince.delete(id);
      return { blk: atNode, state: 'best' };
    }
    const blk = atNode ?? journalBlock(id);
    if (!blk) return undefined;
    // The height of the journal's row, which every version wrote, else the node's.
    const row = records.reward(id);
    const height = row?.height ?? blk.height;
    let tip: number | null = null;
    let says: string;
    try {
      const s = await node.status();
      tip = s.height;
      if (!wallet.oursFrom(s)) {
        says = 'the node runs another network';
      } else if (mine !== true) {
        says = 'the node did not answer its status';
      } else if (s.syncing) {
        says = 'the node is syncing';
      } else {
        const best = await node.block(String(height));
        if (!best) says = 'the node has no block at that height';
        else if (best.pruned) says = 'the node has pruned that height';
        else if (best.id === id || !best.onBestChain) says = 'the node has not settled that height';
        else if (best.settled === true) {
          waitingSince.delete(id);
          return { blk, state: 'orphan' };
        } else says = `the node holds ${best.id} there, not settled yet`;
      }
    } catch {
      // The block itself was read. A failed second read is never a verdict and never an error.
      says = 'the node did not answer about that height';
    }
    // Only a block of this bridge is watched. Any other block id is answered and nothing is kept.
    if (row) stillWaiting(id, height, tip, says);
    return { blk, state: 'waiting' };
  }

  // Loud once a block waits past 100 blocks of the tip or two hours, then at most once an hour.
  // Only blocks with a journal row enter the map, and each leaves it once it is on the best chain
  // or orphan, so it holds at most the journal's unresolved blocks, and never more than 4,096 (the bridge's own bound).
  function stillWaiting(id: string, height: number, tip: number | null, says: string): void {
    const now = nowMs();
    let w = waitingSince.get(id);
    if (!w) {
      if (waitingSince.size >= 4096) waitingSince.delete(waitingSince.keys().next().value!);
      w = { ms: now, tip, lineAt: -Infinity };
      waitingSince.set(id, w);
    }
    if (w.tip === null) w.tip = tip;
    if (now < w.ms) w.ms = now;
    const far = tip !== null && w.tip !== null && tip - w.tip > 100;
    if (!far && now - w.ms <= 2 * 3600_000) return;
    if (!due(now, w.lineAt, 3600_000)) return;
    w.lineAt = now;
    log(`BLOCK STILL WAITING: block ${id} at height ${height} is not on the node's best chain and cannot be called orphan, since ${Math.round((now - w.ms) / 60_000)} minutes. At that height ${says}. Check that the node is synced and on the right network.`);
  }

  function rewardCategory(blk: NodeBlock, state: State): string {
    if (state === 'orphan') return 'orphan';
    if (state === 'waiting') return 'immature';
    return blk.confirmations < REWARD_CONFIRMATIONS ? 'immature' : 'generate';
  }

  // The reward of a block. Off the best chain with no row and no body, the subsidy: the pool reads
  // the amount only on 'generate', which needs the block on the best chain.
  async function rewardFor(blk: NodeBlock, state: State): Promise<bigint> {
    if (state === 'best') return rewardOf(blk);
    try {
      return await rewardOf(blk);
    } catch {
      return blockSubsidy(params, blk.height);
    }
  }

  // Where a transaction sits: confirmations and, once mined, its block.
  async function placeOf(txid: string, at: (h: number) => Promise<NodeBlock | undefined>) {
    const t = await node.tx(txid);
    if (!t) return { known: false, confirmations: 0 } as const;
    if (t.height === null) return { known: true, tx: t.tx, confirmations: 0 } as const;
    const blk = await at(t.height);
    const index = blk?.txIds ? blk.txIds.indexOf(txid) : -1;
    return {
      known: true,
      tx: t.tx,
      confirmations: t.confirmations,
      block: blk ? { blockhash: blk.id, blockindex: index < 0 ? undefined : index + 1, blocktime: blk.timestamp } : undefined,
    } as const;
  }

  // Entries of listtransactions for one transaction of the node, in Dogecoin's shape.
  function entries(tx: NodeTxJson, conf: number, block: { blockhash: string; blockindex?: number; blocktime: number } | undefined, time: number): Record<string, OutValue>[] {
    const out: Record<string, OutValue>[] = [];
    const common = { confirmations: conf, ...block, txid: tx.id, time, timereceived: time };
    if (tx.from === own) {
      out.push({ account: '', address: tx.to, category: 'send', amount: new Coin(-BigInt(tx.amount)), vout: 0, fee: new Coin(-BigInt(tx.fee)), ...common });
    }
    if (tx.to === own) out.push({ account: '', address: own, category: 'receive', amount: new Coin(BigInt(tx.amount)), vout: 0, ...common });
    return out;
  }

  function rewardEntry(blk: NodeBlock, reward: bigint, state: State): Record<string, OutValue> {
    return {
      account: '',
      address: own,
      category: rewardCategory(blk, state),
      amount: new Coin(reward),
      vout: 0,
      confirmations: state === 'best' ? blk.confirmations : 0,
      generated: true,
      blockhash: blk.id,
      blockindex: 0,
      blocktime: blk.timestamp,
      txid: blk.id,
      time: blk.timestamp,
      timereceived: blk.timestamp,
    };
  }

  // What the journal says of a transfer, in words: waiting (signed, the node has not taken it),
  // sent, confirmed (deeper than any reorg), failed or released.
  function stateOf(r: PaymentRow): string {
    return r.status === 'signed' ? 'waiting' : r.status === 'done' ? 'confirmed' : r.status;
  }

  // One request of the journal. Transfers are mined in nonce order, so the last one has the
  // fewest confirmations, and the node is asked about that one alone. A long list answers at once.
  async function paymentAnswer(rows: PaymentRow[], id: string, single: boolean): Promise<OutValue> {
    const at = blockCache();
    const details: Record<string, OutValue>[] = [];
    let amount = 0n;
    let fee = 0n;
    for (const r of rows) {
      amount += BigInt(r.amount);
      fee += BigInt(r.fee);
      details.push({ account: '', address: r.address, category: 'send', amount: new Coin(-BigInt(r.amount)), label: '', vout: r.position, fee: new Coin(-BigInt(r.fee)), lmeow_state: stateOf(r) });
    }
    const last = rows[rows.length - 1];
    let conf: number;
    let state: string;
    let place: Awaited<ReturnType<typeof placeOf>> | undefined;
    if (rows.some((r) => r.status === 'failed' || r.status === 'released')) {
      // Never paid. Dogecoin marks a transfer that cannot be mined with -1.
      conf = -1;
      state = rows.some((r) => r.status === 'failed') ? 'failed' : 'released';
    } else if (rows.some((r) => r.status === 'signed')) {
      conf = 0;
      state = 'waiting';
    } else {
      place = await placeOf(last.txid, at);
      conf = place.confirmations;
      state = rows.every((r) => r.status === 'done') ? 'confirmed' : conf > 0 ? 'mined' : 'sent';
    }
    const created = rows[0].created;
    const answer: Record<string, OutValue> = { amount: new Coin(-amount), fee: new Coin(-fee), confirmations: conf };
    if (single && place && 'block' in place && place.block) Object.assign(answer, place.block);
    Object.assign(answer, { txid: id, walletconflicts: [], time: created, timereceived: created, 'bip125-replaceable': 'no', details, lmeow_state: state });
    if (single) answer.hex = rows[0].hex;
    // A batch id is a record of this bridge, not an LMEOW transaction. It lists its transfers.
    else answer.txids = rows.map((r) => r.txid);
    return answer;
  }

  async function gettransaction(txid: string): Promise<OutValue> {
    const req = records.request(txid);
    if (req) {
      const rows = records.paymentsOf(txid);
      return paymentAnswer(rows, txid, rows.length === 1);
    }
    const row = records.payment(txid);
    if (row) return paymentAnswer([row], txid, true);
    // A block this bridge submitted is answered as a block, without asking the node for a
    // transaction of that id, which a pruning node cannot answer.
    const submitted = records.reward(txid) !== undefined;
    const at = blockCache();
    const p = submitted ? ({ known: false, confirmations: 0 } as const) : await placeOf(txid, at);
    if (p.known && (p.tx.from === own || p.tx.to === own)) {
      const time = p.block?.blocktime ?? nowS();
      const ds = entries(p.tx, p.confirmations, p.block, time);
      let amount = 0n;
      for (const d of ds) amount += (d.amount as Coin).paws;
      const answer: Record<string, OutValue> = { amount: new Coin(amount) };
      if (p.tx.from === own) answer.fee = new Coin(-BigInt(p.tx.fee));
      Object.assign(answer, { confirmations: p.confirmations, ...p.block, txid, walletconflicts: [], time, timereceived: time, 'bip125-replaceable': 'no' });
      answer.details = ds.map(({ confirmations: _c, blockhash: _b, blockindex: _i, blocktime: _t, txid: _x, time: _m, timereceived: _r, ...d }) => d);
      return answer;
    }
    if (!p.known) {
      const st = await standing(txid);
      const blk = st?.blk;
      if (st && blk && blk.miner === ownHash) {
        const e = rewardEntry(blk, await rewardFor(blk, st.state), st.state);
        // Dogecoin's top level amount of a block reward counts only once it is mature.
        return {
          amount: e.category === 'generate' ? e.amount : new Coin(0n),
          confirmations: e.confirmations,
          generated: true,
          blockhash: blk.id,
          blockindex: 0,
          blocktime: blk.timestamp,
          txid: blk.id,
          walletconflicts: [],
          time: blk.timestamp,
          timereceived: blk.timestamp,
          'bip125-replaceable': 'no',
          details: [{ account: '', address: own, category: e.category, amount: e.amount, label: '', vout: 0 }],
        };
      }
    }
    throw new RpcError(RPC_INVALID_ADDRESS_OR_KEY, 'Invalid or non-wallet transaction id');
  }

  // Wallet entries from history rows of the node, rewards of the journal with since < height <=
  // upTo, and our transfers the node has not mined yet. Newest first.
  async function walletEntries(rows: NodeHistory['txs'], since: number, upTo: number, rewardLimit: number): Promise<{ height: number | null; e: Record<string, OutValue> }[]> {
    const at = blockCache();
    const out: { height: number | null; e: Record<string, OutValue> }[] = [];
    const onChain = new Set<string>();
    for (const r of rows) {
      onChain.add(r.txid);
      const blk = await at(r.height);
      const conf = blk ? blk.confirmations : 0;
      const block = blk ? { blockhash: blk.id, blockindex: blk.txIds ? blk.txIds.indexOf(r.txid) + 1 || undefined : undefined, blocktime: blk.timestamp } : undefined;
      for (const e of entries(r.tx, conf, block, blk?.timestamp ?? nowS())) out.push({ height: r.height, e });
    }
    for (const rw of records.rewardsIn(own, since, upTo, rewardLimit)) {
      const st = await standing(rw.block_id);
      if (!st) continue;
      out.push({ height: st.state === 'best' ? st.blk.height : null, e: rewardEntry(st.blk, await rewardFor(st.blk, st.state), st.state) });
    }
    // Our own transfers the node has not mined yet. The node is asked about the newest
    // OPEN_ENTRY_READS of them only, so one call costs at most that many reads. The older ones are
    // answered from the journal alone: one marked mined is left out, the rest show as unmined.
    const open = records.open();
    for (let i = 0; i < open.length; i++) {
      const p = open[i];
      if (onChain.has(p.txid)) continue;
      if (i < open.length - OPEN_ENTRY_READS) {
        if (p.mined === 1) continue;
      } else {
        const t = await node.tx(p.txid);
        if (t && t.height !== null) continue;
      }
      out.push({
        height: null,
        e: { account: '', address: p.address, category: 'send', amount: new Coin(-BigInt(p.amount)), vout: 0, fee: new Coin(-BigInt(p.fee)), confirmations: 0, txid: p.txid, time: p.created, timereceived: p.created },
      });
    }
    out.sort((a, b) => (b.height ?? Number.MAX_SAFE_INTEGER) - (a.height ?? Number.MAX_SAFE_INTEGER));
    return out;
  }

  // Every history row of the key above `since`, up to a height `top` chosen so that one page of
  // the node holds them all. Halving the window costs one request a step. cut: top lies below
  // the tip, so the caller continues from it.
  // Every transfer of the key in one block, from the block itself. The node pages history by
  // block, so a block with more than one page of the key's transfers is read this way. Anyone
  // can make such a block by sending to the bridge's address.
  async function blockRows(height: number): Promise<NodeHistory['txs']> {
    const blk = await node.block(String(height), true);
    if (!blk || !blk.txs) throw new RpcError(RPC_MISC_ERROR, `The node did not send the transactions of block ${height}.`);
    if (blk.height !== height) throw new RpcError(RPC_MISC_ERROR, `The node sent block ${blk.height} for height ${height}.`);
    const out: NodeHistory['txs'] = [];
    for (const t of blk.txs) if (t.from === own || t.to === own) out.push({ txid: t.id, height, tx: t });
    // Newest first, as the node's history pages are.
    return out.reverse();
  }

  async function rowsSince(since: number, tip: number): Promise<{ rows: NodeHistory['txs']; top: number; cut: boolean }> {
    let top = tip;
    for (;;) {
      const page = await node.history(own, historyPage, top + 1);
      const rows = page.txs.filter((r) => r.height > since);
      // Not full, or it reaches down to `since`: every row in (since, top] is in it.
      if (page.txs.length < historyPage || rows.length < page.txs.length) return { rows, top, cut: top < tip };
      if (top <= since + 1) return { rows: await blockRows(top), top, cut: top < tip };
      top = since + Math.floor((top - since) / 2);
    }
  }

  function oneAccount(v: JsonValue | undefined): boolean {
    if (v === undefined) return true;
    const a = str(v, 'account');
    return a === '' || a === '*';
  }

  async function statusNow() {
    return node.status();
  }

  // Rule A: the status of this chain's node, or the Dogecoin shaped error for another network.
  // The one check (network name and genesis id) is the wallet's, with its one WRONG NODE line.
  async function ownStatus(): Promise<NodeStatus> {
    const s = await node.status();
    if (!wallet.oursFrom(s)) {
      const net = printable(String(s.network)).slice(0, 40);
      throw new RpcError(RPC_MISC_ERROR, net === params.name ? `The node runs ${net} with another genesis and this bridge runs ${params.name}.` : `The node runs ${net} and this bridge runs ${params.name}.`);
    }
    return s;
  }

  const methods: Record<string, Handler> = {
    async createauxblock(p) {
      usage(p, 1, 1, 'createauxblock "address"');
      return create(str(p[0], 'address'));
    },
    async submitauxblock(p) {
      usage(p, 2, 2, 'submitauxblock "hash" "auxpow"');
      return submit(p[0], p[1]);
    },
    async getauxblock(p) {
      if (p.length === 0) return create(own);
      if (p.length === 2) return submit(p[0], p[1]);
      throw new RpcError(RPC_MISC_ERROR, 'getauxblock ("hash" "auxpow")');
    },
    // Pools call this on an aux node as a health check after a failed submit (ops/rehearsal/README.md,
    // difference 2). It answers the next block's height and parent only. LMEOW has no coinbase
    // transaction, so a block cannot be built from it, and submitblock stays unknown.
    async getblocktemplate(p) {
      usage(p, 0, 1, 'getblocktemplate ( "template_request" )');
      const s = await ownStatus();
      if (s.peers === 0) throw new RpcError(RPC_CLIENT_NOT_CONNECTED, 'LMEOW is not connected!');
      if (s.syncing) throw new RpcError(RPC_CLIENT_IN_INITIAL_DOWNLOAD, 'LMEOW is downloading blocks...');
      return { previousblockhash: s.tipId, height: s.height + 1 };
    },
    async getblockcount(p) {
      usage(p, 0, 0, 'getblockcount');
      return (await statusNow()).height;
    },
    async getbestblockhash(p) {
      usage(p, 0, 0, 'getbestblockhash');
      return (await statusNow()).tipId;
    },
    async getconnectioncount(p) {
      usage(p, 0, 0, 'getconnectioncount');
      return (await statusNow()).peers;
    },
    async getblockhash(p) {
      usage(p, 1, 1, 'getblockhash height');
      const h = int(p[0], 'height');
      const s = await statusNow();
      if (h < 0 || h > s.height) throw new RpcError(RPC_INVALID_PARAMETER, 'Block height out of range');
      const blk = await node.block(String(h));
      if (!blk) throw new RpcError(RPC_INVALID_PARAMETER, 'Block height out of range');
      return blk.id;
    },
    async getblock(p) {
      usage(p, 1, 2, 'getblock "blockhash" ( verbose )');
      const id = hash64(p[0], 'blockhash');
      if (p.length === 2 && !bool(p[1], 'verbose')) throw new RpcError(RPC_INVALID_PARAMETER, 'This bridge answers getblock with verbose true only. It has no raw block bytes.');
      const st = await standing(id);
      if (!st) throw new RpcError(RPC_INVALID_ADDRESS_OR_KEY, 'Block not found');
      let blk = st.blk;
      if (blk.pruned || !blk.txIds) {
        // A pruned block this bridge submitted: its transactions are gone from the node, and the
        // list names only the reward record, which is all a pool reads of it.
        if (!records.reward(id)) throw new RpcError(RPC_MISC_ERROR, 'Block not available (pruned data)');
        blk = { ...blk, txIds: [] };
      }
      const next = st.state === 'best' ? await node.block(String(blk.height + 1)) : undefined;
      return {
        hash: blk.id,
        // -1 only for a block that cannot come back. A block still waiting is 0, as in mempool.
        confirmations: st.state === 'best' ? blk.confirmations : st.state === 'orphan' ? -1 : 0,
        // No witness data in LMEOW, so the stripped size is the size.
        strippedsize: blk.size,
        size: blk.size,
        height: blk.height,
        version: blk.version,
        versionHex: (blk.version >>> 0).toString(16).padStart(8, '0'),
        merkleroot: blk.txRoot,
        // The first entry is the reward record. Its id is the block id. It is not a transaction.
        tx: [blk.id, ...(blk.txIds ?? [])],
        time: blk.timestamp,
        nonce: BigInt(blk.nonce),
        bits: compactBits(targetFromDifficulty(BigInt(blk.difficulty))).toString(16).padStart(8, '0'),
        difficulty: scryptDifficulty(BigInt(blk.difficulty)),
        previousblockhash: blk.height === 0 ? undefined : blk.prevId,
        nextblockhash: next && next.onBestChain ? next.id : undefined,
      };
    },
    async getblockchaininfo(p) {
      usage(p, 0, 0, 'getblockchaininfo');
      const s = await statusNow();
      return {
        chain: chainName(params),
        blocks: s.height,
        headers: s.height,
        bestblockhash: s.tipId,
        difficulty: scryptDifficulty(BigInt(s.difficulty)),
        initialblockdownload: s.syncing,
        warnings: s.alarm ?? '',
      };
    },
    async getinfo(p) {
      usage(p, 0, 0, 'getinfo');
      const s = await statusNow();
      return {
        balance: new Coin(await wallet.balance()),
        blocks: s.height,
        connections: s.peers,
        difficulty: scryptDifficulty(BigInt(s.difficulty)),
        // Dogecoin answers false on regtest. Only its test network is testnet.
        testnet: params.name === 'testnet',
        relayfee: new Coin(BigInt(s.minFeePerByte) * 1000n),
        errors: s.alarm ?? '',
      };
    },
    async getmininginfo(p) {
      usage(p, 0, 0, 'getmininginfo');
      const s = await statusNow();
      return {
        blocks: s.height,
        difficulty: scryptDifficulty(BigInt(s.difficulty)),
        networkhashps: Math.floor(Number.isFinite(s.hashrateEstimate) ? s.hashrateEstimate : 0),
        pooledtx: s.mempoolSize,
        chain: chainName(params),
        errors: s.alarm ?? '',
      };
    },
    async getdifficulty(p) {
      usage(p, 0, 0, 'getdifficulty');
      return scryptDifficulty(BigInt((await statusNow()).difficulty));
    },
    async getnetworkhashps(p) {
      if (p.length > 0) throw new RpcError(RPC_INVALID_PARAMETER, 'This bridge answers getnetworkhashps for the node\'s own window only, with no parameters.');
      const s = await statusNow();
      return Math.floor(Number.isFinite(s.hashrateEstimate) ? s.hashrateEstimate : 0);
    },
    async validateaddress(p) {
      usage(p, 1, 1, 'validateaddress "address"');
      const text = str(p[0], 'address');
      let hash;
      try {
        hash = decodeAddress(params, text);
      } catch {
        return { isvalid: false };
      }
      const address = encodeAddress(params, hash);
      return { isvalid: true, address, ismine: address === own, iswatchonly: false, isscript: false };
    },
    async getaccountaddress(p) {
      usage(p, 1, 1, 'getaccountaddress "account"');
      str(p[0], 'account');
      return own;
    },
    async getbalance(p) {
      usage(p, 0, 3, 'getbalance ( "account" minconf include_watchonly )');
      if (!oneAccount(p[0])) return new Coin(0n);
      if (p.length >= 2 && int(p[1], 'minconf') !== 1) throw new RpcError(RPC_INVALID_PARAMETER, 'This bridge answers getbalance with minconf 1 only. It counts what the node has applied.');
      if (p.length === 3) bool(p[2], 'include_watchonly');
      await ownStatus();
      return new Coin(await wallet.balance());
    },
    async sendtoaddress(p, gone) {
      usage(p, 2, 5, 'sendtoaddress "address" amount ( "comment" "comment_to" subtractfeefromamount )');
      const r = recipient(params, p[0]);
      const amount = amountFromValue(params, p[1]);
      if (amount <= 0n) throw new RpcError(RPC_TYPE_ERROR, 'Invalid amount for send');
      if (p[2] !== undefined && p[2] !== null) str(p[2], 'comment');
      if (p[3] !== undefined && p[3] !== null) str(p[3], 'comment_to');
      if (p[4] !== undefined && bool(p[4], 'subtractfeefromamount')) {
        throw new RpcError(RPC_INVALID_PARAMETER, 'The fee always comes from the balance, never from the amount.');
      }
      return (await wallet.pay('sendtoaddress', [{ ...r, amount }], gone)).id;
    },
    async sendmany(p, gone) {
      usage(p, 2, 5, 'sendmany "fromaccount" {"address":amount,...} ( minconf "comment" ["address",...] )');
      if (str(p[0], 'fromaccount') !== '') throw new RpcError(RPC_INVALID_PARAMETER, 'This bridge has one account, the default account "".');
      const obj = p[1];
      if (obj === null || typeof obj !== 'object' || Array.isArray(obj) || obj instanceof JsonNum) throw new RpcError(RPC_TYPE_ERROR, 'amounts: expected an object');
      const keys = Object.keys(obj);
      if (keys.length > maxRecipients) {
        if (due(nowMs(), listRefusedAt, LIST_REFUSED_LINE_MS)) {
          listRefusedAt = nowMs();
          log(`PAYMENT LIST REFUSED: a sendmany named ${keys.length} addresses and the maxRecipients setting is ${maxRecipients}. Nothing of it was signed. A pool that pays every chain in one round, as the Go pool does, pays its other chains again on the next round. Raise maxRecipients above the pool's largest list.`);
        }
        throw new RpcError(RPC_INVALID_PARAMETER, `At most ${maxRecipients} recipients in one call. This is the bridge's maxRecipients setting.`);
      }
      if (p.length >= 3 && int(p[2], 'minconf') > 1) throw new RpcError(RPC_INVALID_PARAMETER, 'This bridge spends what the node has applied, so minconf above 1 is not answered.');
      if (p[3] !== undefined && p[3] !== null) str(p[3], 'comment');
      if (p[4] !== undefined) {
        if (!Array.isArray(p[4])) throw new RpcError(RPC_TYPE_ERROR, 'subtractfeefrom: expected a list');
        if (p[4].length > 0) throw new RpcError(RPC_INVALID_PARAMETER, 'The fee always comes from the balance, never from the amounts.');
      }
      const to: Recipient[] = [];
      const seen = new Set<string>();
      for (const k of keys) {
        // A long list lets other calls in between. Nothing is read or signed yet.
        if (to.length > 0 && to.length % LIST_YIELD === 0) await new Promise<void>((r) => setImmediate(r));
        const r = recipient(params, k);
        if (seen.has(r.address)) throw new RpcError(RPC_INVALID_PARAMETER, `Invalid parameter, duplicated address: ${k}`);
        seen.add(r.address);
        const amount = amountFromValue(params, (obj as Record<string, JsonValue>)[k]);
        if (amount <= 0n) throw new RpcError(RPC_TYPE_ERROR, 'Invalid amount for send');
        to.push({ ...r, amount });
      }
      return (await wallet.pay('sendmany', to, gone)).id;
    },
    async gettransaction(p) {
      usage(p, 1, 2, 'gettransaction "txid" ( include_watchonly )');
      const txid = hash64(p[0], 'txid');
      if (p.length === 2) bool(p[1], 'include_watchonly');
      return gettransaction(txid);
    },
    async getrawtransaction(p) {
      usage(p, 1, 2, 'getrawtransaction "txid" ( verbose )');
      const txid = hash64(p[0], 'txid');
      if (p.length === 2) {
        const v = p[1];
        const verbose = typeof v === 'boolean' ? v : v instanceof JsonNum ? v.text !== '0' : true;
        if (verbose) throw new RpcError(RPC_INVALID_PARAMETER, 'This bridge answers getrawtransaction with verbose false only.');
      }
      const row = records.payment(txid);
      if (row) return row.hex;
      throw new RpcError(RPC_INVALID_ADDRESS_OR_KEY, 'No information available about transaction. The bridge holds raw bytes only for its own payments, and a reward record has none.');
    },
    async listtransactions(p) {
      usage(p, 0, 4, 'listtransactions ( "account" count skip include_watchonly )');
      await ownStatus();
      const count = p.length >= 2 ? int(p[1], 'count') : 10;
      const skip = p.length >= 3 ? int(p[2], 'skip') : 0;
      if (p.length === 4) bool(p[3], 'include_watchonly');
      if (count < 0) throw new RpcError(RPC_INVALID_PARAMETER, 'Negative count');
      if (skip < 0) throw new RpcError(RPC_INVALID_PARAMETER, 'Negative from');
      if (count + skip > MAX_LIST) throw new RpcError(RPC_INVALID_PARAMETER, `count plus skip is at most ${MAX_LIST} here`);
      if (!oneAccount(p[0])) return [];
      const want = count + skip;
      if (want === 0) return [];
      // Only the newest `want` rows of each source can be among the newest `want` entries.
      const page = await node.history(own, want);
      const all = await walletEntries(page.txs, -1, Number.MAX_SAFE_INTEGER, want);
      return all.slice(skip, skip + count).reverse().map((x) => x.e);
    },
    async listsinceblock(p) {
      usage(p, 0, 3, 'listsinceblock ( "blockhash" target_confirmations include_watchonly )');
      let since = -1;
      if (p.length >= 1 && p[0] !== '' && p[0] !== null) {
        let blk = await node.block(hash64(p[0], 'blockhash'));
        if (!blk) throw new RpcError(RPC_INVALID_ADDRESS_OR_KEY, 'Block not found');
        // Dogecoin's rule: a block a reorg took off the best chain counts from the fork point. A
        // parent the node cannot show, or too long a walk, lists from the start, never too little.
        for (let n = 0; blk && !blk.onBestChain; n++) blk = n < MAX_FORK_WALK && blk.height > 0 ? await node.block(blk.prevId) : undefined;
        since = blk ? blk.height : -1;
      }
      const target = p.length >= 2 ? int(p[1], 'target_confirmations') : 1;
      if (target < 1) throw new RpcError(RPC_INVALID_PARAMETER, 'Invalid parameter');
      if (p.length === 3) bool(p[2], 'include_watchonly');
      const s = await ownStatus();
      const got = await rowsSince(since, s.height);
      // At most LISTSINCE_REWARDS reward rows, newest first: each costs up to three node reads.
      const all = await walletEntries(got.rows, since, got.top, LISTSINCE_REWARDS);
      // When the rows were cut at `top`, the next call goes on from there.
      const lastHeight = Math.max(0, got.cut ? Math.min(got.top, s.height + 1 - target) : s.height + 1 - target);
      const last = await node.block(String(lastHeight));
      const out: Record<string, OutValue> = { transactions: all.reverse().map((x) => x.e), lastblock: last ? last.id : s.tipId };
      // More reward rows than the limit: the oldest are left out, and lastblock does not page
      // back to them. The answer says so. The Go pool does not call listsinceblock.
      if (records.rewardsIn(own, since, got.top, LISTSINCE_REWARDS + 1).length > LISTSINCE_REWARDS) {
        out.rewardsCut = `Only the newest ${LISTSINCE_REWARDS} rewards of this range are listed, and lastblock does not page back to the older ones. Ask from a later block, or use gettransaction.`;
      }
      return out;
    },
  };

  async function call(req: JsonValue, gone: () => boolean): Promise<{ reply: string; code: number | null; paid?: string; mined?: string }> {
    let id: JsonValue = null;
    try {
      if (req === null || typeof req !== 'object' || Array.isArray(req) || req instanceof JsonNum) throw new RpcError(RPC_INVALID_REQUEST, 'Invalid Request object');
      const r = req as Record<string, JsonValue>;
      id = r.id ?? null;
      if (r.method === undefined) throw new RpcError(RPC_INVALID_REQUEST, 'Missing method');
      if (typeof r.method !== 'string') throw new RpcError(RPC_INVALID_REQUEST, 'Method must be a string');
      let p: JsonValue[];
      if (r.params === undefined || r.params === null) p = [];
      else if (Array.isArray(r.params)) p = r.params;
      else if (typeof r.params === 'object' && !(r.params instanceof JsonNum)) throw new RpcError(RPC_INVALID_PARAMETER, 'This bridge takes parameters as a list, not by name.');
      else throw new RpcError(RPC_INVALID_REQUEST, 'Params must be an array or object');
      const fn = Object.hasOwn(methods, r.method) ? methods[r.method] : undefined;
      if (!fn) throw new RpcError(RPC_METHOD_NOT_FOUND, 'Method not found');
      const result = await fn(p, gone);
      const paid = (r.method === 'sendtoaddress' || r.method === 'sendmany') && typeof result === 'string' ? result : undefined;
      // A solved block answered true. Its hash is one the cache held, so it is 64 hex digits.
      const mined = result === true && (r.method === 'submitauxblock' || r.method === 'getauxblock') ? String(p[0]).toLowerCase() : undefined;
      return { reply: writeJson({ result, error: null, id }), code: null, paid, mined };
    } catch (e) {
      let err: RpcError;
      if (e instanceof RpcError) err = e;
      else if (e instanceof NodeError) err = new RpcError(RPC_MISC_ERROR, `The LMEOW node answered: ${e.code}: ${e.message}`);
      else {
        log(`internal fault: ${(e as Error).stack ?? String(e)}`);
        err = new RpcError(RPC_MISC_ERROR, (e as Error).message ?? 'internal fault');
      }
      return { reply: writeJson({ result: null, error: { code: err.code, message: err.message }, id }), code: err.code };
    }
  }

  function plain(res: ServerResponse, status: number, text: string, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(Buffer.byteLength(text)), connection: 'close', ...headers });
    res.end(text);
  }

  function json(res: ServerResponse, status: number, text: string): void {
    const body = text + '\n';
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) });
    res.end(body);
  }

  function authorized(req: IncomingMessage): boolean {
    const h = req.headers.authorization;
    if (typeof h !== 'string' || !/^Basic [A-Za-z0-9+/=]+$/.test(h)) return false;
    const given = sha256(Buffer.from(h.slice(6), 'base64').toString('utf8'));
    return timingSafeEqual(given, login);
  }

  // A browser sends Origin with every POST and the sec-fetch headers below to 127.0.0.1. Node's own
  // fetch sends sec-fetch-mode as well, so that one header alone is not taken as a browser.
  function fromBrowser(req: IncomingMessage): boolean {
    const h = req.headers;
    return h.origin !== undefined || h.referer !== undefined || h['sec-fetch-site'] !== undefined || h['sec-fetch-dest'] !== undefined || h['sec-fetch-user'] !== undefined;
  }

  function readBody(req: IncomingMessage): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let over = false;
      req.on('data', (c: Buffer) => {
        if (over) return;
        size += c.length;
        if (size > maxBody) {
          over = true;
          chunks.length = 0;
          resolve(null);
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!over) resolve(Buffer.concat(chunks).toString('utf8'));
      });
      req.on('error', reject);
    });
  }

  // Marks solved blocks as told once the response that carries their true has finished, or writes
  // the line when it did not. The answer itself never waits for this.
  function watchBlockAnswer(req: IncomingMessage, res: ServerResponse, ids: string[], gone: () => boolean): void {
    if (ids.length === 0) return;
    let settled = false;
    const end = (delivered: boolean) => {
      if (settled) return;
      settled = true;
      for (const id of ids) blockAnswered(id, delivered);
    };
    if (gone() || res.destroyed || req.socket.destroyed) return end(false);
    res.once('finish', () => end(true));
    res.once('close', () => end(res.writableFinished));
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!allowFrom.has(req.socket.remoteAddress ?? '')) return plain(res, 403, 'Forbidden');
    let hungUp = false;
    res.on('close', () => {
      if (!res.writableFinished) hungUp = true;
    });
    const gone = () => hungUp;
    if (!allowedHosts.has(String(req.headers.host ?? '').toLowerCase())) return plain(res, 403, 'Forbidden');
    if (fromBrowser(req)) return plain(res, 403, 'Forbidden');
    if (req.method !== 'POST') return plain(res, 405, 'JSONRPC server handles only POST requests');
    if (req.url !== '/') return plain(res, 404, 'Not found');
    if (!authorized(req)) {
      await new Promise((r) => setTimeout(r, o.authDelayMs ?? AUTH_DELAY_MS));
      return plain(res, 401, '', { 'www-authenticate': 'Basic realm="jsonrpc"' });
    }
    const declared = req.headers['content-length'];
    if (declared !== undefined && !(Number(declared) <= maxBody)) return plain(res, 413, 'Request body too large');
    const text = await readBody(req);
    if (text === null) return plain(res, 413, 'Request body too large');
    // A whole request with a good login: the connection leaves the waiting pool.
    promote(req.socket);
    let body: JsonValue;
    try {
      body = parseJson(text);
    } catch (e) {
      if (!(e instanceof JsonSyntaxError)) throw e;
      return json(res, 500, writeJson({ result: null, error: { code: RPC_PARSE_ERROR, message: 'Parse error' }, id: null }));
    }
    if (Array.isArray(body)) {
      if (body.length > MAX_BATCH) {
        return json(res, 400, writeJson({ result: null, error: { code: RPC_INVALID_REQUEST, message: `At most ${MAX_BATCH} requests in one batch` }, id: null }));
      }
      const replies: string[] = [];
      const mined: string[] = [];
      for (const r of body) {
        // A payment inside a batch is refused before anything is signed: its answer could not
        // be tied to a delivery of its own.
        const m = r !== null && typeof r === 'object' && !Array.isArray(r) && !(r instanceof JsonNum) ? (r as Record<string, JsonValue>).method : undefined;
        if (m === 'sendtoaddress' || m === 'sendmany') {
          const rid = (r as Record<string, JsonValue>).id ?? null;
          replies.push(writeJson({ result: null, error: { code: RPC_INVALID_REQUEST, message: `${m} is not taken inside a batch. Send it as a call of its own.` }, id: rid }));
          continue;
        }
        const one = await call(r, gone);
        replies.push(one.reply);
        if (one.mined !== undefined) mined.push(one.mined);
      }
      watchBlockAnswer(req, res, mined, gone);
      return json(res, 200, `[${replies.join(',')}]`);
    }
    const { reply, code, paid, mined } = await call(body, gone);
    if (mined !== undefined) watchBlockAnswer(req, res, [mined], gone);
    // Dogecoin's JSONErrorReply: 400 for a bad request, 404 for an unknown method, else 500.
    const status = code === null ? 200 : code === RPC_INVALID_REQUEST ? 400 : code === RPC_METHOD_NOT_FOUND ? 404 : 500;
    if (paid === undefined) return json(res, status, reply);
    // A payment answer. The only proof that it did not reach the caller is a response that did
    // not finish: the connection closed first. Two turns of the event loop first, the second
    // after a poll of the sockets, so a hang up that reached the socket during the journal write
    // is seen before anything is written. A caller's FIN cannot be told from a half close at the
    // TCP level, and Node's HTTP server answers neither: on a FIN before the response it ends the
    // connection and the response closes unfinished (measured, see the round 8 report). So a
    // socket whose reading side ended counts as a response that will not finish. A half closing
    // caller is marked not delivered too: a loud line and no change to any payment, never a
    // silent miss. The mark goes in the journal, the payment is sent either way.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    if (hungUp || res.destroyed || req.socket.readableEnded) {
      wallet.notDelivered(paid);
      return;
    }
    let settled = false;
    res.once('finish', () => {
      settled = true;
      wallet.answered(paid);
    });
    res.once('close', () => {
      if (settled) return;
      settled = true;
      if (!res.writableFinished) wallet.notDelivered(paid);
      else wallet.answered(paid);
    });
    try {
      json(res, status, reply);
    } catch {
      res.destroy();
    }
  }

  const server = createServer((req, res) => {
    // Outside input never ends the process: every fault of a request ends that request only.
    handle(req, res).catch((e: unknown) => {
      log(`request fault: ${errorText(e)}`);
      try {
        if (!res.headersSent) plain(res, 500, 'Internal error');
        else res.destroy();
      } catch {
        res.destroy();
      }
    });
  });
  // A request the HTTP parser refuses (a NUL byte, a broken request line): closed, counted.
  server.on('clientError', (_e: Error, socket: Socket) => {
    strangers.count('RPC requests the HTTP parser refused');
    socket.destroy();
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = o.slots?.idleMs ?? RPC_IDLE_MS;

  // Connection slots. A refused address is closed before it is read. Every other connection
  // waits in a small pool until it has sent one whole request with a good login, so strangers
  // never take the places of the pool's logged in connections.
  const waitingMax = o.slots?.waitingMax ?? RPC_WAITING_MAX;
  const waitingMs = o.slots?.waitingMs ?? RPC_WAITING_MS;
  const loggedInMax = o.slots?.loggedInMax ?? RPC_LOGGED_IN_MAX;
  const waiting = new Map<Socket, NodeJS.Timeout>();
  const loggedIn = new Set<Socket>();
  const busy = new Map<Socket, number>();
  server.on('connection', (socket: Socket) => {
    if (!allowFrom.has(socket.remoteAddress ?? '')) {
      strangers.count('RPC connections refused by address');
      socket.destroy();
      return;
    }
    const t = setTimeout(() => {
      if (!waiting.delete(socket)) return;
      strangers.count('RPC connections closed for no whole request with a good login in time');
      socket.destroy();
    }, waitingMs);
    t.unref();
    waiting.set(socket, t);
    socket.on('close', () => {
      clearTimeout(waiting.get(socket));
      waiting.delete(socket);
      loggedIn.delete(socket);
      busy.delete(socket);
    });
    if (waiting.size > waitingMax) {
      const [old, ot] = waiting.entries().next().value!;
      clearTimeout(ot);
      waiting.delete(old);
      strangers.count('RPC connections closed to make room for a newer one');
      old.destroy();
    }
  });
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const sock = req.socket;
    busy.set(sock, (busy.get(sock) ?? 0) + 1);
    res.on('close', () => {
      const n = (busy.get(sock) ?? 1) - 1;
      if (n > 0) busy.set(sock, n);
      else busy.delete(sock);
    });
  });
  function promote(socket: Socket): void {
    const t = waiting.get(socket);
    if (t === undefined) return;
    clearTimeout(t);
    waiting.delete(socket);
    loggedIn.add(socket);
    // Over the cap the oldest idle connection goes. One with a call in flight is never cut, so a
    // payment that is being answered is never lost here.
    if (loggedIn.size <= loggedInMax) return;
    for (const old of loggedIn) {
      if (old === socket || busy.has(old)) continue;
      loggedIn.delete(old);
      old.destroy();
      return;
    }
  }

  let timer: NodeJS.Timeout | null = null;
  let poll: NodeJS.Timeout | null = null;
  let publisher: HashblockPublisher | null = null;
  let lastTip: string | null = null;
  let tipFault = false;
  let checking: Promise<void> | null = null;

  // Publishes each tip the node reports after the first one. Never throws.
  function checkTip(): Promise<void> {
    checking ??= (async () => {
      try {
        const s = await node.status();
        tipFault = false;
        // Rule A: the tip of another chain is no news for the pool.
        if (wallet.oursFrom(s) && s.tipId !== lastTip) {
          const first = lastTip === null;
          lastTip = s.tipId;
          if (!first) publisher?.publish(fromHex(s.tipId));
        }
      } catch (e) {
        if (!tipFault) log(`zmq: cannot read the node's tip: ${errorText(e)}`);
        tipFault = true;
      } finally {
        checking = null;
      }
    })();
    return checking;
  }

  async function startPublisher(): Promise<number | null> {
    if (!o.zmq) return null;
    publisher = new HashblockPublisher({ allowFrom, ...o.zmq, log, count: (w) => strangers.count(w) });
    const port = await publisher.start();
    await checkTip();
    poll = setInterval(() => void checkTip(), o.zmq.pollMs ?? 1000);
    poll.unref();
    return port;
  }

  // The node's event stream. The bridge reads nothing from it. It ends when the node stops, and a
  // node that starts again holds none of the templates handed out before. So while the stream is
  // down every hand out builds a new block, and when it opens again the cache is emptied and the
  // tip is announced once more, so the pool asks for new work.
  const stopWatch = new AbortController();
  let watching: Promise<void> = Promise.resolve();
  function watchNode(): Promise<void> {
    return new Promise<void>((firstTry) => {
      watching = (async () => {
        let before = false;
        while (!stopWatch.signal.aborted) {
          let open = false;
          await node.watch(() => {
            open = true;
            cache.clear();
            cache.trust(true);
            if (before) {
              log("the node's event stream is open again: blocks handed out earlier are forgotten");
              void announce();
            }
            before = true;
            firstTry();
          }, stopWatch.signal);
          cache.trust(false);
          // Only an end of an open stream says the node may have restarted. A stream that never
          // opened says nothing, and the blocks built meanwhile stay valid to submit.
          if (open) cache.clear();
          firstTry();
          if (open && !stopWatch.signal.aborted) log("the node's event stream ended: every block is built anew until it opens again");
          if (stopWatch.signal.aborted) return;
          await new Promise<void>((r) => {
            const t = setTimeout(r, o.watchRetryMs ?? 1000);
            stopWatch.signal.addEventListener('abort', () => {
              clearTimeout(t);
              r();
            });
          });
        }
      })();
    });
  }

  // Publishes the node's tip even when it did not change.
  async function announce(): Promise<void> {
    if (!publisher) return;
    try {
      const s = await node.status();
      if (!wallet.oursFrom(s)) return;
      lastTip = s.tipId;
      publisher.publish(fromHex(s.tipId));
    } catch (e) {
      log(`zmq: cannot read the node's tip: ${errorText(e)}`);
    }
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port ?? 0, o.bindHost ?? '127.0.0.1', async () => {
      server.off('error', reject);
      server.on('error', (e: Error) => log(`RPC server error: ${errorText(e)}`));
      let zmqPort: number | null;
      try {
        // A pruning node cannot say whether an old transfer exists, so the bridge could never
        // tell a paid transfer from a lost one.
        const first = await node.status();
        if (first.pruned !== false) throw new Error(PRUNED_NODE);
        // Rule A at start: network name and genesis id, the one check, with its WRONG NODE line.
        if (!wallet.oursFrom(first)) throw new Error(`The node is not a node of ${params.name}: it says network ${printable(String(first.network)).slice(0, 40)} and another genesis or name. Nothing was started.`);
        // Before anything of the journal is used: it must be this key's, on this network.
        await claimJournal({ params, address: own, records, node, status: first, newJournal: o.newJournal, nowS: nowS(), log });
        try {
          records.sweepBodies();
        } catch {
          // They are never read. The next start tries again.
        }
        node.reorgDepth = params.maxReorgDepth;
        await node.block(String(first.height));
        if (node.servesSettled === false) {
          log(`the node does not serve the settled field, so it is older than its round 6: confirmations above ${params.maxReorgDepth} are counted as settled, the launch day rule. Update the node.`);
        }
        zmqPort = await startPublisher();
      } catch (e) {
        server.close();
        strangers.stop();
        await publisher?.close();
        reject(e);
        return;
      }
      wallet.openAnswersAtStart();
      untoldAtStart();
      await settleHandovers().catch(() => undefined);
      await watchNode();
      const port = (server.address() as AddressInfo).port;
      allowedHosts = new Set(o.allowedHosts ?? ['127.0.0.1', 'localhost', '[::1]'].map((h) => `${h}:${port}`));
      const every = o.resendEveryMs ?? 15_000;
      if (every > 0) {
        const tick = () => {
          retryRewards();
          void settleHandovers().catch(() => undefined);
          wallet.resend().catch((e) => wallet.passFault(e));
        };
        tick();
        timer = setInterval(tick, every);
        timer.unref();
      }
      resolve({
        port,
        wallet,
        cache,
        zmqPort,
        publisher,
        checkTip,
        watched: () => waitingSince.size,
        close: async () => {
          if (timer) clearInterval(timer);
          if (poll) clearInterval(poll);
          stopWatch.abort();
          wallet.stop();
          await watching;
          strangers.stop();
          await publisher?.close();
          await new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          });
        },
      });
    });
  });
}
