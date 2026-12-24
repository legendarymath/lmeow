// Finding L3. A new ledger needs a key the chain has never seen.
// These functions only judge. They create, write and delete nothing, on disk or anywhere else.
import { decodeAddress, encodeAddress, equal, fromHex, parseTx, toHex, txSender } from '../core/index.ts';
import type { Params } from '../core/index.ts';

// The two flags of a first start. The second one must name the pool address.
export const NEW_LEDGER_FLAG = '--new-ledger';
export const NEW_LEDGER_FOR_FLAG = '--new-ledger-for';

// What the guard needs from the node. The pool's NodeClient fits as it is: pass pool.node.
// The node has no cheap call that says whether an address found a block, so that part is left
// out. It is covered by the balance: the chain adds a block's reward to the miner's balance in
// the block itself (src/core/state.ts), so a found block shows as a balance above 0, and
// spending that balance shows as a nonce above 0.
export interface AccountReader {
  account(address: string): Promise<unknown>;
}

export type StartCase = 'node-unreadable' | 'key-has-history' | 'history-confirmed' | 'first-start-no-flag' | 'first-start';

export interface StartAnswer {
  ok: boolean;
  line: string;
  seen: StartCase;
}

export interface NewLedgerFlags {
  newLedger: boolean;
  forAddress: string | null;
}

// Reads the two flags from the command line. Never throws.
export function readNewLedgerFlags(args: readonly string[]): NewLedgerFlags {
  const i = args.indexOf(NEW_LEDGER_FOR_FLAG);
  const next = i >= 0 ? args[i + 1] : undefined;
  return {
    newLedger: args.includes(NEW_LEDGER_FLAG),
    forAddress: typeof next === 'string' && !next.startsWith('--') ? next : null,
  };
}

function safeCount(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function amount(v: unknown): bigint | null {
  return typeof v === 'string' && /^[0-9]{1,40}$/.test(v) ? BigInt(v) : null;
}

// For the case where the ledger folder holds no ledger file.
// ledgerDir is the full folder path, as the operator must see it.
export async function judgeMissingLedger(o: {
  ledgerDir: string;
  poolAddress: string;
  newLedger: boolean;
  forAddress: string | null;
  node: AccountReader;
}): Promise<StartAnswer> {
  let acct: unknown;
  try {
    acct = await o.node.account(o.poolAddress);
  } catch (e) {
    let why = 'no answer';
    try {
      why = String((e as Error)?.message ?? e);
    } catch {
      // keep the plain reason
    }
    return {
      ok: false,
      seen: 'node-unreadable',
      line: `There is no ledger in ${o.ledgerDir} and the node could not tell whether pool key ${o.poolAddress} has paid or earned before (${why}). Not starting. Fix the node and try again.`,
    };
  }
  const a = (typeof acct === 'object' && acct !== null ? acct : {}) as Record<string, unknown>;
  const nonce = safeCount(a.nonce);
  const pendingNonce = safeCount(a.pendingNonce);
  const balance = amount(a.balance);
  if (nonce === null || pendingNonce === null || balance === null) {
    const missing = [nonce === null ? 'nonce' : '', pendingNonce === null ? 'pendingNonce' : '', balance === null ? 'balance' : ''].filter((s) => s !== '').join(', ');
    return {
      ok: false,
      seen: 'node-unreadable',
      line: `There is no ledger in ${o.ledgerDir} and the node's account answer for pool key ${o.poolAddress} lacks a usable ${missing}. An unknown is never a no. Not starting.`,
    };
  }
  const history = nonce > 0 || pendingNonce > 0 || balance > 0n || a.keyKnown === true;
  if (history) {
    if (o.newLedger && o.forAddress !== null && o.forAddress === o.poolAddress) {
      return {
        ok: true,
        seen: 'history-confirmed',
        line: `There is no ledger in ${o.ledgerDir}. Pool key ${o.poolAddress} has paid or earned before (nonce ${nonce}, waiting nonce ${pendingNonce}, balance ${balance} paws). Both flags name this key, so a new empty ledger is made on purpose.`,
      };
    }
    return {
      ok: false,
      seen: 'key-has-history',
      line: `Folder ${o.ledgerDir} holds no ledger. This pool key ${o.poolAddress} has paid or earned before, but there is no ledger in this folder. Point dataDir at the folder with the ledger. The node shows nonce ${nonce}, waiting nonce ${pendingNonce}, balance ${balance} paws. Not starting.`,
    };
  }
  if (!o.newLedger) {
    return {
      ok: false,
      seen: 'first-start-no-flag',
      line: `There is no ledger in ${o.ledgerDir}. Pool key ${o.poolAddress} is new to the chain. A first start needs the flag ${NEW_LEDGER_FLAG}. Not starting.`,
    };
  }
  return {
    ok: true,
    seen: 'first-start',
    line: `There is no ledger in ${o.ledgerDir}. Pool key ${o.poolAddress} is new to the chain and ${NEW_LEDGER_FLAG} was given, so a new ledger is made.`,
  };
}

// The payout columns this check reads. The ledger stores no sender column: address in the
// payouts table is the miner who is paid. The sender is inside hex, the signed transaction.
// The blocks table stores no miner address at all, only block_id and height, so block rows
// cannot be compared here.
export interface PayoutKeyRow {
  id: number;
  txid: string;
  hex: string;
}

export interface LedgerKeyAnswer {
  ok: boolean;
  line: string;
}

// For the case where a ledger exists. Every payout row, failed ones too, must be signed by the
// pool's key. A row whose transaction cannot be read is refused, since an unknown is never a no.
export function judgeLedgerKey(params: Params, poolAddress: string, payouts: readonly PayoutKeyRow[]): LedgerKeyAnswer {
  let pool: Uint8Array;
  try {
    pool = decodeAddress(params, poolAddress);
  } catch (e) {
    return { ok: false, line: `the pool address ${poolAddress} does not read as an address of ${params.name}: ${(e as Error).message}` };
  }
  for (const p of payouts) {
    let sender: Uint8Array;
    try {
      sender = txSender(parseTx(fromHex(p.hex)));
    } catch {
      return { ok: false, line: `payout row ${String(p?.id)} (tx ${String(p?.txid).slice(0, 16)}) holds a transaction that cannot be read, so its sender is unknown. Not starting.` };
    }
    if (!equal(sender, pool)) {
      let who = toHex(sender);
      try {
        who = encodeAddress(params, sender);
      } catch {
        // keep the hex
      }
      return {
        ok: false,
        line: `payout row ${p.id} (tx ${String(p.txid).slice(0, 16)}) was signed by ${who}, not by this pool key ${poolAddress}. This ledger belongs to another key. Point dataDir at this pool's ledger, or set this pool's key.`,
      };
    }
  }
  return { ok: true, line: `every payout row of the ledger (${payouts.length}) was signed by pool key ${poolAddress}` };
}
