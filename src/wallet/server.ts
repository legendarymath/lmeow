import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname } from 'node:path';
import type { Params, WalletKey } from '../core/index.ts';
import { newMnemonic } from '../core/index.ts';
import { InputError, formatAmount } from './amount.ts';
import { NodeClient, NodeError } from './client.ts';
import type { ScryptParams } from './keystore.ts';
import { DEFAULT_SCRYPT, WrongPasswordError, checkPassword, encryptKeystore, normalizePhrase, readKeystore, unlockKeystore, writeKeystore } from './keystore.ts';
import type { SendPlan, SignedSend, SubmitOptions } from './wallet.ts';
import { DOOR_VAULT_CHECKED, DOOR_WALLET_LINE, SLOW_SIGNING_NOTE, UnclearSendError, planSend, sendContext, sendNow, submitSigned, wipeKey } from './wallet.ts';
import { loadSkin, skinFile } from '../skin/skin.ts';
import { doorVaultFor } from './door-note.ts';
import { shippedFile } from './files.ts';
import { PAY_AGAIN, PAY_NOT_KEPT, PayMemory, payId, payMemoryFile, payTextId } from './pay-memory.ts';
import type { Question } from './proof.ts';
import { Numbers, PROOF_HEADER, answerProof, askProof, isNumber, sameProof } from './proof.ts';

export const UI_PORT = 9339;
// Another start of the wallet on this computer asks the running one to show its window again. The header holds 1 when
// this wallet opens the window. It holds 2 when the asker opens it and only needs a fresh opening file. Windows puts a
// window in front only when the person's click led to the program that opens it, and the click led to the asker.
export const REOPEN_PATH = '/reopen';
export const REOPEN_HEADER = 'x-lmeow-reopen';
export const REOPEN_GAP_MS = 3000;
// Another start of the wallet asks which build runs, and a newer one asks this one to end.
// The header holds the build of the wallet that asks for the end.
// These two and the one above count only with a proof that the asker reads this wallet's data folder (proof.ts).
// The first question gives the fresh number that the proof needs. It holds for one question on the same connection.
export const HELLO_PATH = '/hello';
export const BUILD_PATH = '/build';
export const QUIT_PATH = '/quit';
export const PROGRAM_HEADER = 'x-lmeow-program';
// The page asks the program to open the download page in the person's browser.
export const UPDATE_OPEN_PATH = '/api/update/open';
// A page with the key holds this request open for as long as it is shown.
export const ALIVE_PATH = '/api/alive';
export const ALIVE_BEAT_MS = 20_000;
export const MAX_ALIVE = 16;
export const IDLE_MS = 10 * 60 * 1000;
// A pay request from a tab without the key waits here until the page with the key fetches it
// (docs/SPEC.md 13.8, the wallet page's key stays in its window).
export const PAY_OFFER_PATH = '/pay/offer';
export const PAY_STATE_PATH = '/pay/state';
export const PAY_NEXT_PATH = '/api/pay/next';
// The page names here the request the holder just turned down.
export const PAY_ASIDE_PATH = '/api/pay/aside';
export const PAY_HOLD_MS = 60_000;
// How long an offer waits for the page of a window that another start asked for. After that a page that is there gets it.
// It is longer than the wait of desktop.ts before the default browser shows the page instead.
export const COMING_MS = 30_000;
const ONE_SEND = 'Another transfer is being sent right now. Nothing new was signed.';
export const PAY_OFFER_MAX = 1024;
// How many fetched offers still answer "taken". A fixed number, so a flood cannot grow it. The page fetches
// about one a second, so a tab that a browser slows down to one question a minute still gets its answer.
export const PAY_TAKEN_KEPT = 256;
const CONFIRM_WORDS = 3;
// A pay request may stay open at most this long ahead of the wallet's clock (docs/SPEC.md 13.8).
export const PAY_MAX_AHEAD = 3600;
const MAX_BODY = 16 * 1024;
const STATIC: Record<string, string> = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/style.css': 'style.css',
  '/app.js': 'app.js',
  '/pay-request.js': 'pay-request.js',
  '/logo.jpg': 'logo.jpg',
};
// The page files under src/wallet/ui, for the pack script.
export const UI_FILES = [...new Set(Object.values(STATIC))];
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.jpg': 'image/jpeg',
};

// Holds the unlocked key in memory only. Any call through touch() resets the idle clock.
export class KeySession {
  private key: WalletKey | null = null;
  private timer: NodeJS.Timeout | null = null;
  readonly idleMs: number;
  // Moves on with every lock and every new key. A step that began before it moved must not go on.
  epoch = 0;
  // Runs in the same step that wipes the key: the Lock button, the idle lock and a new key alike.
  onLock: (() => void) | null = null;

  constructor(idleMs = IDLE_MS) {
    this.idleMs = idleMs;
  }

  set(key: WalletKey): void {
    this.lock();
    this.key = key;
    this.touch();
  }

