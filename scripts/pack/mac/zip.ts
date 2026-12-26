// The one kind of zip file this build makes, and a reader that takes no other kind.
// The usual unpackers read a zip in different ways. A file that is odd in any way can therefore hold
// one app for a Mac and another one for Windows. This reader refuses every zip that is not plain.
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import { PackError } from '../pe.ts';

export interface ZipEntry {
  // Folders end in a slash.
  name: string;
  // The file mode the way Unix writes it, with the kind of the entry in it.
  mode: number;
  data: Buffer;
}

export const FILE_MODE = 0o100644;
export const PROGRAM_MODE = 0o100755;
export const FOLDER_MODE = 0o040755;

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
// Written by Unix, version 2.0 of the format. No flags and one fixed date, the first of January 1980.
const MADE_BY = 0x0314;
const NEEDS = 20;
const DATE = 0x0021;
// No honest zip of this wallet unpacks to more.
const MOST_BYTES = 512 * 1024 * 1024;

export function writeZip(entries: ZipEntry[]): Buffer {
  const files: Buffer[] = [];
  const list: Buffer[] = [];
  let at = 0;
  for (const e of entries) {
    const folder = e.name.endsWith('/');
    const name = Buffer.from(e.name, 'latin1');
    const packed = folder ? e.data : deflateRawSync(e.data, { level: 9 });
    // The middle of both headers is the same: version, flags, method, time, date, sum, sizes, lengths.
    const same = Buffer.alloc(26);
    same.writeUInt16LE(NEEDS, 0);
    same.writeUInt16LE(folder ? 0 : 8, 4);
    same.writeUInt16LE(DATE, 8);
    same.writeUInt32LE(crc32(e.data), 10);
    same.writeUInt32LE(packed.length, 14);
    same.writeUInt32LE(e.data.length, 18);
    same.writeUInt16LE(name.length, 22);
    const local = Buffer.alloc(4);
    local.writeUInt32LE(LOCAL, 0);
    files.push(local, same, name, packed);
    const start = Buffer.alloc(6);
    start.writeUInt32LE(CENTRAL, 0);
    start.writeUInt16LE(MADE_BY, 4);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(((e.mode << 16) | (folder ? 0x10 : 0)) >>> 0, 6);
    rest.writeUInt32LE(at, 10);
    list.push(start, same, rest, name);
    at += 30 + name.length + packed.length;
  }
  const central = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...files, central, end]);
}

