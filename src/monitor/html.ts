import { SKIN_ICONS } from '../skin/skin.ts';

export function esc(v: unknown): string {
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface Frame {
  network: string;
  // The public home page, or null when the pages run on their own with the status page.
  siteUrl: string | null;
  // Goes on every /static and /skin address so those files can be cached for a long time.
  version: string;
}

export function layout(title: string, active: 'status' | 'explorer', body: string, frame: Frame): string {
  const v = `?v=${encodeURIComponent(frame.version)}`;
  const site = frame.siteUrl;
  const here = (on: boolean) => (on ? ' aria-current="page"' : '');
  const home = site ? esc(site) : '/';
  const nav = site
    ? `<a href="${esc(site)}">Home</a>
   <a href="/explorer"${here(active === 'explorer')}>Explorer</a>
   <a href="${esc(site + '/pool')}">Pool</a>
   <a href="${esc(site + '/docs')}">Docs</a>`
    : `<a href="/"${here(active === 'status')}>Status</a>
   <a href="/explorer"${here(active === 'explorer')}>Explorer</a>`;
  const brand = `<a class="brand" href="${home}" aria-label="${site ? 'LMEOW home' : 'LMEOW monitor'}"><img src="/skin/icon.png${v}" width="44" height="45" alt=""><img src="/skin/wordmark.svg${v}" alt="LMEOW" width="119" height="22"></a>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#080814">
<title>${esc(title)}</title>
<link rel="icon" href="/skin/icon.png${v}" type="image/png">
<link rel="preload" href="/skin/fonts/space-grotesk-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/skin/skin.css${v}">
<link rel="stylesheet" href="/static/style.css${v}">
</head>
<body data-network="${esc(frame.network)}">
${SKIN_ICONS}
<a class="skip" href="#content">Skip to content</a>
<header class="mast${site ? ' site' : ''}">
 <div class="nav-inner">
  ${brand}
  <nav aria-label="Pages"${site ? ' class="site-nav"' : ''}>
   ${nav}
  </nav>
 </div>
</header>
<span id="content"></span>
${body}
<footer>
 <div class="nav-inner">
  ${brand}
  <p>Every number comes from LMEOW's own nodes.</p>
 </div>
</footer>
<script src="/static/refresh.js${v}" defer></script>
</body>
</html>`;
}

export function shortId(hex: string, n = 10): string {
  return hex.length > n * 2 ? `${hex.slice(0, n)}…${hex.slice(-6)}` : hex;
}

export function fmtTime(seconds: number): string {
  const d = new Date(seconds * 1000);
  const pad = (x: number) => String(x).padStart(2, '0');
  // Always UTC and always labelled, so a reader in any time zone knows which clock this is.
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`;
}

// Age of a block for a list. A clock that runs ahead can put a block a few seconds in the future, which reads as "just now".
// A time further ahead, such as a genesis block written before its launch, shows as a date.
export function fmtWhen(now: number, timestamp: number): string {
  const d = now - timestamp;
  if (d < -60) return `set for ${fmtTime(timestamp)}`;
  if (d < 5) return 'just now';
  return fmtAge(d);
}

export function fmtAge(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${plural(Math.round(s / 86400), 'day')} ago`;
}

export function fmtInt(n: number | bigint): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function plural(n: number, word: string): string {
  return `${fmtInt(n)} ${n === 1 ? word : word + 's'}`;
}
