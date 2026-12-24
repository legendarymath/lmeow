export class NodeError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface TemplateJson {
  templateId: string;
  headerHex: string;
  height: number;
  difficulty: string;
  reward: string;
  // Sent by nodes from the guard release on. A number of seconds, or null.
  difficultyUntil?: number | null;
}

// The node's own 503 while too many long requests run (src/node/api.ts, WorkLane): its JSON with an error
// text and the code busy. The node lives and did nothing with the request. Anything else is not busy.
function isBusy(status: number, json: any): boolean {
  return status === 503 && json !== null && typeof json === 'object' && json.code === 'busy' && typeof json.error === 'string';
}

export class NodeClient {
  private base: string;
  // Round 9 (L1): called when a request gets no answer (refused, reset, timeout), a 5xx or an answer
  // that is not JSON. Each of these can be a restart of the node, which drops every template.
  // The node's own busy answer is the one 5xx that says nothing of a restart. It is still thrown, so
  // no caller takes it for an answer, and the read is made again at the caller's next step.
  onFailedRead: () => void = () => {};
  constructor(base: string) {
    this.base = base;
  }

  private async req(method: string, path: string, body?: unknown): Promise<any> {
    let res: Response;
    let text: string;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      text = await res.text();
    } catch (e) {
      this.onFailedRead();
      throw e;
    }
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      this.onFailedRead();
      throw new NodeError(res.status, 'bad-response', `node sent non JSON for ${path}: ${text.slice(0, 120)}`);
    }
    if (isBusy(res.status, json)) throw new NodeError(503, 'busy', `the node is busy, try again: ${json.error}`);
    if (res.status >= 500) this.onFailedRead();
    if (!res.ok) throw new NodeError(res.status, json?.code ?? 'error', json?.error ?? `HTTP ${res.status}`);
    return json;
  }

  status(): Promise<{ height: number; tipId: string; difficulty: string; pruned?: unknown }> {
    return this.req('GET', '/status');
  }

  template(minerAddress: string): Promise<TemplateJson> {
    return this.req('GET', `/mining/template?miner=${encodeURIComponent(minerAddress)}`);
  }

  submit(templateId: string, headerHex: string): Promise<{ accepted: boolean; blockId?: string; error?: string; code?: string }> {
    return this.req('POST', '/mining/submit', { templateId, headerHex }).catch((e) => {
      // Round 9 (F3): only a clear answer of the node is a refusal. A 5xx or an answer that is not
      // JSON (a proxy in between) is an unknown, as a timeout is.
      if (e instanceof NodeError && e.status >= 400 && e.status < 500 && e.code !== 'bad-response') return { accepted: false, error: `${e.code}: ${e.message}`, code: e.code };
      throw e;
    });
  }

  async blockIdAt(height: number): Promise<string | null> {
    return (await this.blockAt(height))?.id ?? null;
  }

  // settled is sent by nodes from node round 6 on: on the best chain and under a signed
  // checkpoint, or deep enough by the node's own rule that replacing it needs twice the work.
  async blockAt(height: number): Promise<{ id: string; confirmations: number; settled?: unknown } | null> {
    try {
      const b = await this.req('GET', `/block/${height}`);
      return { id: b.id as string, confirmations: Number(b.confirmations ?? 0), settled: b.settled };
    } catch (e) {
      if (e instanceof NodeError && e.status === 404) return null;
      throw e;
    }
  }

  account(address: string): Promise<{ balance: string; nonce: number; pendingNonce: number; keyKnown: boolean }> {
    return this.req('GET', `/account/${address}`);
  }

  async tx(txid: string): Promise<{ height: number | null; confirmations: number; settled?: unknown } | null> {
    try {
      return await this.req('GET', `/tx/${txid}`);
    } catch (e) {
      if (e instanceof NodeError && e.status === 404) return null;
      throw e;
    }
  }

  // As tx, but tells a transaction the node never saw from one it pruned.
  async txLookup(txid: string): Promise<{ state: 'found'; height: number | null; confirmations: number; settled?: unknown } | { state: 'missing' | 'pruned' }> {
    try {
      const t = await this.req('GET', `/tx/${txid}`);
      return { state: 'found', height: t.height ?? null, confirmations: t.confirmations ?? 0, settled: t.settled };
    } catch (e) {
      if (e instanceof NodeError && e.status === 404) return { state: e.code === 'pruned' ? 'pruned' : 'missing' };
      throw e;
    }
  }

  sendTx(hex: string): Promise<{ txid: string }> {
    return this.req('POST', '/tx', { hex });
  }
}
