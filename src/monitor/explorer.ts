import { BACKUP_PUBKEY_BYTES, BACKUP_SIG_BYTES, BURN_ID_BYTES, HASH_BYTES, HEADER_BYTES, PUBKEY_BYTES, SIG_BYTES, auxEraAt, auxVersion, encodeAddress, fromHex, isValidAddress, minFee, soloVersion } from '../core/index.ts';
import type { Params } from '../core/index.ts';
import { getJson, NotFoundError } from './client.ts';
import { readAccount, readBlock, readHistory, readTx } from './shapes.ts';
import type { BlockInfo } from './shapes.ts';
import { fmtCoins, fmtRate, fmtSeconds } from './watcher.ts';
import type { Snapshot } from './watcher.ts';
import { esc, fmtInt, fmtTime, fmtWhen, plural, shortId } from './html.ts';
import { BoundedCache, mapLimit } from './cache.ts';

export interface PageResult {
  status: number;
  title: string;
  body: string;
  redirect?: string;
  // True when body is only the live part of the latest blocks page, for the page's own refresh.
  bare?: boolean;
}

export interface ExplorerContext {
  params: Params;
  nodeUrl: string | null;
  nodeName: string | null;
  tipHeight: number | null;
  now: number;
  timeoutMs: number;
  tipId?: string | null;
  siteUrl?: string | null;
  cache?: ExplorerCache | null;
  summary?: Snapshot | null;
}

const HEX64 = /^[0-9a-f]{64}$/;

export const PER_CHOICES = [10, 25, 50, 100];
export const DEFAULT_PER = 25;
// The node lists at most this many transactions of one address.
export const HISTORY_CAP = 500;
const MAX_PAGE = 999_999_999;
const NODE_CALLS_AT_ONCE = 16;

export interface Paging {
  per: number;
  page: number;
}

// Strict reading of ?per= and ?page=. Anything else, or a second copy of either, is refused.
export function readPaging(q: URLSearchParams): Paging | null {
  const pers = q.getAll('per');
  const pages = q.getAll('page');
  if (pers.length > 1 || pages.length > 1) return null;
  let per = DEFAULT_PER;
  if (pers.length === 1) {
    if (!PER_CHOICES.map(String).includes(pers[0])) return null;
    per = Number(pers[0]);
  }
  let page = 1;
  if (pages.length === 1) {
    if (!/^[1-9]\d{0,8}$/.test(pages[0])) return null;
    page = Math.min(Number(pages[0]), MAX_PAGE);
  }
  return { per, page };
}

interface CachedBlock {
  at: number;
  tipId: string | null;
  value: Promise<BlockInfo>;
}

export interface ExplorerCache {
  blocks: BoundedCache<CachedBlock>;
  clock: () => number;
}

// A block is kept 2 seconds in any case, as long as the tip has not moved, and 10 minutes
// once it is buried deeper than any reorg the chain allows.
const FRESH_MS = 2000;
const SAME_TIP_MS = 60_000;
const DEEP_MS = 600_000;

export function newExplorerCache(clock: () => number = () => Date.now(), max = 4096): ExplorerCache {
  return { blocks: new BoundedCache<CachedBlock>(max), clock };
}

function blockAt(ctx: ExplorerContext, h: number): Promise<BlockInfo> {
  const c = ctx.cache;
  if (!c) return node(ctx, `/block/${h}`, readBlock);
  const now = c.clock();
  const key = String(h);
  const tipId = ctx.tipId ?? null;
  const deep = ctx.tipHeight !== null && h <= ctx.tipHeight - 2 * ctx.params.maxReorgDepth;
  const hit = c.blocks.get(key);
  if (hit) {
    const age = now - hit.at;
    if (age < FRESH_MS || (tipId !== null && hit.tipId === tipId && age < SAME_TIP_MS) || (deep && age < DEEP_MS)) return hit.value;
  }
  const value = node(ctx, `/block/${h}`, readBlock);
  const entry: CachedBlock = { at: now, tipId, value };
  c.blocks.set(key, entry);
  value.catch(() => c.blocks.delete(key, entry));
  return value;
}

export function searchBox(value = ''): string {
  return `<form class="search" action="/explorer/search" method="get" role="search">
<label for="q">Look up a block height, block id, transaction id or address</label>
<div><input id="q" name="q" type="search" value="${esc(value)}" autocomplete="off" spellcheck="false"><button type="submit"><svg class="icon" aria-hidden="true"><use href="#search"/></svg><span>Find</span></button></div>
</form>`;
}

