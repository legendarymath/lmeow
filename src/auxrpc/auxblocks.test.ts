// The merged mining calls of the bridge: exact shapes, the cache rules, and the refusals.
// Everything runs against the fake node on 127.0.0.1, on regtest only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  auxVersion,
  blockId,
  blockSubsidy,
  compactBits,
  encodeAddress,
  fromHex,
  getParams,
  keyFromMnemonic,
  newMnemonic,
  parseHeader,
  serializeHeader,
  signPayment,
  targetFromDifficulty,
  toHex,
} from '../core/index.ts';
import { buildAuxProof } from '../core/testing/auxbuild.ts';
import { AUXPOW_DECODE_FAILED } from './auxblocks.ts';
import { poolProof, recordedProof, rig, RpcFault } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';

// The recorded set. Each entry says where its shape comes from.
//   file:   a file in this project, named. ops/rehearsal/recorded/dogecoin/ holds what Dogecoin
//           1.14.9 answered on regtest on 2026-12-23. replay.test.ts compares every call there.
//   memory: Dogecoin's source as the designer read it on 2026-12-22, where no recording exists.
const RECORDED = {
  createauxblock: {
    source: 'file ops/rehearsal/recorded/dogecoin/createauxblock.json',
    fields: { hash: 'hex64', chainid: 'number', previousblockhash: 'hex64', coinbasevalue: 'number', bits: 'hex8', height: 'number', target: 'hex64' },
  },
  // docs/design/MERGED_MINING_READER_R.md finding F12: Dogecoin's Namecoin API flag names it _target.
  // Dogecoin 1.14.9 does not send it. The brief asks for it, for pools that read that name.
  createauxblockExtra: { source: 'file docs/design/MERGED_MINING_READER_R.md F12', fields: { _target: 'hex64' } },
  submitauxblock: { source: 'file ops/rehearsal/recorded/dogecoin/submitauxblock.json: true, or false for a known hash whose proof fails', result: 'boolean' },
  getauxblock: { source: 'file ops/rehearsal/recorded/dogecoin/getauxblock.json' },
  errors: {
    source: 'file ops/rehearsal/recorded/dogecoin/createauxblock.json and submitauxblock.json',
    invalidAddress: [-8, 'Invalid coinbase payout address'],
    unknownHash: [-8, 'block hash unknown'],
    decode: [-1, AUXPOW_DECODE_FAILED],
    // memory, as the design gives it, with LMEOW in the texts.
    notYet: [-1, 'getauxblock method is not yet available'],
    noPeers: [-9, 'LMEOW is not connected!'],
    // The design gives the code. The text is Dogecoin's from memory, with LMEOW in it.
    syncing: [-10, 'LMEOW is downloading blocks...'],
  },
} as const;

function checkShape(v: Record<string, unknown>, fields: Record<string, string>): void {
  for (const [k, kind] of Object.entries(fields)) {
    const x = v[k];
    if (kind === 'number') assert.equal(typeof x, 'number', k);
    if (kind === 'hex64') assert.match(String(x), /^[0-9a-f]{64}$/, k);
    if (kind === 'hex8') assert.match(String(x), /^[0-9a-f]{8}$/, k);
  }
}

async function fault(p: Promise<unknown>, code: number, message?: string): Promise<void> {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof RpcFault, String(e));
    assert.equal(e.code, code, e.message);
    if (message !== undefined) assert.equal(e.message, `${code}: ${message}`);
    return true;
  });
}

function addr(r: Rig, tag = ''): string {
  return encodeAddress(r.params, keyFromMnemonic(newMnemonic()).address) + tag;
}

function proofFor(r: Rig, hash: string, opts: Parameters<typeof buildAuxProof>[3] = {}): string {
  return toHex(buildAuxProof(r.params, fromHex(hash), r.node.difficulty, opts));
}

// A real transfer into the fake node's mempool, so the mempool changes.
function mempoolTx(r: Rig): void {
  const k = keyFromMnemonic(newMnemonic());
  r.node.fund(k.address, 10n ** 12n);
  const tx = signPayment(r.params, k, { height: 1, keyKnown: false }, { nonce: 0, to: k.address, amount: 1n, fee: 10n ** 9n });
  const out = r.node.addTx(tx);
  assert.ok(out.ok);
}

