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
export function retarget(w: VardiffWindow, nowMs: number, r: VardiffRules): number | null {
  const elapsed = Math.max(1, nowMs - w.since);
  if (w.shares < SHARES_PER_WINDOW && elapsed < r.targetSeconds * 3000) return null;

  let next = (w.difficulty * w.shares * r.targetSeconds * 1000) / elapsed;
  next = Math.min(next, w.difficulty * MAX_UP);
  next = Math.max(next, w.difficulty / MAX_DOWN);
  next = Math.min(next, r.maxDifficulty);
  next = Math.max(next, r.minDifficulty);
  next = Number(next.toPrecision(6));
  const ratio = next / w.difficulty;
  return ratio > 0.8 && ratio < 1.25 ? w.difficulty : next;
}
