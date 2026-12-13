/**
 * cover-core.js – The cover-letter pipeline, shared by the CLI
 * (src/cover-letter.js) and the web server (src/server.js).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY IT LOOKS LIKE THIS
 *
 * A single "here's my résumé, write a letter" call produces a competent letter
 * that reads like every other competent letter. The job of this pipeline is to
 * make the letter *win against the other applicants*, so it separates the work
 * a strong human applicant actually does into stages the model can be good at
 * one at a time — and it makes Gemini reason (thinking budgets) at the two
 * stages where judgement, not fluency, decides the outcome: STRATEGY and
 * CRITIQUE.
 *
 *   1. DECODE    what the posting really asks for  (no web · parallel)
 *   2. RESEARCH  what is true about the company    (Google Search · parallel)
 *   3. STRATEGY  critical thinking — evidence mapping, gap analysis, and an
 *                explicit read on what the *average* applicant will claim, so
 *                the letter can deliberately not be that            (high think)
 *   4. WRITE     the draft, executing the strategy
 *   5. AUDIT     deterministic JS checks — keyword coverage, word count,
 *                clichés, and number provenance (letter-quality.js)
 *   6. CRITIQUE  a hostile hiring-manager review over the measured audit,
 *                scoring 0–100 → revise → re-audit, until it clears the
 *                bar or the pass budget runs out                    (high think)
 *
 * Stages 1 and 2 run concurrently — they share no inputs — which buys back
 * most of the wall-clock the extra reasoning stages cost.
 *
 * The module owns prompts, schemas and orchestration only. Callers own how
 * input is gathered and how the PDF is rendered.
 */

const fs = require('fs');
const path = require('path');

const { research, writeJson, MODEL, THINK, OUTPUT_FOR, authInfo } = require('./gemini');
const { renderLetterHtml } = require('./cover-render');
const { auditLetter, auditToPrompt, auditFails } = require('./letter-quality');
// The thinking engine: a deterministic read of the posting against the résumé, fed to every stage.
const { analyzePosting, briefFor, criticBrief, toMarkdown } = require('./hiring-intel');
const { recordRun } = require('./learn');
const { runResearch, saveDossier } = require('./company-research');

const ROOT = path.resolve(__dirname, '..');
const LANGS = { en: 'English', fr: 'French', es: 'Spanish', de: 'German', ar: 'Arabic' };

/** Quality bar the letter must clear, and how many rewrites we'll pay for. */
const TARGET_SCORE = 88;
const MAX_REVISIONS = 2;

const sanitize = (s) =>
  String(s || '').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'untitled';

const formatToday = () =>
  new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });

function pdfBaseName(company, role, lang) {
  return `cover-letter-${sanitize(company)}-${sanitize(role)}${lang !== 'en' ? '-' + lang : ''}`;
}

/** Load the résumé that matches the language, falling back to English. */
function loadResume(lang) {
  const file = lang === 'en'
    ? path.join(ROOT, 'data', 'resume.json')
    : path.join(ROOT, 'data', `resume-${lang}.json`);
  const used = fs.existsSync(file) ? file : path.join(ROOT, 'data', 'resume.json');
  return { resume: JSON.parse(fs.readFileSync(used, 'utf8')), resumeFile: used, fellBack: used !== file };
}

// ── Response schemas ─────────────────────────────────────────────────────────
// Schemas (rather than "please return JSON like…") make each stage's output
// shape reliable, which is what lets later stages consume it without guarding.

const str = { type: 'string' };
const strs = { type: 'array', items: str };

const DECODE_SCHEMA = {
  type: 'object',
  properties: {
    roleSummary: str,
    seniority: str,
    mustHaves: strs,
    niceToHaves: strs,
    atsKeywords: strs,
    hiddenNeeds: strs,
    successMetrics: strs,
    dealbreakers: strs,
  },
  required: ['roleSummary', 'mustHaves', 'atsKeywords', 'hiddenNeeds'],
};

const STRATEGY_SCHEMA = {
  type: 'object',
  properties: {
    positioningStatement: str,
    competitiveRead: {
      type: 'object',
      properties: {
        typicalApplicant: str,
        crowdedClaims: strs,
        ourEdge: strs,
      },
      required: ['typicalApplicant', 'crowdedClaims', 'ourEdge'],
    },
    evidenceMap: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          requirement: str,
          evidence: str,
          strength: { type: 'string', enum: ['strong', 'partial', 'none'] },
        },
        required: ['requirement', 'evidence', 'strength'],
      },
    },
    gaps: {
      type: 'array',
      items: {
        type: 'object',
        properties: { gap: str, mitigation: str },
        required: ['gap', 'mitigation'],
      },
    },
    hook: str,
    companyHooks: strs,
    proofPoints: strs,
    keywordsToWeave: strs,
    avoid: strs,
    closingAsk: str,
  },
  required: ['positioningStatement', 'competitiveRead', 'evidenceMap', 'hook', 'proofPoints', 'keywordsToWeave'],
};

const LETTER_SCHEMA = {
  type: 'object',
  properties: {
    date: str,
    recipient: {
      type: 'object',
      properties: { name: str, title: str, company: str, location: str },
    },
    subject: str,
    greeting: str,
    paragraphs: strs,
    signoff: str,
    signatureName: str,
  },
  required: ['date', 'subject', 'greeting', 'paragraphs', 'signoff', 'signatureName'],
};

