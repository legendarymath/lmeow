import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { devSecretKeys, fromHex, getParams, signCert, signCheckpoint } from '../core/index.ts';
import type { Params } from '../core/index.ts';
import { NodeClient } from './client.ts';
import { FakeNode } from './fake_node.ts';
import { ALARM_FILE, STOP_FILE, Signer, decide } from './signer.ts';

interface Rig {
  node: FakeNode;
  dir: string;
  lines: string[];
  make: () => Signer;
}

async function withRig(params: Params, fn: (r: Rig) => Promise<void>, validFrom = 0): Promise<void> {
  const node = new FakeNode(params);
  await node.start();
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-signer-'));
  const lines: string[] = [];
  const dev = devSecretKeys(params);
  const cert = signCert(params, dev.master.secretKey, 1, dev.checkpoint.publicKey, validFrom);
  const make = () =>
    new Signer({ params, client: new NodeClient(node.url), stateDir: dir, key: dev.checkpoint, cert, log: (l) => lines.push(l), pollMs: 10, maxBackoffMs: 50 });
  try {
    await fn({ node, dir, lines, make });
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const regtest = getParams('regtest');
const signed = (n: FakeNode) => n.checkpoints.map((c) => c.height);

test('decide picks multiples of the interval after enough confirmations', () => {
  assert.deepEqual(decide(regtest, undefined, 0, 11), { kind: 'wait', height: 10 });
  assert.deepEqual(decide(regtest, undefined, 0, 12), { kind: 'sign', height: 10 });
  assert.deepEqual(decide(regtest, 10, 0, 100), { kind: 'sign', height: 20 });
  assert.deepEqual(decide(regtest, undefined, 95, 200), { kind: 'sign', height: 100 });
  assert.deepEqual(decide(regtest, 259_190, 0, 400_000), { kind: 'sign', height: 259_200 });
  assert.deepEqual(decide(regtest, 259_200, 0, 400_000), { kind: 'ended' });
});

test('decide signs nothing once the switch to the backup key is set, at any height', () => {
  // The switch is set by a new version of the program. From then on no signed
  // checkpoint counts, far below the switch height too.
  for (const s of [0, 1, 105, 110, 1_000_000]) {
    const switched = { ...regtest, backupSwitchHeight: s };
    assert.deepEqual(decide(switched, undefined, 0, 200), { kind: 'ended' });
    assert.deepEqual(decide(switched, 90, 0, 200), { kind: 'ended' });
    assert.deepEqual(decide(switched, 100, 0, 5), { kind: 'ended' });
  }
});

test('decide never signs at or below a fixed checkpoint', () => {
  const id = 'ab'.repeat(32);
  const fixed = { ...regtest, fixedCheckpoints: [{ height: 45, idHex: id }] };
  // 50 is the first grid height above 45.
  assert.deepEqual(decide(fixed, undefined, 0, 200), { kind: 'sign', height: 50 });
  assert.deepEqual(decide(fixed, 20, 0, 200), { kind: 'sign', height: 50 });
  assert.deepEqual(decide(fixed, 50, 0, 200), { kind: 'sign', height: 60 });
  // A fixed checkpoint on a grid height pushes the first signed one a step up.
  const onGrid = { ...regtest, fixedCheckpoints: [{ height: 50, idHex: id }] };
  assert.deepEqual(decide(onGrid, undefined, 0, 200), { kind: 'sign', height: 60 });
  // A fixed checkpoint at or past the end of the signed ones closes them.
  const past = { ...regtest, fixedCheckpoints: [{ height: regtest.checkpointEndHeight, idHex: id }] };
  assert.deepEqual(decide(past, undefined, 0, 400_000), { kind: 'ended' });
});

test('signs 10, 20 and 30 as the chain grows, each only after 2 confirmations', async () => {
  await withRig(regtest, async ({ node, make }) => {
    const s = make();
    node.grow(11);
    await s.step();
    assert.deepEqual(signed(node), []);
    node.grow(1);
    await s.step();
    assert.deepEqual(signed(node), [10]);
    node.grow(9);
    await s.step();
    assert.deepEqual(signed(node), [10]);
    node.grow(1);
    await s.step();
    node.grow(10);
    await s.step();
    await s.step();
    assert.deepEqual(signed(node), [10, 20, 30]);
    assert.ok(node.checkpoints.every((c) => c.valid));
    assert.deepEqual(
      node.checkpoints.map((c) => c.blockId),
      [10, 20, 30].map((h) => node.idAt(h)),
    );
    assert.equal(node.certPosts, 1);
  });
});

test('signs nothing above checkpointEndHeight and says so once', async () => {
  const small: Params = { ...regtest, checkpointEndHeight: 20 };
  await withRig(small, async ({ node, lines, make }) => {
    const s = make();
    node.grow(60);
    await s.step();
    await s.step();
    assert.deepEqual(signed(node), [10, 20]);
    assert.equal(lines.filter((l) => l.startsWith('checkpoints have ended')).length, 1);
  });
});

test('after a restart an already signed height is not signed again', async () => {
  await withRig(regtest, async ({ node, make }) => {
    node.grow(25);
    await make().step();
    assert.deepEqual(signed(node), [10, 20]);
    const second = make();
    assert.deepEqual(second.signedHeights(), [10, 20]);
    await second.step();
    assert.deepEqual(signed(node), [10, 20]);
    node.grow(7);
    await second.step();
    assert.deepEqual(signed(node), [10, 20, 30]);
  });
});

test('a swapped block at a signed height raises the alarm and stops all signing', async () => {
  await withRig(regtest, async ({ node, dir, lines, make }) => {
    const s = make();
    node.grow(22);
    await s.step();
    assert.deepEqual(signed(node), [10, 20]);
    node.forkAt(15);
    node.grow(20);
    await s.step();
    assert.ok(s.alarmed);
    assert.ok(existsSync(join(dir, ALARM_FILE)));
    assert.ok(lines.some((l) => l.startsWith('ALARM: node shows block') && l.includes('at height 20')));
    await s.step();
    assert.deepEqual(signed(node), [10, 20]);

    const restarted = make();
    assert.ok(restarted.alarmed);
    await restarted.step();
    assert.deepEqual(signed(node), [10, 20]);
  });
});

test('a new block that does not descend from the last signed one is refused', async () => {
  await withRig(regtest, async ({ node, make }) => {
    const s = make();
    node.grow(12);
    await s.step();
    assert.deepEqual(signed(node), [10]);
    const realBlock10 = node.chain[10];
    node.forkAt(5);
    node.grow(10);
    // Put the signed block back at height 10 only, so the height check passes but the branch does not.
    node.chain[10] = realBlock10;
    await s.step();
    assert.match(s.alarmed ?? '', /does not descend from signed block/);
    assert.deepEqual(signed(node), [10]);
  });
});

// A checkpoint signed with the dev key, as an earlier signer would have made it.
function devCheckpoint(height: number, id: string) {
  return signCheckpoint(regtest, devSecretKeys(regtest).checkpoint.secretKey, 1, height, fromHex(id));
}

test('decide continues above a node checkpoint at a height that is not a multiple', () => {
  assert.deepEqual(decide(regtest, 15, 0, 100), { kind: 'sign', height: 20 });
  assert.deepEqual(decide(regtest, 19, 0, 21), { kind: 'wait', height: 20 });
});

test('with the record file deleted the signer signs nothing at or below the node checkpoint', async () => {
  await withRig(regtest, async ({ node, dir, lines, make }) => {
    node.grow(45);
    await make().step();
    assert.deepEqual(signed(node), [10, 20, 30, 40]);
    rmSync(join(dir, 'signed.jsonl'));

    const fresh = make();
    assert.deepEqual(fresh.signedHeights(), []);
    await fresh.step();
    assert.deepEqual(signed(node), [10, 20, 30, 40]);
    assert.equal(fresh.alarmed, null);
    assert.ok(lines.some((l) => l.startsWith('node holds checkpoint height 40, above this signer\'s record (empty)')));
    node.grow(7);
    await fresh.step();
    assert.deepEqual(signed(node), [10, 20, 30, 40, 50]);
    assert.equal(node.checkpoints[4].blockId, node.idAt(50));
  });
});

test('a signer with no record and a node that already holds checkpoints from elsewhere signs only above them', async () => {
  await withRig(regtest, async ({ node, make }) => {
    node.grow(38);
    node.hold(devCheckpoint(10, node.idAt(10)));
    node.hold(devCheckpoint(30, node.idAt(30)));
    const s = make();
    await s.step();
    assert.deepEqual(signed(node), [10, 30]);
    node.grow(4);
    await s.step();
    assert.deepEqual(signed(node), [10, 30, 40]);
    assert.deepEqual(s.signedHeights(), [40]);
  });
});

test('a record restored from an old copy continues above the node checkpoint', async () => {
  await withRig(regtest, async ({ node, dir, make }) => {
    node.grow(22);
    await make().step();
    assert.deepEqual(signed(node), [10, 20]);
    const old = readFileSync(join(dir, 'signed.jsonl'), 'utf8');
    node.grow(20);
    await make().step();
    assert.deepEqual(signed(node), [10, 20, 30, 40]);
    writeFileSync(join(dir, 'signed.jsonl'), old);

    const restored = make();
    assert.deepEqual(restored.signedHeights(), [10, 20]);
    await restored.step();
    assert.deepEqual(signed(node), [10, 20, 30, 40]);
    node.grow(10);
    await restored.step();
    assert.deepEqual(signed(node), [10, 20, 30, 40, 50]);
    assert.equal(restored.alarmed, null);
  });
});

test('the next block must descend from the node checkpoint even when the record is empty', async () => {
  await withRig(regtest, async ({ node, make }) => {
    node.grow(25);
    const old20 = node.idAt(20);
    node.hold(devCheckpoint(20, old20));
    node.forkAt(15);
    node.grow(10);
    const s = make();
    await s.step();
    assert.match(s.alarmed ?? '', /does not descend from signed block/);
    assert.deepEqual(signed(node), [20]);
  });
});

test('the record and the node disagreeing about a checkpoint at one height raises the alarm', async () => {
  await withRig(regtest, async ({ node, dir, make }) => {
    node.grow(22);
    const s = make();
    await s.step();
    assert.deepEqual(signed(node), [10, 20]);
    node.hold(devCheckpoint(20, node.idAt(19)));
    node.grow(10);
    await s.step();
    assert.match(s.alarmed ?? '', /node holds a checkpoint for block .* at height 20, but this signer signed/);
    assert.ok(existsSync(join(dir, ALARM_FILE)));
    assert.deepEqual(signed(node), [10, 20, 20]);
  });
});

test('a node checkpoint below the record that is not an ancestor of the signed block raises the alarm', async () => {
  await withRig(
    regtest,
    async ({ node, make }) => {
      node.grow(22);
      const s = make();
      await s.step();
      assert.deepEqual(signed(node), [20]);
      // The node lost the signer's checkpoint and holds a stray one lower down.
      node.checkpoints = [];
      node.hold(devCheckpoint(17, node.idAt(16)));
      node.grow(10);
      await s.step();
      assert.match(s.alarmed ?? '', /height 17, but the block there under this signer's block at height 20/);
      assert.deepEqual(signed(node), [17]);
    },
    15,
  );
});

test('a fresh network with no checkpoints starts at the certificate first height', async () => {
  await withRig(
    regtest,
    async ({ node, make }) => {
      node.grow(101);
      const s = make();
      await s.step();
      assert.deepEqual(signed(node), []);
      node.grow(1);
      await s.step();
      assert.deepEqual(signed(node), [100]);
    },
    95,
  );
});

test('the STOP file halts signing and resume restores it', async () => {
  await withRig(regtest, async ({ node, dir, lines, make }) => {
    const s = make();
    writeFileSync(join(dir, STOP_FILE), '');
    node.grow(30);
    await s.step();
    await s.step();
    assert.deepEqual(signed(node), []);
    assert.equal(lines.filter((l) => l.startsWith('STOP file present')).length, 1);
    rmSync(join(dir, STOP_FILE));
    await s.step();
    assert.ok(lines.includes('STOP file removed, signing resumed'));
    assert.deepEqual(signed(node), [10, 20]);
  });
});

async function deadPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

test('an unreachable node does not crash the signer, it retries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-signer-'));
  try {
    const dev = devSecretKeys(regtest);
    const cert = signCert(regtest, dev.master.secretKey, 1, dev.checkpoint.publicKey, 0);
    const lines: string[] = [];
    const s = new Signer({
      params: regtest,
      client: new NodeClient(`http://127.0.0.1:${await deadPort()}`, 500),
      stateDir: dir,
      key: dev.checkpoint,
      cert,
      log: (l) => lines.push(l),
      pollMs: 10,
      maxBackoffMs: 30,
    });
    const running = s.run();
    await new Promise((r) => setTimeout(r, 400));
    s.stop();
    await running;
    assert.ok(lines.filter((l) => l.startsWith('node unreachable')).length >= 2, lines.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the run loop signs on its own and stops cleanly', async () => {
  await withRig(regtest, async ({ node, make }) => {
    node.grow(12);
    const s = make();
    const running = s.run();
    const deadline = Date.now() + 5000;
    while (signed(node).length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    s.stop();
    await running;
    assert.deepEqual(signed(node), [10]);
  });
});
