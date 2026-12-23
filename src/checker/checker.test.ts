import test from 'node:test';
import assert from 'node:assert/strict';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha3_256 } from '@noble/hashes/sha3.js';
import type { Block, Bytes } from '../core/index.ts';
import {
  Writer,
  backupSign,
  blockId,
  devSecretKeys,
  everydayKeyHash,
  genesisBlock,
  getParams,
  serializeHeader,
  sign,
  tagged,
  toHex,
  utf8,
  walletKeyFromSeed,
} from '../core/index.ts';
import { CODES, KIND, STATUS, codeByte, codeName, decodeFrames, decodeInit, decodePrepareAnswer, encodeFrame, encodeInit, encodePrepareAnswer } from './protocol.ts';
import { blockDigest, initDigest } from './digest.ts';
import { osslVerifyMlDsa65, osslVerifySlhDsaShake192s } from './verify-openssl.ts';
import { chainBad, chainBadCut, chainBasic, chainRewrites } from './export.ts';
import { MAX_PAYLOAD, Reference, runStream } from './reference.ts';

const regtest = getParams('regtest');

test('frames round trip, and a stream splits back into its frames', () => {
  const a = encodeFrame(KIND.APPLY, new Uint8Array([1, 2, 3]));
  assert.equal(toHex(a), '030300000001' + '0203');
  const b = encodeFrame(KIND.STATUS);
  assert.equal(toHex(b), '0500000000');
  const big = new Uint8Array(70000).fill(7);
  const frames = decodeFrames(new Uint8Array([...a, ...b, ...encodeFrame(200, big)]));
  assert.deepEqual(frames.map((f) => [f.kind, f.payload.length]), [[3, 3], [5, 0], [200, 70000]]);
  assert.throws(() => decodeFrames(a.slice(0, 7)));
});

test('the code table goes both ways and holds 36 codes', () => {
  assert.equal(Object.keys(CODES).length, 36);
  for (const [name, v] of Object.entries(CODES)) assert.equal(codeName(v), name);
  assert.equal(codeByte('no-undo'), 40);
  assert.equal(codeByte('miner-is-reserve'), 36);
  assert.throws(() => codeByte('no-parent'));
});

test('INIT payload of regtest, field by field from hand', () => {
  const p = encodeInit(regtest);
  const dev = devSecretKeys(regtest);
  const w = new Writer()
    .u8(11).bytes(utf8('LMEOW-REG-1'))
    .u8(1)
    .u64(2)
    .u128(1000n)
    .u64(999_900_000_000n)
    .u64(2_100_000)
    .u64(20_160)
    .u64(5_000_000_000_000_000_000n)
    .u64(50)
    .u32(50).u32(4_000_000).u32(80).u32(90).u32(11)
    .u64(6)
    .u8(0).u64(0)
    .bytes(dev.reserve.address)
    .bytes(everydayKeyHash(dev.master.publicKey))
    .bytes(serializeHeader(genesisBlock(regtest).header));
  assert.equal(toHex(p), toHex(w.finish()));
  assert.equal(p.length, 1 + 11 + 1 + 8 + 16 + 40 + 20 + 8 + 9 + 64 + 172);
  const d = decodeInit(p)!;
  assert.equal(d.premine, 5_000_000_000_000_000_000n);
  // The window, named lwmaWindow before 2026-12-22: the same u32 90 in the same place.
  const at = 1 + 11 + 1 + 8 + 16 + 40 + 12;
  assert.deepEqual([...p.slice(at, at + 4)], [90, 0, 0, 0]);
  assert.equal(d.difficultyWindow, 90);
  assert.equal(decodeInit(p.slice(0, p.length - 1)), null);
  // The header's extra ties the settings that matter for the ledger to the first block.
  const extra = tagged('LMEOW-GENESIS', utf8('LMEOW-REG-1'), dev.reserve.address, everydayKeyHash(dev.master.publicKey), new Writer().u64(regtest.premine).finish());
  assert.equal(toHex(genesisBlock(regtest).header.extra), toHex(extra));
});

test('D for a small hand made block', () => {
  const miner = new Uint8Array(32).fill(9);
  const block: Block = { header: { ...genesisBlock(regtest).header, height: 1, miner }, txs: [] };
  const parent = initDigest(new Uint8Array([1, 2, 3]));
  const d = blockDigest(parent, block, { subsidy: 5n, fees: 0n, released: 0n, usedBurns: 0n }, {
    balance: () => 5n,
    number: () => 0n,
    storedKey: () => undefined,
  });
  const numbers = new Uint8Array(8 + 8 + 16 + 16 + 8);
  numbers[0] = 1;
  numbers[8] = 5;
  const rec = new Uint8Array(32 + 8 + 8 + 32);
  rec.set(miner);
  rec[32] = 5;
  // The tagged input: tag length, tag, then each part with a u32 length in front.
  const input = new Writer().u8(14).bytes(utf8('LMEOW-CHECK-v1'))
    .u32(32).bytes(parent).u32(32).bytes(blockId(block.header)).u32(56).bytes(numbers).u32(80).bytes(rec).finish();
  assert.equal(toHex(d), toHex(sha3_256(input)));
  assert.equal(toHex(parent), toHex(tagged('LMEOW-CHECK-INIT-v1', new Uint8Array([1, 2, 3]))));
});

