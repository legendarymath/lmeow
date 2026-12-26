// The explorer with blocks of every kind, served from the fake node, on this computer only.
//   node src/monitor/testing/preview.ts [port, default 9370]
// The switch height is 4. Blocks 0 to 3 are version 1. Block 4 is mined alone. Block 5 is merge mined.
// Block 6 is merge mined with proof fields the explorer cannot read. Block 7 has a version the explorer
// does not know. Block 8 says mined alone and carries a proof. Block 9 is merge mined with auxpow null.
// Block 10 is mined alone. Block 11 is merge mined with a full body. Block 12 is merge mined with a
// proof too small for the tree it claims. Ctrl+C stops it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HEADER_BYTES, auxVersion, soloVersion } from '../../core/index.ts';
import { buildConfig } from '../config.ts';
import { AlertStore } from '../alerts.ts';
import { Watcher } from '../watcher.ts';
import { createMonitorServer } from '../server.ts';
import { FakeNode, makeBlock } from './fakeNode.ts';
import type { FakeBlock } from './fakeNode.ts';

const port = Number(process.argv[2] ?? '9370');
const dir = mkdtempSync(join(tmpdir(), 'lmeow-monitor-preview-'));
const probe = buildConfig({ network: 'regtest', nodes: ['http://127.0.0.1:1'], dataDir: dir });
const params = { ...probe.params, auxSwitchHeight: 4 };
const node = await new FakeNode(params).start();
const now = Math.floor(Date.now() / 1000);
const GOOD = { parentHash: '9b'.repeat(16) + '07'.repeat(16), parentVersion: 0x20000000, coinbaseBytes: 231, treeSize: 8, chainIndex: 5, bytes: 490 };
const kinds: Partial<FakeBlock>[] = [
  {},
  {},
  {},
  {},
  { version: soloVersion(params), size: 1_412 },
  { version: auxVersion(params), size: 1_902, auxpow: GOOD },
  { version: auxVersion(params), size: -1, auxpow: { parentHash: '<b>not hex</b>', parentVersion: '0x20', treeSize: 3, chainIndex: 1, bytes: -7 } },
  { version: 0x004e0101, size: 1_902, auxpow: GOOD },
  { version: soloVersion(params), size: 1_902, auxpow: GOOD },
  { version: auxVersion(params), size: 1_902, auxpow: null },
  { version: soloVersion(params), size: 176 },
  { version: auxVersion(params), size: HEADER_BYTES + 4 + GOOD.bytes + params.maxBlockBodyBytes, auxpow: GOOD },
  { version: auxVersion(params), size: 1_902, auxpow: { ...GOOD, bytes: 300, treeSize: 2 ** 30, chainIndex: 7 } },
];
for (const [i, k] of kinds.entries()) node.blocks.push({ ...makeBlock(node.blocks[i - 1], now - (kinds.length - i) * 120), ...k });

const cfg = { ...buildConfig({ network: 'regtest', nodes: [{ name: 'fake node', url: node.url }], dataDir: dir }), params };
const store = new AlertStore({ dataDir: dir, webhookUrl: null, now: () => Date.now() / 1000 });
const watcher = new Watcher(cfg, { store });
const server = createMonitorServer(watcher);
server.listen(port, '127.0.0.1', () => {
  watcher.start();
  console.log(`Explorer: http://127.0.0.1:${port}/explorer`);
  for (const h of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) console.log(`Block ${h}: http://127.0.0.1:${port}/explorer/block/${h}`);
});

async function stop(): Promise<void> {
  await watcher.stop();
  server.closeAllConnections();
  server.close();
  await node.stop();
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
