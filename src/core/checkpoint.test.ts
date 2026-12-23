import test from 'node:test';
import assert from 'node:assert/strict';
import { getParams, lastFixedCheckpointHeight } from './params.ts';
import { toHex } from './bytes.ts';
import {
  checkpointsActiveAt,
  firstCheckpointHeight,
  fixedCheckpointAt,
  fixedCheckpoints,
  lastCheckpointHeight,
  signedCheckpointsOpen,
  parseCert,
  parseCheckpoint,
  serializeCert,
  serializeCheckpoint,
  signCert,
  signCheckpoint,
  verifyCert,
  verifyCheckpoint,
} from './checkpoint.ts';
import { devSecretKeys, founderKeys } from './genesis.ts';
import { keyFromSeed } from './keys.ts';

const params = getParams('regtest');
const { master, checkpoint } = devSecretKeys(params);
const blockId = new Uint8Array(32).fill(0x42);
const cert = signCert(params, master.secretKey, 1, checkpoint.publicKey, 0);
const cp = signCheckpoint(params, checkpoint.secretKey, 1, 120, blockId);

test('certificate signs, verifies and round trips', () => {
  assert.ok(verifyCert(params, cert, founderKeys(params).masterPubKey));
  const back = parseCert(serializeCert(cert));
  assert.deepEqual(back, cert);
  assert.ok(verifyCert(params, back, master.publicKey));
  assert.ok(!verifyCert(params, cert, checkpoint.publicKey));
  assert.ok(!verifyCert(params, { ...cert, validFromHeight: 1 }, master.publicKey));
});

test('checkpoint signs, verifies and round trips', () => {
  assert.ok(verifyCheckpoint(params, cp, cert));
  const back = parseCheckpoint(serializeCheckpoint(cp));
  assert.deepEqual(back, cp);
  assert.ok(verifyCheckpoint(params, back, cert));
  assert.ok(!verifyCheckpoint(params, { ...cp, height: 130 }, cert));
  assert.ok(!verifyCheckpoint(params, { ...cp, keySerial: 2 }, cert));
  assert.throws(() => parseCheckpoint(serializeCheckpoint(cp).subarray(1)));
});

test('the signature covers keySerial', () => {
  const cert2 = signCert(params, master.secretKey, 2, checkpoint.publicKey, 0);
  assert.ok(!verifyCheckpoint(params, { ...cp, keySerial: 2 }, cert2));
  assert.ok(verifyCheckpoint(params, signCheckpoint(params, checkpoint.secretKey, 2, 120, blockId), cert2));
});

test('wrong key fails', () => {
  const stranger = keyFromSeed(new Uint8Array(32).fill(0x11));
  const forged = signCheckpoint(params, stranger.secretKey, 1, 120, blockId);
  assert.ok(!verifyCheckpoint(params, forged, cert));
  const selfCert = signCert(params, stranger.secretKey, 1, stranger.publicKey, 0);
  assert.ok(!verifyCheckpoint(params, forged, selfCert));
});

test('wrong network fails', () => {
  const testnet = getParams('testnet');
  assert.ok(!verifyCheckpoint(testnet, cp, cert));
  const t = devSecretKeys(testnet);
  const tCert = signCert(testnet, t.master.secretKey, 1, t.checkpoint.publicKey, 0);
  const tCp = signCheckpoint(testnet, t.checkpoint.secretKey, 1, 120, blockId);
  assert.ok(verifyCheckpoint(testnet, tCp, tCert));
  assert.ok(!verifyCheckpoint(params, tCp, tCert));
});

test('checkpoints are active from 1 to 259200 only', () => {
  assert.ok(!checkpointsActiveAt(params, 0));
  assert.ok(checkpointsActiveAt(params, 1));
  assert.ok(checkpointsActiveAt(params, 259_200));
  assert.ok(!checkpointsActiveAt(params, 259_201));
  const late = signCheckpoint(params, checkpoint.secretKey, 1, 259_210, blockId);
  assert.ok(!verifyCheckpoint(params, late, cert));
});

test('founder keys refuse main while unset', () => {
  assert.throws(() => founderKeys({ ...getParams('main'), masterPubKeyHex: null }), /not set/);
  assert.throws(() => devSecretKeys(getParams('main')), /no dev keys/);
});

