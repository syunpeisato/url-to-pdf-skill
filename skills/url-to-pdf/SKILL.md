---
name: url-to-pdf
description: Convert a web page URL (public sites and localhost dev servers) into a clean A4 PDF with content-aware page breaks and a thin frame border around the content on every page. Use when the user asks to turn a URL or a web page into a PDF (e.g. "このURLをPDFにして", "save this page as PDF", "PDF化して").
---

# URL to PDF

Converts a web page into an A4 PDF where:

- content is **not cut mid-element** at page breaks (images, tables, code blocks, headings stay intact),
- every page has a **thin gray frame** around the content area, and on each page the frame **closes right below where that page's content ends** — whitespace that is not part of the web page (pagination gaps, the final page's tail) stays outside the frame, so the PDF margin is never mistaken for the page's own whitespace,
- the frame's **horizontal edges are gentle waves wherever the content runs on** — a wave below when the page continues overleaf, a wave above when it continues from the previous page, and straight rules at the very start and end of the document,
- pages are numbered (`n / total`) below the frame,
- the page is rendered at a real device width — **PC** (MacBook Pro 14″, 1512px) or **SP** (iPhone 16, 393px with mobile emulation) — and the PDF pages keep the chosen aspect ratio (A4 by default) while being sized to that width, so JS-measured layouts, responsive breakpoints, and vw-based sections come out exactly as in a browser,
- **localhost URLs work** (the script runs on the local machine), e.g. `localhost:3000/access`.

All paths below are relative to this skill's directory.

## First-time setup

Run once inside this skill's `scripts/` directory:

```bash
npm install
npx playwright install chromium
```

If Playwright's Chromium is already installed on this machine, the second command finishes instantly. If `node_modules` already exists, skip `npm install`.

## Workflow

1. **Settle the format before doing anything else.** The result differs completely by layout width and orientation, so unless the user has already stated BOTH, ask in one message and wait for the answer — do not guess, and do not start pass 1 first:

   - **端末**: **PC**(MacBook Pro 14インチ幅 1512px) / **SP**(iPhone 16幅 393px・モバイルエミュレーション) / **両方**
   - **向き**: **A4縦** / **A4横**(`--landscape`。同じ内容が縦の約1.5倍の大きさで印刷される)

   If only one of the two is missing, ask just for that one. "PDF化して" alone specifies neither.
2. **Pass 1 — analyze.** Run with `--plan`:

   ```bash
   node scripts/url-to-pdf.mjs <url> --device pc --plan ./pdf-plan
   ```

   This writes `pdf-plan/plan.json` (break candidates with ids, positions, labels, and `contentHeightPerPagePx`) and `preview-*.png` tiles covering the whole page.

3. **Choose the page breaks — you are the layout editor.** Look at EVERY preview tile, then pick candidate ids so that:
   - every segment between consecutive breaks (including before the first and after the last) fits within `contentHeightPerPagePx`;
   - pages start at section/heading boundaries; an image stays with its caption and the text it belongs to;
   - no segment relies on Chromium splitting it (that is what produces bad cuts).

4. **Pass 2 — render.** Same command plus `--breaks` and `-o`:

   ```bash
   node scripts/url-to-pdf.mjs <url> --device pc --plan ./pdf-plan --breaks c3,c7,c12 -o out.pdf
   ```

   If it warns `segment N is taller than one page`, add another break id inside that segment and re-run (pass 2 is fast; iterate until no warnings).

5. **Check the result.** Open the PDF; if a break still looks wrong, adjust the ids and re-run pass 2. When generating both PC and SP, run pass 1/2 per device (`-pc.pdf` / `-sp.pdf` suffixes).
6. On `HTTP 401 Unauthorized`, follow "Authentication (HTTP Basic)" below.

Quick mode (only when the user explicitly wants a fast rough version): omit `--plan`/`--breaks` — pagination falls back to automatic CSS rules, which may cut cards or large images at page boundaries.

## Usage

```bash
node scripts/url-to-pdf.mjs <url> --device pc [-o output.pdf] [options]
```

