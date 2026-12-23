import type { Account, Block, Bytes, StateDelta, StateReader, Tx } from './types.ts';
import type { Params } from './params.ts';
import { BACKUP_PUBKEY_BYTES, BURN_ID_BYTES, HASH_BYTES, PUBKEY_BYTES, backupEraAt } from './params.ts';
import { equal, toHex } from './bytes.ts';
import { isBackupTx, isRelease, txSender, txSignatureBytes, verifyTxSignature } from './tx.ts';
import { ConsensusError } from './errors.ts';
import { founderKeys } from './genesis.ts';
import { blockSubsidy } from './reward.ts';

const MAX_U64 = (1n << 64n) - 1n;

function fail(code: string, message: string): never {
  throw new ConsensusError(code, message);
}

type SigCheck = (params: Params, tx: Tx, storedPubKey?: Bytes) => boolean;

// Every rule that reads only the transaction's own bytes, except the signature.
// It does not depend on the height.
function checkTxShape(params: Params, tx: Tx): void {
  if (tx.version !== 1) fail('bad-tx-version', `transaction version must be 1, got ${tx.version}`);
  if (tx.type === 2) {
    if (tx.from.length !== HASH_BYTES) fail('bad-tx-size', `from must be ${HASH_BYTES} bytes`);
  } else if (tx.type === 0 || tx.type === 1) {
    if (tx.fromPubKey.length !== PUBKEY_BYTES) fail('bad-tx-size', `fromPubKey must be ${PUBKEY_BYTES} bytes`);
    if (tx.fromBackupHash.length !== HASH_BYTES) fail('bad-tx-size', `fromBackupHash must be ${HASH_BYTES} bytes`);
  } else if (tx.type === 3 || tx.type === 4) {
    if (tx.fromKeyHash.length !== HASH_BYTES) fail('bad-tx-size', `fromKeyHash must be ${HASH_BYTES} bytes`);
    if (tx.fromBackupPubKey.length !== BACKUP_PUBKEY_BYTES) fail('bad-tx-size', `fromBackupPubKey must be ${BACKUP_PUBKEY_BYTES} bytes`);
  } else {
    fail('bad-tx-type', `unknown transaction type ${(tx as Tx).type}`);
  }
  if (tx.to.length !== HASH_BYTES) fail('bad-tx-size', `to must be ${HASH_BYTES} bytes`);
  const sigBytes = txSignatureBytes(tx.type);
  if (tx.signature.length !== sigBytes) fail('bad-tx-size', `signature must be ${sigBytes} bytes`);
  if (!Number.isSafeInteger(tx.nonce) || tx.nonce < 0) fail('bad-nonce', `nonce ${tx.nonce} is not a valid u64 in range`);
  if (tx.amount <= 0n) fail('zero-amount', 'amount must be above zero');
  if (tx.amount > MAX_U64) fail('amount-overflow', 'amount does not fit in u64');

  const { reserveAddress } = founderKeys(params);
  if (equal(tx.to, reserveAddress)) fail('to-reserve', 'no transaction may pay the reserve');

  if (isRelease(tx)) {
    if (!equal(txSender(tx), reserveAddress)) fail('release-not-reserve', 'a reserve release must come from the reserve address');
    if (tx.burnId.length !== BURN_ID_BYTES) fail('bad-tx-size', `burnId must be ${BURN_ID_BYTES} bytes`);
    if (tx.burnTickets <= 0n || tx.burnTickets > MAX_U64) fail('bad-release-amount', 'burnTickets must be a positive u64');
    if (tx.amount !== tx.burnTickets * params.pawsPerTicketUnit) {
      fail('bad-release-amount', `amount ${tx.amount} must equal burnTickets ${tx.burnTickets} times ${params.pawsPerTicketUnit}`);
    }
  } else {
    if (tx.fee < 0n || tx.fee > MAX_U64) fail('bad-fee', 'fee must be a u64');
    if (tx.memo.length > params.maxMemoBytes) fail('memo-too-long', `memo is ${tx.memo.length} bytes, limit ${params.maxMemoBytes}`);
    if (equal(txSender(tx), reserveAddress)) fail('reserve-transfer', 'the reserve can only send reserve releases');
  }
}

// Which key may sign depends on the height of the block. Before the switch
// only everyday signatures count (types 0, 1, 2). From the switch height on
// only backup signatures count (types 3, 4). So a broken everyday scheme
// cannot move a coin after the switch, and a backup signature cannot before it.
export function checkTxEra(params: Params, tx: Tx, height: number): void {
  const backupEra = backupEraAt(params, height);
  if (isBackupTx(tx) !== backupEra) {
    fail('wrong-era', `a type ${tx.type} transaction is not allowed at height ${height}, which is in the ${backupEra ? 'backup' : 'everyday'} era`);
  }
}

// The shape rules and, for every type that carries its own key, the signature.
// Type 2 carries no key, so its signature is checked against the stored key when it is applied.
export function checkTxStateless(params: Params, tx: Tx): void {
  checkTxShape(params, tx);
  if (tx.type !== 2 && !verifyTxSignature(params, tx)) fail('bad-signature', 'signature does not verify');
}

