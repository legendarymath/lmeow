// Compares the pins with the list of sums that nodejs.org publishes for each version, SHASUMS256.txt.
// The same list names the sum of the Windows program node.exe. That program runs part one and is inside
// the Windows wallet that is already published. So a list or a pin from somewhere else shows here.
import { createHash } from 'node:crypto';
import { PackError } from '../pe.ts';
import { nodeTarName } from './app.ts';
import { ARCHS } from './input.ts';

const LIST = 'SHASUMS256.txt';
const WINDOWS_NODE = 'win-x64/node.exe';

function readSums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (line === '') continue;
    const m = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line) ?? null;
    if (!m) throw new PackError(`This is not a plain line of ${LIST}: ${JSON.stringify(line.slice(0, 200))}`);
    if (out.has(m[2])) throw new PackError(`${LIST} names ${m[2]} twice.`);
    out.set(m[2], m[1]);
  }
  return out;
}

// `running` is the Node program that runs part one.
export function checkSums(text: string, pins: Record<string, string>, running: Buffer): void {
  const list = readSums(text);
  const need = (name: string): string => {
    const sum = list.get(name);
    if (!sum) throw new PackError(`${LIST} has no line for ${name}.`);
    return sum;
  };
  for (const name of list.keys()) {
    const v = /^node-(v\d+\.\d+\.\d+)/.exec(name)?.[1];
    if (v && v !== pins.NODE_VERSION) throw new PackError(`${LIST} is for Node ${v} and the pinned Node is ${pins.NODE_VERSION}.`);
  }
  for (const arch of ARCHS) {
    const name = nodeTarName(pins.NODE_VERSION, arch);
    const pin = pins[`NODE_${arch.toUpperCase()}_SHA256`];
    if (!pin || !/^[0-9a-f]{64}$/.test(pin)) throw new PackError(`No SHA-256 is pinned for ${name}. Fill it in in scripts/pack/mac/pins.env.`);
    const sum = need(name);
    if (sum !== pin) throw new PackError(`The pin for ${name} is ${pin}, and ${LIST} names ${sum}. The build stops.`);
  }
  const got = createHash('sha256').update(running).digest('hex');
  const sum = need(WINDOWS_NODE);
  if (got !== sum) throw new PackError(`The Node program that runs this has the SHA-256 ${got}, and ${LIST} names ${sum} for ${WINDOWS_NODE}. The build stops.`);
}

// True when the program holds the text of this version, and not only the start of a longer number.
export function holdsVersion(program: Buffer, version: string): boolean {
  for (let at = program.indexOf(version); at >= 0; at = program.indexOf(version, at + 1)) {
    const next = program[at + version.length];
    if (next === undefined || next < 0x30 || next > 0x39) return true;
  }
  return false;
}
