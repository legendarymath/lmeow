import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, closeSync, fsyncSync, futimesSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { exeBuild } from './exe-build.ts';
import { registerLinks } from './protocol.ts';
import type { LinkResult, Runner } from './protocol.ts';
import { isBuild } from './update.ts';

// The first start of the downloaded program on Windows puts the wallet where programs live:
// a copy of itself in the person's own Programs folder, and a shortcut named LMEOW Wallet on the
// desktop and in the Start menu. No administrator rights are needed and nothing else is touched.
// A newer download that is started later replaces the copy and leaves the shortcuts alone.
//
// The computer may go off at any moment, so the steps have an order. After each one the installed name leads to
// the old program whole, or to the new one whole, marked read only and with its number in build.json.
// 1. The new program is written beside the old one as "LMEOW Wallet.exe.new". It gets the time of the download and is
//    made read only from its first byte, so the mark comes along with the rename. All of it is flushed to the disk.
//    Cut here: the old program is untouched. The next start writes the new file again.
// 2. build.json is written anew under another name, flushed and renamed. It then names both programs, the new one and
//    the installed one, each by its size and time. A number counts only for the file it names.
//    Cut here: the old program still has its number, and the new one has its own before it is there.
// 3. The read only mark is taken off the old program, because Windows replaces no file that has it.
//    Cut here: the old program is whole and has its number, and only its mark is missing. The next start of the
//    installed wallet or of a download puts it back or finishes the change. This is the one gap, and it lasts from
//    this step to the next one.
// 4. The new program is renamed over the old one, which is one step for the file system.
//    Cut here: the new program is in place with its mark and its number. Nothing is left to do.
// When step 4 is refused because the old program runs, the old one gets its mark back.

export const APP_NAME = 'LMEOW Wallet';
export const APP_EXE = 'LMEOW Wallet.exe';
export const BUILD_FILE = 'build.json';
// How often a copy that Windows would not replace is tried again while the wallet runs.
export const INSTALL_RETRY_MS = 2000;
// How many tries may fail for another reason than a program that is in use. After that this start gives up.
export const INSTALL_MAX_FAILED = 5;
// The real build.json has far less.
const NOTE_MAX_BYTES = 64 * 1024;
// The first wallets replace the installed copy with themselves whenever they are started from the download folder,
// also when the copy is newer. They cannot replace a file that is marked read only.
const READ_ONLY = 0o444;
export const INSTALL_ENV = 'LMEOW_WALLET_INSTALL_DIR';
export const SHORTCUT_ENV = 'LMEOW_WALLET_SHORTCUT_DIR';

// %LOCALAPPDATA%\Programs\LMEOW Wallet, where programs for one person go. The variable above names another folder.
export function installDir(env: Record<string, string | undefined>): string | null {
  const set = env[INSTALL_ENV];
  if (set) return win32.isAbsolute(set) ? set : null;
  const local = env.LOCALAPPDATA;
  if (!local || !win32.isAbsolute(local)) return null;
  return win32.join(local, 'Programs', APP_NAME);
}

function samePath(a: string, b: string): boolean {
  return win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();
}

export interface CopyResult {
  exe: string;
  // The copy was written now.
  copied: boolean;
  // There was no copy before, so this is the first start on this computer.
  first: boolean;
}

// One program and its number.
interface Note {
  build: number;
  size: number;
  time: number;
}

interface Prepared {
  exe: string;
  // The new program, written whole beside the installed one. null when the installed one stays.
  part: string | null;
  first: boolean;
  // The number of the new program, and the size and time of its file.
  build?: number;
  size?: number;
  time?: number;
  // A newer wallet than this one already waits to be installed.
  waiting?: boolean;
  // How many tries failed although the installed program was not in use.
  failed?: number;
}

// What build.json says about the installed program. A number counts only while the size and time are still those
// of the installed file, so a copy that an older wallet put there has no number. The file names the newest program
// and, under was, the one that was installed when it was written.
function noteOf(exe: string): Note | null {
  try {
    const file = win32.join(win32.dirname(exe), BUILD_FILE);
    const f = statSync(file);
    if (!f.isFile() || f.size > NOTE_MAX_BYTES) return null;
    const v = JSON.parse(readFileSync(file, 'utf8'));
    const s = statSync(exe);
    const n = [v, v.was].find((x) => x && isBuild(x.build) && x.size === s.size && x.time === Math.round(s.mtimeMs));
    return n ? { build: n.build, size: n.size, time: n.time } : null;
  } catch {
    return null;
  }
}

// Notes the number of a file that is or will be the installed program, and keeps the note of the one that is there.
function noteBuild(exe: string, file: string, build: number): void {
  const s = statSync(file);
  const note = { build, size: s.size, time: Math.round(s.mtimeMs), was: noteOf(exe) ?? undefined };
  const target = win32.join(win32.dirname(exe), BUILD_FILE);
  writeFileSync(`${target}.new`, JSON.stringify(note), { flush: true });
  renameSync(`${target}.new`, target);
}

