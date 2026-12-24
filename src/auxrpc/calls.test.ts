// The calls of section 7b beyond the aux calls: what each answers, and what each refuses.
//   file:   docs/design/MERGED_MINING.md section 7b names the calls and the fields.
//   memory: the rest of each shape is Bitcoin Core 0.14 as Dogecoin 1.14 has it, from memory
//           (category names immature, generate, orphan, send, receive, confirmations -1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COIN, blockSubsidy, encodeAddress, fromHex, keyFromMnemonic, newMnemonic, toHex } from '../core/index.ts';
import { buildAuxProof } from '../core/testing/auxbuild.ts';
import { REWARD_CONFIRMATIONS } from './rpc.ts';
import { rig, RpcFault } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';

async function fault(p: Promise<unknown>, code: number): Promise<void> {
  await assert.rejects(p, (e: unknown) => e instanceof RpcFault && e.code === code);
}

function keys(v: object): string[] {
  return Object.keys(v).sort();
}

// A merge mined block paid to the bridge's own address, through getauxblock.
async function mineOwn(r: Rig): Promise<string> {
  const b = await r.rpc('getauxblock');
  assert.equal(await r.rpc('getauxblock', b.hash, toHex(buildAuxProof(r.params, fromHex(b.hash), r.node.difficulty))), true);
  return b.hash;
}

test('chain calls answer from the node: getblockcount, getbestblockhash, getconnectioncount, getblockhash', async () => {
  const r = await rig({ height: 5 });
  try {
    assert.equal(await r.rpc('getblockcount'), 5);
    assert.equal(await r.rpc('getbestblockhash'), r.node.tip().id);
    r.node.peers = 7;
    assert.equal(await r.rpc('getconnectioncount'), 7);
    assert.equal(await r.rpc('getblockhash', 2), r.node.chain[2].id);
    await fault(r.rpc('getblockhash', 6), -8);
    await fault(r.rpc('getblockhash', -1), -8);
    await fault(r.rpc('getblockhash', '2'), -3);
  } finally {
    await r.close();
  }
});

test('getblock answers exactly the named fields, with the reward record first in tx', async () => {
  const r = await rig();
  try {
    const own = await mineOwn(r);
    const g = await r.rpc('getblock', own);
    assert.deepEqual(keys(g), ['bits', 'confirmations', 'difficulty', 'hash', 'height', 'merkleroot', 'nonce', 'previousblockhash', 'size', 'strippedsize', 'time', 'tx', 'version', 'versionHex']);
    assert.equal(g.version, 0x004d0101);
    assert.equal(g.versionHex, '004d0101');
    assert.equal(g.nonce, 0);
    assert.equal(g.merkleroot, toHex(r.node.tip().block.header.txRoot));
    // A block below the tip names the next one.
    const below = await r.rpc('getblock', r.node.chain[1].id);
    assert.equal(below.nextblockhash, r.node.chain[2].id);
    assert.equal(g.hash, own);
    assert.equal(g.tx[0], own);
    assert.equal(g.confirmations, 1);
    assert.equal(g.height, r.node.tip().block.header.height);
    assert.equal(g.previousblockhash, r.node.chain[g.height - 1].id);
    assert.ok(g.size > 172 + 4, 'size counts the proof');
    const genesis = await r.rpc('getblock', r.node.chain[0].id);
    assert.equal(genesis.previousblockhash, undefined);
    await fault(r.rpc('getblock', 'ab'.repeat(32)), -5);
    await fault(r.rpc('getblock', own, false), -8);
    // Off the best chain it waits at 0 until a settled block replaces it, then it is -1.
    r.node.orphanTip();
    assert.equal((await r.rpc('getblock', own)).confirmations, 0);
    r.node.mine(11);
    assert.equal((await r.rpc('getblock', own)).confirmations, -1);
  } finally {
    await r.close();
  }
});

test('getblockchaininfo, getinfo, getmininginfo answer the named fields', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, 5n * COIN);
    assert.deepEqual(keys(await r.rpc('getblockchaininfo')), ['bestblockhash', 'blocks', 'chain', 'difficulty', 'headers', 'initialblockdownload', 'warnings']);
    assert.equal((await r.rpc('getblockchaininfo')).chain, 'regtest');
    const info = await r.rpc('getinfo');
    assert.deepEqual(keys(info), ['balance', 'blocks', 'connections', 'difficulty', 'errors', 'relayfee', 'testnet']);
    assert.equal(info.balance, 5);
    assert.equal(info.relayfee, 0.01);
    // Dogecoin answers false on regtest (recorded getinfo).
    assert.equal(info.testnet, false);
    const mi = await r.rpc('getmininginfo');
    assert.deepEqual(keys(mi), ['blocks', 'chain', 'difficulty', 'errors', 'networkhashps', 'pooledtx']);
    assert.equal(mi.networkhashps, 1234);
  } finally {
    await r.close();
  }
});

