import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

// The build number that the packed wallet carries inside itself: the last part of the file version that Windows
// shows in its properties. build.json beside the installed program can be lost, and this one cannot.
// Anything that is not a whole LMEOW Wallet with a number has none, and that is null. The first wallet has none.

const RT_VERSION = 16;
const HIGH = 0x80000000;
const NAME = Buffer.from('ProductName\0', 'utf16le');
const PRODUCT = Buffer.from('LMEOW Wallet\0', 'utf16le');

export function exeBuild(file: string): number | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const end = fstatSync(fd).size;
    const read = (at: number, n: number): Buffer => {
      const b = Buffer.alloc(n);
      if (at + n > end || readSync(fd!, b, 0, n, at) !== n) throw new Error('cut off');
      return b;
    };
    if (read(0, 2).toString('latin1') !== 'MZ') return null;
    const pe = read(0x3c, 4).readUInt32LE(0);
    const head = read(pe, 24 + 136);
    // A program for 64 bit Windows.
    if (head.toString('latin1', 0, 4) !== 'PE\0\0' || head.readUInt16LE(24) !== 0x20b) return null;
    const count = head.readUInt16LE(6);
    const table = read(pe + 24 + head.readUInt16LE(20), count * 40);
    const parts = Array.from({ length: count }, (_, i) => ({
      va: table.readUInt32LE(i * 40 + 12),
      size: table.readUInt32LE(i * 40 + 16),
      at: table.readUInt32LE(i * 40 + 20),
    }));
    // A file that ends too early is a broken program, whatever its number says.
    if (parts.some((p) => p.at + p.size > end)) return null;
    const place = (rva: number): number => {
      const p = parts.find((x) => rva >= x.va && rva < x.va + x.size);
      if (!p) throw new Error('outside');
      return rva - p.va + p.at;
    };
    const base = place(head.readUInt32LE(24 + 112 + 2 * 8));
    const entries = (dir: number): { id: number; to: number }[] => {
      const h = read(base + dir, 16);
      const n = h.readUInt16LE(12) + h.readUInt16LE(14);
      const b = read(base + dir + 16, n * 8);
      return Array.from({ length: n }, (_, i) => ({ id: b.readUInt32LE(i * 8), to: b.readUInt32LE(i * 8 + 4) }));
    };
    const type = entries(0).find((e) => e.id === RT_VERSION);
    if (!type) return null;
    const lang = entries(entries(type.to - HIGH)[0].to - HIGH)[0];
    const data = read(base + lang.to, 8);
    const size = data.readUInt32LE(4);
    if (size > 65536) return null;
    const v = read(place(data.readUInt32LE(0)), size);
    // The fixed part begins after the name of the block. Its first number is always this one.
    if (v.readUInt32LE(40) !== 0xfeef04bd) return null;
    const name = v.indexOf(NAME);
    if (name < 0 || !v.subarray(name + NAME.length, name + NAME.length + 4 + PRODUCT.length).includes(PRODUCT)) return null;
    return v.readUInt16LE(40 + 12) || null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
