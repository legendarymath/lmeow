export interface VardiffWindow {
  difficulty: number;
  since: number;
  shares: number;
}

export interface VardiffRules {
  targetSeconds: number;
  minDifficulty: number;
  maxDifficulty: number;
}

const SHARES_PER_WINDOW = 6;
// A mining machine can start a million times too easy, so a step may climb a
// long way. Going down stays gentle so one quiet minute does not flood the pool.
const MAX_UP = 256;
const MAX_DOWN = 4;

// Returns the next difficulty when the window is full, or null while it is
// still collecting. A full window is six shares, or three target intervals.
// Changes under 20 percent are ignored so a steady miner keeps its job.
// Round 9 (F11): the one rule for every share difficulty the pool sets. The block's difficulty
// always caps it, also when the block is below the floor: a share difficulty above the block's makes
// a Stratum miner hold back every block solution between the two targets.
export function capShareDifficulty(d: number, minDifficulty: number, blockDifficulty: number): number {
  return Math.min(blockDifficulty, Math.max(minDifficulty, d));
}

export function retarget(w: VardiffWindow, nowMs: number, r: VardiffRules): number | null {
  const elapsed = Math.max(1, nowMs - w.since);
  if (w.shares < SHARES_PER_WINDOW && elapsed < r.targetSeconds * 3000) return null;

  let next = (w.difficulty * w.shares * r.targetSeconds * 1000) / elapsed;
  next = Math.min(next, w.difficulty * MAX_UP);
  next = Math.max(next, w.difficulty / MAX_DOWN);
  next = capShareDifficulty(next, r.minDifficulty, r.maxDifficulty);
  // Rounding to 6 digits may not lift the answer over the ceiling or under the floor. The ceiling wins.
  next = capShareDifficulty(Number(next.toPrecision(6)), r.minDifficulty, r.maxDifficulty);
  const ratio = next / w.difficulty;
  // The dead band keeps the old difficulty only while it is inside the floor and the ceiling.
  // A share difficulty above the block's would make a miner hold back block solutions.
  const inside = w.difficulty === capShareDifficulty(w.difficulty, r.minDifficulty, r.maxDifficulty);
  return inside && ratio > 0.8 && ratio < 1.25 ? w.difficulty : next;
}
