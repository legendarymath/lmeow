// Amounts are read from the text of the JSON number, never through a floating point value.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COIN, encodeAddress, getParams, keyFromMnemonic, newMnemonic } from '../core/index.ts';
import { JsonNum, parseJson, writeJson, Coin } from './json.ts';
import { RpcError } from './errors.ts';
import { amountFromValue } from './wallet.ts';
import { rig, RpcFault } from './testing/harness.ts';

const regtest = getParams('regtest');
const amt = (text: string) => amountFromValue(regtest, new JsonNum(text));

function refused(text: string | unknown, code: number): void {
  assert.throws(
    () => amountFromValue(regtest, typeof text === 'string' ? new JsonNum(text) : (text as any)),
    (e: unknown) => e instanceof RpcError && e.code === code,
    String(text),
  );
}

test('amount border: zero', () => {
  assert.equal(amt('0'), 0n);
  assert.equal(amt('0.00000000'), 0n);
  assert.equal(amt('-0'), 0n);
});

test('amount border: one paw', () => {
  assert.equal(amt('0.00000001'), 1n);
  assert.equal(amt('1e-8'), 1n);
  assert.equal(amt('1E-8'), 1n);
  assert.equal(amt('0.1e-7'), 1n);
});

test('amount border: eight decimals are exact', () => {
  assert.equal(amt('12345678.12345678'), 1_234_567_812_345_678n);
  assert.equal(amt('0.99999999'), 99_999_999n);
  assert.equal(amountFromValue(regtest, '2.5'), 250_000_000n);
});

test('amount border: nine decimals are refused with -3 Invalid amount, as Dogecoin answers', () => {
  refused('0.000000001', -3);
  refused('1.123456789', -3);
  refused('1e-9', -3);
  refused('0.5e-8', -3);
  refused('1.000000001', -3);
  // A ninth decimal that is zero changes nothing, as in Dogecoin's ParseFixedPoint.
  assert.equal(amt('1.000000000'), COIN);
});

test('amount border: exponent forms', () => {
  assert.equal(amt('1e0'), COIN);
  assert.equal(amt('1e2'), 100n * COIN);
  assert.equal(amt('1E+2'), 100n * COIN);
  assert.equal(amt('0.1e1'), COIN);
  assert.equal(amt('15e-1'), 150_000_000n);
  refused('1e999', -3);
  refused('1e-999', -3);
});

test('amount border: above 2^53 paws the value stays exact', () => {
  // 2^53 + 1 paws. Through a floating point value this would read as 2^53.
  assert.equal(amt('90071992.54740993'), 9_007_199_254_740_993n);
  assert.notEqual(Number('90071992.54740993') * 1e8, 9_007_199_254_740_993);
  const parsed = parseJson('{"a":90071992.54740993}') as Record<string, JsonNum>;
  assert.equal(amountFromValue(regtest, parsed.a), 9_007_199_254_740_993n);
  assert.equal(amt('50000000000.00000001'), 5_000_000_000_000_000_001n);
});

test('amount border: what is not an amount', () => {
  refused('-1', -3);
  refused('-0.00000001', -3);
  refused(true, -3);
  refused(null, -3);
  refused([], -3);
  assert.throws(() => amountFromValue(regtest, 'abc'), (e: unknown) => e instanceof RpcError && e.code === -3);
  assert.throws(() => amountFromValue(regtest, '1.5.5'), (e: unknown) => e instanceof RpcError && e.code === -3);
  refused('9'.repeat(65), -3);
  // At most 64 characters, even for a value that would read as zero.
  refused('0.' + '0'.repeat(70), -3);
  // An exponent that would make a number of trillions of digits is refused before any arithmetic.
  refused('0e9000000000000', -3);
  // More than every coin there can ever be.
  refused('1e30', -3);
});

test('amounts are written with eight decimals and no rounding', () => {
  assert.equal(writeJson({ a: new Coin(9_007_199_254_740_993n) }), '{"a":90071992.54740993}');
  assert.equal(writeJson(new Coin(-1n)), '-0.00000001');
  assert.equal(writeJson(new Coin(0n)), '0.00000000');
});

test('amount over the wire: nine decimals give -3, a huge exact amount gives -6', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, 1000n * COIN);
    const to = encodeAddress(r.params, keyFromMnemonic(newMnemonic()).address);
    const nine = `{"id":1,"method":"sendtoaddress","params":["${to}",1.000000001]}`;
    assert.deepEqual((await r.call('sendtoaddress', nine)).reply.error, { code: -3, message: 'Invalid amount' });
    const huge = `{"id":1,"method":"sendtoaddress","params":["${to}",90071992.54740993]}`;
    const { reply } = await r.call('sendtoaddress', huge);
    assert.deepEqual(reply.error, { code: -6, message: 'Account has insufficient funds' });
    const exp = `{"id":1,"method":"sendtoaddress","params":["${to}",1e-8]}`;
    assert.match((await r.call('sendtoaddress', exp)).reply.result, /^[0-9a-f]{64}$/);
    // The transfer goes to the node after the answer.
    await r.bridge.wallet.idle();
    assert.equal(r.node.mempool[0].amount, 1n);
    await assert.rejects(r.rpc('sendtoaddress', to, 0), (e: unknown) => e instanceof RpcFault && e.code === -3);
  } finally {
    await r.close();
  }
});