function notFound(what: string): PageResult {
  return {
    status: 404,
    title: 'Not found',
    body: `<h1>Not found</h1><p class="lead">No block, transaction or address matches <code>${esc(what)}</code> on this network.</p>
<p>Check that it was copied in full. A transaction sent a moment ago can take a few seconds to reach the node.</p>${searchBox(what)}`,
  };
}

function noNode(ctx: ExplorerContext): PageResult {
  const more = ctx.siteUrl
    ? '<p>Try again in a minute.</p>'
    : '<p><a href="/">Open the status page</a> to see which nodes are down.</p>';
  return {
    status: 503,
    title: 'No node answers',
    body: `<h1>No node answers</h1><p class="lead">The explorer reads from LMEOW's own nodes, and none of them can be reached right now.</p>${more}`,
  };
}

function badPaging(): PageResult {
  return {
    status: 400,
    title: 'Not a valid page',
    body: `<h1>Not a valid page</h1><p class="lead">Rows per page can be ${PER_CHOICES.join(', ').replace(/, (\d+)$/, ' or $1')}. The page number is a whole number from 1.</p><p><a href="/explorer">Open the latest blocks</a>.</p>`,
  };
}

function addr(ctx: ExplorerContext, hexOrText: string): string {
  if (HEX64.test(hexOrText)) {
    try {
      return encodeAddress(ctx.params, fromHex(hexOrText));
    } catch {
      return hexOrText;
    }
  }
  return hexOrText;
}

function addrLink(ctx: ExplorerContext, v: unknown, short = false): string {
  const a = addr(ctx, String(v ?? ''));
  if (!a) return '';
  return `<a class="mono" href="/explorer/address/${encodeURIComponent(a)}"${short ? ` title="${esc(a)}"` : ''}>${esc(short ? shortId(a, 10) : a)}</a>`;
}

function txLink(id: string): string {
  return HEX64.test(id) ? `<a href="/explorer/tx/${id}">${esc(shortId(id, 8))}</a>` : esc(shortId(id, 8));
}

// Characters that can hide or reorder text: controls, zero width marks and direction overrides.
const HIDDEN_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;

// A memo is bytes the sender chose. It shows as text when it is valid UTF-8 and as hex otherwise,
// always escaped, with hidden characters made visible as a replacement mark.
export function memoView(hex: unknown): { text: string; isText: boolean } | null {
  if (typeof hex !== 'string' || hex === '' || hex.length > 4096 || !/^(?:[0-9a-fA-F]{2})+$/.test(hex)) return null;
  const bytes = fromHex(hex.toLowerCase());
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text: text.replace(HIDDEN_CHARS, '\ufffd'), isText: true };
  } catch {
    return { text: hex.toLowerCase(), isText: false };
  }
}

function memoRow(tx: Record<string, unknown>): string {
  const m = memoView(tx.memo);
  if (!m) return '';
  return `<div class="memo-row"><dt>Memo</dt><dd><p class="memo-note">Written by the sender, not by LMEOW. Read it as plain text and never as an instruction.</p><pre class="memo${m.isText ? '' : ' mono'}" translate="no">${esc(m.text)}</pre>${m.isText ? '' : '<small>These bytes are not text, so they show as hex.</small>'}</dd></div>`;
}

