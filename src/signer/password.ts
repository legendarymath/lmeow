import { stdin, stderr } from 'node:process';

let pipedLines: string[] | null = null;
let pipedDone: Promise<void> | null = null;

// Without a terminal (scripts, tests) the passwords come one per line on stdin.
async function readPipedLine(): Promise<string> {
  if (!pipedDone) {
    pipedDone = (async () => {
      const chunks: Buffer[] = [];
      for await (const c of stdin) chunks.push(c as Buffer);
      pipedLines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
    })();
  }
  await pipedDone;
  const line = pipedLines!.shift();
  if (line === undefined || (line === '' && pipedLines!.length === 0)) throw new Error('no password given on stdin');
  return line;
}

function readHiddenLine(): Promise<string> {
  return new Promise((resolve, reject) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      stderr.write('\n');
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') return done(new Error('cancelled'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

export async function askPassword(prompt: string): Promise<string> {
  stderr.write(prompt);
  if (!stdin.isTTY) {
    const line = await readPipedLine();
    stderr.write('\n');
    return line;
  }
  return readHiddenLine();
}

export const MIN_PASSWORD_LENGTH = 12;

export async function askNewPassword(): Promise<string> {
  const first = await askPassword(`New password (at least ${MIN_PASSWORD_LENGTH} characters): `);
  if (first.length < MIN_PASSWORD_LENGTH) throw new Error(`password is shorter than ${MIN_PASSWORD_LENGTH} characters`);
  const second = await askPassword('Same password again: ');
  if (first !== second) throw new Error('the two passwords do not match');
  return first;
}
