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
}

export class NodeClient {
  private base: string;
  constructor(base: string) {
    this.base = base;
  }

  private async req(method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(this.base + path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new NodeError(res.status, 'bad-response', `node sent non JSON for ${path}: ${text.slice(0, 120)}`);
    }
    if (!res.ok) throw new NodeError(res.status, json.code ?? 'error', json.error ?? `HTTP ${res.status}`);
    return json;
  }

  status(): Promise<{ height: number; tipId: string; difficulty: string }> {
    return this.req('GET', '/status');
  }

  template(minerAddress: string): Promise<TemplateJson> {
    return this.req('GET', `/mining/template?miner=${encodeURIComponent(minerAddress)}`);
  }

  submit(templateId: string, headerHex: string): Promise<{ accepted: boolean; blockId?: string; error?: string }> {
    return this.req('POST', '/mining/submit', { templateId, headerHex }).catch((e) => {
      if (e instanceof NodeError) return { accepted: false, error: `${e.code}: ${e.message}` };
      throw e;
    });
  }

  async blockIdAt(height: number): Promise<string | null> {
    try {
      const b = await this.req('GET', `/block/${height}`);
      return b.id as string;
    } catch (e) {
      if (e instanceof NodeError && e.status === 404) return null;
      throw e;
    }
  }

  account(address: string): Promise<{ balance: string; nonce: number; pendingNonce: number; keyKnown: boolean }> {
    return this.req('GET', `/account/${address}`);
  }

  async tx(txid: string): Promise<{ height: number | null; confirmations: number } | null> {
    try {
      return await this.req('GET', `/tx/${txid}`);
    } catch (e) {
      if (e instanceof NodeError && e.status === 404) return null;
      throw e;
    }
  }

  sendTx(hex: string): Promise<{ txid: string }> {
    return this.req('POST', '/tx', { hex });
  }
}
