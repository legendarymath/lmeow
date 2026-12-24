// The pool's own payout key and the payments it signs. This holds a hot key, so it follows the
// pool's payout code (src/pool): sign every transfer of a request, write them all to the journal
// in one step, answer, then send them to the node. After a crash the journal's bytes are sent
// again and nothing new is signed. One nonce can be spent once, so a resend never pays twice.
//
// The answer comes once the journal is written, before anything is sent. With the Go pool an
// error or a timeout makes it pay the whole list again, on the other chain too, while a queue of
// signed transfers costs nothing: the key still holds the coins until the node takes them. So
// the bridge answers an error only when it cannot keep the promise later.
import type { Bytes, Params, WalletKey } from '../core/index.ts';
import { ConsensusError, concat, decodeAddress, encodeAddress, fromHex, genesisId, maxSupply, serializeTx, sha3, signPayment, toHex, txId } from '../core/index.ts';
import { payoutFee, payoutKind } from '../pool/payout-tx.ts';
import type { PayoutKind } from '../pool/payout-tx.ts';
import { RPC_INVALID_ADDRESS_OR_KEY, RPC_INVALID_PARAMETER, RPC_TYPE_ERROR, RPC_WALLET_ERROR, RPC_WALLET_INSUFFICIENT_FUNDS, RpcError } from './errors.ts';
import { JsonNum } from './json.ts';
import type { JsonValue } from './json.ts';
import { NodeError, clearRefusal, codeText, errorText, unclear } from './node.ts';
import type { NodeClient, NodeStatus } from './node.ts';
import { BODY_CHUNK, journalError } from './records.ts';
import type { NewPayment, OpenRow, PaymentRow, Records, RequestRow } from './records.ts';
import { due, printable } from './quiet.ts';

// The most recipients a setting may allow, and the default. A longer list is refused before
// anything is read or signed.
// 10,000 is the largest list measured to work (docs/design/MERGED_MINING_WP5_ROUND6.md).
export const MAX_RECIPIENTS = 10_000;
export const DEFAULT_MAX_RECIPIENTS = 2000;
// The send pass yields to the event loop after this many transfers, so a pass over a long list of
// mined rows, one small journal write each, never holds a found block's submit.
export const PASS_YIELD = 20;
// What a send pass read of a block of the best chain is used this long, then read again.
export const BLOCK_FACT_MS = 5_000;
// A refused list is a must act line: for the Go pool it means every chain is paid again.
export const LIST_REFUSED_LINE_MS = 60_000;
// After a failed journal write the bridge takes no new payment until it is restarted.
export const JOURNAL_FAULT = 'The journal failed a write. This bridge takes no new payment until it is restarted and its disk is checked.';
export const JOURNAL_FAULT_LINE_MS = 60_000;
// Signing yields to the event loop after this many signatures, so a long list never stops the
// bridge for long: a found block's submit and the pool's health checks are answered meanwhile.
export const SIGN_YIELD = 20;
// A transfer the node took once and now refuses clearly: after this long the PAYMENTS BLOCKED line
// is written, and again this often while it lasts.
export const BLOCKED_LINE_MS = 10 * 60_000;
// Advice of the PAYMENTS BLOCKED line for the refusal codes it knows. Fixed texts only.
const BLOCKED_ADVICE: Record<string, string> = {
  'mempool-full': 'The node mempool is full. This clears by itself.',
  'insufficient-balance': 'The balance of the key is short on the node. Fund the key.',
  'low-fee': "The fee is below the node's minimum. Check the node's fee setting.",
};
// The waiting line is written at most this often.
export const WAITING_LINE_MS = 60_000;
// A pass that stops at the same transfer for STOPPED_AFTER_MS gives SEND QUEUE STOPPED, then at
// most once per NOT_TAKEN_LINE_MS. Must act lines of calls whose answer may be missing repeat at
// that rate too.
export const STOPPED_AFTER_MS = 600_000;
// Calls waiting for an acknowledgement that the hourly line names one by one.
export const ANSWER_LINES_NAMED = 20;
export const NOT_TAKEN_LINE_MS = 3600_000;
export const WRONG_NODE = "The node at the bridge's URL is not a node of this chain. Nothing was signed.";
export const PRUNING_NODE = 'The node prunes old blocks. The bridge needs a node that keeps every block. Nothing was signed.';
const OWN_KEPT = 15;
// After a journal write that reported an error: how often and how far apart the journal is read
// to tell whether the write landed, before the answer is given without knowing.
const LANDED_READS = 5;
const LANDED_STEP_MS = 200;
const DECIMALS = 8;
// Longer number text than this cannot be an amount, and is refused before any arithmetic.
const MAX_AMOUNT_CHARS = 64;

// Dogecoin's AmountFromValue: a JSON number or a string, read from its text. The value must be
// a whole number of paws. Trailing zeros after the eighth decimal are allowed, as in Dogecoin's
// ParseFixedPoint. A ninth decimal and more than every coin there can be are both -3
// "Invalid amount", as Dogecoin 1.14.9 answers them (ops/rehearsal/recorded/dogecoin/sendmany.json).
export function amountFromValue(params: Params, v: JsonValue): bigint {
  let text: string;
  if (v instanceof JsonNum) text = v.text;
  else if (typeof v === 'string') text = v.trim();
  else throw new RpcError(RPC_TYPE_ERROR, 'Amount is not a number or string');
  if (text.length > MAX_AMOUNT_CHARS) throw new RpcError(RPC_TYPE_ERROR, 'Invalid amount');
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m) throw new RpcError(RPC_TYPE_ERROR, 'Invalid amount');
  const negative = m[1] === '-';
  const digits = (m[2] + (m[3] ?? '')).replace(/^0+(?=\d)/, '');
  const exp = Number(m[4] ?? '0');
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > MAX_AMOUNT_CHARS) throw new RpcError(RPC_TYPE_ERROR, 'Invalid amount');
  // value = digits * 10^shift paws
  const shift = DECIMALS - (m[3] ?? '').length + exp;
  let paws: bigint;
  if (shift >= 0) {
    paws = BigInt(digits) * 10n ** BigInt(shift);
  } else {
    const cut = -shift;
    const kept = digits.length > cut ? digits.slice(0, digits.length - cut) : '0';
    const dropped = digits.length > cut ? digits.slice(digits.length - cut) : digits;
    if (/[1-9]/.test(dropped)) throw new RpcError(RPC_TYPE_ERROR, 'Invalid amount');
    paws = BigInt(kept);
  }
  if (negative && paws !== 0n) throw new RpcError(RPC_TYPE_ERROR, 'Amount out of range');
  if (paws > maxSupply(params)) throw new RpcError(RPC_TYPE_ERROR, 'Invalid amount');
  return paws;
}

// An address in a request, as the 32 byte hash.
export function recipient(params: Params, text: unknown): { address: string; hash: Bytes } {
  if (typeof text !== 'string') throw new RpcError(RPC_INVALID_ADDRESS_OR_KEY, 'Invalid LMEOW address');
  try {
    const hash = decodeAddress(params, text);
    return { address: encodeAddress(params, hash), hash };
  } catch (e) {
    if (e instanceof ConsensusError) throw new RpcError(RPC_INVALID_ADDRESS_OR_KEY, `Invalid LMEOW address: ${text}`);
    throw e;
  }
}

export interface Recipient {
  address: string;
  hash: Bytes;
  amount: bigint;
}