const CRITIQUE_SCHEMA = {
  type: 'object',
  properties: {
    scores: {
      type: 'object',
      properties: {
        hook: { type: 'integer' },
        evidence: { type: 'integer' },
        companyInsight: { type: 'integer' },
        differentiation: { type: 'integer' },
        atsAlignment: { type: 'integer' },
        concision: { type: 'integer' },
        authenticity: { type: 'integer' },
      },
      required: ['hook', 'evidence', 'companyInsight', 'differentiation', 'atsAlignment', 'concision', 'authenticity'],
    },
    overall: { type: 'integer' },
    verdict: str,
    strengths: strs,
    fixes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          issue: str,
          severity: { type: 'string', enum: ['critical', 'major', 'minor'] },
          instruction: str,
        },
        required: ['issue', 'severity', 'instruction'],
      },
    },
    unsupportedClaims: strs,
    wouldShortlist: { type: 'boolean' },
  },
  required: ['scores', 'overall', 'verdict', 'fixes', 'wouldShortlist'],
};

// ── Stage 1: decode the posting ──────────────────────────────────────────────

function decodeSystem() {
  return [
    'You are a technical recruiter who has screened thousands of applications for this kind of role.',
    'You read a job posting the way the hiring committee does: you separate what is genuinely required',
    'from boilerplate, you notice what the posting implies but never states, and you know which phrases',
    'the applicant tracking system will be matching on.',
    '',
    'Rules:',
    '- atsKeywords must be EXACT phrases lifted from the posting (the words a keyword filter would match),',
    '  8–14 of them, ordered by how heavily the posting leans on each.',
    '- hiddenNeeds are the unstated realities: team maturity, why the role is open, what would actually',
    '  make someone succeed or fail here. Infer them from tone, ordering and emphasis.',
    '- dealbreakers are the hard filters that get an application rejected in the first pass.',
    '- Be concrete. No generic recruiting platitudes.',
  ].join('\n');
}

function decodePrompt({ company, role, location, jobDesc }) {
  return [
    `Company: ${company}`,
    `Role: ${role}`,
    location ? `Location: ${location}` : '',
    '',
    '=== JOB POSTING ===',
    jobDesc || '(no posting text provided — infer the standard requirements for this title)',
    '',
    'Decode this posting now.',
  ].filter(Boolean).join('\n');
}

/** Stage 1 — what the posting really asks for. No web access; safe to parallelise. */
function decodeJob(ctx) {
  return writeJson(decodeSystem(), decodePrompt(ctx), {
    responseSchema: DECODE_SCHEMA,
    temperature: 0.3,
    thinkingBudget: THINK.medium,
    maxOutputTokens: OUTPUT_FOR(THINK.medium, 4096),
    label: 'Gemini job decode',
  });
}

// ── Stage 2: company research (grounded) ─────────────────────────────────────

function researchPrompt({ company, role, location, jobDesc }) {
  return [
    'You are researching a company so a job applicant can write a tailored, factually-grounded cover letter.',
    'Use Google Search to find CURRENT, authentic information. Prioritise 2025–2026 sources.',
    '',
    `Company: ${company}`,
    role ? `Role applied for: ${role}` : '',
    location ? `Location: ${location}` : '',
    '',
    'Produce a concise research brief using short bullet points under these headings:',
    '1. What the company does (product, market, size, HQ).',
    '2. Mission, values and culture — quote their own words where you can.',
    '3. Recent, specific developments in 2025–2026 (funding, launches, expansion, leadership, partnerships).',
    '   These matter most: a letter that cites a real, recent event beats one that praises the company vaguely.',
    '4. Tech stack / how they work, if discoverable.',
    '5. What they look for in candidates for this kind of role, and how they interview.',
    '6. The strategic pressure they are under right now — the problem this hire is meant to help solve.',
    '7. Anything a well-informed applicant would know that a casual one would not.',
    jobDesc ? `\nJob description for context:\n"""\n${jobDesc.slice(0, 6000)}\n"""` : '',
    '',
    'Attach the specific fact to its source. If you cannot verify something, say so explicitly',
    'rather than inventing it — an unverified claim in a cover letter is worse than no claim.',
  ].filter(Boolean).join('\n');
}

/** Stage 2 — live, Google-Search-grounded research. Throws on API failure. */
function researchForJob(ctx) {
  return research(researchPrompt(ctx));
}

// ── Stage 3: strategy (the critical-thinking stage) ──────────────────────────

function strategySystem({ lang }) {
  return [
    'You are a hiring strategist. Before a single sentence of the letter is written, you decide what would',
    'actually make THIS candidate the one the hiring manager wants to meet — and, just as importantly, what',
    'would make them blend into the pile.',
    '',
    'Think adversarially and concretely:',
    '- Picture the 50 other applicants for this role. What will most of them claim? Those claims are',
    '  worthless to us — list them under crowdedClaims so the letter can avoid them.',
    "- Find what is genuinely rare in this candidate's background relative to that field. That is ourEdge.",
    '- Map each real requirement to the SPECIFIC résumé evidence that satisfies it, and mark honestly',
    '  whether the evidence is strong, partial, or absent. Do not inflate a partial match into a strong one.',
    '- Where evidence is absent, propose an honest mitigation (adjacent experience, demonstrated learning',
    '  speed) — never a fabrication, and never a defensive apology.',
    '- proofPoints must be drawn verbatim-in-substance from the résumé, quantified where the résumé',
    '  quantifies them. If the résumé has no number, do not invent one.',
    '- companyHooks must come from the research brief and be specific enough that the candidate could only',
    '  have written them after actually reading about the company.',
    '- avoid: things that would land badly with THIS company specifically.',
    '',
    'You are also given a HIRING INTELLIGENCE block computed by software: a term map (HAVE / HAVE in other',
    'words / PARTIAL / ADJACENT ONLY / ABSENT), the posting\'s seniority and hard filters, and the human',
    'factors that decide a shortlist. It is ground truth. Your evidenceMap must agree with it, keywordsToWeave',
    'may contain only HAVE terms, and structural gaps (years, absent technologies) get one calm sentence at',
    'most — a letter that dwells on what it lacks has already lost. If a hard filter is present, the letter',
    'must state the relevant fact plainly (location, timezone, remote working) rather than hope it is missed.',
    '',
    'VOICE — this matters because the writer quotes you almost verbatim:',
    'hook, proofPoints and closingAsk are drop-in material for a letter the candidate signs themselves.',
    'Write those three fields in the candidate\'s OWN first-person voice ("I build…", "my work on…").',
    'Never write the candidate\'s name, "he", "she", "they" or "the candidate" in those fields — a hook',
    'like "Jane Doe is not just a developer; she\'s…" is unusable, because the letter is from Jane, not about her.',
    'The analytical fields (positioningStatement, competitiveRead, evidenceMap, gaps) are internal notes',
    'and may describe the candidate in the third person.',
    '',
    `The letter will be written in ${LANGS[lang] || 'English'}, but write this strategy in English for internal use.`,
    'Be blunt. This is a working document, not a pitch.',
  ].join('\n');
}

