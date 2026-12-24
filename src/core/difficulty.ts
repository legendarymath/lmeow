import type { BlockHeader } from './types.ts';
import type { Params } from './params.ts';
import { GUARD_GRACE_T, GUARD_STEP_T, auxEraAt } from './params.ts';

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

// The guard, docs/design/MERGED_MINING.md section 8. It applies from auxSwitchHeight on. Below that
// height the required difficulty is nextDifficulty, whatever the timestamp says. Whole numbers only.

// top is the highest timestamp among the same last n + 1 previous headers as nextDifficulty, with
// n = min(difficultyWindow, count - 1), difficultyWindow being 90. With one previous header that is
// the header itself. A node that syncs from headers alone reads the same headers whatever number
// of headers its caller hands in.
function guardTop(params: Params, prevHeaders: BlockHeader[]): number {
  const n = Math.min(params.difficultyWindow, prevHeaders.length - 1);
  let top = prevHeaders[prevHeaders.length - 1 - n].timestamp;
  for (let i = prevHeaders.length - n; i < prevHeaders.length; i++) {
    if (prevHeaders[i].timestamp > top) top = prevHeaders[i].timestamp;
  }
  return top;
}

// The number of halvings for this timestamp, 0 while the silence is shorter than GRACE + STEP.
function guardSteps(params: Params, prevHeaders: BlockHeader[], timestamp: number): bigint {
  const T = BigInt(params.targetBlockTime);
  const gap = BigInt(timestamp) - BigInt(guardTop(params, prevHeaders));
  if (gap < BigInt(GUARD_GRACE_T + GUARD_STEP_T) * T) return 0n;
  return (gap - BigInt(GUARD_GRACE_T) * T) / (BigInt(GUARD_STEP_T) * T);
}

function guarded(params: Params, base: bigint, k: bigint): bigint {
  // A base at or below the minimum stays as it is. The guard never raises a difficulty.
  if (base <= params.minDifficulty) return base;
  if (k >= 128n) return params.minDifficulty;
  const d = base >> k;
  return d < params.minDifficulty ? params.minDifficulty : d;
}

// The difficulty a new header at this height with its own timestamp must carry.
export function requiredDifficulty(params: Params, prevHeaders: BlockHeader[], height: number, timestamp: number): bigint {
  const base = nextDifficulty(params, prevHeaders);
  if (!auxEraAt(params, height)) return base;
  // No previous header: the first block of a chain. There is no silence to measure.
  if (prevHeaders.length === 0) return base;
  return guarded(params, base, guardSteps(params, prevHeaders, timestamp));
}

// The first timestamp above this one at which requiredDifficulty gives another answer, or null
// when it never changes again. Nodes, pools and miners use it to know how long a job stays valid.
export function difficultyStepEnd(params: Params, prevHeaders: BlockHeader[], height: number, timestamp: number): number | null {
  if (!auxEraAt(params, height) || prevHeaders.length === 0) return null;
  const base = nextDifficulty(params, prevHeaders);
  const k = guardSteps(params, prevHeaders, timestamp);
  if (guarded(params, base, k) <= params.minDifficulty) return null;
  const T = BigInt(params.targetBlockTime);
  const top = BigInt(guardTop(params, prevHeaders));
  return Number(top + (BigInt(GUARD_GRACE_T) + BigInt(GUARD_STEP_T) * (k + 1n)) * T);
}

export function medianTimePast(params: Params, prevHeaders: BlockHeader[]): number {
  if (prevHeaders.length === 0) throw new Error('medianTimePast needs at least one header');
  const times = prevHeaders
    .slice(-params.medianTimeSpan)
    .map((h) => h.timestamp)
    .sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}
