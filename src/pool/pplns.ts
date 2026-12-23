export interface WeightedShare {
  address: string;
  difficulty: bigint;
}

export interface Split {
  fee: bigint;
  credits: Map<string, bigint>;
}

// Credits plus fee always equal the reward exactly. Paws left over by integer
// division go one each to the largest remainders, ties broken by address so
// every restart computes the same split.
export function splitReward(reward: bigint, feeBps: number, shares: WeightedShare[]): Split {
  const weights = new Map<string, bigint>();
  let total = 0n;
  for (const s of shares) {
    weights.set(s.address, (weights.get(s.address) ?? 0n) + s.difficulty);
    total += s.difficulty;
  }
  if (total === 0n) return { fee: reward, credits: new Map() };

  const fee = (reward * BigInt(feeBps)) / 10_000n;
  const pot = reward - fee;
  const rows = [...weights].map(([address, w]) => ({ address, amount: (pot * w) / total, rem: (pot * w) % total }));
  let left = pot - rows.reduce((a, r) => a + r.amount, 0n);
  rows.sort((a, b) => (a.rem === b.rem ? (a.address < b.address ? -1 : 1) : a.rem > b.rem ? -1 : 1));
  for (const r of rows) {
    if (left === 0n) break;
    r.amount += 1n;
    left -= 1n;
  }
  const credits = new Map<string, bigint>();
  for (const r of rows) if (r.amount > 0n) credits.set(r.address, r.amount);
  return { fee, credits };
}
