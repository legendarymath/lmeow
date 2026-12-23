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

export const UI_PORT = 9339;
// Another start of the wallet on this computer asks the running one to show its window again.
export const REOPEN_PATH = '/reopen';
export const REOPEN_HEADER = 'x-lmeow-reopen';
export const REOPEN_GAP_MS = 3000;
// A page with the key holds this request open for as long as it is shown.
export const ALIVE_PATH = '/api/alive';
export const ALIVE_BEAT_MS = 20_000;
export const MAX_ALIVE = 16;
export const IDLE_MS = 10 * 60 * 1000;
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
    if (this.key) {
      wipeKey(this.key);
      this.key = null;
    }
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
}

export interface UiServer {
  url: string;
  port: number;
  token: string;
  session: KeySession;
  server: Server;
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

  let pending: { phrase: string; ask: number[] } | null = null;
  let sendCheck: { id: string; plan: SendPlan; req: { to: string; amount: string; fee: string; memo: string }; expires: number | null } | null = null;
  // A signed transfer whose reply was lost. Until the node answers clearly about it,
  // the wallet only ever sends these same bytes again and signs nothing new.
  let unsettled: { checkId: string; signed: SignedSend; plan: SendPlan; fellBack: boolean } | null = null;

  // Sends the unsettled bytes once more. Returns the result when the node took them.
  async function resendUnsettled(): Promise<{ txid: string; fellBack: boolean } & ReturnType<typeof planView>> {
    const u = unsettled!;
    try {
      const txid = await submitSigned(client, u.signed, { ...opts.submit, attempts: 1 });
      unsettled = null;
      return { txid, fellBack: u.fellBack, ...planView(u.plan) };
    } catch (e) {
      // A clear refusal means the node does not hold these bytes. The send is over.
      if (!(e instanceof UnclearSendError)) unsettled = null;
      throw e;
    }
  }

  const fileAddress = (): string | null => (existsSync(walletFile) ? readKeystore(walletFile).address : null);

  function allowedHosts(): string[] {
    return [`127.0.0.1:${port}`, `localhost:${port}`];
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
    };
  }

  function requireAddress(): string {
    const a = fileAddress();
    if (!a) throw new InputError('There is no wallet yet. Make one or restore one first.');
    return a;
  }

  async function api(method: string, path: string, req: IncomingMessage): Promise<unknown> {
    const body = method === 'POST' ? await readJson(req) : {};
    // The page's quiet background poll must not keep the key alive.
    // Neither does a check that a web page asked for (docs/SPEC.md 13.8 rule 8). Only the holder's presses count.
    const fromPage = path === '/api/send/check' && (body.expires !== undefined || body.network !== undefined);
    if (req.headers['x-wallet-poll'] !== '1' && !fromPage) session.touch();
    if (method === 'GET' && path === '/api/state') return state();

    if (method === 'POST' && path === '/api/create/start') {
      if (existsSync(walletFile)) throw new InputError('A wallet already exists in this file.');
      const phrase = newMnemonic();
      const ask = new Set<number>();
      while (ask.size < CONFIRM_WORDS) ask.add(randomInt(24));
      pending = { phrase, ask: [...ask].sort((a, b) => a - b) };
      return { words: phrase.split(' '), ask: pending.ask.map((i) => i + 1) };
    }
    if (method === 'POST' && path === '/api/create/finish') {
      if (!pending) throw new InputError('Start again. The words shown earlier were thrown away.');
      const typed = (body.words && typeof body.words === 'object' ? body.words : {}) as Record<string, unknown>;
      const words = pending.phrase.split(' ');
      const wrong = pending.ask.filter((i) => normalizePhrase(str(typed[String(i + 1)])) !== words[i]).map((i) => i + 1);
      if (wrong.length) throw new InputError(`Word ${wrong.join(' and word ')} ${wrong.length > 1 ? 'do' : 'does'} not match. Check what you wrote down.`);
      const password = str(body.password);
      checkPassword(password);
      if (password !== str(body.password2)) throw new InputError('The two passwords are different.');
      const file = encryptKeystore(params, pending.phrase, password, scrypt);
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
      sendCheck = null;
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
      const me = requireAddress();
      if (unsettled) {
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
      sendCheck = { id: randomBytes(16).toString('hex'), plan, req: r, expires };
      return { checkId: sendCheck.id, ...planView(plan) };
    }
    if (method === 'POST' && path === '/api/send/confirm') {
      const key = session.use();
      // Pressing send again after a lost reply sends the same signed bytes.
      if (unsettled && str(body.checkId) === unsettled.checkId) return resendUnsettled();
      const check = sendCheck;
      if (!check || str(body.checkId) !== check.id) throw new InputError('This send was not checked, or it expired. Fill in the form again.');
      if (check.expires !== null && nowSec() > check.expires) {
        sendCheck = null;
        throw new InputError('This payment ran out before you pressed Send now. Nothing was sent. Go back to the door page and press the button again.');
      }
      if (check.plan.toSelf && body.confirmSelf !== true) throw new InputError('This is your own address. Tick the box to send to yourself anyway.');
      sendCheck = null;
      const me = requireAddress();
      let sent;
      try {
        sent = await sendNow(params, client, key, me, check.req, check.plan.fee, { ...opts.submit, doorVault });
      } catch (e) {
        if (e instanceof UnclearSendError) unsettled = { checkId: check.id, signed: e.signed, plan: e.plan ?? check.plan, fellBack: e.fellBack };
        throw e;
      }
      return { txid: sent.txid, fellBack: sent.fellBack, ...planView(sent.plan) };
    }
    throw new HttpError(404, 'Not found.');
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const isApi = url.pathname.startsWith('/api/');
    try {
      if (url.pathname === REOPEN_PATH) {
        checkRequest(req, false);
        if (method !== 'POST' || !opts.onReopen) throw new HttpError(404, 'Not found.');
        // Only another program on this computer may ask. A browser always says where a request comes from,
        // and a page of another site cannot send this header without asking first.
        if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined || req.headers[REOPEN_HEADER] !== '1') {
          throw new HttpError(403, 'Requests from pages are refused.');
        }
        const now = clock();
        if (now - lastReopen >= REOPEN_GAP_MS) {
          lastReopen = now;
          opts.onReopen();
        }
        send(res, 200, { wallet: 'lmeow' });
        return;
      }
      checkRequest(req, isApi);
      if (url.pathname === ALIVE_PATH) {
        if (method !== 'GET') throw new HttpError(404, 'Not found.');
        if (alive.size >= MAX_ALIVE) throw new HttpError(429, 'Too many wallet pages are open.');
        // The answer never ends. When the page closes, the connection closes, and that is the signal.
        // It does not go through api(), so it never keeps the key alive.
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.write(': open\n\n');
        const beat = setInterval(() => res.write(': beat\n\n'), ALIVE_BEAT_MS);
        beat.unref();
        alive.add(res);
        opts.onLive?.(alive.size);
        res.on('close', () => {
          clearInterval(beat);
          if (alive.delete(res)) opts.onLive?.(alive.size);
        });
        return;
      }
      if (isApi) {
        send(res, 200, await api(method, url.pathname, req));
        return;
      }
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
      else if (e instanceof InputError || e instanceof NodeError || e instanceof UnclearSendError) send(res, 400, { error: e.message });
      else if (e instanceof Error && /wallet file/i.test(e.message)) send(res, 400, { error: e.message });
      else send(res, 500, { error: 'Something went wrong inside the wallet. Nothing was sent.' });
    }
  }

  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/#k=${token}`,
    port,
    token,
    session,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        session.lock();
        pending = null;
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
