import { getParams } from '../core/index.ts';
import type { NetworkName, Params } from '../core/index.ts';

export function parseArgs(argv: string[]): { positional: string[]; flags: Map<string, string | true> } {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(a.slice(2), next);
        i++;
      } else {
        flags.set(a.slice(2), true);
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

export function need(flags: Map<string, string | true>, name: string): string {
  const v = flags.get(name);
  if (typeof v !== 'string') throw new Error(`missing --${name} <value>`);
  return v;
}

export function networkParams(name: string): Params {
  if (name !== 'main' && name !== 'testnet' && name !== 'regtest') throw new Error(`unknown network ${name}, use main, testnet or regtest`);
  return getParams(name as NetworkName);
}

export function nonNegativeInt(text: string, what: string): number {
  if (!/^\d+$/.test(text)) throw new Error(`${what} must be a whole number, got ${text}`);
  const n = Number(text);
  if (!Number.isSafeInteger(n)) throw new Error(`${what} is too large`);
  return n;
}
