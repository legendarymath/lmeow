import { COIN } from '../core/index.ts';

const DECIMALS = 8;
const U64_MAX = (1n << 64n) - 1n;

export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

// Exact decimal to paws. Accepts "1", "0.5", ".5". Never touches floating point.
export function parseAmount(text: string): bigint {
  const s = String(text ?? '').trim();
  if (s === '') throw new InputError('Type an amount.');
  const m = /^(\d*)(?:\.(\d+))?$/.exec(s);
  if (!m || (m[1] === '' && m[2] === undefined)) {
    throw new InputError(`"${s}" is not an amount. Use digits and at most one dot, like 12.5`);
  }
  const whole = m[1] === '' ? '0' : m[1];
  const frac = m[2] ?? '';
  if (frac.length > DECIMALS) throw new InputError('LMEOW has at most 8 digits after the dot.');
  const paws = BigInt(whole) * COIN + BigInt(frac.padEnd(DECIMALS, '0'));
  if (paws > U64_MAX) throw new InputError('That amount is larger than any balance can be.');
  return paws;
}

export function formatAmount(paws: bigint): string {
  const neg = paws < 0n;
  const abs = neg ? -paws : paws;
  const whole = (abs / COIN).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (abs % COIN).toString().padStart(DECIMALS, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + whole + (frac ? '.' + frac : '');
}
