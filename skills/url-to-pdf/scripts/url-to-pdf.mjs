#!/usr/bin/env node
// Convert a web page URL into a print-friendly PDF:
// - content-aware page breaks (images/tables/code blocks are kept intact)
// - a thin frame drawn on every page around the content area
// - supports localhost URLs (runs on the local machine)

import { chromium } from 'playwright';
import { PDFDocument, rgb } from 'pdf-lib';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';

function usage() {
  console.log(`Usage: node url-to-pdf.mjs <url> [options]

Options:
  -o, --output <file>   Output PDF path (default: derived from URL + device)
  --device <pc|sp>      Layout: pc = MacBook Pro 14" width (1512px, default),
                        sp = iPhone 16 width (393px, with mobile emulation)
  --width <px>          Custom layout width in px (overrides the device width)
  --format <size>       Page aspect ratio: A4 (default) or Letter
  --margin <mm>         Page margin in mm-equivalent (default: 12)
  --wait <ms>           Extra wait after load, for SPAs (default: 0)
  --timeout <ms>        Navigation timeout in ms (default: 30000)
  --auth <user:pass>    HTTP Basic auth credentials (or set URL_TO_PDF_AUTH,
                        or embed them in the URL: http://user:pass@host/...)
  --landscape           Landscape orientation
  --no-frame            Do not draw the frame border
  --scale <n>           Print scale 0.1-2 (advanced; pages are already sized
                        to the device width, so usually leave unset)
  -h, --help            Show this help`);
}

function parseArgs(argv) {
  const opts = {
    url: null,
    output: null,
    format: 'A4',
    margin: 12,
    wait: 0,
    timeout: 30000,
    landscape: false,
    frame: true,
    scale: null,
    auth: null,
    device: 'pc',
    width: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '-o':
      case '--output':
        opts.output = argv[++i];
        break;
      case '--format':
        opts.format = argv[++i];
        break;
      case '--margin':
        opts.margin = Number(argv[++i]);
        break;
      case '--wait':
        opts.wait = Number(argv[++i]);
        break;
      case '--timeout':
        opts.timeout = Number(argv[++i]);
        break;
      case '--landscape':
        opts.landscape = true;
        break;
      case '--no-frame':
        opts.frame = false;
        break;
      case '--scale':
        opts.scale = Number(argv[++i]);
        break;
      case '--auth':
        opts.auth = argv[++i];
        break;
      case '--device':
        opts.device = argv[++i];
        break;
      case '--width':
        opts.width = Number(argv[++i]);
        break;
      case '-h':
      case '--help':
        usage();
        process.exit(0);
        break;
      default:
        if (!opts.url && !a.startsWith('-')) opts.url = a;
        else {
          console.error(`Unknown option: ${a}`);
          usage();
          process.exit(1);
        }
    }
  }
  if (!opts.url) {
    usage();
    process.exit(1);
  }
  if (!['pc', 'sp'].includes(opts.device)) {
    console.error(`--device expects pc or sp, got: ${opts.device}`);
    process.exit(1);
  }
  return opts;
}

