import { Agent, request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import { openRequest } from './client.ts';
import { PROOF_HEADER, answerProof, askProof, freshNumber, isNumber, sameProof } from './proof.ts';
import { BUILD_PATH, HELLO_PATH, PAY_OFFER_PATH, PROGRAM_HEADER, QUIT_PATH } from './server.ts';

// How a newer wallet takes the place of an older one, and how the wallet learns that a newer one exists.
// Nothing here downloads a program or runs one.

// The button of the update notice opens this page. The address is part of the program and never comes from the network.
export const DOWNLOAD_PAGE = 'https://lmeow.org/docs/wallet';

// The newest build number for each system, one number in one small file.
const LATEST: Record<string, string> = { win32: 'https://download.lmeow.org/latest-windows.txt' };
export const LATEST_MAX_BYTES = 16;
export const LATEST_MS = 5000;
export const LATEST_EVERY_MS = 12 * 60 * 60 * 1000;

export function latestUrl(platform: string): string | null {
  return Object.hasOwn(LATEST, platform) ? LATEST[platform] : null;
}

// One whole number from 1 to 999999 and at most one line end. Anything else is no answer.
export function parseLatest(bytes: Buffer): number | null {
  const m = /^([1-9][0-9]{0,5})(?:\r?\n)?$/.exec(bytes.toString('latin1'));
  return m ? Number(m[1]) : null;
}

export function isBuild(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) > 0;
}

// Collects at most max bytes of an answer, else null.
function readBounded(res: IncomingMessage, max: number, done: (b: Buffer | null) => void): void {
  const chunks: Buffer[] = [];
  let size = 0;
  res.on('data', (c: Buffer) => {
    size += c.length;
    if (size > max) {
      done(null);
      res.destroy();
      return;
    }
    chunks.push(c);
  });
  res.on('error', () => done(null));
  res.on('close', () => done(null));
  res.on('end', () => done(Buffer.concat(chunks)));
}

// Reads the newest build number. The request names the file and nothing else: no cookie, no id, no build number.
// A redirect is not followed. Every failure is null, and the whole read ends after ms.
export function readLatest(url: string, ms = LATEST_MS): Promise<number | null> {
  return new Promise((resolve) => {
    let req: ReturnType<typeof request>;
    const timer = setTimeout(() => finish(null), ms);
    const finish = (n: number | null) => {
      clearTimeout(timer);
      resolve(n);
      req?.destroy();
    };
    try {
      req = openRequest(url, { method: 'GET' }, (res) => {
        if (res.statusCode !== 200) return finish(null);
        readBounded(res, LATEST_MAX_BYTES, (b) => finish(b && parseLatest(b)));
      });
      req.on('error', () => finish(null));
      req.end();
    } catch {
      finish(null);
    }
  });
}

// 'silent' took the connection and gave no whole answer in time. null broke off or answered too much.
type Answer = { status: number; body: string; proof: unknown } | 'refused' | 'silent' | null;

// One short question to whatever holds the port on this computer.
function askLocal(agent: Agent | false, port: number, method: string, path: string, headers: Record<string, string>, ms: number, max: number, text?: string): Promise<Answer> {
  return new Promise((resolve) => {
    const finish = (a: Answer) => {
      clearTimeout(timer);
      resolve(a);
      // An answer that was read whole leaves the connection open for the next question.
      if (!agent || !a || typeof a === 'string') req.destroy();
    };
    const timer = setTimeout(() => finish('silent'), ms);
    const req = request({ host: '127.0.0.1', port, method, path, agent, headers }, (res) => {
      readBounded(res, max, (b) => finish(b && { status: res.statusCode ?? 0, body: b.toString('utf8'), proof: res.headers[PROOF_HEADER] }));
    });
    req.on('error', (e: NodeJS.ErrnoException) => finish(e.code === 'ECONNREFUSED' ? 'refused' : null));
    req.end(text);
  });
}