function strategyPrompt({ resume, researchText, decode, jobDesc, company, role, today, intel }) {
  return [
    `Today's date: ${today}. Dates in the résumé on or before today are real, past or ongoing work —`,
    'never treat a recent date as speculative. Compute experience duration from today.',
    '',
    `Company: ${company}`,
    `Role: ${role}`,
    '',
    '=== CANDIDATE RÉSUMÉ (JSON — the only permissible source of candidate facts) ===',
    JSON.stringify(resume, null, 2),
    '',
    '=== DECODED POSTING ===',
    decode ? JSON.stringify(decode, null, 2) : '(decode unavailable)',
    '',
    intel ? briefFor(intel, 'letter') : '',
    '',
    '=== COMPANY RESEARCH BRIEF (live, web-sourced) ===',
    researchText || '(no research available — rely on the résumé and the posting)',
    '',
    '=== ORIGINAL JOB POSTING ===',
    jobDesc || '(none provided)',
    '',
    'Produce the strategy now.',
  ].join('\n');
}

/** Stage 3 — the plan the letter executes. Highest reasoning budget in the pipeline. */
function buildStrategy(ctx) {
  return writeJson(strategySystem(ctx), strategyPrompt(ctx), {
    responseSchema: STRATEGY_SCHEMA,
    temperature: 0.6,
    thinkingBudget: THINK.high,
    maxOutputTokens: OUTPUT_FOR(THINK.high, 10240),
    label: 'Gemini strategy',
  });
}

// ── Stage 4: write ───────────────────────────────────────────────────────────

function writerSystem({ lang, tone, words }) {
  const langName = LANGS[lang] || 'English';
  return [
    'You are an expert cover-letter writer following 2026 international best practices.',
    `Write the ENTIRE letter in ${langName}.`,
    '',
    'You are given a STRATEGY produced by a hiring strategist. Execute it — it decides what the letter',
    'argues; you decide how well it reads. Do not second-guess the positioning.',
    '',
    'VOICE — non-negotiable, and the single easiest way to ruin this letter:',
    'You are writing AS the candidate, in the first person. The candidate signs this letter and sends it',
    'themselves. Every claim is "I built…", "my experience with…", "I led…".',
    '- NEVER write the candidate\'s name in the body. Not once. Not in the opening sentence.',
    '- NEVER use "he", "she", "they", "the candidate", "the applicant" to mean the writer.',
    '- The strategy and the résumé describe the candidate from the outside, as source material. The',
    '  strategy\'s hook may read "Jane Doe is not just a developer; she\'s…" — that is a note to you, not a',
    '  sentence to copy. Convert it: "I\'m not just a developer — I…". Keep the argument, change the voice.',
    '- The name belongs in exactly two places, both outside the body: the letterhead (already rendered)',
    '  and signatureName.',
    '',
    'Hard rules:',
    `- One page. ${words} words MAXIMUM across all paragraphs. Being under is fine; over is a failure.`,
    '- 3–4 paragraphs, none longer than about 90 words.',
    '- Open with the strategy\'s hook, rewritten in the first person. Never open with "I am writing to',
    '  apply for…" or any variant — the first sentence must be one only this candidate, applying to this',
    '  company, could have written.',
    '- Middle paragraphs: the proofPoints as evidence, in the language of the job\'s own keywords.',
    '  Show the result, not the responsibility. Quantify only where the résumé quantifies.',
    '- Reference a companyHook concretely enough that it proves genuine research.',
    '- Close with the strategy\'s closingAsk: confident, specific, no begging, no "at your earliest convenience".',
    '- Weave in the keywordsToWeave naturally. Never keyword-stuff; a phrase that does not fit the sentence',
    '  hurts more than a missing keyword.',
    '- Say nothing on the strategy\'s avoid list, and none of the crowdedClaims.',
    `- Tone: ${tone}. Confident, specific, human. No clichés, no filler, no throat-clearing.`,
    '- ATS-friendly: plain prose only. No markdown, no bullets, no tables, no headings inside paragraphs.',
    '- Use ONLY facts from the résumé and the research. NEVER invent an employer, a metric, a date or a',
    '  company fact. An invented detail disqualifies the letter.',
    '- If no hiring-manager name is given, use a professional generic greeting localized to the language.',
    '',
    'Return the letter as JSON matching the required schema. "paragraphs" holds the body paragraphs only.',
  ].join('\n');
}

