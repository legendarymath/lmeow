import type { BackupTransferTx, Bytes, KnownKeyTransferTx, NetworkName, Params, TransferTx, Tx, WalletKey } from '../core/index.ts';
import {
  BACKUP_PUBKEY_BYTES,
  ConsensusError,
  PUBKEY_BYTES,
  backupEraAt,
  decodeAddress,
  genesisId,
  getParams,
  minFeeForTx,
  serializeTx,
  signPayment,
  toHex,
  txId,
  utf8,
} from '../core/index.ts';
import { InputError, formatAmount, parseAmount } from './amount.ts';
import { NodeError } from './client.ts';
import type { NodeClient } from './client.ts';
import type { DoorPayment } from './door-note.ts';
import { checkDoorPayment, doorVaultFor } from './door-note.ts';

const NETWORKS: NetworkName[] = ['main', 'testnet', 'regtest'];

// Shown in the CLI and on the page when a transfer needs a backup signature.
export const SLOW_SIGNING_NOTE = 'The chain is in the backup era. Signing with the backup key takes a few seconds.';
// The review lines of a door payment, in the CLI and on the page.
export const DOOR_WALLET_LINE = (wallet: string) =>
  `This pays into the door. The tokens go to the Solana wallet ${wallet}. Make sure this is your own Solana wallet. This wallet cannot check that, and a false site could put its own wallet here.`;
export const DOOR_VAULT_CHECKED = "This address is the door's vault. The wallet checked it.";
// One plain line for the address output.
export const TWO_KEYS_NOTE = 'This address is protected by two keys, an everyday key and a backup key. Both come from your 24 words.';

export function walletParams(name: string): Params {
  if (!NETWORKS.includes(name as NetworkName)) throw new InputError(`Unknown network "${name}". Use main, testnet or regtest.`);
  return getParams(name as NetworkName);
}

// Turns any typed address into the 32 byte hash, or a sentence a holder can act on.
export function checkRecipient(params: Params, text: string): Bytes {
  const s = String(text ?? '').trim();
  if (s === '') throw new InputError('Type the address you are sending to.');
  try {
    return decodeAddress(params, s.toLowerCase());
  } catch (e) {
    if (e instanceof ConsensusError && e.code === 'wrong-network') {
      const prefix = s.toLowerCase().split('1')[0];
      const other = NETWORKS.find((n) => getParams(n).addressPrefix === prefix);
      const where = other ? `the ${other} network` : 'another network';
      throw new InputError(`That address belongs to ${where}. This wallet is on ${params.name}, so its addresses start with ${params.addressPrefix}1.`);
    }
    throw new InputError('That address has a typo or is incomplete. Check it again character by character.');
  }
}

export interface SendRequest {
  to: string;
  amount: string;
  fee?: string;
  memo?: string;
}

export type PaymentType = 0 | 2 | 3;

// What the node says about the sender right now. Never cached: a reorg can undo keyKnown.
export interface SendContext {
  balance: bigint;
  pendingNonce: number;
  keyKnown: boolean;
  feeParams: Params;
  // The height of the block that would hold the transfer: the node's tip plus 1.
  // null when the node did not say and the height cannot change the type.
  nextHeight: number | null;
}

export interface SendPlan {
  to: string;
  toHash: Bytes;
  txType: PaymentType;
  nextHeight: number | null;
  backupEra: boolean;
  amount: bigint;
  fee: bigint;
  minFee: bigint;
  total: bigint;
  memo: Bytes;
  memoText: string;
  toSelf: boolean;
  balance: bigint;
  balanceAfter: bigint;
  // Set for a note that starts with lmeow-door:, which the door counts.
  door: DoorPayment | null;
}

const EMPTY_KEY = new Uint8Array(PUBKEY_BYTES);
const EMPTY_BACKUP_KEY = new Uint8Array(BACKUP_PUBKEY_BYTES);
const EMPTY_HASH = new Uint8Array(32);

