// JSON read and written by hand, so that every number keeps its exact text. An amount is read
// from the digits a pool sent, never through a floating point value, and an id is echoed back
// exactly as it came. The reader also refuses an object that names one key twice, because
// sendmany reads its recipients from an object and must never lose one.

// A JSON number, kept as its source text.
export class JsonNum {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

export type JsonValue = null | boolean | string | JsonNum | JsonValue[] | { [k: string]: JsonValue };

export class JsonSyntaxError extends Error {}

const MAX_DEPTH = 32;
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

export function parseJson(text: string): JsonValue {
  let at = 0;
  const fail = (what: string): never => {
    throw new JsonSyntaxError(`${what} at character ${at}`);
  };
  const space = () => {
    while (at < text.length && (text[at] === ' ' || text[at] === '\t' || text[at] === '\n' || text[at] === '\r')) at++;
  };
  const str = (): string => {
    at++;
    let out = '';
    for (;;) {
      if (at >= text.length) fail('unfinished string');
      const c = text[at++];
      if (c === '"') return out;
      if (c < ' ') fail('control character in a string');
      if (c !== '\\') {
        out += c;
        continue;
      }
      const e = text[at++];
      if (e === 'u') {
        const hex = text.slice(at, at + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('bad \\u escape');
        out += String.fromCharCode(parseInt(hex, 16));
        at += 4;
      } else if (e !== undefined && e in ESCAPES) {
        out += ESCAPES[e];
      } else {
        fail('bad escape');
      }
    }
  };
  const value = (depth: number): JsonValue => {
    if (depth >= MAX_DEPTH) fail('nested too deep');
    space();
    const c = text[at];
    if (c === '{') {
      at++;
      const obj: { [k: string]: JsonValue } = Object.create(null);
      space();
      if (text[at] === '}') {
        at++;
        return obj;
      }
      for (;;) {
        space();
        if (text[at] !== '"') fail('expected a key');
        const k = str();
        if (Object.hasOwn(obj, k)) fail(`key ${JSON.stringify(k)} given twice`);
        space();
        if (text[at++] !== ':') fail('expected a colon');
        obj[k] = value(depth + 1);
        space();
        const n = text[at++];
        if (n === '}') return obj;
        if (n !== ',') fail('expected a comma');
      }
    }
    if (c === '[') {
      at++;
      const arr: JsonValue[] = [];
      space();
      if (text[at] === ']') {
        at++;
        return arr;
      }
      for (;;) {
        arr.push(value(depth + 1));
        space();
        const n = text[at++];
        if (n === ']') return arr;
        if (n !== ',') fail('expected a comma');
      }
    }
    if (c === '"') return str();
    if (text.startsWith('true', at)) {
      at += 4;
      return true;
    }
    if (text.startsWith('false', at)) {
      at += 5;
      return false;
    }
    if (text.startsWith('null', at)) {
      at += 4;
      return null;
    }
    NUMBER.lastIndex = at;
    const m = NUMBER.exec(text);
    if (!m) return fail('unexpected character');
    at += m[0].length;
    return new JsonNum(m[0]);
  };
  const v = value(0);
  space();
  if (at !== text.length) fail('text after the value');
  return v;
}

// An LMEOW amount in paws, written as a coin amount with 8 decimals, the way Dogecoin writes one.
export class Coin {
  readonly paws: bigint;
  constructor(paws: bigint) {
    this.paws = paws;
  }
}

// Number text written as it is, for values computed exactly elsewhere.
export class RawNumber {
  readonly text: string;
  constructor(text: string) {
    if (!/^-?\d+(\.\d+)?$/.test(text)) throw new Error(`not a number: ${text}`);
    this.text = text;
  }
}

export function coinText(paws: bigint): string {
  const neg = paws < 0n;
  const abs = neg ? -paws : paws;
  return `${neg ? '-' : ''}${abs / 100_000_000n}.${(abs % 100_000_000n).toString().padStart(8, '0')}`;
}

export type OutValue =
  | null
  | undefined
  | boolean
  | string
  | number
  | bigint
  | JsonNum
  | Coin
  | RawNumber
  | OutValue[]
  | { [k: string]: OutValue };

// Keys whose value is undefined are left out, as JSON.stringify does.
export function writeJson(v: OutValue): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error(`only whole numbers below 2^53 are written as plain numbers, got ${v}`);
    return String(v);
  }
  if (v instanceof JsonNum || v instanceof RawNumber) return v.text;
  if (v instanceof Coin) return coinText(v.paws);
  if (Array.isArray(v)) return `[${v.map(writeJson).join(',')}]`;
  const parts: string[] = [];
  for (const [k, x] of Object.entries(v)) {
    if (x === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${writeJson(x)}`);
  }
  return `{${parts.join(',')}}`;
}
