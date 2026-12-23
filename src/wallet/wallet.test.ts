import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COIN, encodeAddress, getParams, keyFromMnemonic, minFeeForTx, serializeTx, txId, toHex, verifyTxSignature } from '../core/index.ts';
import { execFileSync } from 'node:child_process';
import { InputError, formatAmount, parseAmount } from './amount.ts';
import { NodeClient } from './client.ts';
import { startFakeNode } from './fake-node.ts';
import { AddressMismatchError, WrongPasswordError, decryptKeystore, encryptKeystore, readKeystore, unlockKeystore, walletAddress, writeKeystore } from './keystore.ts';
import { KeySession, startUiServer } from './server.ts';
import { TWO_KEYS_NOTE, UnclearSendError, checkRecipient, planSend, sendNow, submitSigned, transferMinFee } from './wallet.ts';

const params = getParams('regtest');
const PHRASE = Array(23).fill('abandon').join(' ') + ' art';
const FAST = { N: 1 << 12, r: 8, p: 1 };
const PASSWORD = 'correct horse 9';

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'lmeow-wallet-'));
}

// A wallet key takes about a third of a second to make, so each is made once.
const KEY = keyFromMnemonic(PHRASE);
const OTHER = walletAddress(params, keyFromMnemonic(Array(23).fill('zoo').join(' ') + ' vote'));

function otherAddress(): string {
  return OTHER;
}

test('keystore round trip with the default settings', () => {
  const ks = encryptKeystore(params, PHRASE, PASSWORD);
  assert.equal(ks.version, 1);
  assert.equal(ks.kdf.name, 'scrypt');
  assert.equal(ks.kdf.N, 1 << 17);
  assert.equal(ks.cipher.name, 'aes-256-gcm');
  assert.ok(!JSON.stringify(ks).includes('abandon'));
  assert.equal(decryptKeystore(ks, PASSWORD), PHRASE);
  const key = unlockKeystore(params, ks, PASSWORD);
  assert.equal(walletAddress(params, key), ks.address);
});

