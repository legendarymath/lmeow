import test from 'node:test';
import assert from 'node:assert/strict';
import { getParams, HEADER_BYTES, MAX_AUXPOW_BYTES } from './params.ts';
import { blockId, blockSize, headerToJson, parseBlock, parseHeader, serializeBlock, serializeBody, serializeHeader, targetFromDifficulty } from './block.ts';
import { auxVersion, isAuxVersion, readHeader, soloVersion } from './header.ts';
import { genesisBlock, devSecretKeys } from './genesis.ts';
import { walletKeyFromSeed } from './keys.ts';
import { readTx, signBackupRelease, signReserveRelease, signTransfer, txId } from './tx.ts';
import { merkleRoot, sha3 } from './hash.ts';
import { Reader, Writer, concat, equal, toHex, utf8 } from './bytes.ts';
import { ConsensusError } from './errors.ts';
import type { Block, BlockHeader, Tx } from './types.ts';

const params = getParams('regtest');

function sampleHeader(): BlockHeader {
  return {
    version: 1,
    height: 123_456,
    prevId: new Uint8Array(32).fill(1),
    txRoot: new Uint8Array(32).fill(2),
    timestamp: 1_797_552_123,
    difficulty: (1n << 100n) + 7n,
    miner: new Uint8Array(32).fill(3),
    extra: new Uint8Array(32).fill(4),
    nonce: (1n << 63n) + 5n,
  };
}

test('header round trip is exactly 172 bytes', () => {
  const h = sampleHeader();
  const bytes = serializeHeader(h);
  assert.equal(bytes.length, HEADER_BYTES);
  assert.equal(HEADER_BYTES, 172);
  assert.deepEqual(parseHeader(bytes), h);
  assert.ok(equal(serializeHeader(parseHeader(bytes)), bytes));
  assert.throws(() => parseHeader(bytes.subarray(0, 171)));
  assert.throws(() => parseHeader(new Uint8Array(173)));
});

test('block round trip with an everyday transfer, a release and a backup release', () => {
  const alice = walletKeyFromSeed(new Uint8Array(32).fill(9));
  const { reserve } = devSecretKeys(params);
  const transfer = signTransfer(params, alice, {
    nonce: 3,
    to: new Uint8Array(32).fill(7),
    amount: 12_345n,
    fee: 1_000_000n,
    memo: new TextEncoder().encode('for the cat'),
  });
  const release = signReserveRelease(params, reserve, {
    nonce: 0,
    to: alice.address,
    amount: 2_000_000n * 50n,
    burnId: new Uint8Array(64).fill(0xab),
    burnTickets: 2_000_000n,
  });
  // One backup signature (about 3 s) so the block format is checked with a 16,224 byte signature inside.
  const backupRelease = signBackupRelease(params, reserve, {
    nonce: 1,
    to: alice.address,
    amount: 1_000n * 50n,
    burnId: new Uint8Array(64).fill(0xac),
    burnTickets: 1_000n,
  });
  const txs = [transfer, release, backupRelease];
  const header = { ...sampleHeader(), txRoot: merkleRoot(txs.map(txId)) };
  const block = { header, txs };
  const bytes = serializeBlock(block);
  const back = parseBlock(bytes);
  assert.deepEqual(back, block);
  assert.ok(equal(serializeBlock(back), bytes));
  assert.throws(() => parseBlock(bytes.subarray(0, bytes.length - 1)));
  const extra = new Uint8Array(bytes.length + 1);
  extra.set(bytes);
  assert.throws(() => parseBlock(extra));
});

// Merged mining: the version values and the frame (docs/design/MERGED_MINING.md, sections 1 and 3).

// The bytes the code before merged mining wrote, and its parse, copied here as the reference.
function oldSerializeBlock(b: Block): Uint8Array {
  return new Writer().bytes(serializeHeader(b.header)).bytes(serializeBody(b.txs)).finish();
}
function oldParseBlock(bytes: Uint8Array): Block {
  if (bytes.length < HEADER_BYTES + 4) throw new ConsensusError('bad-block', 'block too short');
  const r = new Reader(bytes);
  const header = readHeader(r);
  const count = r.u32();
  if (count > (bytes.length - HEADER_BYTES - 4) / 1000) throw new ConsensusError('bad-block', 'count');
  const txs: Tx[] = [];
  for (let i = 0; i < count; i++) txs.push(readTx(r));
  r.assertDone();
  return { header, txs };
}
function outcome(f: () => Block): string {
  try {
    const b = f();
    return 'ok ' + toHex(serializeHeader(b.header)) + ' ' + b.txs.map((t) => toHex(txId(t))).join(',') + ' ' + ('auxpow' in b);
  } catch (e) {
    return 'throw ' + (e instanceof ConsensusError ? e.code : String(e));
  }
}

