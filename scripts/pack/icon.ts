// The program's own picture and name, so the download, the shortcut and the task list show the
// LMEOW cat and "LMEOW Wallet" and not Node's green hexagon.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PackError } from './pe.ts';

// The sizes Windows asks for on the desktop, the taskbar and in lists, small to large.
export const ICON_SIZES = [16, 20, 24, 32, 40, 48, 64, 256];
export const LANG_EN_US = 1033;

// One picture as Windows stores it inside an icon: a 32 bit bitmap with its rows bottom up, then a
// one bit mask. `pixels` holds n rows of n pixels, top row first, each pixel blue, green, red, alpha.
export function iconBitmap(pixels: Buffer, n: number): Buffer {
  if (pixels.length !== n * n * 4) throw new PackError(`A ${n} pixel icon needs ${n * n * 4} bytes and got ${pixels.length}.`);
  const maskRow = Math.ceil(n / 32) * 4;
  const colors = n * n * 4;
  const out = Buffer.alloc(40 + colors + maskRow * n);
  out.writeUInt32LE(40, 0);
  out.writeInt32LE(n, 4);
  out.writeInt32LE(n * 2, 8);
  out.writeUInt16LE(1, 12);
  out.writeUInt16LE(32, 14);
  out.writeUInt32LE(colors + maskRow * n, 20);
  for (let y = 0; y < n; y++) {
    const from = (n - 1 - y) * n * 4;
    pixels.copy(out, 40 + y * n * 4, from, from + n * 4);
    for (let x = 0; x < n; x++) {
      if (pixels[from + x * 4 + 3] === 0) out[40 + colors + y * maskRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return out;
}

// The list Windows reads to pick a picture: one line for each, with the id of the resource that holds it.
export function iconGroup(pictures: { size: number; bytes: number; id: number }[]): Buffer {
  const out = Buffer.alloc(6 + 14 * pictures.length);
  out.writeUInt16LE(1, 2);
  out.writeUInt16LE(pictures.length, 4);
  pictures.forEach((p, i) => {
    const at = 6 + i * 14;
    out[at] = p.size >= 256 ? 0 : p.size;
    out[at + 1] = p.size >= 256 ? 0 : p.size;
    out.writeUInt16LE(1, at + 4);
    out.writeUInt16LE(32, at + 6);
    out.writeUInt32LE(p.bytes, at + 8);
    out.writeUInt16LE(p.id, at + 12);
  });
  return out;
}

// Draws the source picture into a square of each size with Windows' own drawing code, and writes
// icon-<n>.png and the raw pixels icon-<n>.bgra into `dir`. The paths go in as environment variables.
const RENDER = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile($env:LMEOW_ICON_SRC)
foreach ($t in $env:LMEOW_ICON_SIZES.Split(',')) {
  $n = [int]$t
  $bmp = New-Object System.Drawing.Bitmap $n, $n, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $scale = [Math]::Min($n / $src.Width, $n / $src.Height) * 0.96
  $w = $src.Width * $scale
  $h = $src.Height * $scale
  $g.DrawImage($src, [single](($n - $w) / 2), [single](($n - $h) / 2), [single]$w, [single]$h)
  $g.Dispose()
  $bmp.Save((Join-Path $env:LMEOW_ICON_OUT "icon-$n.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $rect = New-Object System.Drawing.Rectangle 0, 0, $n, $n
  $d = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $bytes = New-Object byte[] ($n * $n * 4)
  [System.Runtime.InteropServices.Marshal]::Copy($d.Scan0, $bytes, 0, $bytes.Length)
  $bmp.UnlockBits($d)
  [System.IO.File]::WriteAllBytes((Join-Path $env:LMEOW_ICON_OUT "icon-$n.bgra"), $bytes)
  $bmp.Dispose()
}
$src.Dispose()
'ok'
`;

// The pictures of the icon, small to large. The largest is a PNG, as Windows expects, the rest are bitmaps.
export function renderIcon(source: string, dir: string): { size: number; data: Buffer }[] {
  const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const out = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(RENDER, 'utf16le').toString('base64')], {
    env: { ...process.env, LMEOW_ICON_SRC: source, LMEOW_ICON_OUT: dir, LMEOW_ICON_SIZES: ICON_SIZES.join(',') },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!out.trim().endsWith('ok')) throw new PackError(`Drawing the icon did not finish: ${out.trim()}`);
  return ICON_SIZES.map((size) => ({
    size,
    data: size >= 256 ? readFileSync(join(dir, `icon-${size}.png`)) : iconBitmap(readFileSync(join(dir, `icon-${size}.bgra`)), size),
  }));
}

function pad4(b: Buffer): Buffer {
  const rest = b.length % 4;
  return rest ? Buffer.concat([b, Buffer.alloc(4 - rest)]) : b;
}

// One block of a version resource: its length, the length of its value, whether the value is text,
// its name, the value, then the blocks inside it. Everything starts on a multiple of four bytes.
function block(key: string, text: boolean, value: Buffer, valueLength: number, children: Buffer[]): Buffer {
  const parts = [pad4(Buffer.concat([Buffer.alloc(6), Buffer.from(`${key}\0`, 'utf16le')]))];
  if (value.length) parts.push(children.length ? pad4(value) : value);
  children.forEach((c, i) => parts.push(i < children.length - 1 ? pad4(c) : c));
  const out = Buffer.concat(parts);
  out.writeUInt16LE(out.length, 0);
  out.writeUInt16LE(valueLength, 2);
  out.writeUInt16LE(text ? 1 : 0, 4);
  return out;
}

// The version resource: what Windows shows as the program's name in its properties and in the task list.
export function versionInfo(strings: Record<string, string>, version: [number, number, number, number]): Buffer {
  const fixed = Buffer.alloc(52);
  fixed.writeUInt32LE(0xfeef04bd, 0);
  fixed.writeUInt32LE(0x00010000, 4);
  for (const at of [8, 16]) {
    fixed.writeUInt32LE(((version[0] << 16) | version[1]) >>> 0, at);
    fixed.writeUInt32LE(((version[2] << 16) | version[3]) >>> 0, at + 4);
  }
  fixed.writeUInt32LE(0x3f, 24);
  fixed.writeUInt32LE(0x00040004, 32);
  fixed.writeUInt32LE(1, 36);
  const none = Buffer.alloc(0);
  const table = block(
    '040904B0',
    true,
    none,
    0,
    Object.entries(strings).map(([k, s]) => block(k, true, Buffer.from(`${s}\0`, 'utf16le'), s.length + 1, [])),
  );
  const translation = Buffer.alloc(4);
  translation.writeUInt16LE(0x0409, 0);
  translation.writeUInt16LE(0x04b0, 2);
  return block('VS_VERSION_INFO', false, fixed, 52, [
    block('StringFileInfo', true, none, 0, [table]),
    block('VarFileInfo', true, none, 0, [block('Translation', false, translation, 4, [])]),
  ]);
}