// The policy minimum for the transfer the wallet is about to build. Size depends only on type and memo.
export function transferMinFee(params: Params, txType: PaymentType, memo: Bytes): bigint {
  const common = { version: 1 as const, nonce: 0, to: EMPTY_HASH, amount: 0n, fee: 0n, memo, signature: new Uint8Array(0) };
  let tx: Tx;
  if (txType === 2) tx = { ...common, type: 2, from: EMPTY_HASH };
  else if (txType === 3) tx = { ...common, type: 3, fromKeyHash: EMPTY_HASH, fromBackupPubKey: EMPTY_BACKUP_KEY };
  else tx = { ...common, type: 0, fromPubKey: EMPTY_KEY, fromBackupHash: EMPTY_HASH };
  return minFeeForTx(params, tx);
}

export function paymentType(params: Params, nextHeight: number | null, keyKnown: boolean): PaymentType {
  if (nextHeight !== null && backupEraAt(params, nextHeight)) return 3;
  return keyKnown ? 2 : 0;
}

function readHeight(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

// Reads GET /status and refuses a node of another chain or with other era rules.
// A node that sends no genesisId or no backupSwitchHeight is taken as it is.
async function readStatus(params: Params, client: NodeClient): Promise<{ rate: bigint | null; nextHeight: number | null }> {
  let s: Record<string, unknown>;
  try {
    s = await client.status();
  } catch {
    s = {};
  }
  if (typeof s.genesisId === 'string' && s.genesisId.toLowerCase() !== toHex(genesisId(params))) {
    throw new InputError(`The node at ${client.url} is on another chain. Its first block is not the first block of LMEOW ${params.name}. Nothing was signed. Use a node of this network.`);
  }
  if ('backupSwitchHeight' in s) {
    const theirs = s.backupSwitchHeight === null ? null : readHeight(s.backupSwitchHeight);
    if (theirs !== params.backupSwitchHeight) {
      const say = (h: number | null) => (h === null ? 'not set' : String(h));
      throw new InputError(`The node's switch height to the backup key is ${say(theirs)} and this wallet's is ${say(params.backupSwitchHeight)}. Nothing was signed. Update the older of the two programs.`);
    }
  }
  const height = readHeight(s.height);
  const nextHeight = height === null ? null : height + 1;
  if (nextHeight === null && params.backupSwitchHeight !== null) {
    throw new InputError('The node did not say its height, and the wallet needs it to pick the right key. Nothing was signed.');
  }
  const rate = typeof s.minFeePerByte === 'string' && /^\d+$/.test(s.minFeePerByte) ? BigInt(s.minFeePerByte) : null;
  return { rate, nextHeight };
}

export async function sendContext(params: Params, client: NodeClient, ownAddress: string): Promise<SendContext> {
  const [acct, st] = await Promise.all([client.account(ownAddress), readStatus(params, client)]);
  const feeParams = st.rate !== null && st.rate > params.minFeePerByte ? { ...params, minFeePerByte: st.rate } : params;
  return { balance: acct.balance, pendingNonce: acct.pendingNonce, keyKnown: acct.keyKnown, feeParams, nextHeight: st.nextHeight };
}

// Every check that can be done without the key. Nothing here signs.
// doorVault is the door's vault of this network, '' when the wallet does not know it.
export function planSend(
  params: Params,
  ownAddress: string,
  ctx: Pick<SendContext, 'balance' | 'keyKnown'> & { feeParams?: Params; nextHeight?: number | null },
  req: SendRequest,
  doorVault: string = doorVaultFor(params),
): SendPlan {
  const toHash = checkRecipient(params, req.to);
  const to = req.to.trim().toLowerCase();
  const amount = parseAmount(req.amount);
  if (amount === 0n) throw new InputError('The amount must be more than zero.');
  const memoText = String(req.memo ?? '');
  const memo = utf8(memoText);
  if (memo.length > params.maxMemoBytes) throw new InputError(`The note is too long. It can hold ${params.maxMemoBytes} bytes, and this one is ${memo.length}.`);
  const door = checkDoorPayment(to, memo, doorVault);
  const nextHeight = ctx.nextHeight ?? null;
  if (nextHeight === null && params.backupSwitchHeight !== null) {
    throw new InputError('The wallet needs the height of the next block to pick the right key. Nothing was signed.');
  }
  const txType = paymentType(params, nextHeight, ctx.keyKnown);
  const minFee = transferMinFee(ctx.feeParams ?? params, txType, memo);
  const fee = req.fee === undefined || String(req.fee).trim() === '' ? minFee : parseAmount(req.fee);
  if (fee < minFee) throw new InputError(`The fee for this transfer must be at least ${formatAmount(minFee)} LMEOW, or the network will not take it.`);
  const balance = ctx.balance;
  const total = amount + fee;
  if (total > balance) {
    const most = balance > fee ? balance - fee : 0n;
    throw new InputError(`Not enough LMEOW. You have ${formatAmount(balance)} and this needs ${formatAmount(total)} with the fee. The most you can send is ${formatAmount(most)}.`);
  }
  return {
    to,
    toHash,
    txType,
    nextHeight,
    backupEra: txType === 3,
    amount,
    fee,
    minFee,
    total,
    memo,
    memoText,
    toSelf: to === ownAddress,
    balance,
    balanceAfter: balance - total,
    door,
  };
}

export interface SignedSend {
  tx: TransferTx | KnownKeyTransferTx | BackupTransferTx;
  hex: string;
  txid: string;
  nonce: number;
}

export function signPlan(params: Params, key: WalletKey, plan: SendPlan, nonce: number): SignedSend {
  const f = { nonce, to: plan.toHash, amount: plan.amount, fee: plan.fee, memo: plan.memo };
  const tx = signPayment(params, key, { height: plan.nextHeight ?? 0, keyKnown: plan.txType === 2 }, f);
  if (tx.type !== plan.txType) throw new Error(`the wallet planned a type ${plan.txType} transfer but signed a type ${tx.type}`);
  return { tx, hex: toHex(serializeTx(tx)), txid: toHex(txId(tx)), nonce };
}

// The node got the request but the wallet cannot tell whether it took the
// transaction. `signed` holds the exact bytes. Sending them again is safe:
// one nonce can be spent once, so the same transfer is never paid twice.
export class UnclearSendError extends Error {
  readonly signed: SignedSend;
  // Set by sendNow: the plan the bytes were signed for.
  plan?: SendPlan;
  fellBack = false;
  constructor(signed: SignedSend) {
    super(
      `The node did not answer clearly, so this transfer may or may not have arrived. Its id is ${signed.txid}. ` +
        'Sending again sends the same signed transfer, which cannot be paid twice. Check your history before you make a new send.',
    );
    this.name = 'UnclearSendError';
    this.signed = signed;
  }
}

// Answers that leave open whether the node took the transaction. The node says internal when it
// broke while it worked on the request, which can be after it took the bytes.
const UNCLEAR = new Set(['unreachable', 'bad-response', 'internal']);
// Answers that mean the node already holds this exact transaction.
const KNOWN = new Set(['known', 'tx-known', 'already-known', 'duplicate']);

// An error that is no answer of the node says nothing about the bytes either.
function isUnclear(e: unknown): boolean {
  return !(e instanceof NodeError) || UNCLEAR.has(e.code) || /^http-5\d\d$/.test(e.code);
}

export interface SubmitOptions {
  // How many times the same bytes are sent in all. Default 3.
  attempts?: number;
  // Wait between two tries in milliseconds. Default 1000.
  retryMs?: number;
  // Called each time the node leaves open whether it took the bytes.
  onUnclear?: () => void;
}

// Sends signed bytes until the node answers clearly. Every try sends the same
// bytes. A node that already holds them counts as success.
export async function submitSigned(client: NodeClient, signed: SignedSend, opts: SubmitOptions = {}): Promise<string> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  const retryMs = opts.retryMs ?? 1000;
  for (let i = 0; ; i++) {
    try {
      return await client.submit(signed.hex);
    } catch (e) {
      if (e instanceof NodeError && KNOWN.has(e.code)) return signed.txid;
      if (!isUnclear(e)) throw e;
      opts.onUnclear?.();
      if (i + 1 >= attempts) throw new UnclearSendError(signed);
      await new Promise((r) => setTimeout(r, retryMs));
    }
  }
}