function writerPrompt({
  resume, researchText, decode, strategy, jobDesc, company, role, manager, location,
  today, revision, previous, auditText, critique, intel,
}) {
  const parts = [
    `Today's date: ${today}.`,
    `Company: ${company}`,
    `Role: ${role}`,
    manager ? `Hiring manager: ${manager}` : 'Hiring manager: unknown — use a professional generic greeting.',
    location ? `Location: ${location}` : '',
    '',
    '=== STRATEGY TO EXECUTE ===',
    strategy ? JSON.stringify(strategy, null, 2) : '(no strategy — write from the résumé and posting)',
    '',
    '=== CANDIDATE RÉSUMÉ (JSON) ===',
    JSON.stringify(resume, null, 2),
    '',
    '=== COMPANY RESEARCH BRIEF ===',
    researchText || '(none)',
    '',
    intel ? briefFor(intel, 'letter') : [
      '=== ATS KEYWORDS FROM THE POSTING ===',
      decode && decode.atsKeywords ? decode.atsKeywords.join(', ') : '(none extracted)',
    ].join('\n'),
    '',
    '=== JOB DESCRIPTION ===',
    jobDesc || '(none provided)',
  ];

  if (previous) {
    parts.push('', '=== PREVIOUS DRAFT (JSON) ===', JSON.stringify(previous, null, 2));
    if (auditText) parts.push('', '=== MECHANICAL AUDIT OF THAT DRAFT (measured, not opinion) ===', auditText);
    if (critique) {
      parts.push(
        '',
        `=== REVIEWER SCORE: ${critique.overall}/100 — ${critique.verdict} ===`,
        'Fixes to apply, most severe first:',
        (critique.fixes || [])
          .map((f, i) => `${i + 1}. [${f.severity}] ${f.issue}\n   → ${f.instruction}`)
          .join('\n')
      );
      if (critique.unsupportedClaims && critique.unsupportedClaims.length) {
        parts.push(
          '',
          'REMOVE or re-ground these unsupported claims: ' + critique.unsupportedClaims.join(' | ')
        );
      }
      if (critique.strengths && critique.strengths.length) {
        parts.push('', 'Preserve what already works: ' + critique.strengths.join(' | '));
      }
    }
    if (revision) parts.push('', '=== ADDITIONAL REVISIONS REQUESTED BY THE CANDIDATE ===', revision);
    parts.push('', 'Rewrite the letter applying every fix above. Return the full updated JSON.');
  } else {
    parts.push('', 'Write the cover letter now.');
  }
  return parts.filter(Boolean).join('\n');
}

/** Stage 4 — write (or rewrite) the letter as validated JSON. */
async function composeLetter(ctx) {
  let letter;
  try {
    letter = await writeJson(writerSystem(ctx), writerPrompt(ctx), {
      responseSchema: LETTER_SCHEMA,
      temperature: ctx.previous ? 0.6 : 0.75,
      thinkingBudget: THINK.medium,
      maxOutputTokens: OUTPUT_FOR(THINK.medium, 4096),
      label: 'Gemini letter',
    });
  } catch (err) {
    if (err.raw) {
      fs.mkdirSync(path.join(ROOT, 'output'), { recursive: true });
      const dump = path.join(ROOT, 'output', 'cover-raw.txt');
      fs.writeFileSync(dump, err.raw, 'utf8');
      throw new Error(`${err.message} Raw output saved → ${dump}`);
    }
    throw err;
  }
  if (!letter || !Array.isArray(letter.paragraphs) || !letter.paragraphs.length) {
    throw new Error('The model did not return any letter paragraphs. Try running again.');
  }
  return letter;
}

// ── Stage 6: critique ────────────────────────────────────────────────────────

function critiqueSystem({ words, lang }) {
  return [
    'You are the hiring manager for this role, reviewing this cover letter alongside fifty others on a',
    'Friday afternoon. You are not the author, you owe the candidate nothing, and your default is to reject.',
    'Your reputation depends on shortlisting only people worth an hour of your team\'s time.',
    '',
    'You are given a MECHANICAL AUDIT computed by software — word counts, keyword coverage, detected',
    'clichés, narrative voice, and numbers that appear in the letter but in neither the résumé nor the',
    'research. Treat the audit as ground truth; do not re-estimate what it already measured. Any number it',
    'flags is either a fabrication or an unsourced claim, and both are critical.',
    '',
    'If the audit reports a WRONG NARRATIVE VOICE, that is critical and outranks every other note. A letter',
    'that describes its own author in the third person ("Jane Doe brings…", "the candidate has…") reads as',
    'either machine-written or copied from someone else\'s reference, and you would bin it on sight. Raise it',
    'as a critical fix naming the offending sentences, and cap authenticity at 3 while it persists.',
    '',
    'Score each dimension 0–10, strictly:',
    '- hook            — does the first sentence earn the second, or is it interchangeable boilerplate?',
    '- evidence        — specific, verifiable achievements, or vague self-description?',
    '- companyInsight  — does it prove real research, or flatter the company generically?',
    '- differentiation — could 40 of the other 50 applicants have sent this letter? If so, score ≤4.',
    '- atsAlignment    — does it mirror the posting\'s actual language without stuffing?',
    `- concision       — every sentence earning its place, within the ${words}-word budget?`,
    '- authenticity    — a human voice, or assembled from templates?',
    '',
    'overall is 0–100 and must be consistent with the dimension scores; a letter with any dimension at or',
    'below 4 cannot score above 75. wouldShortlist is your honest yes/no.',
    '',
    'Every fix must be a concrete, actionable instruction to the writer ("replace the opening with X",',
    '"cut the third sentence, it repeats the résumé"), never a vague wish ("make it stronger").',
    'Severity: critical = would get it rejected; major = costs a real shot; minor = polish.',
    'unsupportedClaims lists anything asserted that the résumé and research do not back.',
    'If the letter is genuinely excellent, say so and return few fixes — do not manufacture criticism.',
    lang !== 'en' ? `\nThe letter is written in ${LANGS[lang] || lang}. Judge it in that language; write your review in English.` : '',
  ].filter(Boolean).join('\n');
}

