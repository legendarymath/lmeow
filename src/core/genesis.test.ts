import test from 'node:test';
import assert from 'node:assert/strict';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { getParams } from './params.ts';
import type { Params } from './params.ts';
import { devSecretKeys, founderKeys, genesisBlock, genesisId, genesisState } from './genesis.ts';
import { encodeAddress } from './address.ts';
import { serializeHeader } from './header.ts';
import { keyFromSeed, walletKeyFromSeed } from './keys.ts';
import { toHex, utf8 } from './bytes.ts';

const regtest = getParams('regtest');
const testnet = getParams('testnet');

// RULES_FORMAT.md F1 by hand, with the hash library called directly.
function byHand(tag: string, ...parts: Uint8Array[]): Uint8Array {
  const out: number[] = [tag.length, ...utf8(tag)];
  for (const p of parts) out.push(p.length & 0xff, (p.length >> 8) & 0xff, (p.length >> 16) & 0xff, p.length >>> 24, ...p);
  return sha3_256(Uint8Array.from(out));
}
const u64 = (n: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
};

// F8: seed(role) = TAGGED("LMEOW-DEV-" + role, utf8(magic)), keys as in F3, and
// extra = TAGGED("LMEOW-GENESIS", utf8(magic), reserveAddress, HA(masterPubKey), u64(premine)).
test('the dev founder keys and the first block extra field by hand', () => {
  for (const p of [regtest, testnet]) {
    const magic = utf8(p.magic);
    const master = keyFromSeed(byHand('LMEOW-DEV-master', magic));
    const reserve = walletKeyFromSeed(byHand('LMEOW-DEV-reserve', magic));
    const reserveAddress = byHand(
      'LMEOW-ADDR-v1',
      byHand('LMEOW-PK-ML-DSA-65', reserve.publicKey),
      byHand('LMEOW-PK-SLH-DSA-SHAKE-192s', reserve.backupPublicKey),
    );
    assert.deepEqual(founderKeys(p).masterPubKey, master.publicKey);
    assert.deepEqual(founderKeys(p).reserveAddress, reserveAddress);
    assert.deepEqual(devSecretKeys(p).reserve.address, reserveAddress);
    assert.deepEqual(devSecretKeys(p).checkpoint.publicKey, keyFromSeed(byHand('LMEOW-DEV-checkpoint', magic)).publicKey);

    const extra = byHand('LMEOW-GENESIS', magic, reserveAddress, byHand('LMEOW-PK-ML-DSA-65', master.publicKey), u64(p.premine));
    const h = genesisBlock(p).header;
    assert.equal(toHex(h.extra), toHex(extra), p.name);
    assert.deepEqual(genesisId(p), sha3_256(serializeHeader(h)), p.name);
    assert.equal(h.height, 0);
    assert.deepEqual(h.prevId, new Uint8Array(32));
    assert.deepEqual(h.miner, new Uint8Array(32));
  }
  assert.notDeepEqual(genesisId(regtest), genesisId(testnet));
});

test('the premine sits on the reserve address', () => {
  const s = genesisState(regtest);
  assert.deepEqual([...s.accounts.keys()], [toHex(founderKeys(regtest).reserveAddress)]);
  assert.equal(s.accounts.get(toHex(founderKeys(regtest).reserveAddress))!.balance, regtest.premine);
});

// The owner sets masterPubKeyHex and reserveAddress on main. This builds such a
// network from the regtest dev values, then changes one setting at a time.
test('a different reserve address, master key, premine or magic gives a different genesis id', () => {
  const dev = devSecretKeys(regtest);
  const owner: Params = {
    ...regtest,
    devKeys: false,
    masterPubKeyHex: toHex(dev.master.publicKey),
    reserveAddress: encodeAddress(regtest, dev.reserve.address),
  };
  // Owner settings equal to the dev keys give the same first block.
  assert.deepEqual(genesisId(owner), genesisId(regtest));

  const otherAddress = new Uint8Array(32).fill(0x42);
  const otherMaster = keyFromSeed(new Uint8Array(32).fill(0x43)).publicKey;
  const variants: [string, Params][] = [
    ['reserve address', { ...owner, reserveAddress: encodeAddress(regtest, otherAddress) }],
    ['master key', { ...owner, masterPubKeyHex: toHex(otherMaster) }],
    ['premine', { ...regtest, premine: regtest.premine + 1n }],
    ['magic', { ...regtest, magic: 'LMEOW-REG-2' }],
  ];
  const seen = new Set([toHex(genesisId(regtest))]);
  for (const [what, p] of variants) {
    const id = toHex(genesisId(p));
    assert.ok(!seen.has(id), what);
    seen.add(id);
  }
  // The extra field changes, not only the id.
  assert.notDeepEqual(genesisBlock(variants[0][1]).header.extra, genesisBlock(owner).header.extra);
  // The switch height is a later rule change, not part of the first block.
  assert.deepEqual(genesisId({ ...regtest, backupSwitchHeight: 5 }), genesisId(regtest));
});

test('founder settings with a bad reserve address or master key are refused', () => {
  const dev = devSecretKeys(regtest);
  const base: Params = { ...regtest, devKeys: false, masterPubKeyHex: toHex(dev.master.publicKey), reserveAddress: encodeAddress(regtest, dev.reserve.address) };
  assert.throws(() => founderKeys({ ...base, reserveAddress: encodeAddress(testnet, dev.reserve.address) }));
  assert.throws(() => founderKeys({ ...base, reserveAddress: 'rlmeow1qqqq' }));
  assert.throws(() => founderKeys({ ...base, masterPubKeyHex: '00'.repeat(1951) }), /must be 1952 bytes/);
  assert.throws(() => founderKeys({ ...base, reserveAddress: null }), /not set/);
  assert.throws(() => genesisId({ ...getParams('main'), masterPubKeyHex: null }), /not set/);
});
