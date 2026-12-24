// Every call recorded from Dogecoin 1.14.9 in ops/rehearsal/recorded/dogecoin/, sent to the bridge
// in the matching state, with the same id, the same jsonrpc field and the same request headers.
// The answers are compared in shape: HTTP status, keys, JSON types and error code. Values differ.
// Every difference that remains is listed in EXPECTED with its reason, and the test fails both on
// a difference that is not listed and on a listed one that no longer happens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { COIN, encodeAddress, sha3 } from '../core/index.ts';
import { basic, poolProof, raw, RECORDED_DIR, rig, ROOT } from './testing/harness.ts';
import type { Rig } from './testing/harness.ts';

interface Entry {
  httpStatus: number;
  requestHeaders: Record<string, string>;
  request: { id: unknown; jsonrpc: string; method: string; params: unknown };
  response: unknown;
}

const DIR = join(RECORDED_DIR, 'dogecoin');
const FILES = readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();

// Differences that remain, each with its reason. Key: method/label: kind path.
const EXPECTED: Record<string, string> = {
  // createauxblock and getauxblock []
  'createauxblock/example: extra _target': 'the brief asks for _target beside target (reader F12, Yiimp reads it). Dogecoin 1.14.9 sends only target.',
  'createauxblock/probe-createauxblock-again-1: extra _target': 'as above',
  'createauxblock/probe-createauxblock-again-2: extra _target': 'as above',
  'createauxblock/probe-createauxblock-other-address: extra _target': 'as above',
  'getauxblock/probe-getauxblock-no-params: extra _target': 'as above',
  'createauxblock/probe-createauxblock-after-getauxblock: status 200 not 500': 'Dogecoin\'s cache fault (README difference 7). The coordinator ruled the bridge must not copy it.',
  'createauxblock/probe-createauxblock-after-getauxblock: error null not -1': 'as above',
  'createauxblock/probe-createauxblock-after-getauxblock: type result object not null': 'as above',
  // getblock
  'getblock/example: missing weight': 'LMEOW has no witness weight. size and strippedsize are given.',
  'getblock/example: missing mediantime': 'the node API has no median time.',
  'getblock/example: missing chainwork': 'the node API has no chain work per block.',
  'getblock/example: missing auxpow': 'Dogecoin writes the whole proof as an object. The node gives a summary in another shape, and no pool reads it.',
  'getblock/probe-getblock-verbose: missing weight': 'as for the examples',
  'getblock/probe-getblock-verbose: missing mediantime': 'as for the examples',
  'getblock/probe-getblock-verbose: missing chainwork': 'as for the examples',
  'getblock/probe-getblock-verbose: missing auxpow': 'as for the examples',
  'getblock/probe-getblock-prev: missing weight': 'as for the examples',
  'getblock/probe-getblock-prev: missing mediantime': 'as for the examples',
  'getblock/probe-getblock-prev: missing chainwork': 'as for the examples',
  'getblock/probe-getblock-prev: missing auxpow': 'as for the examples',
  'getblock/probe-getblock-raw: status 500 not 200': 'the bridge has no raw block bytes (section 7b), so verbose false is -8.',
  'getblock/probe-getblock-raw: error -8 not null': 'as above',
  'getblock/probe-getblock-raw: type result null not string': 'as above',
  // getblockchaininfo
  'getblockchaininfo/example: missing mediantime': 'the node API has no median time.',
  'getblockchaininfo/example: missing verificationprogress': 'not known to the node API.',
  'getblockchaininfo/example: missing chainwork': 'not known to the node API.',
  'getblockchaininfo/example: missing size_on_disk': 'not known to the node API.',
  'getblockchaininfo/example: missing pruned': 'not known to the node API.',
  'getblockchaininfo/example: missing softforks': 'LMEOW has no soft forks to report.',
  'getblockchaininfo/example: missing bip9_softforks': 'LMEOW has no soft forks to report.',
  // getblockheader is not in section 7b.
  'getblockheader/probe-getblockheader: status 404 not 200': 'not a section 7b call, and no pool in the recordings calls it.',
  'getblockheader/probe-getblockheader: error -32601 not null': 'as above',
  'getblockheader/probe-getblockheader: type result null not object': 'as above',
  // getblocktemplate is the smallest object that passes the health check.
  ...Object.fromEntries(
    ['capabilities', 'version', 'rules', 'vbavailable', 'vbrequired', 'transactions', 'coinbaseaux', 'coinbasevalue', 'longpollid', 'target', 'mintime', 'mutable', 'noncerange', 'sigoplimit', 'sizelimit', 'curtime', 'bits', 'default_witness_commitment'].map((k) => [
      `getblocktemplate/probe-getblocktemplate-health-check: missing ${k}`,
      'the coordinator ruled the smallest truthful object, one a block of ours cannot be built from.',
    ]),
  ),
  // getinfo
  ...Object.fromEntries(
    ['version', 'protocolversion', 'walletversion', 'timeoffset', 'proxy', 'keypoololdest', 'keypoolsize', 'paytxfee'].map((k) => [
      `getinfo/probe-getinfo: missing ${k}`,
      'a Dogecoin node or wallet value with no LMEOW counterpart, so the bridge leaves it out.',
    ]),
  ),
  // getmininginfo
  'getmininginfo/probe-getmininginfo: missing currentblocksize': 'the node API does not report the template being built.',
  'getmininginfo/probe-getmininginfo: missing currentblockweight': 'as above',
  'getmininginfo/probe-getmininginfo: missing currentblocktx': 'as above',
  // gettransaction of a reward record
  'gettransaction/example: missing hex': 'a reward record is not a transaction and has no bytes.',
  'gettransaction/probe-gettransaction-not-mine: missing hex': 'as above',
  // validateaddress of a valid address
  ...Object.fromEntries(
    ['example', 'probe-validateaddress-miner'].flatMap((label) =>
      ['scriptPubKey', 'pubkey', 'iscompressed', 'account', 'timestamp', 'hdkeypath', 'hdmasterkeyid'].map((k) => [
        `validateaddress/${label}: missing ${k}`,
        'Bitcoin script and HD wallet fields. LMEOW has no scripts, and the pool reads scriptPubKey for its parent chain only.',
      ]),
    ),
  ),
};