function critiquePrompt({ letter, resume, researchText, decode, strategy, jobDesc, company, role, auditText, today, intel }) {
  return [
    `TODAY'S DATE IS ${today}.`,
    'Read every date in the résumé against that date, not against your own sense of "now". A role dated',
    'earlier this year is current employment. These dates come from the candidate\'s own résumé and are',
    'not fabrications to be penalised.',
    '',
    `Company: ${company}`,
    `Role: ${role}`,
    '',
    '=== THE LETTER UNDER REVIEW ===',
    JSON.stringify(letter, null, 2),
    '',
    '=== MECHANICAL AUDIT (ground truth) ===',
    auditText || '(none)',
    '',
    intel ? criticBrief(intel) : '',
    '',
    '=== WHAT THE POSTING ASKS FOR ===',
    decode ? JSON.stringify(decode, null, 2) : (jobDesc || '(none)'),
    '',
    '=== THE STRATEGY THE LETTER WAS SUPPOSED TO EXECUTE ===',
    strategy ? JSON.stringify(strategy, null, 2) : '(none)',
    '',
    '=== CANDIDATE RÉSUMÉ (the only valid source of candidate facts) ===',
    JSON.stringify(resume, null, 2),
    '',
    '=== COMPANY RESEARCH (the only valid source of company facts) ===',
    researchText || '(none)',
    '',
    'Review it now.',
  ].join('\n');
}

/** Stage 6 — hostile review over measured facts. High reasoning budget. */
function critiqueLetter(ctx) {
  return writeJson(critiqueSystem(ctx), critiquePrompt(ctx), {
    responseSchema: CRITIQUE_SCHEMA,
    temperature: 0.35,
    thinkingBudget: THINK.high,
    maxOutputTokens: OUTPUT_FOR(THINK.high, 8192),
    label: 'Gemini critique',
  });
}

/**
 * Rank a letter draft for "which one do we ship". A number the résumé cannot
 * back is the honesty failure and disqualifies a draft at any score; a letter
 * written about its author rather than by them is the equivalent voice failure,
 * and no score redeems it; ATS-hostile formatting and a wildly over-length
 * letter are hard mechanical rejections; then whether the reviewer would
 * actually shortlist it — that is the outcome the letter exists to produce, and
 * the `cleared` gate below already treats it as non-negotiable, so a shortlisted
 * draft beats a higher-scoring rejected one; only then does the score break the tie.
 */
const letterRank = (d) => [
  d.audit.unsupportedNumbers.length ? 0 : 1,
  d.audit.voice && d.audit.voice.violations.length ? 0 : 1,
  d.audit.formatting.length || d.audit.wildlyOver ? 0 : 1,
  d.critique && d.critique.wouldShortlist ? 1 : 0,
  (d.critique && d.critique.overall) || 0,
];

/** True when letter draft `a` is strictly better than draft `b`. */
function outranksLetter(a, b) {
  const [ra, rb] = [letterRank(a), letterRank(b)];
  for (let i = 0; i < ra.length; i++) {
    if (ra[i] !== rb[i]) return ra[i] > rb[i];
  }
  return false; // equal — keep the earlier draft
}

// ── Orchestrator ─────────────────────────────────────────────────────────────

/**
 * Run the whole pipeline: decode ∥ research → strategy → write → audit →
 * critique → revise (looping until the letter clears TARGET_SCORE).
 *
 * Every stage after research degrades gracefully: if strategy or critique
 * fails, we still return the best letter produced rather than the whole run.
 *
 * @param {object} input   company, role, jobDesc, manager, location, lang, tone, words, resume
 * @param {function} [onProgress]  (stage: string, detail: object) => void
 * @returns {object} { letter, research, decode, strategy, audit, critique, history, passes, warnings }
 */