// Refuses every name that two systems could read in two ways.
function checkName(raw: Buffer): string {
  const shown = JSON.stringify(raw.toString('latin1'));
  const no = (why: string): never => {
    throw new PackError(`The zip holds the name ${shown}, which ${why}.`);
  };
  if (!raw.length) no('is empty');
  if (raw.some((c) => c < 0x20 || c === 0x7f)) no('has a control character');
  if (raw.some((c) => c > 0x7e)) no('has a letter outside the plain English ones');
  const name = raw.toString('latin1');
  if (name.includes('\\')) no('has a backslash');
  if (/[:*?"<>|]/.test(name)) no('has a character that Windows does not take');
  if (name.startsWith('/')) no('is absolute');
  for (const part of name.replace(/\/$/, '').split('/')) {
    if (part === '') no('has an empty part');
    if (part === '.' || part === '..') no('walks to another folder');
    if (/[. ]$/.test(part)) no('has a dot or a space at the end of a part');
    if (part.startsWith('._') || part.toLowerCase() === '__macosx') no('is a resource fork of a Mac');
  }
  return name;
}

export function readZip(b: Buffer): ZipEntry[] {
  const end = b.length - 22;
  if (end < 0 || b.readUInt32LE(end) !== END || b.readUInt16LE(end + 20) !== 0) throw new PackError('The zip does not end the way a plain zip without a comment ends.');
  const count = b.readUInt16LE(end + 10);
  if (b.readUInt32LE(end + 4) !== 0 || b.readUInt16LE(end + 8) !== count) throw new PackError('The zip says that it has more than one part.');
  const central = b.readUInt32LE(end + 16);
  if (central + b.readUInt32LE(end + 12) !== end) throw new PackError('The list in the zip does not reach from its start to the end of the file.');

  const out: ZipEntry[] = [];
  const seen = new Map<string, string>();
  let at = 0;
  let c = central;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (c + 46 > end || b.readUInt32LE(c) !== CENTRAL) throw new PackError('The list in the zip is broken.');
    const nameLength = b.readUInt16LE(c + 28);
    if (c + 46 + nameLength > end) throw new PackError('The list in the zip is cut off.');
    const raw = b.subarray(c + 46, c + 46 + nameLength);
    const name = checkName(raw);
    const no = (why: string): never => {
      throw new PackError(`${JSON.stringify(name)} in the zip ${why}.`);
    };
    const before = seen.get(name.replace(/\/$/, '').toLowerCase());
    if (before !== undefined) no(before === name ? 'is there twice' : `differs from ${JSON.stringify(before)} only in the case of letters or in its kind`);
    seen.set(name.replace(/\/$/, '').toLowerCase(), name);

    if (b.readUInt16LE(c + 30) || b.readUInt16LE(c + 32)) no('has an extra field or a comment');
    if (b.readUInt16LE(c + 34) || b.readUInt16LE(c + 36)) no('names another part or an inner mark');
    if (b.readUInt16LE(c + 4) !== MADE_BY) no('does not come from the writer of this build');
    const attributes = b.readUInt32LE(c + 38);
    const mode = attributes >>> 16;
    const kind = mode & 0o170000;
    if (kind === 0o120000) no('is a link');
    if (kind !== 0o100000 && kind !== 0o040000) no('is neither a file nor a folder');
    const folder = kind === 0o040000;
    if (folder !== name.endsWith('/')) no('has a name that does not fit its kind');
    if ((attributes & 0xffff) !== (folder ? 0x10 : 0)) no('has marks this build does not write');

    // Each entry starts where the one before it ended, so no byte is left over between them.
    if (b.readUInt32LE(c + 42) !== at) no('does not start where the entry before it ended');
    const data = at + 30 + nameLength;
    if (data > central || b.readUInt32LE(at) !== LOCAL) no('has no header of its own');
    if (!b.subarray(at + 4, at + 30).equals(b.subarray(c + 6, c + 32))) no('has a header that disagrees with the list');
    if (!b.subarray(at + 30, data).equals(raw)) no('has another name in its own header');
    if (b.readUInt16LE(c + 6) !== NEEDS || b.readUInt16LE(c + 8) !== 0) no('has flags this build does not write');
    if (b.readUInt16LE(c + 10) !== (folder ? 0 : 8)) no('is packed in a way this build does not use');
    if (b.readUInt16LE(c + 12) !== 0 || b.readUInt16LE(c + 14) !== DATE) no('has a date this build does not write');
    const packedSize = b.readUInt32LE(c + 20);
    const size = b.readUInt32LE(c + 24);
    if (folder && (packedSize || size)) no('is a folder that holds bytes');
    if (data + packedSize > central) no('reaches over the end of the files');
    total += size;
    if (total > MOST_BYTES) no('makes the zip larger than any wallet');
    const packed = b.subarray(data, data + packedSize);
    let plain: Buffer = Buffer.alloc(0);
    if (!folder) {
      try {
        const r = inflateRawSync(packed, { info: true, maxOutputLength: Math.max(size, 1) }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
        plain = r.buffer;
        if (r.engine.bytesWritten !== packedSize) no('has bytes after its packed data');
      } catch (e) {
        if (e instanceof PackError) throw e;
        no('cannot be unpacked to the size it names');
      }
    }
    if (plain.length !== size) no('has another size than it names');
    if (crc32(plain) !== b.readUInt32LE(c + 16)) no('has a wrong check sum');
    out.push({ name, mode, data: plain });
    at = data + packedSize;
    c += 46 + nameLength;
  }
  if (at !== central) throw new PackError('The zip has bytes between its files and its list that belong to no entry.');
  if (c !== end) throw new PackError('The list in the zip has bytes that belong to no entry.');
  return out;
}
