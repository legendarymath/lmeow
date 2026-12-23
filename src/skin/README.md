# The shared look

The wallet page, the explorer with its monitor, and the pool page share one look. This folder holds what they share.

| File | What it is |
|---|---|
| `skin.css` | The shared rules: fonts, colors, header, buttons, tags, picture bands, the number strip, tables, footer. |
| `skin.ts` | Loads the files below once and hands them to a server. Only the names on its list are served. It also holds the small icon set. |
| `icon.png`, `wordmark.svg` | The cat and the LMEOW wordmark. |
| `city.webp` | Background of the monitor's status page. |
| `foundry.webp` | Background of the pool page. |
| `shield.webp` | The chip in the wallet page. |
| `fonts/` | Space Grotesk, Tomorrow and IBM Plex Mono, each with its licence text. |

Each of the three programs serves this folder under `/skin/`. A page links `/skin/skin.css` and then its own small style file. No page loads anything from another computer.
