#!/usr/bin/env node
/**
 * build-all.js – Build every language at once.
 *
 *   Option A — separate PDFs:  output/resume.pdf (EN) + output/resume-{fr,es,de,ar}.pdf
 *   Option B — switchable:     output/resume-multilang.html (one file, language toggle)
 *
 * Every language renders through the SAME template (templates/resume.hbs) via
 * src/render.js, so the format is identical across all of them.
 *
 *   node src/build-all.js
 */

const fs = require('fs');
const path = require('path');
const { renderToPdf, launchBrowser } = require('./generate');
const { renderHtml } = require('./render');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const OUT = path.join(ROOT, 'output');

// Order here = order of the language buttons + the per-language PDFs.
const LANGS = [
  { code: 'en', label: 'English',  dir: 'ltr', data: 'resume.json',    pdf: 'resume.pdf' },
  { code: 'fr', label: 'Français', dir: 'ltr', data: 'resume-fr.json', pdf: 'resume-fr.pdf' },
  { code: 'es', label: 'Español',  dir: 'ltr', data: 'resume-es.json', pdf: 'resume-es.pdf' },
  { code: 'de', label: 'Deutsch',  dir: 'ltr', data: 'resume-de.json', pdf: 'resume-de.pdf' },
  { code: 'ar', label: 'العربية',  dir: 'rtl', data: 'resume-ar.json', pdf: 'resume-ar.pdf' },
];

const extractStyle = (html) => (html.match(/<style>([\s\S]*?)<\/style>/i) || [, ''])[1];
const extractPage = (html) => {
  const m = html.match(/<body>([\s\S]*?)<\/body>/i);
  return m ? m[1].trim() : html;
};

/** Build the single switchable HTML containing every language. */
function buildMultilang() {
  let sharedStyle = '';
  const panes = [];

  for (const L of LANGS) {
    const file = path.join(DATA, L.data);
    if (!fs.existsSync(file)) {
      console.warn(`  (skipping ${L.code}: ${L.data} not found)`);
      continue;
    }
    const html = renderHtml(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (!sharedStyle) sharedStyle = extractStyle(html); // identical template for all
    panes.push(
      `  <section class="lang-pane" data-lang="${L.code}" dir="${L.dir}"` +
        `${L.code === 'en' ? '' : ' hidden'}>\n${extractPage(html)}\n  </section>`
    );
  }

  const buttons = LANGS.map(
    (L) =>
      `      <button type="button" data-target="${L.code}"` +
      `${L.code === 'en' ? ' class="active"' : ''}>${L.label}</button>`
  ).join('\n');

  const doc = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>M. Awais Akram – Résumé (Multilingual)</title>
<style>
${sharedStyle}
/* ── Language switcher (screen only — hidden when printing) ── */
.lang-switcher {
  position: sticky; top: 0; z-index: 50;
  display: flex; flex-wrap: wrap; justify-content: center; gap: 6px;
  padding: 12px; background: #0f172a;
}
.lang-switcher button {
  font-family: 'Inter', system-ui, sans-serif;
  font-size: 9pt; font-weight: 600; cursor: pointer;
  color: #cbd5e1; background: transparent;
  border: 1px solid #334155; border-radius: 999px;
  padding: 6px 16px; transition: all .15s ease;
}
.lang-switcher button:hover { color: #fff; border-color: #0ea5e9; }
.lang-switcher button.active { color: #fff; background: #0ea5e9; border-color: #0ea5e9; }
body { background: #e2e8f0; }
.lang-pane {
  max-width: 794px; margin: 24px auto; background: #fff;
  box-shadow: 0 1px 24px rgba(15, 23, 42, .12);
}
@media print {
  .lang-switcher { display: none; }
  body { background: #fff; }
  .lang-pane { box-shadow: none; max-width: none; margin: 0; }
  .lang-pane[hidden] { display: none; }
}
</style>
</head>
<body>
  <nav class="lang-switcher" aria-label="Resume language">
${buttons}
  </nav>
${panes.join('\n')}
<script>
  (function () {
    var panes = document.querySelectorAll('.lang-pane');
    var btns = document.querySelectorAll('.lang-switcher button');
    function show(lang) {
      panes.forEach(function (p) { p.hidden = p.dataset.lang !== lang; });
      btns.forEach(function (b) { b.classList.toggle('active', b.dataset.target === lang); });
      document.documentElement.lang = lang;
    }
    btns.forEach(function (b) {
      b.addEventListener('click', function () { show(b.dataset.target); });
    });
    show('en');
  })();
</script>
</body>
</html>
`;

  const out = path.join(OUT, 'resume-multilang.html');
  fs.writeFileSync(out, doc, 'utf8');
  console.log(`Multilang HTML → ${out}`);
}

async function main() {
  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

  // Option A — one PDF (+ HTML preview) per language, all through one browser
  const browser = await launchBrowser();
  try {
    for (const L of LANGS) {
      const file = path.join(DATA, L.data);
      if (!fs.existsSync(file)) {
        console.warn(`Skipping ${L.code}: ${L.data} not found — run "npm run translate" first.`);
        continue;
      }
      await renderToPdf(browser, file, path.join(OUT, L.pdf));
    }
  } finally {
    await browser.close();
  }

  // Option B — single switchable file
  buildMultilang();

  console.log(`\nDone. Languages: ${LANGS.map((l) => l.code).join(', ')}`);
}

main().catch((err) => {
  console.error('build-all failed:', err.message);
  process.exit(1);
});