function readObject(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

// Asks again as long as the port is silent and patience, a time in ms, is not over. A wallet that is busy with a slow
// signature takes connections and says nothing. Every other answer counts at once.
async function patiently<T>(ms: number, patience: number, ask: (ms: number) => Promise<T>, silent: (a: T) => boolean): Promise<T> {
  const end = Date.now() + patience;
  let a = await ask(ms);
  for (let left = end - Date.now(); silent(a) && left > 0; left = end - Date.now()) a = await ask(Math.min(ms, left));
  return a;
}

// One question to the wallet on this port, with a proof of the secret in the data folder (proof.ts).
// said is null unless the answer proves the secret too. first is the answer to the hello that comes before it.
// after runs only when the answer proved the secret, on the connection that carried the proof.
export async function askProven(port: number, method: string, path: string, header: string, value: string, secret: Buffer | null, ms: number, patience = 0, after?: (agent: Agent) => Promise<void>): Promise<Proven> {
  return patiently(ms, patience, (t) => askOnce(port, method, path, header, value, secret, t, after), (a) => a.silent);
}

type Proven = { first: Answer; said: Record<string, unknown> | null; silent: boolean };

async function askOnce(port: number, method: string, path: string, header: string, value: string, secret: Buffer | null, ms: number, after?: (agent: Agent) => Promise<void>): Promise<Proven> {
  // Both requests go over one connection, because the fresh number holds only there.
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const first = await askLocal(agent, port, 'GET', HELLO_PATH, { [PROGRAM_HEADER]: '1' }, ms, 1000);
    const answerer = first && typeof first !== 'string' && first.status === 200 ? readObject(first.body)?.nonce : null;
    if (!secret || !isNumber(answerer)) return { first, said: null, silent: first === 'silent' };
    const q = { port, route: path, value, asker: freshNumber(), answerer };
    const headers: Record<string, string> = { [header]: value, [PROOF_HEADER]: `${q.asker}.${askProof(secret, q)}` };
    if (method === 'POST') headers['content-length'] = '0';
    const a = await askLocal(agent, port, method, path, headers, ms, 1000);
    if (!a || typeof a === 'string' || !sameProof(a.proof, answerProof(secret, q, a.body))) return { first, said: null, silent: a === 'silent' };
    const answer = readObject(a.body);
    const said = answer?.wallet === 'lmeow' ? answer : null;
    if (said && after) await after(agent);
    return { first, said, silent: false };
  } finally {
    agent.destroy();
  }
}

// Which wallet holds the port. A number above 0 is the build of a wallet that proved itself.
// 0 is something that looks like the published wallet, which has no secret: it knows no hello, and its page has the
// wallet's title. Everything else is 'other', whatever it says about itself.
// A port that is silent until patience is over is 'other' too.
export async function askBuild(port: number, ms = 1500, secret: Buffer | null = null, patience = 0): Promise<number | 'free' | 'other'> {
  const end = Date.now() + patience;
  const { first, said } = await askProven(port, 'GET', BUILD_PATH, PROGRAM_HEADER, '1', secret, ms, patience);
  if (first === 'refused') return 'free';
  if (said && isBuild(said.build)) return said.build;
  if (!first || first === 'silent' || first.status !== 404) return 'other';
  const page = await patiently(ms, end - Date.now(), (t) => askLocal(false, port, 'GET', '/', {}, t, 64 * 1024), (a) => a === 'silent');
  if (page === 'refused') return 'free';
  return page && page !== 'silent' && page.status === 200 && page.body.includes('<title>LMEOW wallet</title>') ? 0 : 'other';
}

// Asks an older wallet to end. 'yes' and 'busy' come only from a wallet that proved itself. It is busy while it has work
// that must not be cut off. 'silent' took the connection and gave no whole answer in time, as a wallet does during a slow
// signature. Everything else is 'no'.
export async function askToEnd(port: number, build: number, ms = 1500, secret: Buffer | null = null, patience = 0): Promise<'yes' | 'busy' | 'silent' | 'no'> {
  const { said, silent } = await askProven(port, 'POST', QUIT_PATH, PROGRAM_HEADER, String(build), secret, ms, patience);
  return said?.quitting === true ? 'yes' : said?.busy === true ? 'busy' : silent ? 'silent' : 'no';
}

// Hands the text of a pay link to the wallet that runs, as a tab of its own page does. The wallet proves itself first,
// and the text goes over the connection that carried the proof. When that connection is gone the text goes nowhere,
// because something else may have the port by then. True when the wallet took it.
export async function handOffer(port: number, text: string, ms = 1500, secret: Buffer | null = null, patience = 0): Promise<boolean> {
  const end = Date.now() + patience;
  let taken = false;
  await askProven(port, 'GET', BUILD_PATH, PROGRAM_HEADER, '1', secret, ms, patience, async (agent) => {
    agent.createConnection = (_o, done) => {
      done?.(new Error('The proven connection is gone.'), undefined as never);
      return undefined as never;
    };
    const headers = {
      origin: `http://127.0.0.1:${port}`,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      'content-type': 'text/plain',
      'content-length': String(Buffer.byteLength(text)),
    };
    const a = await askLocal(agent, port, 'POST', PAY_OFFER_PATH, headers, Math.max(ms, end - Date.now()), 1000, text);
    taken = !!a && typeof a !== 'string' && a.status === 200;
  });
  return taken;
}

export async function askQuit(port: number, build: number, ms = 1500, secret: Buffer | null = null): Promise<boolean> {
  return (await askToEnd(port, build, ms, secret)) === 'yes';
}

export function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const s = createServer();
    s.once('error', () => done(false));
    s.listen(port, '127.0.0.1', () => s.close(() => done(true)));
  });
}