export interface PayResult {
  // The txid for one recipient, the batch id for several.
  id: string;
  txids: string[];
  // true when the node did not answer clearly for some transfers. They are in the journal and
  // are sent again until the node takes them.
  pending: boolean;
}

export interface WalletOptions {
  // Tries per transfer while the node does not answer clearly. Default 3.
  attempts?: number;
  retryMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  // Test hooks. sign replaces the signing function so a test can count signatures. afterJournal
  // runs once the journal is written and before anything is sent.
  sign?: typeof signPayment;
  afterJournal?: () => void;
  // false: payments are only sent when resend() is called, as after a crash right after the
  // answer. Default true.
  autoSend?: boolean;
  // Test hook: replaces the journal write, to model a disk that fails.
  journalWrite?: (write: () => void) => void;
  // While the node is behind the journal a payment is held this long, reading the node again
  // every holdStepMs, before it is refused. Real milliseconds. Defaults 20,000 and 1,000.
  holdMs?: number;
  holdStepMs?: number;
}

// The batch id of several transfers: sha3_256 over their txids in order.
export function batchId(txids: string[]): string {
  return toHex(sha3(concat(...txids.map((t) => fromHex(t)))));
}

export const CALLER_GONE = 'The caller hung up before the payment was written down. Nothing was signed.';
export const NODE_BEHIND = 'The node knows less than the journal of this bridge. Nothing was signed.';
export const NODE_BEHIND_LINE_MS = 60_000;
export const HOLE = 'A transfer of the journal failed or was released and left a nonce free below waiting transfers.';
export const OTHER_SPENDER = 'Another program spends from this key: the node holds transfers of it that this bridge did not sign.';

export class BridgeWallet {
  readonly params: Params;
  readonly address: string;
  private readonly key: WalletKey;
  private readonly records: Records;
  private readonly node: NodeClient;
  private readonly opts: WalletOptions;
  private chain: Promise<unknown> = Promise.resolve();
  // The send pass that runs now, if any.
  private passing: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  private lastWaitingLine = -Infinity;
  // Set once a journal write failed. New payment requests are refused from then on.
  private fault = false;
  private faultLineAt = -Infinity;
  private behindLineAt = -Infinity;
  private pruningLineAt = -Infinity;
  private wrongLineAt = -Infinity;
  private placeLineAt = -Infinity;
  private journalLineAt = -Infinity;
  // Transfers this process signed, the evidence of check 2b: the first of its first list and of
  // its last OWN_KEPT lists.
  private readonly own: string[] = [];
  // Requests answered with their id though nobody could tell whether the journal took them.
  private readonly unknownWrites = new Map<string, { method: string; count: number; total: bigint; first: string; lineAt: number }>();
  private passFaultAt = -Infinity;
  // Set while a payment call finds out whether its failed write landed. No send pass runs then.
  private judging: Promise<unknown> | null = null;
  private readFaultAt = -Infinity;
  // Open transfers at the last good read of the send pass.
  private promised: number | null = null;
  // When the line of each call whose answer may be missing was written last.
  private readonly answerLineAt = new Map<string, number>();
  // Calls whose mark the journal failed to take. Written again on every pass, and named by the
  // hourly line meanwhile. startRead: whether the answers open at the start have been read.
  private readonly unmarked = new Map<string, 'undelivered' | 'unsure'>();
  private startRead = true;
  private answerSummaryAt = -Infinity;
  // The head of the queue that the node took once and now refuses clearly.
  private blocked: { txid: string; since: number; lineAt: number | null } | null = null;
  // The transfer the send pass stops at, for SEND QUEUE STOPPED.
  private head: { txid: string; since: number; lineAt: number | null } | null = null;

  constructor(params: Params, key: WalletKey, records: Records, node: NodeClient, opts: WalletOptions = {}) {
    this.params = params;
    this.key = key;
    this.address = encodeAddress(params, key.address);
    this.records = records;
    this.node = node;
    this.opts = opts;
  }

  // A log that throws never changes what the bridge does or answers.
  private log(line: string): void {
    try {
      this.opts.log?.(line);
    } catch {
      // The line is lost. The work goes on.
    }
  }

  // In the fault state: the JOURNAL FAULT line, at most once a minute.
  private faultLine(): void {
    if (!this.fault) return;
    const now = this.opts.now?.() ?? Date.now();
    if (!due(now, this.faultLineAt, JOURNAL_FAULT_LINE_MS)) return;
    this.faultLineAt = now;
    this.log('JOURNAL FAULT: a read or a write of the journal failed. New payment requests are refused until the bridge is restarted. The transfers already in the journal are still sent. Check the disk before the restart.');
  }

  // Rule A. True only when GET /status answers this chain's network name and genesis id. false
  // on a mismatch, with the WRONG NODE line. null when the status cannot be read: unknown, which
  // changes nothing either.
  async ours(): Promise<boolean | null> {
    let s: NodeStatus;
    try {
      s = await this.node.status();
    } catch {
      return null;
    }
    return this.oursFrom(s);
  }

  oursFrom(s: NodeStatus): boolean {
    const want = toHex(genesisId(this.params));
    if (s.network === this.params.name && s.genesisId === want) return true;
    const now = this.nowMs();
    if (due(now, this.wrongLineAt, NOT_TAKEN_LINE_MS)) {
      this.wrongLineAt = now;
      this.log(
        `WRONG NODE: the node at the bridge's URL says network ${printable(String(s.network)).slice(0, 40)} and genesis ${printable(String(s.genesisId)).slice(0, 64)}, and this bridge expects network ${this.params.name} and genesis ${want}. Nothing is signed, sent or changed in the journal while it lasts. Point the bridge at its own node.`,
      );
    }
    return false;
  }

  // A journal read or write failed in the send pass: the same fault state as a failed write, with a must
  // act line at once and hourly. The pass is still tried on every tick.
  private readFault(): void {
    this.fault = true;
    const now = this.nowMs();
    if (!due(now, this.readFaultAt, NOT_TAKEN_LINE_MS)) return;
    this.readFaultAt = now;
    this.log(
      `SEND QUEUE STOPPED: the journal cannot be read or written, so the send pass cannot go on. ${this.promised === null ? 'How many transfers the pool was told are paid is not known' : `The pool was told ${this.promised} transfers are paid that are not done yet, at the last good read`}. New payment requests are refused until the bridge is restarted. Check the disk.`,
    );
  }

  // A journal write failed outside a payment (a reward row): the same fault state.
  journalFault(): void {
    this.fault = true;
    this.faultLine();
  }

  get faulted(): boolean {
    return this.fault;
  }

  private now(): number {
    return Math.floor((this.opts.now?.() ?? Date.now()) / 1000);
  }

  // Payment requests run one at a time, so two requests never read the same nonce. The sender is
  // not on this chain.
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  // The node's balance for this key less every journal transfer that may still be applied.
  async balance(): Promise<bigint> {
    const acct = await this.node.account(this.address);
    let spendable = BigInt(acct.balance);
    for (const p of this.records.open()) if (holds(p, acct.nonce)) spendable -= BigInt(p.amount) + BigInt(p.fee);
    return spendable;
  }

  // gone: true once the caller has hung up. Nothing is signed for a caller that is gone, and
  // nothing signed for it is written to the journal.
  pay(method: 'sendtoaddress' | 'sendmany', to: Recipient[], gone: () => boolean = () => false): Promise<PayResult> {
    if (this.fault) {
      this.faultLine();
      return Promise.reject(new RpcError(RPC_WALLET_ERROR, JOURNAL_FAULT));
    }
    return this.serial(() => this.payNow(method, to, gone));
  }