// The number of the installed program. When build.json is lost or is about another file, the program itself says it.
function installedBuild(exe: string): number {
  return noteOf(exe)?.build ?? exeBuild(exe) ?? 0;
}

// Puts back what a start that was cut off left out. same: the installed program is this very build.
// The earlier builds read only build.json. So a lost number is written there again, and they stay away as well.
function mend(exe: string, same: boolean, build?: number): void {
  if (build === undefined) return;
  try {
    const number = same ? build : exeBuild(exe);
    if (number && !noteOf(exe)) noteBuild(exe, exe, number);
    if (noteOf(exe)) chmodSync(exe, READ_ONLY);
  } catch {
    // The copy works without them.
  }
}

function prepare(self: string, env: Record<string, string | undefined>, build?: number): Prepared | null {
  const dir = installDir(env);
  if (!dir) return null;
  const exe = win32.join(dir, APP_EXE);
  if (samePath(self, exe)) {
    mend(exe, true, build);
    return { exe, part: null, first: false };
  }
  const mine = statSync(self);
  const part = `${exe}.new`;
  const theirs = statSync(exe, { throwIfNoEntry: false });
  if (theirs) {
    if (theirs.size === mine.size && Math.abs(theirs.mtimeMs - mine.mtimeMs) < 2000) {
      mend(exe, true, build);
      return { exe, part: null, first: false };
    }
    // An old download that is opened again never replaces a newer wallet. One without a number is older than all others.
    if (installedBuild(exe) > (build ?? 0)) {
      mend(exe, false, build);
      return { exe, part: null, first: false };
    }
    // A newer one waits until the installed program ends. It says its number itself. With nothing installed there is
    // nothing to wait for, so the file is then only what a cut off start left.
    if ((exeBuild(part) ?? 0) > (build ?? 0)) return { exe, part: null, first: false, waiting: true };
  }
  mkdirSync(dir, { recursive: true });
  let written = false;
  try {
    const bytes = readFileSync(self);
    // One that a cut off start left may be read only, and no file is written over that.
    rmSync(part, { force: true });
    const fd = openSync(part, 'wx', build === undefined ? 0o666 : READ_ONLY);
    written = true;
    try {
      writeFileSync(fd, bytes);
      futimesSync(fd, mine.atime, mine.mtime);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (statSync(part).size !== bytes.length) throw new Error('short write');
    if (build !== undefined) noteBuild(exe, part, build);
    const s = statSync(part);
    return { exe, part, first: !theirs, build, size: s.size, time: s.mtimeMs };
  } catch (e) {
    try {
      if (written) rmSync(part, { force: true });
    } catch {
      // The next start removes it. What went wrong first is what counts.
    }
    throw e;
  }
}

// The waiting file is still the one this program wrote. Another start may have put its own there, whole or half written.
function waits(p: Prepared): boolean {
  try {
    const s = statSync(p.part!);
    return s.size === p.size && s.mtimeMs === p.time;
  } catch {
    return false;
  }
}

// Takes the waiting file away, but never the one of another start. Never throws.
function dropPart(p: Prepared): void {
  try {
    if (waits(p)) rmSync(p.part!, { force: true });
  } catch {
    // The next start removes it.
  }
}

// Windows gives the same error for a program that runs, for a folder and for a file it will never let go. Only a file
// that is in use cannot be opened for writing because it is busy. Nothing is written here.
function inUse(exe: string): boolean {
  try {
    closeSync(openSync(exe, 'r+'));
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EBUSY';
  }
}

// Puts the new file in the old one's place in one step, so there is a whole program under that name at every moment.
// Windows refuses while the old one runs. Then nothing changes and the answer is false.
// Since the new file was written, another start may have installed a newer wallet. Then the waiting file goes away.
// Never throws. Every error means that nothing was swapped.
function swap(p: Prepared): boolean {
  let marked = false;
  try {
    if (!waits(p)) return false;
    if (installedBuild(p.exe) > (p.build ?? 0)) {
      dropPart(p);
      p.failed = (p.failed ?? 0) + 1;
      return false;
    }
    const there = statSync(p.exe, { throwIfNoEntry: false });
    marked = there !== undefined && there.isFile() && (there.mode & 0o200) === 0;
    if (marked) chmodSync(p.exe, 0o666);
    renameSync(p.part!, p.exe);
    return true;
  } catch {
    if (!inUse(p.exe)) p.failed = (p.failed ?? 0) + 1;
    try {
      if (marked || noteOf(p.exe)) chmodSync(p.exe, READ_ONLY);
    } catch {
      // The copy works without the mark.
    }
    return false;
  }
}

// Copies the running program into the install folder. Returns null when there is nowhere to put it.
// The bytes are written as a new file, so the copy does not carry the mark Windows puts on downloads.
// A copy that is running cannot be replaced. Then the old one stays and nothing is lost.
export function copySelf(self: string, env: Record<string, string | undefined>, build?: number): CopyResult | null {
  const p = prepare(self, env, build);
  if (!p) return null;
  const copied = p.part !== null && swap(p);
  if (p.part && !copied) dropPart(p);
  return { exe: p.exe, copied, first: copied && p.first };
}

// One line, read by Windows PowerShell from its input. The paths go in as environment variables,
// so no command text is built from them. With no folder named it uses the desktop and the Start menu.
export const SHORTCUT_SCRIPT =
  [
    "$ErrorActionPreference='Stop'",
    '$w=New-Object -ComObject WScript.Shell',
    '$t=$env:LMEOW_SC_TARGET',
    "$dirs=if($env:LMEOW_SC_DIR){@($env:LMEOW_SC_DIR)}else{@([Environment]::GetFolderPath('DesktopDirectory'),[Environment]::GetFolderPath('Programs'))}",
    "foreach($d in $dirs){if($d -and (Test-Path -LiteralPath $d)){$s=$w.CreateShortcut((Join-Path $d 'LMEOW Wallet.lnk'));$s.TargetPath=$t;$s.WorkingDirectory=(Split-Path -Parent $t);$s.IconLocation=$t+',0';$s.Description='LMEOW Wallet';$s.Save()}}",
    "'ok'",
  ].join(';') + '\n';

export function shortcutCommand(env: Record<string, string | undefined>): [string, string[]] {
  return [win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', '-']];
}

// Makes the shortcuts in the background. If it fails, the wallet still runs and only the shortcut is missing.
export function makeShortcuts(exe: string, env: Record<string, string | undefined>): Promise<boolean> {
  return new Promise((done) => {
    const [cmd, args] = shortcutCommand(env);
    const extra: Record<string, string> = { LMEOW_SC_TARGET: exe };
    if (env[SHORTCUT_ENV]) extra.LMEOW_SC_DIR = env[SHORTCUT_ENV]!;
    let out = '';
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      done(false);
      return;
    }
    const timer = setTimeout(() => child.kill(), 30_000);
    timer.unref();
    child.on('error', () => done(false));
    child.stdout!.on('data', (c) => (out += c));
    child.on('close', () => {
      clearTimeout(timer);
      done(out.trim().endsWith('ok'));
    });
    child.stdin!.on('error', () => {});
    child.stdin!.end(SHORTCUT_SCRIPT);
  });
}

// No start can write one of its files over a folder, so no install would ever work again. Only the person can remove it.
function folderAt(dir: string): string | undefined {
  return [BUILD_FILE, `${BUILD_FILE}.new`, `${APP_EXE}.new`].find((name) => {
    try {
      return statSync(win32.join(dir, name)).isDirectory();
    } catch {
      return false;
    }
  });
}

function folderInTheWay(dir: string, name: string): string {
  return `The new LMEOW Wallet works, but it could not be put in its usual place. A folder named ${name} is in the way. Delete that folder, then open the new file again. The folder is in ${dir}.`;
}

// Links that begin with lmeow: start the installed program, never the downloaded file. A test install into a folder
// of its own leaves the links of this computer alone, unless the caller brings its own runner.
async function links(exe: string, platform: string, env: Record<string, string | undefined>, run?: Runner): Promise<{ links?: LinkResult }> {
  if (env[INSTALL_ENV] && !run) return {};
  return { links: await registerLinks(exe, platform, env, run) };
}

// The whole first start. Never throws: a wallet that cannot install itself still works from where it is.
// When the installed program is in use, the new file waits beside it and takes its place as soon as Windows allows it.
// The published wallet can delete the waiting file. Then nothing was installed, and copied is false.
// It is also false when Windows refuses again and again although the installed program is not in use.
export async function installSelf(self: string, platform: string, env: Record<string, string | undefined>, o: { build?: number; retryMs?: number; tell?: (text: string) => void; run?: Runner } = {}): Promise<{ exe: string; copied: boolean; shortcuts: boolean; links?: LinkResult } | null> {
  if (platform !== 'win32') return null;
  try {
    const p = prepare(self, env, o.build);
    if (!p) return null;
    // The newer wallet that waits makes the links itself once it is in place.
    if (p.waiting) return { exe: p.exe, copied: false, shortcuts: false };
    if (!p.part) return { exe: p.exe, copied: false, shortcuts: false, ...(await links(p.exe, platform, env, o.run)) };
    let copied = swap(p);
    if (!copied) {
      // The wallet may end before the file is free. It tries once more then and leaves no file behind.
      const last = () => {
        if (!swap(p)) dropPart(p);
      };
      process.on('exit', last);
      do {
        await new Promise<void>((r) => setTimeout(r, o.retryMs ?? INSTALL_RETRY_MS).unref());
        copied = swap(p);
      } while (!copied && waits(p) && (p.failed ?? 0) < INSTALL_MAX_FAILED);
      if (!copied) dropPart(p);
      process.off('exit', last);
    }
    // The links come first, because making the shortcuts can take half a minute.
    const linked = copied ? await links(p.exe, platform, env, o.run) : {};
    const shortcuts = copied && p.first ? await makeShortcuts(p.exe, env) : false;
    return { exe: p.exe, copied, shortcuts, ...linked };
  } catch {
    const dir = installDir(env);
    const name = dir ? folderAt(dir) : undefined;
    if (dir && name) o.tell?.(folderInTheWay(dir, name));
    return null;
  }
}