- `<url>` may omit the protocol. `localhost:3000/access` becomes `http://localhost:3000/access`; any other host defaults to `https://`.
- Default output filename is derived from the URL (e.g. `localhost-access.pdf`) in the current working directory. Prefer passing `-o` with a path the user expects.

| Option | Default | Meaning |
|---|---|---|
| `-o, --output <file>` | derived from URL + device | Output PDF path |
| `--device <pc\|sp>` | `pc` | `pc` = MacBook Pro 14″ width (1512px), `sp` = iPhone 16 width (393px) with mobile emulation (UA/touch) |
| `--width <px>` | device width | Custom layout width, overrides the device width |
| `--format <A4\|Letter>` | `A4` | Page size |
| `--margin <mm>` | `12` | Page margin. The frame sits on the content edge horizontally and keeps a 4mm-equivalent gap above/below the content |
| `--auth <user:pass>` | none | HTTP Basic auth credentials. Alternatives: `URL_TO_PDF_AUTH` env var, or `http://user:pass@host/...` in the URL |
| `--wait <ms>` | `0` | Extra wait after load — use `3000` for SPAs that render late |
| `--timeout <ms>` | `30000` | Navigation timeout |
| `--max-size <MB>` | off | If the finished PDF is larger, shrink it to fit by rasterizing pages (see "Sending by email") |
| `--no-page-numbers` | off | Suppress the `n / total` page numbers |
| `--landscape` | off | Landscape (A4横) pages — prints larger on A4 paper; suffix outputs `-yoko.pdf` or similar when generating both orientations |
| `--no-frame` | off | Skip the frame border |
| `--scale <0.1-2>` | auto | Print scale; auto-computed so the print layout width equals the device/width setting |

After a successful run the script prints the absolute output path and page count — report that path to the user.

## Authentication (HTTP Basic)

If the script fails with `HTTP 401 Unauthorized`:

1. **Ask the user in the conversation** for the username and password for that page. Never guess credentials, never reuse credentials found in the project, environment, or elsewhere, and do not proceed without the user's answer.
2. Re-run with the credentials in the `URL_TO_PDF_AUTH` environment variable (preferred over `--auth` — it keeps them out of command history):

   ```bash
   URL_TO_PDF_AUTH='user:pass' node scripts/url-to-pdf.mjs <url> -o out.pdf
   ```

3. Do not repeat the password back in your reply, do not write it to any file, and do not persist it anywhere after the run.

## Sending by email

The script always prints the output size. Image-heavy pages easily exceed the ~35MB limit most mail servers enforce, so when the user intends to email the PDF (or the output is over ~35MB), re-run with a limit just under it:

```bash
node scripts/url-to-pdf.mjs <url> --max-size 33 -o out.pdf
```

Pages are then rasterized to JPEG at progressively lower resolution until the file fits. **Tell the user that text in a compressed PDF is no longer selectable or searchable** — so only use `--max-size` when the size actually matters. If even the lowest setting cannot reach the limit, the script says so; suggest splitting the page range or sending a link instead.

## Troubleshooting

- **`Could not connect to http://localhost:...`** — the dev server is not running. Ask the user to start it (or start it yourself if the project is open), then retry.
- **Blank or half-rendered PDF from an SPA** — retry with `--wait 3000` (or higher).
- **`HTTP 401 Unauthorized`** — the page is behind HTTP Basic auth; follow "Authentication (HTTP Basic)" above.
- **Form/cookie/SSO login pages** — not supported; the headless browser has no session cookies. Tell the user this limitation instead of retrying.
- **A single element taller than one page** (e.g. a huge image) — cannot avoid being split; this is a CSS pagination constraint, not an error.
- **A gray band across the bottom of a parallax photo** — a known Chromium limitation: an image positioned outside its clipping container (`position: absolute` inside `overflow: hidden`) renders correctly on screen but is partly dropped by the PDF pipeline. The skill already re-bakes images to print resolution, which fixes most cases; if a band remains, the reliable fix is on the site side — disable the parallax offset under `@media print`.
