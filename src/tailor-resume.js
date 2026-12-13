#!/usr/bin/env node
/**
 * tailor-resume.js – Build a job-tailored résumé on the spot (CLI).
 *
 * Front-end only: gathers the job details, then hands everything to the shared
 * pipeline in resume-core.js and reports each stage as it happens.
 *
 *   DECODE → FIT → REWRITE → AUDIT → SCREEN → REVISE
 *
 * The résumé is scored 0–100 by Gemini acting as the hiring manager, over a
 * mechanical audit (factual integrity, keyword coverage, invented numbers or
 * technologies, bullet craft), and rewritten until it clears the bar. Only the
 * summary, the experience and project bullet wording, and the order of skills,
 * projects and certifications can change — see resume-core.js.
 *
 * Your base résumé (data/resume*.json), template (templates/resume.hbs) and the
 * existing output/ résumés are never touched. Output → "tailored resumes/":
 *   resume-<Company>-<Role>[-<lang>].pdf
 *   resume-<Company>-<Role>[-<lang>].json     (the tailored data, reusable)
 *   resume-<Company>-<Role>[-<lang>]-notes.md (the tailoring brief)
 *
 * Interactive:      npm run tailor
 * Non-interactive:  npm run tailor -- --company "Acme" --role "AI Engineer" --job-file jd.txt
 *                   npm run tailor -- --company "Acme" --role "AI Engineer" --job "..." \
 *                                     --lang en --target 88 --passes 2
 *
 * Env: a Google service account (GOOGLE_PALM_API_SECRET_*) or GEMINI_API_KEY
 *      (free: https://aistudio.google.com/apikey). Optional GEMINI_MODEL.
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const { hasKey, authInfo } = require('./gemini');
const { launchBrowser, htmlToPdf } = require('./generate');
const core = require('./resume-core');
const { summarize } = require('./hiring-intel');
const { reportResearch } = require('./company-research');
const { loadPostingFromUrl } = require('./posting-fetch');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, core.OUT_DIRNAME);

// ── CLI args ────────────────────────────────────────────────────────────────
function parseArgs() {
  const a = process.argv.slice(2);
  const o = { company: null, role: null, lang: null, job: null, jobFile: null, out: null,
              target: core.TARGET_SCORE, passes: core.MAX_REVISIONS };
  for (let i = 0; i < a.length; i++) {
    const next = () => a[++i];
    switch (a[i]) {
      case '--company':  o.company = next(); break;
      case '--role':     o.role = next(); break;
      case '--lang':     o.lang = (next() || '').toLowerCase(); break;
      case '--job':      o.job = next(); break;
      case '--job-file': o.jobFile = next(); break;
      case '--out':      o.out = next(); break;
      case '--target':   o.target = parseInt(next(), 10) || core.TARGET_SCORE; break;
      case '--passes':   o.passes = Math.max(0, parseInt(next(), 10) || 0); break;
      case '--url':      o.url = next(); break;
      case '--research': o.research = (next() || '').toLowerCase(); break;
      case '--fresh':    o.fresh = true; break;
      case '--keep-all': o.keepAll = true; break;
      case '--voice':    o.voice = (next() || '').toLowerCase(); break;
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

const render = (browser, resume, pdfOut) =>
  htmlToPdf(browser, core.renderResumeHtml(resume), pdfOut, { writeHtml: true });

/** Compact console reporter for the pipeline's progress events. */
function reporter() {
  return (stage, d) => {
    switch (stage) {
      case 'analyze':
        console.log('\n🔎 Decoding what the posting actually asks for…');
        break;
      case 'analyzed':
        console.log(
          `   ${d.mustHaves.length} must-have${d.mustHaves.length === 1 ? '' : 's'} · ` +
          `${d.keywords.length} ATS keyword${d.keywords.length === 1 ? '' : 's'} extracted`
        );
        if (d.keywords.length) console.log(`   ↳ ${d.keywords.slice(0, 8).join(' · ')}`);
        break;
      case 'intel':
        console.log('\n🧭 Hiring intelligence (deterministic read of the posting vs your résumé)');
        console.log(summarize(d.intel).split('\n').map((l) => '   ' + l).join('\n'));
        break;
      case 'fit':
        console.log('\n🧠 Mapping your evidence against the requirements…');
        break;
      case 'fitted':
        console.log(`   Honest fit: ${d.score}/100 — ${d.verdict}`);
        if (d.edge && d.edge.length) console.log(`   Your edge: ${d.edge.slice(0, 3).join(' · ')}`);
        if (d.gaps) console.log(`   ${d.gaps} gap(s) to route around`);
        if (d.unsupported && d.unsupported.length)
          console.log(`   Not claiming (unsupported): ${d.unsupported.slice(0, 6).join(', ')}`);
        break;
      case 'write':
        console.log('\n✍️  Rewriting the summary, experience and project detail…');
        break;
      case 'critique':
        console.log(`\n🧐 Screen pass ${d.pass} — reading it as the hiring manager…`);
        break;
      case 'critiqued': {
        const flag = d.score >= 88 ? '✅' : d.score >= 75 ? '🟡' : '🔴';
        console.log(
          `   ${flag} ${d.score}/100 · interview: ${d.interview ? 'yes' : 'no'} · ` +
          `${d.coverage == null ? 'n/a' : d.coverage + '%'} keyword coverage · ` +
          `${d.integrity ? '⚠ ' + d.integrity + ' integrity issue(s)' : 'integrity ok'} · ${d.fixes} fix(es)`
        );
        console.log(`   "${d.sixSecondRead || d.verdict}"`);
        break;
      }
      case 'revise':
        console.log('   ↻ Applying the screener’s fixes…');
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
function printScorecard(critique, audit, fit) {
  if (fit) console.log(`\n🎯 Honest fit read: ${fit.fitScore}/100 — ${fit.fitVerdict}`);
  if (!critique) return;
  const labels = {
    relevance: 'Relevance', evidence: 'Evidence', impact: 'Impact',
    atsAlignment: 'ATS alignment', prioritisation: 'Prioritisation',
    clarity: 'Clarity', credibility: 'Credibility',
  };
  console.log('\n📊 Screener scorecard');
  for (const [k, label] of Object.entries(labels)) {
    const v = critique.scores[k];
    if (v === undefined) continue;
    const filled = Math.round(v);
    console.log(`   ${label.padEnd(18)} ${'█'.repeat(filled)}${'░'.repeat(Math.max(0, 10 - filled))} ${v}/10`);
  }
  console.log(`   ${'OVERALL'.padEnd(18)} ${critique.overall}/100 — ${critique.verdict}`);
  if (audit) {
    console.log(
      `   ${'Mechanics'.padEnd(18)} ${audit.keywords.coveragePct == null ? 'n/a' : audit.keywords.coveragePct + '%'} keywords · ` +
      `${audit.unsupportedNumbers.length} invented numbers · ${audit.newTerms.length} unfamiliar tech · ` +
      `${audit.integrity.length ? '⚠ integrity' : 'integrity verified'}`
    );
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log('\n📄 Résumé tailor — analysed, rewritten, and screened before you see it\n');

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
  let lang = (await fill(opts.lang, 'Language [en/fr/es/de/ar] (default en): ', 'en')).toLowerCase();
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
  const run = await core.runTailorPipeline(
    { resume, company, role, jobDesc, lang, targetScore: opts.target, maxRevisions: opts.passes,
      researchDepth: ['off', 'quick', 'standard', 'deep'].includes(opts.research) ? opts.research : 'standard',
      researchForce: Boolean(opts.fresh), keepAll: Boolean(opts.keepAll),
      summaryVoice: /^(i|first|first-person)$/.test(opts.voice || '') ? 'first-person' : 'implied' },
    reporter()
  );

  let { resume: tailored, tailoring, audit, critique, changes } = run;
  for (const w of run.warnings) console.warn(`   ⚠ ${w}`);
  printScorecard(critique, audit, run.fit);

  // ── Render ──
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const base = core.pdfBaseName(company, role, lang);
  const pdfOut = opts.out ? path.resolve(opts.out) : path.join(OUT_DIR, `${base}.pdf`);
  const jsonOut = pdfOut.replace(/\.pdf$/i, '') + '.json';
  const notesOut = pdfOut.replace(/\.pdf$/i, '') + '-notes.md';

  const writeBrief = () =>
    core.writeTailorBrief(notesOut, {
      company, role, lang, jobDesc, changes,
      decode: run.decode, fit: run.fit, intel: run.intel, audit, critique,
      history: run.history, warnings: run.warnings,
    });

  const browser = await launchBrowser();
  try {
    await render(browser, tailored, pdfOut);
    fs.writeFileSync(jsonOut, JSON.stringify(tailored, null, 2) + '\n', 'utf8');
    writeBrief();
    console.log(`\n✅ Tailored résumé → ${pdfOut}`);
    console.log(`   Reusable JSON    → ${jsonOut}`);
    console.log(`   Tailoring brief  → ${notesOut}`);

    // ── Revision loop (interactive only) — each revision is re-audited + re-scored ──
    while (interactive) {
      const fb = await ask(ensureRl(), '\nRefine the résumé? Describe changes, or press Enter to finish: ');
      if (!fb) break;
      console.log('✍️  Revising and re-screening…');
      const out = await core.reviseTailoring({
        ctx: run.ctx, auditCtx: run.auditCtx, tailoring, revision: fb, company, role, lang,
      });
      tailored = out.resume;
      tailoring = out.tailoring;
      audit = out.audit;
      changes = out.changes.length ? out.changes : changes;
      if (out.critique) critique = out.critique;
      printScorecard(critique, audit, run.fit);
      await render(browser, tailored, pdfOut);
      fs.writeFileSync(jsonOut, JSON.stringify(tailored, null, 2) + '\n', 'utf8');
      writeBrief();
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
