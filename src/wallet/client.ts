// Small client for the node HTTP API in docs/SPEC.md section 7.
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { createSecureContext, rootCertificates } from 'node:tls';
import type { SecureContext } from 'node:tls';

let trusted: SecureContext | null = null;

// Every request of the wallet to another computer starts here. The environment changes nothing about it.
// NODE_TLS_REJECT_UNAUTHORIZED: the certificate is always checked.
// NODE_EXTRA_CA_CERTS, SSL_CERT_FILE and the system's own list: only the authorities built into Node count.
// HTTPS_PROXY and the like: an agent made here uses no proxy. Node's own fetch can be told to use one.
// A redirect is not followed.
export function openRequest(url: string, o: RequestOptions, on: (res: IncomingMessage) => void): ClientRequest {
  if (!url.startsWith('https:')) return httpRequest(url, { ...o, agent: new HttpAgent() }, on);
  trusted ??= createSecureContext({ ca: [...rootCertificates] });
  return httpsRequest(url, { ...o, agent: new HttpsAgent(), secureContext: trusted, rejectUnauthorized: true } as RequestOptions, on);
}

// The most bytes of one reply that are read. The largest real one is 50 rows of history whose transfers all have
// backup signatures, about 1.7 million bytes. A longer reply is no reply, and for a send it leaves open what happened.
export const MAX_REPLY = 8 * 1024 * 1024;

interface Post {
  type: string;
  body: string;
}

export class NodeError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'NodeError';
    this.code = code;
  }
}

export interface AccountInfo {
  balance: bigint;
  nonce: number;
  pendingNonce: number;
  keyKnown: boolean;
}

export interface HistoryItem {
  txid: string;
  height: number | null;
  from: string;
  to: string;
  amount: bigint;
  fee: bigint;
  memo: string;
}

function toBig(v: unknown, name: string): bigint {
  if (typeof v === 'bigint') return v;
  if ((typeof v === 'string' && /^\d+$/.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) return BigInt(v);
  throw new NodeError('bad-response', `The node sent an unreadable ${name}.`);
}

function memoText(hex: unknown): string {
  if (typeof hex !== 'string' || hex === '' || !/^([0-9a-f]{2})+$/i.test(hex)) return '';
  return Buffer.from(hex, 'hex').toString('utf8');
}

export class NodeClient {
  readonly url: string;
  readonly timeoutMs: number;

  constructor(url: string, timeoutMs = 8000) {
    this.url = url.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
  }

  private async call(path: string, post?: Post): Promise<Record<string, unknown>> {
    let res: IncomingMessage;
    try {
      res = await new Promise<IncomingMessage>((resolve, reject) => {
        const headers: Record<string, string | number> = { accept: '*/*', 'user-agent': 'node' };
        if (post) {
          headers['content-type'] = post.type;
          headers['content-length'] = Buffer.byteLength(post.body);
        }
        const req = openRequest(this.url + path, { method: post ? 'POST' : 'GET', headers, signal: AbortSignal.timeout(this.timeoutMs) }, resolve);
        req.on('error', reject);
        req.end(post?.body);
      });
    } catch {
      throw new NodeError('unreachable', `The node at ${this.url} is not answering. Start the node, then try again.`);
    }
    let body: unknown;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of res) {
        size += (c as Buffer).length;
        if (size > MAX_REPLY) throw new Error('too long');
        chunks.push(c as Buffer);
      }
      body = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
    } catch {
      throw new NodeError('bad-response', `The node at ${this.url} sent a reply this wallet cannot read.`);
    }
    const status = res.statusCode ?? 0;
    const obj = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    if (status < 200 || status > 299 || typeof obj.error === 'string') {
      const code = typeof obj.code === 'string' ? obj.code : `http-${status}`;
      throw new NodeError(code, typeof obj.error === 'string' ? obj.error : `The node answered with status ${status}.`);
    }
    return obj;
  }

  async status(): Promise<Record<string, unknown>> {
    return this.call('/status');
  }

  // Paws per transaction byte from GET /status, or null when the node does not say.
  async feeRate(): Promise<bigint | null> {
    try {
      const v = (await this.status()).minFeePerByte;
      return typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : null;
    } catch {
      return null;
    }
  }

  async account(address: string): Promise<AccountInfo> {
    const j = await this.call(`/account/${encodeURIComponent(address)}`);
    const a = (j.account && typeof j.account === 'object' ? j.account : j) as Record<string, unknown>;
    const nonce = Number(toBig(a.nonce ?? 0, 'nonce'));
    const pendingNonce = a.pendingNonce === undefined ? nonce : Number(toBig(a.pendingNonce, 'pending nonce'));
    return { balance: toBig(a.balance ?? 0, 'balance'), nonce, pendingNonce, keyKnown: a.keyKnown === true };
  }

  async history(address: string, limit = 50): Promise<HistoryItem[]> {
    const j = (await this.call(`/address/${encodeURIComponent(address)}/txs?limit=${limit}`)) as unknown;
    const o = j as Record<string, unknown>;
    const list = Array.isArray(j) ? j : Array.isArray(o.txs) ? o.txs : Array.isArray(o.history) ? o.history : Array.isArray(o.items) ? o.items : [];
    return (list as Record<string, unknown>[]).map((item) => {
      const t = (item.tx && typeof item.tx === 'object' ? item.tx : item) as Record<string, unknown>;
      const height = item.height ?? t.height;
      return {
        txid: String(item.txid ?? t.id ?? t.txid ?? ''),
        height: typeof height === 'number' ? height : typeof height === 'string' && /^\d+$/.test(height) ? Number(height) : null,
        from: String(t.from ?? ''),
        to: String(t.to ?? ''),
        amount: toBig(t.amount ?? 0, 'amount'),
        fee: toBig(t.fee ?? 0, 'fee'),
        memo: memoText(t.memo),
      };
    });
  }

  async submit(hex: string): Promise<string> {
    const j = await this.call('/tx', { type: 'application/json', body: JSON.stringify({ hex }) });
    if (typeof j.txid !== 'string') throw new NodeError('bad-response', 'The node did not return a transaction id.');
    return j.txid;
  }
}
