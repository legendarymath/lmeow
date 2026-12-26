// Turns the official Node program for macOS into the unsigned wallet program, on the bytes, here.
// The same input always gives the same output. Nothing is started and nothing is asked of the system.
//
// A Mac program is a list of segments. The last one, __LINKEDIT, holds tables that other load
// commands point to, and the signature comes at its end. The blob gets a segment of its own between
// the program and __LINKEDIT. So __LINKEDIT moves back, and each pointer into it moves with it.
// One table counts the segments, the chained fixups, so its count goes up by one.
// No other byte of Node's own code or data changes, apart from the one digit of the fuse.
import { FUSE, PackError, flipFuse, fuseCount } from '../pe.ts';
import { MIN_MACOS, newerThan } from './app.ts';
import { HEADER_SIZE, LC_CODE_SIGNATURE, LC_SEGMENT_64, SEA_SECTION, SEA_SEGMENT, SECTION_SIZE, SEGMENT_SIZE, commands, holdsBlob, readMachO } from './macho.ts';
import type { MacArch, Segment } from './macho.ts';

// Both processors take this page size. Apple silicon needs it, Intel needs a quarter of it.
export const PAGE = 0x4000;
export const SIGNATURE_COMMAND_SIZE = 16;

export const roundUp = (n: number, to: number): number => Math.ceil(n / to) * to;

// Where a load command keeps pointers into __LINKEDIT: the place of the offset, the place of the
// count, how many bytes one item has, and the step its start must stand on, 8 when nothing is said.
type Table = [offset: number, count: number, item: number, align?: number];
const DATA: Table[] = [[8, 12, 1]];
const DYLD_INFO: Table[] = [[8, 12, 1], [16, 20, 1], [24, 28, 1], [32, 36, 1], [40, 44, 1]];
const TABLES = new Map<number, Table[]>([
  [0x02, [[8, 12, 16], [16, 20, 1, 1]]], // the symbols and their names
  [0x0b, [[32, 36, 8], [40, 44, 56], [48, 52, 4, 4], [56, 60, 4, 4], [64, 68, 8], [72, 76, 8]]], // the symbols of libraries
  [0x22, DYLD_INFO],
  [0x80000022, DYLD_INFO],
  [0x1e, DATA], // how segments may be split
  [0x26, DATA], // where functions start
  [0x29, DATA], // data that lies between code
  [0x2b, DATA], // signing rules of libraries
  [0x2e, DATA], // hints for the linker
  [0x80000033, DATA], // exported names
  [0x80000034, DATA], // addresses to fix at the start
]);
// Load commands that hold no pointer into the file: libraries, the loader, search paths, the id,
// versions, and the entry point, which counts from the start of the file and does not move.
const PLAIN = new Set([0x0c, 0x80000018, 0x8000001f, 0x80000023, 0x0e, 0x8000001c, 0x1b, 0x24, 0x32, 0x2a, 0x80000028]);

export interface Pointer {
  cmd: number;
  at: number;
  offset: number;
  size: number;
  align: number;
}

// Every pointer into __LINKEDIT, the signature left out. A load command this file does not know stops
// the build, because it could hold a pointer that would be missed.
export function pointers(b: Buffer): Pointer[] {
  const out: Pointer[] = [];
  for (const c of commands(b)) {
    if (c.cmd === LC_SEGMENT_64 || c.cmd === LC_CODE_SIGNATURE || PLAIN.has(c.cmd)) continue;
    const tables = TABLES.get(c.cmd);
    if (!tables) throw new PackError(`The Node program has a load command this build does not know: 0x${c.cmd.toString(16)}.`);
    for (const [o, n, item, align] of tables) {
      if (n + 4 > c.size) throw new PackError(`The load command 0x${c.cmd.toString(16)} is too short.`);
      const p = { cmd: c.cmd, align: align ?? 8, at: c.at + o, offset: b.readUInt32LE(c.at + o), size: b.readUInt32LE(c.at + n) * item };
      if (p.offset === 0 && p.size === 0) continue;
      out.push(p);
    }
  }
  return out;
}

// The segments, after a look that they are laid out the way this file relies on.
function layout(b: Buffer): { segments: Segment[]; link: Segment; firstByte: number } {
  const { segments } = readMachO(b);
  const link = segments.at(-1);
  if (!link || link.name !== '__LINKEDIT' || link.sections.length) throw new PackError('__LINKEDIT is not the last segment of the program.');
  if (link.offset + link.size !== b.length) throw new PackError('__LINKEDIT does not end where the file ends.');
  if (link.offset % 0x1000 || link.vmaddr % 0x1000) throw new PackError('__LINKEDIT does not start at a page.');
  if (!segments.some((s) => s.name === '__TEXT' && s.offset === 0)) throw new PackError('The program has no __TEXT segment at its start.');
  let firstByte = b.length;
  for (const s of segments) {
    if (s === link) continue;
    if (s.offset + s.size > link.offset || s.vmaddr + s.vmsize > link.vmaddr) throw new PackError(`The segment ${s.name} reaches into __LINKEDIT.`);
    s.sections.forEach((x, i) => {
      if (b.readUInt32LE(s.at + SEGMENT_SIZE + i * SECTION_SIZE + 60)) throw new PackError(`The section ${x.name} has relocations.`);
      if (x.offset) firstByte = Math.min(firstByte, x.offset);
    });
  }
  return { segments, link, firstByte };
}

