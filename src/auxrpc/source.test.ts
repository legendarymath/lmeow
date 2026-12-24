// Rules that hold for the bridge's source as a whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseSettings } from './settings.ts';
import { RECORDED_DIR, ROOT } from './testing/harness.ts';

const DIR = import.meta.dirname;
// The program itself, not its tests and not the test helpers in testing/.
const program = readdirSync(DIR).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'));
const read = (n: string) => readFileSync(join(DIR, n), 'utf8');

test('no source of randomness but src/core/entropy.ts, and no Math.random', () => {
  for (const n of program) {
    const s = read(n);
    assert.doesNotMatch(s, /Math\.random|randomBytes|randomInt|randomUUID|getRandomValues|webcrypto/, n);
  }
  assert.match(read('auxblocks.ts'), /randomSeed32\(\)/);
});

test('only node.ts opens an outgoing connection, and only to the one node address', () => {
  for (const n of program) {
    const s = read(n);
    const outgoing =
      /\bfetch\(|WebSocket|EventSource/.test(s) ||
      /^import (?!type)[^;]*from 'node:(net|tls|https|dgram|http2|child_process)'/m.test(s) ||
      /^import (?!type)\{[^}]*\b(request|get|Agent)\b[^}]*\} from 'node:http'/m.test(s);
    assert.equal(outgoing, n === 'node.ts' || n === 'zmq.ts', n);
  }
  // zmq.ts only listens. It takes createServer from node:net and never connects anywhere.
  const zmq = read('zmq.ts');
  assert.match(zmq, /^import \{ createServer \} from 'node:net';$/m);
  assert.doesNotMatch(zmq, /createConnection|\.connect\(|fetch\(|node:http/);
  const node = read('node.ts');
  // Requests, and the event stream that shows a restart of the node.
  assert.equal(node.match(/\bfetch\(/g)?.length, 2);
  assert.match(node, /fetch\(this\.base \+ path/);
  assert.match(node, /fetch\(this\.base \+ '\/events'/);
  assert.match(node, /redirect: 'error'/);
});

test('settings: 127.0.0.1 for both sides unless the file says otherwise, and a wide bind needs both lists', () => {
  const s = parseSettings({ network: 'regtest', rpcUser: 'u', rpcPassword: 'p'.repeat(16), keyFile: 'k.json' }, '/tmp');
  assert.equal(s.bindHost, '127.0.0.1');
  assert.equal(s.nodeUrl, 'http://127.0.0.1:29332');
  assert.equal(s.port, 29342);
  assert.equal(s.allowedHosts, null);
  assert.deepEqual(s.allowFrom, ['127.0.0.1', '::1', '::ffff:127.0.0.1']);
  assert.throws(() => parseSettings({ network: 'regtest', rpcUser: 'u', rpcPassword: 'p'.repeat(16), keyFile: 'k', bindHost: '0.0.0.0' }, '/tmp'), /allowedHosts and allowFrom/);
  assert.throws(() => parseSettings({ network: 'regtest', rpcUser: 'u', rpcPassword: 'short', keyFile: 'k' }, '/tmp'), /at least 16/);
  assert.throws(() => parseSettings({ network: 'regtest', rpcUser: 'a:b', rpcPassword: 'p'.repeat(16), keyFile: 'k' }, '/tmp'), /colon/);
  assert.throws(() => parseSettings({ network: 'regnet', rpcUser: 'u', rpcPassword: 'p'.repeat(16), keyFile: 'k' }, '/tmp'), /network/);
  assert.equal(s.zmqPort, null);
  assert.equal(s.params.auxSwitchHeight, null);
  const sw = parseSettings({ network: 'regtest', rpcUser: 'u', rpcPassword: 'p'.repeat(16), keyFile: 'k', auxSwitchHeight: 40 }, '/tmp');
  assert.equal(sw.params.auxSwitchHeight, 40);
  assert.equal(parseSettings({ network: 'testnet', rpcUser: 'u', rpcPassword: 'p'.repeat(16), keyFile: 'k', auxSwitchHeight: 40 }, '/tmp').params.auxSwitchHeight, 40);
  assert.throws(() => parseSettings({ network: 'main', rpcUser: 'u', rpcPassword: 'p'.repeat(16), keyFile: 'k', auxSwitchHeight: 40 }, '/tmp'), /cannot be set on main/);
  for (const bad of [0, -1, 2.5, '40', null]) {
    assert.throws(() => parseSettings({ network: 'regtest', rpcUser: 'u', rpcPassword: 'p'.repeat(16), keyFile: 'k', auxSwitchHeight: bad }, '/tmp'), /auxSwitchHeight/);
  }
  assert.equal(s.zmqHost, '127.0.0.1');
  const z = parseSettings({ network: 'regtest', rpcUser: 'u', rpcPassword: 'p'.repeat(16), keyFile: 'k', zmqPort: 28332 }, '/tmp');
  assert.equal(z.zmqPort, 28332);
  for (const bad of [0, 70000, 1.5, '28332']) {
    assert.throws(() => parseSettings({ network: 'regtest', rpcUser: 'u', rpcPassword: 'p'.repeat(16), keyFile: 'k', zmqPort: bad }, '/tmp'), /zmqPort/);
  }
  assert.throws(() => parseSettings({ network: 'regtest', rpcUser: 'u', rpcPassword: 'p'.repeat(16), keyFile: 'k', nodeUrl: 'http://127.0.0.1:1/x' }, '/tmp'), /nodeUrl/);
  assert.throws(() => parseSettings({ network: 'regtest', rpcUser: 'u', rpcPassword: 'p'.repeat(16), keyFile: 'k', extra: 1 }, '/tmp'), /unknown field/);
});

test('testing/recorded is an exact copy of the rehearsal recordings', (t) => {
  const from = join(ROOT, 'ops', 'rehearsal', 'recorded');
  if (!existsSync(from)) return t.skip('ops/ is not in this copy of the project');
  const files = readdirSync(join(from, 'dogecoin')).filter((n) => n.endsWith('.json'));
  assert.deepEqual(readdirSync(join(RECORDED_DIR, 'dogecoin')).sort(), files.sort());
  for (const n of files) assert.ok(readFileSync(join(from, 'dogecoin', n)).equals(readFileSync(join(RECORDED_DIR, 'dogecoin', n))), n);
  for (const n of ['doge_regtest_324.json', 'doge_regtest_295.json']) assert.ok(readFileSync(join(from, n)).equals(readFileSync(join(RECORDED_DIR, n))), n);
});
