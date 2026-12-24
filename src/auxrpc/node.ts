// The bridge's only outgoing connection: the HTTP API of its own LMEOW node (docs/NODE_API.md and
// src/node/api.ts). Every request goes to the one base address from the settings. Redirects are
// refused, so an answer can never send the bridge anywhere else.

export class NodeError extends Error {
  // 0 when no answer came.
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// The node's codes this bridge names in a log line. Any other code, and every message text the
// node sends, stays out of the log: the node's text could imitate a line the operator acts on.
// Every code the node sends, with what it means for a submitted block: taken (the node holds
// it), unclear (the node may or may not have acted), or refused. Codes the node sends only for
// other calls count as refused here. KNOWN_CODES must hold every code of src/node, which
// nodecodes.test.ts reads from the node's own source.
export const SUBMIT_MEANING: Readonly<Record<string, 'taken' | 'unclear' | 'refused'>> = {
  duplicate: 'taken', known: 'taken',
  // busy: a 503, the node has too many long reads now. It says nothing of what was asked.
  busy: 'unclear', internal: 'unclear', pruned: 'unclear', unreachable: 'unclear', 'bad-response': 'unclear', 'too-many-streams': 'unclear',
  // A valid block on a far fork: counted, not stored. Not on the chain, so not taken.
  weighed: 'refused', 'far-fork': 'refused', orphan: 'refused',
  'unknown-template': 'refused', 'bad-template': 'refused', 'template-mismatch': 'refused',
  'invalid-block': 'refused', 'bad-parent': 'refused', 'checkpoint-conflict': 'refused',
  'bad-block': 'refused', 'bad-auxpow': 'refused', 'bad-pow': 'refused', 'bad-header': 'refused', 'bad-work-header': 'refused',
  'bad-chain-id': 'refused', 'bad-difficulty': 'refused', 'bad-target': 'refused', 'bad-version': 'refused', 'bad-extra': 'refused',
  'late-legacy-block': 'refused', 'wrong-network': 'refused', 'too-large': 'refused', 'trailing-bytes': 'refused',
  'bad-encoding': 'refused', 'bad-hex': 'refused', 'bad-json': 'refused', 'bad-request': 'refused', 'bad-method': 'refused',
  'bad-id': 'refused', 'not-found': 'refused', forbidden: 'refused',
  'mempool-full': 'refused', 'insufficient-balance': 'refused', 'low-fee': 'refused', 'wrong-era': 'refused', 'bad-nonce': 'refused',
  'bad-tx': 'refused', 'bad-tx-field': 'refused', 'bad-tx-id': 'refused', 'bad-tx-type': 'refused', 'bad-tx-version': 'refused',
  'bad-address': 'refused', 'bad-key': 'refused', 'bad-mnemonic': 'refused', 'bad-seed': 'refused',
  'bad-cert': 'refused', 'cert-rejected': 'refused', 'bad-checkpoint': 'refused', 'checkpoint-rejected': 'refused', 'checkpoints-closed': 'refused',
};

export const KNOWN_CODES: ReadonlySet<string> = new Set(Object.keys(SUBMIT_MEANING));

export function codeText(code: string): string {
  return KNOWN_CODES.has(code) ? code : 'a code this bridge does not know';
}

// True only for the node's own word that it did not act: a 4xx with a code the table calls
// refused. A code it calls unclear or does not know, or a body that is not the node's JSON (a
// proxy's page, for example), is unknown, and an unknown is never a no.
export function clearRefusal(e: unknown): e is NodeError {
  return e instanceof NodeError && e.status >= 400 && e.status < 500 && Object.hasOwn(SUBMIT_MEANING, e.code) && SUBMIT_MEANING[e.code] === 'refused';
}

// An error as a log line may show it. A node error shows its known code only.
export function errorText(e: unknown): string {
  if (e instanceof NodeError) return e.status === 0 ? 'the node did not answer' : `the node answered ${codeText(e.code)}`;
  return e instanceof Error ? e.message : 'an unknown fault';
}

// True when the node may or may not have acted on the request, or cannot say what it holds. A
// pruned node cannot tell whether an old transaction or block exists, so `pruned` is unclear too.
export function unclear(e: unknown): boolean {
  return e instanceof NodeError && (e.status === 0 || e.status >= 500 || e.code === 'bad-response' || e.code === 'pruned');
}

export interface NodeStatus {
  network: string;
  height: number;
  tipId: string;
  genesisId: string;
  difficulty: string;
  peers: number;
  mempoolSize: number;
  syncing: boolean;
  alarm: string | null;
  hashrateEstimate: number;
  minFeePerByte: string;
  pruned: boolean;
  // Set by the bridge, not the node: the number of this read, given when the read starts.
  readSeq: number;
}

// GET /mining/template with the two fields this release of the node adds.
export interface NodeTemplate {
  templateId: string;
  headerHex: string;
  height: number;
  difficulty: string;
  target: string;
  reward: string;
  txCount: number;
  version: number;
  difficultyUntil: number | null;
}

export interface NodeAuxpow {
  parentHash: string;
  parentVersion: number;
  coinbaseBytes: number;
  treeSize: number;
  chainIndex: number;
  bytes: number;
}

export interface NodeTxJson {
  id: string;
  type: number;
  nonce: number;
  from: string;
  to: string;
  amount: string;
  fee: string;
}

export interface NodeBlock {
  id: string;
  version: number;
  height: number;
  prevId: string;
  txRoot: string;
  timestamp: number;
  difficulty: string;
  miner: string;
  extra: string;
  nonce: string;
  size?: number;
  onBestChain: boolean;
  confirmations: number;
  // Since node round 6: on the best chain and too deep to be replaced (see NodeClient.settle).
  settled?: boolean;
  txIds?: string[];
  txs?: NodeTxJson[];
  pruned?: boolean;
  auxpow?: NodeAuxpow | null;
}

export interface NodeAccount {
  address: string;
  balance: string;
  nonce: number;
  pendingNonce: number;
  keyKnown: boolean;
}

export interface NodeTx {
  tx: NodeTxJson;
  height: number | null;
  confirmations: number;
  settled?: boolean;
  mempool: boolean;
}

export interface NodeHistory {
  address: string;
  txs: { txid: string; height: number; tx: NodeTxJson }[];
  prunedBelow?: number;
}

const TIMEOUT_MS = 15_000;
// For the read that asks whether the node took a block whose answer was lost. Short, so a node
// that hangs leaves room to hand the block over again.
export const HELD_READ_MS = 3_000;
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

// Status reads are numbered in one sequence for the whole process, so reads of two clients of
// the same node compare too.
let reads = 0;

export class NodeClient {
  readonly base: string;
  // The most confirmations shown for a block or transaction the node does not call settled. The
  // bridge sets it to the chain's maxReorgDepth.
  reorgDepth = 10;
  // false once an answer of the node had no settled field: a node older than its round 6.
  servesSettled: boolean | null = null;

