// The door note rule of the wallet (docs/SPEC.md 13.8). A note that starts with
// lmeow-door: must be one the door's reader counts (13.3 rule 3), the wallet must
// know the vault of its network, and the payment must go to the vault. A payment
// to the vault must carry such a note.
// The Solana wallet address is read with base58 and the ed25519 point check,
// the same test PublicKey.isOnCurve makes, so Solana's own library is never loaded.
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import type { Bytes, Params } from '../core/index.ts';
import { decodeAddress, encodeAddress, equal, founderKeys } from '../core/index.ts';
import { InputError } from './amount.ts';
import { DOOR_VAULT } from './door-vault.ts';

export const DOOR_NOTE_PREFIX = 'lmeow-door:';

export interface DoorPayment {
  wallet: string;
}

function startsWithPrefix(memo: Bytes): boolean {
  if (memo.length < DOOR_NOTE_PREFIX.length) return false;
  for (let i = 0; i < DOOR_NOTE_PREFIX.length; i++) if (memo[i] !== DOOR_NOTE_PREFIX.charCodeAt(i)) return false;
  return true;
}

function isSolanaWallet(text: string): boolean {
  if (text.length < 32 || text.length > 44) return false;
  let bytes: Uint8Array;
  try {
    bytes = base58.decode(text);
  } catch {
    return false;
  }
  if (bytes.length !== 32 || base58.encode(bytes) !== text) return false;
  try {
    ed25519.Point.fromBytes(bytes);
    return true;
  } catch {
    return false;
  }
}

// null when the note is no door note. The Solana wallet when the door counts it. Otherwise false.
export function readDoorNote(memo: Bytes): string | false | null {
  if (!startsWithPrefix(memo)) return null;
  let text = '';
  for (const b of memo) {
    if (b < 0x20 || b > 0x7e) return false;
    text += String.fromCharCode(b);
  }
  const rest = text.slice(DOOR_NOTE_PREFIX.length);
  const colon = rest.indexOf(':');
  if (colon < 0 || rest.slice(0, colon) !== '1') return false;
  const wallet = rest.slice(colon + 1);
  return isSolanaWallet(wallet) ? wallet : false;
}

const FIX_IT = 'Fix it in src/wallet/door-vault.ts or in --door-vault.';

// The vault of this network: the override when one is given, else src/wallet/door-vault.ts. '' when not known.
// Read strictly, so a value with a capital letter or a space cannot switch the vault rules off.
export function doorVaultFor(params: Params, override?: string): string {
  if (override !== undefined && params.name === 'main') {
    throw new InputError('The vault address of the main network comes only from the wallet itself. Leave out --door-vault.');
  }
  const v = override ?? DOOR_VAULT[params.name];
  if (v === '' && override === undefined) return '';
  let hash: Bytes;
  try {
    hash = decodeAddress(params, v);
  } catch {
    hash = new Uint8Array(0);
  }
  if (hash.length === 0 || encodeAddress(params, hash) !== v) {
    throw new InputError(`The door's vault address is not an address of the ${params.name} network in its normal lower case form, so the wallet stops here. ${FIX_IT}`);
  }
  let reserve: Bytes;
  try {
    reserve = founderKeys(params).reserveAddress;
  } catch {
    throw new InputError(`The wallet cannot read the reserve address of the ${params.name} network, so it cannot check the door's vault address and stops here.`);
  }
  if (equal(hash, reserve)) {
    throw new InputError(`The door's vault address is the reserve address, so the wallet stops here. The vault must be another address. ${FIX_IT}`);
  }
  return v;
}

// Refuses a payment the door would not count. Returns what the review screen names.
export function checkDoorPayment(to: string, memo: Bytes, vault: string): DoorPayment | null {
  const wallet = readDoorNote(memo);
  if (wallet === null) {
    if (vault === '' || to !== vault) return null;
    if (memo.length === 0) {
      throw new InputError("The door would not count this payment. This address is the door's vault, and a payment to it needs the door note from the door page. This send has no note. Nothing was sent.");
    }
    throw new InputError("The door would not count this payment. This address is the door's vault, and a payment to it needs the door note from the door page. This note is not a door note. A door note starts with lmeow-door: in small letters with nothing before it. Nothing was sent.");
  }
  if (wallet === false) {
    throw new InputError('The door would not count this payment. Its note starts with lmeow-door: but is not a version 1 note with a Solana wallet address the door accepts. Nothing was sent.');
  }
  if (vault === '') {
    throw new InputError("This wallet cannot pay into the door yet. It does not know the door's vault address on this network. Nothing was sent.");
  }
  if (to !== vault) {
    throw new InputError('The door would not count this payment. It has a door note, and this address is not the vault of the door. Nothing was sent.');
  }
  return { wallet };
}