function kind(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

// Shape differences of `ours` against `theirs`, as "kind path" lines.
function diff(theirs: unknown, ours: unknown, path: string, out: string[]): void {
  if (kind(theirs) !== kind(ours)) {
    out.push(`type ${path} ${kind(ours)} not ${kind(theirs)}`);
    return;
  }
  if (Array.isArray(theirs) && Array.isArray(ours)) {
    if (theirs.length > 0 && ours.length > 0) diff(theirs[0], ours[0], `${path}[0]`, out);
    return;
  }
  if (kind(theirs) === 'object') {
    const t = theirs as Record<string, unknown>;
    const o = ours as Record<string, unknown>;
    const prefix = path === 'result' ? '' : `${path}.`;
    for (const k of Object.keys(t)) if (!(k in o)) out.push(`missing ${prefix}${k}`);
    for (const k of Object.keys(o)) if (!(k in t)) out.push(`extra ${prefix}${k}`);
    for (const k of Object.keys(t)) if (k in o) diff(t[k], o[k], `${prefix}${k}`, out);
  }
}

// The request with Dogecoin's values put in our terms by `map`.
async function send(r: Rig, e: Entry, params: unknown, auth = basic()): Promise<{ status: number; body: any; text: string }> {
  const body = JSON.stringify({ id: e.request.id, jsonrpc: e.request.jsonrpc, method: e.request.method, params });
  const headers: Record<string, string> = { authorization: auth, 'content-type': '' };
  for (const [k, v] of Object.entries(e.requestHeaders)) headers[k.toLowerCase()] = v;
  const res = await raw(r.bridge.port, body, headers);
  return { status: res.status, body: res.text === '' ? '' : JSON.parse(res.text), text: res.text };
}

function compare(method: string, label: string, e: Entry, got: { status: number; body: any }, found: string[]): void {
  const at = `${method}/${label}:`;
  if (got.status !== e.httpStatus) found.push(`${at} status ${got.status} not ${e.httpStatus}`);
  if (e.response === '' || got.body === '') {
    if (e.response !== got.body) found.push(`${at} body ${JSON.stringify(got.body)} not ${JSON.stringify(e.response)}`);
    return;
  }
  const theirs = e.response as { result: unknown; error: { code: number } | null; id: unknown };
  const ours = got.body as { result: unknown; error: { code: number } | null; id: unknown };
  assert.deepEqual(Object.keys(ours).sort(), ['error', 'id', 'result'], `${at} envelope`);
  assert.deepEqual(ours.id, theirs.id, `${at} id echoed`);
  const tc = theirs.error ? theirs.error.code : null;
  const oc = ours.error ? ours.error.code : null;
  if (tc !== oc) found.push(`${at} error ${oc} not ${tc}`);
  const lines: string[] = [];
  diff(theirs.result, ours.result, 'result', lines);
  for (const l of lines) found.push(`${at} ${l}`);
}

const POOL_DOGE = 'mqWh32Gm6wkZimQgtE4rPAgbC7arUu6vvK';

// Dogecoin addresses in the recordings stand for addresses of ours: the pool's own one for the
// bridge's address, every other valid one for a fixed address of ours. Invalid text stays as it is.
function addressFor(r: Rig, doge: string): string {
  if (doge === POOL_DOGE) return r.bridge.wallet.address;
  if (!/^[mn2][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(doge)) return doge;
  return encodeAddress(r.params, sha3(new TextEncoder().encode(`replay ${doge}`)));
}

async function mined(r: Rig, address: string): Promise<string> {
  const b = await r.rpc('createauxblock', address);
  assert.equal(await r.rpc('submitauxblock', b.hash, poolProof(r.params, b.hash, r.node.difficulty)), true);
  return b.hash;
}

type Runner = (r: Rig, e: Entry, label: string) => Promise<{ status: number; body: any }>;

const RUN: Record<string, Runner> = {
  async createauxblock(r, e, label) {
    const p = e.request.params as string[];
    if (label === 'probe-createauxblock-after-getauxblock') {
      await r.rpc('createauxblock', r.bridge.wallet.address);
      r.node.mine(1);
      await r.rpc('getauxblock');
    }
    return send(r, e, p.map((a) => addressFor(r, a)));
  },
  async getauxblock(r, e, label) {
    if (label === 'probe-getauxblock-stale-submit') {
      const b = await r.rpc('getauxblock');
      r.node.mine(1);
      return send(r, e, [b.hash, poolProof(r.params, b.hash, r.node.difficulty)]);
    }
    return send(r, e, e.request.params);
  },
  async submitauxblock(r, e, label) {
    const p = e.request.params as string[];
    if (label === 'probe-submitauxblock-unknown-hash') return send(r, e, p);
    if (label === 'probe-submitauxblock-duplicate') {
      const b = await r.rpc('createauxblock', r.bridge.wallet.address);
      const proof = poolProof(r.params, b.hash, r.node.difficulty);
      assert.equal(await r.rpc('submitauxblock', b.hash, proof), true);
      return send(r, e, [b.hash, proof]);
    }
    const b = await r.rpc('createauxblock', r.bridge.wallet.address);
    if (label === 'example') return send(r, e, [b.hash, poolProof(r.params, b.hash, r.node.difficulty)]);
    // The probes on a cached hash keep their proof text: bad hex, a cut proof, a proof for another block.
    return send(r, e, [b.hash, ...p.slice(1)]);
  },
  async getblock(r, e, label) {
    const p = e.request.params as unknown[];
    if (label === 'probe-getblock-unknown') return send(r, e, p);
    const older = await mined(r, r.bridge.wallet.address);
    const id = await mined(r, r.bridge.wallet.address);
    // Dogecoin names nextblockhash for a block below the tip only. Match where the recorded block was.
    const res = (e.response as { result: unknown }).result;
    if (typeof res === 'object' && res !== null && 'nextblockhash' in res) r.node.mine(2);
    return send(r, e, [label === 'probe-getblock-prev' ? older : id, ...p.slice(1)]);
  },
  async getblockhash(r, e) {
    return send(r, e, [1]);
  },
  async getblockheader(r, e) {
    return send(r, e, [r.node.tip().id]);
  },
  async getblockcount(r, e) {
    return send(r, e, e.request.params, basic('pool', 'the wrong password'));
  },
  async gettransaction(r, e, label) {
    const p = e.request.params as string[];
    if (label === 'probe-gettransaction-unknown') return send(r, e, p);
    const id = await mined(r, r.bridge.wallet.address);
    r.node.mine(label === 'example' ? 25 : 1);
    return send(r, e, [id]);
  },
  async sendmany(r, e, label) {
    const [account, to] = e.request.params as [string, Record<string, unknown>];
    // The first recorded sendmany came before the pool's coins were mature: -6.
    if (label === 'example' && e.httpStatus === 200) r.node.fund(r.key.address, 10_000n * COIN);
    const mapped = Object.fromEntries(Object.entries(to).map(([a, v]) => [addressFor(r, a), v]));
    // The amounts go out as the recorded number text, so 1.123456789 stays nine decimals.
    const text = JSON.stringify({ id: e.request.id, jsonrpc: e.request.jsonrpc, method: 'sendmany', params: [account, '__TO__'] }).replace(
      '"__TO__"',
      '{' + Object.entries(mapped).map(([a, v]) => `${JSON.stringify(a)}:${JSON.stringify(v)}`).join(',') + '}',
    );
    const res = await raw(r.bridge.port, text, { authorization: basic(), accept: 'application/json' });
    return { status: res.status, body: JSON.parse(res.text) };
  },
  async validateaddress(r, e) {
    return send(r, e, (e.request.params as string[]).map((a) => addressFor(r, a)));
  },
};

test('replay: every recorded Dogecoin call against the bridge, same shape or a listed difference', async () => {
  const found: string[] = [];
  let calls = 0;
  for (const f of FILES) {
    const rec = JSON.parse(readFileSync(join(DIR, f), 'utf8')) as { method: string; examples: Entry[]; probes: Entry[] };
    const entries: [string, Entry][] = [
      ...rec.examples.map((e) => ['example', e] as [string, Entry]),
      ...rec.probes.map((e) => [String(e.request.id), e] as [string, Entry]),
    ];
    for (const [label, e] of entries) {
      // Each call gets a fresh bridge and node, so no state leaks between them.
      const r = await rig();
      try {
        const run = RUN[rec.method] ?? ((rr: Rig, ee: Entry) => send(rr, ee, ee.request.params));
        const got = await run(r, e, label);
        compare(rec.method, label, e, got, found);
        calls++;
      } finally {
        await r.close();
      }
    }
  }
  const unique = [...new Set(found)].sort();
  const expected = Object.keys(EXPECTED).sort();
  const unlisted = unique.filter((x) => !(x in EXPECTED));
  const gone = expected.filter((x) => !unique.includes(x));
  assert.deepEqual({ unlisted, gone }, { unlisted: [], gone: [] }, `differences:\n${unique.join('\n')}`);
  assert.ok(calls >= 90, `replayed ${calls} calls`);
});

// The real Go pool (dreams-money at 4588b71) against Dogecoin Core 1.14.9 on regtest, every call in
// order, recorded by a logging proxy on a caged machine: ops/rehearsal/recorded_real/dogecoin.jsonl.
// The file stays in ops/ and is read from there. The rented test machine gets no ops/, so there the
// test is skipped.
const REAL = join(ROOT, 'ops', 'rehearsal', 'recorded_real', 'dogecoin.jsonl');

interface Call {
  seq: number;
  time: number;
  requestHeaders: Record<string, string>;
  request: string;
  status: number;
  response: string;
}

const REAL_POOL = 'mnPLZn1mmVBjpoSnTx7HJBqJxbd3rBAFkt';

// Differences that remain over the real run, by method. Each line says why it is right.
const EXPECTED_REAL: Record<string, string> = {
  'createauxblock: extra _target': 'the brief asks for _target beside target (reader F12). Dogecoin 1.14.9 sends only target, and this pool reads only target.',
  'getblock: missing weight': 'LMEOW has no witness weight. size and strippedsize are given.',
  'getblock: missing mediantime': 'the node API has no median time.',
  'getblock: missing chainwork': 'the node API has no chain work per block.',
  'getblock: missing auxpow': 'Dogecoin writes the whole proof as an object. This pool reads only tx and height.',
  'getblockchaininfo: missing mediantime': 'the node API has no median time.',
  'getblockchaininfo: missing verificationprogress': 'not known to the node API.',
  'getblockchaininfo: missing chainwork': 'not known to the node API.',
  'getblockchaininfo: missing size_on_disk': 'not known to the node API.',
  'getblockchaininfo: missing pruned': 'not known to the node API.',
  'getblockchaininfo: missing softforks': 'LMEOW has no soft forks to report.',
  'getblockchaininfo: missing bip9_softforks': 'LMEOW has no soft forks to report.',
  'gettransaction: missing hex': 'a reward record is not a transaction and has no bytes. The pool reads amount, confirmations and details.',
  ...Object.fromEntries(
    ['capabilities', 'version', 'rules', 'vbavailable', 'vbrequired', 'transactions', 'coinbaseaux', 'coinbasevalue', 'longpollid', 'target', 'mintime', 'mutable', 'noncerange', 'sigoplimit', 'sizelimit', 'curtime', 'bits', 'default_witness_commitment'].map((k) => [
      `getblocktemplate: missing ${k}`,
      'the coordinator ruled the smallest truthful object, one a block of ours cannot be built from. The pool only needs HTTP 200.',
    ]),
  ),
  ...Object.fromEntries(
    ['scriptPubKey', 'pubkey', 'iscompressed', 'account', 'timestamp', 'hdkeypath', 'hdmasterkeyid'].map((k) => [
      `validateaddress: missing ${k}`,
      'Bitcoin script and HD wallet fields. LMEOW has no scripts, and the pool uses scriptPubKey for its parent chain only.',
    ]),
  ),
};

test('replay of the real pool run: every one of its Dogecoin calls in order, same form, same shape', { skip: existsSync(REAL) ? false : `${REAL} is missing. ops/ is not on this machine, so the real run cannot be replayed here.` }, async () => {
  const calls = readFileSync(REAL, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Call);
  assert.equal(calls.length, 1746);
  // The proxy writes a call when its answer is done, and the pool has calls in flight at the same
  // time. Seq 1030, a createauxblock, started 5 ms after seq 1031, the submit that moved the tip.
  // So the replay goes by start time.
  calls.sort((x, y) => x.time - y.time || x.seq - y.seq);
  const r = await rig({ height: 30 });
  try {
    // The pool's payout came from matured rewards. Here the key holds enough from the start.
    r.node.fund(r.key.address, 2_000_000n * COIN);
    const ours = new Map<string, string>([[REAL_POOL, r.bridge.wallet.address]]);
    const map = (doge: string): string => {
      const v = ours.get(doge);
      if (v !== undefined) return v;
      if (/^[mn2][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(doge)) {
        const a = encodeAddress(r.params, sha3(new TextEncoder().encode(`replay ${doge}`)));
        ours.set(doge, a);
        return a;
      }
      throw new Error(`seq has a Dogecoin value the replay never saw answered: ${doge}`);
    };
    const found: string[] = [];
    const submitted = new Set<string>();
    let lastDoge = '';
    let lastOurs = '';
    for (const c of calls) {
      const q = JSON.parse(c.request) as { method: string; params: unknown };
      const m = q.method;
      // The request text itself, with each Dogecoin value put in our terms, so its form stays:
      // key order, id, jsonrpc, params null, the amounts' number text.
      let text = c.request;
      const swap = (from: string, to: string) => {
        text = text.split(JSON.stringify(from)).join(JSON.stringify(to));
      };
      if (m === 'validateaddress' || m === 'createauxblock') swap((q.params as string[])[0], map((q.params as string[])[0]));
      if (m === 'getblock' || m === 'gettransaction') swap((q.params as string[])[0], map((q.params as string[])[0]));
      if (m === 'submitauxblock') {
        const [h, proof] = q.params as [string, string];
        const mine = map(h);
        // A proof of 390 bytes has a coinbase branch of 2, like block 295. A second share for the
        // same block gets the other proof, as a second rig's share would differ.
        let which: '324' | '295' = proof.length / 2 === 390 ? '295' : '324';
        if (submitted.has(h)) which = which === '324' ? '295' : '324';
        submitted.add(h);
        swap(h, mine);
        swap(proof, poolProof(r.params, mine, r.node.difficulty, which));
      }
      if (m === 'sendmany') for (const a of Object.keys((q.params as [string, Record<string, unknown>])[1])) swap(a, map(a));
      const headers: Record<string, string> = { authorization: basic(), 'content-type': '' };
      for (const [k, v] of Object.entries(c.requestHeaders)) headers[k.toLowerCase()] = v;
      const res = await raw(r.bridge.port, text, headers);
      const at = `${m}:`;
      if (res.status !== c.status) found.push(`${at} status ${res.status} not ${c.status} (seq ${c.seq})`);
      const theirs = JSON.parse(c.response) as { result: any; error: { code: number; message: string } | null; id: unknown };
      const got = JSON.parse(res.text) as { result: any; error: { code: number; message: string } | null; id: unknown };
      assert.deepEqual(Object.keys(got).sort(), ['error', 'id', 'result'], `${at} envelope (seq ${c.seq})`);
      assert.deepEqual(got.id, theirs.id, `${at} id (seq ${c.seq})`);
      const tc = theirs.error ? theirs.error.code : null;
      const oc = got.error ? got.error.code : null;
      if (tc !== oc) found.push(`${at} error ${oc} not ${tc} (seq ${c.seq})`);
      const lines: string[] = [];
      diff(theirs.result, got.result, 'result', lines);
      for (const l of lines) found.push(`${at} ${l}`);
      // Values that must agree, beyond shape.
      if (m === 'submitauxblock' && got.result !== theirs.result) found.push(`${at} result ${got.result} not ${theirs.result} (seq ${c.seq})`);
      if (theirs.error && got.error && got.error.message !== theirs.error.message) {
        found.push(`${at} message ${JSON.stringify(got.error.message)} (seq ${c.seq})`);
      }
      if (m === 'createauxblock' && theirs.result && got.result) {
        // The cache: the same hash exactly when Dogecoin answered the same hash.
        if ((theirs.result.hash === lastDoge) !== (got.result.hash === lastOurs)) found.push(`${at} cache hash changed where Dogecoin's did not, or the other way (seq ${c.seq})`);
        const prev = ours.get(theirs.result.previousblockhash);
        if (prev !== undefined && prev !== got.result.previousblockhash) found.push(`${at} previousblockhash not the block the pool made the tip (seq ${c.seq})`);
        lastDoge = theirs.result.hash;
        lastOurs = got.result.hash;
        ours.set(theirs.result.hash, got.result.hash);
      }
      if (m === 'getblock' && theirs.result && got.result) {
        ours.set(theirs.result.tx[0], got.result.tx[0]);
      }
      if (m === 'gettransaction' && theirs.result && got.result) {
        // amount 0 exactly while the record is immature, in Dogecoin and here.
        if ((got.result.details[0].category === 'immature') !== (got.result.amount === 0)) found.push(`${at} amount and category disagree (seq ${c.seq})`);
      }
      if (m === 'getblocktemplate' && got.result && got.result.previousblockhash !== ours.get(theirs.result.previousblockhash)) {
        found.push(`${at} previousblockhash is not the tip (seq ${c.seq})`);
      }
    }
    // Lines that carry a seq are failures on their own. Shape lines are listed by method.
    const unique = [...new Set(found)].sort();
    const unlisted = unique.filter((x) => !(x in EXPECTED_REAL));
    const gone = Object.keys(EXPECTED_REAL).filter((x) => !unique.includes(x)).sort();
    assert.deepEqual({ unlisted, gone }, { unlisted: [], gone: [] }, `differences:\n${unique.join('\n')}`);
  } finally {
    await r.close();
  }
});

// Seq 1648 to 1655 of the real run. Two rigs found the same block. The second share's submit came
// after the first was taken: Dogecoin answered HTTP 500 -8, the pool ran its health check, got 200,
// and asked for new work, which was the block it had already been given.
test('the real run\'s failed submit: a second share for a block already taken, the health check, new work', async () => {
  const r = await rig({ height: 30 });
  try {
    const send = async (method: string, params: unknown) => {
      const res = await raw(r.bridge.port, JSON.stringify({ id: 1219, jsonrpc: '2.0', method, params }), { authorization: basic(), accept: 'application/json' });
      return { status: res.status, body: JSON.parse(res.text), text: res.text };
    };
    const addr = r.bridge.wallet.address;
    const a = await send('createauxblock', [addr]);
    assert.equal(a.status, 200);
    const A = a.body.result.hash as string;
    const one = await send('submitauxblock', [A, poolProof(r.params, A, r.node.difficulty, '324')]);
    assert.deepEqual([one.status, one.body.result], [200, true]);
    const b = await send('createauxblock', [addr]);
    const B = b.body.result.hash as string;
    assert.notEqual(B, A);
    assert.equal(b.body.result.previousblockhash, A);
    assert.equal(b.body.result.height, a.body.result.height + 1);
    const sent = r.node.submits.length;
    const two = await send('submitauxblock', [A, poolProof(r.params, A, r.node.difficulty, '295')]);
    assert.equal(two.status, 500);
    // Byte for byte what Dogecoin sent at seq 1651.
    assert.equal(two.text, '{"result":null,"error":{"code":-8,"message":"block hash unknown"},"id":1219}\n');
    assert.equal(r.node.submits.length, sent, 'the stale share never reaches the node');
    const health = await send('getblocktemplate', [{ rules: ['mweb', 'segwit'] }]);
    assert.equal(health.status, 200);
    assert.equal(health.body.error, null);
    assert.equal(health.body.result.previousblockhash, A);
    assert.equal(health.body.result.height, b.body.result.height);
    const again = await send('createauxblock', [addr]);
    assert.deepEqual(again.body.result, b.body.result);
    const three = await send('submitauxblock', [B, poolProof(r.params, B, r.node.difficulty, '324')]);
    assert.deepEqual([three.status, three.body.result], [200, true]);
    const c = await send('createauxblock', [addr]);
    assert.equal(c.body.result.previousblockhash, B);
  } finally {
    await r.close();
  }
});
