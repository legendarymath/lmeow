import type { BlockHeader } from './types.ts';
import type { Params } from './params.ts';

// Dogecoin's rule (DigiShield), docs/SPEC.md "### Difficulty" and rattle/RULES.md Part E.
// prevHeaders are oldest first.

// The time the last block of the window w took, read against the highest timestamp before it
// in the window. w holds at least two headers. Dogecoin reads it as w[n] minus w[n - 1]. That
// reading lets a miner gain by stamping one block ahead and the next one back, which is why
// this chain differs here. Exported for the tests of Part E (E6, E9).
export function readBlockTime(w: BlockHeader[]): number {
  const n = w.length - 1;
  let seen = w[0].timestamp;
  for (let i = 1; i < n; i++) if (w[i].timestamp > seen) seen = w[i].timestamp;
  return Math.max(1, w[n].timestamp - seen);
}

// Dogecoin's amplitude filter of 8 and its limits T - T/4 and T + T/2. time is at least 1.
function dampedTime(t: number, time: number): bigint {
  const T = BigInt(t);
  const x = BigInt(time);
  const raw = x >= T ? T + (x - T) / 8n : T - (T - x) / 8n;
  const lo = T - T / 4n;
  const hi = T + T / 2n;
  return raw < lo ? lo : raw > hi ? hi : raw;
}

export function nextDifficulty(params: Params, prevHeaders: BlockHeader[]): bigint {
  if (prevHeaders.length === 0) return params.genesisDifficulty;
  const last = prevHeaders[prevHeaders.length - 1];
  const n = Math.min(params.difficultyWindow, prevHeaders.length - 1);
  if (n < 1) return last.difficulty;

  const w = prevHeaders.slice(prevHeaders.length - n - 1);
  const m = dampedTime(params.targetBlockTime, readBlockTime(w));
  const next = (last.difficulty * BigInt(params.targetBlockTime)) / m;
  return next < params.minDifficulty ? params.minDifficulty : next;
}

export function medianTimePast(params: Params, prevHeaders: BlockHeader[]): number {
  if (prevHeaders.length === 0) throw new Error('medianTimePast needs at least one header');
  const times = prevHeaders
    .slice(-params.medianTimeSpan)
    .map((h) => h.timestamp)
    .sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}