// A deterministic stream of bytes, so every run is the same.
function stream(tag: string): (n: number) => Uint8Array {
  let i = 0;
  let pool: Uint8Array = new Uint8Array(0);
  return (n: number) => {
    while (pool.length < n) pool = concat(pool, sha3(utf8(`${tag}/${i++}`)));
    const out = pool.slice(0, n);
    pool = pool.slice(n);
    return out;
  };
}

let sharedTransfer: Tx | undefined;
function oneTransfer(): Tx {
  if (!sharedTransfer) {
    const alice = walletKeyFromSeed(new Uint8Array(32).fill(9));
    sharedTransfer = signTransfer(params, alice, { nonce: 1, to: new Uint8Array(32).fill(7), amount: 5n, fee: 1_000_000n, memo: new Uint8Array(0) });
  }
  return sharedTransfer;
}

function auxBlock(proofBytes = 539, txs: Tx[] = []): Block {
  const proof = new Uint8Array(proofBytes);
  for (let i = 0; i < proofBytes; i++) proof[i] = (i * 31 + 7) & 0xff;
  return { header: { ...sampleHeader(), version: auxVersion(params), nonce: 0n, txRoot: merkleRoot(txs.map(txId)) }, auxpow: proof, txs };
}

function setVersion(bytes: Uint8Array, v: number): Uint8Array {
  const c = bytes.slice();
  new DataView(c.buffer).setUint32(0, v >>> 0, true);
  return c;
}

function refusedBlock(f: () => unknown, reason: RegExp): void {
  assert.throws(f, (e: unknown) => e instanceof ConsensusError && e.code === 'bad-block' && reason.test(e.message));
}

test('the two version values come from auxChainId and survive a header round trip', () => {
  assert.equal(params.auxChainId, 77);
  assert.equal(soloVersion(params), 0x004d0001);
  assert.equal(auxVersion(params), 0x004d0101);
  for (const name of ['main', 'testnet', 'regtest'] as const) {
    assert.equal(soloVersion(getParams(name)), 0x004d0001);
    assert.equal(auxVersion(getParams(name)), 0x004d0101);
  }
  assert.equal(isAuxVersion(auxVersion(params)), true);
  assert.equal(isAuxVersion(soloVersion(params)), false);
  assert.equal(isAuxVersion(1), false);
  assert.equal(isAuxVersion(0x100), true);
  assert.equal(isAuxVersion(0xffffffff), true);
  assert.equal(isAuxVersion(0xfffffeff), false);
  // A chain id with the top bit set still gives a u32.
  const wide = { ...params, auxChainId: 0xffff };
  assert.equal(soloVersion(wide), 0xffff0001);
  assert.equal(auxVersion(wide), 0xffff0101);
  for (const version of [soloVersion(params), auxVersion(params), soloVersion(wide), auxVersion(wide)]) {
    const h = { ...sampleHeader(), version };
    const bytes = serializeHeader(h);
    assert.equal(bytes.length, HEADER_BYTES);
    assert.equal(parseHeader(bytes).version, version);
    assert.ok(equal(serializeHeader(parseHeader(bytes)), bytes));
  }
});

test('a block without the proof bit has exactly the bytes of the code before merged mining', () => {
  const g = genesisBlock(params);
  assert.ok(equal(serializeBlock(g), oldSerializeBlock(g)));
  assert.equal(blockSize(g), oldSerializeBlock(g).length);
  assert.deepEqual(parseBlock(oldSerializeBlock(g)), g);
  for (const name of ['testnet', 'regtest'] as const) {
    const gb = genesisBlock(getParams(name));
    assert.ok(equal(serializeBlock(gb), oldSerializeBlock(gb)), name);
  }
  // Random headers whose version lacks the bit, with and without a transaction.
  const next = stream('old-blocks');
  const tx = oneTransfer();
  for (let i = 0; i < 300; i++) {
    const v = new DataView(next(4).buffer).getUint32(0, true) & ~0x100;
    const header = { ...sampleHeader(), version: v >>> 0, prevId: next(32), extra: next(32), nonce: BigInt(i) * 7919n };
    for (const txs of [[], [tx]]) {
      const b = { header, txs };
      const old = oldSerializeBlock(b);
      assert.ok(equal(serializeBlock(b), old));
      assert.equal(blockSize(b), old.length);
      const back = parseBlock(old);
      assert.deepEqual(back, b);
      assert.equal('auxpow' in back, false);
    }
  }
});

