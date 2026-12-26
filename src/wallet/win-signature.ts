import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { win32 } from 'node:path';

// The page file holds the key of the session, so the browser that gets it has to be the real one. Windows' own
// PowerShell checks the signature of the program file first. There are three answers.
// proven: the signature is valid and the signer is the maker of this browser.
// refused: Windows looked at the file and it is not that. The next browser is tried.
// unknown: Windows gave no answer, for example because PowerShell is missing or too slow. A browser in a folder that
// only an administrator can write is then used as before, so a slow computer keeps its window (appwindow.ts).
// What this does not stop: a program that already runs in the same account. It can swap the file after the check, or put
// its own library beside a real browser file in the person's own folder, because only the program file is checked.
// An old but real browser also passes, and so does another real program of the same maker under the browser's name.

export type Verdict = 'proven' | 'refused' | 'unknown';

// How long one check may take.
export const CHECK_LIMIT_MS = 8000;
// The real program files have about 5 MB. A file far over that is not one of them. It is refused before Windows reads
// it, so that nobody can make a file so large that the time runs out.
export const MAX_BROWSER_BYTES = 30_000_000;
export const FILE_ENV = 'LMEOW_BROWSER_FILE';

// The name of the signer, as the common name and the organization of the certificate say it. Windows' own parts are
// signed by Microsoft Windows, so none of them passes for Edge.
export const MAKERS: Record<string, string> = {
  'msedge.exe': 'Microsoft Corporation',
  'chrome.exe': 'Google LLC',
  'brave.exe': 'Brave Software, Inc.',
};

// First it tries the tool on PowerShell's own program, which Windows signed, and says ready when that is valid. What goes wrong before that is about this computer, and what goes wrong
// after it is about the file. The second line holds the status and the name of the signer. The name goes out as
// numbers, one for each character, because whoever signs a file chooses that text. So no text of a file is ever read
// as an answer. The path comes in as an environment variable and is never part of the command.
export const CHECK_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "if([int](Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath ($PSHOME+'\\powershell.exe')).Status -ne 0){exit 1}",
  "'ready'",
  `try{$s=Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $env:${FILE_ENV};'signer '+[int]$s.Status+' '+([int[]][char[]][string]$s.SignerCertificate.Subject -join ',')}catch{'refused'}`,
].join(';');

export const CHECK_ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', CHECK_SCRIPT];

function windowsDir(env: Record<string, string | undefined>): string {
  const root = env.SystemRoot;
  return root && win32.isAbsolute(root) ? root : 'C:\\Windows';
}

// Windows' own PowerShell by its full path, so no other program of that name is ever run.
export function checkProgram(env: Record<string, string | undefined>): string {
  return win32.join(windowsDir(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// PowerShell gets nothing else of this computer's settings. With the usual ones it would look for its tools in the
// person's own documents first.
export function checkEnv(env: Record<string, string | undefined>, file: string): Record<string, string> {
  const root = windowsDir(env);
  return {
    SystemRoot: root,
    windir: root,
    SystemDrive: win32.parse(root).root.slice(0, 2),
    PSModulePath: win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
    [FILE_ENV]: file,
  };
}

export interface CheckResult {
  stdout: string;
  // The time was over before the tool ended.
  late: boolean;
}

export type Check = (cmd: string, args: string[], env: Record<string, string>, limitMs: number) => CheckResult;

// The wallet waits for the answer and does nothing else meanwhile.
export const runCheck: Check = (cmd, args, env, limitMs) => {
  const r = spawnSync(cmd, args, { env, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'latin1', timeout: limitMs, killSignal: 'SIGKILL', windowsHide: true });
  return { stdout: r.stdout ?? '', late: (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' };
};

// The common name and the organization in the text Windows gives for a signer. A value with a comma or another special
// character stands in quotes there. Each of the two has to be there exactly once.
export function signerOf(subject: string): { cn: string; o: string } | null {
  const parts: string[] = [];
  let part = '';
  let quoted = false;
  for (const c of subject) {
    if (c === '"') quoted = !quoted;
    if (c === ',' && !quoted) {
      parts.push(part);
      part = '';
    } else part += c;
  }
  if (quoted) return null;
  parts.push(part);
  const one = (key: string): string | null => {
    const found = parts.map((p) => p.trim()).filter((p) => p.startsWith(`${key}=`));
    if (found.length !== 1) return null;
    const v = found[0].slice(key.length + 1);
    return /^".*"$/s.test(v) ? v.slice(1, -1).replaceAll('""', '"') : v;
  };
  const cn = one('CN');
  const o = one('O');
  return cn !== null && o !== null ? { cn, o } : null;
}

// Reads what the tool printed.
export function verdictOf(r: CheckResult, maker: string): Verdict {
  const lines = r.stdout.split(/\r?\n/);
  // Without this line the tool never got to the file.
  if (lines[0] !== 'ready' || lines.length < 2) return 'unknown';
  const m = /^signer (\d+) ([\d,]*)$/.exec(lines[1]);
  // The line counts only when its end came too.
  if (m && lines.length > 2) {
    const signer = signerOf(m[2].split(',').map((n) => String.fromCharCode(Number(n))).join(''));
    // 0 is Valid.
    return m[1] === '0' && signer?.cn === maker && signer.o === maker ? 'proven' : 'refused';
  }
  if (r.late && lines[1] !== 'refused') return 'unknown';
  // The tool was ready and then failed on this file.
  return 'refused';
}

export type Look = (file: string) => { size: number; time: number } | null;

const look: Look = (file) => {
  try {
    const s = statSync(file);
    return s.isFile() ? { size: s.size, time: s.mtimeMs } : null;
  } catch {
    return null;
  }
};

export interface BrowserProof {
  check(file: string, env: Record<string, string | undefined>): Verdict;
}

// Yes and no answer are remembered for this run of the wallet, for as long as the file stays the same. So the wait
// comes once. A no is not remembered, because the person may install the real browser.
export function browserProof(run: Check = runCheck, lookAt: Look = look): BrowserProof {
  const known = new Map<string, Verdict>();
  return {
    check: (file, env) => {
      const maker = MAKERS[win32.basename(file)];
      const f = lookAt(file);
      if (!maker || !win32.isAbsolute(file) || !f || f.size > MAX_BROWSER_BYTES) return 'refused';
      const key = `${file}|${f.size}|${f.time}`;
      const before = known.get(key);
      if (before) return before;
      let verdict: Verdict = 'unknown';
      try {
        verdict = verdictOf(run(checkProgram(env), CHECK_ARGS, checkEnv(env, file), CHECK_LIMIT_MS), maker);
      } catch {
        // The tool did not start.
      }
      if (verdict !== 'refused') known.set(key, verdict);
      return verdict;
    },
  };
}