test('OpenSSL checks agree with the project signer, ML-DSA-65', () => {
  const k = walletKeyFromSeed(tagged('LMEOW-CHECK-TEST-KEY', utf8('ossl')));
  const other = walletKeyFromSeed(tagged('LMEOW-CHECK-TEST-KEY', utf8('ossl-2')));
  const m = tagged('X', utf8('message'));
  const sig = sign(m, k.secretKey);
  assert.equal(osslVerifyMlDsa65(k.publicKey, m, sig), true);
  assert.equal(osslVerifyMlDsa65(k.publicKey, tagged('X', utf8('other')), sig), false);
  assert.equal(osslVerifyMlDsa65(other.publicKey, m, sig), false);
  const bad = sig.slice();
  bad[17] ^= 1;
  assert.equal(osslVerifyMlDsa65(k.publicKey, m, bad), false);
  assert.equal(osslVerifyMlDsa65(k.publicKey, m, sig.slice(1)), false);
  // The deterministic signature the export uses is accepted too.
  assert.equal(osslVerifyMlDsa65(k.publicKey, m, ml_dsa65.sign(m, k.secretKey, { extraEntropy: false })), true);
});

test('OpenSSL checks agree with the project signer, SLH-DSA-SHAKE-192s', () => {
  const k = walletKeyFromSeed(tagged('LMEOW-CHECK-TEST-KEY', utf8('ossl')));
  const other = walletKeyFromSeed(tagged('LMEOW-CHECK-TEST-KEY', utf8('ossl-2')));
  const m = tagged('X', utf8('message'));
  const sig = backupSign(m, k.backupSecretKey);
  assert.equal(osslVerifySlhDsaShake192s(k.backupPublicKey, m, sig), true);
  assert.equal(osslVerifySlhDsaShake192s(k.backupPublicKey, tagged('X', utf8('other')), sig), false);
  assert.equal(osslVerifySlhDsaShake192s(other.backupPublicKey, m, sig), false);
  const bad = sig.slice();
  bad[9000] ^= 1;
  assert.equal(osslVerifySlhDsaShake192s(k.backupPublicKey, m, bad), false);
});

function answers(stream: Bytes) {
  return decodeFrames(stream);
}

test('reference on a short chain with UNDO and rewrites', () => {
  const s = chainRewrites();
  const reqs = decodeFrames(s.requestBytes());
  const ans = answers(s.answerBytes());
  assert.equal(reqs.length, ans.length);
  assert.ok(ans.every((a) => a.kind === STATUS.OK));
  // After UNDO the answer names the parent: its id and D equal the APPLY answer of the parent block.
  const applied: string[] = [];
  for (let i = 0; i < reqs.length; i++) {
    const k = reqs[i].kind;
    if (k === KIND.INIT) applied.push(toHex(ans[i].payload.slice(0, 64)));
    if (k === KIND.APPLY) applied.push(toHex(ans[i].payload.slice(0, 64)));
    if (k === KIND.UNDO) {
      applied.pop();
      assert.equal(toHex(ans[i].payload.slice(0, 64)), applied[applied.length - 1]);
    }
  }
});

test('PREPARE answer round trip', () => {
  const k = walletKeyFromSeed(tagged('LMEOW-CHECK-TEST-KEY', utf8('ossl')));
  const e = [
    { scheme: 0, key: k.publicKey, message: new Uint8Array(32).fill(1), signature: new Uint8Array(3309).fill(2) },
    { scheme: 0, key: null, message: new Uint8Array(32).fill(3), signature: new Uint8Array(3309) },
    { scheme: 1, key: k.backupPublicKey, message: new Uint8Array(32), signature: new Uint8Array(16224).fill(5) },
  ];
  const back = decodePrepareAnswer(encodePrepareAnswer(new Uint8Array(80).fill(8), e));
  assert.equal(back.entries.length, 3);
  assert.equal(back.entries[1].key, null);
  assert.equal(toHex(back.entries[2].key!), toHex(k.backupPublicKey));
});

test('export writes the same bytes twice', () => {
  const bytes = (s: ReturnType<typeof chainBad>) => {
    return toHex(tagged('T', s.requestBytes(), s.answerBytes()));
  };
  assert.equal(bytes(chainBad()), bytes(chainBad()));
  assert.equal(bytes(chainBasic(12)), bytes(chainBasic(12)));
});

test('a fresh reference run over requests.bin gives expected.bin, cut ending and oversize payload included', () => {
  for (const s of [chainBad(), chainBadCut()]) {
    assert.equal(toHex(tagged('T', runStream(new Reference(s.params), s.requestBytes()))), toHex(tagged('T', s.answerBytes())));
  }
  const cut = chainBadCut().answerBytes();
  assert.equal(toHex(cut.slice(cut.length - 5)), '0200000000');
  assert.equal(MAX_PAYLOAD, 64 * 1024 * 1024);
});

test('the stand-in answers a stream byte for byte like the reference, cut ending included', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const s = chainBad();
  const cut = new Uint8Array([3, 0xe8, 3, 0, 0, 1, 2, 3]);
  const input = Buffer.concat([s.requestBytes(), cut]);
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./stand-in.ts', import.meta.url))], { input, maxBuffer: 1 << 26 });
  assert.equal(r.status, 0);
  const want = Buffer.concat([s.answerBytes(), encodeFrame(STATUS.BAD)]);
  assert.equal(toHex(tagged('T', new Uint8Array(r.stdout))), toHex(tagged('T', want)));
});
