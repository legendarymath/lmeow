import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import type { Pool } from './pool.ts';
import { SKIN_ICONS, loadSkin, skinFile } from '../skin/skin.ts';

function esc(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function rate(hs: number): string {
  const units = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s'];
  let i = 0;
  while (hs >= 1000 && i < units.length - 1) {
    hs /= 1000;
    i++;
  }
  return `${hs < 10 ? hs.toFixed(2) : hs < 100 ? hs.toFixed(1) : Math.round(hs)} ${units[i]}`;
}

function ago(ts: number): string {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function short(hex: string): string {
  return hex.length > 20 ? `${hex.slice(0, 10)}..${hex.slice(-6)}` : hex;
}

// Ids and addresses are set in the mono face, like everywhere else on the site.
function mono(hex: string): string {
  return `<span class="mono">${esc(short(hex))}</span>`;
}

function table(head: string[], rows: string[][]): string {
  return `<table class="stack"><thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c, i) => (c.startsWith('<td') ? c.replace('<td', `<td data-label="${head[i]}"`) : `<td data-label="${head[i]}">${c}</td>`)).join('')}</tr>`)
    .join('')}</tbody></table>`;
}

export function renderPage(st: Record<string, any>, host: string): string {
  const blocks = st.recentBlocks as any[];
  const payouts = st.recentPayouts as any[];
  const miners = st.miners as any[];
  const counts = st.blocks as Record<string, number>;
  const blockRows = blocks.length
    ? table(
        ['Height', 'State', 'Reward', 'Found', 'Block id'],
        blocks.map((b) => {
          const cls = b.status === 'credited' ? 'ok' : b.status === 'orphaned' ? 'bad' : 'wait';
          const label = b.status === 'pending' ? `maturing, ${b.confirmations} of ${st.confirmations}` : b.status === 'credited' ? 'paid out' : b.status;
          return [String(b.height), `<td class="${cls}">${esc(label)}</td>`, `${esc(b.reward)} LMEOW`, ago(b.foundAt), mono(b.id)];
        }),
      )
    : '<p class="empty">No blocks found yet.</p>';
  const payoutRows = payouts.length
    ? table(
        ['To', 'Amount', 'State', 'When', 'Transaction'],
        payouts.map((p) => [mono(p.address), `${esc(p.amount)} LMEOW`, esc(p.status), ago(p.createdAt), mono(p.txid)]),
      )
    : '<p class="empty">Nothing paid out yet.</p>';
  const minerRows = miners.length
    ? table(
        ['Address', 'Connections', 'Hashrate', 'Unpaid'],
        miners.map((m) => [mono(m.address), String(m.workers.length), rate(m.hashrate), `${esc(m.balance)} LMEOW`]),
      )
    : '<p class="empty">Nobody is mining here right now.</p>';
  const total = counts.credited + counts.pending + counts.orphaned;
  const nodeAge = st.nodeOkAt ? Math.floor(Date.now() / 1000) - st.nodeOkAt : null;
  const nodeDown = nodeAge === null || nodeAge > 15;
  const verdict = nodeDown
    ? `<p class="verdict down long">${st.nodeOkAt ? `The pool has not heard from its node for ${ago(st.nodeOkAt).replace(' ago', '')}.` : 'The pool has not reached its node yet.'} Nothing below is live until the node answers.</p>`
    : st.minersOnline > 0
      ? `<p class="verdict">${st.minersOnline === 1 ? 'One miner is connected.' : `${st.minersOnline} miners are connected.`}</p>`
      : '<p class="verdict idle">No miners are connected.</p>';

  const brand = '<img src="/skin/icon.png" width="44" height="45" alt=""><img src="/skin/wordmark.svg" alt="LMEOW" width="119" height="22">';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#080814">
<meta http-equiv="refresh" content="30"><title>LMEOW pool, ${esc(st.network)}</title>
<link rel="icon" href="/skin/icon.png" type="image/png">
<link rel="preload" href="/skin/fonts/space-grotesk-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/skin/skin.css"></head>
<body class="mining">
${SKIN_ICONS}
<a class="skip" href="#content">Skip to content</a>
<header class="mast"><div class="nav-inner">
<a class="brand" href="/" aria-label="LMEOW pool">${brand}</a>
<span class="chip">${esc(st.network)}</span>
</div></header>
<main id="content">
<section class="band band-foundry"><div class="wrap band-inner">
<div class="tag">Mining pool</div>
<h1 class="visually-hidden">LMEOW pool</h1>
${verdict}
<p class="note">Hashrate is the share work of the last ${Math.round(st.hashrateWindowSeconds / 60) || 1} min. This page reloads every 30 s.</p>
</div></section>
<section class="metrics"><div class="wrap meters">
<div class="fact"><span class="label">Pool hashrate</span><span class="value">${rate(st.hashrate)}</span></div>
<div class="fact"><span class="label">Miners online</span><span class="value">${st.minersOnline}</span><span class="note">${st.workersOnline === 1 ? '1 connection' : `${st.workersOnline} connections`}</span></div>
<div class="fact"><span class="label">Blocks found</span><span class="value">${total}</span><span class="note">${counts.credited} paid out, ${counts.pending} maturing, ${counts.orphaned} orphaned</span></div>
<div class="fact"><span class="label">Chain height</span><span class="value">${st.height ?? 'unknown'}</span></div>
<div class="fact"><span class="label">Network difficulty</span><span class="value">${esc(st.networkDifficulty ?? 'unknown')}</span></div>
</div></section>

<section class="part"><div class="wrap">
<h2>Miners</h2>
${minerRows}

<h2>Blocks</h2>
${blockRows}

<h2>Payouts</h2>
${payoutRows}
</div></section>

<section class="part grid-skin"><div class="wrap">
<h2>Connect</h2>
<p>This is a Stratum pool for Scrypt miners. Point your mining machine or program at this address.</p>
<div class="contract"><code>stratum+tcp://${esc(host)}:${st.minerPort}</code></div>
<p>The username is your own ${esc(st.network)} address, optionally followed by a dot and a worker name, for example <code>${esc(st.network === 'main' ? 'lmeow' : st.network === 'testnet' ? 'tlmeow' : 'rlmeow')}1...address.rig1</code>. Any password works. Rewards go to that address.</p>
<p>The pool keeps ${esc(st.feePercent)}% of each block. The rest is split by work: the newest shares before the block, counted back until their work adds up to ${esc(st.pplnsBlocks)} times the work of that block, each paid for the work it stands for. Cheap shares cannot push out other miners, because only real work fills the window. The block is paid once it is ${esc(st.confirmations)} blocks deep and the node calls it settled. Orphaned blocks pay nobody. When your unpaid balance reaches ${esc(st.payoutThreshold)} LMEOW it is sent as an ordinary transfer, minus the network fee of ${esc(st.payoutTxFee)} LMEOW. The fee is 1,000 paws per byte of the transfer. The pool's first transfer ever carries its public key and costs ${esc(st.firstPayoutTxFee)} LMEOW. Every transfer after it costs ${esc(st.repeatPayoutTxFee)} LMEOW.</p>
<p>New connections start at share difficulty ${esc(st.startDifficulty)} in the Scrypt convention, and each connection is adjusted to about one share every ${esc(st.shareTargetSeconds)} s. Raw numbers are at <a href="/stats">/stats</a>.</p>
</div></section>
</main>
<footer><div class="nav-inner">
<a class="brand" href="/" aria-label="LMEOW pool">${brand}</a>
<p>Stratum pool for LMEOW. The numbers on this page come from the pool and its node.</p>
</div></footer>
</body></html>`;
}