test('getblocktemplate answers the health check with the next height and parent only', async () => {
  const r = await rig();
  try {
    const t = await r.rpc('getblocktemplate', { rules: ['mweb', 'segwit'] });
    assert.deepEqual(t, { previousblockhash: r.node.tip().id, height: r.node.tip().block.header.height + 1 });
    assert.deepEqual(await r.rpc('getblocktemplate'), t);
    const { status } = await r.call('getblocktemplate', [{ rules: ['segwit'] }]);
    assert.equal(status, 200);
    r.node.peers = 0;
    await fault(r.rpc('getblocktemplate'), -9);
    r.node.peers = 1;
    r.node.syncing = true;
    await fault(r.rpc('getblocktemplate'), -10);
    r.node.syncing = false;
    r.node.network = 'main';
    await fault(r.rpc('getblocktemplate'), -1);
    assert.equal(r.node.requests.filter((x) => x.startsWith('GET /mining/template')).length, 0);
  } finally {
    await r.close();
  }
});

test('getdifficulty uses the Scrypt convention 0xffff * 2^208 / target', async () => {
  const r = await rig();
  try {
    r.node.difficulty = 72_000_000_000n;
    r.node.mine(1);
    const d = await r.rpc('getdifficulty');
    assert.ok(Math.abs(d - (72e9 * 0xffff) / 2 ** 48) < 1e-6, String(d));
    assert.equal(await r.rpc('getnetworkhashps'), 1234);
    await fault(r.rpc('getnetworkhashps', 120), -8);
  } finally {
    await r.close();
  }
});

test('validateaddress checks the bech32m checksum and answers {isvalid: false} alone for a bad address', async () => {
  const r = await rig();
  try {
    const own = await r.rpc('validateaddress', r.bridge.wallet.address);
    assert.deepEqual(own, { isvalid: true, address: r.bridge.wallet.address, ismine: true, iswatchonly: false, isscript: false });
    const other = encodeAddress(r.params, keyFromMnemonic(newMnemonic()).address);
    assert.deepEqual(await r.rpc('validateaddress', other.toUpperCase()), { isvalid: true, address: other, ismine: false, iswatchonly: false, isscript: false });
    // One character changed: the right pattern, the wrong checksum.
    const last = other[other.length - 1] === 'q' ? 'p' : 'q';
    assert.deepEqual(await r.rpc('validateaddress', other.slice(0, -1) + last), { isvalid: false });
    // Mixed case is not an address in bech32m.
    assert.deepEqual(await r.rpc('validateaddress', other.slice(0, 10).toUpperCase() + other.slice(10)), { isvalid: false });
    assert.deepEqual(await r.rpc('validateaddress', 'DFakeDogeAddress'), { isvalid: false });
    assert.equal(await r.rpc('getaccountaddress', ''), r.bridge.wallet.address);
  } finally {
    await r.close();
  }
});

test('getbalance answers the spendable balance and refuses what it cannot answer from the node', async () => {
  const r = await rig();
  try {
    r.node.fund(r.key.address, 7n * COIN);
    assert.equal(await r.rpc('getbalance'), 7);
    assert.equal(await r.rpc('getbalance', '*'), 7);
    assert.equal(await r.rpc('getbalance', '', 1), 7);
    assert.equal(await r.rpc('getbalance', 'another account'), 0);
    await fault(r.rpc('getbalance', '', 0), -8);
    await fault(r.rpc('getbalance', '', 6), -8);
  } finally {
    await r.close();
  }
});

