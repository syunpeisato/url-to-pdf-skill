#!/usr/bin/env node
// Convert a web page URL into a print-friendly PDF:
// - content-aware page breaks (images/tables/code blocks are kept intact)
// - a thin frame drawn on every page around the content area
// - supports localhost URLs (runs on the local machine)

import { chromium } from 'playwright';
import { LineCapStyle, PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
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
  --plan <dir>          Pass 1: analyze the page — write preview tiles and
                        plan.json (break candidates) into <dir>; no PDF output
  --breaks <ids>        Pass 2: force page breaks before the given candidate
                        ids from plan.json (requires --plan <dir>)
  --max-size <MB>       If the PDF exceeds <MB>, shrink it to fit by
                        rasterizing pages (e.g. 33 for a 35MB mail limit).
                        Text stops being selectable — only used when needed
  --no-page-numbers     Do not print "n / total" below the frame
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
    maxSize: null,
    pageNumbers: true,
    plan: null,
    breaks: null,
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
      case '--max-size':
        opts.maxSize = Number(argv[++i]);
        break;
      case '--no-page-numbers':
        opts.pageNumbers = false;
        break;
      case '--plan':
        opts.plan = argv[++i];
        break;
      case '--breaks':
        opts.breaks = argv[++i];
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

// Shrink an oversized PDF to fit `maxBytes` by rasterizing each page to JPEG
// and rebuilding the document, stepping down resolution/quality until it fits.
// Text stops being selectable, so this only runs when the PDF is too large to
// send. Returns the smallest attempt made, or null if rasterizing failed.
async function compressToFit(pdfBytes, maxBytes) {
  const require = createRequire(import.meta.url);
  const pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const [pdfSrc, workerSrc] = await Promise.all([
    readFile(path.join(pdfjsDir, 'build', 'pdf.min.mjs'), 'utf8'),
    readFile(path.join(pdfjsDir, 'build', 'pdf.worker.min.mjs'), 'utf8'),
  ]);
  // Same loopback-server trick as detectContentEnds: large PDFs crash the
  // renderer when passed through the devtools protocol.
  const server = http.createServer((req, res) => {
    if (req.url === '/doc.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdfBytes.length });
      res.end(Buffer.from(pdfBytes));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>pdf</title>');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const worker = await chromium.launch();
  const page = await worker.newPage();
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const numPages = await page.evaluate(
      async ({ pdfSrc, workerSrc }) => {
        const blobUrl = (src) => URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        const pdfjs = await import(blobUrl(pdfSrc));
        pdfjs.GlobalWorkerOptions.workerSrc = blobUrl(workerSrc);
        const bytes = new Uint8Array(await (await fetch('/doc.pdf')).arrayBuffer());
        window.__doc = await pdfjs.getDocument({ data: bytes }).promise;
        return window.__doc.numPages;
      },
      { pdfSrc, workerSrc },
    );
    // Tried best-first, stopping at the first that fits, so the output keeps as
    // much quality as the size budget allows. scale 1 = 72dpi of the page's own
    // size; these pages are already sized to the device width, so scale 3 lands
    // near 450dpi and scale 2 near 300dpi once printed on A4.
    const PRESETS = [
      { scale: 3.0, quality: 0.94, label: '3.0x / q94' },
      { scale: 2.4, quality: 0.9, label: '2.4x / q90' },
      { scale: 2.0, quality: 0.86, label: '2.0x / q86' },
      { scale: 1.6, quality: 0.8, label: '1.6x / q80' },
      { scale: 1.25, quality: 0.72, label: '1.25x / q72' },
      { scale: 1.0, quality: 0.65, label: '1.0x / q65' },
      { scale: 0.8, quality: 0.55, label: '0.8x / q55' },
    ];
    let best = null;
    for (const preset of PRESETS) {
      const out = await PDFDocument.create();
      for (let n = 1; n <= numPages; n++) {
        const tile = await page.evaluate(
          async ({ n, scale, quality }) => {
            const pg = await window.__doc.getPage(n);
            const base = pg.getViewport({ scale: 1 });
            const MAX_DIM = 12000; // stay clear of the browser's canvas limits
            const safe = Math.min(scale, MAX_DIM / Math.max(base.width, base.height));
            const vp = pg.getViewport({ scale: safe });
            const canvas = document.createElement('canvas');
            canvas.width = Math.ceil(vp.width);
            canvas.height = Math.ceil(vp.height);
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff'; // JPEG has no alpha
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            await pg.render({ canvasContext: ctx, viewport: vp }).promise;
            const url = canvas.toDataURL('image/jpeg', quality);
            pg.cleanup();
            canvas.width = canvas.height = 0;
            return { b64: url.slice(url.indexOf(',') + 1), w: base.width, h: base.height };
          },
          { n, scale: preset.scale, quality: preset.quality },
        );
        const img = await out.embedJpg(Buffer.from(tile.b64, 'base64'));
        const p = out.addPage([tile.w, tile.h]);
        p.drawImage(img, { x: 0, y: 0, width: tile.w, height: tile.h });
      }
      const bytes = await out.save();
      best = { bytes, preset };
      if (bytes.length <= maxBytes) break;
    }
    return best;
  } finally {
    await Promise.race([worker.close().catch(() => {}), new Promise((r) => setTimeout(r, 10000))]);
    server.close();
  }
}

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

// Detect, for every page, the PDF y-coordinate (from the page bottom) where
// visible content ends. The freshly printed PDF is rasterized with pdf.js in a
// blank page of the already-running headless browser, and each page is scanned
// upward from the bottom of the content box for the first pixel row that
// differs from the page background. Returns one entry per page: a number, or
// null for a visually blank page.
async function detectContentEnds(pdfBytes, marginPt) {
  const require = createRequire(import.meta.url);
  const pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const [pdfSrc, workerSrc] = await Promise.all([
    readFile(path.join(pdfjsDir, 'build', 'pdf.min.mjs'), 'utf8'),
    readFile(path.join(pdfjsDir, 'build', 'pdf.worker.min.mjs'), 'utf8'),
  ]);
  // A dedicated lightweight browser: isolated from the (possibly memory-heavy)
  // capture browser, with its own plain origin so no site CSP interferes with
  // blob imports. The PDF is served over a loopback HTTP server — passing
  // large PDFs through the devtools protocol crashes the renderer.
  const server = http.createServer((req, res) => {
    if (req.url === '/doc.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdfBytes.length });
      res.end(pdfBytes);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>pdf</title>');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const analyzer = await chromium.launch();
  const page = await analyzer.newPage();
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const work = page.evaluate(
      async ({ pdfSrc, workerSrc, marginPt }) => {
        const blobUrl = (src) => URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        const pdfjs = await import(blobUrl(pdfSrc));
        pdfjs.GlobalWorkerOptions.workerSrc = blobUrl(workerSrc);
        const bytes = new Uint8Array(await (await fetch('/doc.pdf')).arrayBuffer());
        const doc = await pdfjs.getDocument({ data: bytes }).promise;
        const RENDER_SCALE = 0.5; // half resolution: enough for row detection, 4x less memory
        const ends = [];
        for (let n = 1; n <= doc.numPages; n++) {
          const pg = await doc.getPage(n);
          const viewport = pg.getViewport({ scale: RENDER_SCALE });
          const canvas = document.createElement('canvas');
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await pg.render({ canvasContext: ctx, viewport }).promise;
          const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
          pg.cleanup(); // free decoded images before the next page
          const marginC = marginPt * RENDER_SCALE;
          const left = Math.max(0, Math.floor(marginC));
          const right = Math.min(canvas.width, Math.ceil(canvas.width - marginC));
          const top = Math.max(0, Math.floor(marginC));
          const bottom = Math.min(canvas.height, Math.ceil(canvas.height - marginC));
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
          ends.push(endY === null ? null : (canvas.height - (endY + 1)) / RENDER_SCALE);
        }
        return ends;
      },
      { pdfSrc, workerSrc, marginPt },
    );
    return await Promise.race([
      work,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('content-end detection timed out (120s)')), 120000),
      ),
    ]);
  } finally {
    server.close();
    await Promise.race([
      analyzer.close().catch(() => {}),
      new Promise((r) => setTimeout(r, 10000)),
    ]);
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
// One "page millimetre" in CSS px / PDF points (a CSS px prints as 0.75pt).
const pxPerMm = pageWidthPx / paperWidthMm;
const mmPt = pxPerMm * 0.75;
// Vertical breathing room between the frame and the content (mm-equivalent):
// the frame hugs the content horizontally, but keeps this gap above/below.
const frameGapPx = 4 * pxPerMm;
const frameGapPt = 4 * mmPt;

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
  // Half-loaded images print as gray bands: force lazy images to load and
  // wait for every image to be fully decoded.
  await page.evaluate(() => {
    for (const img of document.images) img.loading = 'eager';
  });
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  await page
    .evaluate(async () => {
      await Promise.all(
        [...document.images].map((img) => (img.decode ? img.decode().catch(() => {}) : null)),
      );
    })
    .catch(() => {});

  // Chromium's PDF pipeline mis-rasterizes images it has to clip or scale
  // heavily at print time: the missing part comes out as a gray band, even
  // though the element renders correctly on screen and under print emulation.
  // Fix it by computing what the browser actually shows — the visible
  // intersection with any clipping ancestor, after object-fit — baking exactly
  // that into the image at print resolution, and laying the image directly
  // over the visible rect. Printing is then a plain bitmap blit.
  const baked = await page.evaluate(async (ratio) => {
    let count = 0;
    for (const img of [...document.images]) {
      const nw = img.naturalWidth;
      const nh = img.naturalHeight;
      if (!nw || !nh) continue;
      const ib = img.getBoundingClientRect();
      if (ib.width < 2 || ib.height < 2) continue;
      const cs = getComputedStyle(img);
      const fit = cs.objectFit;
      if (fit !== 'cover' && fit !== 'fill') continue; // leave letterboxing modes alone

      // Visible rect: the element box clipped by every clipping ancestor.
      let vis = { left: ib.left, top: ib.top, right: ib.right, bottom: ib.bottom };
      let clipper = null;
      for (let el = img.parentElement; el && el !== document.body; el = el.parentElement) {
        const ecs = getComputedStyle(el);
        if (!/hidden|clip|auto|scroll/.test(`${ecs.overflow} ${ecs.overflowX} ${ecs.overflowY}`)) {
          continue;
        }
        const r = el.getBoundingClientRect();
        vis = {
          left: Math.max(vis.left, r.left),
          top: Math.max(vis.top, r.top),
          right: Math.min(vis.right, r.right),
          bottom: Math.min(vis.bottom, r.bottom),
        };
        clipper = clipper ?? el;
      }
      const visW = vis.right - vis.left;
      const visH = vis.bottom - vis.top;
      if (visW < 2 || visH < 2) continue;

      // Map the visible rect back onto the source pixels.
      let s = 1;
      let ox = 0;
      let oy = 0;
      if (fit === 'cover') {
        s = Math.max(ib.width / nw, ib.height / nh);
        const [rawX, rawY] = cs.objectPosition.split(' ');
        const fx = rawX?.endsWith('%') ? parseFloat(rawX) / 100 : 0.5;
        const fy = rawY?.endsWith('%') ? parseFloat(rawY) / 100 : 0.5;
        ox = (ib.width - nw * s) * (Number.isFinite(fx) ? fx : 0.5);
        oy = (ib.height - nh * s) * (Number.isFinite(fy) ? fy : 0.5);
      } else {
        s = 1; // fill: the source is stretched onto the box
      }
      const toSrc = (dx, dy) =>
        fit === 'cover'
          ? [(dx - ox) / s, (dy - oy) / s]
          : [(dx / ib.width) * nw, (dy / ib.height) * nh];
      const [sx0, sy0] = toSrc(vis.left - ib.left, vis.top - ib.top);
      const [sx1, sy1] = toSrc(vis.right - ib.left, vis.bottom - ib.top);
      const sx = Math.max(0, Math.min(nw, sx0));
      const sy = Math.max(0, Math.min(nh, sy0));
      const sw = Math.max(1, Math.min(nw - sx, sx1 - sx0));
      const sh = Math.max(1, Math.min(nh - sy, sy1 - sy0));

      const outW = Math.min(8000, Math.max(1, Math.round(visW * ratio)));
      const outH = Math.min(8000, Math.max(1, Math.round(visH * ratio)));
      const untouched = sw >= nw - 1 && sh >= nh - 1 && nw <= outW * 1.2;
      if (untouched) continue; // already at print size and fully visible

      try {
        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outW, outH);
        // JPEG has no alpha — a transparent logo would come out on black, so
        // keep any image that carries transparency as PNG.
        let hasAlpha = false;
        const { data } = ctx.getImageData(0, 0, outW, outH);
        for (let i = 3; i < data.length; i += 4) {
          if (data[i] < 250) {
            hasAlpha = true;
            break;
          }
        }
        // throws if the canvas is cross-origin tainted
        const url = hasAlpha ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.92);
        img.removeAttribute('srcset');
        img.removeAttribute('sizes');
        img.src = url;
        img.style.setProperty('object-fit', 'fill', 'important');
        // Lay the bitmap exactly over the area it used to occupy visually, so
        // nothing has to be clipped away at print time.
        const anchor = clipper ?? img.parentElement;
        if (anchor && (visW < ib.width - 1 || visH < ib.height - 1)) {
          if (getComputedStyle(anchor).position === 'static') {
            anchor.style.setProperty('position', 'relative', 'important');
          }
          const ar = anchor.getBoundingClientRect();
          img.style.setProperty('position', 'absolute', 'important');
          img.style.setProperty('left', `${vis.left - ar.left}px`, 'important');
          img.style.setProperty('top', `${vis.top - ar.top}px`, 'important');
          img.style.setProperty('right', 'auto', 'important');
          img.style.setProperty('bottom', 'auto', 'important');
          img.style.setProperty('width', `${visW}px`, 'important');
          img.style.setProperty('height', `${visH}px`, 'important');
        }
        if (img.decode) await img.decode().catch(() => {});
        count++;
      } catch {
        /* tainted canvas or decode failure: leave the original in place */
      }
    }
    return count;
  }, 2.5);
  if (baked) console.log(`Baked ${baked} image(s) to print resolution.`);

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
      [id*="devtools" i], [class*="devtools" i], nuxt-devtools { display: none !important; }
    `,
  });

  const contentHeightPerPagePx = Math.floor(pageHeightPx - 2 * (marginPx + frameGapPx));

  if (opts.plan && !opts.breaks) {
    // Pass 1: emit preview tiles + break candidates for the agent to review.
    // Runs after all DOM preparation, so measured positions match the print
    // layout (viewport width == print layout width, scale 1).
    await mkdir(opts.plan, { recursive: true });
    const analysis = await page.evaluate(() => {
      const totalHeight = Math.ceil(document.documentElement.scrollHeight);
      const seen = new Set();
      const candidates = [];
      // Forced breaks work in block flow and column flex, but not between
      // side-by-side items: skip elements inside row-flex or grid ancestors.
      const isBreakable = (el) => {
        for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
          const cs = getComputedStyle(p);
          if (cs.display.includes('grid')) return false;
          if (cs.display.includes('flex') && !cs.flexDirection.startsWith('column')) return false;
        }
        return true;
      };
      const pathOf = (el) => {
        const parts = [];
        for (let cur = el; cur && cur !== document.body; cur = cur.parentElement) {
          const parent = cur.parentElement;
          if (!parent) break;
          parts.unshift(
            `${cur.tagName.toLowerCase()}:nth-child(${[...parent.children].indexOf(cur) + 1})`,
          );
        }
        return `body > ${parts.join(' > ')}`;
      };
      const walk = (el, depth) => {
        for (const child of el.children) {
          const cs = getComputedStyle(child);
          if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed')
            continue;
          const rect = child.getBoundingClientRect();
          const top = Math.round(rect.top + window.scrollY);
          if (rect.height >= 40 && top > 8 && !seen.has(top) && isBreakable(child)) {
            seen.add(top);
            const text = (child.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
            const cls = String(child.className || '')
              .trim()
              .split(/\s+/)
              .slice(0, 2)
              .join('.');
            candidates.push({
              top,
              height: Math.round(rect.height),
              selector: pathOf(child),
              label: `<${child.tagName.toLowerCase()}${cls ? ` .${cls}` : ''}> ${text}`,
            });
          }
          if (depth < 8 && child.children.length) walk(child, depth + 1);
        }
      };
      walk(document.body, 1);
      candidates.sort((a, b) => a.top - b.top);
      return { totalHeight, candidates };
    });
    const candidates = analysis.candidates.map((c, i) => ({ id: `c${i + 1}`, ...c }));
    const tiles = [];
    const tileH = 1600;
    for (let y = 0, i = 1; y + 20 < analysis.totalHeight; y += tileH, i++) {
      const file = `preview-${String(i).padStart(2, '0')}.png`;
      await page.screenshot({
        path: path.join(opts.plan, file),
        fullPage: true,
        clip: { x: 0, y, width: targetWidth, height: Math.min(tileH, analysis.totalHeight - y) },
        scale: 'css',
      });
      tiles.push({ file, top: y, bottom: Math.min(y + tileH, analysis.totalHeight) });
    }
    await writeFile(
      path.join(opts.plan, 'plan.json'),
      JSON.stringify(
        {
          url,
          device: opts.device,
          landscape: opts.landscape,
          totalHeightPx: analysis.totalHeight,
          contentHeightPerPagePx,
          instructions:
            'Look at every preview tile, then choose break candidate ids so that every segment (between consecutive chosen tops, including the first and last segment) fits within contentHeightPerPagePx. Prefer starts of sections/headings; keep an image with its caption. Then re-run with: --plan <dir> --breaks id1,id2,...',
          tiles,
          candidates,
        },
        null,
        2,
      ),
    );
    console.log(
      `Plan written to ${path.resolve(opts.plan)}: ${candidates.length} break candidates, ` +
        `${tiles.length} preview tiles. Page capacity: ${contentHeightPerPagePx}px, total height: ${analysis.totalHeight}px.`,
    );
    await browser.close();
    process.exit(0);
  }

  // In --breaks mode the page edges are known, so per-page content ends can be
  // measured from DOM rects (px from each segment start) — no rasterization.
  let presetEndsPx = null;

  if (opts.breaks) {
    // Pass 2: force page breaks before the chosen candidates from plan.json.
    if (!opts.plan) {
      console.error('--breaks requires --plan <dir> pointing at the pass-1 output.');
      process.exit(1);
    }
    const planData = JSON.parse(await readFile(path.join(opts.plan, 'plan.json'), 'utf8'));
    const byId = new Map(planData.candidates.map((c) => [c.id, c]));
    const chosen = opts.breaks
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((id) => {
        const c = byId.get(id);
        if (!c) {
          console.error(`Unknown break id "${id}" — not present in ${path.join(opts.plan, 'plan.json')}`);
          process.exit(1);
        }
        return c;
      });
    const applied = await page.evaluate((selectors) => {
      const missed = [];
      const tops = [];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (!el) {
          missed.push(sel);
          continue;
        }
        el.style.setProperty('break-before', 'page', 'important');
        tops.push(Math.round(el.getBoundingClientRect().top + window.scrollY));
      }
      return { missed, tops, total: Math.ceil(document.documentElement.scrollHeight) };
    }, chosen.map((c) => c.selector));
    for (const sel of applied.missed) console.warn(`Note: break target not found, skipped: ${sel}`);
    const edges = [0, ...applied.tops.sort((a, b) => a - b), applied.total];
    for (let i = 1; i < edges.length; i++) {
      const seg = edges[i] - edges[i - 1];
      if (seg > contentHeightPerPagePx + 1) {
        console.warn(
          `Note: segment ${i} is ${seg}px, taller than one page (${contentHeightPerPagePx}px); ` +
            'Chromium will split it automatically — consider adding a break inside it.',
        );
      }
    }
    presetEndsPx = await page.evaluate((segEdges) => {
      const rects = [];
      for (const el of document.querySelectorAll('body *')) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility !== 'visible') continue;
        const r = el.getBoundingClientRect();
        if (r.height < 1 || r.width < 1) continue;
        rects.push([r.top + window.scrollY, r.bottom + window.scrollY]);
      }
      const ends = [];
      for (let i = 1; i < segEdges.length; i++) {
        const s = segEdges[i - 1];
        const e = segEdges[i];
        let end = null;
        for (const [top, bottom] of rects) {
          if (top >= e || bottom <= s) continue;
          const clipped = Math.min(bottom, e);
          if (end === null || clipped > end) end = clipped;
        }
        ends.push(end === null ? null : end - s);
      }
      return ends;
    }, edges);
  }

  const mSide = `${marginPx.toFixed(2)}px`;
  const mVert = `${(marginPx + frameGapPx).toFixed(2)}px`;
  const pdfBytes = await page.pdf({
    width: `${pageWidthPx.toFixed(2)}px`,
    height: `${pageHeightPx.toFixed(2)}px`,
    margin: { top: mVert, bottom: mVert, left: mSide, right: mSide },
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
  let livePages = null; // pages still in the document after blank-page removal
  if (opts.frame) {
    let ends = null;
    if (presetEndsPx && presetEndsPx.length === pages.length) {
      ends = presetEndsPx.map((v) =>
        v == null
          ? null
          : (pageHeightPx - marginPx - frameGapPx - Math.min(v, contentHeightPerPagePx)) * 0.75,
      );
    } else {
      try {
        ends = await detectContentEnds(pdfBytes, opts.margin * mmPt);
      } catch (err) {
        console.warn(
          `Note: content-end detection failed (${err?.message ?? err}); drawing full-height frames.`,
        );
      }
    }
    const inset = opts.margin * mmPt;
    const frameColor = rgb(0.62, 0.62, 0.62);
    const lineWidth = 0.4 * mmPt; // scales with the page size
    const framed = pages.map((_, i) => !ends || ends[i] != null);
    // Drop visually blank pages outright, so they claim neither a frame nor a
    // page number.
    for (let i = pages.length - 1; i >= 0; i--) if (!framed[i]) doc.removePage(i);
    const kept = pages.filter((_, i) => framed[i]);
    livePages = kept;
    const keptEnds = ends ? ends.filter((_, i) => framed[i]) : null;

    // The horizontal edges carry meaning: a straight rule opens or closes the
    // document, while a gentle wave says the page runs on to the next sheet.
    const drawWave = (p, x0, x1, y) => {
      const halves = Math.max(2, Math.round((x1 - x0) / (4 * mmPt))); // ~8mm wavelength
      const w = (x1 - x0) / halves;
      const amp = 0.8 * mmPt;
      let d = 'M 0 0';
      for (let i = 0; i < halves; i++) {
        // SVG y grows downward, so a negative control point bulges upward.
        d += ` q ${(w / 2).toFixed(2)} ${(i % 2 ? amp : -amp).toFixed(2)} ${w.toFixed(2)} 0`;
      }
      p.drawSvgPath(d, { x: x0, y, borderColor: frameColor, borderWidth: lineWidth });
    };

    kept.forEach((p, i) => {
      const endY = keptEnds?.[i];
      const { width, height } = p.getSize();
      const bottom = endY != null ? Math.max(inset, endY - frameGapPt) : inset;
      if (bottom > inset + 1) {
        // Below the frame is not part of the page — mask background bleed
        // (e.g. a footer's background color filling the rest of the sheet).
        p.drawRectangle({ x: 0, y: 0, width, height: bottom, color: rgb(1, 1, 1) });
      }
      const right = width - inset;
      const top = height - inset;
      // Projecting caps overlap at the corners, so the frame reads as one
      // continuous outline rather than four separate strokes.
      const line = (x1, y1, x2, y2) =>
        p.drawLine({
          start: { x: x1, y: y1 },
          end: { x: x2, y: y2 },
          thickness: lineWidth,
          color: frameColor,
          lineCap: LineCapStyle.Projecting,
        });
      line(inset, bottom, inset, top); // left
      line(right, bottom, right, top); // right
      if (i === 0) line(inset, top, right, top);
      else drawWave(p, inset, right, top); // continued from the previous page
      if (i === kept.length - 1) line(inset, bottom, right, bottom);
      else drawWave(p, inset, right, bottom); // continues overleaf
    });
  }

  // Page numbers sit below the frame, in the margin: they are document
  // furniture, not part of the captured web page.
  // Not doc.getPages(): pdf-lib serves that from a cache that removePage()
  // does not invalidate, so after dropping blank pages it is stale.
  const finalPages = livePages ?? pages;
  if (opts.pageNumbers && finalPages.length > 1) {
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const size = 2.8 * mmPt;
    const numberY = opts.margin * mmPt * 0.36;
    finalPages.forEach((p, i) => {
      const label = `${i + 1} / ${finalPages.length}`;
      p.drawText(label, {
        x: (p.getWidth() - font.widthOfTextAtSize(label, size)) / 2,
        y: numberY,
        size,
        font,
        color: rgb(0.45, 0.45, 0.45),
      });
    });
  }
  let bytes = await doc.save();
  const pageCount = finalPages.length;
  let note = '';
  const limit = opts.maxSize ? opts.maxSize * 1024 * 1024 : null;
  if (limit && bytes.length > limit) {
    console.log(
      `Output is ${formatMB(bytes.length)}, over the ${opts.maxSize}MB limit; compressing...`,
    );
    const result = await compressToFit(bytes, limit);
    if (result) {
      bytes = result.bytes;
      note =
        bytes.length <= limit
          ? ` — rasterized at ${result.preset.label} to fit; text is no longer selectable`
          : ` — rasterized at ${result.preset.label}, still over ${opts.maxSize}MB`;
    }
  }
  await writeFile(output, bytes);

  console.log(
    `Saved: ${output} (${pageCount} pages, ${opts.format}, ${formatMB(bytes.length)})${note}`,
  );
} catch (err) {
  console.error(`Error: ${err?.message ?? err}`);
  process.exitCode = 1;
} finally {
  // A crashed capture browser can make close() hang; don't wait forever.
  await Promise.race([browser.close().catch(() => {}), new Promise((r) => setTimeout(r, 10000))]);
}
process.exit(process.exitCode ?? 0);
