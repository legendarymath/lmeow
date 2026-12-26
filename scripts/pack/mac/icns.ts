// Writes the icon file of the Mac app from the cat picture, with our own code and no tool of a system.
import { PackError } from '../pe.ts';
import { readPng, squarePng, writePng } from '../png.ts';
import type { Picture } from '../png.ts';

// The kinds that hold a PNG, with the side of the picture in pixels. The two smallest pictures of an
// icon, 16 and 32 pixels for old screens, need another format. macOS draws those from the larger ones.
export const ICNS_KINDS: [string, number][] = [
  ['ic11', 32],
  ['ic12', 64],
  ['ic07', 128],
  ['ic13', 256],
  ['ic08', 256],
  ['ic14', 512],
  ['ic09', 512],
  ['ic10', 1024],
];

// Makes a square picture smaller. Each new pixel is the mean of the pixels it covers. Clear pixels
// count for the alpha and not for the color, so the edge of the cat gets no dark line.
export function shrink(p: Picture, side: number): Picture {
  const k = p.width / side;
  if (p.width !== p.height || !Number.isInteger(k)) throw new PackError(`A picture of ${p.width} by ${p.height} cannot be made ${side} wide in even steps.`);
  const pixels = Buffer.alloc(side * side * 4);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const sum = [0, 0, 0];
      let alpha = 0;
      for (let v = y * k; v < (y + 1) * k; v++) {
        for (let u = x * k; u < (x + 1) * k; u++) {
          const q = (v * p.width + u) * 4;
          const a = p.pixels[q + 3];
          alpha += a;
          for (let i = 0; i < 3; i++) sum[i] += p.pixels[q + i] * a;
        }
      }
      const to = (y * side + x) * 4;
      if (alpha) for (let i = 0; i < 3; i++) pixels[to + i] = Math.round(sum[i] / alpha);
      pixels[to + 3] = Math.round(alpha / (k * k));
    }
  }
  return { width: side, height: side, pixels };
}

export function makeIcns(png: Buffer): Buffer {
  const square = readPng(squarePng(png, 1024));
  const made = new Map<number, Buffer>();
  const items = ICNS_KINDS.map(([kind, side]) => {
    const picture = made.get(side) ?? writePng(shrink(square, side));
    made.set(side, picture);
    const head = Buffer.alloc(8);
    head.write(kind, 0, 'latin1');
    head.writeUInt32BE(8 + picture.length, 4);
    return Buffer.concat([head, picture]);
  });
  const body = Buffer.concat(items);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'latin1');
  head.writeUInt32BE(8 + body.length, 4);
  return Buffer.concat([head, body]);
}
