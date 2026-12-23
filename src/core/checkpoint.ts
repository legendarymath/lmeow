import type { Bytes, Checkpoint, CheckpointKeyCert } from './types.ts';
import type { Params } from './params.ts';
import { HASH_BYTES, PUBKEY_BYTES, SIG_BYTES, lastFixedCheckpointHeight } from './params.ts';
import { Reader, Writer, fromHex, utf8 } from './bytes.ts';
import { tagged } from './hash.ts';
import { sign, verify } from './keys.ts';
import { founderKeys } from './genesis.ts';

function checkpointMessage(params: Params, height: number, blockId: Bytes, keySerial: number): Bytes {
  return tagged(
    'LMEOW-CHECKPOINT-v1',
    utf8(params.magic),
    new Writer().u64(height).finish(),
    blockId,
    new Writer().u32(keySerial).finish(),
  );
}

function certMessage(params: Params, serial: number, checkpointPubKey: Bytes, validFromHeight: number): Bytes {
  return tagged(
    'LMEOW-CKPT-KEY-v1',
    utf8(params.magic),
    new Writer().u32(serial).finish(),
    checkpointPubKey,
    new Writer().u64(validFromHeight).finish(),
  );
}

// Signed checkpoints and their certificates are signed with everyday keys.
// Two settings retire them:
//  - Once backupSwitchHeight is set, no signed checkpoint counts at any
//    height. The node cannot tell an old honest signature from a new forged
//    one, so it trusts none. This goes by the setting, not by the node's best
//    block, so a node that syncs from the first block is covered too.
//  - A signed checkpoint at or below the last fixed checkpoint does not count.
//    The fixed checkpoint already settles that part of the chain.

// The first height that can have a signed checkpoint.
export function firstCheckpointHeight(params: Params): number {
  return lastFixedCheckpointHeight(params) + 1;
}

// The last height that can have a signed checkpoint, or 0 when none can.
export function lastCheckpointHeight(params: Params): number {
  return params.backupSwitchHeight === null ? params.checkpointEndHeight : 0;
}

export function checkpointsActiveAt(params: Params, height: number): boolean {
  return height >= firstCheckpointHeight(params) && height <= lastCheckpointHeight(params);
}

// True when some height can still have a signed checkpoint. When false, a
// node takes no signed checkpoint and no certificate, and a signer signs none.
export function signedCheckpointsOpen(params: Params): boolean {
  return firstCheckpointHeight(params) <= lastCheckpointHeight(params);
}

// The fixed checkpoints as (height, block id). Throws when the list in the
// settings is not well formed, so a typing mistake stops the program at start.
export function fixedCheckpoints(params: Params): { height: number; blockId: Bytes }[] {
  const out: { height: number; blockId: Bytes }[] = [];
  let last = 0;
  for (const f of params.fixedCheckpoints) {
    if (!Number.isSafeInteger(f.height) || f.height <= last) {
      throw new Error(`fixed checkpoint heights must be whole numbers that rise, starting above 0 (found ${f.height} after ${last})`);
    }
    if (!/^[0-9a-f]{64}$/.test(f.idHex)) throw new Error(`fixed checkpoint at height ${f.height}: the block id must be 64 lower case hex characters`);
    out.push({ height: f.height, blockId: fromHex(f.idHex) });
    last = f.height;
  }
  return out;
}

// The block id the program insists on at this height, or undefined.
export function fixedCheckpointAt(params: Params, height: number): Bytes | undefined {
  for (const f of params.fixedCheckpoints) if (f.height === height) return fromHex(f.idHex);
  return undefined;
}

export function signCheckpoint(params: Params, secretKey: Bytes, keySerial: number, height: number, blockId: Bytes): Checkpoint {
  if (blockId.length !== HASH_BYTES) throw new Error(`blockId must be ${HASH_BYTES} bytes`);
  return { height, blockId, keySerial, signature: sign(checkpointMessage(params, height, blockId, keySerial), secretKey) };
}

// True when the checkpoint is in the checkpoint range, was signed by the
// certified key, and the certificate itself is signed by the master key.
export function verifyCheckpoint(params: Params, cp: Checkpoint, cert: CheckpointKeyCert): boolean {
  if (!checkpointsActiveAt(params, cp.height)) return false;
  if (cp.keySerial !== cert.serial || cp.height < cert.validFromHeight) return false;
  if (cp.blockId.length !== HASH_BYTES) return false;
  if (!verifyCert(params, cert, founderKeys(params).masterPubKey)) return false;
  return verify(cp.signature, checkpointMessage(params, cp.height, cp.blockId, cp.keySerial), cert.checkpointPubKey);
}

export function signCert(params: Params, masterSecretKey: Bytes, serial: number, checkpointPubKey: Bytes, validFromHeight: number): CheckpointKeyCert {
  if (checkpointPubKey.length !== PUBKEY_BYTES) throw new Error(`checkpointPubKey must be ${PUBKEY_BYTES} bytes`);
  const signature = sign(certMessage(params, serial, checkpointPubKey, validFromHeight), masterSecretKey);
  return { serial, checkpointPubKey, validFromHeight, signature };
}

export function verifyCert(params: Params, cert: CheckpointKeyCert, masterPubKey: Bytes): boolean {
  if (cert.checkpointPubKey.length !== PUBKEY_BYTES) return false;
  return verify(cert.signature, certMessage(params, cert.serial, cert.checkpointPubKey, cert.validFromHeight), masterPubKey);
}

export function serializeCheckpoint(cp: Checkpoint): Bytes {
  return new Writer().u64(cp.height).bytes(cp.blockId).u32(cp.keySerial).bytes(cp.signature).finish();
}

export function parseCheckpoint(b: Bytes): Checkpoint {
  const r = new Reader(b);
  const cp = { height: r.u64n(), blockId: r.bytes(HASH_BYTES), keySerial: r.u32(), signature: r.bytes(SIG_BYTES) };
  r.assertDone();
  return cp;
}

export function serializeCert(c: CheckpointKeyCert): Bytes {
  return new Writer().u32(c.serial).bytes(c.checkpointPubKey).u64(c.validFromHeight).bytes(c.signature).finish();
}

export function parseCert(b: Bytes): CheckpointKeyCert {
  const r = new Reader(b);
  const c = { serial: r.u32(), checkpointPubKey: r.bytes(PUBKEY_BYTES), validFromHeight: r.u64n(), signature: r.bytes(SIG_BYTES) };
  r.assertDone();
  return c;
}
