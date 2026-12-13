#!/usr/bin/env node
/**
 * server.js – Local web front-end for the Application Studio.
 *
 * Serves web/index.html and exposes two endpoints that run the SAME pipelines as
 * the CLIs — no shortcuts, so the web output is identical in quality:
 *
 *   POST /api/generate       cover-core.runPipeline()
 *                            decode ∥ research → strategy → write → audit → critique
 *   POST /api/tailor-resume  resume-core.runTailorPipeline()
 *                            decode → fit → rewrite → audit → screen
 *
 * Both return the reviewer's scorecard alongside the artefact, so the UI can show
 * what the letter/résumé actually scored rather than just handing over a PDF.
 * Generated files are served from "cover letters/" and "tailored resumes/".
 *
 *   npm run web   →   http://localhost:5173
 *
 * Env: a Google service account (GOOGLE_PALM_API_SECRET_*) or GEMINI_API_KEY
 *      (free: https://aistudio.google.com/apikey). Optional PORT.
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const express = require('express');
const fs = require('fs');
const path = require('path');

const { hasKey, authInfo } = require('./gemini');
const { launchBrowser, htmlToPdf } = require('./generate');
const core = require('./cover-core');
const resumeCore = require('./resume-core');
const { analyzePosting } = require('./hiring-intel');
const research = require('./company-research');
const { fetchPosting } = require('./posting-fetch');

const ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT, 'web');
const OUT_DIR = path.join(ROOT, 'cover letters');
const RESUME_OUT_DIR = path.join(ROOT, resumeCore.OUT_DIRNAME);
const PORT = process.env.PORT || 5173;

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(WEB_DIR));
app.use('/letters', express.static(OUT_DIR)); // serve generated cover-letter PDFs + briefs
app.use('/resumes', express.static(RESUME_OUT_DIR));
app.use('/dossiers', express.static(research.OUT_DIR)); // company dossiers (deep research) // serve generated tailored-résumé PDFs + briefs

// A PDF render owns a browser for its lifetime; launching per request keeps the
// two endpoints independent and is kinder on Windows than a shared instance.
async function renderPdf(html, pdfOut) {
  const browser = await launchBrowser();
  try {
    await htmlToPdf(browser, html, pdfOut, { writeHtml: false });
  } finally {
    await browser.close();
  }
}

/** Read + validate the fields both endpoints share. */
function readJobInput(body = {}) {
  const company = (body.company || '').trim();
  const role = (body.role || '').trim();
  const jobDesc = (body.jobDesc || '').trim();
  const lang = core.LANGS[body.lang] ? body.lang : 'en';
  const depth = ['off', 'quick', 'standard', 'deep'].includes(body.depth) ? body.depth : 'standard';
  const error = !company || !role || !jobDesc
    ? 'Company, role and job description are all required.'
    : null;
  return { company, role, jobDesc, lang, depth, error };
}

const dim = (label, value) => ({ label, value });
const metric = (label, value, ok) => ({ label, value, ok });

/** Flatten a cover-letter critique + audit into the shape the UI renders. */
function letterReview(critique, audit, passes) {
  if (!critique && !audit) return null;
  return {
    score: critique ? critique.overall : null,
    verdict: critique ? critique.verdict : null,
    takeaway: critique ? critique.verdict : null,
    accepted: critique ? critique.wouldShortlist : null,
    acceptedLabel: 'Would shortlist',
    passes,
    dimensions: critique ? [
      dim('Opening hook', critique.scores.hook),
      dim('Evidence', critique.scores.evidence),
      dim('Company insight', critique.scores.companyInsight),
      dim('Differentiation', critique.scores.differentiation),
      dim('ATS alignment', critique.scores.atsAlignment),
      dim('Concision', critique.scores.concision),
      dim('Authenticity', critique.scores.authenticity),
    ].filter((d) => d.value !== undefined) : [],
    metrics: audit ? [
      metric('Length', `${audit.wordCount}/${audit.wordBudget} words`, !audit.overBudget),
      metric('ATS keywords', audit.keywords.coveragePct == null ? 'n/a' : `${audit.keywords.coveragePct}%`,
        audit.keywords.coveragePct == null || audit.keywords.coveragePct >= 60),
      metric('Voice', audit.voice && audit.voice.violations.length ? 'third person — rewrite' : 'first person',
        !(audit.voice && audit.voice.violations.length)),
      metric('Clichés', audit.cliches.length ? String(audit.cliches.length) : 'none', !audit.cliches.length),
      metric('Unverified numbers', audit.unsupportedNumbers.length ? audit.unsupportedNumbers.join(', ') : 'none',
        !audit.unsupportedNumbers.length),
    ] : [],
    strengths: (critique && critique.strengths) || [],
    notes: ((critique && critique.fixes) || []).map((f) => ({ severity: f.severity, issue: f.issue })),
  };
}

