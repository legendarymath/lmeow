// What the pack script changes in a copy of node.exe, done on the bytes so each step can be checked.

export class PackError extends Error {}

// Node looks for this text and runs the program blob only when it ends in 1.
export const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:';

interface Layout {
  optional: number;
  securityEntry: number;
}

function layout(b: Buffer): Layout {
  if (b.length < 0x40 || b.toString('latin1', 0, 2) !== 'MZ') throw new PackError('This is not a Windows program file.');
  const pe = b.readUInt32LE(0x3c);
  if (pe + 24 > b.length || b.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new PackError('The program file has no PE header.');
  const coff = pe + 4;
  if (b.readUInt16LE(coff) !== 0x8664) throw new PackError('The program file is not for x64.');
  const optional = coff + 20;
  if (b.readUInt16LE(optional) !== 0x20b) throw new PackError('The program file is not a 64 bit PE32+ file.');
  if (b.readUInt32LE(optional + 108) < 5) throw new PackError('The program file has no security directory entry.');
  return { optional, securityEntry: optional + 112 + 4 * 8 };
}

// Cuts the Authenticode signature off the end of the file and clears its directory entry.
// Any change to a signed file breaks the signature, and a broken one is worse than none.
export function stripSignature(b: Buffer): Buffer {
  const { securityEntry } = layout(b);
  const offset = b.readUInt32LE(securityEntry);
  const size = b.readUInt32LE(securityEntry + 4);
  if (offset === 0 && size === 0) return b;
  if (offset + size !== b.length) throw new PackError(`The signature does not end the file. It ends at ${offset + size} and the file at ${b.length}.`);
  if (offset % 8 !== 0 || size < 8) throw new PackError('The signature table is not laid out as expected.');
  let at = offset;
  while (at < b.length) {
    const len = b.readUInt32LE(at);
    if (len < 8 || at + len > b.length) throw new PackError('A certificate in the signature table has a bad length.');
    if (b.readUInt16LE(at + 4) !== 0x0200 || b.readUInt16LE(at + 6) !== 2) throw new PackError('The signature table holds something other than a PKCS#7 signature.');
    at += Math.ceil(len / 8) * 8;
  }
  if (at !== b.length) throw new PackError('The signature table does not fill the end of the file.');
  const out = Buffer.from(b.subarray(0, offset));
  out.writeUInt32LE(0, securityEntry);
  out.writeUInt32LE(0, securityEntry + 4);
  return out;
}

export function fuseCount(b: Buffer): number {
  const f = Buffer.from(FUSE, 'latin1');
  let n = 0;
  for (let i = b.indexOf(f); i >= 0; i = b.indexOf(f, i + 1)) n++;
  return n;
}

export function flipFuse(b: Buffer): Buffer {
  const n = fuseCount(b);
  if (n !== 1) throw new PackError(`The fuse text should be in the program file once. It is there ${n} times.`);
  const at = b.indexOf(Buffer.from(FUSE, 'latin1')) + FUSE.length;
  if (b[at] !== 0x30) throw new PackError('The fuse is already flipped. This file was packed before.');
  const out = Buffer.from(b);
  out[at] = 0x31;
  return out;
}

// The PE checksum, the same sum CheckSumMappedFile in imagehlp.dll gives.
export function setChecksum(b: Buffer): Buffer {
  const { optional } = layout(b);
  const field = optional + 64;
  const out = Buffer.from(b);
  out.writeUInt32LE(0, field);
  let sum = 0;
  const even = out.length - (out.length % 2);
  for (let i = 0; i < even; i += 2) {
    sum += out.readUInt16LE(i);
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  if (out.length % 2) {
    sum += out[out.length - 1];
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  out.writeUInt32LE((sum + out.length) >>> 0, field);
  return out;
}

export function checksumOf(b: Buffer): number {
  return b.readUInt32LE(layout(b).optional + 64);
}

// Windows opens a black window for a console program. A program marked as a window program gets none.
export const SUBSYSTEM_WINDOW = 2;
export const SUBSYSTEM_CONSOLE = 3;

export function subsystemOf(b: Buffer): number {
  return b.readUInt16LE(layout(b).optional + 68);
}

export function setSubsystem(b: Buffer, to: number): Buffer {
  const now = subsystemOf(b);
  if (now !== SUBSYSTEM_WINDOW && now !== SUBSYSTEM_CONSOLE) throw new PackError(`The program file has subsystem ${now}. It is neither a console program nor a window program.`);
  if (to !== SUBSYSTEM_WINDOW && to !== SUBSYSTEM_CONSOLE) throw new PackError(`Subsystem ${to} is neither console nor window.`);
  const out = Buffer.from(b);
  out.writeUInt16LE(to, layout(b).optional + 68);
  return out;
}

export const RT_ICON = 3;
export const RT_RCDATA = 10;
export const RT_GROUP_ICON = 14;
export const RT_VERSION = 16;

export interface Resource {
  type: number | string;
  name: number | string;
  lang: number;
  // Where the bytes are in the file, and how many.
  offset: number;
  size: number;
}

// Every resource in the program file: icons, version text, the program blob and the rest.
export function listResources(b: Buffer): Resource[] {
  const { optional } = layout(b);
  const coff = b.readUInt32LE(0x3c) + 4;
  const sections = b.readUInt16LE(coff + 2);
  const table = optional + b.readUInt16LE(coff + 16);
  if (b.readUInt32LE(optional + 108) < 3) return [];
  const rva = b.readUInt32LE(optional + 112 + 2 * 8);
  if (rva === 0) return [];
  const toOffset = (r: number): number => {
    for (let i = 0; i < sections; i++) {
      const s = table + i * 40;
      const va = b.readUInt32LE(s + 12);
      if (r >= va && r < va + Math.max(b.readUInt32LE(s + 8), b.readUInt32LE(s + 16))) return r - va + b.readUInt32LE(s + 20);
    }
    throw new PackError('A resource points outside every section of the program file.');
  };
  const base = toOffset(rva);
  const HIGH = 0x80000000;
  const label = (v: number): number | string => {
    if (v < HIGH) return v;
    const at = base + (v - HIGH);
    return b.toString('utf16le', at + 2, at + 2 + b.readUInt16LE(at) * 2);
  };
  const entries = (dir: number): { id: number | string; to: number }[] => {
    const at = base + dir;
    const n = b.readUInt16LE(at + 12) + b.readUInt16LE(at + 14);
    const out: { id: number | string; to: number }[] = [];
    for (let i = 0; i < n; i++) out.push({ id: label(b.readUInt32LE(at + 16 + i * 8)), to: b.readUInt32LE(at + 20 + i * 8) });
    return out;
  };
  const out: Resource[] = [];
  for (const t of entries(0)) {
    if (t.to < HIGH) continue;
    for (const n of entries(t.to - HIGH)) {
      if (n.to < HIGH) continue;
      for (const l of entries(n.to - HIGH)) {
        if (l.to >= HIGH || typeof l.id !== 'number') continue;
        const d = base + l.to;
        out.push({ type: t.id, name: n.id, lang: l.id, offset: toOffset(b.readUInt32LE(d)), size: b.readUInt32LE(d + 4) });
      }
    }
  }
  return out;
}
