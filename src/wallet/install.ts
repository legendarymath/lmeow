import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { win32 } from 'node:path';

// The first start of the downloaded program on Windows puts the wallet where programs live:
// a copy of itself in the person's own Programs folder, and a shortcut named LMEOW Wallet on the
// desktop and in the Start menu. No administrator rights are needed and nothing else is touched.
// A newer download that is started later replaces the copy and leaves the shortcuts alone.

export const APP_NAME = 'LMEOW Wallet';
export const APP_EXE = 'LMEOW Wallet.exe';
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

// Copies the running program into the install folder. Returns null when there is nowhere to put it.
// The bytes are written as a new file, so the copy does not carry the mark Windows puts on downloads.
// A copy that is running cannot be replaced. Then the old one stays and nothing is lost.
export function copySelf(self: string, env: Record<string, string | undefined>): CopyResult | null {
  const dir = installDir(env);
  if (!dir) return null;
  const exe = win32.join(dir, APP_EXE);
  if (samePath(self, exe)) return { exe, copied: false, first: false };
  const mine = statSync(self);
  const first = !existsSync(exe);
  if (!first) {
    const theirs = statSync(exe);
    if (theirs.size === mine.size && Math.abs(theirs.mtimeMs - mine.mtimeMs) < 2000) return { exe, copied: false, first: false };
  }
  mkdirSync(dir, { recursive: true });
  const part = `${exe}.new`;
  try {
    writeFileSync(part, readFileSync(self));
    utimesSync(part, mine.atime, mine.mtime);
    renameSync(part, exe);
  } catch {
    rmSync(part, { force: true });
    return { exe, copied: false, first: false };
  }
  return { exe, copied: true, first };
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

// The whole first start. Never throws: a wallet that cannot install itself still works from where it is.
export async function installSelf(self: string, platform: string, env: Record<string, string | undefined>): Promise<{ exe: string; copied: boolean; shortcuts: boolean } | null> {
  if (platform !== 'win32') return null;
  try {
    const c = copySelf(self, env);
    if (!c) return null;
    const shortcuts = c.copied && c.first ? await makeShortcuts(c.exe, env) : false;
    return { exe: c.exe, copied: c.copied, shortcuts };
  } catch {
    return null;
  }
}