  get unlocked(): boolean {
    return this.key !== null;
  }

  touch(): void {
    if (!this.key) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.lock(), this.idleMs);
    this.timer.unref();
  }

  use(): WalletKey {
    const key = this.peek();
    this.touch();
    return key;
  }

  // The key without counting as use. For a check that a web page asked for.
  peek(): WalletKey {
    if (!this.key) throw new InputError('The wallet locked itself. Type your password to open it again.');
    return this.key;
  }

  lock(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.epoch++;
    if (this.key) {
      wipeKey(this.key);
      this.key = null;
    }
    this.onLock?.();
  }
}

export interface UiOptions {
  params: Params;
  walletFile: string;
  nodeUrl: string;
  port?: number;
  idleMs?: number;
  scrypt?: ScryptParams;
  // How often and how fast the same signed bytes are sent again after a lost reply.
  submit?: SubmitOptions;
  // The door's vault on a test network. Without it the wallet uses src/wallet/door-vault.ts.
  doorVault?: string;
  // Unix milliseconds. Tests set it.
  clock?: () => number;
  // Called once, on the first request that carries the right session key.
  onKey?: () => void;
  // Called with the number of pages that hold the key and are open right now, each time it changes.
  onLive?: (pages: number) => void;
  // Called when another start of the wallet asks this one to show its window again.
  onReopen?: () => void;
  // Called when another start asks for a fresh opening file and opens the window itself. Without it that is refused.
  onOpenFile?: () => void;
  // Only the newest page goes on. Each older one is told on its own stream when a new page opens one.
  // The rules that go with it, each marked with oneWindow below, hold only then. A Mac does not have them.
  oneWindow?: boolean;
  // How long an offer waits for a window that was asked for. Tests make it short.
  comingMs?: number;
  // The build number of this program. The packed program has one.
  build?: number;
  // What another start of the wallet has to know. Without it nobody can end this wallet or open its window.
  secret?: Buffer;
  // Called after a newer wallet asked this one to end and got a yes.
  onQuit?: () => void;
  // The update notice: whether a newer build exists, and what its button does.
  update?: { ready(): boolean; open(): void };
  // How long a pay request that no page fetched is held. Tests make it short.
  payHoldMs?: number;
  // The text of a pay link this program was started with. It goes through the check of every offer and into the same
  // place, before the first request is read. One that the check refuses is dropped.
  payOffer?: string;
}

export interface UiServer {
  url: string;
  port: number;
  token: string;
  session: KeySession;
  server: Server;
  // How many numbers of /hello wait for their question.
  numbersKept(): number;
  // How many of the page's requests that change something are still being worked on.
  working(): number;
  close(): Promise<void>;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

// Gives the parsed URL of a request target, or null when the target is refused.
// The path is the text before the first "?". It must start with one "/" followed by something
// other than "/" or "\\", so the URL parser never reads a host from it.
const MAX_TARGET = 2048;
function parseTarget(raw: string | undefined): URL | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_TARGET) return null;
  // Only visible ASCII. The URL parser drops tabs and new lines, which could join two slashes.
  if (!/^[\x21-\x7e]+$/.test(raw)) return null;
  const q = raw.indexOf('?');
  const path = q < 0 ? raw : raw.slice(0, q);
  if (path[0] !== '/' || path[1] === '/' || path[1] === '\\') return null;
  try {
    const url = new URL(raw, 'http://127.0.0.1');
    return url.host === '127.0.0.1' ? url : null;
  } catch {
    return null;
  }
}

// The answer of a request whose own error answer failed. It never throws.
function closeQuietly(res: ServerResponse): void {
  try {
    if (!res.headersSent) send(res, 500, { error: 'Something went wrong inside the wallet. Nothing was sent.' });
    else res.destroy();
  } catch {
    try {
      res.destroy();
    } catch {
      // The socket is gone already.
    }
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'Expected JSON.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request too large.');
    chunks.push(c as Buffer);
  }
  if (size === 0) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'Bad JSON.');
  }
}

// The body of an offer: plain text, read only up to its limit. Never parsed here.
async function readOffer(req: IncomingMessage): Promise<string> {
  if (!/^text\/plain(;\s*charset=utf-8)?$/i.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415, 'Expected plain text.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > PAY_OFFER_MAX) throw new HttpError(413, 'This payment request is too long.');
    chunks.push(c as Buffer);
  }
  // The size check above is the length limit. Each byte here is one character.
  return Buffer.concat(chunks).toString('latin1');
}

