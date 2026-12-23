import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { firstCheckpointHeight, fromHex, lastCheckpointHeight, serializeCert, serializeCheckpoint, signCheckpoint, signedCheckpointsOpen, toHex, verifyCheckpoint } from '../core/index.ts';
import type { CheckpointKeyCert, KeyPair, Params } from '../core/index.ts';
import { NodeUnreachable } from './client.ts';
import type { NodeBlock, NodeClient } from './client.ts';
import { SignedRecord } from './record.ts';
import type { SignedEntry } from './record.ts';

type Anchor = { height: number; blockId: string };

export type Decision = { kind: 'sign'; height: number } | { kind: 'wait'; height: number } | { kind: 'ended' };

// Heights are multiples of the interval, never below the certificate's
// validFromHeight, and each one is above `lastSigned`. That is the highest
// checkpointed height known, from this signer's record or from the node, and
// the node may hold a checkpoint at a height that is not a multiple.
export function decide(params: Params, lastSigned: number | undefined, validFrom: number, tip: number): Decision {
  const step = params.checkpointInterval;
  // Never at or below a fixed checkpoint: the program itself settles those heights.
  const from = Math.max(validFrom, firstCheckpointHeight(params));
  const first = Math.max(step, Math.ceil(from / step) * step);
  const h = lastSigned === undefined ? first : Math.max((Math.floor(lastSigned / step) + 1) * step, first);
  // Once the switch to the backup key is set, no signed checkpoint counts at
  // any height, and lastCheckpointHeight is 0. The signer then signs nothing.
  if (h > lastCheckpointHeight(params)) return { kind: 'ended' };
  if (tip < h + params.checkpointConfirmations) return { kind: 'wait', height: h };
  return { kind: 'sign', height: h };
}

export const STOP_FILE = 'STOP';
export const ALARM_FILE = 'ALARM';
const REPEAT_MS = 60_000;

export interface SignerOptions {
  params: Params;
  client: NodeClient;
  stateDir: string;
  key: KeyPair;
  cert: CheckpointKeyCert;
  log: (line: string) => void;
  pollMs: number;
  maxBackoffMs?: number;
}

export class Signer {
  private o: SignerOptions;
  private record: SignedRecord;
  private certSent = false;
  private alarm: string | null = null;
  private lastSaid = new Map<string, number>();
  private endedSaid = false;
  private stopped = false;
  private resendAfter = 0;
  private stopping = false;
  private wake: (() => void) | null = null;

  constructor(o: SignerOptions) {
    this.o = o;
    this.record = new SignedRecord(o.stateDir);
    const alarmPath = join(o.stateDir, ALARM_FILE);
    if (existsSync(alarmPath)) this.alarm = readFileSync(alarmPath, 'utf8').trim();
  }

  get alarmed(): string | null {
    return this.alarm;
  }

  signedHeights(): number[] {
    return this.record.all().map((e) => e.height);
  }

  private sayEvery(key: string, line: string): void {
    const now = Date.now();
    const prev = this.lastSaid.get(key);
    if (prev !== undefined && now - prev < REPEAT_MS) return;
    this.lastSaid.set(key, now);
    this.o.log(line);
  }

  private raiseAlarm(reason: string): void {
    const path = join(this.o.stateDir, ALARM_FILE);
    this.alarm = reason;
    writeFileSync(path, reason + '\n');
    this.lastSaid.delete('alarm');
    this.sayAlarm();
  }

  private sayAlarm(): void {
    const path = join(this.o.stateDir, ALARM_FILE);
    this.sayEvery('alarm', `ALARM: ${this.alarm} Signing is halted. Find out why, then delete ${path} to let the signer continue.`);
  }

  private async send(e: SignedEntry): Promise<string> {
    const r = await this.o.client.post('/checkpoint', e.checkpointHex);
    if (r.ok) {
      this.record.markSent(e);
      return r.detail;
    }
    // The node may have lost the certificate, so offer it again first next time.
    this.certSent = false;
    throw new Error(`node refused checkpoint at height ${e.height}: ${r.detail}`);
  }