/** Flatten a résumé critique + audit + fit read into the same UI shape. */
function resumeReview(critique, audit, fit, passes) {
  if (!critique && !audit) return null;
  return {
    score: critique ? critique.overall : null,
    verdict: critique ? critique.verdict : null,
    takeaway: critique ? critique.sixSecondRead : null,
    accepted: critique ? critique.wouldInterview : null,
    acceptedLabel: 'Would interview',
    passes,
    fitScore: fit ? fit.fitScore : null,
    fitVerdict: fit ? fit.fitVerdict : null,
    dimensions: critique ? [
      dim('Relevance', critique.scores.relevance),
      dim('Evidence', critique.scores.evidence),
      dim('Impact', critique.scores.impact),
      dim('ATS alignment', critique.scores.atsAlignment),
      dim('Prioritisation', critique.scores.prioritisation),
      dim('Clarity', critique.scores.clarity),
      dim('Credibility', critique.scores.credibility),
    ].filter((d) => d.value !== undefined) : [],
    metrics: audit ? [
      metric('Factual integrity', audit.integrity.length ? `${audit.integrity.length} issue(s)` : 'verified',
        !audit.integrity.length),
      metric('ATS keywords', audit.keywords.coveragePct == null ? 'n/a' : `${audit.keywords.coveragePct}%`,
        audit.keywords.coveragePct == null || audit.keywords.coveragePct >= 55),
      metric('Invented numbers', audit.unsupportedNumbers.length ? audit.unsupportedNumbers.join(', ') : 'none',
        !audit.unsupportedNumbers.length),
      metric('Tech not in your résumé', audit.newTerms.length ? audit.newTerms.join(', ') : 'none',
        !audit.newTerms.length),
    ] : [],
    strengths: (critique && critique.strengths) || [],
    notes: ((critique && critique.fixes) || []).map((f) => ({ severity: f.severity, issue: f.issue })),
    // Interview prep: the requirements the résumé answers weakly or not at all.
    gaps: fit && fit.gaps ? fit.gaps.map((g) => `${g.gap} — ${g.mitigation}`) : [],
    notClaimed: fit && fit.keywordPlan
      ? fit.keywordPlan.filter((k) => k.supported === false).map((k) => k.keyword)
      : [],
  };
}

/** The hiring-intelligence read, trimmed to what the UI renders. */
function intelView(intel) {
  if (!intel) return null;
  return {
    family: intel.family.label,
    familyConfidence: intel.family.confidence,
    level: intel.seniority.level,
    requiredYears: intel.seniority.requiredYears,
    candidateYears: intel.seniority.candidateYears,
    feasibility: intel.feasibility,
    knockouts: intel.knockouts.map((k) => ({ type: k.type, risk: k.risk, evidence: k.evidence, advice: k.advice })),
    terms: intel.terms.slice(0, 18).map((t) => ({ tier: t.tier, term: t.surface, status: t.status, howToUse: t.howToUse })),
    structuralGaps: intel.structuralGaps.map((g) => g.term),
    spelling: intel.spelling,
    curation: intel.curation ? { mode: intel.curation.mode, reason: intel.curation.reason, omitted: intel.curation.omitted } : null,
    lessons: intel.lessons,
  };
}

/** Public URL of a saved dossier, or null when none was written. */
function dossierUrl(r) {
  return r && r.dossierFile ? `/dossiers/${encodeURIComponent(path.basename(r.dossierFile))}` : null;
}

