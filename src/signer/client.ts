import { blockId, equal, fromHex, parseCheckpoint, toHex } from '../core/index.ts';
import type { BlockHeader, Checkpoint } from '../core/index.ts';

export interface NodeBlock {
  height: number;
  id: string;
  prevId: string;
}

export interface NodeCheckpoint {
  height: number;
  blockId: string;
  keySerial: number;
}

export class NodeUnreachable extends Error {}

export class NodeClient {
  readonly base: string;
  private timeoutMs: number;

  constructor(base: string, timeoutMs = 10_000) {
    this.base = base.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const cause = (err as { cause?: { message?: string } }).cause?.message;
      throw new NodeUnreachable(`${method} ${path}: ${cause ?? (err as Error).message}`);
    }
    const text = await res.text();
    let json: Record<string, unknown>;
    try {
      json = text === '' ? {} : JSON.parse(text);
    } catch {
      throw new Error(`${method} ${path}: node answered ${res.status} with something that is not JSON`);
    }
    return { status: res.status, json };
  }

  async tipHeight(): Promise<number> {
    const { status, json } = await this.request('GET', '/status');
    if (status !== 200 || typeof json.height !== 'number') throw new Error(`GET /status: unexpected answer ${status}`);
    return json.height;
  }

  // The id is recomputed from the header fields, so a confused node cannot
  // hand the signer an id that does not belong to the header it describes.
  async block(heightOrId: number | string): Promise<NodeBlock> {
    const { status, json: j } = await this.request('GET', `/block/${heightOrId}`);
    if (status !== 200) throw new Error(`GET /block/${heightOrId}: node answered ${status} ${String(j.error ?? '')}`);
    let header: BlockHeader;
    try {
      header = {
        version: Number(j.version),
        height: Number(j.height),
        prevId: fromHex(String(j.prevId)),
        txRoot: fromHex(String(j.txRoot)),
        timestamp: Number(j.timestamp),
        difficulty: BigInt(String(j.difficulty)),
        miner: fromHex(String(j.miner)),
        extra: fromHex(String(j.extra)),
        nonce: BigInt(String(j.nonce)),
      };
    } catch {
      throw new Error(`GET /block/${heightOrId}: missing or malformed header fields`);
    }
    const id = blockId(header);
    if (typeof j.id !== 'string' || !equal(id, fromHex(j.id))) throw new Error(`GET /block/${heightOrId}: the id does not match the header`);
    if (typeof heightOrId === 'number' && header.height !== heightOrId) throw new Error(`GET /block/${heightOrId}: got height ${header.height}`);
    return { height: header.height, id: toHex(id), prevId: toHex(header.prevId) };
  }

  // The newest checkpoint the node holds, or null when it holds none.
  // The height and block id are read from the checkpoint bytes and must
  // match the plain fields. The signature is checked by the node.
  async latestCheckpoint(): Promise<NodeCheckpoint | null> {
    const { status, json: j } = await this.request('GET', '/checkpoints/latest');
    if (status === 404 && j.code === 'not-found') return null;
    if (status !== 200) throw new Error(`GET /checkpoints/latest: node answered ${status} ${String(j.error ?? '')}`);
    let cp: Checkpoint;
    try {
      cp = parseCheckpoint(fromHex(String(j.hex)));
    } catch {
      throw new Error('GET /checkpoints/latest: the checkpoint bytes are malformed');
    }
    const id = toHex(cp.blockId);
    if (j.height !== cp.height || j.blockId !== id || j.keySerial !== cp.keySerial) {
      throw new Error('GET /checkpoints/latest: the fields do not match the checkpoint bytes');
    }
    return { height: cp.height, blockId: id, keySerial: cp.keySerial };
  }

  async post(path: '/checkpoint' | '/checkpoint-cert', hex: string): Promise<{ ok: boolean; detail: string }> {
    const { status, json } = await this.request('POST', path, { hex });
    const detail = String(json.result ?? json.status ?? json.error ?? `HTTP ${status}`);
    return { ok: status < 300 && json.error === undefined && detail !== 'rejected', detail };
  }
}