test('createauxblock answers the recorded shape, exactly those keys, and target and _target agree', async () => {
  const r = await rig();
  try {
    const a = addr(r);
    const b = await r.rpc('createauxblock', a);
    assert.deepEqual(Object.keys(b).sort(), [...Object.keys(RECORDED.createauxblock.fields), ...Object.keys(RECORDED.createauxblockExtra.fields)].sort());
    checkShape(b, RECORDED.createauxblock.fields);
    checkShape(b, RECORDED.createauxblockExtra.fields);
    assert.equal(b._target, b.target);
    assert.equal(b.chainid, 77);
    assert.equal(b.height, r.node.tip().block.header.height + 1);
    assert.equal(b.previousblockhash, r.node.tip().id);
    assert.equal(b.coinbasevalue, Number(blockSubsidy(r.params, b.height)));
    // target: the 32 bytes of the target in little endian order.
    const target = targetFromDifficulty(r.node.difficulty);
    assert.equal(BigInt('0x' + toHex(fromHex(b.target).reverse())), target);
    assert.equal(b.bits, compactBits(target).toString(16).padStart(8, '0'));
  } finally {
    await r.close();
  }
});

test('the header the bridge builds has the merge mined version, nonce 0 and its own extra, and its id is the hash', async () => {
  const r = await rig();
  try {
    const a = addr(r);
    const b = await r.rpc('createauxblock', a);
    assert.equal(await r.rpc('submitauxblock', b.hash, proofFor(r, b.hash)), true);
    const sent = r.node.submits[0];
    const h = parseHeader(fromHex(sent.headerHex));
    assert.equal(h.version, auxVersion(r.params));
    assert.equal(h.version, 0x004d0101);
    assert.equal(h.nonce, 0n);
    assert.equal(new DataView(h.extra.buffer, h.extra.byteOffset).getBigUint64(0, true), 0n);
    assert.notEqual(toHex(h.extra.subarray(8)), '00'.repeat(24));
    assert.equal(r.node.tip().id, b.hash);
    assert.equal(typeof sent.auxpowHex, 'string');
    // A second block gets the next counter value.
    const b2 = await r.rpc('createauxblock', a);
    await r.rpc('submitauxblock', b2.hash, proofFor(r, b2.hash));
    const h2 = parseHeader(fromHex(r.node.submits[1].headerHex));
    assert.equal(new DataView(h2.extra.buffer, h2.extra.byteOffset).getBigUint64(0, true), 1n);
  } finally {
    await r.close();
  }
});

test('submitauxblock: false for proofs the node refuses, true once, then -8 for the same hash', async () => {
  const r = await rig();
  try {
    const b = await r.rpc('createauxblock', addr(r));
    // A parent header that misses the target: the node says bad-pow.
    assert.equal(await r.rpc('submitauxblock', b.hash, proofFor(r, b.hash, { weak: true })), false);
    // A proof whose tree holds another leaf: the node says bad-auxpow.
    assert.equal(await r.rpc('submitauxblock', b.hash, proofFor(r, b.hash, { leaf: new Uint8Array(32).fill(7) })), false);
    // A proof with our chain id in the parent version.
    assert.equal(await r.rpc('submitauxblock', b.hash, proofFor(r, b.hash, { parentVersion: 0x004d0000 })), false);
    assert.equal(await r.rpc('submitauxblock', b.hash, proofFor(r, b.hash)), true);
    const sent = r.node.submits.length;
    await fault(r.rpc('submitauxblock', b.hash, proofFor(r, b.hash, { tag: 'second proof' })), -8, 'block hash unknown');
    assert.equal(r.node.submits.length, sent, 'a stale hash never reaches the node');
    assert.equal(RECORDED.submitauxblock.result, 'boolean');
  } finally {
    await r.close();
  }
});

test('getauxblock [] pays the bridge address, getauxblock [hash, auxpow] submits', async () => {
  const r = await rig();
  try {
    const b = await r.rpc('getauxblock');
    checkShape(b, RECORDED.createauxblock.fields);
    assert.equal(b._target, b.target);
    assert.equal(await r.rpc('getauxblock', b.hash, proofFor(r, b.hash)), true);
    assert.equal(r.node.tip().id, b.hash);
    assert.equal(encodeAddress(r.params, r.node.tip().block.header.miner), r.bridge.wallet.address);
    await fault(r.rpc('getauxblock', b.hash), -1);
  } finally {
    await r.close();
  }
});

