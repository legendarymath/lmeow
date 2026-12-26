import { rmSync, writeFileSync } from 'node:fs';
import { dirname, posix } from 'node:path';
import { FILE_MODE, privateFolder } from './mac-files.ts';

// How a Mac tells the person one thing when no wallet page can say it. A notice holds no key.

export const OSASCRIPT = '/usr/bin/osascript';

// A message box of macOS itself. The text is an argument of the script and never a part of it. The name of the
// wallet stands before it, so a text that begins with a dash is not read as an option.
// The first lines bring the box to the front. When macOS refuses that, the box still comes.
const SCRIPT = [
  'on run argv',
  'try',
  'tell me to activate',
  'end try',
  'display alert (item 1 of argv) message (item 2 of argv)',
  'end run',
];

export function alertArgs(message: string): string[] {
  return [...SCRIPT.flatMap((line) => ['-e', line]), 'LMEOW Wallet', message];
}

// Comes when the check of the browser (mac-codesign.ts) takes longer than a moment. Its button only takes it away.
export const CHECKING = 'LMEOW Wallet is checking that the browser on this Mac is the real one. On some Macs this takes a minute or two. The wallet opens by itself when the check is done.';

// What a failed start says. The text of an error can hold a path or other words from outside, so only its short code
// is shown. The whole text goes to the error output.
export const NOT_STARTED = 'LMEOW Wallet could not start. Restart the Mac, then open LMEOW Wallet again.';

export function failureText(e: unknown): string {
  const code = e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
  return typeof code === 'string' && /^E[A-Z0-9_]{1,40}$/.test(code) ? `${NOT_STARTED} The error code is ${code}.` : NOT_STARTED;
}

// Where a notice goes before the wallet knows its data folder. TMPDIR is the person's own temp folder on a Mac.
// Without a usable one there is no folder, and the notice comes as a message box.
// A name that begins with a dash is not absolute either.
export function earlyNoticeHome(env: Record<string, string | undefined>): string {
  const temp = env.TMPDIR;
  return temp && posix.isAbsolute(temp) ? posix.join(temp, 'lmeow-wallet') : '';
}

// Writes the page of a notice as a new file in a folder that only this person can open. A link or a file that someone
// put there before is taken away and never written through. Throws when there is no such folder.
export function writeNotice(file: string, page: string, uid?: number): void {
  privateFolder(dirname(file), uid);
  rmSync(file, { force: true });
  writeFileSync(file, page, { mode: FILE_MODE, flag: 'wx' });
}
