import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Watcher } from './watcher.ts';
import { renderStatusFragment } from './statusPage.ts';
import { explorerPage, newExplorerCache } from './explorer.ts';
import { esc, layout } from './html.ts';
import type { Frame } from './html.ts';
import { SKIN_PREFIX, loadSkin, skinFile } from '../skin/skin.ts';

const PUBLIC = new URL('./public/', import.meta.url);
const STATIC: Record<string, string> = {
  'style.css': 'text/css; charset=utf-8',
  'refresh.js': 'text/javascript; charset=utf-8',
  'lmeow-logo.jpg': 'image/jpeg',
};
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};
// A file asked for with the current ?v= never changes, so browsers and Cloudflare may keep it a year.
const LONG_CACHE = 'public, max-age=31536000, immutable';
// Fonts are named in skin.css without a version. They are copies of fixed files.
const FONT_CACHE = 'public, max-age=86400';
const MAX_URL = 2048;

export function createMonitorServer(watcher: Watcher): Server {
  const staticFiles = new Map<string, Buffer>();
  for (const name of Object.keys(STATIC)) staticFiles.set(name, readFileSync(fileURLToPath(new URL(name, PUBLIC))));
  const network = watcher.cfg.network;
  const skin = loadSkin();
  const hash = createHash('sha256');
  for (const [name, body] of staticFiles) hash.update(name).update(body);
  for (const [name, file] of skin) hash.update(name).update(file.body);
  const frame: Frame = { network, siteUrl: watcher.cfg.siteUrl, version: hash.digest('hex').slice(0, 12) };
  const cache = newExplorerCache();
  const assetCache = (url: URL, font: boolean) => (url.searchParams.get('v') === frame.version ? LONG_CACHE : font ? FONT_CACHE : 'no-cache');
  const explorerMain = (body: string): string => `<main class="explorer part grid-skin"><div class="wrap"><div class="tag">${esc(network)} network</div>${body}</div></main>`;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      // The target is checked before anything parses it. new URL throws on targets such as "/\\" or "//[".
      const url = parseTarget(req.url);
      if (!url) return send(res, 400, 'text/plain; charset=utf-8', 'Bad request.');
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain; charset=utf-8', 'Only GET is supported.');
      const path = url.pathname;

      if (path.startsWith('/static/')) {
        const name = path.slice('/static/'.length);
        const body = staticFiles.get(name);
        if (!body) return send(res, 404, 'text/plain; charset=utf-8', 'Not found');
        return send(res, 200, STATIC[name], body, assetCache(url, false));
      }

      if (path.startsWith(SKIN_PREFIX)) {
        const file = skinFile(skin, path);
        if (!file) return send(res, 404, 'text/plain; charset=utf-8', 'Not found');
        return send(res, 200, file.type, file.body, assetCache(url, path.startsWith(`${SKIN_PREFIX}fonts/`)));
      }

      if (path === '/' || path === '/index.html') {
        const fragment = renderStatusFragment(watcher.snapshot(), watcher.store.openAlerts(), watcher.store.recentAlerts(25));
        if (url.searchParams.get('fragment') === '1') return send(res, 200, 'text/html; charset=utf-8', fragment);
        return send(res, 200, 'text/html; charset=utf-8', layout('LMEOW network status', 'status', `<main id="live" class="status" data-refresh="/?fragment=1">${fragment}</main>`, frame));
      }

      if (path === '/api/status') {
        const snap = watcher.snapshot();
        return send(
          res,
          200,
          'application/json',
          JSON.stringify(
            {
              now: snap.now,
              network: snap.network,
              primary: snap.primary?.name ?? null,
              nodes: snap.nodes.map((n) => ({ name: n.name, url: n.url, reachable: !!n.status, status: n.status, lastOk: n.lastOk, error: n.error })),
              avgBlockTime: snap.avgBlockTime,
              lastCheckpointHeight: snap.lastCheckpointHeight,
              openAlerts: watcher.store.openAlerts(),
              recentAlerts: watcher.store.recentAlerts(50),
            },
            (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
          ),
        );
      }

      if (path === '/explorer' || path.startsWith('/explorer/')) {
        const primary = watcher.explorerNode();
        const page = await explorerPage(
          {
            params: watcher.cfg.params,
            nodeUrl: primary?.url ?? null,
            nodeName: primary?.name ?? null,
            tipHeight: primary?.status?.height ?? null,
            tipId: primary?.status?.tipId ?? null,
            now: watcher.now(),
            timeoutMs: watcher.cfg.thresholds.requestTimeoutMs,
            siteUrl: frame.siteUrl,
            cache,
            summary: watcher.snapshot(),
          },
          path,
          url.searchParams,
        );
        if (page.redirect) {
          // Every redirect is built from a checked height, a lower case block or transaction id, or a valid address.
          res.writeHead(303, { location: page.redirect, 'cache-control': 'no-store', ...SECURITY_HEADERS });
          res.end();
          return;
        }
        if (page.bare) return send(res, page.status, 'text/html; charset=utf-8', page.body);
        return send(res, page.status, 'text/html; charset=utf-8', layout(`${page.title} | LMEOW explorer`, 'explorer', explorerMain(page.body), frame));
      }

      send(
        res,
        404,
        'text/html; charset=utf-8',
        layout(
          'Not found',
          frame.siteUrl ? 'explorer' : 'status',
          explorerMain(
            `<h1>Not found</h1><p class="lead">There is no page at <code>${esc(path.slice(0, 200))}</code>. Try ${frame.siteUrl ? `the <a href="/explorer">explorer</a> or the <a href="${esc(frame.siteUrl)}">home page</a>` : 'the <a href="/">status page</a> or the <a href="/explorer">explorer</a>'}.</p>`,
          ),
          frame,
        ),
      );
  };

  return createServer((req, res) => {
    // A request or answer that fails on its own socket is logged by nobody and ends nothing.
    req.on('error', () => {});
    res.on('error', () => {});
    let running: Promise<void>;
    try {
      running = handle(req, res);
    } catch (err) {
      running = Promise.reject(err);
    }
    running.catch((err: unknown) => failed(res, err));
  });
}

// Gives the parsed URL of a request target, or null when the target is refused.
// The path is the text before the first "?". It must start with one "/" followed by something
// other than "/" or "\\", so the URL parser never reads a host from it.
function parseTarget(raw: string | undefined): URL | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL) return null;
  // Only visible ASCII. The URL parser drops tabs and new lines, which could join two slashes.
  if (!/^[\x21-\x7e]+$/.test(raw)) return null;
  const q = raw.indexOf('?');
  const path = q < 0 ? raw : raw.slice(0, q);
  if (path[0] !== '/' || path[1] === '/' || path[1] === '\\') return null;
  try {
    const url = new URL(raw, 'http://localhost');
    return url.host === 'localhost' ? url : null;
  } catch {
    return null;
  }
}

// The last answer of a page that threw. It never throws itself.
function failed(res: ServerResponse, err: unknown): void {
  try {
    console.error(`monitor page error: ${err instanceof Error ? err.message : String(err)}`);
    if (!res.headersSent) send(res, 500, 'text/plain; charset=utf-8', 'Something went wrong on this page. Try again in a moment.');
    else res.destroy();
  } catch {
    try {
      res.destroy();
    } catch {
      // The socket is gone already.
    }
  }
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer, cache = 'no-store'): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': cache, ...SECURITY_HEADERS });
  res.end(res.req.method === 'HEAD' ? undefined : body);
}
