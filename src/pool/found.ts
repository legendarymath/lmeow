// The pool's own found blocks for the owner's alarm station, further back than the 10 rows of
// recentBlocks in the stats answer. Pure: reads only what it is given and never throws.

export const FOUND_WINDOW = 300;

// The block columns this reads, as the ledger's blocks table stores them.
export interface FoundRow {
  height: unknown;
  block_id: unknown;
  status: unknown;
}

// Statuses kept: pending and credited are on the best chain as far as the ledger knows.
// submitted is kept too. It is a block whose node answer never came, and the ledger deletes it
// on a clear refusal, so the ledger does not know it to be off the best chain.
// Left out: orphaned, the one status the ledger gives a block it knows to be off the best chain.
// A given up block (an 'orphan' row in the final table) keeps the status orphaned, so it is left
// out by the same rule. Any other status string is a bad row and is left out.
const KEPT = new Set(['pending', 'credited', 'submitted']);

// At most 300 pairs [height, id in lower case hex], newest first, only heights above
// tip minus 300 and not above the tip.
export function foundPairs(rows: readonly FoundRow[], tipHeight: number): [number, string][] {
  if (!Number.isSafeInteger(tipHeight) || tipHeight < 0) return [];
  const low = tipHeight - FOUND_WINDOW;
  const out: [number, string][] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (typeof r !== 'object' || r === null) continue;
    const h = r.height;
    const id = r.block_id;
    if (typeof h !== 'number' || !Number.isSafeInteger(h) || h <= low || h > tipHeight) continue;
    if (typeof id !== 'string' || !/^[0-9a-fA-F]{64}$/.test(id)) continue;
    if (typeof r.status !== 'string' || !KEPT.has(r.status)) continue;
    const lower = id.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push([h, lower]);
  }
  out.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return out.slice(0, FOUND_WINDOW);
}
