#!/usr/bin/env node
/**
 * generate.js – Compile resume.json + resume.hbs → HTML preview + PDF
 *
 * Usage:
 *   node src/generate.js                          # uses data/resume.json
 *   node src/generate.js data/my-variant.json     # custom data file
 *   node src/generate.js data/resume.json output/custom-name.pdf
 *
 * Exports launchBrowser() + renderToPdf() so build-all.js can render every
 * language through ONE browser instance (faster and avoids the flaky
 * "Printing failed" you get from churning a browser per file on Windows).
 */

const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const { renderHtml } = require('./render');

const ROOT = path.resolve(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT, 'output');
const PAGE_WIDTH = 794; // A4 width @ 96dpi, in CSS px

async function launchBrowser() {
  // Prefer system Chrome when Puppeteer's bundled build is absent
  const SYSTEM_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const launchOpts = {
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  };
  if (fs.existsSync(SYSTEM_CHROME)) launchOpts.executablePath = SYSTEM_CHROME;
  return puppeteer.launch(launchOpts);
}

/** Render one data file to a single-continuous-page PDF using an open browser. */
async function renderToPdf(browser, dataFile, pdfOut) {
  if (!fs.existsSync(dataFile)) throw new Error(`Data file not found: ${dataFile}`);

  const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  const html = renderHtml(data);

  // Write HTML preview alongside the PDF
  const htmlOut = pdfOut.replace(/\.pdf$/i, '.html');
  fs.writeFileSync(htmlOut, html, 'utf8');
  console.log(`HTML preview → ${htmlOut}`);

  // printToPDF intermittently throws "Printing failed" on Windows, especially
  // for tall single pages rendered back-to-back. Retrying on the SAME page
  // doesn't recover it — so each attempt gets a fresh page.
  const MAX_ATTEMPTS = 3;
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const page = await browser.newPage();
    try {
      // 2× device scale → crisper edges (text/SVG stay vector either way)
      await page.setViewport({ width: PAGE_WIDTH, height: 1123, deviceScaleFactor: 2 });
      await page.emulateMediaType('print');
      await page.setContent(html, { waitUntil: 'networkidle0' });
      // Wait for web fonts (Inter / Noto Naskh Arabic) before capturing
      await page.evaluateHandle('document.fonts.ready');

      // ── Single continuous page (no pagination) ──
      // Measure the full rendered height at A4 width and emit one tall page,
      // so the PDF is one long scrollable document with no page breaks.
      const contentHeight = await page.evaluate(() => {
        const b = document.body;
        const h = document.documentElement;
        return Math.ceil(Math.max(
          b.scrollHeight, b.offsetHeight,
          h.clientHeight, h.scrollHeight, h.offsetHeight
        ));
      });

      // Let layout/paint fully flush before asking Chrome to print.
      await new Promise((r) => setTimeout(r, 120));

      await page.pdf({
        path: pdfOut,
        width: `${PAGE_WIDTH}px`,
        height: `${contentHeight}px`,
        // @page margin is 0 — body/header padding owns the edges
        margin: { top: '0', bottom: '0', left: '0', right: '0' },
        printBackground: true,
        pageRanges: '1', // safety net against a stray rounding page
      });
      console.log(`PDF generated  → ${pdfOut}`);
      await page.close();
      return;
    } catch (err) {
      lastErr = err;
      try { await page.close(); } catch (_) { /* ignore */ }
      if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  throw new Error(
    `PDF render failed for ${path.basename(dataFile)} after ${MAX_ATTEMPTS} attempts: ` +
      (lastErr && lastErr.message)
  );
}

/** Convenience wrapper: launch a browser, render one file, close. */
async function generate(dataFile, pdfOut) {
  if (!fs.existsSync(dataFile)) {
    console.error(`Data file not found: ${dataFile}`);
    process.exit(1);
  }
  const browser = await launchBrowser();
  try {
    await renderToPdf(browser, dataFile, pdfOut);
  } finally {
    await browser.close();
  }
}

module.exports = { generate, renderToPdf, launchBrowser };

// ── CLI entry point (only when run directly, not when required) ──
if (require.main === module) {
  const dataArg = process.argv[2] || path.join(ROOT, 'data', 'resume.json');
  const dataFile = path.resolve(dataArg);
  const baseName = path.basename(dataFile, '.json');

  if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const pdfOut = process.argv[3]
    ? path.resolve(process.argv[3])
    : path.join(OUTPUT_DIR, `${baseName}.pdf`);

  generate(dataFile, pdfOut).catch((err) => {
    console.error('Generation failed:', err.message);
    process.exit(1);
  });
}