test('refusals: unknown hash -8, bad hex -1, bad address -8, with the recorded texts', async () => {
  const r = await rig();
  try {
    const b = await r.rpc('createauxblock', addr(r));
    const [c1, m1] = RECORDED.errors.unknownHash;
    await fault(r.rpc('submitauxblock', 'ab'.repeat(32), proofFor(r, b.hash)), c1, m1);
    await fault(r.rpc('submitauxblock', 'not hex', proofFor(r, b.hash)), c1, m1);
    const [c2, m2] = RECORDED.errors.decode;
    await fault(r.rpc('submitauxblock', b.hash, 'zz'), c2, m2);
    await fault(r.rpc('submitauxblock', b.hash, 'abc'), c2, m2);
    await fault(r.rpc('submitauxblock', b.hash, '00'), c2, m2);
    await fault(r.rpc('submitauxblock', b.hash, ''), c2, m2);
    await fault(r.rpc('submitauxblock', b.hash, 7), c2, m2);
    await fault(r.rpc('submitauxblock', b.hash, '00'.repeat(22_101)), c2, m2);
    const [c3, m3] = RECORDED.errors.invalidAddress;
    await fault(r.rpc('createauxblock', 'rlmeow1nonsense'), c3, m3);
    const mainAddr = encodeAddress(getParams('main'), keyFromMnemonic(newMnemonic()).address);
    await fault(r.rpc('createauxblock', mainAddr), c3, m3);
    assert.equal(r.node.submits.length, 0);
  } finally {
    await r.close();
  }
});

test('before the switch every aux call answers -1 not yet available', async () => {
  const [code, text] = RECORDED.errors.notYet;
  const never = await rig({ switchAt: null });
  try {
    await fault(never.rpc('createauxblock', addr(never)), code, text);
    await fault(never.rpc('getauxblock'), code, text);
    await fault(never.rpc('submitauxblock', 'ab'.repeat(32), '00'), code, text);
    await fault(never.rpc('getauxblock', 'ab'.repeat(32), '00'), code, text);
    assert.equal(never.node.requests.filter((x) => x.startsWith('GET /mining/template')).length, 0);
  } finally {
    await never.close();
  }
  const later = await rig({ switchAt: 5, height: 3 });
  try {
    await fault(later.rpc('getauxblock'), code, text);
    later.node.mine(1);
    const b = await later.rpc('getauxblock');
    assert.equal(b.height, 5);
  } finally {
    await later.close();
  }
});

test('a node of another network is refused', async () => {
  const r = await rig();
  try {
    r.node.network = 'testnet';
    await fault(r.rpc('getauxblock'), -1);
    assert.equal(r.node.requests.filter((x) => x.startsWith('GET /mining/template')).length, 0);
  } finally {
    await r.close();
  }
});

test('the merge mined header has nonce 0 whatever nonce the template carries', async () => {
  const r = await rig();
  try {
    let seen: ReturnType<typeof parseHeader> | undefined;
    r.node.templateHook = (t) => {
      const h = parseHeader(fromHex(String(t.headerHex)));
      h.nonce = 7n;
      t.headerHex = toHex(serializeHeader(h));
      seen = h;
    };
    const b = await r.rpc('createauxblock', addr(r));
    assert.ok(seen);
    assert.equal(b.hash, toHex(blockId({ ...seen, version: auxVersion(r.params), nonce: 0n })));
  } finally {
    await r.close();
  }
});

test('a template that does not match the request is refused and nothing is cached', async () => {
  const r = await rig();
  try {
    const a = addr(r);
    const other = keyFromMnemonic(newMnemonic()).address;
    const header = (t: Record<string, unknown>, change: (h: ReturnType<typeof parseHeader>) => void) => {
      const h = parseHeader(fromHex(String(t.headerHex)));
      change(h);
      t.headerHex = toHex(serializeHeader(h));
    };
    const wrong: [string, (t: Record<string, unknown>) => void][] = [
      ['header version 1', (t) => header(t, (h) => { h.version = 1; })],
      ['header version merge mined', (t) => header(t, (h) => { h.version = auxVersion(r.params); })],
      ['difficultyUntil not a number', (t) => { t.difficultyUntil = 'soon'; }],
      ['height', (t) => { t.height = Number(t.height) + 1; }],
      ['a height below the switch', (t) => { t.height = 1; header(t, (h) => { h.height = 1; }); }],
      ['miner', (t) => header(t, (h) => { h.miner = other; })],
      ['extra', (t) => header(t, (h) => { h.extra = new Uint8Array(32).fill(9); })],
      ['difficultyUntil not after the timestamp', (t) => { t.difficultyUntil = parseHeader(fromHex(String(t.headerHex))).timestamp; }],
      ['reward', (t) => { t.reward = '-5'; }],
      ['header', (t) => { t.headerHex = 'abcd'; }],
    ];
    for (const [what, hook] of wrong) {
      r.node.templateHook = hook;
      await fault(r.rpc('createauxblock', a), -1);
      assert.equal(r.bridge.cache.size().blocks, 0, what);
    }
    r.node.templateHook = null;
    assert.ok(await r.rpc('createauxblock', a));
  } finally {
    await r.close();
  }
});

