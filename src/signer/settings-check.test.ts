import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeAddress, getParams, toHex, walletKeyFromSeed, keyFromSeed, tagged, utf8 } from '../core/index.ts';
import { checkSettings } from './settings-check.ts';

const main = { ...getParams('main'), masterPubKeyHex: null, reserveAddress: null };
const reserve = walletKeyFromSeed(tagged('LMEOW-TEST-SETTINGS', utf8('reserve')));
const other = walletKeyFromSeed(tagged('LMEOW-TEST-SETTINGS', utf8('other')));
const master = keyFromSeed(tagged('LMEOW-TEST-SETTINGS', utf8('master')));

test('the main network has no founder settings yet, and the check says what to put in', () => {
  const r = checkSettings(main, 'reserve', reserve.publicKey, reserve.address);
  assert.equal(r.result, 'unset');
  assert.equal(r.lines[1], encodeAddress(main, reserve.address));
  const m = checkSettings(main, 'master', master.publicKey);
  assert.equal(m.result, 'unset');
  assert.equal(m.lines[1], toHex(master.publicKey));
});

test('a reserve address that names this key matches, any other is a mismatch', () => {
  const set = { ...main, reserveAddress: encodeAddress(main, reserve.address), masterPubKeyHex: toHex(master.publicKey) };
  assert.equal(checkSettings(set, 'reserve', reserve.publicKey, reserve.address).result, 'match');
  const wrong = checkSettings(set, 'reserve', other.publicKey, other.address);
  assert.equal(wrong.result, 'mismatch');
  assert.match(wrong.lines.join('\n'), /no key can spend/);
  // The same everyday key with another backup key is another address, so it is a mismatch too.
  const mixed = walletKeyFromSeed(tagged('LMEOW-TEST-SETTINGS', utf8('reserve')));
  assert.equal(checkSettings(set, 'reserve', mixed.publicKey, other.address).result, 'mismatch');
  // An address of another network never matches.
  const testnet = getParams('testnet');
  assert.equal(checkSettings({ ...set, reserveAddress: encodeAddress(testnet, reserve.address) }, 'reserve', reserve.publicKey, reserve.address).result, 'mismatch');
});

test('a master key matches only its own setting', () => {
  const set = { ...main, masterPubKeyHex: toHex(master.publicKey).toUpperCase() };
  assert.equal(checkSettings(set, 'master', master.publicKey).result, 'match');
  assert.equal(checkSettings(set, 'master', reserve.publicKey).result, 'mismatch');
  assert.equal(checkSettings(set, 'checkpoint', master.publicKey).result, 'none');
  assert.throws(() => checkSettings(set, 'reserve', reserve.publicKey), /needs its address/);
});