test('keystore file on disk round trips and is never overwritten', () => {
  const dir = tmp();
  try {
    const file = join(dir, 'w.json');
    const ks = encryptKeystore(params, PHRASE, PASSWORD, FAST);
    writeKeystore(file, ks);
    assert.deepEqual(readKeystore(file), ks);
    assert.throws(() => writeKeystore(file, ks), InputError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wrong password fails cleanly', () => {
  const ks = encryptKeystore(params, PHRASE, PASSWORD, FAST);
  assert.throws(() => decryptKeystore(ks, 'wrong password'), WrongPasswordError);
  assert.throws(() => unlockKeystore(params, ks, ''), WrongPasswordError);
});

test('a phrase that derives another address than the stored one gives its own error, not wrong password', () => {
  const ks = encryptKeystore(params, PHRASE, PASSWORD, FAST);
  // Same network name, other address text: stands in for a changed key or address library.
  const changed = { ...params, addressPrefix: 'xlmeow' };
  const derived = walletAddress(changed, keyFromMnemonic(PHRASE));
  assert.throws(
    () => unlockKeystore(changed, ks, PASSWORD),
    (e: unknown) =>
      e instanceof AddressMismatchError &&
      !(e instanceof WrongPasswordError) &&
      e.stored === ks.address &&
      e.derived === derived &&
      /password is right/.test(e.message),
  );
  assert.throws(() => unlockKeystore(changed, ks, 'wrong password'), WrongPasswordError);
});

test('a tampered file fails', () => {
  const ks = encryptKeystore(params, PHRASE, PASSWORD, FAST);
  const flip = (hex: string) => (hex[0] === '0' ? '1' : '0') + hex.slice(1);
  assert.throws(() => decryptKeystore({ ...ks, ciphertext: flip(ks.ciphertext) }, PASSWORD), WrongPasswordError);
  assert.throws(() => decryptKeystore({ ...ks, cipher: { ...ks.cipher, tag: flip(ks.cipher.tag) } }, PASSWORD), WrongPasswordError);
  assert.throws(() => decryptKeystore({ ...ks, address: otherAddress() }, PASSWORD), WrongPasswordError);
  assert.throws(() => decryptKeystore({ ...ks, kdf: { ...ks.kdf, salt: flip(ks.kdf.salt) } }, PASSWORD), WrongPasswordError);
  assert.throws(() => decryptKeystore({ ...ks, version: 2 }, PASSWORD), /format version 2/);
  const dir = tmp();
  try {
    const file = join(dir, 'w.json');
    writeFileSync(file, '{"format":"lmeow-wallet"');
    assert.throws(() => readKeystore(file), /damaged/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the same phrase always gives the same address', () => {
  const a = walletAddress(params, keyFromMnemonic(PHRASE));
  const b = walletAddress(params, keyFromMnemonic('  ' + PHRASE.replace(/ /g, '   ') + '\n'));
  const c = encryptKeystore(params, PHRASE.toUpperCase(), PASSWORD, FAST).address;
  assert.equal(a, b);
  assert.equal(a, c);
  assert.ok(a.startsWith('rlmeow1'));
});

test('amount parsing is exact', () => {
  assert.equal(parseAmount('1'), COIN);
  assert.equal(parseAmount('0.00000001'), 1n);
  assert.equal(parseAmount('9999'), 9999n * COIN);
  assert.equal(parseAmount('.5'), COIN / 2n);
  assert.equal(parseAmount(' 2.10 '), 210_000_000n);
  for (const bad of ['1.123456789', '-1', '1e3', 'abc', '', '.', '1.', '1,000', '0x10', '+1', '1 2']) {
    assert.throws(() => parseAmount(bad), InputError, bad);
  }
  assert.throws(() => parseAmount('184467440737.09551616'), InputError);
  assert.equal(formatAmount(123456789012345678n), '1,234,567,890.12345678');
  assert.equal(formatAmount(COIN / 100n), '0.01');
});

test('addresses for the wrong network or with a bad checksum are refused with a sentence', () => {
  const key = KEY;
  const good = walletAddress(params, key);
  assert.equal(checkRecipient(params, good).length, 32);
  const testnetAddr = encodeAddress(getParams('testnet'), key.address);
  assert.throws(() => checkRecipient(params, testnetAddr), /belongs to the testnet network/);
  const typo = good.slice(0, -1) + (good.endsWith('q') ? 'p' : 'q');
  assert.throws(() => checkRecipient(params, typo), /typo/);
});

const FIRST = 5355n * 1000n;
const REPEAT = 3403n * 1000n;

test('size based fees: first transfer 0.05355, repeat 0.03403, a memo adds its bytes', () => {
  const me = walletAddress(params, KEY);
  assert.equal(transferMinFee(params, 0, new Uint8Array(0)), FIRST);
  assert.equal(transferMinFee(params, 2, new Uint8Array(0)), REPEAT);
  assert.equal(formatAmount(FIRST), '0.05355');
  assert.equal(formatAmount(REPEAT), '0.03403');
  const first = planSend(params, me, { balance: 10n * COIN, keyKnown: false }, { to: otherAddress(), amount: '1', memo: 'for the cat' });
  assert.equal(first.txType, 0);
  assert.equal(first.fee, FIRST + 11_000n);
  const repeat = planSend(params, me, { balance: 10n * COIN, keyKnown: true }, { to: otherAddress(), amount: '1' });
  assert.equal(repeat.txType, 2);
  assert.equal(repeat.fee, REPEAT);
  assert.equal(formatAmount(repeat.total), '1.03403');
  const pricier = planSend(params, me, { balance: 10n * COIN, keyKnown: true, feeParams: { ...params, minFeePerByte: 2000n } }, { to: otherAddress(), amount: '1' });
  assert.equal(pricier.fee, 2n * REPEAT);
});

test('a fee typed below the minimum gets one sentence with the right number', () => {
  const me = walletAddress(params, KEY);
  assert.throws(() => planSend(params, me, { balance: 10n * COIN, keyKnown: false }, { to: otherAddress(), amount: '1', fee: '0.05' }), /at least 0\.05355 LMEOW/);
  assert.throws(() => planSend(params, me, { balance: 10n * COIN, keyKnown: true }, { to: otherAddress(), amount: '1', fee: '0.01' }), /at least 0\.03403 LMEOW/);
  const ok = planSend(params, me, { balance: 10n * COIN, keyKnown: true }, { to: otherAddress(), amount: '1', fee: '0.1' });
  assert.equal(ok.fee, COIN / 10n);
});

test('type 0 while the key is unknown, type 2 once the node says keyKnown, nonce from the node', async () => {
  const node = await startFakeNode(params, 100n * COIN, 7);
  try {
    const key = KEY;
    const me = walletAddress(params, key);
    const client = new NodeClient(node.url);
    const r = await sendNow(params, client, key, me, { to: otherAddress(), amount: '1.5', memo: 'for the cat' });
    const tx = node.received[0];
    assert.equal(tx.type, 0);
    assert.equal(tx.nonce, 7);
    assert.equal(tx.amount, 150_000_000n);
    assert.equal(tx.type === 0 && tx.fee, FIRST + 11_000n);
    assert.ok(verifyTxSignature(params, tx));
    assert.equal(r.nonce, 7);
    assert.equal(r.fellBack, false);

    const still = await sendNow(params, client, key, me, { to: otherAddress(), amount: '1' });
    assert.equal(still.tx.type, 0, 'the key only counts once the node reports it');
    assert.equal(still.nonce, 8);

    node.keyKnown = true;
    const second = await sendNow(params, client, key, me, { to: otherAddress(), amount: '1' });
    const t2 = node.received[2];
    assert.equal(t2.type, 2);
    assert.equal(t2.nonce, 9);
    assert.equal(t2.type === 2 && t2.fee, REPEAT);
    assert.ok(verifyTxSignature(params, t2, key.publicKey));
    assert.equal(second.plan.txType, 2);

    const hist = await client.history(me);
    assert.equal(hist.length, 3);
    assert.equal(hist[0].memo, 'for the cat');
    assert.equal(hist[2].from, me);
    assert.equal(hist[2].amount, COIN);
    assert.equal(hist[2].fee, REPEAT);
  } finally {
    await node.close();
  }
});

test('a type 2 refused with unknown-key sends nothing at a higher fee', async () => {
  const node = await startFakeNode(params, 100n * COIN, 0);
  try {
    const key = KEY;
    const me = walletAddress(params, key);
    const client = new NodeClient(node.url);
    node.keyKnown = true;
    await assert.rejects(sendNow(params, client, key, me, { to: otherAddress(), amount: '2' }, REPEAT), /no longer holds this address's key.*first transfer at 0\.05355 LMEOW\. Nothing was sent/);
    await assert.rejects(sendNow(params, client, key, me, { to: otherAddress(), amount: '2' }), /first transfer at 0\.05355/);
    assert.equal(node.received.length, 0);
    node.keyKnown = false;
    const r = await sendNow(params, client, key, me, { to: otherAddress(), amount: '2' }, FIRST);
    assert.equal(r.fellBack, false);
    assert.equal(node.received[0].type, 0);
    assert.equal(r.plan.fee, FIRST);
  } finally {
    await node.close();
  }
});

test('a typed fee that covers a first transfer is resent as type 0 at that same fee', async () => {
  const node = await startFakeNode(params, 100n * COIN, 0);
  try {
    const key = KEY;
    const me = walletAddress(params, key);
    const client = new NodeClient(node.url);
    node.keyKnown = true;
    const r = await sendNow(params, client, key, me, { to: otherAddress(), amount: '2', fee: '0.06' }, 6_000_000n);
    assert.equal(r.fellBack, true);
    assert.equal(node.received.length, 1);
    assert.equal(node.received[0].type, 0);
    assert.equal(node.received[0].type === 0 && node.received[0].fee, 6_000_000n);
    node.registry.clear();
    await assert.rejects(sendNow(params, client, key, me, { to: otherAddress(), amount: '2', fee: '0.04' }, 4_000_000n), /first transfer at 0\.05355/);
    assert.equal(node.received.length, 1);
  } finally {
    await node.close();
  }
});

test('a fee that rose after the review is not paid silently', async () => {
  const node = await startFakeNode(params, 100n * COIN, 0);
  try {
    const key = KEY;
    const me = walletAddress(params, key);
    node.minFeePerByte = 3000n;
    await assert.rejects(sendNow(params, new NodeClient(node.url), key, me, { to: otherAddress(), amount: '2' }, FIRST), /fee went up to 0\.16065/);
    assert.equal(node.received.length, 0);
  } finally {
    await node.close();
  }
});

test('overspend is refused before signing, using the fee of the transfer being built', async () => {
  const node = await startFakeNode(params, 10n * COIN, 0);
  try {
    const key = KEY;
    const me = walletAddress(params, key);
    const client = new NodeClient(node.url);
    await assert.rejects(sendNow(params, client, key, me, { to: otherAddress(), amount: '10' }), /Not enough LMEOW.*most you can send is 9\.94645\./);
    node.keyKnown = true;
    await assert.rejects(sendNow(params, client, key, me, { to: otherAddress(), amount: '9.97' }), /most you can send is 9\.96597\./);
    assert.equal(node.received.length, 0);
    const ok = planSend(params, me, { balance: 10n * COIN, keyKnown: false }, { to: otherAddress(), amount: '9.94645' });
    assert.equal(ok.balanceAfter, 0n);
    assert.equal(planSend(params, me, { balance: 10n * COIN, keyKnown: false }, { to: me, amount: '1' }).toSelf, true);
  } finally {
    await node.close();
  }
});

interface Reply { status: number; body: Record<string, unknown> }

function call(port: number, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text.startsWith('{') ? JSON.parse(text) : {} }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('the page API refuses calls without the token, with a foreign origin or a foreign host', async () => {
  const dir = tmp();
  const ui = await startUiServer({ params, walletFile: join(dir, 'w.json'), nodeUrl: 'http://127.0.0.1:1', port: 0, scrypt: FAST });
  try {
    const own = `http://127.0.0.1:${ui.port}`;
    assert.equal((await call(ui.port, 'GET', '/api/state', {})).status, 401);
    assert.equal((await call(ui.port, 'GET', '/api/state', { 'x-wallet-token': 'x'.repeat(43) })).status, 401);
    assert.equal((await call(ui.port, 'POST', '/api/create/start', { origin: own }, {})).status, 401);
    const foreign = await call(ui.port, 'POST', '/api/create/start', { 'x-wallet-token': ui.token, origin: 'http://evil.example' }, {});
    assert.equal(foreign.status, 403);
    assert.equal((await call(ui.port, 'GET', '/api/state', { 'x-wallet-token': ui.token, host: 'evil.example' })).status, 403);
    assert.equal((await call(ui.port, 'GET', '/', { host: `attacker.test:${ui.port}` })).status, 403);
    const ok = await call(ui.port, 'GET', '/api/state', { 'x-wallet-token': ui.token, origin: own });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.hasWallet, false);
    assert.equal((await call(ui.port, 'GET', '/', {})).status, 200);
    assert.ok(ui.url.startsWith(`http://127.0.0.1:${ui.port}/#k=`));
  } finally {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('create through the page requires the words back, then sends with a confirm step', async () => {
  const dir = tmp();
  const node = await startFakeNode(params, 50n * COIN, 3);
  const file = join(dir, 'w.json');
  const ui = await startUiServer({ params, walletFile: file, nodeUrl: node.url, port: 0, scrypt: FAST });
  const h = { 'x-wallet-token': ui.token, origin: `http://127.0.0.1:${ui.port}` };
  try {
    const start = await call(ui.port, 'POST', '/api/create/start', h, {});
    const words = start.body.words as string[];
    const ask = start.body.ask as number[];
    assert.equal(words.length, 24);
    assert.equal(ask.length, 3);
    const wrong = Object.fromEntries(ask.map((n) => [String(n), 'nope']));
    const bad = await call(ui.port, 'POST', '/api/create/finish', h, { words: wrong, password: PASSWORD, password2: PASSWORD });
    assert.equal(bad.status, 400);
    assert.match(String(bad.body.error), /does not match|do not match/);
    assert.throws(() => readFileSync(file));
    const right = Object.fromEntries(ask.map((n) => [String(n), words[n - 1].toUpperCase()]));
    const done = await call(ui.port, 'POST', '/api/create/finish', h, { words: right, password: PASSWORD, password2: PASSWORD });
    assert.equal(done.status, 200, String(done.body.error));
    assert.equal(done.body.unlocked, true);
    assert.ok(!readFileSync(file, 'utf8').includes(words[0] + ' ' + words[1]));

    const self = await call(ui.port, 'POST', '/api/send/check', h, { to: String(done.body.address), amount: '1' });
    assert.equal(self.body.toSelf, true);
    const refused = await call(ui.port, 'POST', '/api/send/confirm', h, { checkId: self.body.checkId });
    assert.equal(refused.status, 400);
    assert.equal(node.received.length, 0);

    const over = await call(ui.port, 'POST', '/api/send/check', h, { to: otherAddress(), amount: '50' });
    assert.equal(over.status, 400);
    const check = await call(ui.port, 'POST', '/api/send/check', h, { to: otherAddress(), amount: '2.5' });
    assert.equal(check.body.amount, '2.5');
    assert.equal(check.body.fee, '0.05355');
    assert.equal(check.body.total, '2.55355');
    assert.equal(check.body.firstTransfer, true);
    const low = await call(ui.port, 'POST', '/api/send/check', h, { to: otherAddress(), amount: '1', fee: '0.01' });
    assert.equal(low.status, 400);
    assert.match(String(low.body.error), /at least 0\.05355 LMEOW/);
    const sent = await call(ui.port, 'POST', '/api/send/confirm', h, { checkId: check.body.checkId });
    assert.equal(sent.status, 200, String(sent.body.error));
    assert.equal(node.received.length, 1);
    assert.equal(node.received[0].nonce, 3);
    const again = await call(ui.port, 'POST', '/api/send/confirm', h, { checkId: check.body.checkId });
    assert.equal(again.status, 400);
    assert.equal(node.received.length, 1);

    node.keyKnown = true;
    const repeat = await call(ui.port, 'POST', '/api/send/check', h, { to: otherAddress(), amount: '1' });
    assert.equal(repeat.body.fee, '0.03403');
    assert.equal(repeat.body.firstTransfer, false);
    const sent2 = await call(ui.port, 'POST', '/api/send/confirm', h, { checkId: repeat.body.checkId });
    assert.equal(sent2.status, 200, String(sent2.body.error));
    assert.equal(sent2.body.fellBack, false);
    assert.equal(node.received[1].type, 2);

    node.registry.clear();
    const after = await call(ui.port, 'POST', '/api/send/check', h, { to: otherAddress(), amount: '1' });
    assert.equal(after.body.fee, '0.03403');
    const refusedUp = await call(ui.port, 'POST', '/api/send/confirm', h, { checkId: after.body.checkId });
    assert.equal(refusedUp.status, 400);
    assert.match(String(refusedUp.body.error), /no longer holds this address's key.*0\.05355 LMEOW/);
    assert.equal(node.received.length, 2);
    node.keyKnown = false;
    const recheck = await call(ui.port, 'POST', '/api/send/check', h, { to: otherAddress(), amount: '1' });
    assert.equal(recheck.body.fee, '0.05355');
    assert.equal(recheck.body.firstTransfer, true);
    const sent3 = await call(ui.port, 'POST', '/api/send/confirm', h, { checkId: recheck.body.checkId });
    assert.equal(sent3.status, 200, String(sent3.body.error));
    assert.equal(sent3.body.fellBack, false);
    assert.equal(node.received[2].type, 0);

    const hist = await call(ui.port, 'GET', '/api/history', h);
    const items = hist.body.items as { direction: string; amount: string }[];
    assert.equal(items.length, 3);
    assert.deepEqual(items.map((i) => i.direction), ['out', 'out', 'out']);
  } finally {
    await ui.close();
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the idle lock drops the key', async () => {
  const s = new KeySession(40);
  const key = keyFromMnemonic(PHRASE);
  s.set(key);
  assert.equal(s.unlocked, true);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.unlocked, false);
  assert.ok(key.secretKey.every((b) => b === 0));
  assert.throws(() => s.use(), /locked itself/);

  const dir = tmp();
  const file = join(dir, 'w.json');
  writeKeystore(file, encryptKeystore(params, PHRASE, PASSWORD, FAST));
  const node = await startFakeNode(params, 5n * COIN, 0);
  const ui = await startUiServer({ params, walletFile: file, nodeUrl: node.url, port: 0, idleMs: 60, scrypt: FAST });
  const h = { 'x-wallet-token': ui.token };
  try {
    assert.equal((await call(ui.port, 'POST', '/api/unlock', h, { password: 'nope nope' })).status, 400);
    assert.equal((await call(ui.port, 'POST', '/api/unlock', h, { password: PASSWORD })).body.unlocked, true);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await call(ui.port, 'GET', '/api/state', { ...h, 'x-wallet-poll': '1' })).body.unlocked, false);
    const late = await call(ui.port, 'POST', '/api/send/check', h, { to: otherAddress(), amount: '1' });
    assert.equal(late.status, 400);
    assert.match(String(late.body.error), /locked itself/);
    assert.equal((await call(ui.port, 'POST', '/api/unlock', h, { password: PASSWORD })).body.unlocked, true);
    assert.equal((await call(ui.port, 'POST', '/api/lock', h, {})).body.unlocked, false);
    assert.equal(ui.session.unlocked, false);
  } finally {
    await ui.close();
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The switch to the backup key at height 12. The fake node starts at tip 10, so the next block is 11.
const SWITCH = 12;
const backupParams = { ...params, backupSwitchHeight: SWITCH };
const BACKUP = 16366n * 1000n;
const FAST_RETRY = { retryMs: 5 };

test('a type 3 is planned once the next block is in the backup era, and its fee covers its size', () => {
  const me = walletAddress(params, KEY);
  const memo = new TextEncoder().encode('for the cat');
  assert.equal(transferMinFee(backupParams, 3, new Uint8Array(0)), BACKUP);
  assert.equal(transferMinFee(backupParams, 3, memo), BACKUP + 11_000n);
  const before = planSend(backupParams, me, { balance: 10n * COIN, keyKnown: true, nextHeight: SWITCH - 1 }, { to: otherAddress(), amount: '1' });
  assert.equal(before.txType, 2);
  assert.equal(before.backupEra, false);
  const after = planSend(backupParams, me, { balance: 10n * COIN, keyKnown: true, nextHeight: SWITCH }, { to: otherAddress(), amount: '1', memo: 'for the cat' });
  assert.equal(after.txType, 3);
  assert.equal(after.backupEra, true);
  assert.equal(after.fee, BACKUP + 11_000n);
  assert.throws(() => planSend(backupParams, me, { balance: 10n * COIN, keyKnown: true, nextHeight: SWITCH }, { to: otherAddress(), amount: '1', fee: '0.1' }), /at least 0\.16366 LMEOW/);
  assert.throws(() => planSend(backupParams, me, { balance: 10n * COIN, keyKnown: true }, { to: otherAddress(), amount: '1' }), /height of the next block/);
});

test('the wallet signs type 0, then type 2, then type 3 once the next height is in the backup era', async () => {
  const node = await startFakeNode(backupParams, 100n * COIN, 0);
  try {
    const me = walletAddress(backupParams, KEY);
    const client = new NodeClient(node.url);
    const first = await sendNow(backupParams, client, KEY, me, { to: otherAddress(), amount: '1' });
    assert.equal(first.tx.type, 0);
    node.keyKnown = true;
    const second = await sendNow(backupParams, client, KEY, me, { to: otherAddress(), amount: '1' });
    assert.equal(second.tx.type, 2);
    node.height = SWITCH - 1;
    const third = await sendNow(backupParams, client, KEY, me, { to: otherAddress(), amount: '1', memo: 'for the cat' });
    const tx = node.received[2];
    assert.equal(tx.type, 3);
    assert.equal(third.plan.nextHeight, SWITCH);
    assert.equal(tx.nonce, 2);
    assert.equal(serializeTx(tx).length, 16366 + 11);
    assert.ok(tx.type === 3 && tx.fee >= minFeeForTx(backupParams, tx));
    assert.equal(tx.type === 3 && tx.fee, BACKUP + 11_000n);
    assert.ok(verifyTxSignature(backupParams, tx));
    assert.deepEqual(node.received.map((t) => t.type), [0, 2, 3]);
  } finally {
    await node.close();
  }
});

test('a wrong-era answer is signed again for the new height at the same nonce, only within the approved fee', async () => {
  const node = await startFakeNode(backupParams, 100n * COIN, 4);
  try {
    const me = walletAddress(backupParams, KEY);
    const client = new NodeClient(node.url);
    node.keyKnown = true;
    node.height = SWITCH - 2;
    // A block arrives between planning and sending, so the next block is in the backup era.
    node.beforeSubmit = () => { node.height = SWITCH - 1; };
    await assert.rejects(sendNow(backupParams, client, KEY, me, { to: otherAddress(), amount: '1' }, REPEAT), /costs 0\.16366 LMEOW\. Nothing was sent/);
    assert.equal(node.received.length, 0);
    node.height = SWITCH - 2;
    const r = await sendNow(backupParams, client, KEY, me, { to: otherAddress(), amount: '1', fee: '0.2' }, COIN / 5n);
    assert.equal(r.tx.type, 3);
    assert.equal(node.received.length, 1);
    assert.equal(node.received[0].type, 3);
    assert.equal(node.received[0].nonce, 4);
  } finally {
    await node.close();
  }
});

test('a node on another chain is refused before anything is signed', async () => {
  const node = await startFakeNode(params, 100n * COIN, 0);
  try {
    const me = walletAddress(params, KEY);
    const client = new NodeClient(node.url);
    node.genesisIdHex = 'ab'.repeat(32);
    await assert.rejects(sendNow(params, client, KEY, me, { to: otherAddress(), amount: '1' }), /is on another chain/);
    assert.equal(node.posts, 0);
    // A node that names no first block is taken as it is.
    node.genesisIdHex = undefined;
    await sendNow(params, client, KEY, me, { to: otherAddress(), amount: '1' });
    assert.equal(node.received.length, 1);
    // A node with another switch height runs other rules.
    await assert.rejects(sendNow(backupParams, client, KEY, me, { to: otherAddress(), amount: '1' }), /switch height/);
    assert.equal(node.received.length, 1);
  } finally {
    await node.close();
  }
});

test('a lost reply is answered by sending the same bytes again, so the node holds exactly one transfer', async () => {
  const node = await startFakeNode(params, 100n * COIN, 0);
  try {
    const me = walletAddress(params, KEY);
    const client = new NodeClient(node.url);
    node.keyKnown = true;
    node.registry.set(toHex(KEY.address), KEY.publicKey);
    node.dropReplies = 1;
    const r = await sendNow(params, client, KEY, me, { to: otherAddress(), amount: '1' }, undefined, FAST_RETRY);
    assert.equal(node.posts, 2);
    assert.equal(node.received.length, 1);
    assert.equal(r.txid, toHex(txId(node.received[0])));

    // No reply to any of the tries: the wallet says so and keeps the signed bytes.
    node.dropReplies = 5;
    const err = await sendNow(params, client, KEY, me, { to: otherAddress(), amount: '2' }, undefined, FAST_RETRY).then(
      () => assert.fail('expected an unclear send'),
      (e: unknown) => e,
    );
    assert.ok(err instanceof UnclearSendError);
    assert.equal(node.received.length, 2);
    node.dropReplies = 0;
    assert.equal(await submitSigned(client, err.signed), err.signed.txid);
    assert.equal(node.received.length, 2);
    assert.equal(node.received[1].nonce, 1);
  } finally {
    await node.close();
  }
});

test('the page sends the same signed bytes again after a lost reply', async () => {
  const dir = tmp();
  const file = join(dir, 'w.json');
  writeKeystore(file, encryptKeystore(params, PHRASE, PASSWORD, FAST));
  const node = await startFakeNode(params, 50n * COIN, 0);
  const ui = await startUiServer({ params, walletFile: file, nodeUrl: node.url, port: 0, scrypt: FAST, submit: { attempts: 2, retryMs: 5 } });
  const h = { 'x-wallet-token': ui.token };
  try {
    assert.equal((await call(ui.port, 'POST', '/api/unlock', h, { password: PASSWORD })).body.unlocked, true);
    const check = await call(ui.port, 'POST', '/api/send/check', h, { to: otherAddress(), amount: '1' });
    node.dropReplies = 2;
    const lost = await call(ui.port, 'POST', '/api/send/confirm', h, { checkId: check.body.checkId });
    assert.equal(lost.status, 400);
    assert.match(String(lost.body.error), /may or may not have arrived/);
    assert.equal(node.received.length, 1);
    const again = await call(ui.port, 'POST', '/api/send/confirm', h, { checkId: check.body.checkId });
    assert.equal(again.status, 200, String(again.body.error));
    assert.equal(again.body.txid, toHex(txId(node.received[0])));
    assert.equal(node.received.length, 1);
    assert.equal(node.posts, 3);
  } finally {
    await ui.close();
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the address command says the address is protected by two keys', () => {
  const dir = tmp();
  try {
    const file = join(dir, 'w.json');
    const ks = encryptKeystore(params, PHRASE, PASSWORD, FAST);
    writeKeystore(file, ks);
    const out = execFileSync(process.execPath, [join(import.meta.dirname, 'main.ts'), 'address', '--wallet', file], { encoding: 'utf8' });
    assert.deepEqual(out.trim().split(/\r?\n/), [ks.address, TWO_KEYS_NOTE]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
