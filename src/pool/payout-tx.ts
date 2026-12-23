import { backupEraAt, backupKeyHash, everydayKeyHash, minFeeForTx, signPayment } from '../core/index.ts';
import type { Params, Tx, WalletKey } from '../core/index.ts';

// Type 0 carries the 1,952 byte public key. Type 2 is valid once the chain has
// stored that key, which the pool's first type 0 does. Type 3 is the only
// transfer of the backup era. It carries the backup key and a 16,224 byte signature.
export type PayoutKind = 0 | 2 | 3;

// The kind for a block at `height`, the node's tip plus 1.
export function payoutKind(params: Params, height: number, keyKnown: boolean): PayoutKind {
  if (backupEraAt(params, height)) return 3;
  return keyKnown ? 2 : 0;
}

function unsigned(kind: PayoutKind, key: WalletKey, nonce: number, to: Uint8Array): Tx {
  const base = { version: 1 as const, nonce, to, amount: 0n, fee: 0n, memo: new Uint8Array(0), signature: new Uint8Array(0) };
  if (kind === 2) return { ...base, type: 2, from: key.address };
  if (kind === 3) return { ...base, type: 3, fromKeyHash: everydayKeyHash(key.publicKey), fromBackupPubKey: key.backupPublicKey };
  return { ...base, type: 0, fromPubKey: key.publicKey, fromBackupHash: backupKeyHash(key.backupPublicKey) };
}

// The minimum fee depends only on the size, and a payout's size depends only on its kind.
export function payoutFee(params: Params, key: WalletKey, kind: PayoutKind): bigint {
  return minFeeForTx(params, unsigned(kind, key, 0, new Uint8Array(32)));
}

// The fee comes out of the payout: the miner receives balance minus fee.
// `height` is the height of the block meant to hold it. A type 3 takes a few seconds to sign.
export function signPayout(
  params: Params,
  key: WalletKey,
  kind: PayoutKind,
  height: number,
  nonce: number,
  to: Uint8Array,
  balance: bigint,
): { tx: Tx; fee: bigint } {
  const fee = minFeeForTx(params, unsigned(kind, key, nonce, to));
  const tx = signPayment(params, key, { height, keyKnown: kind === 2 }, { nonce, to, amount: balance - fee, fee });
  if (tx.type !== kind) throw new Error(`a type ${kind} payout was planned for height ${height}, but the rules give type ${tx.type}`);
  return { tx, fee };
}