test('the parse of a block without the proof bit agrees with the old parse on changed bytes', () => {
  const tx = oneTransfer();
  const base = oldSerializeBlock({ header: { ...sampleHeader(), txRoot: merkleRoot([txId(tx)]) }, txs: [tx] });
  const next = stream('changed-bytes');
  let compared = 0;
  for (let i = 0; i < 2000; i++) {
    const r = next(8);
    const view = new DataView(r.buffer);
    let b: Uint8Array = base.slice();
    const kind = i % 4;
    if (kind === 0) b[view.getUint32(0, true) % b.length] ^= 1 << (r[4] & 7);
    if (kind === 1) b = b.subarray(0, view.getUint32(0, true) % b.length);
    if (kind === 2) b = concat(b, r.subarray(0, 1 + (r[4] & 7)));
    if (kind === 3) new DataView(b.buffer).setUint32(HEADER_BYTES, view.getUint32(0, true) % 5, true);
    if (b.length >= 4 && (b[1] & 1) !== 0) continue; // the proof bit: the new frame applies
    compared++;
    assert.equal(outcome(() => parseBlock(b)), outcome(() => oldParseBlock(b)), `case ${i}`);
  }
  assert.ok(compared > 1900);
});

test('a merge mined block round trips with the frame', () => {
  for (const txs of [[], [oneTransfer()]]) {
    const b = auxBlock(539, txs);
    const bytes = serializeBlock(b);
    const proof = b.auxpow as Uint8Array;
    const head = serializeHeader(b.header);
    const len = new Writer().u32(proof.length).finish();
    assert.ok(equal(bytes, concat(head, len, proof, serializeBody(txs))));
    assert.equal(blockSize(b), bytes.length);
    assert.equal(blockSize(b), HEADER_BYTES + 4 + 539 + serializeBody(txs).length);
    const back = parseBlock(bytes);
    assert.deepEqual(back, b);
    assert.ok(equal(serializeBlock(back), bytes));
    // The block id is the header's alone.
    assert.ok(equal(blockId(back.header), blockId({ ...b.header })));
    assert.throws(() => parseBlock(bytes.subarray(0, bytes.length - 1)));
    assert.throws(() => parseBlock(concat(bytes, new Uint8Array(1))));
  }
  // The largest proof allowed.
  const big = auxBlock(MAX_AUXPOW_BYTES);
  assert.deepEqual(parseBlock(serializeBlock(big)), big);
  assert.equal(blockSize(big), HEADER_BYTES + 4 + MAX_AUXPOW_BYTES + 4);
});

test('a block with the bit and no proof, or a proof and no bit, cannot be written', () => {
  const b = auxBlock();
  refusedBlock(() => serializeBlock({ header: b.header, txs: [] }), /has no proof/);
  refusedBlock(() => serializeBlock({ header: b.header, txs: [], auxpow: new Uint8Array(0) }), /has no proof/);
  refusedBlock(() => serializeBlock({ header: { ...b.header, version: 1 }, txs: [], auxpow: b.auxpow }), /no proof bit/);
  refusedBlock(() => serializeBlock({ header: { ...b.header, version: soloVersion(params) }, txs: [], auxpow: b.auxpow }), /no proof bit/);
  refusedBlock(() => serializeBlock({ header: { ...b.header, version: 1 }, txs: [], auxpow: new Uint8Array(0) }), /no proof bit/);
  refusedBlock(() => serializeBlock(auxBlock(MAX_AUXPOW_BYTES + 1)), new RegExp(`at most ${MAX_AUXPOW_BYTES}$`));
  // blockSize refuses the same blocks.
  refusedBlock(() => blockSize({ header: b.header, txs: [] }), /has no proof/);
  refusedBlock(() => blockSize({ header: { ...b.header, version: 1 }, txs: [], auxpow: b.auxpow }), /no proof bit/);
});

