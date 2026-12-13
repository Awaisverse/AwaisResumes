#!/usr/bin/env node
/**
 * cover-letter.js – Local cover-letter bot (CLI).
 *
 * Front-end only: gathers the job details, then hands everything to the shared
 * pipeline in cover-core.js and reports each stage as it happens.
 *
 *   DECODE ∥ RESEARCH → STRATEGY → WRITE → AUDIT → CRITIQUE → REVISE
 *
 * The letter is scored 0–100 by Gemini acting as the hiring manager, over a
 * mechanical audit (keyword coverage, word count, clichés, unverified numbers),
 * and rewritten until it clears the bar. See cover-core.js for the reasoning.
 *
 * Output → "cover letters/":
 *   cover-letter-<Company>-<Role>[-<lang>].pdf
 *   cover-letter-<Company>-<Role>[-<lang>]-research.md   ← full application brief
 *
 * Interactive:        npm run cover
 * Non-interactive:    npm run cover -- --company "Acme" --role "AI Engineer" --job-file jd.txt
 *                     npm run cover -- --company "Acme" --role "AI Engineer" --job "..." \
 *                                      --manager "Jane Doe" --location "Berlin" --lang en \
 *                                      --tone professional --words 320 --target 88 --passes 2
 *
 * Env: a Google service account (GOOGLE_PALM_API_SECRET_*) or GEMINI_API_KEY.
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const { hasKey, authInfo } = require('./gemini');
const { launchBrowser, htmlToPdf } = require('./generate');
const core = require('./cover-core');
const { summarize } = require('./hiring-intel');
const { reportResearch } = require('./company-research');
const { loadPostingFromUrl } = require('./posting-fetch');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'cover letters');

// ── CLI args ────────────────────────────────────────────────────────────────
function parseArgs() {
  const a = process.argv.slice(2);
  const o = { company: null, role: null, manager: null, location: null,
              lang: null, tone: null, words: 320, job: null, jobFile: null, out: null,
              target: core.TARGET_SCORE, passes: core.MAX_REVISIONS };
  for (let i = 0; i < a.length; i++) {
    const next = () => a[++i];
    switch (a[i]) {
      case '--company':  o.company = next(); break;
      case '--role':     o.role = next(); break;
      case '--manager':  o.manager = next(); break;
      case '--location': o.location = next(); break;
      case '--lang':     o.lang = (next() || '').toLowerCase(); break;
      case '--tone':     o.tone = next(); break;
      case '--words':    o.words = parseInt(next(), 10) || 320; break;
      case '--target':   o.target = parseInt(next(), 10) || core.TARGET_SCORE; break;
      case '--passes':   o.passes = Math.max(0, parseInt(next(), 10) || 0); break;
      case '--job':      o.job = next(); break;
      case '--job-file': o.jobFile = next(); break;
      case '--out':      o.out = next(); break;
      case '--url':      o.url = next(); break;
      case '--research': o.research = (next() || '').toLowerCase(); break;
      case '--fresh':    o.fresh = true; break;
      default: break;
    }
  }
  return o;
}

// ── readline helpers ──────────────────────────────────────────────────────────
function ask(rl, q) {
  return new Promise((resolve) => rl.question(q, (ans) => resolve(ans.trim())));
}
function askMultiline(rl, prompt, sentinel = 'END') {
  return new Promise((resolve) => {
    process.stdout.write(prompt + '\n');
    const lines = [];
    const onLine = (line) => {
      if (line.trim().toUpperCase() === sentinel) {
        rl.removeListener('line', onLine);
        resolve(lines.join('\n').trim());
      } else {
        lines.push(line);
      }
    };
    rl.on('line', onLine);
  });
}

const render = (browser, resume, letter, lang, pdfOut) =>
  htmlToPdf(browser, core.renderLetterHtml(core.buildRenderData(resume, letter, lang)), pdfOut, { writeHtml: false });

/** Compact console reporter for the pipeline's progress events. */
function reporter() {
  return (stage, d) => {
    switch (stage) {
      case 'analyze':
        console.log('\n🔎 Decoding the posting and researching the company (in parallel)…');
        break;
      case 'analyzed':
        console.log(
          `   ${d.queries} search${d.queries === 1 ? '' : 'es'} · ${d.sources} sources · ` +
          `${d.keywords.length} ATS keyword${d.keywords.length === 1 ? '' : 's'} extracted`
        );
        if (d.keywords.length) console.log(`   ↳ ${d.keywords.slice(0, 8).join(' · ')}`);
        break;
      case 'intel':
        console.log('\n🧭 Hiring intelligence (deterministic read of the posting vs your résumé)');
        console.log(summarize(d.intel).split('\n').map((l) => '   ' + l).join('\n'));
        break;
      case 'strategy':
        console.log('\n🧠 Thinking through the competitive angle…');
        break;
      case 'strategised':
        console.log(`   Positioning: ${d.positioning}`);
        if (d.edge && d.edge.length) console.log(`   Your edge: ${d.edge.slice(0, 3).join(' · ')}`);
        break;
      case 'write':
        console.log('\n✍️  Writing the draft…');
        break;
      case 'critique':
        console.log(`\n🧐 Review pass ${d.pass} — reading it as the hiring manager…`);
        break;
      case 'critiqued': {
        const flag = d.score >= 88 ? '✅' : d.score >= 75 ? '🟡' : '🔴';
        console.log(
          `   ${flag} ${d.score}/100 · shortlist: ${d.shortlist ? 'yes' : 'no'} · ` +
          `${d.words} words · ${d.coverage == null ? 'n/a' : d.coverage + '%'} keyword coverage · ${d.fixes} fix(es)`
        );
        console.log(`   "${d.verdict}"`);
        break;
      }
      case 'revise':
        console.log('   ↻ Applying the reviewer’s fixes…');
        break;
      case 'reverted':
        console.log(`   ⤺ The last rewrite scored lower — keeping pass ${d.pass} (${d.score}/100).`);
        break;
      default:
        reportResearch(stage, d);
        break;
    }
  };
}