  // One pass: check the stop switch and alarm, then sign every height that is due.
  async step(): Promise<void> {
    const { params, client, key, cert, log } = this.o;
    const stopPath = join(this.o.stateDir, STOP_FILE);
    if (existsSync(stopPath)) {
      this.stopped = true;
      this.sayEvery('stop', `STOP file present at ${stopPath}, signing nothing`);
      return;
    }
    if (this.stopped) {
      this.stopped = false;
      this.lastSaid.delete('stop');
      log('STOP file removed, signing resumed');
    }
    if (this.alarm) {
      this.sayAlarm();
      return;
    }

    // The certificate goes first, so that a key rotation has already removed
    // older checkpoints on the node before its newest checkpoint is read.
    if (!this.certSent) {
      const r = await client.post('/checkpoint-cert', toHex(serializeCert(cert)));
      if (!r.ok) throw new Error(`node refused the certificate: ${r.detail}`);
      this.certSent = true;
      log(`certificate serial ${cert.serial} posted to the node: ${r.detail}`);
    }

    const tip = await client.tipHeight();
    const held = await client.latestCheckpoint();
    const own = this.record.last();
    if (held) {
      const mine = this.record.at(held.height);
      if (mine && mine.blockId !== held.blockId) {
        this.raiseAlarm(`node holds a checkpoint for block ${held.blockId} at height ${held.height}, but this signer signed ${mine.blockId} there.`);
        return;
      }
    }
    if (own) {
      const b = await client.block(own.height);
      if (b.id !== own.blockId) {
        this.raiseAlarm(`node shows block ${b.id} at height ${own.height}, but this signer signed ${own.blockId} there.`);
        return;
      }
    }
    // The node's block at the held height is an ancestor of the signed block
    // checked above, so it must be the block the node's checkpoint names.
    if (held && own && held.height < own.height && !this.record.at(held.height)) {
      const b = await client.block(held.height);
      if (b.id !== held.blockId) {
        this.raiseAlarm(`node holds a checkpoint for block ${held.blockId} at height ${held.height}, but the block there under this signer's block at height ${own.height} is ${b.id}.`);
        return;
      }
    }

    const unsent = this.record.unsent();
    if (unsent.length > 0 && Date.now() >= this.resendAfter) {
      this.resendAfter = Date.now() + 30_000;
      for (const e of unsent) log(`resent checkpoint height ${e.height}: ${await this.send(e)}`);
    }

    // The anchor is the highest checkpointed block known. Nothing is signed at
    // or below it, and every new block must descend from it.
    let last: Anchor | undefined = own;
    if (held && (!own || held.height > own.height)) {
      last = held;
      this.sayEvery(
        'node-ahead',
        `node holds checkpoint height ${held.height}, above this signer's record (${own ? own.height : 'empty'}). Continuing from the node's checkpoint.`,
      );
    }

    for (;;) {
      const d = decide(params, last?.height, cert.validFromHeight, tip);
      if (d.kind === 'ended') {
        if (!this.endedSaid) {
          this.endedSaid = true;
          log(
            signedCheckpointsOpen(params)
              ? `checkpoints have ended at height ${lastCheckpointHeight(params)}. Nothing more to sign.`
              : 'signed checkpoints are closed in this version of LMEOW. Nothing to sign.',
          );
        }
        return;
      }
      if (d.kind === 'wait') return;

      const target = await client.block(d.height);
      if (last && !(await this.descendsFrom(target, last))) return;

      const cp = signCheckpoint(params, key.secretKey, cert.serial, d.height, fromHex(target.id));
      if (!verifyCheckpoint(params, cp, cert)) throw new Error(`checkpoint for height ${d.height} does not verify with the certificate. Is the key the certified one?`);
      const entry = this.record.addSigned(d.height, target.id, toHex(serializeCheckpoint(cp)));
      last = entry;
      let result: string;
      try {
        result = await this.send(entry);
      } catch (err) {
        log(`signed checkpoint height ${d.height} block ${target.id}, not delivered yet: ${(err as Error).message}`);
        throw err;
      }
      log(`signed checkpoint height ${d.height} block ${target.id} (${result})`);
      if (result === 'alarm') log(`ALARM: the node went into alarm on checkpoint height ${d.height}. Check GET /status on the node.`);
    }
  }

  // Walks back from the target by previous id. The block reached at the
  // anchor's height must be the anchor's block. Each signed block contains
  // the one before it, so passing this check also keeps every earlier one.
  private async descendsFrom(target: NodeBlock, last: Anchor): Promise<boolean> {
    let cur = target;
    while (cur.height > last.height) {
      const parent = await this.o.client.block(cur.prevId);
      if (parent.height !== cur.height - 1) throw new Error(`block ${cur.prevId} has height ${parent.height}, expected ${cur.height - 1}`);
      cur = parent;
    }
    if (cur.id === last.blockId) return true;
    this.raiseAlarm(`block ${target.id} at height ${target.height} does not descend from signed block ${last.blockId} at height ${last.height}.`);
    return false;
  }

  stop(): void {
    this.stopping = true;
    this.wake?.();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.wake = done;
    });
  }

  // Runs until stop() is called. Errors never end the loop, they slow it down.
  async run(): Promise<void> {
    const maxBackoff = this.o.maxBackoffMs ?? 60_000;
    let backoff = 0;
    while (!this.stopping) {
      try {
        await this.step();
        backoff = 0;
        await this.sleep(this.o.pollMs);
      } catch (err) {
        backoff = Math.min(maxBackoff, backoff === 0 ? Math.min(1000, maxBackoff) : backoff * 2);
        const what = err instanceof NodeUnreachable ? `node unreachable (${err.message})` : (err as Error).message;
        this.o.log(`${what}. Retrying in ${(backoff / 1000).toFixed(1)} s`);
        await this.sleep(backoff);
      }
    }
  }
}
