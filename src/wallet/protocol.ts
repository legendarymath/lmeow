import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { APP_EXE } from './install.ts';

// Windows starts the installed wallet when a page opens a link that begins with lmeow:. The link is then the one
// argument of the program. The entry is made for this person only, so no administrator rights are needed.
export const LINK_KEY = 'HKCU\\Software\\Classes\\lmeow';
const REG_TIMEOUT_MS = 10_000;

// Runs one program with its arguments and fails when the program does.
export type Runner = (file: string, args: string[]) => Promise<void>;

export interface LinkResult {
  registered: boolean;
  // Why the link type was not registered.
  why?: string;
}

const runFile: Runner = (file, args) =>
  new Promise((done, fail) => {
    execFile(file, args, { windowsHide: true, timeout: REG_TIMEOUT_MS }, (e) => (e ? fail(e) : done()));
  });

// Windows' own reg.exe by its full path, so no other program of that name is ever run.
export function regProgram(env: Record<string, string | undefined>): string {
  const root = env.SystemRoot;
  return win32.join(root && win32.isAbsolute(root) ? root : 'C:\\Windows', 'System32', 'reg.exe');
}

// The path goes into a command that Windows reads later. A quote would end the path early, and Windows
// puts other text in the place of a percent sign and what follows it. Returns null when the path is fine.
function refusal(exe: string): string | null {
  // A path like \folder\file names no drive, so it is not a full path either.
  if (!win32.isAbsolute(exe) || win32.parse(exe).root.length < 3) return 'The path of the program is not a full path.';
  if (/["%\p{Cc}\u2028\u2029]/u.test(exe)) return 'The path of the program holds a character that is not allowed in a link command.';
  if (win32.basename(exe) !== APP_EXE) return `The program is not named ${APP_EXE}.`;
  return null;
}

// The arguments of the three calls, in their order. /f writes over what is there, so it can run again and again.
export function linkCalls(exe: string): string[][] {
  return [
    ['add', LINK_KEY, '/ve', '/t', 'REG_SZ', '/d', 'URL:LMEOW Wallet', '/f'],
    ['add', LINK_KEY, '/v', 'URL Protocol', '/t', 'REG_SZ', '/d', '', '/f'],
    ['add', `${LINK_KEY}\\shell\\open\\command`, '/ve', '/t', 'REG_SZ', '/d', `"${exe}" "%1"`, '/f'],
  ];
}

// Registers the link type for the installed program. Never throws: the wallet works without it.
export async function registerLinks(exe: string, platform: string, env: Record<string, string | undefined>, run: Runner = runFile): Promise<LinkResult> {
  if (platform !== 'win32') return { registered: false, why: 'The link type is registered on Windows only.' };
  const why = refusal(exe);
  if (why) return { registered: false, why };
  try {
    for (const args of linkCalls(exe)) await run(regProgram(env), args);
    return { registered: true };
  } catch {
    return { registered: false, why: 'Windows did not take the link type.' };
  }
}
