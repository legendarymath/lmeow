// Puts a picture in the middle of a clear square, pixel for pixel. A Mac icon is made of squares only.
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { PackError } from './pe.ts';

const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

export interface Picture {
  width: number;
  height: number;
  // Four bytes for each pixel: red, green, blue, alpha.
  pixels: Buffer;
}

// Reads the one kind of PNG the cat is stored as: 8 bits a channel, with alpha, not interlaced.
export function readPng(png: Buffer): Picture {
  if (!png.subarray(0, 8).equals(SIGNATURE)) throw new PackError('The picture is not a PNG file.');
  let width = 0;
  let height = 0;
  const data: Buffer[] = [];
  for (let at = 8; at + 12 <= png.length; ) {
    const size = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + size);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[9] !== 6 || body[12] !== 0) throw new PackError('The picture must be an 8 bit PNG with alpha that is not interlaced.');
    }
    if (type === 'IDAT') data.push(body);
    at += 12 + size;
  }
  const raw = inflateSync(Buffer.concat(data));
  const row = width * 4;
  if (!width || raw.length !== (row + 1) * height) throw new PackError('The picture does not hold the number of pixels it names.');
  const pixels = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (row + 1)];
    if (filter > 4) throw new PackError('The picture uses an unknown PNG filter.');
    for (let x = 0; x < row; x++) {
      const left = x >= 4 ? pixels[y * row + x - 4] : 0;
      const up = y ? pixels[(y - 1) * row + x] : 0;
      const corner = x >= 4 && y ? pixels[(y - 1) * row + x - 4] : 0;
      let add = 0;
      if (filter === 1) add = left;
      if (filter === 2) add = up;
      if (filter === 3) add = (left + up) >> 1;
      if (filter === 4) {
        const p = left + up - corner;
        const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
        add = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      pixels[y * row + x] = raw[y * (row + 1) + 1 + x] + add;
    }
  }
  return { width, height, pixels };
}

export function writePng(p: Picture): Buffer {
  const chunk = (type: string, body: Buffer): Buffer => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, 'latin1');
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(p.width, 0);
  head.writeUInt32BE(p.height, 4);
  head[8] = 8;
  head[9] = 6;
  const row = p.width * 4;
  const raw = Buffer.alloc((row + 1) * p.height);
  for (let y = 0; y < p.height; y++) p.pixels.copy(raw, y * (row + 1) + 1, y * row, (y + 1) * row);
  return Buffer.concat([SIGNATURE, chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export function squarePng(png: Buffer, side: number): Buffer {
  const p = readPng(png);
  if (p.width > side || p.height > side) throw new PackError(`The picture is ${p.width} by ${p.height} and does not fit into ${side} by ${side}.`);
  const pixels = Buffer.alloc(side * side * 4);
  const left = Math.floor((side - p.width) / 2);
  const top = Math.floor((side - p.height) / 2);
  for (let y = 0; y < p.height; y++) p.pixels.copy(pixels, ((y + top) * side + left) * 4, y * p.width * 4, (y + 1) * p.width * 4);
  return writePng({ width: side, height: side, pixels });
}