const allZero = (b: Buffer): boolean => b.every((x) => x === 0);

// Takes the signature off: its load command, its bytes, and the zeros that stand before it.
export function stripMacSignature(b: Buffer): Buffer {
  const all = commands(b);
  const sig = all.filter((c) => c.cmd === LC_CODE_SIGNATURE);
  if (sig.length === 0) return b;
  if (sig.length !== 1 || sig[0].size !== SIGNATURE_COMMAND_SIZE) throw new PackError('The program has more than one signature command, or an odd one.');
  const { link } = layout(b);
  const start = b.readUInt32LE(sig[0].at + 8);
  if (start < link.offset || start + b.readUInt32LE(sig[0].at + 12) !== b.length) throw new PackError('The signature is not at the end of the program.');
  const end = Math.max(link.offset, ...pointers(b).map((p) => p.offset + p.size));
  if (end > start || start - end >= 16 || !allZero(b.subarray(end, start))) throw new PackError('Something unknown stands before the signature.');
  const out = Buffer.from(b.subarray(0, end));
  const last = HEADER_SIZE + b.readUInt32LE(20);
  b.copy(out, sig[0].at, sig[0].at + SIGNATURE_COMMAND_SIZE, last);
  out.fill(0, last - SIGNATURE_COMMAND_SIZE, last);
  out.writeUInt32LE(all.length - 1, 16);
  out.writeUInt32LE(b.readUInt32LE(20) - SIGNATURE_COMMAND_SIZE, 20);
  const at = link.at > sig[0].at ? link.at - SIGNATURE_COMMAND_SIZE : link.at;
  out.writeBigUInt64LE(BigInt(roundUp(end - link.offset, PAGE)), at + 32);
  out.writeBigUInt64LE(BigInt(end - link.offset), at + 48);
  return out;
}

function name16(name: string): Buffer {
  const b = Buffer.alloc(16);
  b.write(name, 'latin1');
  return b;
}

export const LC_CHAINED_FIXUPS = 0x80000034;
const FIXUPS_HEADER = 28;

// The chained fixups tell macOS which addresses to fix at the start. They begin with a header, and then
// comes a list: the number of segments, and for each segment the place of its fixups, or zero when it
// has none. macOS does not start a program whose number of segments differs from that count.
// This puts a zero for the new segment right before the one of __LINKEDIT, which stays last. When the
// bytes before the first fixups are not enough for it, everything after the list moves by 8, so each
// piece keeps its alignment. The list counts places from its own start, the header from its start.
export function addFixupSegment(d: Buffer, segments: number): Buffer {
  const odd = (): never => {
    throw new PackError('The chained fixups of the Node program do not have the form this build knows.');
  };
  if (d.length < FIXUPS_HEADER + 4) odd();
  if (d.readUInt32LE(0) !== 0) throw new PackError(`The chained fixups of the Node program have the unknown version ${d.readUInt32LE(0)}.`);
  const starts = d.readUInt32LE(4);
  const [imports, names] = [d.readUInt32LE(8), d.readUInt32LE(12)];
  if (starts < FIXUPS_HEADER || starts % 4 || starts + 4 > d.length) odd();
  const count = d.readUInt32LE(starts);
  if (count !== segments) throw new PackError(`The chained fixups of the Node program count ${count} segments and the program has ${segments}.`);
  const listEnd = starts + 4 + count * 4;
  if (listEnd > d.length) odd();
  const places = Array.from({ length: count }, (_, i) => d.readUInt32LE(starts + 4 + i * 4));
  if (places.at(-1) !== 0) throw new PackError('The chained fixups of the Node program have fixups for __LINKEDIT.');
  const first = Math.min(imports, names, ...places.filter((x) => x).map((x) => starts + x));
  if (first < listEnd || Math.max(imports, names) > d.length || !allZero(d.subarray(listEnd, first))) odd();
  const grow = first - listEnd >= 4 ? 0 : 8;

  const out = Buffer.alloc(d.length + grow);
  d.copy(out, 0, 0, starts);
  out.writeUInt32LE(imports + grow, 8);
  out.writeUInt32LE(names + grow, 12);
  out.writeUInt32LE(count + 1, starts);
  places.splice(-1, 0, 0);
  places.forEach((x, i) => out.writeUInt32LE(x ? x + grow : 0, starts + 4 + i * 4));
  d.copy(out, first + grow, first);
  return out;
}