export interface SentResult extends SignedSend {
  plan: SendPlan;
  fellBack: boolean;
}

// Fresh node state, re-check, sign, submit. maxFee is the fee the user approved: nothing above it
// is ever spent. Every transfer this call signs uses the one nonce it read first, so at most one of
// them can ever be applied. A lost or unclear reply is answered by sending the same bytes again.
// If the node no longer holds the key (a reorg can do that), the send is rebuilt as a type 0
// transfer only when the approved fee still covers it. If the next block crossed into the backup
// era, the send is rebuilt as a type 3 transfer, again only when the approved fee covers it.
export async function sendNow(
  params: Params,
  client: NodeClient,
  key: WalletKey,
  ownAddress: string,
  req: SendRequest,
  maxFee?: bigint,
  opts: SubmitOptions & { doorVault?: string; alive?: () => boolean } = {},
): Promise<SentResult> {
  const vault = opts.doorVault ?? doorVaultFor(params);
  const ctx = await sendContext(params, client, ownAddress);
  const nonce = ctx.pendingNonce;
  let plan = planSend(params, ownAddress, ctx, req, vault);
  const approved = maxFee ?? plan.fee;
  if (plan.fee > approved) throw new InputError(`The fee went up to ${formatAmount(plan.fee)} LMEOW since you checked. Check the send again.`);
  const submit = async (signed: SignedSend, plan: SendPlan, fellBack: boolean): Promise<SentResult> => {
    try {
      return { ...signed, txid: await submitSigned(client, signed, opts), plan, fellBack };
    } catch (e) {
      if (e instanceof UnclearSendError) {
        e.plan = plan;
        e.fellBack = fellBack;
      }
      throw e;
    }
  };
  // The key is looked at in the same step as each signature, with no wait between them.
  // A lock wipes the key in place, so a key that is no longer alive signs nothing (docs/SPEC.md 13.8, key section point 19).
  const sign = (p: SendPlan): SignedSend => {
    if (opts.alive && !opts.alive()) throw new InputError('The wallet was locked. Nothing was sent.');
    return signPlan(params, key, p, nonce);
  };
  let signed = sign(plan);
  let code: string;
  try {
    return await submit(signed, plan, false);
  } catch (e) {
    if (!(e instanceof NodeError)) throw e;
    if (e.code === 'unknown-key' && plan.txType === 2) code = e.code;
    else if (e.code === 'wrong-era') code = e.code;
    else throw e;
  }
  if (code === 'wrong-era') {
    const now = await sendContext(params, client, ownAddress);
    plan = planSend(params, ownAddress, now, req, vault);
    if (plan.txType === signed.tx.type) throw new InputError('The node refused this transfer for its key era, and the wallet sees no change of era. Nothing was sent. Try again in a minute.');
    if (plan.fee > approved) {
      throw new InputError(`The next block needs another key now, and this transfer costs ${formatAmount(plan.fee)} LMEOW. Nothing was sent. Check the send again.`);
    }
    signed = sign(plan);
    return submit(signed, plan, false);
  }
  const firstMin = transferMinFee(ctx.feeParams, 0, plan.memo);
  const typedFee = req.fee !== undefined && String(req.fee).trim() !== '';
  if (!typedFee || plan.fee < firstMin) {
    throw new InputError(`The chain no longer holds this address's key, so this send has to be a first transfer at ${formatAmount(firstMin)} LMEOW. Nothing was sent. Check the send again.`);
  }
  plan = planSend(params, ownAddress, { ...ctx, keyKnown: false }, req, vault);
  signed = sign(plan);
  return submit(signed, plan, true);
}

// Drops both secret keys from memory.
export function wipeKey(key: WalletKey): void {
  key.secretKey.fill(0);
  key.backupSecretKey.fill(0);
}

export function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