test('a block with the bit and no proof, or a proof and no bit, is refused when read', () => {
  const aux = serializeBlock(auxBlock());
  const solo = serializeBlock({ header: { ...sampleHeader(), version: soloVersion(params), txRoot: merkleRoot([]) }, txs: [] });
  // A solo block with the bit set: its transaction count 0 now reads as a proof length of 0.
  refusedBlock(() => parseBlock(setVersion(solo, auxVersion(params))), /has no proof/);
  // A proof length of 0 written by hand.
  refusedBlock(() => parseBlock(concat(aux.subarray(0, HEADER_BYTES), new Uint8Array(8))), /has no proof/);
  // A merge mined block with the bit taken away: the proof length reads as a transaction count.
  refusedBlock(() => parseBlock(setVersion(aux, soloVersion(params))), /does not fit/);
  refusedBlock(() => parseBlock(setVersion(aux, 1)), /does not fit/);
  // A proof length over the limit, and one longer than the bytes.
  const over = concat(aux.subarray(0, HEADER_BYTES), new Writer().u32(MAX_AUXPOW_BYTES + 1).finish(), new Uint8Array(MAX_AUXPOW_BYTES + 5));
  refusedBlock(() => parseBlock(over), new RegExp(`at most ${MAX_AUXPOW_BYTES}$`));
  const long = concat(aux.subarray(0, HEADER_BYTES), new Writer().u32(600).finish(), new Uint8Array(500));
  refusedBlock(() => parseBlock(long), /does not fit/);
  const exact = concat(aux.subarray(0, HEADER_BYTES), new Writer().u32(500).finish(), new Uint8Array(500));
  // A proof that runs to the last byte, or leaves fewer than 4 bytes for the transaction count,
  // is a frame that cannot be read.
  refusedBlock(() => parseBlock(exact), /does not fit/);
  for (const k of [1, 2, 3]) refusedBlock(() => parseBlock(concat(exact, new Uint8Array(k))), /does not fit/);
  // With exactly 4 bytes left the frame is read and the count of 0 gives an empty body.
  assert.equal(parseBlock(concat(exact, new Uint8Array(4))).txs.length, 0);
});

test('the transaction count check leaves the frame out', () => {
  // 172 + 4 + 5,000 + 4 bytes. Counted with the frame, 5 transactions would seem to fit in 5,004 bytes.
  const b = serializeBlock(auxBlock(5_000));
  const claim = b.slice();
  new DataView(claim.buffer).setUint32(HEADER_BYTES + 4 + 5_000, 5, true);
  refusedBlock(() => parseBlock(claim), /transaction count 5 does not fit/);
});

test('a version outside the u32 range is refused as before merged mining, by serializeBlock and blockSize', () => {
  const g = genesisBlock(params);
  const codeOf = (f: () => unknown): string => {
    try {
      f();
      return 'ok';
    } catch (e) {
      return e instanceof ConsensusError ? e.code : 'not a ConsensusError';
    }
  };
  for (const version of [-1, -256, 2 ** 32 + 0x100, 2 ** 32 + 1]) {
    for (const auxpow of [undefined, new Uint8Array(10)]) {
      const b: Block = { ...g, header: { ...g.header, version }, auxpow };
      if (auxpow === undefined) delete b.auxpow;
      const old = codeOf(() => oldSerializeBlock(b));
      assert.equal(old, 'bad-encoding', `old ${version}`);
      assert.equal(codeOf(() => serializeBlock(b)), old, `serializeBlock ${version}`);
      assert.equal(codeOf(() => blockSize(b)), old, `blockSize ${version}`);
    }
  }
});

test('blockSize is the length of the written block for both kinds', () => {
  const tx = oneTransfer();
  for (const b of [genesisBlock(params), auxBlock(1), auxBlock(539, [tx]), { header: { ...sampleHeader(), version: soloVersion(params) }, txs: [tx] }]) {
    assert.equal(blockSize(b), serializeBlock(b).length);
  }
});

test('target and json', () => {
  assert.equal(targetFromDifficulty(1n), (1n << 256n) - 1n);
  assert.equal(targetFromDifficulty(2n), ((1n << 256n) - 1n) / 2n);
  assert.throws(() => targetFromDifficulty(0n));
  const g = genesisBlock(params);
  const j = headerToJson(g.header);
  assert.equal(j.id, toHex(blockId(g.header)));
  assert.equal(j.difficulty, '20000');
  assert.equal(j.nonce, '0');
});
