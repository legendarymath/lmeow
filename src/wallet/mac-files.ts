import { chmodSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { isAbsolute, posix } from 'node:path';
import { InputError } from './amount.ts';

// The wallet's folder and files on macOS. The folder itself is named by dataHome in desktop.ts:
// ~/Library/Application Support/LMEOW. The files in it have the same names and the same format as
// on Windows, so a wallet file can be copied from one system to the other.

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

// The app bundle a program file lies in, such as /Applications/LMEOW Wallet.app, or null.
export function bundleOf(execPath: string): string | null {
  const m = /^(\/.*?\.app)\/Contents\/MacOS\/[^/]+$/i.exec(execPath);
  return m ? m[1] : null;
}

// The usual Mac disk treats upper and lower case, and the two ways to write an accent, as the same name.
function sameNames(path: string): string {
  return posix.normalize(path).normalize('NFC').toLowerCase();
}

// Writing into the bundle breaks its signature, and then the Mac refuses to start it.
export function checkOutsideBundle(platform: string, execPath: string, path: string): void {
  if (platform !== 'darwin') return;
  const bundle = bundleOf(execPath);
  if (!bundle) return;
  const b = sameNames(bundle);
  const p = sameNames(path);
  if (p === b || p.startsWith(`${b}/`)) {
    throw new InputError(`The wallet cannot keep its files inside its own app at ${bundle}. Name another folder.`);
  }
}

export interface Found {
  path: string;
  kind: 'dir' | 'file' | 'other';
  mode: number;
  uid: number;
}

// What has to change so that only this person can read the folder and the files in it. `home` is the
// folder, `inside` is what lies directly in it. Links are left alone, because they lead elsewhere.
export function modePlan(home: Found, inside: Found[], uid: number | undefined): { path: string; mode: number }[] {
  if (home.kind !== 'dir') throw new InputError(`The wallet's folder ${home.path} is not a plain folder. Move it away and start the wallet again.`);
  if (uid !== undefined && home.uid !== uid) {
    throw new InputError(`The wallet's folder ${home.path} belongs to another user of this Mac, so the wallet does not use it.`);
  }
  const out: { path: string; mode: number }[] = [];
  for (const f of [home, ...inside]) {
    if (f.kind === 'other' || (uid !== undefined && f.uid !== uid)) continue;
    const mode = f.kind === 'dir' ? DIR_MODE : FILE_MODE;
    if ((f.mode & 0o777) !== mode) out.push({ path: f.path, mode });
  }
  return out;
}

function found(path: string, s: Stats): Found {
  return { path, kind: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other', mode: s.mode, uid: s.uid };
}

// Makes the folder when it is missing and closes it to others. Throws when it is not a full path, not a plain folder,
// or the folder of another user.
export function privateFolder(dir: string, uid: number | undefined = process.getuid?.()): void {
  if (!isAbsolute(dir)) throw new InputError('The wallet has no folder for this file.');
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  for (const c of modePlan(found(dir, lstatSync(dir)), [], uid)) chmodSync(c.path, c.mode);
}

// Runs at every start. A folder that was copied from another disk or made by hand may be open to others.
export function makePrivate(platform: string, home: string, uid: number | undefined = process.getuid?.()): void {
  if (platform !== 'darwin') return;
  const inside: Found[] = [];
  for (const name of readdirSync(home)) {
    const path = posix.join(home, name);
    try {
      inside.push(found(path, lstatSync(path)));
    } catch (e) {
      // A temporary file of another wallet program may be gone by now.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  for (const c of modePlan(found(home, lstatSync(home)), inside, uid)) chmodSync(c.path, c.mode);
}