// The one check of an offered text, from a tab or from the link this program was started with.
function checkOffer(text: string): string {
  if (text.length > PAY_OFFER_MAX) throw new HttpError(413, 'This payment request is too long.');
  if (!/^[\x20-\x7e]+$/.test(text)) throw new HttpError(400, 'This payment request is empty or holds a character the wallet does not take.');
  return text;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function planView(p: SendPlan) {
  return {
    to: p.to,
    amount: formatAmount(p.amount),
    fee: formatAmount(p.fee),
    minFee: formatAmount(p.minFee),
    firstTransfer: p.txType === 0,
    backupEra: p.backupEra,
    signingNote: p.backupEra ? SLOW_SIGNING_NOTE : '',
    total: formatAmount(p.total),
    balanceAfter: formatAmount(p.balanceAfter),
    memo: p.memoText,
    toSelf: p.toSelf,
    door: p.door,
    doorLines: p.door ? [DOOR_WALLET_LINE(p.door.wallet), DOOR_VAULT_CHECKED] : [],
  };
}

// The time limit of a pay request: null for a send typed by hand.
function readExpires(params: Params, body: Record<string, unknown>, nowSec: number): number | null {
  const network = body.network;
  if (network !== undefined && network !== params.name) throw new InputError(`This payment is for another network. This wallet is on ${params.name}. Nothing was sent.`);
  const v = body.expires;
  if (v === undefined && network === undefined) return null;
  const text = typeof v === 'string' ? v : '';
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new InputError('The time limit of this payment is not a whole number of seconds. Nothing was sent.');
  const expires = Number(text);
  if (expires < nowSec) throw new InputError('This payment link has run out. Go back to the door page and press the button again.');
  if (expires - nowSec > PAY_MAX_AHEAD) throw new InputError('This payment link stays open for more than an hour, so the wallet refused it. Nothing was sent.');
  return expires;
}

export async function startUiServer(opts: UiOptions): Promise<UiServer> {
  const { params, walletFile } = opts;
  const doorVault = doorVaultFor(params, opts.doorVault);
  const clock = opts.clock ?? Date.now;
  const nowSec = () => Math.floor(clock() / 1000);
  const client = new NodeClient(opts.nodeUrl);
  const scrypt = opts.scrypt ?? DEFAULT_SCRYPT;
  const session = new KeySession(opts.idleMs);
  const skin = loadSkin();
  const token = randomBytes(32).toString('base64url');
  const tokenBuf = Buffer.from(token);
  let port = opts.port ?? UI_PORT;
  let onKey = opts.onKey;
  const alive = new Set<ServerResponse>();
  let lastReopen = -Infinity;
  const payHoldMs = opts.payHoldMs ?? PAY_HOLD_MS;
  // One pay request at a time, in memory only. The counter numbers the offers that were taken in.
  let held: { offer: number; text: string; id: string | null; at: number } | null = null;
  let offers = 0;
  // The requests that were paid or turned down, also before the last start of the wallet.
  const memory = new PayMemory(payMemoryFile(walletFile), nowSec);
  const taken: number[] = [];

  function heldNow(): typeof held {
    // A clock that went back also ends it, so a request never stays longer than its time.
    // While a transfer is being sent the time does not run, because no page can fetch it.
    if (held && !(opts.oneWindow && sending > 0) && (clock() - held.at >= payHoldMs || clock() < held.at)) held = null;
    // Paid or turned down while it waited. Its tab offers it once more and is then told.
    if (held?.id && memory.outcome(held.id)) held = null;
    return held;
  }

  // The pay paths without a key take only a page of the wallet's own address and port.
  function checkOwnPage(req: IncomingMessage, needOrigin: boolean): void {
    const origin = req.headers.origin;
    if ((needOrigin || origin !== undefined) && !allowedHosts().map((h) => `http://${h}`).includes(String(origin ?? '').toLowerCase())) {
      throw new HttpError(403, 'Requests from other sites are refused.');
    }
    if (req.headers['sec-fetch-site'] !== 'same-origin') throw new HttpError(403, 'Requests from other sites are refused.');
    if (req.headers['sec-fetch-mode'] === 'navigate') throw new HttpError(403, 'Requests from forms are refused.');
  }

  async function payOffer(req: IncomingMessage): Promise<{ offer: number }> {
    checkOwnPage(req, true);
    return takeOffer(await readOffer(req), !!opts.oneWindow && starts.has(req.socket));
  }

  // Another start asked for a window, and its page is on the way.
  function windowComes(): void {
    if (!opts.oneWindow) return;
    // Windows that never came are forgotten when there is a page and their time is over.
    if (alive.size > 0 && !waitsForWindow()) coming = 0;
    coming++;
    comingFrom = clock();
  }

  function waitsForWindow(): boolean {
    const since = clock() - comingFrom;
    return coming > 0 && since >= 0 && since < comingMs;
  }

  // Puts an offered text into the one place, or throws the refusal. newest: it comes from another start of the wallet
  // and takes the place of an offer that no page fetched yet.
  function takeOffer(offered: string, newest = false): { offer: number } {
    const text = checkOffer(offered);
    const id = payTextId(text)?.id ?? null;
    const was = id && memory.outcome(id);
    if (was) throw new HttpError(410, PAY_AGAIN[was]);
    if (heldNow() && !newest) throw new HttpError(409, 'The wallet already holds a payment request. This page tries again in a few seconds.');
    offers += 1;
    held = { offer: offers, text, id, at: clock() };
    return { offer: offers };
  }

  function payState(url: URL, req: IncomingMessage): { state: 'waiting' | 'taken' | 'gone' } {
    checkOwnPage(req, false);
    const n = url.searchParams.get('offer') ?? '';
    if (!/^[1-9]\d{0,14}$/.test(n)) throw new HttpError(400, 'Bad offer number.');
    const offer = Number(n);
    const h = heldNow();
    if (h && h.offer === offer) return { state: 'waiting' };
    return { state: taken.includes(offer) ? 'taken' : 'gone' };
  }

  // Gives the waiting request once and forgets it. Only the page with the key gets here.
  // While a transfer is being sent, or while a new window is on its way, the request stays in its place.
  function payNext(): { request: string | null; sending?: boolean; waits?: boolean } {
    const h = heldNow();
    if (opts.oneWindow && sending > 0) return { request: null, sending: true, waits: h !== null };
    if (opts.oneWindow && waitsForWindow()) return { request: null };
    if (!h) return { request: null };
    held = null;
    taken.push(h.offer);
    if (taken.length > PAY_TAKEN_KEPT) taken.shift();
    return { request: h.text };
  }

  let pending: { phrase: string; ask: number[] } | null = null;
  type SendCheck = { id: string; plan: SendPlan; req: { to: string; amount: string; fee: string; memo: string }; expires: number | null; payId: string | null };
  // One checked send typed by hand and one checked pay request. A check of a pay request never
  // takes the place of a send typed by hand (docs/SPEC.md 13.8, key section point 8).
  let handCheck: SendCheck | null = null;
  let payCheck: SendCheck | null = null;
  // Every lock empties both places, in the step that wipes the key (13.8, key section point 18).
  session.onLock = () => {
    handCheck = null;
    payCheck = null;
  };
  // The page's requests that change something and are still being worked on.
  let working = 0;
  // This wallet said yes to a newer one and takes no more work.
  let quitting = false;
  // How many "Send now" are signing or sending at this moment.
  let sending = 0;
  // The windows that were asked for and whose page did not open its stream yet. The start itself asks for the first one.
  let coming = 1;
  let comingFrom = -Infinity;
  const comingMs = opts.comingMs ?? COMING_MS;
  // Moves on when a page opens its stream.
  let pageCount = 0;
  // The connections that carried a proof. An offer on one of them comes from another start of this wallet.
  const starts = new WeakSet<object>();
  // The fresh number each connection was given, until it is used or the connection closes.
  const given = new Numbers();
  // A signed transfer whose reply was lost. Until the node answers clearly about it,
  // the wallet only ever sends these same bytes again and signs nothing new.
  let unsettled: { checkId: string; signed: SignedSend; plan: SendPlan; fellBack: boolean; pay: { id: string; expires: number } | null } | null = null;

  // Sends the unsettled bytes once more. Returns the result when the node took them.
  async function resendUnsettled(): Promise<{ txid: string; fellBack: boolean } & ReturnType<typeof planView>> {
    const u = unsettled!;
    try {
      const txid = await submitSigned(client, u.signed, { ...opts.submit, attempts: 1 });
      unsettled = null;
      if (u.pay) memory.set(u.pay.id, u.pay.expires, 'paid');
      return { txid, fellBack: u.fellBack, ...planView(u.plan) };
    } catch (e) {
      // A clear refusal means the node does not hold these bytes. The send is over. A block may hold them,
      // so a pay request stays in the memory as open.
      if (!(e instanceof UnclearSendError)) unsettled = null;
      throw e;
    }
  }

  const fileAddress = (): string | null => (existsSync(walletFile) ? readKeystore(walletFile).address : null);

  function allowedHosts(): string[] {
    return [`127.0.0.1:${port}`, `localhost:${port}`];
  }

  // Only another program on this computer may ask. A browser always says where a request comes from,
  // and a page of another site cannot send this header without asking first.
  function fromProgram(req: IncomingMessage, header: string, value: RegExp): void {
    if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined || !value.test(String(req.headers[header] ?? ''))) {
      throw new HttpError(403, 'Requests from pages are refused.');
    }
  }

  // Lets a question through only with a proof of the secret, and gives back what the proof of the answer is made over.
  function proven(req: IncomingMessage, route: string, value: string): Question {
    const answerer = given.take(req.socket);
    const [asker, hash, more] = String(req.headers[PROOF_HEADER] ?? '').split('.');
    if (opts.secret && answerer && isNumber(asker) && more === undefined) {
      const q = { port, route, value, asker, answerer };
      if (sameProof(hash, askProof(opts.secret, q))) return q;
    }
    throw new HttpError(403, 'This question came without a proof.');
  }

  function sendProven(res: ServerResponse, q: Question, body: unknown, status = 200): void {
    res.setHeader(PROOF_HEADER, answerProof(opts.secret!, q, JSON.stringify(body)));
    send(res, status, body);
  }

  // The newer wallet has its yes. Only now the open pages are told, and then this wallet ends.
  async function makeWay(quit: () => void): Promise<void> {
    const told = [...alive].map((r) => new Promise<void>((done) => r.write('event: newer\ndata: 1\n\n', () => done())));
    await Promise.race([Promise.all(told), new Promise<void>((done) => setTimeout(done, 500))]);
    quit();
  }

  function checkRequest(req: IncomingMessage, api: boolean): void {
    if (!allowedHosts().includes(String(req.headers.host ?? '').toLowerCase())) throw new HttpError(403, 'Wrong host.');
    if (!api) return;
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedHosts().map((h) => `http://${h}`).includes(origin.toLowerCase())) {
      throw new HttpError(403, 'Requests from other sites are refused.');
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Requests from other sites are refused.');
    const got = Buffer.from(String(req.headers['x-wallet-token'] ?? ''));
    if (got.length !== tokenBuf.length || !timingSafeEqual(got, tokenBuf)) {
      throw new HttpError(401, 'This page is missing its session key. Open the address the wallet printed when it started.');
    }
    if (onKey) {
      const f = onKey;
      onKey = undefined;
      f();
    }
  }

  function state() {
    return {
      network: params.name,
      prefix: params.addressPrefix,
      node: client.url,
      hasWallet: existsSync(walletFile),
      address: fileAddress(),
      unlocked: session.unlocked,
      idleMinutes: Math.round(session.idleMs / 60000),
      build: opts.build,
      update: opts.update?.ready(),
      sending: opts.oneWindow ? sending > 0 : undefined,
    };
  }

  function requireAddress(): string {
    const a = fileAddress();
    if (!a) throw new InputError('There is no wallet yet. Make one or restore one first.');
    return a;
  }

  // Counts a send from its first step to its end, however it ends.
  async function whileSending<T>(f: () => Promise<T>): Promise<T> {
    heldNow();
    sending++;
    try {
      return await f();
    } finally {
      sending--;
      // The waiting request gets its whole time from here on.
      if (opts.oneWindow && held) held.at = clock();
    }
  }

  async function api(method: string, path: string, req: IncomingMessage): Promise<unknown> {
    // The words of a save belong to the page that sent it, also when a newer page opens before its body is read.
    const [mine, pages] = [pending, pageCount];
    const body = method === 'POST' ? await readJson(req) : {};
    // The page's quiet background poll must not keep the key alive.
    // Neither does a check that a web page asked for (docs/SPEC.md 13.8 rule 8). Only the holder's presses count.
    const fromPage = path === '/api/send/check' && (body.expires !== undefined || body.network !== undefined);
    // Asking for a waiting pay request is never use of the wallet, whatever the headers say (13.8 rule 5).
    const payAsk = path === PAY_NEXT_PATH;
    if (req.headers['x-wallet-poll'] !== '1' && !fromPage && !payAsk) session.touch();
    if (method === 'GET' && path === '/api/state') return state();
    if (method === 'GET' && payAsk) return payNext();
    if (method === 'POST' && path === UPDATE_OPEN_PATH) {
      if (!opts.update?.ready()) throw new HttpError(404, 'Not found.');
      opts.update.open();
      return {};
    }
    if (method === 'POST' && path === PAY_ASIDE_PATH) {
      const r = payTextId(str(body.request));
      // Only a request that could still be paid here needs remembering. One that was paid stays paid.
      if (r && r.network === params.name && r.expires >= nowSec() && r.expires - nowSec() <= PAY_MAX_AHEAD && !memory.outcome(r.id)) {
        memory.set(r.id, r.expires, 'declined');
      }
      return {};
    }

    if (method === 'POST' && path === '/api/create/start') {
      if (existsSync(walletFile)) throw new InputError('A wallet already exists in this file.');
      const phrase = newMnemonic();
      const ask = new Set<number>();
      while (ask.size < CONFIRM_WORDS) ask.add(randomInt(24));
      const made = { phrase, ask: [...ask].sort((a, b) => a - b) };
      // A newer page opened in between, so the page that asked is ending and nobody will save these words.
      if (!opts.oneWindow || pages === pageCount) pending = made;
      return { words: phrase.split(' '), ask: made.ask.map((i) => i + 1) };
    }
    if (method === 'POST' && path === '/api/create/finish') {
      const p = opts.oneWindow ? mine : pending;
      if (!p) throw new InputError('Start again. The words shown earlier were thrown away.');
      const typed = (body.words && typeof body.words === 'object' ? body.words : {}) as Record<string, unknown>;
      const words = p.phrase.split(' ');
      const wrong = p.ask.filter((i) => normalizePhrase(str(typed[String(i + 1)])) !== words[i]).map((i) => i + 1);
      if (wrong.length) throw new InputError(`Word ${wrong.join(' and word ')} ${wrong.length > 1 ? 'do' : 'does'} not match. Check what you wrote down.`);
      const password = str(body.password);
      checkPassword(password);
      if (password !== str(body.password2)) throw new InputError('The two passwords are different.');
      const file = encryptKeystore(params, p.phrase, password, scrypt);
      writeKeystore(walletFile, file);
      session.set(unlockKeystore(params, file, password));
      pending = null;
      return state();
    }
    if (method === 'POST' && path === '/api/restore') {
      const password = str(body.password);
      checkPassword(password);
      if (password !== str(body.password2)) throw new InputError('The two passwords are different.');
      const file = encryptKeystore(params, str(body.phrase), password, scrypt);
      writeKeystore(walletFile, file);
      session.set(unlockKeystore(params, file, password));
      return state();
    }
    if (method === 'POST' && path === '/api/unlock') {
      try {
        session.set(unlockKeystore(params, readKeystore(walletFile), str(body.password)));
      } catch (e) {
        if (e instanceof WrongPasswordError) throw new InputError('That password does not open this wallet. Check it and try again.');
        throw e;
      }
      return state();
    }
    if (method === 'POST' && path === '/api/lock') {
      session.lock();
      handCheck = null;
      payCheck = null;
      return state();
    }
    if (method === 'GET' && path === '/api/balance') {
      const acct = await client.account(requireAddress());
      return { balance: formatAmount(acct.balance), nonce: acct.nonce };
    }
    if (method === 'GET' && path === '/api/history') {
      const me = requireAddress();
      const items = await client.history(me, 50);
      return {
        items: items.map((h) => {
          const out = h.from === me;
          const into = h.to === me;
          return {
            txid: h.txid,
            height: h.height,
            direction: out && into ? 'self' : out ? 'out' : 'in',
            other: out ? h.to : h.from,
            amount: formatAmount(h.amount),
            fee: formatAmount(h.fee),
            memo: h.memo,
          };
        }),
      };
    }
    if (method === 'POST' && path === '/api/send/check') {
      if (fromPage) session.peek();
      else session.use();
      const startedIn = session.epoch;
      const me = requireAddress();
      // A check that a pay request started sends nothing, also not the kept transfer (13.8, key section point 11).
      if (unsettled && !fromPage) {
        try {
          await resendUnsettled();
        } catch (e) {
          if (e instanceof UnclearSendError) {
            throw new InputError(`The node still gives no clear answer about your last transfer, id ${e.signed.txid}. Nothing new was signed. Try again when the node answers.`);
          }
        }
      }
      const expires = readExpires(params, body, nowSec());
      const r = { to: str(body.to), amount: str(body.amount), fee: str(body.fee), memo: str(body.memo) };
      const plan = planSend(params, me, await sendContext(params, client, me), r, doorVault);
      // A pay request is for the door and nothing else (13.8 rule 6).
      if (expires !== null && !plan.door) {
        throw new InputError("This wallet takes a payment link only for the door, to the door's vault with a door note. This link asks for something else, so nothing was filled in.");
      }
      const requestId = expires === null ? null : payId({ network: params.name, to: plan.to, paws: plan.amount, memo: plan.memoText, expires });
      const was = requestId && memory.outcome(requestId);
      if (was) throw new InputError(PAY_AGAIN[was]);
      const check: SendCheck = { id: randomBytes(16).toString('hex'), plan, req: r, expires, payId: requestId };
      // A check that a lock overtook at the node takes no place (point 18).
      if (session.epoch === startedIn) {
        if (fromPage) payCheck = check;
        else handCheck = check;
      }
      return { checkId: check.id, ...planView(plan) };
    }
    if (method === 'POST' && path === '/api/send/confirm') {
      const key = session.use();
      if (opts.oneWindow && sending > 0) throw new InputError(ONE_SEND);
      return whileSending(() => confirmSend(body, key));
    }
    throw new HttpError(404, 'Not found.');
  }

  async function confirmSend(body: Record<string, unknown>, key: WalletKey): Promise<unknown> {
    const keyEpoch = session.epoch;
    // Pressing send again after a lost reply sends the same signed bytes.
    if (unsettled && str(body.checkId) === unsettled.checkId) return resendUnsettled();
    const check = [handCheck, payCheck].find((c) => c !== null && str(body.checkId) === c.id);
    if (!check) throw new InputError('This send was not checked, or it expired. Fill in the form again.');
    const drop = () => {
      if (handCheck === check) handCheck = null;
      if (payCheck === check) payCheck = null;
    };
    if (check.expires !== null && nowSec() > check.expires) {
      drop();
      throw new InputError('This payment ran out before you pressed Send now. Nothing was sent. Go back to the door page and press the button again.');
    }
    if (check.plan.toSelf && body.confirmSelf !== true) throw new InputError('This is your own address. Tick the box to send to yourself anyway.');
    // A pay request's check left the kept transfer alone. It goes out first, on this press.
    if (unsettled) {
      let wentOut = false;
      try {
        await resendUnsettled();
        wentOut = true;
      } catch (e) {
        if (e instanceof UnclearSendError) {
          throw new InputError(`The node still gives no clear answer about your last transfer, id ${e.signed.txid}. Nothing new was signed. Try again when the node answers.`);
        }
      }
      if (wentOut) {
        drop();
        throw new InputError('Your last transfer went out now. Nothing new was signed. Check this payment again before you send it.');
      }
    }
    drop();
    const me = requireAddress();
    const paying = check.payId !== null && check.expires !== null ? { id: check.payId, expires: check.expires } : null;
    if (paying) {
      // Written down before the send, so a wallet that stops in the middle does not offer it again.
      const was = memory.open(paying.id, paying.expires);
      if (was) throw new InputError(was === 'not-kept' ? PAY_NOT_KEPT : PAY_AGAIN[was]);
    }
    let unclear = false;
    let sent;
    try {
      sent = await sendNow(params, client, key, me, check.req, check.plan.fee, { ...opts.submit, onUnclear: () => { unclear = true; }, doorVault, alive: () => session.epoch === keyEpoch && session.unlocked });
    } catch (e) {
      if (e instanceof UnclearSendError) unsettled = { checkId: check.id, signed: e.signed, plan: e.plan ?? check.plan, fellBack: e.fellBack, pay: paying };
      // Each post of this send that had no clear answer set unclear. Without one, nothing went out,
      // whatever the error was, and the same request may be tried again.
      else if (paying && !unclear) memory.forget(paying.id);
      throw e;
    }
    if (paying) memory.set(paying.id, paying.expires, 'paid');
    return { txid: sent.txid, fellBack: sent.fellBack, ...planView(sent.plan) };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // The target is checked before anything parses it. new URL throws on targets such as "//" or "/\\".
      const url = parseTarget(req.url);
      if (!url) throw new HttpError(400, 'Bad request.');
      const method = req.method ?? 'GET';
      const isApi = url.pathname.startsWith('/api/');
      if (url.pathname === HELLO_PATH && opts.secret) {
        checkRequest(req, false);
        if (method !== 'GET') throw new HttpError(405, 'Not allowed.');
        fromProgram(req, PROGRAM_HEADER, /^1$/);
        send(res, 200, { nonce: given.give(req.socket) });
        return;
      }
      if (url.pathname === REOPEN_PATH) {
        checkRequest(req, false);
        if (method !== 'POST' || !opts.onReopen) throw new HttpError(404, 'Not found.');
        fromProgram(req, REOPEN_HEADER, opts.onOpenFile ? /^[12]$/ : /^1$/);
        const value = String(req.headers[REOPEN_HEADER]);
        const q = proven(req, REOPEN_PATH, value);
        const now = clock();
        if (value === '2') {
          const file = now - lastReopen >= REOPEN_GAP_MS;
          if (file) {
            // A file that could not be written does not start the gap, so the asker can still ask with 1.
            opts.onOpenFile!();
            lastReopen = now;
            windowComes();
          }
          sendProven(res, q, { wallet: 'lmeow', file });
          return;
        }
        if (now - lastReopen >= REOPEN_GAP_MS) {
          lastReopen = now;
          windowComes();
          opts.onReopen();
        }
        sendProven(res, q, { wallet: 'lmeow' });
        return;
      }
      if (url.pathname === BUILD_PATH && opts.build !== undefined) {
        checkRequest(req, false);
        if (method !== 'GET') throw new HttpError(405, 'Not allowed.');
        fromProgram(req, PROGRAM_HEADER, /^1$/);
        sendProven(res, proven(req, BUILD_PATH, '1'), { wallet: 'lmeow', build: opts.build });
        starts.add(req.socket);
        return;
      }
      if (url.pathname === QUIT_PATH && opts.build !== undefined && opts.onQuit) {
        checkRequest(req, false);
        if (method !== 'POST') throw new HttpError(405, 'Not allowed.');
        fromProgram(req, PROGRAM_HEADER, /^[1-9][0-9]{0,5}$/);
        const q = proven(req, QUIT_PATH, String(req.headers[PROGRAM_HEADER]));
        if (Number(req.headers[PROGRAM_HEADER]) <= opts.build) throw new HttpError(409, 'This wallet is not older.');
        // Never while a send or a new wallet file is being worked on, while a send has no clear answer,
        // or while the 24 words of a new wallet wait to be saved. The newer wallet tells the person why it waits.
        if (working > 0 || unsettled || pending) return sendProven(res, q, { wallet: 'lmeow', quitting: false, busy: true }, 409);
        if (quitting) throw new HttpError(409, 'This wallet is ending.');
        quitting = true;
        const quit = opts.onQuit;
        let agreed = false;
        res.on('finish', () => {
          agreed = true;
          void makeWay(quit);
        });
        // A yes that never went out is no yes. This wallet goes on.
        res.on('close', () => {
          if (!agreed) quitting = false;
        });
        sendProven(res, q, { wallet: 'lmeow', quitting: true });
        return;
      }
      checkRequest(req, isApi);
      // The two pay paths without a key. They never go through api(), so they never touch the key.
      if (url.pathname === PAY_OFFER_PATH) {
        if (method !== 'POST') throw new HttpError(405, 'Not allowed.');
        send(res, 200, await payOffer(req));
        return;
      }
      if (url.pathname === PAY_STATE_PATH) {
        if (method !== 'GET') throw new HttpError(405, 'Not allowed.');
        send(res, 200, payState(url, req));
        return;
      }
      if (url.pathname === ALIVE_PATH) {
        if (method !== 'GET') throw new HttpError(404, 'Not found.');
        if (alive.size >= MAX_ALIVE) throw new HttpError(429, 'Too many wallet pages are open.');
        // The answer never ends. When the page closes, the connection closes, and that is the signal.
        // It does not go through api(), so it never keeps the key alive.
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.write(': open\n\n');
        const beat = setInterval(() => res.write(': beat\n\n'), ALIVE_BEAT_MS);
        beat.unref();
        // Only the pages that were here before hear it, so it can never reach the newest one, however late it is read.
        if (opts.oneWindow) {
          for (const older of alive) older.write('event: older\ndata: 1\n\n');
          // The page that showed the 24 words empties itself now, so the words that were not saved go too.
          if (alive.size > 0) pending = null;
          pageCount++;
          if (coming > 0) coming--;
        }
        alive.add(res);
        opts.onLive?.(alive.size);
        res.on('close', () => {
          clearInterval(beat);
          if (alive.delete(res)) opts.onLive?.(alive.size);
        });
        return;
      }
      if (isApi) {
        const counts = method === 'POST';
        if (counts && quitting) throw new HttpError(409, 'A newer LMEOW Wallet is starting. Nothing was sent.');
        if (counts) working++;
        try {
          send(res, 200, await api(method, url.pathname, req));
        } finally {
          if (counts) working--;
        }
        return;
      }
      // A browser says when another site asks. Such a site may open the wallet's page in a tab, as the pay link
      // does, and may not load a file of it into its own page. That would tell it that a wallet runs here.
      const site = req.headers['sec-fetch-site'];
      const pageLoad = req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
      if ((site === 'cross-site' || site === 'same-site') && !pageLoad) throw new HttpError(403, 'Requests from other sites are refused.');
      const file = STATIC[url.pathname];
      const skinned = skinFile(skin, url.pathname);
      if ((!file && !skinned) || (method !== 'GET' && method !== 'HEAD')) throw new HttpError(404, 'Not found.');
      const data = skinned ? skinned.body : shippedFile(`wallet/ui/${file}`);
      res.writeHead(200, {
        'content-type': skinned ? skinned.type : TYPES[extname(file)],
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'cross-origin-opener-policy': 'same-origin',
        'x-frame-options': 'DENY',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(method === 'HEAD' ? undefined : data);
    } catch (e) {
      if (e instanceof HttpError) send(res, e.status, { error: e.message });
      // A transfer with no clear answer may have gone out. The page says so in its own words.
      else if (e instanceof UnclearSendError) send(res, 400, { error: e.message, unclear: true });
      else if (e instanceof InputError || e instanceof NodeError) send(res, 400, { error: e.message });
      else if (e instanceof Error && /wallet file/i.test(e.message)) send(res, 400, { error: e.message });
      else send(res, 500, { error: 'Something went wrong inside the wallet. Nothing was sent.' });
    }
  }

  if (opts.payOffer !== undefined) {
    try {
      takeOffer(opts.payOffer);
    } catch {
      // The link is text from outside. Whatever it runs into here, it is dropped, and the wallet starts as it does
      // without one. A link must never be able to keep the wallet from opening.
    }
  }

  const server = createServer((req, res) => {
    // A request or answer that fails on its own socket ends only that request.
    req.on('error', () => {});
    res.on('error', () => {});
    // On every answer, the refusals too: no page of another site may use it.
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    let running: Promise<void>;
    try {
      running = handle(req, res);
    } catch (e) {
      running = Promise.reject(e);
    }
    running.catch(() => closeQuietly(res));
  });
  // Node answers a request it cannot read by itself, for example one with a very long address, and that answer
  // carries none of the wallet's headers. A page of another site could tell from it that a wallet runs here.
  // Such a connection is closed with no answer.
  server.on('clientError', (_e, socket) => socket.destroy());
  server.on('connection', (socket) => socket.on('close', () => given.take(socket)));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  // A later error of the listening socket is written down. It never ends the wallet by itself.
  server.on('error', (e) => console.error(`wallet page server error: ${e.message}`));
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/#k=${token}`,
    port,
    token,
    session,
    server,
    numbersKept: () => given.size,
    working: () => working,
    close: () =>
      new Promise<void>((resolve) => {
        session.lock();
        pending = null;
        held = null;
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
