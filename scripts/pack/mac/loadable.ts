// A model of the rules by which macOS refuses to start a program, as far as the injector could break
// them. The rules come from the public source of dyld (the part of macOS that starts programs) and of
// the macOS kernel. A program that passes here can still be refused by a real Mac.
// Part one runs this on Node before the change and on the wallet program after it.
import { PackError } from '../pe.ts';
import { LC_CHAINED_FIXUPS, pointers } from './inject-macho.ts';
import { HEADER_SIZE, LC_CODE_SIGNATURE, commands, readMachO } from './macho.ts';
import type { MachO, Segment } from './macho.ts';

const LC_MAIN = 0x80000028;
const DYLD_INFO = [0x22, 0x80000022];
const READ = 1;
const WRITE = 2;
const RUN = 4;
// The size of one import, by the number of its format.
const IMPORT_SIZE: Record<number, number> = { 1: 4, 2: 8, 3: 16 };
const NO_FIXUP = 0xffff;

const no = (why: string): never => {
  throw new PackError(`macOS would not start this program. ${why}`);
};

const hex = (n: number): string => `0x${n.toString(16)}`;

// The bytes that a load command of the usual form names. Null when the program has no such command.
export function dataOf(b: Buffer, cmd: number): Buffer | null {
  const all = commands(b).filter((c) => c.cmd === cmd);
  if (all.length === 0) return null;
  if (all.length > 1 || all[0].size !== 16) no(`The load command ${hex(cmd)} is there more than once, or has an odd size.`);
  const at = b.readUInt32LE(all[0].at + 8);
  const size = b.readUInt32LE(all[0].at + 12);
  if (at + size > b.length) no(`The data of the load command ${hex(cmd)} reaches over the end of the file.`);
  return b.subarray(at, at + size);
}

function segCountOf(d: Buffer): number {
  if (d.length < 28) no('The chained fixups are cut off.');
  const starts = d.readUInt32LE(4);
  if (starts + 4 > d.length) no('The chained fixups are cut off.');
  const count = d.readUInt32LE(starts);
  if (starts + 4 + count * 4 > d.length) no('The list of segments in the chained fixups is cut off.');
  return count;
}

// How many segments the chained fixups count. Null when the program has none.
export function segCount(b: Buffer): number | null {
  const d = dataOf(b, LC_CHAINED_FIXUPS);
  return d ? segCountOf(d) : null;
}

function checkFixups(d: Buffer, m: MachO): void {
  const { segments } = m;
  const count = segCountOf(d);
  const [version, starts, imports, symbols, importCount, format, packing] = Array.from({ length: 7 }, (_, i) => d.readUInt32LE(i * 4));
  if (version !== 0) no(`The chained fixups have the unknown version ${version}.`);
  if (starts < 28 || starts % 4) no('The chained fixups start their count at an odd place.');
  const item = IMPORT_SIZE[format] ?? no(`The chained fixups have imports of the unknown kind ${format}.`);
  if (imports % (format === 3 ? 8 : 4)) no('The imports of the chained fixups stand at an odd place.');
  if (imports > d.length || symbols > d.length || imports + item * importCount > symbols) no('The imports of the chained fixups overlap their names or reach over the end.');
  if (packing !== 0) no('The names in the chained fixups are packed.');
  if (count !== segments.length) no(`The chained fixups count ${count} segments and the program has ${segments.length}.`);
  const list = starts + 4 + count * 4;
  if (list > imports) no('The list of segments in the chained fixups overlaps the imports.');

  const base = segments.find((s) => s.name === '__TEXT')!.vmaddr;
  let kind: number | null = null;
  for (let i = 0; i < count; i++) {
    const offset = d.readUInt32LE(starts + 4 + i * 4);
    if (offset === 0) continue;
    const at = starts + offset;
    const s = segments[i];
    if (at < list || at % 8 || at + 22 > imports) no(`The fixups of the segment ${s.name} are at an odd place.`);
    const size = d.readUInt32LE(at);
    const page = d.readUInt16LE(at + 4);
    const pointer = d.readUInt16LE(at + 6);
    const pages = d.readUInt16LE(at + 20);
    if (at + size > imports) no(`The fixups of the segment ${s.name} reach into the imports.`);
    if (page !== 0x1000 && page !== 0x4000) no(`The fixups of the segment ${s.name} have the page size ${page}.`);
    // The kinds 3, 4 and 5 are for 32 bit programs.
    if (pointer < 1 || pointer > 14 || (pointer >= 3 && pointer <= 5)) no(`The fixups of the segment ${s.name} have the unknown pointer kind ${pointer}.`);
    if (kind !== null && kind !== pointer) no('The fixups have more than one kind of pointer.');
    kind = pointer;
    if (d.readBigUInt64LE(at + 8) !== BigInt(s.vmaddr - base)) no(`The fixups of the segment ${s.name} name another address than the segment has.`);
    if (d.readUInt32LE(at + 16) !== 0) no(`The fixups of the segment ${s.name} have a limit that only 32 bit programs have.`);
    if (22 + pages * 2 > size) no(`The pages of the segment ${s.name} do not fit into its fixups.`);
    if (pages * page >= s.vmsize + page) no(`The fixups of the segment ${s.name} have more pages than the segment.`);
    for (let p = 0; p < pages; p++) {
      const first = d.readUInt16LE(at + 22 + p * 2);
      if (first !== NO_FIXUP && first >= page) no(`The fixups of the segment ${s.name} start outside a page.`);
    }
  }
  for (let i = 0; i < importCount; i++) {
    const at = imports + i * item;
    const name = format === 3 ? d.readUInt32LE(at + 4) : d.readUInt32LE(at) >>> 9;
    if (symbols + name >= d.length) no(`The import ${i} has no name.`);
  }
}

