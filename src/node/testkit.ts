// Helpers shared by the node-chain tests: a nonce grinder for the regtest
// sha3 puzzle, a shared fake clock and a few ready made keys.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  auxEraAt,
  blockId,
  getParams,
  medianTimePast,
  merkleRoot,
  requiredDifficulty,
  soloVersion,
  powHashOfWorkHeader,
  powMeetsTarget,
  tagged,
  txId,
  walletKeyFromSeed,
  workHeader,
} from '../core/index.ts';
import type { Block, BlockHeader, Bytes, Params, Tx, WalletKey } from '../core/index.ts';
import { ChainState } from './chain.ts';
import type { AcceptResult } from './chain.ts';

export const regtest = getParams('regtest');

// Each block moves the clock by six target times. On regtest (T 2) a block time
// of 10 s or more lowers the difficulty by a third, so it falls from 20,000 to
// the minimum of 1,000 in eight blocks and grinding stays cheap. Regtest
// difficulty never rises under Dogecoin's rule, so stamping blocks close
// together keeps it where it is and adds no work.
export const STEP = 6 * regtest.targetBlockTime;

export class Clock {
  t = regtest.genesisTimestamp;
  readonly now = (): number => this.t;
}

// A wallet key takes about a third of a second to make, so each name is made once per file.
const keyCache = new Map<string, WalletKey>();

export function testKey(name: string): WalletKey {
  let key = keyCache.get(name);
  if (!key) {
    key = walletKeyFromSeed(tagged('node-chain-test', new TextEncoder().encode(name)));
    keyCache.set(name, key);
  }
  return key;
}

export function addr(name: string): Bytes {
  return testKey(name).address;
}

export function extra(n: number): Bytes {
  const e = new Uint8Array(32);
  e[0] = n;
  return e;
}

// Grinds the nonce until the puzzle passes. The work header comes from core
// once, then only its last four bytes (the nonce) change per try.
export function grind(params: Params, header: BlockHeader): BlockHeader {
  const wh = workHeader({ ...header, nonce: 0n });
  const view = new DataView(wh.buffer, wh.byteOffset, wh.byteLength);
  for (let nonce = 0; nonce < 2 ** 32; nonce++) {
    view.setUint32(wh.length - 4, nonce, true);
    if (powMeetsTarget(powHashOfWorkHeader(params, wh), header.difficulty)) return { ...header, nonce: BigInt(nonce) };
  }
  throw new Error('no nonce below 2^32 solves this header');
}

export function tempDir(): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'lmeow-chain-'));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export function openChain(clock: Clock, params: Params = regtest, dataDir = ':memory:'): ChainState {
  return ChainState.open({ params, dataDir, now: clock.now });
}

// Mines one block on the chain's own tip through the template path.
export function mineOne(chain: ChainState, clock: Clock, miner: Bytes, tag = 0): { block: Block; result: AcceptResult } {
  clock.t += STEP;
  const t = chain.buildTemplate(miner, extra(tag));
  const header = grind(chain.params, t.header);
  const result = chain.submitTemplate(t.templateId, header);
  return { block: { header, txs: t.txs }, result };
}

export function mine(chain: ChainState, clock: Clock, miner: Bytes, count: number, tag = 0): Block[] {
  const out: Block[] = [];
  for (let i = 0; i < count; i++) {
    const { block, result } = mineOne(chain, clock, miner, tag);
    if (result.status !== 'accepted') throw new Error(`mining failed: ${JSON.stringify(result)}`);
    out.push(block);
  }
  return out;
}

// Builds a block on top of an explicit header list, with any transactions,
// bypassing every chain check. Used to make blocks a node would refuse to mine.
export function forgeBlock(params: Params, prevHeaders: BlockHeader[], miner: Bytes, txs: Tx[], timestamp: number): Block {
  const parent = prevHeaders[prevHeaders.length - 1];
  const ts = Math.max(timestamp, medianTimePast(params, prevHeaders) + 1);
  // Below auxSwitchHeight version 1 and nextDifficulty, as before. From it on the version of a
  // block mined alone and the guard's difficulty for this block's own timestamp.
  const height = parent.height + 1;
  const header: BlockHeader = {
    version: auxEraAt(params, height) ? soloVersion(params) : 1,
    height,
    prevId: blockId(parent),
    txRoot: merkleRoot(txs.map((tx) => txId(tx))),
    timestamp: ts,
    difficulty: requiredDifficulty(params, prevHeaders.slice(-91), height, ts),
    miner,
    extra: new Uint8Array(32),
    nonce: 0n,
  };
  return { header: grind(params, header), txs };
}

export function feed(chain: ChainState, blocks: Block[], opts?: { initialSync?: boolean }): AcceptResult[] {
  return blocks.map((b) => chain.acceptBlock(b, opts));
}
