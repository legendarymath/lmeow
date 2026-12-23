import type { Params } from './params.ts';

const LAST_ERA = 64;

export function blockSubsidy(params: Params, height: number): bigint {
  if (height <= 0) return 0n;
  const era = Math.floor(height / params.halvingInterval);
  if (era >= LAST_ERA) return 0n;
  const base = params.blockReward >> BigInt(era);
  if (height < params.slowStartBlocks) return (base * BigInt(height + 1)) / BigInt(params.slowStartBlocks);
  return base;
}

// Sum of blockSubsidy over heights 1..k for k inside the slow start, cached
// per params object as a prefix table so repeated calls cost one lookup.
const rampTables = new WeakMap<Params, bigint[]>();

function rampPrefix(params: Params, k: number): bigint {
  let table = rampTables.get(params);
  if (!table) {
    table = [0n];
    let total = 0n;
    for (let h = 1; h < params.slowStartBlocks; h++) {
      total += blockSubsidy(params, h);
      table.push(total);
    }
    rampTables.set(params, table);
  }
  return table[k];
}

export function minedSupplyAt(params: Params, height: number): bigint {
  if (height <= 0) return 0n;
  const ramp = Math.min(height, params.slowStartBlocks - 1);
  let total = rampPrefix(params, ramp);
  let h = ramp + 1;
  while (h <= height) {
    const era = Math.floor(h / params.halvingInterval);
    if (era >= LAST_ERA) break;
    const eraEnd = Math.min(height, (era + 1) * params.halvingInterval - 1);
    total += (params.blockReward >> BigInt(era)) * BigInt(eraEnd - h + 1);
    h = eraEnd + 1;
  }
  return total;
}

export function maxSupply(params: Params): bigint {
  return params.premine + minedSupplyAt(params, LAST_ERA * params.halvingInterval);
}