  constructor(base: string) {
    const u = new URL(base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('the node address must start with http:// or https://');
    if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) {
      throw new Error('the node address is a scheme, a host and a port only, like http://127.0.0.1:9332');
    }
    this.base = `${u.protocol}//${u.host}`;
  }

  private async req<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = TIMEOUT_MS): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        redirect: 'error',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new NodeError(0, 'unreachable', `the node at ${this.base} did not answer: ${(e as Error).message}`);
    }
    // Counted while it arrives, and cut at the limit: never more than MAX_ANSWER_BYTES in memory.
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_ANSWER_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new NodeError(res.status, 'bad-response', `the node sent more than ${MAX_ANSWER_BYTES} bytes for ${path}`);
          }
          chunks.push(value);
        }
      }
    } catch (e) {
      if (e instanceof NodeError) throw e;
      throw new NodeError(0, 'unreachable', `the node at ${this.base} broke off its answer: ${(e as Error).message}`);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new NodeError(res.status, 'bad-response', `the node sent no JSON for ${path}`);
    }
    if (!res.ok) throw new NodeError(res.status, typeof json?.code === 'string' ? json.code : 'error', typeof json?.error === 'string' ? json.error : `HTTP ${res.status}`);
    return json as T;
  }

  // A number in the status read sequence for a read that is not a status read, such as a
  // template: every status read numbered above it started after it.
  readMark(): number {
    return ++reads;
  }

  async status(): Promise<NodeStatus> {
    const readSeq = ++reads;
    const s = await this.req<NodeStatus>('GET', '/status');
    return { ...s, readSeq };
  }

  // Holds GET /events open and calls `opened` once the node has answered it. Resolves when the
  // stream ends for any reason. The bridge reads nothing from it: a node that restarts ends it.
  async watch(opened: () => void, stop: AbortSignal): Promise<void> {
    try {
      const res = await fetch(this.base + '/events', { redirect: 'error', signal: stop });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        return;
      }
      opened();
      const reader = res.body.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) return;
      }
    } catch {
      return;
    }
  }

  template(miner: string, extraHex: string): Promise<NodeTemplate> {
    return this.req('GET', `/mining/template?miner=${encodeURIComponent(miner)}&extra=${extraHex}`);
  }

  // Resolves with the node's answer. A refusal of the block is an answer too, not an error, and so
  // is a code that means the node holds it. Everything else throws a NodeError and is unclear.
  async submitAux(templateId: string, headerHex: string, auxpowHex: string): Promise<{ accepted: boolean; code?: string; error?: string }> {
    try {
      const r = await this.req<{ accepted?: unknown } | null>('POST', '/mining/submit', { templateId, headerHex, auxpowHex });
      // The node refuses with a 4xx only. A 200 without its accept is not the node's answer.
      if (r?.accepted !== true) throw new NodeError(200, 'bad-response', 'the answer to a submit says neither accepted nor why not');
      return { accepted: true };
    } catch (e) {
      const taken = e instanceof NodeError && e.status >= 400 && e.status < 500 && Object.hasOwn(SUBMIT_MEANING, e.code) && SUBMIT_MEANING[e.code] === 'taken';
      if (e instanceof NodeError && (taken || clearRefusal(e))) return { accepted: false, code: e.code, error: e.message };
      throw e;
    }
  }

  // undefined when the node does not know the block.
  // The confirmations every caller of this client sees. After a long silence blocks come many a
  // second at a cut difficulty, and a run of dozens can still be dropped by most work, so a count
  // of blocks on top proves nothing. Unless the node says settled, at most reorgDepth is shown.
  // An old node without the field: settled means more than reorgDepth, the launch day rule.
  private settle<T extends { confirmations: number; settled?: boolean }>(x: T): T {
    if (typeof x.settled !== 'boolean') this.servesSettled = false;
    else if (this.servesSettled === null) this.servesSettled = true;
    const settled = typeof x.settled === 'boolean' ? x.settled : x.confirmations > this.reorgDepth;
    if (!settled && x.confirmations > this.reorgDepth) x.confirmations = this.reorgDepth;
    // Every caller reads one answer: the node's own, or the launch day rule for an old node.
    x.settled = settled;
    return x;
  }

  async block(key: string, full = false, timeoutMs?: number): Promise<NodeBlock | undefined> {
    try {
      return this.settle(await this.req<NodeBlock>('GET', `/block/${key}${full ? '?full=1' : ''}`, undefined, timeoutMs));
    } catch (e) {
      if (e instanceof NodeError && e.status === 404 && e.code === 'not-found') return undefined;
      throw e;
    }
  }

  account(address: string): Promise<NodeAccount> {
    return this.req('GET', `/account/${address}`);
  }

  async tx(txid: string): Promise<NodeTx | undefined> {
    try {
      return this.settle(await this.req<NodeTx>('GET', `/tx/${txid}`));
    } catch (e) {
      if (e instanceof NodeError && e.status === 404 && e.code === 'not-found') return undefined;
      throw e;
    }
  }

  sendTx(hex: string): Promise<{ txid: string }> {
    return this.req('POST', '/tx', { hex });
  }

  history(address: string, limit: number, before?: number): Promise<NodeHistory> {
    return this.req('GET', `/address/${address}/txs?limit=${limit}${before === undefined ? '' : `&before=${before}`}`);
  }
}