  // Where the answer to a payment call stands. The bridge never guesses that a list is a retry:
  // every list is paid as asked, and these marks only tell the operator.
  answered(id: string): void {
    try {
      this.records.setAnswer(id, 'answered');
    } catch {
      // The mark stays open, and the next start says the answer may not have gone out.
      this.journalFault();
    }
  }

  // The response did not finish: the connection closed first.
  notDelivered(id: string): void {
    try {
      this.records.setAnswer(id, 'undelivered');
    } catch {
      this.unmarked.set(id, 'undelivered');
      this.journalFault();
    }
    this.answerLine(id, 'undelivered');
  }

  // At a start: calls whose answer was still open when the bridge stopped.
  openAnswersAtStart(): void {
    let ids: string[];
    try {
      ids = this.records.openAnswers();
      this.startRead = true;
    } catch {
      // Unknown is not none. In the fault state no new call comes in, so the open answers stay
      // the ones of the start, and every pass reads them again.
      this.startRead = false;
      this.journalFault();
      return;
    }
    for (const id of ids) {
      this.unmarked.set(id, 'unsure');
      this.answerLine(id, 'unsure');
    }
    this.markAnswers();
  }

  // Writes the marks the journal has not taken yet.
  private markAnswers(): void {
    for (const [id, state] of [...this.unmarked]) {
      try {
        this.records.setAnswer(id, state);
      } catch {
        this.journalFault();
        return;
      }
      this.unmarked.delete(id);
    }
  }

  private answerLine(id: string, state: 'undelivered' | 'unsure'): void {
    let rows: OpenRow[] = [];
    try {
      rows = this.records.requestPayments(id);
    } catch {
      // Named by its id only.
    }
    const total = rows.reduce((a, p) => a + BigInt(p.amount), 0n);
    const ids = rows.slice(0, 20).map((p) => p.txid).join(', ') + (rows.length > 20 ? ', and more' : '');
    const head =
      state === 'undelivered'
        ? `ANSWER NOT DELIVERED: the answer to payment ${id} never reached the pool: the connection closed before it finished.`
        : `ANSWER MAY NOT HAVE GONE OUT: the bridge stopped between writing payment ${id} and finishing its answer.`;
    this.log(
      `${head} ${rows.length} addresses, ${coin(total)} LMEOW in all, transfers ${ids}. They are sent as usual. The pool will most likely pay this list again in its next round: lower these balances in the pool's books before then, or accept a double payment. The answers command shows the list and acknowledges it.`,
    );
    this.answerLineAt.set(id, this.nowMs());
  }

  // Hourly for every such call until the operator acknowledges it. The newest
  // ANSWER_LINES_NAMED are named one by one, newest first, and one summary line counts the rest
  // with their total and their oldest and newest time. So at most ANSWER_LINES_NAMED + 1 lines an
  // hour come from here, besides the one line when a call happens.
  private answersLine(): void {
    if (!this.startRead) this.openAnswersAtStart();
    this.markAnswers();
    this.settleUnknownWrites();
    let rows: RequestRow[];
    try {
      rows = this.records.answersToAct();
    } catch {
      // Still loud from memory for the calls whose mark is missing. The pass reports the fault.
      rows = [];
    }
    const ids = new Set(rows.map((q) => q.id));
    for (const [id, state] of this.unmarked) {
      const at = this.answerLineAt.get(id);
      if (!ids.has(id) && (at === undefined || due(this.nowMs(), at, NOT_TAKEN_LINE_MS))) this.answerLine(id, state);
      ids.add(id);
    }
    for (const k of [...this.answerLineAt.keys()]) if (!ids.has(k)) this.answerLineAt.delete(k);
    const now = this.nowMs();
    const named = rows.slice(-ANSWER_LINES_NAMED).reverse();
    for (const q of named) {
      const at = this.answerLineAt.get(q.id);
      if (at !== undefined && !due(now, at, NOT_TAKEN_LINE_MS)) continue;
      this.answerLine(q.id, q.answer === 'unsure' ? 'unsure' : 'undelivered');
    }
    const rest = rows.slice(0, Math.max(0, rows.length - ANSWER_LINES_NAMED));
    if (rest.length === 0 || !due(now, this.answerSummaryAt, NOT_TAKEN_LINE_MS)) return;
    this.answerSummaryAt = now;
    let total = 0n;
    try {
      for (const q of rest) for (const p of this.records.requestPayments(q.id)) total += BigInt(p.amount);
    } catch {
      // The total stays a lower bound.
    }
    const when = (t: number) => new Date(t * 1000).toISOString();
    this.log(
      `ANSWER NOT DELIVERED: ${rest.length} more payment calls wait for an acknowledgement besides the ${named.length} named, ${coin(total)} LMEOW in all, from ${when(rest[0].created)} to ${when(rest[rest.length - 1].created)}. The pool will most likely pay them again. The answers command lists every one.`,
    );
  }


  // Sends every open transfer once more, oldest nonce first, after any send pass that runs now.
  // Never signs. True when no transfer is left waiting for the node.
  async resend(): Promise<boolean> {
    while (this.passing) await this.passing;
    return this.startPass();
  }

  // Resolves once no send pass runs and none is due.
  async idle(): Promise<void> {
    while (this.passing) await this.passing;
  }

  // Starts a send pass, or asks the running one for one more round.
  private kick(): void {
    if (this.stopped) return;
    if (this.passing) this.again = true;
    else void this.startPass().catch((e: unknown) => this.passFault(e));
  }

  // A send pass ended in a fault nobody expected. Loud at once, then hourly while it lasts.
  passFault(e: unknown): void {
    const now = this.nowMs();
    if (!due(now, this.passFaultAt, NOT_TAKEN_LINE_MS)) return;
    this.passFaultAt = now;
    this.log(`SEND QUEUE STOPPED: the send pass ended in a fault of the bridge: ${errorText(e)}. It is tried again every round. Payments the pool was told are paid may wait. If this line comes again, restart the bridge and report it.`);
  }

  // The bridge is closing: no new send pass starts and a running one ends at its next step.
  stop(): void {
    this.stopped = true;
  }

  private startPass(): Promise<boolean> {
    const run = (async () => {
      let ok: boolean;
      do {
        this.again = false;
        ok = await this.pass();
      } while (this.again && ok);
      return ok;
    })();
    const done = run.then(() => undefined, () => undefined);
    this.passing = done;
    void done.then(() => {
      if (this.passing === done) this.passing = null;
    });
    return run;
  }

  // The bridge never believes a node that knows less than its journal. A node that says it is
  // syncing (the syncing field of /status), or that shows this key at a nonce below the next one
  // after every transfer the chain applied, is behind: nothing is signed and nothing journaled.
  // A refusal makes the Go pool pay its other chains again, so the call is held first.
  private async heldUntilCaughtUp(method: string, gone: () => boolean): Promise<[NodeStatus, Awaited<ReturnType<NodeClient['account']>>]> {
    const end = Date.now() + (this.opts.holdMs ?? 20_000);
    for (;;) {
      const [status, acct] = await Promise.all([this.node.status(), this.node.account(this.address)]);
      if (status.pruned !== false) this.pruningNode(method);
      const mine = this.oursFrom(status);
      const applied = this.records.usedNonce();
      const need = applied === null ? 0 : applied + 1;
      if (mine && status.syncing !== true && acct.nonce >= need) return [status, acct];
      if (Date.now() >= end || gone() || this.stopped) {
        if (!mine) throw new RpcError(RPC_WALLET_ERROR, WRONG_NODE);
        this.notBehind(method, status, acct.nonce, applied, need);
      }
      await new Promise((r) => setTimeout(r, this.opts.holdStepMs ?? 1000));
    }
  }