async function runPipeline(input, onProgress = () => {}) {
  const {
    resume, company, role, jobDesc, manager = '', location = '',
    lang = 'en', tone = 'professional', words = 320,
    targetScore = TARGET_SCORE, maxRevisions = MAX_REVISIONS,
    researchDepth = 'standard', researchForce = false,
  } = input;

  const warnings = [];
  const today = formatToday();

  // ── Stage 1: decode the posting ──
  // Depth 'quick' keeps the original shape — one grounded search running in PARALLEL with the decode
  // (they share no inputs). Deeper research is PLANNED from the posting analysis (hard filters, gaps,
  // seniority), so it has to wait for it; the extra minute buys a dossier instead of a paragraph.
  onProgress('analyze', { message: researchDepth === 'quick' ? 'Decoding the posting and researching the company…' : 'Decoding what the posting actually asks for…' });
  const quickResearch = researchDepth === 'quick'
    ? runResearch({ company, role, location, jobDesc, depth: 'quick', mode: 'letter', force: researchForce, onProgress })
    : null;
  if (quickResearch) quickResearch.catch(() => {}); // surfaced below; avoids an unhandled rejection if decode throws first

  let decode = null;
  try {
    decode = await decodeJob({ company, role, location, jobDesc });
  } catch (err) {
    warnings.push(`Posting decode failed (${err.message}) — continuing without it.`);
  }

  // ── Stage 1b: hiring intelligence (deterministic — no model, no network) ──
  // Always analysed against the English base résumé: skills and proper nouns are English in every
  // language file, and the term map is about what the candidate can honestly claim.
  let intel = null;
  try {
    const base = lang === 'en' ? resume : loadResume('en').resume;
    intel = analyzePosting({ jobDesc, role, company, resume: base, decode, today: new Date() });
    onProgress('intel', { intel });
  } catch (err) {
    warnings.push(`Hiring-intelligence step failed (${err.message}) — continuing without it.`);
  }

  // ── Stage 2: company research (planned from the intel above; cached across résumé + letter) ──
  let r = { text: '', sources: [], queries: [] };
  let researchError = null;
  if (researchDepth !== 'off') {
    try {
      r = quickResearch
        ? await quickResearch
        : await runResearch({
          company, role, location, jobDesc, intel, depth: researchDepth, mode: 'letter', force: researchForce, onProgress,
          resume: lang === 'en' ? resume : loadResume('en').resume,
        });
      (r.warnings || []).forEach((w) => warnings.push(w));
      try { r.dossierFile = saveDossier(r); } catch { /* a missing dossier file must not fail the letter */ }
    } catch (err) {
      researchError = err.message;
      warnings.push(`Live research failed (${researchError}) — writing from the résumé and posting only.`);
    }
  }

  onProgress('analyzed', {
    keywords: (decode && decode.atsKeywords) || [],
    sources: r.sources.length,
    queries: r.queries.length,
  });

  // ── Stage 3: strategy ──
  onProgress('strategy', { message: 'Thinking through the competitive angle…' });
  let strategy = null;
  try {
    strategy = await buildStrategy({ resume, researchText: r.text, decode, jobDesc, company, role, lang, today, intel });
    onProgress('strategised', {
      positioning: strategy.positioningStatement,
      edge: (strategy.competitiveRead && strategy.competitiveRead.ourEdge) || [],
    });
  } catch (err) {
    warnings.push(`Strategy stage failed (${err.message}) — writing directly from the résumé and research.`);
  }

  // ── Stage 4: first draft ──
  const baseCtx = {
    resume, researchText: r.text, decode, strategy, intel, jobDesc, company, role,
    manager, location, today, lang, tone, words,
  };
  onProgress('write', { message: 'Writing the draft…' });
  let letter = await composeLetter(baseCtx);

  // ── Stages 5 + 6: audit → critique → revise ──
  const atsKeywords = (decode && decode.atsKeywords) || [];
  const auditCtx = { atsKeywords, words, resume, researchText: r.text, lang, intel };

  let audit = auditLetter(letter, auditCtx);
  let critique = null;
  const history = [];
  // Same reasoning as the résumé tailor: a revision pass can make the letter
  // worse, so keep the best draft rather than the most recent one.
  let best = null;

  for (let pass = 0; pass <= maxRevisions; pass++) {
    const auditText = auditToPrompt(audit);

    onProgress('critique', { pass: pass + 1, message: 'Reviewing as the hiring manager…' });
    try {
      critique = await critiqueLetter({
        letter, resume, researchText: r.text, decode, strategy, intel,
        jobDesc, company, role, auditText, words, lang, today,
      });
    } catch (err) {
      warnings.push(`Critique pass ${pass + 1} failed (${err.message}) — keeping the current draft.`);
      break;
    }

    history.push({ pass: pass + 1, score: critique.overall, audit, critique });
    // composeLetter returns a fresh letter each pass, so this snapshots the draft.
    const draft = { pass: pass + 1, letter, audit, critique };
    if (!best || outranksLetter(draft, best)) best = draft;

    onProgress('critiqued', {
      pass: pass + 1,
      score: critique.overall,
      verdict: critique.verdict,
      shortlist: critique.wouldShortlist,
      coverage: audit.keywords.coveragePct,
      words: audit.wordCount,
      fixes: (critique.fixes || []).length,
    });

    const cleared = critique.overall >= targetScore && critique.wouldShortlist && !auditFails(audit);
    if (cleared || pass === maxRevisions) break;

    // Plateau: a pass that did not raise the score means what's left isn't fixable by rewriting
    // (past runs: ~40% of multi-pass runs never beat their first draft). Stop spending calls.
    if (pass >= 1 && critique.overall <= history[pass - 1].score) {
      warnings.push(`Revision pass ${pass + 1} did not improve on pass ${pass} (${history[pass - 1].score} → ${critique.overall}) — stopped early; the remaining notes are not fixable by rewriting.`);
      break;
    }

    onProgress('revise', { pass: pass + 1, message: 'Applying the reviewer’s fixes…' });
    letter = await composeLetter({ ...baseCtx, previous: letter, critique, auditText });
    audit = auditLetter(letter, auditCtx);
  }

  // Ship the best draft, not the most recent one.
  if (best && best.pass !== history.length) {
    warnings.push(
      `Revision pass ${history.length} scored ${critique ? critique.overall : '—'}/100, below pass ` +
      `${best.pass}'s ${best.critique.overall}/100 — keeping pass ${best.pass}.`
    );
    ({ letter, audit, critique } = best);
    onProgress('reverted', { pass: best.pass, score: best.critique.overall });
  }

  // One structured line per run: the learner mines these so the next run starts smarter.
  recordRun({
    kind: 'letter', company, role, lang,
    family: intel && intel.family.id,
    level: intel && intel.seniority.level,
    feasibility: intel && intel.feasibility.label,
    feasibilityScore: intel && intel.feasibility.score,
    score: critique ? critique.overall : null,
    cleared: critique ? Boolean(critique.wouldShortlist) : null,
    progression: history.map((h) => h.score),
    coveragePct: audit.keywords.coveragePct,
    unsupported: intel ? intel.structuralGaps.map((g) => g.term) : [],
    findings: ((critique && critique.fixes) || []).map((f) => ({ severity: f.severity, text: f.issue })),
  });

  return {
    letter, research: r, researchError, decode, strategy, intel,
    audit, critique, history, passes: history.length, warnings,
    ctx: baseCtx, auditCtx,
  };
}

