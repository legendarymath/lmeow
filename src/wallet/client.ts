// Small client for the node HTTP API in docs/SPEC.md section 7.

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

  private async call(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await fetch(this.url + path, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch {
      throw new NodeError('unreachable', `The node at ${this.url} is not answering. Start the node, then try again.`);
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new NodeError('bad-response', `The node at ${this.url} sent a reply this wallet cannot read.`);
    }
    const obj = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    if (!res.ok || typeof obj.error === 'string') {
      const code = typeof obj.code === 'string' ? obj.code : `http-${res.status}`;
      throw new NodeError(code, typeof obj.error === 'string' ? obj.error : `The node answered with status ${res.status}.`);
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
    const j = await this.call('/tx', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hex }) });
    if (typeof j.txid !== 'string') throw new NodeError('bad-response', 'The node did not return a transaction id.');
    return j.txid;
  }
}
