// Tests for the rules around wallet creation that came out of the 2026 wallet
// losses: public phrases, weak passwords, weak key stretching and the self check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIN_DISTINCT_WORDS, assertKeySelfCheck, distinctWords, getParams, isValidMnemonic, newMnemonic, utf8 } from '../core/index.ts';
import { InputError } from './amount.ts';
import { MIN_PASSWORD, MIN_SCRYPT_N, checkPassword, encryptKeystore, unlockKeystore } from './keystore.ts';

const regtest = getParams('regtest');
const testnet = getParams('testnet');
const FAST = { N: 1 << 12, r: 8, p: 1 };
const OK = { N: MIN_SCRYPT_N, r: 8, p: 1 };
const PASSWORD = 'maple tractor 47 violin';
const ABANDON = `${'abandon '.repeat(23)}art`;
const PUBLIC_RANDOM_LOOKING =
  'hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length';

test('a new phrase is 24 valid words, passes the repeat rule and differs from the next one', () => {
  const a = newMnemonic();
  const b = newMnemonic();
  assert.equal(a.split(' ').length, 24);
  assert.ok(isValidMnemonic(a));
  assert.ok(distinctWords(a) >= MIN_DISTINCT_WORDS);
  assert.notEqual(a, b);
});

test('typed input is accepted for a new phrase and the phrase is still valid', () => {
  const a = newMnemonic(utf8('3 1 6 6 2 5 4 1 1 3 6 2'));
  assert.ok(isValidMnemonic(a));
});

test('the key self check passes on this build', () => {
  assertKeySelfCheck();
});

test('200 new phrases are all different', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) seen.add(newMnemonic());
  assert.equal(seen.size, 200);
});

test('a public test phrase is refused outside regtest and accepted on regtest', () => {
  assert.throws(() => encryptKeystore(testnet, ABANDON, PASSWORD, OK), (e: Error) => e instanceof InputError && /public/.test(e.message));
  assert.throws(() => encryptKeystore(testnet, PUBLIC_RANDOM_LOOKING, PASSWORD, OK), (e: Error) => e instanceof InputError && /public/.test(e.message));
  assert.ok(encryptKeystore(regtest, ABANDON, PASSWORD, FAST).address.startsWith('rlmeow1'));
});

test('a valid phrase that repeats words is refused outside regtest', () => {
  // Valid BIP39 checksum, 9 different words. Not on the public list by hash in this spelling of the test, so the repeat rule must catch it.
  const repeated = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless';
  assert.ok(isValidMnemonic(repeated));
  assert.throws(() => encryptKeystore(testnet, repeated, PASSWORD, OK), InputError);
});

test('a fresh phrase is accepted on testnet and unlocks to the same address', () => {
  const phrase = newMnemonic();
  const ks = encryptKeystore(testnet, phrase, PASSWORD, OK);
  assert.ok(ks.address.startsWith('tlmeow1'));
  unlockKeystore(testnet, ks, PASSWORD);
});

test('weak passwords are refused', () => {
  assert.equal(MIN_PASSWORD, 12);
  assert.throws(() => checkPassword('short pass1'), InputError);
  assert.throws(() => checkPassword('123456789012345'), InputError);
  assert.throws(() => checkPassword('aaaaaaaabbbbbbbb'), InputError);
  assert.throws(() => checkPassword('Password1234'), InputError);
  assert.throws(() => checkPassword('correct horse battery staple'), InputError);
  checkPassword(PASSWORD);
});

test('a password built from words of the phrase is refused', () => {
  const phrase = newMnemonic();
  const w = phrase.split(' ');
  assert.throws(() => encryptKeystore(testnet, phrase, `${w[0]} ${w[5]} ${w[9]} ${w[14]}`, OK), (e: Error) => e instanceof InputError && /recovery phrase/.test(e.message));
});

test('weak key stretching is refused outside regtest, when writing and when opening', () => {
  const phrase = newMnemonic();
  assert.throws(() => encryptKeystore(testnet, phrase, PASSWORD, FAST), InputError);
  // A file with weak stretching, as a test tool could write it.
  const weak = { ...encryptKeystore(regtest, phrase, PASSWORD, FAST), network: 'testnet' as const };
  assert.throws(() => unlockKeystore(testnet, weak, PASSWORD), (e: Error) => e instanceof InputError && /weak password protection/.test(e.message));
});
