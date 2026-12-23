import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { iconBitmap, iconGroup, versionInfo } from './icon.ts';
import { PackError, RT_GROUP_ICON, RT_ICON, RT_VERSION, SUBSYSTEM_CONSOLE, SUBSYSTEM_WINDOW, listResources, setSubsystem, subsystemOf } from './pe.ts';

test('an icon picture is a 32 bit bitmap with its rows bottom up and a mask for the see-through pixels', () => {
  // Two rows of two pixels, top row first: blue, green, red, alpha.
  const top = [1, 2, 3, 255, 4, 5, 6, 0];
  const bottom = [7, 8, 9, 128, 10, 11, 12, 255];
  const b = iconBitmap(Buffer.from([...top, ...bottom]), 2);
  assert.equal(b.length, 40 + 16 + 8);
  assert.equal(b.readUInt32LE(0), 40);
  assert.equal(b.readInt32LE(4), 2);
  assert.equal(b.readInt32LE(8), 4, 'the height counts the picture and the mask');
  assert.equal(b.readUInt16LE(12), 1);
  assert.equal(b.readUInt16LE(14), 32);
  assert.deepEqual([...b.subarray(40, 48)], bottom, 'the bottom row comes first');
  assert.deepEqual([...b.subarray(48, 56)], top);
  assert.deepEqual([...b.subarray(56, 64)], [0, 0, 0, 0, 0b01000000, 0, 0, 0], 'only the pixel with alpha 0 is masked');
  assert.throws(() => iconBitmap(Buffer.alloc(15), 2), PackError);
});

test('the icon list names each picture by size and resource id, and 256 is written as 0', () => {
  const g = iconGroup([
    { size: 16, bytes: 1128, id: 1 },
    { size: 256, bytes: 70000, id: 2 },
  ]);
  assert.equal(g.length, 6 + 28);
  assert.deepEqual([g.readUInt16LE(0), g.readUInt16LE(2), g.readUInt16LE(4)], [0, 1, 2]);
  assert.deepEqual([g[6], g[7], g.readUInt16LE(10), g.readUInt16LE(12), g.readUInt32LE(14), g.readUInt16LE(18)], [16, 16, 1, 32, 1128, 1]);
  assert.deepEqual([g[20], g[21], g.readUInt32LE(28), g.readUInt16LE(32)], [0, 0, 70000, 2]);
});

// Reads a version resource back the way Windows does: a length, a value length, a type, a name,
// the value, then the blocks inside, each on a multiple of four bytes.
function readBlock(b: Buffer, at: number): { key: string; value: Buffer; text: boolean; children: ReturnType<typeof readBlock>[]; end: number } {
  const length = b.readUInt16LE(at);
  const valueLength = b.readUInt16LE(at + 2);
  const text = b.readUInt16LE(at + 4) === 1;
  let p = at + 6;
  while (b.readUInt16LE(p) !== 0) p += 2;
  const key = b.toString('utf16le', at + 6, p);
  p = Math.ceil((p + 2) / 4) * 4;
  const bytes = text ? valueLength * 2 : valueLength;
  const value = b.subarray(p, p + bytes);
  p = Math.ceil((p + bytes) / 4) * 4;
  const children = [];
  while (p < at + length) {
    const c = readBlock(b, p);
    children.push(c);
    p = Math.ceil(c.end / 4) * 4;
  }
  return { key, value, text, children, end: at + length };
}

test('the version text says LMEOW Wallet and reads back block by block', () => {
  const text = { CompanyName: 'LMEOW', FileDescription: 'LMEOW Wallet', ProductName: 'LMEOW Wallet', FileVersion: '1.2.3.4' };
  const v = versionInfo(text, [1, 2, 3, 4]);
  const root = readBlock(v, 0);
  assert.equal(root.end, v.length);
  assert.equal(root.key, 'VS_VERSION_INFO');
  assert.equal(root.value.length, 52);
  assert.equal(root.value.readUInt32LE(0), 0xfeef04bd);
  assert.deepEqual([root.value.readUInt32LE(8), root.value.readUInt32LE(12)], [0x00010002, 0x00030004]);
  assert.deepEqual(root.children.map((c) => c.key), ['StringFileInfo', 'VarFileInfo']);
  const table = root.children[0].children[0];
  assert.equal(table.key, '040904B0');
  const got = Object.fromEntries(table.children.map((c) => [c.key, c.value.toString('utf16le').replace(/\0$/, '')]));
  assert.deepEqual(got, text);
  const tr = root.children[1].children[0];
  assert.equal(tr.key, 'Translation');
  assert.deepEqual([tr.value.readUInt16LE(0), tr.value.readUInt16LE(2)], [0x0409, 0x04b0]);
});

test('this computer\'s node.exe is a console program with an icon and version text, and the switch turns it into a window program', { skip: process.platform !== 'win32' && 'a Windows program file is needed' }, () => {
  const node = readFileSync(process.execPath);
  assert.equal(subsystemOf(node), SUBSYSTEM_CONSOLE);
  const win = setSubsystem(node, SUBSYSTEM_WINDOW);
  assert.equal(subsystemOf(win), SUBSYSTEM_WINDOW);
  assert.equal(subsystemOf(node), SUBSYSTEM_CONSOLE, 'the bytes that came in are not changed');
  assert.ok(setSubsystem(win, SUBSYSTEM_CONSOLE).equals(node), 'nothing else changed');
  assert.throws(() => setSubsystem(node, 7), PackError);
  const res = listResources(node);
  assert.ok(res.some((r) => r.type === RT_GROUP_ICON), 'node.exe has an icon list');
  assert.ok(res.some((r) => r.type === RT_ICON));
  const version = res.find((r) => r.type === RT_VERSION)!;
  assert.ok(version, 'node.exe has version text');
  assert.ok(node.subarray(version.offset, version.offset + version.size).includes(Buffer.from('VS_VERSION_INFO', 'utf16le')), 'the resource bytes are where the list says');
});