/** Final scorecard printed to the console. */
function printScorecard(critique, audit) {
  if (!critique) return;
  const labels = {
    hook: 'Opening hook', evidence: 'Evidence', companyInsight: 'Company insight',
    differentiation: 'Differentiation', atsAlignment: 'ATS alignment',
    concision: 'Concision', authenticity: 'Authenticity',
  };
  console.log('\n📊 Final scorecard');
  for (const [k, label] of Object.entries(labels)) {
    const v = critique.scores[k];
    if (v === undefined) continue;
    const filled = Math.round(v);
    console.log(`   ${label.padEnd(20)} ${'█'.repeat(filled)}${'░'.repeat(Math.max(0, 10 - filled))} ${v}/10`);
  }
  console.log(`   ${'OVERALL'.padEnd(20)} ${critique.overall}/100 — ${critique.verdict}`);
  if (audit) {
    console.log(
      `   ${'Mechanics'.padEnd(20)} ${audit.wordCount}/${audit.wordBudget} words · ` +
      `${audit.keywords.coveragePct == null ? 'n/a' : audit.keywords.coveragePct + '%'} keywords · ` +
      `${audit.cliches.length} clichés · ${audit.unsupportedNumbers.length} unverified numbers`
    );
    const voice = audit.voice;
    console.log(
      `   ${'Voice'.padEnd(20)} ${voice && voice.violations.length
        ? '⚠ ' + voice.violations.join('; ')
        : 'first person ✓'}`
    );
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log('\n📝 Cover-letter bot — researched, strategised, and reviewed before you see it\n');

  if (!hasKey()) {
    console.error(
      'No Gemini credentials found.\n' +
        'Add a free AI Studio key (https://aistudio.google.com/apikey) to .env:\n' +
        '  GEMINI_API_KEY=AIza...\n' +
        'or provide a Google service account via the GOOGLE_PALM_API_SECRET_* variables.\n'
    );
    process.exit(1);
  }
  const auth = authInfo();
  console.log(`   Engine: ${auth.model} · ${auth.detail}`);

  const opts = parseArgs();
  const interactive = Boolean(process.stdin.isTTY);
  let rl;
  const ensureRl = () => (rl = rl || readline.createInterface({ input: process.stdin, output: process.stdout }));

  const fill = async (val, prompt, def) => {
    if (val !== null && val !== undefined && val !== '') return val;
    if (interactive) return (await ask(ensureRl(), prompt)) || (def ?? '');
    return def ?? '';
  };

  let jobDesc = opts.job;
  if (!jobDesc && opts.jobFile) jobDesc = fs.readFileSync(path.resolve(opts.jobFile), 'utf8');

  // A link instead of pasted text: open it, read the posting, and fill in whatever was not given.
  if (opts.url && !jobDesc) {
    const p = await loadPostingFromUrl(opts.url);
    jobDesc = p.description;
    opts.company = opts.company || p.company;
    opts.role = opts.role || p.role;
    opts.location = opts.location || p.location;
  }

  const company = await fill(opts.company, 'Company name: ');
  const role = await fill(opts.role, 'Role / job title: ');
  const manager = await fill(opts.manager, 'Hiring manager name (optional, Enter to skip): ', '');
  const location = await fill(opts.location, 'Job location (optional, e.g. "Berlin" or "Remote"): ', '');
  let lang = (await fill(opts.lang, 'Language [en/fr/es/de/ar] (default en): ', 'en')).toLowerCase();
  const tone = await fill(opts.tone, 'Tone [professional/enthusiastic/formal] (default professional): ', 'professional');
  if (!jobDesc) {
    jobDesc = interactive
      ? await askMultiline(ensureRl(), '\nPaste the full job description, then a line with just END:')
      : '';
  }

  const missing = [];
  if (!company) missing.push('company');
  if (!role) missing.push('role');
  if (!jobDesc) missing.push('job description');
  if (missing.length) {
    if (rl) rl.close();
    console.error(`\nMissing required input: ${missing.join(', ')}.`);
    if (!interactive) console.error('Provide via flags, e.g. --company "Acme" --role "AI Engineer" --job-file jd.txt');
    process.exit(1);
  }
  if (!core.LANGS[lang]) {
    console.warn(`Unknown language "${lang}" — falling back to English.`);
    lang = 'en';
  }

  const { resume, fellBack } = core.loadResume(lang);
  if (fellBack && lang !== 'en') {
    console.warn(`resume-${lang}.json not found — using English resume.json as the source.`);
  }

  // ── Run the pipeline ──
  const run = await core.runPipeline(
    { resume, company, role, jobDesc, manager, location, lang, tone,
      words: opts.words, targetScore: opts.target, maxRevisions: opts.passes,
      researchDepth: ['off', 'quick', 'standard', 'deep'].includes(opts.research) ? opts.research : 'standard',
      researchForce: Boolean(opts.fresh) },
    reporter()
  );

  let { letter, audit, critique } = run;
  for (const w of run.warnings) console.warn(`   ⚠ ${w}`);
  printScorecard(critique, audit);

  // ── Render ──
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const base = core.pdfBaseName(company, role, lang);
  const pdfOut = opts.out ? path.resolve(opts.out) : path.join(OUT_DIR, `${base}.pdf`);
  const notesOut = pdfOut.replace(/\.pdf$/i, '') + '-research.md';

  const browser = await launchBrowser();
  try {
    await render(browser, resume, letter, lang, pdfOut);
    core.writeApplicationBrief(notesOut, {
      company, role, lang, r: run.research, decode: run.decode, strategy: run.strategy, intel: run.intel,
      audit, critique, history: run.history, warnings: run.warnings,
    });
    console.log(`\n✅ Cover letter → ${pdfOut}`);
    console.log(`   Application brief → ${notesOut}`);

    // ── Revision loop (interactive only) — each revision is re-audited + re-scored ──
    while (interactive) {
      const fb = await ask(ensureRl(), '\nRefine the letter? Describe changes, or press Enter to finish: ');
      if (!fb) break;
      console.log('✍️  Revising and re-scoring…');
      const out = await core.reviseLetter({
        ctx: run.ctx, auditCtx: run.auditCtx, letter, revision: fb,
        company, role, lang, words: opts.words,
        decode: run.decode, strategy: run.strategy, resume, researchText: run.research.text,
      });
      letter = out.letter;
      audit = out.audit;
      if (out.critique) critique = out.critique;
      printScorecard(critique, audit);
      await render(browser, resume, letter, lang, pdfOut);
      core.writeApplicationBrief(notesOut, {
        company, role, lang, r: run.research, decode: run.decode, strategy: run.strategy, intel: run.intel,
        audit, critique, history: run.history, warnings: run.warnings,
      });
      console.log(`✅ Updated → ${pdfOut}`);
    }
  } finally {
    await browser.close();
    if (rl) rl.close();
  }

  console.log('\nDone.');
}

main().catch((err) => {
  console.error('\nError:', err.message);
  process.exit(1);
});
