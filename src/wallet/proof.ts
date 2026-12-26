import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// How two starts of the wallet on one computer know each other.
// Every account of a computer can reach every port on 127.0.0.1, so a port and a number prove nothing.
// The running wallet keeps 32 random bytes in a file in its own data folder. A program that can read that file is the
// person's own account. Neither side ever sends the secret. The asker gets a fresh number from the wallet and sends one
// of its own with a keyed hash over both, the question and the port. The answer carries a keyed hash over the same
// numbers and the whole answer. So nothing that was seen once works a second time, and nobody without the file
// can ask or answer.

export const RUNNING_FILE = 'running.key';
export const PROOF_HEADER = 'x-lmeow-proof';
const HEX = /^[0-9a-f]{64}$/;

export function makeSecret(): Buffer {
  return randomBytes(32);
}

// A number that is used for one question only. It is not a secret.
export function freshNumber(): string {
  return randomBytes(32).toString('hex');
}

// How many handed out numbers the wallet keeps at most. A start asks its question a moment after it got its number.
export const NUMBERS_KEPT = 256;

// The number each connection got and has not used yet. With too many the oldest goes.
export class Numbers {
  private kept = new Map<object, string>();

  get size(): number {
    return this.kept.size;
  }

  give(connection: object): string {
    const n = freshNumber();
    this.kept.delete(connection);
    this.kept.set(connection, n);
    if (this.kept.size > NUMBERS_KEPT) this.kept.delete(this.kept.keys().next().value!);
    return n;
  }

  // A number works once.
  take(connection: object): string | undefined {
    const n = this.kept.get(connection);
    this.kept.delete(connection);
    return n;
  }
}

// Written like the file with the session key: a new file that only this person may open.
export function writeSecret(home: string, secret: Buffer): void {
  const file = join(home, RUNNING_FILE);
  rmSync(file, { force: true });
  writeFileSync(file, secret.toString('hex'), { mode: 0o600, flag: 'wx' });
}

// null when there is no file or no whole secret in it.
export function readSecret(home: string): Buffer | null {
  try {
    const text = readFileSync(join(home, RUNNING_FILE), 'latin1');
    return HEX.test(text) ? Buffer.from(text, 'hex') : null;
  } catch {
    return null;
  }
}

// Removes the file only while it still holds this secret. It may be the next wallet's by now.
export function dropSecret(home: string, secret: Buffer): void {
  try {
    if (readSecret(home)?.equals(secret)) rmSync(join(home, RUNNING_FILE), { force: true });
  } catch {
    // A file that stays behind proves nothing about a wallet that does not run.
  }
}

export interface Question {
  port: number;
  route: string;
  // What the question says beside its route, such as the build of the wallet that asks.
  value: string;
  // The fresh number of each side.
  asker: string;
  answerer: string;
}

function keyed(secret: Buffer, side: 'ask' | 'answer', q: Question, body: string): string {
  return createHmac('sha256', secret).update(JSON.stringify(['LMEOW-LOCAL-v1', side, q.port, q.route, q.value, q.asker, q.answerer, body])).digest('hex');
}

export function askProof(secret: Buffer, q: Question): string {
  return keyed(secret, 'ask', q, '');
}

export function answerProof(secret: Buffer, q: Question, body: string): string {
  return keyed(secret, 'answer', q, body);
}

export function isNumber(v: unknown): v is string {
  return typeof v === 'string' && HEX.test(v);
}

// Compares in constant time.
export function sameProof(got: unknown, want: string): boolean {
  return isNumber(got) && timingSafeEqual(Buffer.from(got, 'hex'), Buffer.from(want, 'hex'));
}
