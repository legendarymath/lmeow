// A recording pass through between the host and a checker program.
// node src/checker/record.ts <outdir> <program> [args...]
// Every byte the host sends goes to <outdir>/requests.bin before the program
// gets it, and every byte the program answers goes to <outdir>/expected.bin
// before the host gets it. The files are written as the bytes pass, so they
// are complete even when the host kills this process. Nothing is changed.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const [outArg, ...command] = process.argv.slice(2);
if (!outArg || command.length === 0) {
  process.stderr.write('usage: node src/checker/record.ts <outdir> <program> [args...]\n');
  process.exit(2);
}
// A second start of the program (the host restarted it) records into its own folder.
let out = outArg;
for (let n = 2; existsSync(join(out, 'requests.bin')); n++) out = `${outArg}_${n}`;
mkdirSync(out, { recursive: true });
const req = openSync(join(out, 'requests.bin'), 'w');
const exp = openSync(join(out, 'expected.bin'), 'w');

const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
process.stdin.on('data', (chunk: Buffer) => {
  writeSync(req, chunk);
  child.stdin!.write(chunk);
});
process.stdin.on('end', () => child.stdin!.end());
process.stdin.on('error', () => child.stdin!.end());
child.stdin!.on('error', () => process.exit(1));
child.stdout!.on('data', (chunk: Buffer) => {
  writeSync(exp, chunk);
  process.stdout.write(chunk);
});
child.on('exit', (code) => process.exit(code ?? 1));