test('no peers gives -9 and syncing gives -10', async () => {
  const r = await rig();
  try {
    r.node.peers = 0;
    await fault(r.rpc('getauxblock'), ...RECORDED.errors.noPeers);
    await fault(r.rpc('submitauxblock', 'ab'.repeat(32), '00'), RECORDED.errors.noPeers[0]);
    r.node.peers = 2;
    r.node.syncing = true;
    await fault(r.rpc('createauxblock', addr(r)), ...RECORDED.errors.syncing);
    r.node.syncing = false;
    assert.ok(await r.rpc('getauxblock'));
  } finally {
    await r.close();
  }
});

test('cache rule: the same payout address gets the same block while nothing changes', async () => {
  const r = await rig();
  try {
    const a = addr(r);
    const b1 = await r.rpc('createauxblock', a);
    r.clock.ms += 3600_000;
    const b2 = await r.rpc('createauxblock', a);
    assert.equal(b2.hash, b1.hash);
    assert.equal(r.node.requests.filter((x) => x.startsWith('GET /mining/template')).length, 1);
  } finally {
    await r.close();
  }
});

test('cache rule: one block per payout address', async () => {
  const r = await rig();
  try {
    const a = await r.rpc('createauxblock', addr(r));
    const b = await r.rpc('createauxblock', addr(r));
    assert.notEqual(a.hash, b.hash);
    assert.equal(r.bridge.cache.size().addresses, 2);
  } finally {
    await r.close();
  }
});

test('cache rule: a new tip rebuilds the block and forgets every old hash', async () => {
  const r = await rig();
  try {
    const a = addr(r);
    const b1 = await r.rpc('createauxblock', a);
    r.node.mine(1);
    const b2 = await r.rpc('createauxblock', a);
    assert.notEqual(b2.hash, b1.hash);
    assert.equal(b2.previousblockhash, r.node.tip().id);
    await fault(r.rpc('submitauxblock', b1.hash, proofFor(r, b1.hash)), -8, 'block hash unknown');
  } finally {
    await r.close();
  }
});

test('cache rule: a changed mempool rebuilds the block only after more than 60 s', async () => {
  const r = await rig();
  try {
    const a = addr(r);
    const b1 = await r.rpc('createauxblock', a);
    mempoolTx(r);
    r.clock.ms += 30_000;
    assert.equal((await r.rpc('createauxblock', a)).hash, b1.hash);
    r.clock.ms += 30_000;
    assert.equal((await r.rpc('createauxblock', a)).hash, b1.hash, 'exactly 60 s is not more than 60 s');
    r.clock.ms += 1000;
    const b2 = await r.rpc('createauxblock', a);
    assert.notEqual(b2.hash, b1.hash);
    assert.ok(b2.coinbasevalue > b1.coinbasevalue, 'the new block carries the fee of the new transaction');
    // The mempool did not change again, so time alone rebuilds nothing.
    r.clock.ms += 600_000;
    assert.equal((await r.rpc('createauxblock', a)).hash, b2.hash);
  } finally {
    await r.close();
  }
});

test('cache rule: the clock reaching difficultyUntil rebuilds the block', async () => {
  const r = await rig();
  try {
    const a = addr(r);
    const until = Math.floor(r.clock.ms / 1000) + 100;
    r.node.difficultyUntil = until;
    const b1 = await r.rpc('createauxblock', a);
    r.clock.ms = (until - 1) * 1000;
    assert.equal((await r.rpc('createauxblock', a)).hash, b1.hash);
    r.node.difficultyUntil = null;
    r.clock.ms = until * 1000;
    const b2 = await r.rpc('createauxblock', a);
    assert.notEqual(b2.hash, b1.hash);
    r.clock.ms += 3600_000;
    assert.equal((await r.rpc('createauxblock', a)).hash, b2.hash);
  } finally {
    await r.close();
  }
});