test('a reward record: gettransaction of the block id is immature, then generate at 20 confirmations, orphan off the chain', async () => {
  const r = await rig();
  try {
    const id = await mineOwn(r);
    const height = r.node.tip().block.header.height;
    const g = await r.rpc('gettransaction', id);
    assert.equal(g.txid, id);
    assert.equal(g.generated, true);
    assert.equal(g.confirmations, 1);
    assert.equal(g.details[0].category, 'immature');
    assert.equal(g.details[0].address, r.bridge.wallet.address);
    // Dogecoin's top level amount is 0 while the reward is immature, the value is in details.
    assert.equal(g.amount, 0);
    assert.equal(BigInt(Math.round(g.details[0].amount * 1e8)), blockSubsidy(r.params, height));
    r.node.mine(REWARD_CONFIRMATIONS - 2);
    assert.equal((await r.rpc('gettransaction', id)).details[0].category, 'immature');
    r.node.mine(1);
    const g2 = await r.rpc('gettransaction', id);
    assert.equal(g2.confirmations, REWARD_CONFIRMATIONS);
    assert.equal(g2.details[0].category, 'generate');
    assert.equal(BigInt(Math.round(g2.amount * 1e8)), blockSubsidy(r.params, height));
    await fault(r.rpc('getrawtransaction', id), -5);
    // A block mined for another address is not this wallet's.
    await fault(r.rpc('gettransaction', r.node.tip().id), -5);
    await fault(r.rpc('gettransaction', 'cd'.repeat(32)), -5);
    await fault(r.rpc('gettransaction', 'xyz'), -8);
  } finally {
    await r.close();
  }
  const o = await rig();
  try {
    const id = await mineOwn(o);
    o.node.orphanTip();
    assert.equal((await o.rpc('gettransaction', id)).details[0].category, 'immature');
    o.node.mine(11);
    const g = await o.rpc('gettransaction', id);
    assert.equal(g.details[0].category, 'orphan');
    assert.equal(g.confirmations, 0);
  } finally {
    await o.close();
  }
});

test('listtransactions and listsinceblock list rewards, payments and receipts of the bridge address', async () => {
  const r = await rig();
  try {
    const mark = r.node.tip().id;
    const reward = await mineOwn(r);
    r.node.fund(r.key.address, 10n * COIN);
    const to = encodeAddress(r.params, keyFromMnemonic(newMnemonic()).address);
    const paid = await r.rpc('sendtoaddress', to, 1);
    const pending = await r.rpc('listtransactions');
    assert.deepEqual(pending.map((e: any) => [e.txid, e.category]), [[reward, 'immature'], [paid, 'send']]);
    assert.equal(pending[1].confirmations, 0);
    r.node.mine(1);
    const list = await r.rpc('listtransactions', '*', 10, 0);
    assert.deepEqual(list.map((e: any) => [e.txid, e.category, e.confirmations]), [[reward, 'immature', 2], [paid, 'send', 1]]);
    assert.equal(list[1].amount, -1);
    assert.equal(list[1].fee, -0.05355);
    assert.equal(list[1].blockhash, r.node.tip().id);
    assert.deepEqual((await r.rpc('listtransactions', '*', 1, 0)).map((e: any) => e.txid), [paid]);
    assert.deepEqual((await r.rpc('listtransactions', '*', 1, 1)).map((e: any) => e.txid), [reward]);
    assert.deepEqual(await r.rpc('listtransactions', 'another account'), []);
    await fault(r.rpc('listtransactions', '*', 501), -8);

    const since = await r.rpc('listsinceblock', mark);
    assert.deepEqual(keys(since), ['lastblock', 'transactions']);
    assert.deepEqual(since.transactions.map((e: any) => e.txid), [reward, paid]);
    assert.equal(since.lastblock, r.node.tip().id);
    const later = await r.rpc('listsinceblock', reward);
    assert.deepEqual(later.transactions.map((e: any) => e.txid), [paid]);
    assert.equal((await r.rpc('listsinceblock', mark, 2)).lastblock, r.node.chain[r.node.chain.length - 2].id);
    await fault(r.rpc('listsinceblock', 'ab'.repeat(32)), -5);
    await fault(r.rpc('listsinceblock', mark, 0), -8);
  } finally {
    await r.close();
  }
});

test('a transfer into the bridge address answers as receive', async () => {
  const r = await rig();
  try {
    const { signPayment } = await import('../core/index.ts');
    const k = keyFromMnemonic(newMnemonic());
    r.node.fund(k.address, 10n * COIN);
    const tx = signPayment(r.params, k, { height: 5, keyKnown: false }, { nonce: 0, to: r.key.address, amount: 3n * COIN, fee: 10_000_000n });
    const out = r.node.addTx(tx);
    assert.ok(out.ok);
    const id = out.ok ? out.id : '';
    const g = await r.rpc('gettransaction', id);
    assert.equal(g.amount, 3);
    assert.equal(g.details[0].category, 'receive');
    assert.equal(g.fee, undefined);
  } finally {
    await r.close();
  }
});