// Puts the blob into a segment of its own that can only be read. It takes the place of __LINKEDIT.
// The fixups and the symbols name segments and sections by their number. The new one comes after all of
// those with content, so their numbers stay. The older tables of the load command 0x80000022 have no
// count of segments, so for a program with those only the places move.
export function injectBlob(b: Buffer, blob: Buffer): Buffer {
  if (!blob.length) throw new PackError('The blob is empty.');
  const m = readMachO(b);
  if (m.signed) throw new PackError('The signature must come off before the blob goes in.');
  if (m.segments.some((s) => s.name === SEA_SEGMENT)) throw new PackError('The program holds a blob already.');
  const { link, firstByte } = layout(b);
  const add = SEGMENT_SIZE + SECTION_SIZE;
  const last = HEADER_SIZE + b.readUInt32LE(20);
  // The signing on the Mac adds one more load command, and its place must be free too.
  const need = last + add + SIGNATURE_COMMAND_SIZE;
  if (need > firstByte || !allZero(b.subarray(last, need))) throw new PackError(`The header of the Node program has ${firstByte - last} free bytes and the build needs ${need - last}.`);
  const room = roundUp(blob.length, PAGE);

  const c = Buffer.alloc(add);
  c.writeUInt32LE(LC_SEGMENT_64, 0);
  c.writeUInt32LE(add, 4);
  name16(SEA_SEGMENT).copy(c, 8);
  c.writeBigUInt64LE(BigInt(link.vmaddr), 24);
  c.writeBigUInt64LE(BigInt(room), 32);
  c.writeBigUInt64LE(BigInt(link.offset), 40);
  c.writeBigUInt64LE(BigInt(room), 48);
  c.writeUInt32LE(1, 56); // the most that may ever be allowed: reading
  c.writeUInt32LE(1, 60); // what is allowed at the start: reading
  c.writeUInt32LE(1, 64);
  name16(SEA_SECTION).copy(c, 72);
  name16(SEA_SEGMENT).copy(c, 88);
  c.writeBigUInt64LE(BigInt(link.vmaddr), 104);
  c.writeBigUInt64LE(BigInt(blob.length), 112);
  c.writeUInt32LE(link.offset, 120);
  c.writeUInt32LE(4, 124); // starts at a multiple of 16 bytes

  const top = Buffer.from(b.subarray(0, link.offset));
  const all = pointers(b);
  const fixups = all.filter((p) => p.cmd === LC_CHAINED_FIXUPS);
  if (fixups.length > 1) throw new PackError('The program has more than one load command for chained fixups.');
  // Everything in __LINKEDIT that stands after the fixups moves with their end.
  const fix = fixups.at(0);
  const fixEnd = fix ? fix.offset + fix.size : 0;
  const counted = fix ? addFixupSegment(b.subarray(fix.offset, fixEnd), m.segments.length) : Buffer.alloc(0);
  const grow = fix ? counted.length - fix.size : 0;
  const linkSize = link.size + grow;
  for (const p of all) {
    if (p.offset < link.offset || p.offset + p.size > b.length) throw new PackError('A table of the program lies outside __LINKEDIT.');
    if (fix && p !== fix && p.offset < fixEnd && p.offset + p.size > fix.offset) throw new PackError('A table of the program overlaps the chained fixups.');
    const to = p.offset + room + (fix && p !== fix && p.offset >= fixEnd ? grow : 0);
    if (to + p.size > 0xffffffff) throw new PackError('The program would be too large.');
    top.writeUInt32LE(to, p.at);
  }
  // In this load command the size stands right after the place.
  if (fix) top.writeUInt32LE(counted.length, fix.at + 4);
  top.writeBigUInt64LE(BigInt(link.vmaddr + room), link.at + 24);
  top.writeBigUInt64LE(BigInt(Math.max(link.vmsize, roundUp(linkSize, PAGE))), link.at + 32);
  top.writeBigUInt64LE(BigInt(link.offset + room), link.at + 40);
  top.writeBigUInt64LE(BigInt(linkSize), link.at + 48);
  const moved = Buffer.from(top.subarray(link.at, last));
  c.copy(top, link.at);
  moved.copy(top, link.at + add);
  top.writeUInt32LE(b.readUInt32LE(16) + 1, 16);
  top.writeUInt32LE(b.readUInt32LE(20) + add, 20);
  const tail = fix ? [b.subarray(link.offset, fix.offset), counted, b.subarray(fixEnd)] : [b.subarray(link.offset)];
  return Buffer.concat([top, blob, Buffer.alloc(room - blob.length), ...tail]);
}

// The whole way from Node's program to the unsigned wallet program.
export function makeUnsigned(node: Buffer, blob: Buffer, arch: MacArch): Buffer {
  const m = readMachO(node);
  if (m.arch !== arch) throw new PackError(`This Node program is for ${m.arch} and not for ${arch}.`);
  if (!m.minMacos || newerThan(m.minMacos, MIN_MACOS)) throw new PackError(`Node asks for macOS ${m.minMacos ?? 'of an unknown version'} and the app says ${MIN_MACOS}.`);
  if (fuseCount(node) !== 1) throw new PackError(`The fuse text is in the Node program ${fuseCount(node)} times, not once.`);
  const out = injectBlob(flipFuse(stripMacSignature(node)), blob);
  if (!holdsBlob(out, blob) || !out.includes(`${FUSE}1`)) throw new PackError('The program does not hold the blob, or its fuse is off.');
  return out;
}