test('cache rule: every block handed out stays submittable until the tip changes', async () => {
  const r = await rig();
  try {
    const a = addr(r);
    r.node.difficultyUntil = Math.floor(r.clock.ms / 1000) + 10;
    const b1 = await r.rpc('createauxblock', a);
    r.clock.ms += 10_000;
    r.node.difficultyUntil = null;
    const b2 = await r.rpc('createauxblock', a);
    assert.notEqual(b2.hash, b1.hash);
    assert.equal(await r.rpc('submitauxblock', b1.hash, proofFor(r, b1.hash)), true);
    assert.equal(r.node.tip().id, b1.hash);
  } finally {
    await r.close();
  }
});

test('cache rule: the cache is bounded in addresses, and a new address past the bound is refused, never a held block', async () => {
  const r = await rig({ cache: { maxAddresses: 2, maxBlocks: 3 } });
  try {
    const first = await r.rpc('createauxblock', addr(r));
    await r.rpc('createauxblock', addr(r));
    for (let i = 0; i < 3; i++) await fault(r.rpc('createauxblock', addr(r)), -1, 'payout address limit reached');
    const s = r.bridge.cache.size();
    assert.ok(s.addresses <= 2 && s.blocks <= 3, JSON.stringify(s));
    assert.equal(await r.rpc('submitauxblock', first.hash, proofFor(r, first.hash)), true);
  } finally {
    await r.close();
  }
});

test('a proof in the Go pool\'s exact shape is accepted: tree of size 1, 12 byte trailer, sequence 0', async () => {
  for (const which of ['324', '295'] as const) {
    const r = await rig();
    try {
      const b = await r.rpc('createauxblock', addr(r));
      const proof = poolProof(r.params, b.hash, r.node.difficulty, which);
      assert.equal(await r.rpc('submitauxblock', b.hash, proof), true, which);
      assert.equal(r.node.tip().id, b.hash);
      assert.equal(r.node.submits[0].auxpowHex, proof);
    } finally {
      await r.close();
    }
  }
});

test('a recorded Dogecoin proof decodes, and for our block the node refuses it, so the answer is false', async () => {
  const r = await rig();
  try {
    const b = await r.rpc('createauxblock', addr(r));
    for (const which of ['324', '295'] as const) {
      const { proof } = recordedProof(which);
      assert.equal(await r.rpc('submitauxblock', b.hash, proof), false, which);
      // Cut by one byte it no longer decodes, as in the recording.
      await fault(r.rpc('submitauxblock', b.hash, proof.slice(0, -2)), ...RECORDED.errors.decode);
    }
    assert.equal(r.node.submits.length, 2);
  } finally {
    await r.close();
  }
});

test('a hash built on an older tip goes to the node, which no longer holds its template, and answers -8', async () => {
  const r = await rig();
  try {
    const b = await r.rpc('createauxblock', addr(r));
    r.node.mine(1);
    await fault(r.rpc('submitauxblock', b.hash, proofFor(r, b.hash)), -8, 'block hash unknown');
    assert.equal(r.node.submits.length, 1, 'the node judged it');
  } finally {
    await r.close();
  }
});

test('a template the node no longer holds makes the hash unknown', async () => {
  const r = await rig();
  try {
    const a = addr(r);
    const b = await r.rpc('createauxblock', a);
    r.node.templates.clear();
    await fault(r.rpc('submitauxblock', b.hash, proofFor(r, b.hash)), -8, 'block hash unknown');
    const b2 = await r.rpc('createauxblock', a);
    assert.notEqual(b2.hash, b.hash);
    assert.equal(await r.rpc('submitauxblock', b2.hash, proofFor(r, b2.hash)), true);
  } finally {
    await r.close();
  }
});

test('one cache for both calls: getauxblock after a new tip never breaks what createauxblock handed out', async () => {
  // Dogecoin 1.14.9 fails here with -1 "invalid difficulty bits in block" (recorded probe
  // probe-createauxblock-after-getauxblock). The bridge must not.
  const r = await rig();
  try {
    const a = addr(r);
    await r.rpc('createauxblock', a);
    r.node.mine(1);
    const g = await r.rpc('getauxblock');
    const c = await r.rpc('createauxblock', a);
    assert.equal(c.previousblockhash, g.previousblockhash);
    assert.equal((await r.rpc('createauxblock', a)).hash, c.hash);
    await r.rpc('getauxblock');
    assert.equal(await r.rpc('submitauxblock', c.hash, proofFor(r, c.hash)), true);
  } finally {
    await r.close();
  }
});