// The path of a request target, or null when it is not one this page serves. Round 9 (F1): no
// new URL on outside input. new URL threw on targets such as "//" or "//[" inside the handler,
// and that stopped the whole pool process. The path is the text before the first "?". It must
// start with one "/" followed by something other than "/" or "\\", and be at most 512 long.
export function requestPath(target: string | undefined): string | null {
  if (typeof target !== 'string') return null;
  const q = target.indexOf('?');
  const path = q === -1 ? target : target.slice(0, q);
  if (path.length === 0 || path.length > 512 || path[0] !== '/') return null;
  if (path.length > 1 && (path[1] === '/' || path[1] === '\\')) return null;
  return path;
}

function answer400(res: ServerResponse): void {
  try {
    if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
    res.end('{"error":"bad request"}');
  } catch {
    // The answer itself failed (the link is gone). Drop the connection, never throw.
    try {
      res.destroy();
    } catch {
      // nothing left to do
    }
  }
}

// The two answers that read the ledger are kept for STATUS_REST times as long as they took to make, so
// however often strangers ask, making them takes at most about 5 percent of the pool's one thread. A
// quick answer is as good as fresh, a slow one is at most STATUS_MAX_MS old.
const STATUS_REST = 19;
const STATUS_MAX_MS = 10_000;

export function restful<T>(make: () => T, clock: () => number = () => performance.now()): () => T {
  let kept: { value: T; until: number } | null = null;
  return () => {
    const a = clock();
    if (kept !== null && a < kept.until) return kept.value;
    const value = make();
    const b = clock();
    kept = { value, until: b + Math.min(STATUS_MAX_MS, STATUS_REST * (b - a)) };
    return value;
  };
}

// Stands for the host of the request in the kept page.
const HOST_MARK = '@@LMEOW-HOST@@';

export function startStatusServer(pool: Pool, host: string, port: number, log: (line: string) => void = () => {}): Promise<Server> {
  const skin = loadSkin();
  const statsText = restful(() => JSON.stringify(pool.stats()));
  const page = restful(() => renderPage(pool.stats(), HOST_MARK));
  const server = createServer((req, res) => {
    try {
      const path = requestPath(req.url);
      if (path === null) {
        answer400(res);
        return;
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'application/json' }).end('{"error":"GET only"}');
        return;
      }
      const file = skinFile(skin, path);
      if (file) {
        res.writeHead(200, { 'content-type': file.type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' }).end(file.body);
        return;
      }
      if (path === '/stats') {
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }).end(statsText());
        return;
      }
      if (path === '/') {
        const shown = (req.headers.host ?? host).replace(/:\d+$/, '');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page().split(HOST_MARK).join(esc(shown)));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}');
    } catch (e) {
      log(`status page request failed, answered 400: ${(e as Error)?.message ?? String(e)}`);
      answer400(res);
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      // Round 9 (F1 sweep): an 'error' on the listening server with no listener would throw and stop the process.
      server.on('error', (e) => log(`status server error: ${e.message}`));
      resolve(server);
    });
  });
}