/**
 * Apply a user's own revision request to a finished letter, then re-audit and
 * re-score it so the interactive loop keeps the same quality guarantees.
 */
async function reviseLetter({ ctx, auditCtx, letter, revision, company, role, lang, words, decode, strategy, resume, researchText }) {
  const audit0 = auditLetter(letter, auditCtx);
  const revised = await composeLetter({
    ...ctx, previous: letter, revision, auditText: auditToPrompt(audit0),
  });
  const audit = auditLetter(revised, auditCtx);
  let critique = null;
  try {
    critique = await critiqueLetter({
      letter: revised, resume, researchText, decode, strategy, intel: ctx.intel,
      jobDesc: ctx.jobDesc, company, role, auditText: auditToPrompt(audit), words, lang, today: ctx.today,
    });
  } catch (_) { /* a failed re-score shouldn't lose the user's revision */ }
  return { letter: revised, audit, critique };
}

// ── Rendering + reporting ────────────────────────────────────────────────────

/**
 * Strings a structured-output model emits for a field it has nothing to put in.
 *
 * The schema types recipient.name and recipient.title as plain strings, so when
 * no hiring manager is known the model does not omit them — it fills them with
 * the literal text "null". Handlebars `{{#if}}` sees a non-empty string, and the
 * letter goes out with "null" printed above the company name. Absent has to be
 * turned back into absent before the template ever sees it.
 */
const PLACEHOLDER = new Set([
  'null', 'undefined', 'none', 'nil', 'n/a', 'na', 'unknown', 'not specified',
  'not provided', 'not applicable', 'tbd', 'to be determined', '-', '--', '?',
]);

/** A model-supplied string, or undefined when it is blank or a placeholder. */
function text(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return undefined;
  // "[Hiring Manager Name]", "<company>" — an unfilled template slot, not a value.
  if (/^[[<{(].*[\]>})]$/.test(s)) return undefined;
  return PLACEHOLDER.has(s.toLowerCase().replace(/\.$/, '')) ? undefined : s;
}

/** Drop the recipient lines the model had no real value for. */
function cleanRecipient(recipient = {}) {
  const out = {};
  for (const field of ['name', 'title', 'company', 'location']) {
    const v = text(recipient[field]);
    if (v) out[field] = v;
  }
  return out;
}

/** Shape the data the cover-letter template expects. */
function buildRenderData(resume, letter, lang) {
  const meta = resume.meta || { lang, dir: lang === 'ar' ? 'rtl' : 'ltr' };
  return {
    meta,
    personal: resume.personal,
    letter: {
      date: text(letter.date),
      recipient: cleanRecipient(letter.recipient),
      subject: text(letter.subject),
      greeting: text(letter.greeting),
      paragraphs: (letter.paragraphs || []).map(text).filter(Boolean),
      signoff: text(letter.signoff) || 'Sincerely,',
      signatureName: text(letter.signatureName) || (resume.personal && resume.personal.name) || '',
    },
  };
}

const bar = (n, max = 10) => '█'.repeat(Math.round(n)) + '░'.repeat(Math.max(0, max - Math.round(n)));

/**
 * Write the full application brief next to the PDF: research + sources, the
 * strategy that drove the letter, and the reviewer's scorecard. This is the
 * artefact you read before the interview, not just a log.
 */
