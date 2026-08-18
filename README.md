# url-to-pdf-skill

An [agent skill](https://github.com/vercel-labs/skills) that converts a web page URL into a clean A4 PDF:

- **Content-aware page breaks** — images, tables, code blocks, and headings are not cut in half at page boundaries.
- **Frame border on every page** — the content area is outlined with a thin frame that closes right below where each page's content ends, so whitespace that is not part of the web page (pagination gaps, the final page's tail) stays outside the frame. Its horizontal edges become gentle waves wherever the content runs on to the next sheet, and straight rules at the start and end of the document. Pages are numbered `n / total` below the frame.
- **PC / SP rendering** — before converting, the agent asks which layout width (PC = MacBook Pro 14″ 1512px, SP = iPhone 16 393px, or both) and which orientation (A4 portrait or landscape) you want, unless you already said. PDF pages keep the A4 aspect ratio while being sized to that width, so responsive breakpoints and JS-measured layouts print exactly as in a browser.
- **localhost support** — works with local dev servers (`localhost:3000/access`), since the conversion runs on your machine.

## Install

```bash
npx skills add syunpeisato/url-to-pdf-skill
```

Works with Claude Code, Cursor, Codex, and other agents supported by the [skills CLI](https://github.com/vercel-labs/skills).

## Requirements

- Node.js 18+
- First run downloads Playwright's Chromium (~200MB): `npx playwright install chromium`

## Usage

Ask your agent, e.g.:

> localhost:3000/access をPDFにして

or run the script directly:

```bash
cd skills/url-to-pdf/scripts
npm install
npx playwright install chromium
node url-to-pdf.mjs localhost:3000/access -o access.pdf
```

See [skills/url-to-pdf/SKILL.md](skills/url-to-pdf/SKILL.md) for all options.

## Sending by email

Image-heavy captures can exceed the ~35MB limit most mail servers enforce. Pass `--max-size 33` (or ask the agent for a PDF you can email) and the pages are rasterized at progressively lower resolution until the file fits — at the cost of selectable text.

## Limitations

- HTTP Basic auth is supported — when a page returns 401, the agent asks you for the username and password in the conversation and retries (`URL_TO_PDF_AUTH` env var / `--auth user:pass` / `user:pass@host` in the URL). Form/cookie/SSO login pages are not supported (the headless browser has no session).
- A single element taller than one page (e.g. a very tall image) cannot avoid being split.
