// Reads the parts of a Mac program file that the build has to be sure of. It changes nothing.
import { PackError } from '../pe.ts';

export type MacArch = 'arm64' | 'x64';

export interface Section {
  name: string;
  // The address in memory, and where the bytes are in the file.
  addr: number;
  offset: number;
  size: number;
}

export interface Segment {
  name: string;
  // Where the load command of this segment starts in the file.
  at: number;
  vmaddr: number;
  vmsize: number;
  offset: number;
  size: number;
  sections: Section[];
}

export interface MachO {
  arch: MacArch;
  // The least macOS version the program says it needs, such as 13.5.
  minMacos: string | null;
  // The version of Apple's kit the program was built with, as the file holds it.
  sdk: number;
  signed: boolean;
  segments: Segment[];
}

export interface Command {
  at: number;
  cmd: number;
  size: number;
}

export const HEADER_SIZE = 32;
export const SEGMENT_SIZE = 72;
export const SECTION_SIZE = 80;
export const LC_SEGMENT_64 = 0x19;
export const LC_CODE_SIGNATURE = 0x1d;
const LC_VERSION_MIN_MACOSX = 0x24;
const LC_BUILD_VERSION = 0x32;
const PLATFORM_MACOS = 1;

function text16(b: Buffer, at: number): string {
  return b.toString('latin1', at, at + 16).replace(/\0.*$/s, '');
}

function version(v: number): string {
  const patch = v & 0xff;
  return `${v >>> 16}.${(v >>> 8) & 0xff}${patch ? `.${patch}` : ''}`;
}

function u64(b: Buffer, at: number): number {
  const v = b.readBigUInt64LE(at);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new PackError('The Mac program file holds a number that is too large.');
  return Number(v);
}

export function archOf(b: Buffer): MacArch {
  if (b.length < HEADER_SIZE) throw new PackError('This is not a Mac program file.');
  if (b.readUInt32BE(0) === 0xcafebabe) {
    throw new PackError('This program file holds two processors in one. The build needs the Node from the darwin-arm64 or darwin-x64 tarball, not the one from the installer.');
  }
  if (b.readUInt32LE(0) !== 0xfeedfacf || b.readUInt32LE(12) !== 2) throw new PackError('This is not a 64 bit Mac program file.');
  const cpu = b.readUInt32LE(4);
  if (cpu === 0x0100000c) return 'arm64';
  if (cpu === 0x01000007) return 'x64';
  throw new PackError('This Mac program file is for a processor the build does not know.');
}

// Every load command, in order. They must fill exactly the space the header names.
export function commands(b: Buffer): Command[] {
  archOf(b);
  const end = HEADER_SIZE + b.readUInt32LE(20);
  if (end > b.length) throw new PackError('The Mac program file is cut off.');
  const out: Command[] = [];
  let at = HEADER_SIZE;
  for (let i = 0; i < b.readUInt32LE(16); i++) {
    if (at + 8 > end) throw new PackError('The Mac program file is cut off.');
    const size = b.readUInt32LE(at + 4);
    if (size < 8 || size % 8 !== 0 || at + size > end) throw new PackError('The Mac program file has a bad header.');
    out.push({ at, cmd: b.readUInt32LE(at), size });
    at += size;
  }
  if (at !== end) throw new PackError('The load commands do not fill the space the header names.');
  return out;
}

export function readMachO(b: Buffer): MachO {
  const out: MachO = { arch: archOf(b), minMacos: null, sdk: 0, signed: false, segments: [] };
  for (const { at, cmd, size } of commands(b)) {
    if (cmd === LC_CODE_SIGNATURE) out.signed = true;
    if (cmd === LC_BUILD_VERSION && size >= 24 && b.readUInt32LE(at + 8) === PLATFORM_MACOS) {
      out.minMacos = version(b.readUInt32LE(at + 12));
      out.sdk = b.readUInt32LE(at + 16);
    }
    if (cmd === LC_VERSION_MIN_MACOSX && size >= 16) {
      out.minMacos = version(b.readUInt32LE(at + 8));
      out.sdk = b.readUInt32LE(at + 12);
    }
    if (cmd === LC_SEGMENT_64) {
      const n = size >= SEGMENT_SIZE ? b.readUInt32LE(at + 64) : -1;
      if (size !== SEGMENT_SIZE + n * SECTION_SIZE) throw new PackError('A segment of the Mac program file has a bad size.');
      const s: Segment = { name: text16(b, at + 8), at, vmaddr: u64(b, at + 24), vmsize: u64(b, at + 32), offset: u64(b, at + 40), size: u64(b, at + 48), sections: [] };
      for (let i = 0; i < n; i++) {
        const q = at + SEGMENT_SIZE + i * SECTION_SIZE;
        s.sections.push({ name: text16(b, q), addr: u64(b, q + 32), size: u64(b, q + 40), offset: b.readUInt32LE(q + 48) });
      }
      out.segments.push(s);
    }
  }
  return out;
}

// The segment Node's documentation names for the blob on a Mac, and the section Node looks for in it.
export const SEA_SEGMENT = 'NODE_SEA';
export const SEA_SECTION = '__NODE_SEA_BLOB';

// True when the program holds exactly these bytes in the one place Node takes its blob from.
// macOS loads segments, and Node reads the section by its address. So both must lead to the same bytes.
export function holdsBlob(b: Buffer, blob: Buffer): boolean {
  const s = readMachO(b).segments.filter((x) => x.name === SEA_SEGMENT);
  if (s.length !== 1 || s[0].sections.length !== 1) return false;
  const [seg, sect] = [s[0], s[0].sections[0]];
  if (sect.name !== SEA_SECTION || sect.addr - seg.vmaddr !== sect.offset - seg.offset) return false;
  if (sect.offset < seg.offset || sect.offset + sect.size > seg.offset + seg.size || seg.size > seg.vmsize) return false;
  return sect.size === blob.length && b.subarray(sect.offset, sect.offset + sect.size).equals(blob);
}