// "localhost:3000/access" -> "http://localhost:3000/access",
// "example.com/foo" -> "https://example.com/foo"
function normalizeUrl(raw) {
  if (/^https?:\/\//i.test(raw)) return raw;
  const host = raw.split(/[/:]/)[0];
  const isLocal =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.localhost');
  return `${isLocal ? 'http' : 'https'}://${raw}`;
}

function defaultOutput(url, device) {
  const u = new URL(url);
  const name =
    `${u.hostname}${u.pathname}`
      .replace(/\/+$/, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'page';
  return `${name}-${device}.pdf`;
}

// Detect, for every page, the PDF y-coordinate (from the page bottom) where
// visible content ends. The freshly printed PDF is rasterized with pdf.js in a
// blank page of the already-running headless browser, and each page is scanned
// upward from the bottom of the content box for the first pixel row that
// differs from the page background. Returns one entry per page: a number, or
// null for a visually blank page.
async function detectContentEnds(browser, pdfBytes, marginPt) {
  const require = createRequire(import.meta.url);
  const pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const [pdfSrc, workerSrc] = await Promise.all([
    readFile(path.join(pdfjsDir, 'build', 'pdf.min.mjs'), 'utf8'),
    readFile(path.join(pdfjsDir, 'build', 'pdf.worker.min.mjs'), 'utf8'),
  ]);
  // A fresh about:blank page: no site CSP interfering with blob imports.
  const page = await browser.newPage();
  try {
    return await page.evaluate(
      async ({ pdfSrc, workerSrc, pdfBase64, marginPt }) => {
        const blobUrl = (src) => URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        const pdfjs = await import(blobUrl(pdfSrc));
        pdfjs.GlobalWorkerOptions.workerSrc = blobUrl(workerSrc);
        const bytes = Uint8Array.from(atob(pdfBase64), (c) => c.charCodeAt(0));
        const doc = await pdfjs.getDocument({ data: bytes }).promise;
        const ends = [];
        for (let n = 1; n <= doc.numPages; n++) {
          const pg = await doc.getPage(n);
          const viewport = pg.getViewport({ scale: 1 }); // 1 canvas px per PDF pt
          const canvas = document.createElement('canvas');
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await pg.render({ canvasContext: ctx, viewport }).promise;
          const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const left = Math.max(0, Math.floor(marginPt));
          const right = Math.min(canvas.width, Math.ceil(canvas.width - marginPt));
          const top = Math.max(0, Math.floor(marginPt));
          const bottom = Math.min(canvas.height, Math.ceil(canvas.height - marginPt));
          // Page background: the most frequent color along the content box's
          // bottom row (plain background there on pages with a trailing gap;
          // on full pages any choice still detects content immediately).
          const tally = new Map();
          for (let x = left; x < right; x += 2) {
            const k = ((bottom - 1) * canvas.width + x) * 4;
            const c = (data[k] << 16) | (data[k + 1] << 8) | data[k + 2];
            tally.set(c, (tally.get(c) || 0) + 1);
          }
          let bg = 0xffffff;
          let best = -1;
          for (const [c, count] of tally) {
            if (count > best) {
              best = count;
              bg = c;
            }
          }
          const bgR = (bg >> 16) & 255;
          const bgG = (bg >> 8) & 255;
          const bgB = bg & 255;
          let endY = null; // canvas y (top-down) of the lowest content row
          for (let y = bottom - 1; y >= top && endY === null; y--) {
            let hits = 0;
            for (let x = left; x < right; x++) {
              const k = (y * canvas.width + x) * 4;
              const diff =
                Math.abs(data[k] - bgR) +
                Math.abs(data[k + 1] - bgG) +
                Math.abs(data[k + 2] - bgB);
              if (diff > 24 && ++hits >= 3) {
                endY = y;
                break;
              }
            }
          }
          ends.push(endY === null ? null : canvas.height - (endY + 1));
        }
        return ends;
      },
      { pdfSrc, workerSrc, pdfBase64: pdfBytes.toString('base64'), marginPt },
    );
  } finally {
    await page.close();
  }
}

const opts = parseArgs(process.argv.slice(2));
let url = normalizeUrl(opts.url);

// HTTP Basic auth: credentials embedded in the URL take precedence over
// --auth, which takes precedence over the URL_TO_PDF_AUTH env var.
let credentials = null;
{
  const u = new URL(url);
  if (u.username) {
    credentials = {
      username: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
    };
    u.username = '';
    u.password = '';
    url = u.toString();
  }
}
const authSource = opts.auth ?? process.env.URL_TO_PDF_AUTH ?? null;
if (!credentials && authSource) {
  const sep = authSource.indexOf(':');
  if (sep === -1) {
    console.error('--auth (or URL_TO_PDF_AUTH) expects the form user:pass');
    process.exit(1);
  }
  credentials = { username: authSource.slice(0, sep), password: authSource.slice(sep + 1) };
}

const DEVICES = {
  pc: { width: 1512, height: 982, mobile: false }, // MacBook Pro 14" logical resolution
  sp: { width: 393, height: 852, mobile: true }, // iPhone 16 logical resolution
};
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const device = DEVICES[opts.device];
const targetWidth = opts.width ?? device.width;

// Page geometry: the paper keeps the chosen format's aspect ratio but is
// sized in CSS px so the content box width equals the device width. With no
// print scaling, 1 CSS px stays 1 layout px, so vw-based full-bleed sections
// and JS-measured layouts print exactly as a browser at that width shows.
const PAPER_MM = { a4: { w: 210, h: 297 }, letter: { w: 215.9, h: 279.4 } };
const paper = PAPER_MM[String(opts.format).toLowerCase()] ?? PAPER_MM.a4;
const paperWidthMm = opts.landscape ? paper.h : paper.w;
const paperHeightMm = opts.landscape ? paper.w : paper.h;
const pageWidthPx = targetWidth / (1 - (2 * opts.margin) / paperWidthMm);
const pageHeightPx = (pageWidthPx * paperHeightMm) / paperWidthMm;
const marginPx = (pageWidthPx - targetWidth) / 2;
// One "page millimetre" in PDF points (a CSS px prints as 0.75pt).
const mmPt = (pageWidthPx * 0.75) / paperWidthMm;

const output = path.resolve(opts.output ?? defaultOutput(url, opts.device));

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: targetWidth, height: device.height },
    ...(device.mobile
      ? { userAgent: IPHONE_UA, deviceScaleFactor: 3, isMobile: true, hasTouch: true }
      : {}),
    ...(credentials ? { httpCredentials: credentials } : {}),
  });

  let response = null;
  try {
    response = await page.goto(url, { waitUntil: 'networkidle', timeout: opts.timeout });
  } catch (err) {
    const msg = String(err);
    if (msg.includes('ERR_CONNECTION_REFUSED')) {
      throw new Error(
        `Could not connect to ${url}. If this is a local dev server, make sure it is running.`,
      );
    }
    if (err.name === 'TimeoutError' || msg.includes('Timeout')) {
      const state = await page.evaluate(() => document.readyState).catch(() => 'unloaded');
      if (state === 'unloaded') throw err;
      console.warn('Note: network did not go idle before timeout; continuing with the loaded state.');
    } else {
      throw err;
    }
  }

  if (response && response.status() === 401) {
    throw new Error(
      `HTTP 401 Unauthorized for ${url}.` +
        (credentials
          ? ' Credentials were provided but rejected — check them.'
          : ' For HTTP Basic auth, pass --auth user:pass, set URL_TO_PDF_AUTH, or use http://user:pass@host/... in the URL.'),
    );
  }
  if (response && response.status() >= 400) {
    console.warn(`Note: server responded with HTTP ${response.status()}; converting the returned page anyway.`);
  }

  if (opts.wait > 0) await page.waitForTimeout(opts.wait);

  // Trigger lazy-loaded content by scrolling through the page, then return to top.
  await page.evaluate(async () => {
    const step = window.innerHeight;
    for (let y = 0, i = 0; y < document.documentElement.scrollHeight && i < 200; y += step, i++) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 80));
    }
    window.scrollTo(0, 0);
  });
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

  await page.waitForTimeout(300);

  // Print snapshots render still-running CSS transitions/animations at their
  // base value — reveal-on-scroll content would come out blank. Freeze every
  // animation at its current state and commit it into inline styles.
  await page.evaluate(() => {
    for (const anim of document.getAnimations()) {
      try {
        anim.pause();
        anim.commitStyles();
      } catch {
        /* detached or display:none targets */
      }
    }
  });

  // Elements a reveal library re-hid (opacity:0) after scrolling back to the
  // top would also print blank; force in-flow ones visible. This runs BEFORE
  // the fixed/sticky pass below so intentionally hidden overlays (drawers,
  // loading bars) still show their original position value and are left alone.
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (
        Number(cs.opacity) < 0.05 &&
        cs.display !== 'none' &&
        cs.visibility === 'visible' &&
        (cs.position === 'static' || cs.position === 'relative')
      ) {
        el.style.setProperty('opacity', '1', 'important');
        if (cs.transform !== 'none') el.style.setProperty('transform', 'none', 'important');
      }
    }
  });

  // Fixed/sticky elements would repeat on every printed page; neutralize them.
  // Visible ones become static (they print once, in flow). Invisible fixed
  // overlays (drawers, scrims) must NOT enter the flow — as visibility:hidden
  // blocks they would still occupy space and push real content down by whole
  // pages — so hide them entirely instead.
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
      const invisible = cs.visibility !== 'visible' || Number(cs.opacity) < 0.05;
      if (cs.position === 'fixed' && invisible) {
        el.style.setProperty('display', 'none', 'important');
      } else {
        el.style.setProperty('position', 'static', 'important');
      }
    }
  });

  // Content-aware page breaks. A single element taller than one page still
  // gets split — that is a CSS pagination constraint.
  await page.addStyleTag({
    content: `
      img, svg, picture, canvas, video, figure, pre, table, blockquote, li { break-inside: avoid; }
      h1, h2, h3, h4, h5, h6 { break-after: avoid; break-inside: avoid; }
      p { orphans: 3; widows: 3; }
    `,
  });

  const m = `${marginPx.toFixed(2)}px`;
  const pdfBytes = await page.pdf({
    width: `${pageWidthPx.toFixed(2)}px`,
    height: `${pageHeightPx.toFixed(2)}px`,
    margin: { top: m, bottom: m, left: m, right: m },
    printBackground: true,
    ...(opts.scale != null ? { scale: opts.scale } : {}),
  });

  const doc = await PDFDocument.load(pdfBytes);
  const pages = doc.getPages();

  // Draw the frame exactly on the content box edge — like a browser window
  // edge, so full-bleed backgrounds touch it with no white gutter. On every
  // page it closes right below where that page's content ends, so trailing
  // empty space that is not part of the web page (pagination gaps, the final
  // page's tail) stays outside the frame.
  if (opts.frame) {
    let ends = null;
    try {
      ends = await detectContentEnds(browser, pdfBytes, opts.margin * mmPt);
    } catch (err) {
      console.warn(
        `Note: content-end detection failed (${err?.message ?? err}); drawing full-height frames.`,
      );
    }
    const inset = opts.margin * mmPt;
    pages.forEach((p, i) => {
      const endY = ends?.[i];
      const { width, height } = p.getSize();
      if (ends && endY == null) {
        // Visually blank page (only background paint): erase it entirely.
        p.drawRectangle({ x: 0, y: 0, width, height, color: rgb(1, 1, 1) });
        return;
      }
      const bottom = endY != null ? Math.max(inset, endY) : inset;
      if (bottom > inset + 1) {
        // Below the frame is not part of the page — mask background bleed
        // (e.g. a footer's background color filling the rest of the sheet).
        p.drawRectangle({ x: 0, y: 0, width, height: bottom, color: rgb(1, 1, 1) });
      }
      p.drawRectangle({
        x: inset,
        y: bottom,
        width: width - inset * 2,
        height: height - inset - bottom,
        borderColor: rgb(0.62, 0.62, 0.62),
        borderWidth: 0.75,
      });
    });
  }
  await writeFile(output, await doc.save());

  console.log(`Saved: ${output} (${pages.length} pages, ${opts.format})`);
} catch (err) {
  console.error(`Error: ${err?.message ?? err}`);
  process.exitCode = 1;
} finally {
  await browser.close();
}