  // A node that says it prunes (or does not say) cannot be read for old transfers.
  private pruningNode(method: string): never {
    const now = this.nowMs();
    if (due(now, this.pruningLineAt, NODE_BEHIND_LINE_MS)) {
      this.pruningLineAt = now;
      this.log(`PRUNING NODE: ${method} refused. The node's GET /status says pruned is not false, and a pruning node cannot show whether an old transfer of this key is in the chain. Nothing was signed. Point the bridge at a node that keeps every block.`);
    }
    throw new RpcError(RPC_WALLET_ERROR, PRUNING_NODE);
  }

  private notBehind(method: string, status: NodeStatus, nonce: number, applied: number | null, need: number): never {
    const now = this.nowMs();
    if (due(now, this.behindLineAt, NODE_BEHIND_LINE_MS)) {
      this.behindLineAt = now;
      this.log(
        `NODE BEHIND THE JOURNAL: ${method} refused after a hold of ${Math.round((this.opts.holdMs ?? 20_000) / 1000)} s. The node ${status.syncing === true ? 'says it is syncing and ' : ''}shows this key at nonce ${nonce}, and the journal holds transfers the chain applied up to nonce ${applied ?? 'none'}, so the next nonce is ${need}. Nothing was signed. Let the node catch up, or point the bridge at a node that has.`,
      );
    }
    throw new RpcError(RPC_WALLET_ERROR, NODE_BEHIND);
  }

  private async payNow(method: string, to: Recipient[], gone: () => boolean): Promise<PayResult> {
    if (to.length === 0) throw new RpcError(RPC_INVALID_PARAMETER, 'No recipients');
    if (this.fault) throw new RpcError(RPC_WALLET_ERROR, JOURNAL_FAULT);
    if (gone()) throw new RpcError(RPC_WALLET_ERROR, CALLER_GONE);
    const [status, acct] = await this.heldUntilCaughtUp(method, gone);
    const height = status.height + 1;
    // Transfers of the journal that may still be applied: their nonce is not used yet.
    const rowsOpen = this.records.open();
    const open = rowsOpen.filter((p) => p.nonce >= acct.nonce);
    // The next nonce goes above every one of them, sent or not.
    const nonce = open.reduce((m, p) => Math.max(m, p.nonce + 1), acct.nonce);
    // Check 1, true while transfers wait: every nonce from the account's nonce up to `nonce` is
    // held by an open transfer of the journal. A failed transfer above the account's nonce leaves
    // a hole the chain cannot pass, and signing above it would add transfers that never apply.
    const held = new Set(open.map((p) => p.nonce));
    for (let n = acct.nonce; n < nonce; n++) {
      if (!held.has(n)) {
        this.log(`${method}: ${HOLE} Nonce ${n} is free and transfers above it wait. Nothing was signed.`);
        throw new RpcError(RPC_WALLET_ERROR, `${HOLE} Nothing was signed.`);
      }
    }
    // Check 2, true while transfers wait: the node holds no transfer of the key above what the
    // journal signed, so its next nonce is at most `nonce`. Our own waiting transfers lie below.
    if (acct.pendingNonce > nonce) {
      this.log(`${method}: ${OTHER_SPENDER} The node's next nonce is ${acct.pendingNonce}, the journal explains ${nonce}. Nothing was signed.`);
      throw new RpcError(RPC_WALLET_ERROR, `${OTHER_SPENDER} Nothing was signed.`);
    }
    // Check 2b, at every payment: the chain applied no transfer of the key
    // above what the journal explains. One it does not know was made by another program, or by a
    // bridge whose newer journal this one is an older copy of, and that journal may hold payments
    // still owed at the nonces used next. The start asked the same, perhaps of a node that was
    // behind without saying so, and so may every payment since: a match proves nothing for later.
    // The one way past a mismatch is a transfer this process signed that the node's chain holds
    // now. A newer journal used that nonce for another transfer, so on its chain ours is never
    // applied. What lies above is then another program's, and is paid above, as before.
    const explained = this.records.explainedNonce();
    if (acct.nonce > explained && !(await this.ownApplied())) {
      const at = this.nowMs();
      if (due(at, this.journalLineAt, NODE_BEHIND_LINE_MS)) {
        this.journalLineAt = at;
        this.log(`WRONG JOURNAL: ${method} refused. The chain has applied transfers of this key up to nonce ${acct.nonce - 1}, and the journal knows none from nonce ${explained} on. Another program spent from this key, or the journal is an older copy. Nothing was signed. Stop the bridge and see "Whose journal it is" in the README.`);
      }
      throw new RpcError(RPC_WALLET_ERROR, `${OTHER_SPENDER} Nothing was signed.`);
    }
    // Check 3: the balance covers every open transfer, every watched one, and this request.
    let spendable = BigInt(acct.balance);
    for (const p of rowsOpen) if (holds(p, acct.nonce)) spendable -= BigInt(p.amount) + BigInt(p.fee);
    // A type 2 transfer needs the key stored on chain, or a type 0 of ours waiting before it.
    let kind: PayoutKind = payoutKind(this.params, height, acct.keyKnown || open.some((p) => p.type === 0));
    const plan: { r: Recipient; kind: PayoutKind; fee: bigint }[] = [];
    let total = 0n;
    for (const r of to) {
      const fee = payoutFee(this.params, this.key, kind);
      plan.push({ r, kind, fee });
      total += r.amount + fee;
      if (kind === 0) kind = 2;
    }
    if (total > spendable) {
      const have = spendable < 0n ? 0n : spendable;
      this.log(`${method}: needs ${coin(total)} LMEOW with fees and the key holds ${coin(have)}`);
      throw new RpcError(RPC_WALLET_INSUFFICIENT_FUNDS, 'Account has insufficient funds');
    }

    const sign = this.opts.sign ?? signPayment;
    // Signing yields every SIGN_YIELD signatures. That is safe because every await here lies
    // before the second account read: checks 1 and 2 are made again after it, with no await
    // between them and the journal write, and the caller's hang up is checked again too. The
    // sender may send or fail transfers during a yield. Sending keeps a row open, and a failure
    // is caught by the second check 1. Check 3 only gets easier: the sender never adds open rows.
    const rows: NewPayment[] = [];
    for (let position = 0; position < plan.length; position++) {
      if (position > 0 && position % SIGN_YIELD === 0) await new Promise<void>((r) => setImmediate(r));
      const p = plan[position];
      const tx = sign(this.params, this.key, { height, keyKnown: p.kind === 2 }, { nonce: nonce + position, to: p.r.hash, amount: p.r.amount, fee: p.fee });
      if (tx.type !== p.kind) throw new RpcError(RPC_WALLET_ERROR, `A type ${p.kind} transfer was planned and a type ${tx.type} was signed. Nothing was sent.`);
      rows.push({
        position,
        address: p.r.address,
        amount: p.r.amount.toString(),
        fee: p.fee.toString(),
        nonce: nonce + position,
        type: tx.type,
        txid: toHex(txId(tx)),
        hex: toHex(serializeTx(tx, true)),
      });
    }
    // The signed bytes of a long list are most of its journal write, so they go to disk ahead of
    // it, in parts, with other calls answered in between. Nothing reads them until the one write
    // below names their transfers. A list that is dropped takes them out again, and the next start
    // removes what a kill left.
    const ahead = rows.length > BODY_CHUNK;
    if (ahead) await this.writeAhead(rows);
    try {
      return await this.commit(method, rows, nonce, ahead, gone);
    } catch (e) {
      if (ahead) await this.dropAhead(rows);
      throw e;
    }
  }

