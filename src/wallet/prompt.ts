// Terminal input. On a terminal, passwords are read in raw mode with no echo.
// When input is piped, lines are read in order so the commands can be scripted in tests.

const queue: string[] = [];
const waiting: ((line: string | null) => void)[] = [];
let buffered = '';
let ended = false;
let piping = false;

function startPipe(): void {
  if (piping) return;
  piping = true;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffered += chunk;
    let i: number;
    while ((i = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, i).replace(/\r$/, '');
      buffered = buffered.slice(i + 1);
      const w = waiting.shift();
      if (w) w(line);
      else queue.push(line);
    }
  });
  process.stdin.on('end', () => {
    ended = true;
    if (buffered) queue.push(buffered);
    buffered = '';
    while (waiting.length) waiting.shift()!(queue.shift() ?? null);
  });
}

function pipedLine(): Promise<string | null> {
  startPipe();
  if (queue.length) return Promise.resolve(queue.shift()!);
  if (ended) return Promise.resolve(null);
  return new Promise((resolve) => waiting.push(resolve));
}

function ttyLine(hidden: boolean): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    let value = '';
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.off('data', onData);
          stdin.setRawMode(false);
          stdin.pause();
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          process.stdout.write('\nStopped. Nothing was changed.\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length) {
            value = [...value].slice(0, -1).join('');
            if (!hidden) process.stdout.write('\b \b');
          }
          continue;
        }
        if (ch < ' ') continue;
        value += ch;
        if (!hidden) process.stdout.write(ch);
      }
    };
    stdin.on('data', onData);
  });
}

export async function ask(question: string, hidden = false): Promise<string> {
  process.stdout.write(question);
  if (process.stdin.isTTY) return ttyLine(hidden);
  const line = await pipedLine();
  if (line === null) throw new Error('Input ended before the question was answered.');
  if (hidden) process.stdout.write('\n');
  return line;
}

export function stopInput(): void {
  if (piping) process.stdin.pause();
}