function writeApplicationBrief(notesOut, { company, role, lang, r, decode, strategy, audit, critique, history, warnings, intel }) {
  const L = [];
  const auth = authInfo();

  L.push(`# Application brief — ${company}`, '');
  L.push(`**Role:** ${role}  `);
  L.push(`**Language:** ${LANGS[lang] || lang}  `);
  L.push(`**Generated:** ${new Date().toISOString()}  `);
  L.push(`**Engine:** Gemini \`${MODEL}\` (${auth.detail}) — Google Search grounding + multi-pass critical review`);
  L.push('');

  // ── Scorecard ──
  if (critique) {
    L.push('## Reviewer scorecard', '');
    L.push(`**${critique.overall}/100** — ${critique.verdict}  `);
    L.push(`**Would shortlist:** ${critique.wouldShortlist ? 'Yes' : 'No'}  `);
    L.push(`**Revision passes:** ${history ? history.length : 1}`, '');
    L.push('| Dimension | Score | |', '|---|---|---|');
    const labels = {
      hook: 'Opening hook', evidence: 'Evidence specificity', companyInsight: 'Company insight',
      differentiation: 'Differentiation', atsAlignment: 'ATS alignment', concision: 'Concision',
      authenticity: 'Authenticity',
    };
    for (const [k, label] of Object.entries(labels)) {
      const v = critique.scores[k];
      if (v !== undefined) L.push(`| ${label} | ${v}/10 | \`${bar(v)}\` |`);
    }
    L.push('');
    if (critique.strengths && critique.strengths.length) {
      L.push('**What works:**', '', ...critique.strengths.map((s) => `- ${s}`), '');
    }
    if (critique.fixes && critique.fixes.length) {
      L.push('**Remaining notes from the final pass:**', '',
        ...critique.fixes.map((f) => `- _${f.severity}_ — ${f.issue}`), '');
    }
    if (history && history.length > 1) {
      L.push(`**Score progression:** ${history.map((h) => h.score).join(' → ')}`, '');
    }
  }

  // ── Mechanical audit ──
  if (audit) {
    L.push('## Mechanical audit', '');
    L.push(`- **Length:** ${audit.wordCount} words (budget ${audit.wordBudget})${audit.overBudget ? ' ⚠ over' : ' ✓'}`);
    L.push(`- **Paragraphs:** ${audit.paragraphCount}, longest ${audit.longestParagraphWords} words`);
    if (audit.keywords.total) {
      L.push(`- **ATS keyword coverage:** ${audit.keywords.coveragePct}% (${audit.keywords.matched.length}/${audit.keywords.total})`);
      if (audit.keywords.matched.length) L.push(`  - Present: ${audit.keywords.matched.join(', ')}`);
      if (audit.keywords.missing.length) L.push(`  - Missing: ${audit.keywords.missing.join(', ')}`);
    }
    L.push(`- **Voice:** ${audit.voice && audit.voice.violations.length
      ? '⚠ ' + audit.voice.violations.join(' | ')
      : 'first person throughout ✓'}`);
    L.push(`- **Clichés:** ${audit.cliches.length ? audit.cliches.join(' | ') : 'none ✓'}`);
    L.push(`- **ATS-hostile formatting:** ${audit.formatting.length ? audit.formatting.join(', ') : 'none ✓'}`);
    L.push(`- **Unverified numbers:** ${audit.unsupportedNumbers.length ? audit.unsupportedNumbers.join(', ') : 'none ✓'}`);
    L.push('');
  }

  // ── Hiring intelligence (the deterministic read that steered every stage) ──
  if (intel) L.push(...toMarkdown(intel));

  // ── Strategy ──
  if (strategy) {
    L.push('## Positioning strategy', '');
    L.push(`**Thesis:** ${strategy.positioningStatement}`, '');
    if (strategy.hook) L.push(`**Opening angle:** ${strategy.hook}`, '');
    const cr = strategy.competitiveRead || {};
    if (cr.typicalApplicant) {
      L.push('### Competitive read', '', `**What most applicants will say:** ${cr.typicalApplicant}`, '');
      if (cr.crowdedClaims && cr.crowdedClaims.length)
        L.push('**Crowded claims (deliberately avoided):**', '', ...cr.crowdedClaims.map((c) => `- ${c}`), '');
      if (cr.ourEdge && cr.ourEdge.length)
        L.push('**Your edge:**', '', ...cr.ourEdge.map((c) => `- ${c}`), '');
    }
    if (strategy.evidenceMap && strategy.evidenceMap.length) {
      L.push('### Requirement → evidence map', '', '| Requirement | Your evidence | Strength |', '|---|---|---|');
      for (const e of strategy.evidenceMap) {
        const icon = e.strength === 'strong' ? '🟢 strong' : e.strength === 'partial' ? '🟡 partial' : '🔴 none';
        L.push(`| ${e.requirement} | ${e.evidence} | ${icon} |`);
      }
      L.push('');
    }
    if (strategy.gaps && strategy.gaps.length) {
      L.push('### Gaps & how the letter handles them', '',
        ...strategy.gaps.map((g) => `- **${g.gap}** → ${g.mitigation}`), '');
    }
    if (strategy.proofPoints && strategy.proofPoints.length)
      L.push('### Proof points used', '', ...strategy.proofPoints.map((p) => `- ${p}`), '');
    if (strategy.avoid && strategy.avoid.length)
      L.push('### Deliberately avoided', '', ...strategy.avoid.map((p) => `- ${p}`), '');
  }

  // ── Decoded posting ──
  if (decode) {
    L.push('## What the posting actually asks for', '');
    if (decode.roleSummary) L.push(decode.roleSummary, '');
    const sec = (title, arr) => {
      if (arr && arr.length) L.push(`**${title}:**`, '', ...arr.map((x) => `- ${x}`), '');
    };
    sec('Must-haves', decode.mustHaves);
    sec('Nice-to-haves', decode.niceToHaves);
    sec('Unstated needs (read between the lines)', decode.hiddenNeeds);
    sec('How success is measured', decode.successMetrics);
    sec('Dealbreakers', decode.dealbreakers);
    sec('ATS keywords', decode.atsKeywords);
  }

  // ── Research ──
  L.push('## Company research', '', r.text || '_(no research text returned)_', '');
  L.push('## Sources', '');
  L.push(r.sources.length
    ? r.sources.map((s, i) => `${i + 1}. [${s.title}](${s.uri})`).join('\n')
    : '_(no sources cited)_');
  if (r.queries && r.queries.length) {
    L.push('', '## Search queries used', '', r.queries.map((q) => `- ${q}`).join('\n'));
  }
  if (warnings && warnings.length) {
    L.push('', '## Warnings', '', ...warnings.map((w) => `- ${w}`));
  }

  fs.writeFileSync(notesOut, L.join('\n') + '\n', 'utf8');
}

module.exports = {
  LANGS, TARGET_SCORE, MAX_REVISIONS,
  sanitize, formatToday, pdfBaseName, loadResume,
  // stages
  decodeJob, researchForJob, buildStrategy, composeLetter, critiqueLetter,
  // orchestration
  runPipeline, reviseLetter,
  // rendering + reporting
  buildRenderData, writeApplicationBrief, renderLetterHtml,
  // exported for testing/inspection
  outranksLetter,
  // prompt builders (kept exported for testing/inspection)
  researchPrompt, writerSystem, writerPrompt,
};