const overlap = (a: number, aSize: number, b: number, bSize: number): boolean => aSize > 0 && bSize > 0 && a < b + bSize && b < a + aSize;

function checkSegments(b: Buffer, m: MachO): Segment {
  const { segments } = m;
  // Apple silicon has pages of 16384 bytes and Intel has pages of 4096.
  const page = m.arch === 'arm64' ? 0x4000 : 0x1000;
  segments.forEach((s, i) => {
    if (s.offset % page || s.vmaddr % page) no(`The segment ${s.name} does not start at a page.`);
    if (s.offset + s.size > b.length) no(`The segment ${s.name} reaches over the end of the file.`);
    if (s.size > s.vmsize) no(`The segment ${s.name} has more bytes in the file than in memory.`);
    if (b.readUInt32LE(s.at + 60) & ~(READ | WRITE | RUN)) no(`The segment ${s.name} asks for rights that do not exist.`);
    for (const x of s.sections) if (x.addr < s.vmaddr || x.addr + x.size > s.vmaddr + s.vmsize) no(`The section ${x.name} lies outside its segment.`);
    for (const o of segments.slice(0, i)) {
      if (o.name === s.name) no(`The segment ${s.name} is there twice.`);
      if (overlap(o.vmaddr, o.vmsize, s.vmaddr, s.vmsize)) no(`The segments ${o.name} and ${s.name} overlap in memory.`);
      if (overlap(o.offset, o.size, s.offset, s.size)) no(`The segments ${o.name} and ${s.name} overlap in the file.`);
      if (o.vmaddr > s.vmaddr || (s.offset > 0 && o.offset > s.offset)) no(`The segments ${o.name} and ${s.name} are not in order.`);
    }
  });
  const text = segments.find((s) => s.name === '__TEXT') ?? no('It has no __TEXT segment.');
  if (text.offset !== 0 || b.readUInt32LE(text.at + 60) !== (READ | RUN)) no('__TEXT does not start the file, or it is not only for reading and running.');
  const link = segments.at(-1)!;
  if (link.name !== '__LINKEDIT') no('__LINKEDIT is not the last segment.');
  if (b.readUInt32LE(link.at + 60) !== READ) no('__LINKEDIT is not only for reading.');
  if (link.offset + link.size !== b.length) no('__LINKEDIT does not end where the file ends.');

  const last = HEADER_SIZE + b.readUInt32LE(20);
  if (last > text.size) no('The load commands do not fit into __TEXT.');
  for (const s of segments) for (const x of s.sections) if (x.offset && x.offset < last) no(`The load commands reach into the section ${x.name}.`);

  const main = commands(b).filter((c) => c.cmd === LC_MAIN);
  if (main.length !== 1 || main[0].size !== 24) no('It does not have exactly one entry point.');
  const entry = b.readBigUInt64LE(main[0].at + 8);
  if (entry < BigInt(last) || entry >= BigInt(text.size)) no('The entry point lies outside the code.');
  return link;
}

function checkLinkEdit(b: Buffer, link: Segment): void {
  const pieces = pointers(b).filter((p) => p.size > 0).map((p) => ({ what: `The table at ${p.offset} of the load command ${hex(p.cmd)}`, ...p }));
  const signature = dataOf(b, LC_CODE_SIGNATURE);
  if (signature) pieces.push({ what: 'The signature', cmd: LC_CODE_SIGNATURE, at: 0, offset: signature.byteOffset - b.byteOffset, size: signature.length, align: 16 });
  if (!pieces.length) no('__LINKEDIT holds no table.');
  pieces.sort((p, q) => p.offset - q.offset);
  let end = link.offset;
  for (const p of pieces) {
    if (p.offset < end) no(`${p.what} overlaps what stands before it.`);
    if (p.offset % p.align) no(`${p.what} does not stand at a multiple of ${p.align}.`);
    end = p.offset + p.size;
    if (end > link.offset + link.size) no(`${p.what} reaches over the end of __LINKEDIT.`);
  }
  if (signature && pieces.at(-1)!.cmd !== LC_CODE_SIGNATURE) no('Something stands after the signature.');
}

// Stops with a text that names the first rule the program breaks. Says nothing when it breaks none.
export function looksLoadable(b: Buffer): void {
  const m = readMachO(b);
  const link = checkSegments(b, m);
  checkLinkEdit(b, link);
  const fixups = dataOf(b, LC_CHAINED_FIXUPS);
  if (!fixups) return;
  if (commands(b).some((c) => DYLD_INFO.includes(c.cmd))) no('It has both kinds of fixups, and only one is allowed.');
  checkFixups(fixups, m);
}

// The free bytes between the load commands and the first byte that something else uses.
function freeRoom(b: Buffer): number {
  const offsets = readMachO(b).segments.flatMap((s) => s.sections.map((x) => x.offset)).filter((x) => x > 0);
  return Math.min(b.length, ...offsets) - HEADER_SIZE - b.readUInt32LE(20);
}

// What a person should see about the change: the count of the segments, the room and the old signature.
export function describeChange(node: Buffer, program: Buffer): string[] {
  const [before, after] = [segCount(node), segCount(program)];
  const signature = commands(node).find((c) => c.cmd === LC_CODE_SIGNATURE);
  return [
    before === null
      ? 'It has no load command 0x80000034, so there is no count of segments to change.'
      : `It has the load command 0x80000034. Its seg_count was ${before} and is ${after} now.`,
    `The header of Node had ${freeRoom(node)} free bytes and the new one has ${freeRoom(program)}.`,
    signature
      ? `The old signature was at ${node.readUInt32LE(signature.at + 8)} and had ${node.readUInt32LE(signature.at + 12)} bytes.`
      : 'Node had no signature.',
  ];
}