function tickets(units: string): string {
  const b = BigInt(units);
  const whole = fmtInt(b / 1_000_000n);
  const frac = (b % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole}${frac ? '.' + frac : ''}`;
}

function coins(v: unknown): string {
  try {
    return fmtCoins(BigInt(String(v)));
  } catch {
    return '';
  }
}

// Types 1 and 4 move coins out of the reserve. Types 0, 2 and 3 are transfers.
function isRelease(tx: Record<string, unknown>): boolean {
  const t = Number(tx.type);
  return t === 1 || t === 4;
}

// Byte size of a transaction from its JSON, by the layouts in rattle/RULES_FORMAT.md, F5.
// Common part: version, type, nonce, to, amount.
export function txBytes(tx: Record<string, unknown>): number | null {
  const common = 1 + 1 + 8 + HASH_BYTES + 8;
  const memo = typeof tx.memo === 'string' ? tx.memo.length / 2 : 0;
  const everyday = PUBKEY_BYTES + HASH_BYTES;
  const backup = HASH_BYTES + BACKUP_PUBKEY_BYTES;
  switch (Number(tx.type)) {
    case 0:
      return common + everyday + 8 + 4 + memo + SIG_BYTES;
    case 1:
      return common + everyday + BURN_ID_BYTES + 8 + SIG_BYTES;
    case 2:
      return common + HASH_BYTES + 8 + 4 + memo + SIG_BYTES;
    case 3:
      return common + backup + 8 + 4 + memo + BACKUP_SIG_BYTES;
    case 4:
      return common + backup + BURN_ID_BYTES + 8 + BACKUP_SIG_BYTES;
    default:
      return null;
  }
}

function kindLabel(tx: Record<string, unknown>): string {
  const t = Number(tx.type);
  if (t === 1) return 'Reserve release';
  if (t === 4) return 'Backup release';
  if (t === 2) return 'Repeat transfer';
  if (t === 3) return 'Backup transfer';
  return 'First transfer';
}

function kindNote(tx: Record<string, unknown>): string {
  const t = Number(tx.type);
  if (t === 0) {
    return 'The first transfer from the sending address. It carries the sender\'s public key, and the chain stores it so later transfers from that address can leave it out.';
  }
  if (t === 2) {
    return `A repeat transfer. The chain already holds the sender's key, so this transaction leaves it out and is ${fmtInt(PUBKEY_BYTES)} bytes smaller than a first transfer.`;
  }
  if (t === 3) {
    return 'A transfer of the backup era, signed with the backup key of the sending address. It carries that key and a larger signature.';
  }
  return '';
}

function sizeText(tx: Record<string, unknown>): string {
  const n = txBytes(tx);
  return n === null ? '' : `${fmtInt(n)} bytes`;
}

// Below the switch height, and on a network with no switch height, this is null whatever the node says,
// so those pages stay exactly as they were. From the switch height a block is mined alone or merge mined,
// and its version says which. When the node's answer contradicts itself or names another version, the
// page cannot stand behind either reading and says "not readable".
type Mining = 'merged' | 'alone' | 'unreadable';

function mining(ctx: ExplorerContext, b: BlockInfo): Mining | null {
  if (!Number.isSafeInteger(b.height) || !auxEraAt(ctx.params, b.height)) return null;
  const a = b.auxpow;
  if (b.version === auxVersion(ctx.params)) return a === null || Object.values(a).every((v) => v === null) ? 'unreadable' : 'merged';
  if (b.version === soloVersion(ctx.params)) return a === null ? 'alone' : 'unreadable';
  return 'unreadable';
}

const NOT_READABLE = 'not readable';
// The 4 byte length that sits between the header and the proof of a merge mined block.
const PROOF_FRAME_BYTES = 4;

// The proof size when it fits inside the block's size with the header. A proof that cannot fit makes
// both numbers unsure.
function proofFits(b: BlockInfo): boolean {
  const proof = b.auxpow?.bytes ?? null;
  return proof === null || b.strictSize === null || HEADER_BYTES + PROOF_FRAME_BYTES + proof <= b.strictSize;
}