// Deep company research on its own: plan → grounded tracks (Vertex AI) → verified dossier.
// Reused (cached) by the résumé and letter pipelines, so researching first costs nothing extra.
app.post('/api/research', async (req, res) => {
  try {
    if (!hasKey()) return res.status(400).json({ error: 'No Gemini credentials — see .env.example.' });
    const body = req.body || {};
    const company = String(body.company || '').trim();
    const role = String(body.role || '').trim();
    if (!company || !role) return res.status(400).json({ error: 'Company and role are required.' });
    const depth = ['quick', 'standard', 'deep'].includes(body.depth) ? body.depth : 'deep';
    const jobDesc = String(body.jobDesc || '').trim();
    const { resume } = core.loadResume('en');
    const intel = jobDesc ? analyzePosting({ jobDesc, role, company, resume }) : null;
    const r = await research.runResearch({
      company, role, location: String(body.location || '').trim(), jobDesc, intel, resume, depth,
      force: Boolean(body.fresh), mode: 'letter',
    });
    r.dossierFile = research.saveDossier(r);
    res.json({ research: { ...research.researchView(r), dossierUrl: dossierUrl(r) }, intel: intelView(intel) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// A job-posting LINK in, the posting out: company, role, location and the verbatim description — read in a real
// browser (embedded job data when the site provides it), with Vertex AI URL-context / search grounding as the
// fallback for bot-protected boards. Fills the form; nothing is generated yet.
app.post('/api/fetch-posting', async (req, res) => {
  try {
    const url = String((req.body && req.body.url) || '').trim();
    if (!url) return res.status(400).json({ error: 'Paste a link to the job posting.' });
    if (!hasKey()) return res.status(400).json({ error: 'No Gemini credentials — see .env.example.' });
    const p = await fetchPosting(url);
    const { resume } = core.loadResume('en');
    const intel = analyzePosting({ jobDesc: p.description, role: p.role, company: p.company, resume });
    res.json({
      posting: {
        url: p.url, site: p.site, via: p.via, confidence: p.confidence, fidelity: p.fidelity,
        company: p.company, role: p.role, location: p.location, remote: p.remote,
        employmentType: p.employmentType, salary: p.salary, postedDate: p.postedDate,
        description: p.description, warnings: p.warnings,
      },
      intel: intelView(intel),
    });
  } catch (err) {
    res.status(422).json({ error: err.message });
  }
});

// Instant, free, no model: what the posting weighs, what the résumé can honestly show, and whether
// the role is winnable — so a full run is spent only where it can pay off.
app.post('/api/analyze', (req, res) => {
  try {
    const { company, role, jobDesc, lang } = readJobInput({ ...req.body, company: (req.body && req.body.company) || '-', role: (req.body && req.body.role) || '-' });
    if (!jobDesc) return res.status(400).json({ error: 'Paste the job description first.' });
    const { resume } = core.loadResume('en');
    const intel = analyzePosting({ jobDesc, role: (req.body && req.body.role) || '', company: (req.body && req.body.company) || '', resume });
    res.json({ intel: intelView(intel), lang });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Does the server have credentials? Lets the UI show setup guidance instead of failing.
app.get('/api/status', (_req, res) => {
  const auth = authInfo();
  res.json({ ready: hasKey(), languages: core.LANGS, model: auth.model, engine: auth.detail });
});

app.post('/api/generate', async (req, res) => {
  try {
    if (!hasKey()) {
      return res.status(400).json({
        error: 'No Gemini credentials. Add a free key (https://aistudio.google.com/apikey) to .env as GEMINI_API_KEY.',
      });
    }

    const { company, role, jobDesc, lang, depth, error } = readJobInput(req.body);
    if (error) return res.status(400).json({ error });

    const body = req.body || {};
    const manager = (body.manager || '').trim();
    const location = (body.location || '').trim();
    const tone = (body.tone || 'professional').trim();
    const words = parseInt(body.words, 10) || 320;

    const { resume, fellBack } = core.loadResume(lang);

    // The full pipeline — same as `npm run cover`.
    const run = await core.runPipeline({
      resume, company, role, jobDesc, manager, location, lang, tone, words,
      researchDepth: depth, researchForce: Boolean(body.fresh),
    });

    const html = core.renderLetterHtml(core.buildRenderData(resume, run.letter, lang));

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const base = core.pdfBaseName(company, role, lang);
    const pdfOut = path.join(OUT_DIR, `${base}.pdf`);
    const notesOut = path.join(OUT_DIR, `${base}-research.md`);

    await renderPdf(html, pdfOut);
    core.writeApplicationBrief(notesOut, {
      company, role, lang, r: run.research, decode: run.decode, strategy: run.strategy, intel: run.intel,
      audit: run.audit, critique: run.critique, history: run.history, warnings: run.warnings,
    });

    res.json({
      html,
      pdfUrl: `/letters/${encodeURIComponent(base + '.pdf')}`,
      notesUrl: `/letters/${encodeURIComponent(base + '-research.md')}`,
      sources: run.research.sources,
      queries: run.research.queries,
      researchError: run.researchError || null,
      intel: intelView(run.intel),
      research: run.research.dossier || run.research.text ? { ...research.researchView(run.research), dossierUrl: dossierUrl(run.research) } : null,
      resumeFallback: fellBack && lang !== 'en' ? lang : null,
      warnings: run.warnings,
      review: letterReview(run.critique, run.audit, run.passes),
      letter: run.letter,
    });
  } catch (err) {
    console.error('generate failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tailor-resume', async (req, res) => {
  try {
    if (!hasKey()) {
      return res.status(400).json({
        error: 'No Gemini credentials. Add a free key (https://aistudio.google.com/apikey) to .env as GEMINI_API_KEY.',
      });
    }

    const { company, role, jobDesc, lang, depth, error } = readJobInput(req.body);
    if (error) return res.status(400).json({ error });

    const { resume, fellBack } = resumeCore.loadResume(lang);

    // The full pipeline — same as `npm run tailor`.
    const run = await resumeCore.runTailorPipeline({
      resume, company, role, jobDesc, lang,
      researchDepth: depth, researchForce: Boolean((req.body || {}).fresh), keepAll: Boolean((req.body || {}).keepAll),
    });

    const html = resumeCore.renderResumeHtml(run.resume);

    fs.mkdirSync(RESUME_OUT_DIR, { recursive: true });
    const base = resumeCore.pdfBaseName(company, role, lang);
    const pdfOut = path.join(RESUME_OUT_DIR, `${base}.pdf`);
    const jsonOut = path.join(RESUME_OUT_DIR, `${base}.json`);
    const notesOut = path.join(RESUME_OUT_DIR, `${base}-notes.md`);

    await renderPdf(html, pdfOut);
    fs.writeFileSync(jsonOut, JSON.stringify(run.resume, null, 2) + '\n', 'utf8');
    resumeCore.writeTailorBrief(notesOut, {
      company, role, lang, jobDesc, changes: run.changes,
      decode: run.decode, fit: run.fit, intel: run.intel, audit: run.audit, critique: run.critique,
      history: run.history, warnings: run.warnings,
    });

    res.json({
      html,
      pdfUrl: `/resumes/${encodeURIComponent(base + '.pdf')}`,
      jsonUrl: `/resumes/${encodeURIComponent(base + '.json')}`,
      notesUrl: `/resumes/${encodeURIComponent(base + '-notes.md')}`,
      changes: run.changes,
      intel: intelView(run.intel),
      research: run.research ? { ...research.researchView(run.research), dossierUrl: dossierUrl(run.research) } : null,
      resumeFallback: fellBack && lang !== 'en' ? lang : null,
      warnings: run.warnings,
      review: resumeReview(run.critique, run.audit, run.fit, run.passes),
    });
  } catch (err) {
    console.error('tailor-resume failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  const auth = authInfo();
  console.log(`\n📝 Application Studio → http://localhost:${PORT}`);
  if (hasKey()) console.log(`   Engine: ${auth.model} · ${auth.detail}`);
  else console.log('   ⚠ No Gemini credentials — add a free key to .env (https://aistudio.google.com/apikey)');
  console.log('   Press Ctrl+C to stop.\n');
});