// Copy-on-write view over a StateReader. Only touched accounts are stored.
class Overlay {
  readonly base: StateReader;
  readonly accounts = new Map<string, Account>();
  readonly burns = new Set<string>();
  readonly keys = new Map<string, Bytes>();

  constructor(base: StateReader) {
    this.base = base;
  }

  get(address: Bytes): Account {
    const key = toHex(address);
    const own = this.accounts.get(key);
    if (own) return own;
    const stored = this.base.getAccount(address);
    return stored ? { balance: stored.balance, nonce: stored.nonce } : { balance: 0n, nonce: 0 };
  }

  set(address: Bytes, account: Account): void {
    this.accounts.set(toHex(address), account);
  }

  burnUsed(burnId: Bytes): boolean {
    return this.burns.has(toHex(burnId)) || this.base.hasBurn(burnId);
  }

  pubKey(address: Bytes): Bytes | undefined {
    return this.keys.get(toHex(address)) ?? this.base.getPubKey(address);
  }
}

// With sigLast unset this checks a type 2 signature where block validation
// always has, and the caller has already checked every other type. With sigLast
// set the signature of every type is checked here, after all cheaper checks.
// The caller has already checked the shape and the era.
function applyTx(params: Params, tx: Tx, view: Overlay, sigLast?: SigCheck): bigint {
  const from = txSender(tx);
  const key = tx.type === 2 ? view.pubKey(from) : undefined;
  if (tx.type === 2) {
    if (!key) fail('unknown-key', `no public key is stored for ${toHex(from)}, send a type 0 transfer first`);
    if (!sigLast && !verifyTxSignature(params, tx, key)) fail('bad-signature', 'signature does not verify against the stored key');
  }
  const sender = view.get(from);
  if (tx.nonce !== sender.nonce) fail('bad-nonce', `nonce ${tx.nonce} does not match account nonce ${sender.nonce}`);

  const fee = isRelease(tx) ? 0n : tx.fee;
  if (isRelease(tx) && view.burnUsed(tx.burnId)) fail('burn-reused', `burn id ${toHex(tx.burnId)} was already redeemed`);
  if (sender.balance < tx.amount + fee) {
    fail('insufficient-balance', `balance ${sender.balance} does not cover amount ${tx.amount} plus fee ${fee}`);
  }
  if (sigLast && !sigLast(params, tx, key)) fail('bad-signature', 'signature does not verify');

  view.set(from, { balance: sender.balance - tx.amount - fee, nonce: sender.nonce + 1 });
  const recipient = view.get(tx.to);
  view.set(tx.to, { balance: recipient.balance + tx.amount, nonce: recipient.nonce });
  if (isRelease(tx)) view.burns.add(toHex(tx.burnId));
  // The first applied type 0 of an address stores its everyday key. From then on the address can send type 2.
  if (tx.type === 0 && !view.pubKey(from)) view.keys.set(toHex(from), tx.fromPubKey);
  return fee;
}

export function applyBlock(params: Params, block: Block, state: StateReader): StateDelta {
  const { reserveAddress } = founderKeys(params);
  if (equal(block.header.miner, reserveAddress)) fail('miner-is-reserve', 'the reserve cannot be a block miner');
  const releases = block.txs.filter(isRelease).length;
  if (releases > params.maxReleasesPerBlock) {
    fail('too-many-releases', `${releases} reserve releases in one block, limit ${params.maxReleasesPerBlock}`);
  }

  const view = new Overlay(state);
  const height = block.header.height;
  let fees = 0n;
  let released = 0n;
  for (const tx of block.txs) {
    checkTxShape(params, tx);
    checkTxEra(params, tx, height);
    if (tx.type !== 2 && !verifyTxSignature(params, tx)) fail('bad-signature', 'signature does not verify');
    fees += applyTx(params, tx, view);
    if (isRelease(tx)) released += tx.amount;
  }

  const subsidy = blockSubsidy(params, block.header.height);
  if (subsidy + fees > 0n) {
    const miner = view.get(block.header.miner);
    view.set(block.header.miner, { balance: miner.balance + subsidy + fees, nonce: miner.nonce });
  }
  return { accounts: view.accounts, burns: [...view.burns], keys: view.keys, subsidy, fees, released };
}

// The path a relayed transaction takes. `height` is the height of the block
// the transaction would go into, the next one. The signature is checked last,
// so a transaction that fails a cheap check never costs a signature check. It
// accepts exactly what applyBlock accepts in a block at that height. Tests
// pass their own sigCheck to count the calls.
export function checkTxAgainstState(
  params: Params,
  tx: Tx,
  state: StateReader,
  height: number,
  sigCheck: SigCheck = verifyTxSignature,
): void {
  checkTxShape(params, tx);
  checkTxEra(params, tx, height);
  applyTx(params, tx, new Overlay(state), sigCheck);
}
