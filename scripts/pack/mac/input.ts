// The folder that goes to the Mac build machine, and how a reader checks it before it uses it.
// This file imports nothing from src and nothing from node_modules, because neither is on the Mac.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { PackError } from '../pe.ts';
import type { MacArch } from './macho.ts';

export const ARCHS: MacArch[] = ['arm64', 'x64'];
export const BLOB_FILE = 'wallet.blob';
export const ICON_FILE = 'lmeow.icns';
export const PLIST_FILE = 'Info.plist';
export const ENTITLEMENTS_FILE = 'entitlements.plist';
export const MANIFEST_FILE = 'manifest.json';
export const MANIFEST_FORMAT = 'lmeow-mac-input-2';
// GitHub refuses a file over 100 MB in a repository.
export const PART_BYTES = 90_000_000;
export const partName = (arch: MacArch, n: number): string => `program-${arch}.br.${String(n).padStart(2, '0')}`;
// Every name part one ever gives a file in this folder.
export const OWN_FILE = /^(wallet\.blob|lmeow\.icns|icon-1024\.png|Info\.plist|entitlements\.plist|manifest\.json|program-(arm64|x64)\.br\.\d\d)$/;

// The unsigned wallet program for one processor, packed with Brotli and cut into parts.
export interface ProgramInfo {
  size: number;
  sha256: string;
  packedSha256: string;
  parts: string[];
}

export interface Manifest {
  format: string;
  // The Node version that made the blob and that the programs are made from.
  node: string;
  version: string;
  // The SHA-256 of each file in the folder, this list left out.
  files: Record<string, string>;
  programs: Record<MacArch, ProgramInfo>;
  // The SHA-256 of everything the files were made from. For people who compare, never used by the build.
  inputs: Record<string, string>;
}

const digest = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export interface MacInput {
  manifest: Manifest;
  manifestSha256: string;
  blob: Buffer;
  icon: Buffer;
  infoPlist: Buffer;
  entitlements: Buffer;
  // Joins, checks and unpacks the unsigned program for one processor.
  program: (arch: MacArch) => Buffer;
}

// The list names the sum of every other file, and nothing in the folder says that the list is the right
// one. So the check on return gives the sum of the list that a person wrote down after part one.
export function readMacInput(dir: string, manifestSha256?: string): MacInput {
  const text = readFileSync(join(dir, MANIFEST_FILE));
  if (manifestSha256 !== undefined && digest(text) !== manifestSha256) {
    throw new PackError(`${MANIFEST_FILE} has the SHA-256 ${digest(text)}, and the one written down is ${manifestSha256}. This is not the folder part one made.`);
  }
  const m = JSON.parse(text.toString('utf8')) as Manifest;
  if (m.format !== MANIFEST_FORMAT) throw new PackError(`${MANIFEST_FILE} has the format ${String(m.format)}, not ${MANIFEST_FORMAT}.`);
  if (!/^v24\.\d+\.\d+$/.test(m.node)) throw new PackError(`The blob was made by Node ${String(m.node)}. This build knows version 24 only.`);
  const take = (name: string): Buffer => {
    if (!OWN_FILE.test(name)) throw new PackError(`${MANIFEST_FILE} names the file ${JSON.stringify(name)}, which this build does not know.`);
    const b = readFileSync(join(dir, name));
    const got = digest(b);
    if (got !== m.files?.[name]) throw new PackError(`${name} has the SHA-256 ${got} and ${MANIFEST_FILE} names ${String(m.files?.[name])}. The build stops.`);
    return b;
  };
  const program = (arch: MacArch): Buffer => {
    const p = m.programs?.[arch];
    if (!p || !p.parts?.length || p.parts.some((name, i) => name !== partName(arch, i + 1))) throw new PackError(`${MANIFEST_FILE} does not name the parts of the program for ${arch} in order.`);
    const packed = Buffer.concat(p.parts.map(take));
    if (digest(packed) !== p.packedSha256) throw new PackError(`The joined parts of the program for ${arch} have a wrong sum. The build stops.`);
    const b = brotliDecompressSync(packed, { maxOutputLength: p.size });
    if (b.length !== p.size || digest(b) !== p.sha256) throw new PackError(`The program for ${arch} has a wrong sum after unpacking. The build stops.`);
    return b;
  };
  return { manifest: m, manifestSha256: digest(text), blob: take(BLOB_FILE), icon: take(ICON_FILE), infoPlist: take(PLIST_FILE), entitlements: take(ENTITLEMENTS_FILE), program };
}

// pins.env holds one NAME=value a line. No shell ever runs it. Only this function reads it.
export function readPins(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (line === '' || line.startsWith('#')) continue;
    const m = /^([A-Z][A-Z0-9_]*)=([A-Za-z0-9_.+/=-]+)$/.exec(line);
    if (!m) throw new PackError(`This line of the pins file is not a plain NAME=value: ${line}`);
    if (Object.hasOwn(out, m[1])) throw new PackError(`The pins file names ${m[1]} twice.`);
    out[m[1]] = m[2];
  }
  return out;
}

// Refuses a file whose sum differs from the pinned one, and a pin nobody filled in.
export function checkPinned(what: string, bytes: Buffer, pin: string | undefined): void {
  if (!pin || !/^[0-9a-f]{64}$/.test(pin)) throw new PackError(`No SHA-256 is pinned for ${what}. Fill it in in scripts/pack/mac/pins.env.`);
  const got = digest(bytes);
  if (got !== pin) throw new PackError(`${what} has the SHA-256 ${got}, and the pinned one is ${pin}. The build stops.`);
}
