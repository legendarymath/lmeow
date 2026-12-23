import { shippedFile } from '../wallet/files.ts';

// The owner's site design, shared by the wallet page, the monitor with its explorer, and the pool page.
// Fonts, logo and artwork are copies of the files in website/assets. skin.css is written from website/style.css.
// Each program serves these files itself under /skin/, so no page loads anything from another computer.
export const SKIN_PREFIX = '/skin/';

export const SKIN_FILES: Record<string, string> = {
  'skin.css': 'text/css; charset=utf-8',
  'icon.png': 'image/png',
  'wordmark.svg': 'image/svg+xml',
  'city.webp': 'image/webp',
  'foundry.webp': 'image/webp',
  'shield.webp': 'image/webp',
  'fonts/space-grotesk-latin-wght-normal.woff2': 'font/woff2',
  'fonts/tomorrow-latin-700-italic.woff2': 'font/woff2',
  'fonts/ibm-plex-mono-latin-500-normal.woff2': 'font/woff2',
};

export interface SkinFile {
  type: string;
  body: Buffer;
}

// Reads every skin file once. Only the names listed above can ever be served.
export function loadSkin(): Map<string, SkinFile> {
  const out = new Map<string, SkinFile>();
  for (const [name, type] of Object.entries(SKIN_FILES)) {
    out.set(name, { type, body: shippedFile(`skin/${name}`) });
  }
  return out;
}

// The file for a request path such as /skin/skin.css, or null.
export function skinFile(skin: Map<string, SkinFile>, path: string): SkinFile | null {
  if (!path.startsWith(SKIN_PREFIX)) return null;
  return skin.get(path.slice(SKIN_PREFIX.length)) ?? null;
}

// The icons the pages use, drawn the way the owner's site draws its own.
export const SKIN_ICONS = `<svg class="defs" aria-hidden="true" xmlns="http://www.w3.org/2000/svg"><defs>
<symbol id="shield" viewBox="0 0 40 40"><path d="M20 3 34 8v10c0 9-6 15-14 19C12 33 6 27 6 18V8Z"/><path d="m13.5 19.5 4 4 9-9"/></symbol>
<symbol id="cube" viewBox="0 0 40 40"><path d="M20 3 35 11.5v17L20 37 5 28.5v-17Z M5 11.5 20 20l15-8.5M20 20v17M12.5 7.25l15 8.5v6"/></symbol>
<symbol id="supply-icon" viewBox="0 0 40 40"><ellipse cx="20" cy="10" rx="14.5" ry="6"/><path d="M5.5 10v19c0 3.3 6.5 6 14.5 6s14.5-2.7 14.5-6V10M5.5 19.5c0 3.3 6.5 6 14.5 6s14.5-2.7 14.5-6"/></symbol>
<symbol id="pulse" viewBox="0 0 24 24"><path d="M1 12h5l4-9 4 18 4-9h5"/></symbol>
<symbol id="time" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.5"/><path d="M12 6.5V12l3.5 2.5"/></symbol>
<symbol id="warning" viewBox="0 0 24 24"><path d="M12 2 1 21h22Z M12 9v5m0 3v.25"/></symbol>
<symbol id="search" viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 6 6"/></symbol>
</defs></svg>`;