  // Whether the node's chain holds a transfer this process signed. A read that fails throws, and
  // the payment is refused with nothing signed.
  private async ownApplied(): Promise<boolean> {
    for (const txid of this.own) {
      const t = await this.node.tx(txid);
      if (t && t.height !== null) return true;
    }
    return false;
  }

  private async writeAhead(rows: NewPayment[]): Promise<void> {
    for (let i = 0; i < rows.length; i += BODY_CHUNK) {
      try {
        this.records.addBodies(rows.slice(i, i + BODY_CHUNK));
      } catch {
        this.journalFault();
        await this.dropAhead(rows.slice(0, i));
        throw new RpcError(RPC_WALLET_ERROR, `${JOURNAL_FAULT} Nothing of this request was written down.`);
      }
      await new Promise<void>((r) => setImmediate(r));
    }
  }

  private async dropAhead(rows: NewPayment[]): Promise<void> {
    for (let i = 0; i < rows.length; i += BODY_CHUNK) {
      try {
        this.records.dropBodies(rows.slice(i, i + BODY_CHUNK).map((r) => r.txid));
      } catch {
        // The next start removes them.
        return;
      }
      await new Promise<void>((r) => setImmediate(r));
    }
  }

  // The last checks and the one journal write of a signed list.
  private async commit(method: string, rows: NewPayment[], nonce: number, ahead: boolean, gone: () => boolean): Promise<PayResult> {
    // Signing a long list takes a while. If the caller hung up meanwhile, or another spender's
    // transfer reached the node, the signatures are dropped here, before the journal. Check 2
    // again. The sender may have sent our own transfers meanwhile, but each of them lies below
    // `nonce`, so they raise the node's next nonce at most to `nonce`.
    if (gone()) throw new RpcError(RPC_WALLET_ERROR, CALLER_GONE);
    const again = await this.node.account(this.address);
    if (again.pendingNonce > nonce) {
      this.log(`${method}: ${OTHER_SPENDER} The node's next nonce moved to ${again.pendingNonce} while the bridge signed, above the ${nonce} the journal explains. The signatures were dropped.`);
      throw new RpcError(RPC_WALLET_ERROR, `${OTHER_SPENDER} Nothing was sent or written down.`);
    }
    if (gone()) throw new RpcError(RPC_WALLET_ERROR, CALLER_GONE);
    // Check 1 again, with no await between it and the journal write: the sender may have failed
    // a transfer meanwhile. The new rows must still sit right above every open transfer.
    const now = this.records.open().filter((p) => p.nonce >= again.nonce);
    const top = now.reduce((m, p) => Math.max(m, p.nonce + 1), again.nonce);
    const still = new Set(now.map((p) => p.nonce));
    let whole = top === nonce;
    for (let n = again.nonce; whole && n < nonce; n++) whole = still.has(n);
    if (!whole) {
      this.log(`${method}: ${HOLE} A transfer below nonce ${nonce} ended while the bridge signed. The signatures were dropped.`);
      throw new RpcError(RPC_WALLET_ERROR, `${HOLE} Nothing was sent or written down.`);
    }
    const txids = rows.map((r) => r.txid);
    const id = rows.length === 1 ? txids[0] : batchId(txids);
    // After this write nothing turns into an error answer once the rows are in the journal.
    try {
      const write = () => this.records.addRequest(id, method, this.now(), rows, ahead);
      if (this.opts.journalWrite) this.opts.journalWrite(write);
      else write();
    } catch {
      // A disk that failed one write is not trusted with the next.
      this.fault = true;
      this.faultLine();
      // The commit reached the file and then reported an error: the rows are there and will be
      // sent, so the answer is the id. The journal can be read and has nothing: the error. It
      // cannot be read: unknown is never a no, since the rows may be sent. The answer is the id,
      // and a line says so at once.
      const judge = this.didLand(id);
      this.judging = judge;
      const landed = await judge;
      this.judging = null;
      if (landed === null) {
        const total = rows.reduce((a, p) => a + BigInt(p.amount), 0n);
        this.unknownWrites.set(id, { method, count: rows.length, total, first: txids[0], lineAt: -Infinity });
        this.unknownWriteLine(id);
      }
      if (landed === false) throw new RpcError(RPC_WALLET_ERROR, `${JOURNAL_FAULT} Nothing of this request was written down.`);
    }
    try {
      this.log(`${method} ${id}: ${rows.length} transfers signed and saved, nonces ${rows[0].nonce} to ${rows[rows.length - 1].nonce}`);
      this.opts.afterJournal?.();
    } catch {
      // A hook or a log that throws never changes the answer.
    }
    this.own.push(txids[0]);
    if (this.own.length > OWN_KEPT + 1) this.own.splice(1, 1);
    // From here the answer is the id. Nothing of this request has been sent. The sender sends it
    // after the answer, in nonce order, behind every transfer that waits already.
    if (this.opts.autoSend !== false) setImmediate(() => this.kick());
    return { id, txids, pending: true };
  }

  // Whether a write that reported an error reached the journal, or null when it cannot be read.
  private async didLand(id: string): Promise<boolean | null> {
    for (let n = 1; ; n++) {
      try {
        return this.records.landed(id);
      } catch {
        if (n >= LANDED_READS) return null;
      }
      await new Promise((r) => setTimeout(r, LANDED_STEP_MS));
    }
  }

  private unknownWriteLine(id: string): void {
    const w = this.unknownWrites.get(id);
    const now = this.nowMs();
    if (!w || !due(now, w.lineAt, NOT_TAKEN_LINE_MS)) return;
    w.lineAt = now;
    this.log(
      `PAYMENT WRITE UNKNOWN: the disk failed while ${w.method} ${id} was written down (${w.count} transfers, ${coin(w.total)} LMEOW in all), and the journal cannot be read or written to tell whether it holds them. The pool was told they are paid. Do not pay them again yet. Check the disk and restart the bridge. Then ask the bridge for the first transfer: gettransaction ${w.first}. If it is known, the whole list is in the journal and is sent, and nothing is left to do. If it is not known, none of the list was paid: put the amounts back into the balances in the pool's books.`,
    );
  }

  // On every pass: a request nobody could tell about is looked up again.
  private settleUnknownWrites(): void {
    for (const [id, w] of [...this.unknownWrites]) {
      let landed: boolean;
      try {
        landed = this.records.landed(id);
      } catch {
        this.unknownWriteLine(id);
        continue;
      }
      this.unknownWrites.delete(id);
      if (landed) this.log(`${w.method} ${id} is in the journal after all, and its ${w.count} transfers are sent as usual. Nothing is left to do about it.`);
      else {
        this.log(
          `PAYMENT NEVER MADE: ${w.method} ${id}, ${w.count} transfers, ${coin(w.total)} LMEOW in all, first transfer ${w.first}. The pool was told they are paid, and the journal can be read again and does not hold them, so none was sent and none will be. Put the amounts back into the balances in the pool's books.`,
        );
      }
    }
  }

