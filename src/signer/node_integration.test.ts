// The signer against the real node code (ChainState and the HTTP API), in process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockId, devSecretKeys, signCert, toHex } from '../core/index.ts';
import { startApi } from '../node/api.ts';
import { Clock, addr, mine, openChain, regtest } from '../node/testkit.ts';
import { NodeClient } from './client.ts';
import { Signer } from './signer.ts';

test('signer posts the certificate and checkpoints 10 and 20 to a real node', async () => {
  const clock = new Clock();
  const chain = openChain(clock);
  const api = await startApi({ chain, port: 0, host: '127.0.0.1' });
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-signer-int-'));
  try {
    mine(chain, clock, addr('miner'), 22);
    const dev = devSecretKeys(regtest);
    const cert = signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0);
    const lines: string[] = [];
    const s = new Signer({
      params: regtest,
      client: new NodeClient(`http://127.0.0.1:${api.port}`),
      stateDir: dir,
      key: dev.checkpoint,
      cert,
      log: (l) => lines.push(l),
      pollMs: 10,
    });
    await s.step();
    assert.deepEqual(s.signedHeights(), [10, 20], lines.join('\n'));
    const latest = chain.latestCheckpoint();
    assert.equal(latest?.height, 20);
    assert.equal(toHex(latest!.blockId), toHex(blockId(chain.blockAt(20)!.header)));
    assert.equal(chain.currentCert()?.serial, 1);
    assert.ok(lines.some((l) => /^signed checkpoint height 20 block [0-9a-f]{64} \(accepted\)$/.test(l)), lines.join('\n'));
  } finally {
    await api.close();
    chain.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
