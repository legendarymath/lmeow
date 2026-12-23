import { sha3_256 } from '@noble/hashes/sha3.js';
import type { Bytes } from './types.ts';
import { HASH_BYTES } from './params.ts';
import { Writer, concat, utf8 } from './bytes.ts';
import { ConsensusError } from './errors.ts';

export function sha3(data: Bytes): Bytes {
  return sha3_256(data);
}

// The bytes a tagged hash is taken over: the tag's length and the tag, then
// every part with its length in front. Two different lists of parts, or two
// different tags, never give the same bytes.
export function taggedInput(tag: string, ...parts: Bytes[]): Bytes {
  if (!/^[\x21-\x7e]{1,255}$/.test(tag)) throw new Error(`a hash tag must be 1 to 255 printable ASCII characters without spaces: ${JSON.stringify(tag)}`);
  const w = new Writer().u8(tag.length).bytes(utf8(tag));
  for (const part of parts) w.varBytes(part);
  return w.finish();
}

export function tagged(tag: string, ...parts: Bytes[]): Bytes {
  return sha3_256(taggedInput(tag, ...parts));
}

export function merkleRoot(ids: Bytes[]): Bytes {
  if (ids.length === 0) return new Uint8Array(HASH_BYTES);
  for (const id of ids) {
    if (id.length !== HASH_BYTES) throw new ConsensusError('bad-tx-id', `tx id must be ${HASH_BYTES} bytes`);
  }
  let level = ids;
  while (level.length > 1) {
    const next: Bytes[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const right = i + 1 < level.length ? level[i + 1] : level[i];
      next.push(sha3_256(concat(level[i], right)));
    }
    level = next;
  }
  return level[0];
}