  private facts(): Facts {
    // The era switch counts as settled only on the node's own settled answer for the block at
    // the switch height, from this chain's node, not syncing. Never on a count of blocks.
    const bestBlock = async (h: number): Promise<BestBlock | null> => {
      const at = await this.node.block(String(h));
      // Rule A: asked after the read, so what the pass takes from this block is this chain's.
      if (!at || at.pruned || !at.onBestChain || !Array.isArray(at.txIds) || (await this.ours()) !== true) return null;
      return { id: at.id, height: h, settled: at.settled === true, txIds: new Set(at.txIds), readAt: performance.now() };
    };
    return new Facts(this.params, bestBlock, async () => (await this.node.account(this.address)).nonce, async (h) => {
      const s = await this.node.status();
      if (!this.oursFrom(s) || s.syncing !== false || s.pruned !== false) return false;
      return (await this.node.block(String(h)))?.settled === true;
    });
  }

  // A transfer seen in a block that the node no longer knows, or holds in its waiting list again.
  // The only place the mark is cleared. The mark that it was applied is
  // taken back only on proof of the place: the node answers for this network and genesis, is not
  // syncing, its tip is at or above the height the transfer was mined at, and its best chain holds
  // a different block there (the read standing() makes). A row whose block id could not be read
  // when it was marked has its height only: there the proof is that the unpruned best chain block
  // at that height lists its transactions and the transfer is not among them. A node that is
  // behind, also one that does not say so, has no block there. Anything less, or any error,
  // leaves the mark and the hold. Done rows are never touched here. A nonce above it is the
  // other transfer case of lost().
  private async leftTheChain(p: PaymentRow, facts: Facts, how: 'gone' | 'waiting'): Promise<void> {
    try {
      const s = await this.node.status();
      if (!this.oursFrom(s) || s.syncing !== false) return;
      // Without a height nothing proves the block left: a row of a round 7 journal.
      if (p.mined_height === null) return this.noPlace(p, how);
      // A node below that height has no block there: it is behind, not proof.
      if (s.height < p.mined_height) return;
      if ((await facts.nonce()) > p.nonce) return;
      const at = await this.node.block(String(p.mined_height));
      if (!at || at.pruned || !at.onBestChain) return;
      if (p.mined_block === null) {
        if (!Array.isArray(at.txIds) || at.txIds.includes(p.txid)) return this.noPlace(p, how);
      } else if (at.id === p.mined_block) return;
      this.records.setMined(p.txid, false);
      const was = p.mined_block === null ? `was in a block at height ${p.mined_height} whose id the journal never got` : `was in block ${p.mined_block} at height ${p.mined_height}`;
      this.log(
        how === 'gone'
          ? `PAYOUT LEFT THE CHAIN: transfer ${p.txid} at nonce ${p.nonce} ${was}, and the node's best chain holds block ${at.id} there now and no longer holds the transfer. It is sent again with the same bytes.`
          : `PAYOUT LEFT THE CHAIN: transfer ${p.txid} at nonce ${p.nonce} ${was}, and the node's best chain holds block ${at.id} there now and holds the transfer in its waiting list again. Nothing is sent or signed again.`,
      );
    } catch (e) {
      if (journalError(e)) throw e;
      // No proof: the mark stays.
    }
  }

  // A row marked as applied that the bridge cannot prove left the chain, while the node shows it
  // in no block. Its mark holds every payment (NODE BEHIND THE JOURNAL), so one must act line
  // names it, at most once an hour for all such rows together.
  private noPlace(p: PaymentRow, how: 'gone' | 'waiting'): void {
    const now = this.nowMs();
    if (!due(now, this.placeLineAt, NOT_TAKEN_LINE_MS)) return;
    this.placeLineAt = now;
    this.log(
      `PAYOUT MARK WITHOUT PLACE: transfer ${p.txid} at nonce ${p.nonce} (${coin(BigInt(p.amount))} LMEOW to ${p.address}) is marked in the journal as applied by the chain, and the node shows it in no block now: it ${how === 'gone' ? 'does not know it, and the same bytes are sent again' : 'holds it in its waiting list'}. The journal has no block ${p.mined_height === null ? 'and no height' : `id for height ${p.mined_height}`} that would prove it left the chain, so the mark stays and payments are refused with NODE BEHIND THE JOURNAL. It ends when a block holds the transfer again${p.mined_height === null ? '' : ', or the node shows a block at that height without it'}. See "When the send queue stops" in the README.`,
    );
  }


  // After a clear refusal: true when the transfer can never be applied, by the two rules of the
  // pool's own payout code. It is then marked failed with one line the operator must act on.
  // Rule B, the pool's rule (judgeGone in src/pool/pool.ts): failed only on proof. A row whose
  // nonce another transaction used is failed only when the node is this chain's, keeps every
  // transaction, is not syncing, the nonce was already used at a tip that was noted on the row,
  // and the node now calls that very block settled. Until then the row stays open with its amount
  // held, and one line says it is watched. A reorg that gives the nonce back finds the row open,
  // and its same bytes are sent again.
  private async lost(row: PaymentRow, out: { code: string }, facts: Facts): Promise<boolean> {
    // The row as the journal holds it now: an earlier call of this pass may have noted it.
    const p = this.records.payment(row.txid) ?? row;
    let why: string | undefined;
    // Rule A: a row is changed only on facts of this chain's node.
    let s: NodeStatus;
    try {
      s = await this.node.status();
    } catch {
      return false;
    }
    if (!this.oursFrom(s)) return false;
    if ((await facts.nonce()) > p.nonce) {
      if (s.pruned !== false || s.syncing !== false) return false;
      if (p.gone_height === null || p.gone_block === null) {
        this.records.setGoneAt(p.txid, s.height, s.tipId);
        this.log(
          `PAYMENT WATCHED: transfer ${p.txid} at nonce ${p.nonce} (${coin(BigInt(p.amount))} LMEOW to ${p.address}) is not in the node, and the node shows that nonce used by another transaction at block ${s.tipId}, height ${s.height}. The row stays open with its amount held until the node calls that block settled. A reorg that gives the nonce back sends it again.`,
        );
        return false;
      }
      const at = await this.node.block(String(p.gone_height));
      if (!at || at.pruned || !at.onBestChain) return false;
      // The noted block left the best chain: note the tip again, never fail on the old note.
      if (at.id !== p.gone_block) {
        this.records.setGoneAt(p.txid, s.height, s.tipId);
        return false;
      }
      if (at.settled !== true) return false;
      why = `its nonce ${p.nonce} was used by another transaction, in the chain up to block ${p.gone_block} at height ${p.gone_height}, which the node calls settled`;
    } else {
      // The nonce is free again. An old note is left: it says that the nonce was used in the chain
      // up to that block, which stays true of that block. The row is failed on it only while that
      // block is again on the best chain at its height, and then the nonce is used. A sent outcome
      // clears it.
      if (out.code === 'wrong-era' && (await facts.eraSettled())) {
        // Its nonce was never used for good, so no note may say so once the row has failed.
        if (p.gone_height !== null) this.records.setGoneAt(p.txid, null, null);
        why = 'it was signed for the other key era and the node calls the switch block settled';
      }
    }
    if (why === undefined) return false;
    this.records.setStatus(p.txid, 'failed');
    this.log(
      `PAYMENT NEVER MADE: ${coin(BigInt(p.amount))} LMEOW to ${p.address} (transfer ${p.txid}, request ${p.request}). ` +
        `The pool was told it is paid and the chain will never apply it, because ${why}. Settle it by hand.`,
    );
    return true;
  }