// RULES_FORMAT.md F8b: once the switch height is set, no signed checkpoint counts at any height.
test('verifyCheckpoint refuses every checkpoint once the switch height is set', () => {
  const at = (q: typeof params, h: number) => signCheckpoint(q, checkpoint.secretKey, 1, h, blockId);
  for (const S of [0, 1, 130, 1_000_000]) {
    const p = { ...params, backupSwitchHeight: S };
    // The certificate's own signature still checks out, because the switch height is not
    // part of the first block. The rule is that nobody takes it any more.
    assert.ok(verifyCert(p, cert, founderKeys(p).masterPubKey));
    assert.equal(signedCheckpointsOpen(p), false);
    assert.equal(lastCheckpointHeight(p), 0);
    for (const h of [1, 10, cp.height, S - 1, S, S + 1, 259_200]) {
      if (h < 1) continue;
      assert.ok(!checkpointsActiveAt(p, h), `height ${h}, switch ${S}`);
      assert.ok(!verifyCheckpoint(p, at(p, h), cert), `height ${h}, switch ${S}`);
    }
    // The stored checkpoint from before the setting does not verify either.
    assert.ok(!verifyCheckpoint(p, cp, cert));
  }
  // Without the switch the same checkpoints are fine.
  assert.ok(verifyCheckpoint(params, cp, cert));
  assert.ok(verifyCheckpoint(params, at(params, 130), cert));
  assert.equal(signedCheckpointsOpen(params), true);
});

// RULES_FORMAT.md F8b: a signed checkpoint at or below the last fixed checkpoint does not count.
test('a fixed checkpoint retires the signed checkpoints at and below its height', () => {
  const id = 'cd'.repeat(32);
  const F = 120;
  const p = { ...params, fixedCheckpoints: [{ height: 60, idHex: 'ab'.repeat(32) }, { height: F, idHex: id }] };
  const at = (h: number) => signCheckpoint(p, checkpoint.secretKey, 1, h, blockId);
  assert.equal(lastFixedCheckpointHeight(p), F);
  assert.equal(firstCheckpointHeight(p), F + 1);
  assert.ok(!verifyCheckpoint(p, at(F - 1), cert));
  assert.ok(!verifyCheckpoint(p, at(F), cert));
  assert.ok(verifyCheckpoint(p, at(F + 1), cert));
  assert.ok(verifyCheckpoint(p, at(259_200), cert));
  assert.ok(!verifyCheckpoint(p, at(259_201), cert));
  assert.equal(signedCheckpointsOpen(p), true);
  assert.equal(toHex(fixedCheckpointAt(p, F)!), id);
  assert.equal(fixedCheckpointAt(p, F + 1), undefined);
  assert.deepEqual(fixedCheckpoints(p).map((f) => f.height), [60, F]);
  // A fixed checkpoint at or past the end of the signed ones closes them for good.
  const closed = { ...params, fixedCheckpoints: [{ height: params.checkpointEndHeight, idHex: id }] };
  assert.equal(signedCheckpointsOpen(closed), false);
  assert.ok(!verifyCheckpoint(closed, cp, cert));
  // No network has a fixed checkpoint or a switch height today.
  for (const name of ['main', 'testnet', 'regtest'] as const) {
    assert.deepEqual(getParams(name).fixedCheckpoints, []);
    assert.equal(getParams(name).backupSwitchHeight, null);
    assert.equal(firstCheckpointHeight(getParams(name)), 1);
  }
});

test('a malformed list of fixed checkpoints stops the program', () => {
  const id = 'cd'.repeat(32);
  const bad = (list: { height: number; idHex: string }[]) => assert.throws(() => fixedCheckpoints({ ...params, fixedCheckpoints: list }), /fixed checkpoint/);
  bad([{ height: 0, idHex: id }]);
  bad([{ height: 1.5, idHex: id }]);
  bad([{ height: 20, idHex: id }, { height: 20, idHex: id }]);
  bad([{ height: 20, idHex: id }, { height: 10, idHex: id }]);
  bad([{ height: 20, idHex: id.slice(2) }]);
  bad([{ height: 20, idHex: id.toUpperCase() }]);
  bad([{ height: 20, idHex: 'zz'.repeat(32) }]);
  assert.deepEqual(fixedCheckpoints(params), []);
});
