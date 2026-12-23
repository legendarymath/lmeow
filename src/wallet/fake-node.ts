// Test helper: a tiny stand in for the node HTTP API.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Bytes, Params, Tx } from '../core/index.ts';
import { checkTxEra, fromHex, genesisId, isRelease, minFeeForTx, parseTx, toHex, txId, txSender, txToJson, verifyTxSignature } from '../core/index.ts';

export interface FakeNode {
  url: string;
  balance: bigint;
  nonce: number;
  // The tip height GET /status reports. The next block is height + 1.
  height: number;
  // What GET /status reports as genesisId. undefined leaves the field out.
  genesisIdHex: string | undefined;
  // What GET /account reports.
  keyKnown: boolean;
  // Keys the fake actually holds for type 2 checks. A test can clear it to act out a reorg.
  registry: Map<string, Bytes>;
  minFeePerByte: bigint;
  received: Tx[];
  // Every POST /tx, taken or not.
  posts: number;
  // The next this many answers to POST /tx that would say "taken" are never sent. The fake keeps
  // the transaction and cuts the connection. This covers a transaction it already holds too.
  dropReplies: number;
  // Runs before a POST /tx is judged. A test can move the height here.
  beforeSubmit?: () => void;
  close(): Promise<void>;
}

export async function startFakeNode(params: Params, balance: bigint, nonce: number): Promise<FakeNode> {
  const node: FakeNode = {
    url: '',
    balance,
    nonce,
    height: 10,
    genesisIdHex: toHex(genesisId(params)),
    keyKnown: false,
    registry: new Map(),
    minFeePerByte: params.minFeePerByte,
    received: [],
    posts: 0,
    dropReplies: 0,
    close: async () => {},
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/status') {
      return reply(200, {
        network: params.name,
        height: node.height,
        minFeePerByte: node.minFeePerByte.toString(),
        backupSwitchHeight: params.backupSwitchHeight,
        ...(node.genesisIdHex === undefined ? {} : { genesisId: node.genesisIdHex }),
      });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/account/')) {
      return reply(200, { balance: node.balance.toString(), nonce: node.nonce, pendingNonce: node.nonce + node.received.length, keyKnown: node.keyKnown });
    }
    if (req.method === 'GET' && /^\/address\/[^/]+\/txs$/.test(url.pathname)) {
      const txs = node.received.map((tx) => ({ txid: toHex(txId(tx)), height: 5, tx: txToJson(params, tx) }));
      return reply(200, { txs });
    }
    const taken = (id: string) => {
      if (node.dropReplies > 0) {
        node.dropReplies--;
        res.socket?.destroy();
        return;
      }
      reply(200, { txid: id });
    };
    if (req.method === 'POST' && url.pathname === '/tx') {
      let body = '';
      for await (const c of req) body += c;
      node.posts++;
      node.beforeSubmit?.();
      try {
        const tx = parseTx(fromHex(JSON.parse(body).hex));
        const id = toHex(txId(tx));
        // Like the real node: a transaction it already holds is answered with its id.
        if (node.received.some((t) => toHex(txId(t)) === id)) return taken(id);
        if (isRelease(tx)) return reply(400, { error: 'not a transfer', code: 'bad-tx' });
        try {
          checkTxEra(params, tx, node.height + 1);
        } catch (e) {
          return reply(400, { error: (e as Error).message, code: 'wrong-era' });
        }
        if (node.received.some((t) => t.nonce === tx.nonce)) return reply(400, { error: 'nonce already used', code: 'bad-nonce' });
        const stored = node.registry.get(toHex(txSender(tx)));
        if (tx.type === 2 && !stored) return reply(400, { error: 'no public key is stored', code: 'unknown-key' });
        if (!verifyTxSignature(params, tx, stored)) return reply(400, { error: 'bad signature', code: 'bad-signature' });
        if (tx.fee < minFeeForTx({ ...params, minFeePerByte: node.minFeePerByte }, tx)) return reply(400, { error: 'fee too low', code: 'fee-too-low' });
        if (tx.type === 0) node.registry.set(toHex(txSender(tx)), tx.fromPubKey);
        node.received.push(tx);
        return taken(id);
      } catch (e) {
        return reply(400, { error: (e as Error).message, code: 'bad-tx' });
      }
    }
    reply(404, { error: 'not found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  node.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  node.close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return node;
}