  // 'sent', 'unclear', or the node's clear refusal. The node answers 200 for bytes it already
  // holds in its mempool or in a block, so a resend of a taken transfer counts as sent.
  private async broadcast(txid: string, hex: string): Promise<'sent' | 'unclear' | { code: string; message: string }> {
    const attempts = Math.max(1, this.opts.attempts ?? 3);
    for (let n = 1; ; n++) {
      try {
        // The bytes may reach the node, and its peers, from here on. Written before the POST, so a
      // crash during it never lets the release command offer this transfer.
      const before = this.records.payment(txid)?.accepted ?? 0;
      this.records.markAccepted(txid);
      try {
        await this.node.sendTx(hex);
      } catch (e) {
        // A clear refusal: the node did not take these bytes on this attempt.
        if (clearRefusal(e) && before === 0) this.records.clearAccepted(txid);
        throw e;
      }
        this.records.setStatus(txid, 'sent');
        return 'sent';
      } catch (e) {
        if (!(e instanceof NodeError)) throw e;
        if (!unclear(e)) return { code: e.code, message: e.message };
        if (n >= attempts) return 'unclear';
        await new Promise((r) => setTimeout(r, this.opts.retryMs ?? 1000));
      }
    }
  }

  // One send pass over the journal, oldest nonce first. The sender is the only one that sends,
  // and it holds nothing a signer needs: a payment request is signed and answered while a POST
  // of this pass is in flight. It stops at the first transfer the node does not take, since the
  // ones after it cannot be applied before it. True when nothing is left waiting.
  private async pass(): Promise<boolean> {
    // Nothing is picked for sending while a payment call may still answer that nothing was
    // written down. Bounded: LANDED_READS reads.
    while (this.judging) await this.judging;
    this.faultLine();
    this.answersLine();
    let txids: string[];
    let waits = 0;
    try {
      const open = this.records.open();
      txids = open.map((p) => p.txid);
      this.promised = txids.length;
      // Where the queue stands when the pass cannot begin: where it stood before, else the first
      // transfer the node has not taken, else the first one.
      const at = this.head;
      waits = Math.max(0, at && txids.includes(at.txid) ? txids.indexOf(at.txid) : open.findIndex((p) => p.status === 'signed'));
    } catch {
      this.readFault();
      return false;
    }
    // Rule A: the send pass acts only on a node of this chain. Unknown changes nothing either.
    // A pass that stops here stops the queue as any other, and is as loud.
    const passNode = await this.ours();
    if (passNode !== true) {
      if (this.stopped) return false;
      if (txids.length === 0) this.head = null;
      else this.queueStopped(txids[waits], txids.length - waits - 1, passNode === null ? "the node's status cannot be read" : "the node at the bridge's URL is not a node of this chain");
      return false;
    }
    const facts = this.facts();
    for (let i = 0; i < txids.length; i++) {
      if (this.stopped) return false;
      if (i > 0 && i % PASS_YIELD === 0) await new Promise<void>((r) => setImmediate(r));
      let before: number;
      try {
        before = this.records.payment(txids[i])?.accepted ?? 0;
      } catch {
        this.readFault();
        return false;
      }
      const out = await this.step(txids[i], facts);
      if (out === 'journal') {
        if (!this.stopped) this.readFault();
        return false;
      }
      if (out !== 'next') {
        if (!this.stopped) {
          try {
            this.waiting(txids.length - i, txids[i], out.why);
            this.headBlocked(txids[i], before === 1 ? out.code : null, txids.length - i - 1);
            this.notTaken(txids[i], txids.length - i - 1, out.why);
          } catch {
            this.readFault();
          }
        }
        return false;
      }
      if (this.head?.txid === txids[i]) this.head = null;
      if (this.blocked?.txid === txids[i]) this.unblocked(txids[i]);
    }
    if (this.blocked) this.unblocked(this.blocked.txid);
    this.head = null;
    return true;
  }

  // A pass that ended before its first transfer.
  private queueStopped(txid: string, behind: number, why: string): void {
    try {
      this.waiting(behind + 1, txid, why);
      this.notTaken(txid, behind, why);
    } catch {
      this.readFault();
    }
  }

  // The head of the queue the node has not taken: loud after 10 minutes, then at most hourly. A
  // clock that was set back starts the ten minutes again.
  private notTaken(txid: string, behind: number, why: string): void {
    const now = this.nowMs();
    if (this.head?.txid !== txid) this.head = { txid, since: now, lineAt: null };
    const h = this.head;
    if (now < h.since) {
      h.since = now;
      h.lineAt = null;
    }
    if (now - h.since < STOPPED_AFTER_MS) return;
    if (h.lineAt !== null && !due(now, h.lineAt, NOT_TAKEN_LINE_MS)) return;
    h.lineAt = now;
    const p = this.records.payment(txid);
    this.log(
      `SEND QUEUE STOPPED: the send pass has stopped at transfer ${txid} at nonce ${p?.nonce ?? '?'} (${p ? coin(BigInt(p.amount)) : '?'} LMEOW to ${p?.address ?? '?'}) for ${Math.floor((now - h.since) / 60_000)} minutes. The reason: ${why}. Payments waiting behind it: ${behind}. The pool was told they are paid. See "When the send queue stops" in the bridge README.`,
    );
  }

  // At most one line per WAITING_LINE_MS, naming what the queue waits on.
  private nowMs(): number {
    return this.opts.now?.() ?? Date.now();
  }

  // The head of the queue stopped. `code` is the node's clear refusal code when the node took
  // this transfer before, else null. Only that case counts as blocked.
  private headBlocked(txid: string, code: string | null, behind: number): void {
    const now = this.nowMs();
    if (code === null) {
      if (this.blocked?.txid === txid) return;
      if (this.blocked) this.unblocked(this.blocked.txid);
      return;
    }
    if (!this.blocked || this.blocked.txid !== txid) {
      if (this.blocked) this.unblocked(this.blocked.txid);
      this.blocked = { txid, since: now, lineAt: null };
    }
    const b = this.blocked;
    if (now < b.since) {
      b.since = now;
      if (b.lineAt !== null) b.lineAt = now - BLOCKED_LINE_MS;
    }
    if (now - b.since < BLOCKED_LINE_MS) return;
    if (b.lineAt !== null && !due(now, b.lineAt, BLOCKED_LINE_MS)) return;
    b.lineAt = now;
    const p = this.records.payment(txid);
    const known = Object.hasOwn(BLOCKED_ADVICE, code);
    const minutes = Math.floor((now - b.since) / 60_000);
    this.log(
      `PAYMENTS BLOCKED: the node took transfer ${txid} at nonce ${p?.nonce ?? '?'} before and now refuses it with ${known ? code : 'a code this bridge does not know'}, for ${minutes} minutes. Transfers waiting behind it: ${behind}. ${known ? BLOCKED_ADVICE[code] : 'Read "A transfer the node took and now refuses" in the bridge README.'} New payments are still taken and wait too.`,
    );
  }

  private unblocked(txid: string): void {
    const b = this.blocked;
    this.blocked = null;
    if (!b || b.lineAt === null) return;
    this.log(`PAYMENTS UNBLOCKED: transfer ${txid} no longer blocks the queue.`);
  }

