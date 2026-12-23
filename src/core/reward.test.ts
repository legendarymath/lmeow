import test from 'node:test';
import assert from 'node:assert/strict';
import { COIN, getParams } from './params.ts';
import { blockSubsidy, maxSupply, minedSupplyAt } from './reward.ts';

const params = getParams('regtest');
const base = 9_999n * COIN;

test('subsidy at key heights', () => {
  assert.equal(blockSubsidy(params, 0), 0n);
  assert.equal(blockSubsidy(params, 1), (base * 2n) / 20_160n);
  assert.equal(blockSubsidy(params, 20_159), base);
  assert.equal(blockSubsidy(params, 20_160), base);
  assert.equal(blockSubsidy(params, 2_099_999), base);
  assert.equal(blockSubsidy(params, 2_100_000), base >> 1n);
  assert.equal(blockSubsidy(params, 4_200_000), base >> 2n);
  assert.equal(blockSubsidy(params, 63 * 2_100_000), base >> 63n);
  assert.equal(blockSubsidy(params, 64 * 2_100_000), 0n);
  assert.equal(blockSubsidy(params, 200 * 2_100_000), 0n);
});

test('minedSupplyAt equals a brute force sum for the first 30,000 heights', () => {
  let total = 0n;
  for (let h = 0; h <= 30_000; h++) {
    total += blockSubsidy(params, h);
    assert.equal(minedSupplyAt(params, h), total, `height ${h}`);
  }
});

test('minedSupplyAt across a halving boundary', () => {
  const start = 2_099_990;
  let total = minedSupplyAt(params, start);
  for (let h = start + 1; h <= 2_100_010; h++) {
    total += blockSubsidy(params, h);
    assert.equal(minedSupplyAt(params, h), total, `height ${h}`);
  }
  const era0 = minedSupplyAt(params, 2_099_999);
  const era1 = minedSupplyAt(params, 4_199_999) - era0;
  assert.equal(era1, (base >> 1n) * 2_100_000n);
});

test('maxSupply is premine plus everything mining ever pays', () => {
  const max = maxSupply(params);
  assert.equal(max, params.premine + minedSupplyAt(params, 1_000_000_000));
  assert.equal(minedSupplyAt(params, 64 * 2_100_000), minedSupplyAt(params, 64 * 2_100_000 - 1));
  assert.equal(max, maxSupply(getParams('main')));
  const whole = max / COIN;
  const frac = (max % COIN).toString().padStart(8, '0');
  console.log(`maxSupply = ${max} paws = ${whole}.${frac} LMEOW`);
  assert.ok(max > 91_000_000_000n * COIN && max < 93_000_000_000n * COIN);
});