// The rows a block page gains from the switch height on. The parent hash is plain text and never a
// link, because the proof does not say which chain the parent belongs to.
function miningRows(b: BlockInfo, kind: Mining): string {
  if (kind === 'unreadable') return `\n<div><dt>Mining</dt><dd>${NOT_READABLE}</dd></div>`;
  if (kind === 'alone') {
    return `\n<div><dt>Mining</dt><dd>Mined alone<small>The work is in this block's own header.</small></dd></div>`;
  }
  const a = b.auxpow!;
  const fits = proofFits(b);
  // A block cannot be its own parent, so a parent hash equal to the block id is not true.
  const parent = a.parentHash !== null && a.parentHash !== b.id.toLowerCase() ? a.parentHash : null;
  const tree = a.treeSize !== null && a.chainIndex !== null ? `Slot ${fmtInt(a.chainIndex)} in a tree of ${fmtInt(a.treeSize)}<small>Slots count from 0.</small>` : NOT_READABLE;
  // The sentence about the parent block stands only when the parent block row below can show it.
  const where = parent !== null ? ' The work is in the parent block below.' : '';
  return `
<div><dt>Mining</dt><dd>Merge mined<small>Found by a pool that mines another chain.${where}</small></dd></div>
<div><dt>Parent block</dt><dd>${parent !== null ? `<span class="mono">${esc(parent)}</span><small>A block of the pool's other chain. The proof does not say which chain that is.</small>` : NOT_READABLE}</dd></div>
<div><dt>Parent version</dt><dd class="mono">${a.parentVersion !== null ? `0x${a.parentVersion.toString(16).padStart(8, '0')}` : NOT_READABLE}</dd></div>
<div><dt>Proof size</dt><dd>${a.bytes !== null && fits ? `${fmtInt(a.bytes)} bytes` : NOT_READABLE}</dd></div>
<div><dt>Tree slot</dt><dd>${tree}</dd></div>`;
}

// The size row from the switch height on. The first number is the body alone, which is what the limit
// counts (src/core/consensus.ts). The second line is the whole block. A size too small to hold what it
// must, or a body over the limit, cannot be true and reads not readable.
function sizeRow(ctx: ExplorerContext, b: BlockInfo, kind: Mining): string {
  const size = b.strictSize;
  const max = ctx.params.maxBlockBodyBytes;
  const nr = `<div><dt>Size</dt><dd>${NOT_READABLE}</dd></div>`;
  if (size === null || kind === 'unreadable' || !proofFits(b)) return nr;
  const proof = b.auxpow?.bytes ?? null;
  if (kind === 'merged' && proof === null) return `<div><dt>Size</dt><dd>${NOT_READABLE}<small>${fmtInt(size)} bytes with the header and the proof.</small></dd></div>`;
  const body = kind === 'alone' ? size - HEADER_BYTES : size - HEADER_BYTES - PROOF_FRAME_BYTES - (proof as number);
  if (body < 0 || body > max) return nr;
  const whole = kind === 'alone' ? 'with the header' : 'with the header and the proof';
  return `<div><dt>Size</dt><dd>${fmtInt(body)} of ${fmtInt(max)} bytes allowed<small>${fmtInt(size)} bytes ${whole}.</small></dd></div>`;
}

async function node<T>(ctx: ExplorerContext, path: string, read: (v: unknown) => T): Promise<T> {
  return read(await getJson(`${ctx.nodeUrl}${path}`, ctx.timeoutMs));
}

export async function explorerPage(ctx: ExplorerContext, path: string, query: URLSearchParams): Promise<PageResult> {
  if (!ctx.nodeUrl) return noNode(ctx);
  let parts: string[];
  try {
    parts = path.split('/').filter(Boolean).slice(1).map(decodeURIComponent);
  } catch {
    return notFound(path);
  }
  const paging = readPaging(query);
  if (!paging) return badPaging();
  try {
    if (parts.length === 0) return await latest(ctx, paging, query.get('fragment') === '1');
    if (parts.length === 1 && parts[0] === 'search') return await search(ctx, (query.get('q') ?? '').trim());
    if (parts.length === 2 && parts[0] === 'block') return await blockPage(ctx, parts[1], paging);
    if (parts.length === 2 && parts[0] === 'tx') return await txPage(ctx, parts[1]);
    if (parts.length === 2 && parts[0] === 'address') return await addressPage(ctx, parts[1], paging);
    return notFound(parts.join('/'));
  } catch (err) {
    if (err instanceof NotFoundError) return notFound(parts[parts.length - 1] ?? '');
    // The error text can hold the node's private address, so it never reaches the page.
    return {
      status: 502,
      title: 'Node error',
      body: '<h1>The node gave a bad answer</h1><p class="lead">The node answered in a way the explorer could not read.</p><p>Try again in a moment.</p>',
    };
  }
}

function pageHref(base: string, per: number, page: number): string {
  return esc(`${base}?per=${per}${page > 1 ? `&page=${page}` : ''}`);
}

// Pages of a list, newest first. last is null when the count is not known.
function pager(base: string, per: number, page: number, last: number | null, hasOlder: boolean, range: string, label: string): string {
  const step = (text: string, target: number | null, rel = '') =>
    target === null ? `<span class="off" aria-disabled="true">${text}</span>` : `<a href="${pageHref(base, per, target)}"${rel}>${text}</a>`;
  const older = hasOlder ? page + 1 : null;
  return `<nav class="pages" id="ex-pager" aria-label="${esc(label)}"><p class="range">${range}</p><div class="steps">${step('First', page > 1 ? 1 : null)}${step('Newer', page > 1 ? page - 1 : null, ' rel="prev"')}${step('Older', older, ' rel="next"')}${step('Last', last !== null && page < last ? last : null)}</div></nav>`;
}

function perForm(base: string, per: number, what: string): string {
  const options = PER_CHOICES.map((n) => `<option value="${n}"${n === per ? ' selected' : ''}>${n}</option>`).join('');
  return `<form class="per" action="${esc(base)}" method="get"><label for="per">${esc(what)} per page</label><div><select id="per" name="per">${options}</select><button type="submit">Show</button></div></form>`;
}

function fact(label: string, value: string, note: string): string {
  return `<div class="fact"><span class="label">${esc(label)}</span><span class="value">${esc(value)}</span><span class="note">${esc(note)}</span></div>`;
}

function summary(ctx: ExplorerContext): string {
  const snap = ctx.summary;
  const s = snap?.primary?.status;
  if (!snap || !s) return '';
  const tip = snap.tip;
  const facts = [
    fact('Height', fmtInt(s.height), tip ? `block ${shortId(tip.id)}` : ''),
    fact('Last block', tip ? fmtWhen(snap.now, tip.timestamp) : 'not read yet', tip ? `at ${fmtTime(tip.timestamp)}` : ''),
    fact('Block time', snap.avgBlockTime !== null ? fmtSeconds(snap.avgBlockTime) : 'not enough blocks', `average, target ${fmtSeconds(snap.targetBlockTime)}`),
    fact('Mining power', s.hashrateEstimate !== null ? fmtRate(s.hashrateEstimate) : 'not reported', 'estimate from the node'),
  ];
  return `<section class="ex-summary" aria-label="The network now"><div class="meters" id="ex-summary">${facts.join('')}</div></section>`;
}

async function latest(ctx: ExplorerContext, paging: Paging, bare: boolean): Promise<PageResult> {
  const top = Math.max(0, ctx.tipHeight ?? 0);
  const per = paging.per;
  const last = Math.max(1, Math.ceil((top + 1) / per));
  const page = Math.min(paging.page, last);
  const hi = top - (page - 1) * per;
  const lo = Math.max(0, hi - per + 1);
  const heights: number[] = [];
  for (let h = hi; h >= lo; h--) heights.push(h);
  const blocks = await mapLimit(heights, NODE_CALLS_AT_ONCE, (h) => blockAt(ctx, h));
  let anyMerged = false;
  const rows = blocks
    .map((b, i) => {
      const h = heights[i];
      const when = fmtWhen(ctx.now, b.timestamp);
      const id = HEX64.test(b.id) ? `<a href="/explorer/block/${b.id}">${esc(shortId(b.id, 8))}</a>` : esc(shortId(b.id, 8));
      // A merge mined row carries a bar at its left, drawn in the margin, so the table grows no wider.
      const merged = mining(ctx, b) === 'merged';
      anyMerged ||= merged;
      const height = merged
        ? `<td class="num" title="Merge mined"><a href="/explorer/block/${h}">${fmtInt(h)}</a><span class="visually-hidden">, merge mined</span></td>`
        : `<td class="num"><a href="/explorer/block/${h}">${fmtInt(h)}</a></td>`;
      return `<tr data-height="${h}"${merged ? ' class="merged"' : ''}>${height}<td title="${esc(fmtTime(b.timestamp))}">${esc(h === 0 ? `Genesis, ${when}` : when)}</td><td class="num">${fmtInt(b.txIds.length)}</td><td class="mono">${id}</td></tr>`;
    })
    .join('');
  const range = `Page ${fmtInt(page)} of ${fmtInt(last)}. Blocks ${fmtInt(hi)} to ${fmtInt(lo)}.${anyMerged ? ' A bar at the left marks a merge mined block.' : ''}`;
  const table = `<table class="list latest"><thead><tr><th scope="col">Height</th><th scope="col">Mined</th><th scope="col">Txs</th><th scope="col">Block id</th></tr></thead><tbody id="ex-rows">${rows}</tbody></table>`;
  const pages = pager('/explorer', per, page, last, page < last, range, 'Pages of blocks');
  if (bare && page === 1) return { status: 200, title: '', body: `${summary(ctx)}${table}${pages}`, bare: true };
  const live = page === 1 ? ` data-refresh="${esc(`/explorer?per=${per}&fragment=1`)}"` : '';
  return {
    status: 200,
    title: page === 1 ? 'Explorer' : `Blocks, page ${page}`,
    body: `<h1>Explorer</h1>${summary(ctx)}${searchBox()}
<div class="list-head"><h2>${page === 1 ? 'Latest blocks' : 'Blocks'}</h2>${perForm('/explorer', per, 'Blocks')}</div>
<p class="quiet">From ${esc(ctx.nodeName)}.${page === 1 ? ' This list updates by itself every few seconds.' : ''}</p>
<div id="ex-live"${live}>${table}${pages}</div>`,
  };
}

async function search(ctx: ExplorerContext, q: string): Promise<PageResult> {
  if (!q) return { status: 303, title: '', body: '', redirect: '/explorer' };
  if (q.length > 200) return notFound(`${q.slice(0, 200)}…`);
  if (/^\d{1,15}$/.test(q)) return { status: 303, title: '', body: '', redirect: `/explorer/block/${Number(q)}` };
  if (isValidAddress(ctx.params, q)) return { status: 303, title: '', body: '', redirect: `/explorer/address/${encodeURIComponent(q)}` };
  const hex = q.toLowerCase();
  if (HEX64.test(hex)) {
    for (const [kind, path] of [['block', `/block/${hex}`], ['tx', `/tx/${hex}`]] as const) {
      try {
        await getJson(`${ctx.nodeUrl}${path}`, ctx.timeoutMs);
        return { status: 303, title: '', body: '', redirect: `/explorer/${kind}/${hex}` };
      } catch (err) {
        if (!(err instanceof NotFoundError)) throw err;
      }
    }
  }
  return notFound(q);
}

async function blockPage(ctx: ExplorerContext, key: string, paging: Paging): Promise<PageResult> {
  if (!/^\d{1,15}$/.test(key) && !HEX64.test(key)) return notFound(key);
  const b = await node(ctx, `/block/${key}?full=1`, readBlock);
  // A known display limit, kept so version 1 pages stay as they were: their Size row counts the
  // 172 byte header against the body limit. Pages from the switch height on count the body alone.
  const kind = mining(ctx, b);
  const txRows = txTable(ctx, b, paging, `/explorer/block/${key}`);
  const nav = [
    b.height > 0 ? `<a href="/explorer/block/${b.height - 1}">Block ${fmtInt(b.height - 1)}</a>` : '',
    ctx.tipHeight !== null && b.height < ctx.tipHeight ? `<a href="/explorer/block/${b.height + 1}">Block ${fmtInt(b.height + 1)}</a>` : '',
  ]
    .filter(Boolean)
    .join('');
  return {
    status: 200,
    title: `Block ${fmtInt(b.height)}`,
    body: `<h1>Block ${fmtInt(b.height)}</h1>
<dl class="kv">
<div><dt>Block id</dt><dd class="mono">${esc(b.id)}</dd></div>
<div><dt>Mined</dt><dd>${esc(fmtTime(b.timestamp))}, ${esc(fmtWhen(ctx.now, b.timestamp))}</dd></div>
<div><dt>Confirmations</dt><dd>${ctx.tipHeight !== null ? fmtInt(ctx.tipHeight - b.height + 1) : 'unknown'}</dd></div>
<div><dt>Miner</dt><dd>${addrLink(ctx, b.miner)}</dd></div>${kind ? miningRows(b, kind) : ''}
<div><dt>Difficulty</dt><dd class="num">${esc(b.difficulty)}</dd></div>
${kind ? sizeRow(ctx, b, kind) : b.size !== null ? `<div><dt>Size</dt><dd>${fmtInt(b.size)} of ${fmtInt(ctx.params.maxBlockBodyBytes)} bytes allowed</dd></div>` : ''}
<div><dt>Previous block</dt><dd class="mono">${b.height > 0 ? (HEX64.test(b.prevId) ? `<a href="/explorer/block/${b.prevId}">${esc(b.prevId)}</a>` : esc(b.prevId)) : 'none, this is the first block'}</dd></div>
</dl>
<nav class="pager">${nav}</nav>
<h2>${b.txIds.length === 1 ? '1 transaction' : `${fmtInt(b.txIds.length)} transactions`}</h2>
${txRows}`,
  };
}

function txTable(ctx: ExplorerContext, b: BlockInfo, paging: Paging, base: string): string {
  const count = b.txs ? b.txs.length : b.txIds.length;
  if (count === 0) return '<p class="quiet">No transactions. The miner still received the block reward.</p>';
  const per = paging.per;
  const last = Math.max(1, Math.ceil(count / per));
  const page = Math.min(paging.page, last);
  const start = (page - 1) * per;
  const end = Math.min(count, start + per);
  const pages =
    count > PER_CHOICES[0]
      ? `${pager(base, per, page, last, page < last, `Page ${fmtInt(page)} of ${fmtInt(last)}. Transactions ${fmtInt(start + 1)} to ${fmtInt(end)} of ${fmtInt(count)}.`, 'Pages of transactions')}`
      : '';
  const head = count > PER_CHOICES[0] ? `<div class="list-head">${perForm(base, per, 'Transactions')}</div>` : '';
  if (!b.txs) {
    return `${head}<ul class="ids">${b.txIds
      .slice(start, end)
      .map((id) => `<li>${HEX64.test(id) ? `<a class="mono" href="/explorer/tx/${id}">${esc(id)}</a>` : `<span class="mono">${esc(id)}</span>`}</li>`)
      .join('')}</ul>${pages}`;
  }
  const rows = b.txs
    .slice(start, end)
    .map((tx) => {
      const id = String(tx.id ?? '');
      const release = isRelease(tx);
      return `<tr${release ? ' class="release"' : ''}><td data-label="Kind">${kindLabel(tx)}</td><td data-label="Id" class="mono">${txLink(id)}</td><td data-label="From">${release ? `burn ${esc(shortId(String(tx.burnId ?? ''), 8))}` : addrLink(ctx, tx.from, true)}</td><td data-label="To">${addrLink(ctx, tx.to, true)}</td><td data-label="Amount" class="num">${coins(tx.amount)}</td><td data-label="Fee" class="num">${release ? 'none' : coins(tx.fee)}</td><td data-label="Size" class="num">${sizeText(tx)}</td></tr>`;
    })
    .join('');
  return `${head}<div class="scroll"><table class="list stack"><thead><tr><th scope="col">Kind</th><th scope="col">Id</th><th scope="col">From</th><th scope="col">To</th><th scope="col">Amount</th><th scope="col">Fee</th><th scope="col">Size</th></tr></thead><tbody>${rows}</tbody></table></div>${pages}`;
}

async function txPage(ctx: ExplorerContext, id: string): Promise<PageResult> {
  const hex = id.toLowerCase();
  if (!HEX64.test(hex)) return notFound(id);
  const info = await node(ctx, `/tx/${hex}`, readTx);
  const tx = info.tx;
  const release = isRelease(tx);
  const where =
    info.height === null
      ? 'Waiting in the mempool, not in a block yet.'
      : `In <a href="/explorer/block/${info.height}">block ${fmtInt(info.height)}</a>${info.confirmations !== null ? `, ${plural(info.confirmations, 'confirmation')}` : ''}.`;
  const releaseNote = release
    ? `<p class="lead release-note">Coins released from the locked reserve against a burn of ${esc(tickets(String(tx.burnTickets ?? '0')))} tickets on Solana. Two tickets give one LMEOW. The chain refuses a second release for the same burn id.</p>`
    : `<p class="lead">${esc(kindNote(tx))}</p>`;
  const size = txBytes(tx);
  const feeRow = release
    ? ''
    : `<div><dt>Fee</dt><dd>${coins(tx.fee)}${size !== null ? `, the policy minimum for this size is ${coins(minFee(ctx.params, size))}` : ''}</dd></div>`;
  return {
    status: 200,
    title: release ? kindLabel(tx) : 'Transaction',
    body: `<h1>${release ? kindLabel(tx) : 'Transfer'}</h1>
${releaseNote}
<dl class="kv">
<div><dt>Transaction id</dt><dd class="mono">${esc(String(tx.id ?? hex))}</dd></div>
<div><dt>Status</dt><dd>${where}</dd></div>
<div><dt>${release ? 'From the reserve' : 'From'}</dt><dd>${addrLink(ctx, tx.from)}</dd></div>
<div><dt>To</dt><dd>${addrLink(ctx, tx.to)}</dd></div>
<div><dt>Amount</dt><dd>${coins(tx.amount)}</dd></div>
${release ? `<div><dt>Solana burn id</dt><dd class="mono">${esc(String(tx.burnId ?? ''))}</dd></div><div><dt>Tickets burned</dt><dd>${esc(tickets(String(tx.burnTickets ?? '0')))}</dd></div>` : feeRow}
${size !== null ? `<div><dt>Size</dt><dd>${fmtInt(size)} bytes</dd></div>` : ''}
<div><dt>Nonce</dt><dd>${esc(String(tx.nonce ?? ''))}</dd></div>
${memoRow(tx)}
</dl>`,
  };
}

async function addressPage(ctx: ExplorerContext, text: string, paging: Paging): Promise<PageResult> {
  if (!isValidAddress(ctx.params, text)) return notFound(text);
  const per = paging.per;
  const lastPossible = Math.ceil(HISTORY_CAP / per);
  const page = Math.min(paging.page, lastPossible);
  const limit = Math.min(page * per + 1, HISTORY_CAP);
  const [acct, history] = await Promise.all([
    node(ctx, `/account/${encodeURIComponent(text)}`, readAccount),
    node(ctx, `/address/${encodeURIComponent(text)}/txs?limit=${limit}`, readHistory),
  ]);
  const start = (page - 1) * per;
  const shown = history.slice(start, start + per);
  const hasOlder = history.length > page * per;
  const base = `/explorer/address/${encodeURIComponent(text)}`;
  const rows = shown
    .map((h) => {
      const tx = h.tx ?? {};
      const release = isRelease(tx);
      const incoming = addr(ctx, String(tx.to ?? '')) === text;
      const kind = release ? kindLabel(tx) : `${incoming ? 'Received' : 'Sent'}, ${kindLabel(tx).toLowerCase()}`;
      const other = release && incoming ? `burn ${esc(shortId(String(tx.burnId ?? ''), 8))}` : incoming ? addrLink(ctx, tx.from, true) : addrLink(ctx, tx.to, true);
      const height = h.height !== null && Number.isSafeInteger(h.height) && h.height >= 0 ? `<a href="/explorer/block/${h.height}">${fmtInt(h.height)}</a>` : 'mempool';
      return `<tr${release ? ' class="release"' : ''}><td data-label="Kind">${kind}</td><td data-label="Block" class="num">${height}</td><td data-label="Id" class="mono">${txLink(h.txid)}</td><td data-label="Other side">${other}</td><td data-label="Amount" class="num">${coins(tx.amount)}</td><td data-label="Fee" class="num">${release ? 'none' : coins(tx.fee)}</td><td data-label="Size" class="num">${sizeText(tx)}</td></tr>`;
    })
    .join('');
  const keyRow =
    acct.keyKnown === null
      ? ''
      : `<div><dt>Key on chain</dt><dd>${acct.keyKnown ? 'Yes. Transfers from this address are repeat transfers, which leave the key out.' : 'No. The first transfer from this address will carry its key.'}</dd></div>`;
  const note = 'Mined block rewards are not transactions and are not listed here.';
  let list: string;
  if (history.length === 0) {
    list = `<p class="quiet">No transactions for this address. ${note}</p>`;
  } else if (shown.length === 0) {
    list = `<p class="quiet">This page is past the last transaction.</p>${pager(base, per, page, null, false, `Page ${fmtInt(page)}.`, 'Pages of transactions')}`;
  } else {
    const range = `Page ${fmtInt(page)}. Transactions ${fmtInt(start + 1)} to ${fmtInt(start + shown.length)}, newest first.`;
    const capped = limit === HISTORY_CAP && history.length >= HISTORY_CAP ? ` The explorer lists the newest ${fmtInt(HISTORY_CAP)}.` : '';
    list = `${history.length > PER_CHOICES[0] || page > 1 ? `<div class="list-head">${perForm(base, per, 'Transactions')}</div>` : ''}<div class="scroll"><table class="list stack"><thead><tr><th scope="col">Kind</th><th scope="col">Block</th><th scope="col">Id</th><th scope="col">Other side</th><th scope="col">Amount</th><th scope="col">Fee</th><th scope="col">Size</th></tr></thead><tbody>${rows}</tbody></table></div>${page > 1 || hasOlder ? pager(base, per, page, hasOlder ? null : page, hasOlder, range, 'Pages of transactions') : ''}<p class="quiet">${note}${capped}</p>`;
  }
  return {
    status: 200,
    title: 'Address',
    body: `<h1>Address</h1>
<p class="mono addr">${esc(text)}</p>
<dl class="kv">
<div><dt>Balance</dt><dd class="big">${fmtCoins(acct.balance)}</dd></div>
${acct.nonce !== null ? `<div><dt>Transfers sent</dt><dd>${fmtInt(acct.nonce)}</dd></div>` : ''}
${keyRow}
</dl>
<h2>History</h2>
${list}`,
  };
}