  private waiting(count: number, txid: string, why: string): void {
    const now = this.opts.now?.() ?? Date.now();
    if (!due(now, this.lastWaitingLine, WAITING_LINE_MS)) return;
    this.lastWaitingLine = now;
    const p = this.records.payment(txid);
    this.log(`payments waiting: ${count} transfers from nonce ${p?.nonce ?? '?'} wait for the node (${why}). They are sent again every round.`);
  }

  // One transfer: settle a sent one, or send a signed one. 'next' or why the pass stops.
  private async step(txid: string, facts: Facts): Promise<'next' | 'journal' | { why: string; code: string | null }> {
    let p: PaymentRow | undefined;
    try {
      p = this.records.payment(txid);
    } catch {
      return 'journal';
    }
    if (!p || (p.status !== 'signed' && p.status !== 'sent')) return 'next';
    try {
      if (p.status === 'sent') {
        // Many rows of one block: the block is read once, not each transfer.
        // A row whose block id the journal never got is always asked for itself (noPlace).
        const known = p.mined === 1 && p.mined_block === null ? undefined : await facts.holding(p.txid, p.mined === 1 ? p.mined_height : null);
        if (known) {
          if (p.mined !== 1 || p.mined_height !== known.height || p.mined_block !== known.id) this.records.setMinedAt(p.txid, known.height, known.id);
          if (known.settled) this.records.setStatus(p.txid, 'done');
          return 'next';
        }
        const t = await this.node.tx(p.txid);
        // Rule A: the mined and done marks change only on facts of this chain's node.
        if (t && t.height !== null && (await this.ours()) !== true) return { why: 'the node is not a node of this chain, or its status cannot be read', code: null };
        // What the chain applied is kept, for the guard against a node behind the journal.
        if (t && t.height !== null && (p.mined !== 1 || p.mined_height !== t.height || p.mined_block === null)) {
          // The place it was mined in: the height, and the id of the block there that holds it.
          let block: string | null = null;
          try {
            const at = await facts.best(t.height);
            if (at?.txIds.has(p.txid)) block = at.id;
          } catch {
            // Read again on the next pass.
          }
          this.records.setMinedAt(p.txid, t.height, block);
        } else if (t && t.height === null && p.mined === 1) await this.leftTheChain(p, facts, 'waiting');
        // Done on the node's own settled answer, never on a count of blocks.
        if (t && t.height !== null && t.settled === true) {
          this.records.setStatus(p.txid, 'done');
          return 'next';
        }
        if (t) return 'next';
        // The node no longer holds it. If its nonce is unused it is sent again here.
        if (await this.lost(p, { code: 'gone' }, facts)) return 'next';
        if (p.mined === 1) await this.leftTheChain(p, facts, 'gone');
        this.records.setStatus(p.txid, 'signed');
      } else if (p.mined === 1) {
        // Back to signed while it still counted as applied, for example when the node was
        // syncing at that moment: the same question is asked again on each pass.
        const t = await this.node.tx(p.txid);
        if (t && t.height === null) {
          // In the node's waiting list: it is sent. The mark goes only on the place proof.
          await this.leftTheChain(p, facts, 'waiting');
          this.records.setStatus(p.txid, 'sent');
          return 'next';
        } else if (!t && !(await this.lost(p, { code: 'gone' }, facts))) await this.leftTheChain(p, facts, 'gone');
        else if (!t) return 'next';
      }
      const out = await this.broadcast(p.txid, p.hex);
      if (out === 'sent') {
        // The node took it at its nonce: any note that the nonce was used goes.
        if (p.gone_height !== null) this.records.setGoneAt(p.txid, null, null);
        this.log(`sent ${p.txid} to ${p.address} nonce ${p.nonce}`);
        return 'next';
      }
      if (out === 'unclear') return { why: 'the node did not answer clearly', code: null };
      if (await this.lost(p, out, facts)) return 'next';
      // Only a known code reaches the line. The node's message text never does.
      return { why: `the node refused it with ${codeText(out.code)}`, code: out.code };
    } catch (e) {
      if (unclear(e)) return { why: `the node did not answer clearly: ${errorText(e)}`, code: null };
      // The journal took no write, or gave no read: the fault state, not a fault of the code.
      if (journalError(e)) return 'journal';
      this.log(`sending stopped at ${p.txid}: ${errorText(e)}`);
      return { why: 'a fault of the bridge', code: null };
    }
  }
}

// Whether an open transfer still holds its amount. Its nonce is not used yet, or another
// transaction used it and the row is watched: a reorg can give the nonce back.
function holds(p: OpenRow, nonce: number): boolean {
  return p.nonce >= nonce || (p.gone_height !== null && p.mined !== 1);
}

// A block of this chain's best chain, as one read of a send pass showed it.
interface BestBlock {
  id: string;
  height: number;
  settled: boolean;
  txIds: Set<string>;
  readAt: number;
}

// What a pass judges by, read from the node at most once per round, blocks once in BLOCK_FACT_MS.
class Facts {
  private readonly params: Params;
  private readonly readBlock: (height: number) => Promise<BestBlock | null>;
  private readonly blocks = new Map<number, BestBlock>();
  private readonly failed = new Set<number>();
  private readonly readNonce: () => Promise<number>;
  private readonly readSettled: (height: number) => Promise<boolean>;
  private n: number | undefined;
  private settled: boolean | undefined;
  constructor(params: Params, readBlock: (height: number) => Promise<BestBlock | null>, readNonce: () => Promise<number>, readSettled: (height: number) => Promise<boolean>) {
    this.params = params;
    this.readBlock = readBlock;
    this.readNonce = readNonce;
    this.readSettled = readSettled;
  }
  // The block at a height, or null when this chain's node shows none there. A read that fails
  // throws, as every read of the node does.
  async best(height: number): Promise<BestBlock | null> {
    const kept = this.blocks.get(height);
    if (kept && performance.now() - kept.readAt < BLOCK_FACT_MS) return kept;
    this.blocks.delete(height);
    const b = await this.readBlock(height);
    // A pass goes up the chain, so the oldest block read is the one it is done with.
    if (b && this.blocks.size >= 16) this.blocks.delete(this.blocks.keys().next().value!);
    if (b) this.blocks.set(height, b);
    return b;
  }

  // The block that holds a transfer: at the height the journal noted, or among those this pass
  // has read. undefined: the transfer itself must be asked for.
  async holding(txid: string, height: number | null): Promise<BestBlock | undefined> {
    if (height !== null && !this.failed.has(height)) {
      try {
        const b = await this.best(height);
        if (b?.txIds.has(txid)) return b;
      } catch {
        // The transfer itself is asked for, and so is every other one of this height.
        this.failed.add(height);
      }
    }
    for (const b of this.blocks.values()) if (b.txIds.has(txid) && performance.now() - b.readAt < BLOCK_FACT_MS) return b;
    return undefined;
  }

  async nonce(): Promise<number> {
    return (this.n ??= await this.readNonce());
  }
  async eraSettled(): Promise<boolean> {
    if (this.settled === undefined) {
      const s = this.params.backupSwitchHeight;
      this.settled = s !== null && (await this.readSettled(s));
    }
    return this.settled;
  }
}

export function coin(paws: bigint): string {
  return `${paws / 100_000_000n}.${(paws % 100_000_000n).toString().padStart(8, '0')}`;
}
