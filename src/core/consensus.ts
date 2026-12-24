import type { Block, BlockHeader, Bytes, HeaderContext } from './types.ts';
import type { Params } from './params.ts';
import { auxEraAt } from './params.ts';
import { equal, toHex } from './bytes.ts';
import { merkleRoot } from './hash.ts';
import { ConsensusError } from './errors.ts';
import { blockId, serializeBody, txIds } from './block.ts';
import { isAuxVersion } from './header.ts';
import { isRelease } from './tx.ts';
import { medianTimePast, nextDifficulty, requiredDifficulty } from './difficulty.ts';
import { checkVersion, checkWork } from './pow.ts';

function fail(code: string, message: string): never {
  throw new ConsensusError(code, message);
}

const U32_LIMIT = 2 ** 32;

// Below auxSwitchHeight this is the rule of launch day, check for check. From that height on
// the difficulty follows the guard and the work may come from a merged mining proof. Every
// fault of the header itself is found before any fault of the proof.
export function validateHeader(params: Params, header: BlockHeader, ctx: HeaderContext, auxpow?: Bytes): void {
  const aux = auxEraAt(params, header.height);
  checkVersion(params, header);
  if (header.timestamp >= U32_LIMIT) fail('time-over-u32', `timestamp ${header.timestamp} is not below 2^32`);
  if (header.nonce >= BigInt(U32_LIMIT)) fail('nonce-over-u32', `nonce ${header.nonce} is not below 2^32`);
  if (aux && isAuxVersion(header.version) && header.nonce !== 0n) {
    fail('bad-nonce', `a merge mined header must have nonce 0, got ${header.nonce}`);
  }
  const prev = ctx.prevHeaders[ctx.prevHeaders.length - 1];
  if (!prev) fail('no-parent', 'header validation needs at least the parent header');
  if (header.height !== prev.height + 1) fail('bad-height', `height ${header.height} does not follow ${prev.height}`);
  if (!equal(header.prevId, blockId(prev))) fail('bad-prev', 'prevId is not the id of the parent block');

  const mtp = medianTimePast(params, ctx.prevHeaders);
  if (header.timestamp <= mtp) fail('time-too-old', `timestamp ${header.timestamp} is not above median time past ${mtp}`);
  if (header.timestamp > ctx.now + params.futureTimeLimit) {
    fail('time-too-new', `timestamp ${header.timestamp} is more than ${params.futureTimeLimit} s ahead of ${ctx.now}`);
  }

  const expected = aux
    ? requiredDifficulty(params, ctx.prevHeaders, header.height, header.timestamp)
    : nextDifficulty(params, ctx.prevHeaders);
  if (header.difficulty !== expected) fail('bad-difficulty', `difficulty ${header.difficulty} should be ${expected}`);

  checkWork(params, header, auxpow);
}

export function validateBlockBody(params: Params, block: Block): void {
  const ids = txIds(block.txs);
  if (!equal(merkleRoot(ids), block.header.txRoot)) fail('bad-txroot', 'txRoot does not match the transactions');

  const bodyBytes = serializeBody(block.txs).length;
  if (bodyBytes > params.maxBlockBodyBytes) fail('body-too-large', `body is ${bodyBytes} bytes, limit ${params.maxBlockBodyBytes}`);

  const releases = block.txs.filter(isRelease).length;
  if (releases > params.maxReleasesPerBlock) {
    fail('too-many-releases', `${releases} reserve releases in one block, limit ${params.maxReleasesPerBlock}`);
  }

  const seen = new Set<string>();
  for (const id of ids) {
    const key = toHex(id);
    if (seen.has(key)) fail('duplicate-tx', `transaction ${key} appears twice`);
    seen.add(key);
  }
}
