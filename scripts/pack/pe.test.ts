import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FUSE, PackError, checksumOf, flipFuse, fuseCount, setChecksum, stripSignature } from './pe.ts';

const OPT = 0x40 + 4 + 20;
const SEC = OPT + 112 + 4 * 8;

// A small file with the header fields the pack script reads, a body, and a signature table at the end.
function fakePe(body: Buffer, certs: number[] = [24]): Buffer {
  const head = Buffer.alloc(OPT + 240);
  head.write('MZ', 0, 'latin1');
  head.writeUInt32LE(0x40, 0x3c);
  head.write('PE\0\0', 0x40, 'latin1');
  head.writeUInt16LE(0x8664, 0x44);
  head.writeUInt16LE(240, 0x44 + 16);
  head.writeUInt16LE(0x20b, OPT);
  head.writeUInt32LE(16, OPT + 108);
  const pad = Buffer.alloc((8 - ((head.length + body.length) % 8)) % 8);
  const table = Buffer.concat(
    certs.map((len) => {
      const c = Buffer.alloc(Math.ceil(len / 8) * 8, 0xaa);
      c.writeUInt32LE(len, 0);
      c.writeUInt16LE(0x0200, 4);
      c.writeUInt16LE(2, 6);
      return c;
    }),
  );
  const out = Buffer.concat([head, body, pad, table]);
  if (certs.length) {
    out.writeUInt32LE(head.length + body.length + pad.length, SEC);
    out.writeUInt32LE(table.length, SEC + 4);
  }
  return out;
}

const BODY = Buffer.from(`some code ${FUSE}0 more code`, 'latin1');

test('the signature is cut off the end and its directory entry is cleared', () => {
  const pe = fakePe(BODY, [24, 13]);
  const out = stripSignature(pe);
  assert.equal(out.length, pe.readUInt32LE(SEC));
  assert.equal(out.readUInt32LE(SEC), 0);
  assert.equal(out.readUInt32LE(SEC + 4), 0);
  assert.deepEqual(out.subarray(SEC + 8), pe.subarray(SEC + 8, out.length));
  assert.equal(stripSignature(out), out, 'an unsigned file stays as it is');
});

test('a signature that does not end the file is refused', () => {
  const pe = Buffer.concat([fakePe(BODY), Buffer.from('trailing data')]);
  assert.throws(() => stripSignature(pe), (e: unknown) => e instanceof PackError && /does not end the file/.test(e.message));
});

test('a signature table with a bad entry is refused', () => {
  const pe = fakePe(BODY);
  pe.writeUInt16LE(1, pe.readUInt32LE(SEC) + 6);
  assert.throws(() => stripSignature(pe), PackError);
  const short = fakePe(BODY);
  short.writeUInt32LE(4, short.readUInt32LE(SEC));
  assert.throws(() => stripSignature(short), PackError);
});

test('a file that is not a 64 bit Windows program is refused', () => {
  const pe = fakePe(BODY);
  const notMz = Buffer.from(pe);
  notMz.write('ZM', 0, 'latin1');
  assert.throws(() => stripSignature(notMz), PackError);
  const x86 = Buffer.from(pe);
  x86.writeUInt16LE(0x14c, 0x44);
  assert.throws(() => stripSignature(x86), PackError);
});

test('the fuse is flipped once, and refused when it is missing, doubled or already flipped', () => {
  const pe = stripSignature(fakePe(BODY));
  assert.equal(fuseCount(pe), 1);
  const out = flipFuse(pe);
  assert.ok(out.includes(Buffer.from(`${FUSE}1`, 'latin1')));
  assert.equal(out.length, pe.length);
  assert.throws(() => flipFuse(out), /already flipped/);
  assert.throws(() => flipFuse(stripSignature(fakePe(Buffer.from('no fuse here')))), /0 times/);
  assert.throws(() => flipFuse(stripSignature(fakePe(Buffer.concat([BODY, BODY])))), /2 times/);
});

test('the checksum gives the one written in node.exe, and node.exe has its signature where expected', { skip: process.platform !== 'win32' }, () => {
  const node = readFileSync(process.execPath);
  assert.equal(checksumOf(setChecksum(node)), checksumOf(node));
  assert.ok(stripSignature(node).length < node.length);
  assert.equal(fuseCount(node), 1);
});

test('the checksum is the same sum each time and covers every byte', () => {
  const pe = stripSignature(fakePe(BODY));
  const a = setChecksum(pe);
  assert.notEqual(checksumOf(a), 0);
  assert.equal(checksumOf(setChecksum(a)), checksumOf(a));
  const odd = setChecksum(Buffer.concat([pe, Buffer.from([7])]));
  assert.notEqual(checksumOf(odd), checksumOf(a));
});
