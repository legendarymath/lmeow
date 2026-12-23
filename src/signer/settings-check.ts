import { encodeAddress, toHex } from '../core/index.ts';
import type { Bytes, Params } from '../core/index.ts';
import type { KeyRole } from './keyfile.ts';

// Compares a founder key with the founder settings of one network in
// params.ts. A wrong master key there means no checkpoint ever verifies. A
// wrong reserve address there locks the whole premine for good, because no
// key can sign for it. So this runs before a network's first block is made.
export interface SettingsVerdict {
  // 'match': the setting names this key. 'unset': the setting is still empty.
  // 'mismatch': the setting names something else. 'none': this role has no setting.
  result: 'match' | 'unset' | 'mismatch' | 'none';
  lines: string[];
}

// The test networks run on public developer keys while their settings are empty.
function unsetLine(params: Params, setting: string): string {
  return params.name === 'main'
    ? `main has no ${setting} in params.ts yet. This key's value is:`
    : `${params.name} runs on the public developer keys while ${setting} is empty in params.ts. This key's value would be:`;
}

export function checkSettings(params: Params, role: KeyRole, publicKey: Bytes, address?: Bytes): SettingsVerdict {
  if (role === 'checkpoint') {
    return { result: 'none', lines: ['A checkpoint key has no setting in params.ts. It is named by a certificate from the master key.'] };
  }
  if (role === 'master') {
    const mine = toHex(publicKey);
    const theirs = params.masterPubKeyHex;
    if (theirs === null) return { result: 'unset', lines: [unsetLine(params, 'masterPubKeyHex'), mine] };
    if (theirs.toLowerCase() === mine) return { result: 'match', lines: [`masterPubKeyHex of ${params.name} matches this key file.`] };
    return {
      result: 'mismatch',
      lines: [
        `masterPubKeyHex of ${params.name} does NOT match this key file.`,
        `params.ts starts with ${theirs.slice(0, 32)} and this key starts with ${mine.slice(0, 32)}.`,
        'With this setting no checkpoint from this key would ever count. Fix params.ts before the first block is made.',
      ],
    };
  }
  if (!address) throw new Error('a reserve key needs its address for this check');
  const mine = encodeAddress(params, address);
  const theirs = params.reserveAddress;
  if (theirs === null) return { result: 'unset', lines: [unsetLine(params, 'reserveAddress'), mine] };
  if (theirs.trim().toLowerCase() === mine) return { result: 'match', lines: [`reserveAddress of ${params.name} matches this key file.`] };
  return {
    result: 'mismatch',
    lines: [
      `reserveAddress of ${params.name} does NOT match this key file.`,
      `params.ts says ${theirs}`,
      `this key is    ${mine}`,
      'With this setting the premine would sit on an address that no key can spend from. Fix params.ts before the first block is made.',
    ],
  };
}
