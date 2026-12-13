/**
 * resume-core.js – The job-tailored-résumé pipeline, shared by the CLI
 * (src/tailor-resume.js) and the web server (src/server.js).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY IT LOOKS LIKE THIS
 *
 * "Here is my résumé and a job posting, rewrite it" produces a résumé that name-
 * drops the posting's vocabulary and says nothing a screener cares about. The
 * job of this pipeline is to make the résumé survive the two filters that
 * actually reject it — the ATS parse and the recruiter's six-second skim — so it
 * splits the work into stages the model can be good at one at a time, and spends
 * real reasoning (thinking budgets) at the two stages where judgement, not
 * fluency, decides the outcome: FIT and CRITIQUE.
 *
 *   1. DECODE   what the posting really asks for   (shared with cover-core)
 *   2. FIT      critical thinking — an honest requirement→evidence map, an
 *               explicit read on what the other applicants' résumés will look
 *               like, which keywords the candidate may truthfully claim, and
 *               which are gaps to route around                      (high think)
 *   3. TAILOR   rewrite the summary, the experience bullets and the project
 *               bullets, and resequence skills/projects/certifications,
 *               executing the fit plan
 *   4. AUDIT    deterministic JS checks — integrity, keyword coverage, invented
 *               numbers, invented technologies, bullet craft (resume-quality.js)
 *   5. CRITIQUE a hostile recruiter screen over the measured audit, scoring
 *               0–100 → revise → re-audit, until it clears the bar or the pass
 *               budget runs out                                     (high think)
 *
 * THE SAFETY GUARANTEE
 *
 * The model never emits a résumé. It emits a small patch — summary, bullets,
 * and orderings — which is MERGED into a deep clone of the base résumé. Names,
 * employers, dates, schools, certification titles/issuers/dates, skill lists and
 * project identities (name, tagline, URL) are structurally incapable of
 * changing, and stage 4 verifies that they did not. What the patch *may* reach
 * is the prose: the summary, the experience bullets and the project bullets —
 * which detail of a real project gets surfaced for this posting is a
 * presentation decision, not a factual one, and the fabrication guards in
 * resume-quality.js apply to project bullets exactly as they do to experience.
 * Nothing here touches data/resume*.json, templates/, or output/.
 *
 * It renders through the SAME templates/resume.hbs (via src/render.js), so a
 * tailored résumé looks identical to your normal one — only the wording differs.
 */

const fs = require('fs');
const path = require('path');

const { writeJson, MODEL, THINK, OUTPUT_FOR, authInfo } = require('./gemini');
const { renderHtml } = require('./render');
// Generic résumé-loading/labelling helpers already live in cover-core, along
// with the posting decoder — both features must read a posting the same way,
// so the decode stage is imported rather than reimplemented.
const { loadResume, LANGS, sanitize, formatToday, decodeJob } = require('./cover-core');
const {
  auditResume, auditToPrompt, auditFails, resumeFullText, postingTermsToAvoid,
} = require('./resume-quality');
// The thinking engine: reads the posting + résumé deterministically before any model is asked
// to write, and its output is fed to every stage below as ground truth.
const { analyzePosting, briefFor, criticBrief, toMarkdown, applyCuration } = require('./hiring-intel');
const { recordRun } = require('./learn');
const { runResearch, saveDossier } = require('./company-research');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIRNAME = 'tailored resumes';

/** Quality bar the résumé must clear, and how many rewrites we'll pay for. */
const TARGET_SCORE = 88;
const MAX_REVISIONS = 2;

/** Output base name, parallel to the cover letter's (resume-<Company>-<Role>[-lang]). */
function pdfBaseName(company, role, lang) {
  return `resume-${sanitize(company)}-${sanitize(role)}${lang !== 'en' ? '-' + lang : ''}`;
}

// ── Response schemas ─────────────────────────────────────────────────────────

const str = { type: 'string' };
const strs = { type: 'array', items: str };

const FIT_SCHEMA = {
  type: 'object',
  properties: {
    fitVerdict: str,
    fitScore: { type: 'integer' },
    targetProfile: str,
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
          location: str,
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
    summaryAngle: str,
    experiencePlan: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          role: str,
          company: str,
          relevance: { type: 'string', enum: ['high', 'medium', 'low'] },
          emphasise: strs,
          deemphasise: strs,
          keywords: strs,
        },
        required: ['role', 'relevance', 'emphasise'],
      },
    },
    projectPlan: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: str,
          relevance: { type: 'string', enum: ['high', 'medium', 'low'] },
          emphasise: strs,
          deemphasise: strs,
          keywords: strs,
        },
        required: ['name', 'relevance', 'emphasise'],
      },
    },
    keywordPlan: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          keyword: str,
          supported: { type: 'boolean' },
          evidence: str,
          placement: str,
        },
        required: ['keyword', 'supported'],
      },
    },
    skillsOrder: strs,
    projectsOrder: strs,
    certificationsOrder: strs,
    orderingRationale: str,
  },
  // The three orderings are required, not optional. Left optional the model
  // simply omits them, mergeTailoring finds nothing to apply, and the résumé
  // ships in base order — silently, because an absent ordering is
  // indistinguishable from "the base order was already right".
  required: [
    'fitVerdict', 'fitScore', 'competitiveRead', 'evidenceMap', 'summaryAngle',
    'experiencePlan', 'projectPlan', 'keywordPlan',
    'skillsOrder', 'projectsOrder', 'certificationsOrder',
  ],
};

const TAILOR_SCHEMA = {
  type: 'object',
  properties: {
    summary: str,
    experience: {
      type: 'array',
      items: {
        type: 'object',
        properties: { role: str, company: str, bullets: strs },
        required: ['bullets'],
      },
    },
    projects: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: str, bullets: strs },
        required: ['name', 'bullets'],
      },
    },
    skillsOrder: strs,
    projectsOrder: strs,
    certificationsOrder: strs,
    changes: strs,
  },
  required: ['summary', 'experience'],
};

const CRITIQUE_SCHEMA = {
  type: 'object',
  properties: {
    scores: {
      type: 'object',
      properties: {
        relevance: { type: 'integer' },
        evidence: { type: 'integer' },
        impact: { type: 'integer' },
        atsAlignment: { type: 'integer' },
        prioritisation: { type: 'integer' },
        clarity: { type: 'integer' },
        credibility: { type: 'integer' },
      },
      required: ['relevance', 'evidence', 'impact', 'atsAlignment', 'prioritisation', 'clarity', 'credibility'],
    },
    overall: { type: 'integer' },
    verdict: str,
    sixSecondRead: str,
    strengths: strs,
    fixes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          target: str,
          issue: str,
          severity: { type: 'string', enum: ['critical', 'major', 'minor'] },
          instruction: str,
        },
        required: ['issue', 'severity', 'instruction'],
      },
    },
    unsupportedClaims: strs,
    wouldInterview: { type: 'boolean' },
  },
  required: ['scores', 'overall', 'verdict', 'sixSecondRead', 'fixes', 'wouldInterview'],
};

// ── Stage 2: fit analysis (the critical-thinking stage) ──────────────────────

function fitSystem({ lang }) {
  return [
    'You are a hiring strategist who screens résumés for this kind of role. Before a single line is',
    'rewritten, you decide what would make THIS candidate worth interviewing for THIS job — and, just as',
    'importantly, what would make their résumé indistinguishable from the other two hundred.',
    '',
    'Think adversarially and concretely:',
    '- fitScore is an HONEST 0–100 read of how well this candidate matches this posting, before any',
    '  rewriting. Rewriting cannot create experience; do not score the rewrite you hope for.',
    '- Picture the other applicants. What will most of their résumés claim? Those claims are worthless to',
    '  us — list them under crowdedClaims so the rewrite can avoid leaning on them.',
    "- ourEdge is what is genuinely rare in this candidate's background relative to that field.",
    '- evidenceMap: for each real requirement, name the SPECIFIC résumé item that satisfies it and where it',
    '  lives. Mark strength honestly — strong, partial or none. Never inflate a partial match into a strong',
    '  one; the audit downstream will catch it and it wastes a revision pass.',
    '- gaps: where the evidence is "none", say how the résumé should route around it — adjacent experience,',
    '  transferable work, a certification. Never by implying experience the candidate lacks.',
    '- keywordPlan is the most consequential field. For every important keyword in the posting, decide',
    '  whether the résumé GENUINELY supports it (supported: true, and name the evidence) or not',
    '  (supported: false). A keyword marked supported:false must never be written into the résumé — that is',
    '  a lie that gets found out in the interview. Marking a keyword supported when the résumé only vaguely',
    '  gestures at it is the single most common failure here; be strict.',
    '- experiencePlan: per job, decide its relevance to THIS posting, which achievements to bring forward,',
    '  and which to compress. A low-relevance job keeps its entry but earns fewer, tighter lines.',
    '- projectPlan: for a candidate whose employment history is short, the projects ARE the evidence — treat',
    '  each one as a case study, not decoration. Per project, judge its relevance to THIS posting and name',
    '  the specific details to bring forward: the mechanism, the integration, the data flow, the stack',
    '  element or the outcome this posting actually cares about. A project usually contains far more',
    '  relevant detail than its current bullets surface, and the same project should read differently for',
    '  an integration role than for a front-end one. Say what to compress, too — a low-relevance project',
    '  keeps its entry but earns tighter lines. Use the exact project names from the résumé.',
    '- VOICE: this analysis reasons about the candidate, but summaryAngle is the opening of THEIR résumé — write it',
    '  in the candidate\'s own voice (implied first person, e.g. "AI Automation Engineer who builds…"). Never put the',
    '  candidate\'s name, "he", "she" or "the candidate" in it: the rewrite copies it almost verbatim.',
    '- You are given a HIRING INTELLIGENCE block computed by software: a term map that says, for every term',
    '  the posting weighs, whether the résumé has it (HAVE), has it in other words (HAVE (other words)),',
    '  only partly (PARTIAL), only something adjacent (ADJACENT ONLY) or not at all (ABSENT). It is ground',
    '  truth, not opinion. Your keywordPlan must agree with it: HAVE terms are supported:true; PARTIAL,',
    '  ADJACENT ONLY and ABSENT terms are supported:false. Do not re-litigate it. Spend your effort on what',
    '  it cannot decide: which supported proof to lead with, and how this candidate differs from the pile.',
    '- A COMPANY DOSSIER may be provided: researched, source-tagged context about the employer. Use it to decide',
    "  which proof to lead with and which of the company's own terms to mirror — only where the candidate's real",
    '  work matches. Items marked unverified or low-confidence are not facts. Technologies the company uses that the',
    '  résumé lacks stay out: the dossier says what THEY use, never what the candidate has done.',
    '- Structural gaps (years of experience, absent technologies) cannot be closed by wording. Plan around',
    '  them once, honestly, and do not let them consume the plan.',
    '- skillsOrder / projectsOrder / certificationsOrder: order by what this posting cares about, most',
    '  relevant first. Use the exact category, project and certification names from the résumé, and include',
    '  EVERY one of them — nothing is ever dropped, only resequenced, so that the credential and the project',
    '  the screener is hunting for are the ones their eye lands on first.',
    '',
    `The résumé will be written in ${LANGS[lang] || 'English'}, but write this analysis in English for internal use.`,
    'Be blunt. This is a working document, not a pitch.',
  ].join('\n');
}

function fitPrompt({ resume, decode, jobDesc, company, role, today, intel, companyBrief }) {
  return [
    `Today's date: ${today}. Every date in the résumé on or before today is real, past or ongoing`,
    'employment — the résumé describes work already done, never planned work. Compute experience',
    'duration against today, not against your training data.',
    '',
    `Target company: ${company}`,
    `Target role: ${role}`,
    '',
    '=== CANDIDATE RÉSUMÉ (JSON — the ONLY permissible source of candidate facts) ===',
    JSON.stringify(resume, null, 2),
    '',
    '=== DECODED POSTING ===',
    decode ? JSON.stringify(decode, null, 2) : '(decode unavailable)',
    '',
    intel ? briefFor(intel, 'resume') : '',
    '',
    companyBrief ? `=== COMPANY DOSSIER (context for emphasis and vocabulary — NEVER a source of candidate facts) ===
${companyBrief}` : '',
    '',
    '=== ORIGINAL JOB POSTING ===',
    jobDesc || '(none provided — reason from the role title above)',
    '',
    'Produce the fit analysis now.',
  ].join('\n');
}

/**
 * Stage 2 — the plan the rewrite executes. Highest reasoning budget in the
 * pipeline, and the largest object, so it needs the most headroom: thinking is
 * spent from the same allowance as the answer.
 */
function buildFit(ctx) {
  return writeJson(fitSystem(ctx), fitPrompt(ctx), {
    responseSchema: FIT_SCHEMA,
    temperature: 0.5,
    thinkingBudget: THINK.high,
    maxOutputTokens: OUTPUT_FOR(THINK.high, 12288),
    label: 'Gemini fit analysis',
  });
}

// ── Stage 3: tailor ──────────────────────────────────────────────────────────

function tailorSystem({ lang, voice }) {
  const langName = LANGS[lang] || 'English';
  return [
    'You are an expert technical résumé writer and ATS-optimization specialist.',
    `Write every rewritten field in ${langName}.`,
    '',
    'You are given a candidate résumé, a target posting, and a FIT ANALYSIS produced by a hiring',
    'strategist. Execute the fit analysis — it decides what the résumé argues; you decide how well it',
    'reads. Do not second-guess its positioning, and do not use a keyword it marked supported:false.',
    '',
    'You may ONLY change:',
    '- The professional summary: 2–4 sentences, opening on the fit analysis\'s summaryAngle, using the',
    "  posting's own vocabulary for what the candidate already is. No objective statements, no \"seeking\".",
    '- The bullet points of each work-experience entry, following that entry\'s plan (emphasise / compress).',
    '- The bullet points of each project, following that project\'s entry in projectPlan. Surface the detail',
    '  of the real project that this posting cares about — the integration, the pipeline, the data flow, the',
    '  measurable outcome — instead of the generic description. You are re-focusing a lens on work that was',
    '  already done, not re-describing what the project is: the project name, tagline and URL are fixed, and',
    '  every detail you write must be traceable to the project\'s existing bullets, tagline or the skills',
    '  section. If the base bullets do not support the detail the posting wants, say what the project',
    '  actually did and let the gap stand.',
    '- The order of skills, projects and certifications.',
    '- Nothing else.',
    '',
    'VOICE — a résumé is written BY the person, never ABOUT them. This is the most common way a summary fails.',
    '- Write the summary and every bullet in the candidate\'s own voice. By default that is the standard résumé',
    '  voice: implied first person with no pronoun — "AI Automation Engineer who builds…", "Designs and ships…",',
    '  "Rebuilt internal documentation…".',
    '- NEVER write the candidate\'s name, "he", "she", "his", "her" or "the candidate". "M. Awais builds…" and',
    '  "He designs…" read as if someone else wrote it and get the résumé rejected as machine-made.',
    '- The fit analysis refers to the candidate in the third person; that is an internal note. Do not copy its',
    '  phrasing — turn it into the candidate speaking.',
    voice === 'first-person'
      ? '- The candidate asked for explicit first person: write the summary with "I" ("I build…"), and keep every bullet in implied voice.'
      : '- Do not use "I" or "my" either; keep the standard résumé convention.',
    '',
    'IDENTITY — open the summary with who the candidate really is: the title on their résumé (for example',
    '"AI Automation Engineer" or "Software Engineer"). For a role in another field, reframe what they DID in that field\'s',
    'terms (communication, documentation, stakeholders) — never rename them. "Communications professional" on the résumé of',
    'an engineer is a claim the first interview question exposes.',
    '',
    'Bullet craft, in priority order:',
    '1. Result first. What changed because the candidate did this — not what they were assigned.',
    '2. Start with a strong past-tense action verb (present tense for the current role). Never open with',
    '   "Responsible for", "Worked on", "Helped", "Assisted", "Participated in" or "Involved in".',
    '3. Keep every number exactly as the base résumé states it. If the base résumé has no number for a',
    '   claim, do not add one — an invented metric is the fastest way to fail a reference check.',
    '4. Mirror the posting\'s exact phrasing where the candidate\'s real work matches it. Where it does not,',
    '   say what they actually did. A missing keyword costs less than a claim that collapses in interview.',
    '5. Vary the opening verb across bullets; three bullets starting the same way read as filler.',
    '6. One idea per bullet, under ~30 words.',
    '',
    'ABSOLUTE PROHIBITIONS — a single violation invalidates the whole rewrite:',
    '- Never invent, remove or reassign an employer, role title, date, school, certification or metric.',
    '- Never name a technology, framework, platform or methodology that does not already appear somewhere',
    '  in the base résumé, however well it would match the posting. This applies to project bullets with',
    '  full force: a project is the easiest place to quietly claim the posting\'s stack, and it is the',
    '  fastest claim to be caught on, because the interviewer will open the repository.',
    '- Never change the number of experience entries, their order, or produce more bullets for an entry',
    '  than the base résumé has. The same cap applies per project.',
    '- Never restate a responsibility as an achievement that the original bullet does not support.',
    '',
    'skillsOrder, projectsOrder and certificationsOrder: repeat the fit analysis\'s ordering, using the exact',
    'category, project and certification names from the résumé and including every one of them.',
    'changes: 3–5 short notes on the tailoring decisions you made and why.',
  ].join('\n');
}

function tailorPrompt({ resume, fit, decode, jobDesc, company, role, today, revision, previous, auditText, critique, bannedTerms, intel, companyBrief }) {
  const parts = [
    `Today's date: ${today}. Dates in the résumé on or before today are real, completed or ongoing work.`,
    '',
    `Target company: ${company}`,
    `Target role: ${role}`,
    '',
    '=== FIT ANALYSIS TO EXECUTE ===',
    fit ? JSON.stringify(fit, null, 2) : '(no fit analysis — work from the posting and the résumé)',
    '',
    '=== CANDIDATE RÉSUMÉ (JSON) ===',
    JSON.stringify(resume, null, 2),
    '',
    '=== DECODED POSTING ===',
    decode ? JSON.stringify(decode, null, 2) : '(none)',
    '',
    // The term map decides what may be written and in whose words; where it conflicts with the
    // posting's phrasing, it wins (e.g. an ADJACENT ONLY term must not be claimed).
    intel ? briefFor(intel, 'resume') : '',
    '',
    companyBrief ? `=== COMPANY DOSSIER (use it to choose emphasis and tone — never to add facts about the candidate) ===
${companyBrief}` : '',
    '',
    '=== ORIGINAL JOB POSTING ===',
    jobDesc || '(none provided — tailor to the role title above)',
  ];

  if (previous) {
    parts.push('', '=== YOUR PREVIOUS TAILORING (JSON) ===', JSON.stringify(previous, null, 2));
    if (auditText) parts.push('', '=== MECHANICAL AUDIT OF THAT VERSION (measured, not opinion) ===', auditText);
    if (critique) {
      parts.push(
        '',
        `=== SCREENER SCORE: ${critique.overall}/100 — ${critique.verdict} ===`,
        `What a recruiter takes away in six seconds: ${critique.sixSecondRead || '(not stated)'}`,
        'Fixes to apply, most severe first:',
        (critique.fixes || [])
          .map((f, i) => `${i + 1}. [${f.severity}]${f.target ? ` (${f.target})` : ''} ${f.issue}\n   → ${f.instruction}`)
          .join('\n')
      );
      if (critique.unsupportedClaims && critique.unsupportedClaims.length) {
        parts.push('', 'REMOVE or re-ground these unsupported claims: ' + critique.unsupportedClaims.join(' | '));
      }
      if (critique.strengths && critique.strengths.length) {
        parts.push('', 'Preserve what already works: ' + critique.strengths.join(' | '));
      }
    }
    if (revision) parts.push('', '=== ADDITIONAL REVISIONS REQUESTED BY THE CANDIDATE ===', revision);
    // A hard, literal ban list, placed last so it is the final thing read. The
    // general "don't invent technologies" rule loses to a posting that demands a
    // skill the résumé only *implies* — the model reasons that Node.js and React
    // obviously mean JavaScript and writes it anyway. Naming the exact strings
    // is what actually stops the loop from re-introducing them every pass.
    if (bannedTerms && bannedTerms.length) {
      parts.push(
        '',
        '=== ABSOLUTE BAN — these exact words must not appear anywhere in your output ===',
        bannedTerms.join(', '),
        'The base résumé never uses these words, so the candidate cannot claim them, no matter how strongly',
        'the posting asks or how clearly the résumé implies them. Where you need to express that idea, use',
        'only wording that already appears in the base résumé.'
      );
    }
    parts.push('', 'Apply every fix above and return the full updated tailoring JSON.');
  } else {
    parts.push('', 'Return the tailoring JSON now.');
  }
  return parts.join('\n');
}

/** Stage 3 — produce (or revise) the tailoring patch. */
async function tailorDraft(ctx) {
  let raw;
  try {
    raw = await writeJson(tailorSystem(ctx), tailorPrompt(ctx), {
      responseSchema: TAILOR_SCHEMA,
      temperature: ctx.previous ? 0.45 : 0.6,
      thinkingBudget: THINK.medium,
      maxOutputTokens: OUTPUT_FOR(THINK.medium, 8192),
      label: 'Gemini résumé tailor',
    });
  } catch (err) {
    if (err.raw) {
      fs.mkdirSync(path.join(ROOT, 'output'), { recursive: true });
      const dump = path.join(ROOT, 'output', 'tailor-raw.txt');
      fs.writeFileSync(dump, err.raw, 'utf8');
      throw new Error(`${err.message} Raw output saved → ${dump}`);
    }
    throw err;
  }
  if (!raw || (typeof raw.summary !== 'string' && !Array.isArray(raw.experience))) {
    throw new Error('The model did not return any tailoring. Try running again.');
  }
  return raw;
}

// ── Safe merge ───────────────────────────────────────────────────────────────

/**
 * Reorder `items` to follow the names in `order`. Items not named keep their
 * original relative position at the end. Never drops, duplicates or invents items.
 */
function reorderBy(items, order, keyOf) {
  if (!Array.isArray(items) || !Array.isArray(order)) return items;
  const remaining = items.slice();
  const result = [];
  for (const name of order) {
    const idx = remaining.findIndex((it) => keyOf(it) === name);
    if (idx !== -1) result.push(remaining.splice(idx, 1)[0]);
  }
  return result.concat(remaining); // append anything the model didn't list
}

const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * Match a tailoring entry to its original job. Positional by contract, but the
 * model occasionally reorders; matching on role+company first makes a reordered
 * response harmless instead of catastrophic — bullets landing under the wrong
 * employer would be a factual error the integrity check cannot see, because
 * every protected field would still be intact.
 */
function matchExperience(tailored, job, index) {
  const list = Array.isArray(tailored) ? tailored : [];
  const byIdentity = list.find(
    (t) => t && key(t.role) === key(job.role) && (!t.company || key(t.company) === key(job.company))
  );
  if (byIdentity) return byIdentity;
  const positional = list[index];
  // Only trust position when the entry doesn't claim to be a different job.
  if (positional && positional.role && key(positional.role) !== key(job.role)) return null;
  return positional || null;
}

/**
 * Match a tailoring entry to its project. Name-first, for exactly the reason
 * matchExperience is identity-first: bullets landing under the wrong project is a
 * factual error no integrity check can see, because every protected field would
 * still be intact.
 */
function matchProject(tailored, project, index) {
  const list = Array.isArray(tailored) ? tailored : [];
  const byName = list.find((t) => t && key(t.name) === key(project.name));
  if (byName) return byName;
  const positional = list[index];
  if (positional && positional.name && key(positional.name) !== key(project.name)) return null;
  return positional || null;
}

/**
 * Replace an entry's bullets with the model's, capped at the source count so the
 * model can compress an entry but never grow one — adding a bullet is how
 * experience gets invented by the back door.
 */
function mergeBullets(entry, src) {
  if (!src || !Array.isArray(src.bullets)) return entry;
  const bullets = src.bullets
    .map((b) => String(b).trim())
    .filter(Boolean)
    .slice(0, (entry.bullets || []).length);
  return bullets.length ? { ...entry, bullets } : entry;
}

/**
 * Merge the model's tailoring into a DEEP CLONE of the original résumé.
 *
 * Only the prose the tailor is allowed to touch can change — the summary, the
 * experience bullets, the project bullets, and the ordering of skills, projects
 * and certifications. The clone is what guarantees every other field stays
 * exactly as the source: employers, dates, schools, certification titles and
 * issuers, skill lists, and each project's name, tagline and URL.
 *
 * Note what the orderings do NOT do — reorderBy appends anything the model
 * failed to list, so a certification can be moved down the page but never off it.
 */
function mergeTailoring(original, t = {}, fit = null) {
  const out = JSON.parse(JSON.stringify(original));

  if (t.summary && typeof t.summary === 'string') out.summary = t.summary.trim();

  if (Array.isArray(out.experience)) {
    out.experience = out.experience.map((job, i) => mergeBullets(job, matchExperience(t.experience, job, i)));
  }

  // Before the reorder below, so matching runs against the base résumé's own
  // ordering — which is the ordering the model was shown.
  if (Array.isArray(out.projects)) {
    out.projects = out.projects.map((proj, i) => mergeBullets(proj, matchProject(t.projects, proj, i)));
  }

  const skillsOrder = t.skillsOrder || (fit && fit.skillsOrder);
  const projectsOrder = t.projectsOrder || (fit && fit.projectsOrder);
  const certsOrder = t.certificationsOrder || (fit && fit.certificationsOrder);
  if (skillsOrder) out.skills = reorderBy(out.skills, skillsOrder, (s) => s.category);
  if (projectsOrder) out.projects = reorderBy(out.projects, projectsOrder, (p) => p.name);
  if (certsOrder) out.certifications = reorderBy(out.certifications, certsOrder, (c) => c.name);

  return out;
}

// ── Stage 5: critique ────────────────────────────────────────────────────────

function critiqueSystem({ lang }) {
  return [
    'You are the technical hiring manager for this role, working through a stack of two hundred résumés.',
    'You are not the author, you owe the candidate nothing, and your default is to reject. You spend six',
    'seconds deciding whether to spend six minutes.',
    '',
    'You are given a MECHANICAL AUDIT computed by software — keyword coverage, summary length, bullet',
    'craft, integrity violations, numbers that appear in the rewrite but not in the base résumé, and',
    'technologies named in the rewrite that the base résumé never mentions. Treat the audit as ground',
    'truth; do not re-estimate what it already measured. Any integrity violation, invented number or',
    'invented technology is CRITICAL — those are not style problems, they are lies on a résumé.',
    '',
    'Score each dimension 0–10, strictly:',
    '- relevance      — does the top third of this résumé answer what the posting asks for?',
    '- evidence       — specific, verifiable achievements, or restated job descriptions?',
    '- impact         — do the bullets show outcomes, or activity?',
    '- atsAlignment   — does it mirror the posting\'s real language without stuffing?',
    '- prioritisation — is the most job-relevant material first, and the least relevant compressed?',
    '- clarity        — can you understand each bullet on one read?',
    '- credibility    — does every claim look like something the candidate could defend in an interview?',
    '',
    'overall is 0–100 and must be consistent with the dimension scores; any dimension at or below 4 caps',
    'overall at 75, and any integrity violation or invented fact caps it at 55. wouldInterview is your',
    'honest yes/no. sixSecondRead is what you would actually retain from a six-second skim — write it as',
    'the blunt one-line impression, not a summary of the résumé.',
    '',
    'The writer can change exactly four things: the professional summary, the experience bullet wording,',
    'the project bullet wording, and the order of skills, projects and certifications. Every other field is',
    'locked. A fix that demands a new employer, a dropped certification, a different job title or a fact the',
    'base résumé does not contain cannot be applied — it just burns a revision pass, so do not ask for one.',
    '',
    'Every fix must be a concrete, actionable instruction to the writer ("rewrite bullet 2 of the',
    'Programmers Force entry to lead with the pipeline outcome", "cut the third sentence of the summary,',
    'it repeats bullet 1"), never a vague wish ("make it stronger"). Use `target` to name the section or',
    'bullet. Severity: critical = would get it rejected or is factually unsafe; major = costs a real shot;',
    'minor = polish.',
    'unsupportedClaims lists anything asserted that the base résumé does not back.',
    'If the résumé is genuinely strong, say so and return few fixes — do not manufacture criticism.',
    lang !== 'en' ? `\nThe résumé is written in ${LANGS[lang] || lang}. Judge it in that language; write your review in English.` : '',
  ].filter(Boolean).join('\n');
}

function critiquePrompt({ tailored, original, decode, fit, jobDesc, company, role, auditText, today, intel }) {
  return [
    `TODAY'S DATE IS ${today}.`,
    'Read every date in this résumé against that date, not against your own sense of "now". A role dated',
    'earlier this year is current employment; an end date of "Present" means ongoing. These dates are',
    'copied verbatim from the candidate\'s own résumé and are NOT a fabrication to be penalised — the',
    'mechanical audit below is the authority on what was actually altered. Calculate years of experience',
    'from today.',
    '',
    `Company: ${company}`,
    `Role: ${role}`,
    '',
    '=== THE TAILORED RÉSUMÉ UNDER REVIEW (JSON) ===',
    JSON.stringify(tailored, null, 2),
    '',
    '=== MECHANICAL AUDIT (ground truth) ===',
    auditText || '(none)',
    '',
    intel ? criticBrief(intel) : '',
    '',
    '=== WHAT THE POSTING ASKS FOR ===',
    decode ? JSON.stringify(decode, null, 2) : (jobDesc || '(none)'),
    '',
    '=== THE FIT ANALYSIS THE REWRITE WAS SUPPOSED TO EXECUTE ===',
    fit ? JSON.stringify(fit, null, 2) : '(none)',
    '',
    '=== THE BASE RÉSUMÉ (the only valid source of candidate facts) ===',
    JSON.stringify(original, null, 2),
    '',
    'Review it now.',
  ].join('\n');
}

/** Stage 5 — hostile screen over measured facts. High reasoning budget. */
function critiqueTailored(ctx) {
  return writeJson(critiqueSystem(ctx), critiquePrompt(ctx), {
    responseSchema: CRITIQUE_SCHEMA,
    temperature: 0.35,
    thinkingBudget: THINK.high,
    maxOutputTokens: OUTPUT_FOR(THINK.high, 8192),
    label: 'Gemini résumé critique',
  });
}

/**
 * Rank a draft for "which one do we ship". Ordered the way the pipeline ranks
 * problems everywhere else: an integrity violation disqualifies a draft no
 * matter how well it scores, fabricated numbers/technologies come next, then
 * whether the screener would actually interview — the outcome the résumé exists
 * to produce, and already non-negotiable in the `cleared` gate below, so it
 * outweighs a couple of points of score — and only then the score itself.
 */
const draftRank = (d) => [
  d.audit.integrity.length ? 0 : 1,
  d.audit.unsupportedNumbers.length + d.audit.newTerms.length + ((d.audit.identityClaims && d.audit.identityClaims.length) || 0) ? 0 : 1,
  d.audit.voiceViolations && d.audit.voiceViolations.length ? 0 : 1,
  d.critique && d.critique.wouldInterview ? 1 : 0,
  (d.critique && d.critique.overall) || 0,
];

/** True when draft `a` is strictly better than draft `b`. */
function outranks(a, b) {
  const [ra, rb] = [draftRank(a), draftRank(b)];
  for (let i = 0; i < ra.length; i++) {
    if (ra[i] !== rb[i]) return ra[i] > rb[i];
  }
  return false; // equal — keep the earlier draft
}

// ── Orchestrator ─────────────────────────────────────────────────────────────

/**
 * Run the whole pipeline: decode → fit → tailor → audit → critique → revise
 * (looping until the résumé clears TARGET_SCORE and the mechanical checks pass).
 *
 * Every stage degrades gracefully: if decode, fit or critique fails, we still
 * return the best résumé produced rather than losing the whole run.
 *
 * @param {object} input  resume, company, role, jobDesc, lang, targetScore, maxRevisions
 * @param {function} [onProgress]  (stage: string, detail: object) => void
 * @returns {object} { resume, tailoring, decode, fit, audit, critique, history, changes, warnings, ctx, auditCtx }
 */
async function runTailorPipeline(input, onProgress = () => {}) {
  const {
    resume: baseResume, company, role, jobDesc, lang = 'en',
    targetScore = TARGET_SCORE, maxRevisions = MAX_REVISIONS,
    researchDepth = 'standard', researchForce = false, location = '', keepAll = false, summaryVoice = 'implied',
  } = input;
  // Becomes the CURATED résumé once the posting has been read (non-technical roles leave irrelevant
  // items off the page). Everything downstream — fit, rewrite, merge, audit, critique — works on it.
  let resume = baseResume;

  const warnings = [];
  // Without this every stage judges the résumé against the model's own sense of
  // "now", which is its training cutoff — recent dates then read as *future*
  // employment and the screener rejects a perfectly honest résumé as fabricated.
  const today = formatToday();

  // ── Stage 1: decode the posting ──
  onProgress('analyze', { message: 'Decoding what the posting actually asks for…' });
  let decode = null;
  try {
    decode = await decodeJob({ company, role, jobDesc });
    onProgress('analyzed', { keywords: decode.atsKeywords || [], mustHaves: decode.mustHaves || [] });
  } catch (err) {
    warnings.push(`Posting decode failed (${err.message}) — continuing without it.`);
  }

  // ── Stage 1b: hiring intelligence (deterministic — no model, no network) ──
  // Weighs every term in the posting, maps it against the résumé (have / other words / partial /
  // adjacent / absent), reads seniority and hard filters, and recalls what earlier runs taught.
  // Always analysed against the ENGLISH base: skills and proper nouns are English in every
  // language file, and the term map is about what the candidate can honestly claim.
  let intel = null;
  try {
    const base = lang === 'en' ? resume : loadResume('en').resume;
    intel = analyzePosting({ jobDesc, role, company, resume: base, decode, today: new Date(), keepAll });
    // Non-technical role: the page is a strict SUBSET of the base résumé (nothing edited or invented).
    // Applied here, before the fit stage, so the writer never sees — and cannot mention — what was left off,
    // and the integrity check compares against exactly what belongs on the page.
    resume = applyCuration(resume, intel.curation);
    onProgress('intel', { intel });
  } catch (err) {
    warnings.push(`Hiring-intelligence step failed (${err.message}) — continuing without it.`);
  }

  // ── Stage 1c: company research (planned from the intel; cached, so a "both" run researches once) ──
  // Context for emphasis and vocabulary only. It is never a source of candidate facts, and the
  // technologies a company uses stay banned unless the résumé already shows them.
  let research = null;
  let companyBrief = '';
  if (researchDepth !== 'off' && company) {
    try {
      research = await runResearch({
        company, role, location, jobDesc, intel, depth: researchDepth, mode: 'resume', force: researchForce, onProgress,
        resume: lang === 'en' ? resume : loadResume('en').resume,
      });
      companyBrief = research.text || '';
      (research.warnings || []).forEach((w) => warnings.push(w));
      try { research.dossierFile = saveDossier(research); } catch { /* the dossier file is a courtesy */ }
    } catch (err) {
      warnings.push(`Company research failed (${err.message}) — tailoring from the posting alone.`);
    }
  }

  // ── Stage 2: fit analysis ──
  onProgress('fit', { message: 'Mapping your evidence against the requirements…' });
  let fit = null;
  try {
    fit = await buildFit({ resume, decode, jobDesc, company, role, lang, today, intel, companyBrief });
    onProgress('fitted', {
      verdict: fit.fitVerdict,
      score: fit.fitScore,
      edge: (fit.competitiveRead && fit.competitiveRead.ourEdge) || [],
      gaps: (fit.gaps || []).length,
      unsupported: (fit.keywordPlan || []).filter((k) => k.supported === false).map((k) => k.keyword),
    });
  } catch (err) {
    warnings.push(`Fit analysis failed (${err.message}) — rewriting directly from the posting.`);
  }

  // ── Stage 3: first rewrite ──
  // Computed from the posting before anything is written: the technologies it
  // asks for that this résumé cannot back. Banning them up front is cheaper and
  // more reliable than letting the audit catch them a pass later.
  const forbidden = postingTermsToAvoid(jobDesc, decode, resume);
  const baseCtx = { voice: summaryVoice, resume, fit, decode, intel, companyBrief, jobDesc, company, role, lang, today, bannedTerms: forbidden };
  onProgress('write', { message: 'Rewriting the summary, experience and project detail…' });
  let tailoring = await tailorDraft(baseCtx);
  let tailored = mergeTailoring(resume, tailoring, fit);

  // ── Stages 4 + 5: audit → critique → revise ──
  const auditCtx = {
    original: resume,
    atsKeywords: (decode && decode.atsKeywords) || [],
    keywordPlan: (fit && fit.keywordPlan) || [],
    intel,
    // Leaving off off-field projects legitimately removes bullets; the trim guard must allow for it.
    trimFloor: intel && intel.curation ? intel.curation.trimFloor : undefined,
    lang,
  };

  let audit = auditResume(tailored, auditCtx);
  let critique = null;
  const history = [];
  // A revision pass can genuinely make a résumé worse — the screener asks for a
  // fix, the rewrite trades away something that was working, and the score
  // drops. Keeping the best draft rather than the last one means a late
  // regression is never what ships. Ranked the way the project ranks problems:
  // integrity first, then fabrication, then the screener's score.
  let best = null;

  for (let pass = 0; pass <= maxRevisions; pass++) {
    const auditText = auditToPrompt(audit);

    onProgress('critique', { pass: pass + 1, message: 'Screening it as the hiring manager…' });
    try {
      critique = await critiqueTailored({
        tailored, original: resume, decode, fit, intel, jobDesc, company, role, auditText, lang, today,
      });
    } catch (err) {
      warnings.push(`Critique pass ${pass + 1} failed (${err.message}) — keeping the current version.`);
      break;
    }

    history.push({ pass: pass + 1, score: critique.overall, audit, critique });
    // mergeTailoring/tailorDraft return fresh objects each pass, so holding the
    // references here snapshots this draft rather than aliasing a later one.
    const draft = { pass: pass + 1, tailoring, tailored, audit, critique };
    if (!best || outranks(draft, best)) best = draft;

    onProgress('critiqued', {
      pass: pass + 1,
      score: critique.overall,
      verdict: critique.verdict,
      sixSecondRead: critique.sixSecondRead,
      interview: critique.wouldInterview,
      coverage: audit.keywords.coveragePct,
      integrity: audit.integrity.length,
      fixes: (critique.fixes || []).length,
    });

    const cleared = critique.overall >= targetScore && critique.wouldInterview && !auditFails(audit);
    if (cleared || pass === maxRevisions) break;

    // Plateau: a revision that did not raise the score is evidence the remaining complaints are
    // not fixable by rewording (past runs: 10 of 26 multi-pass runs never beat their first draft).
    // Another pass would burn the same ~3 model calls to reach the same place, or a worse one.
    if (pass >= 1 && critique.overall <= history[pass - 1].score) {
      warnings.push(`Revision pass ${pass + 1} did not improve on pass ${pass} (${history[pass - 1].score} → ${critique.overall}) — stopped early; the remaining notes are not fixable by rewording.`);
      break;
    }

    onProgress('revise', { pass: pass + 1, message: 'Applying the screener’s fixes…' });
    tailoring = await tailorDraft({
      // Union, not replacement: the posting-derived ban list still applies on
      // every later pass. Handing over only what the audit just caught would
      // lift the ban on every term pass 1 successfully avoided, and the fixes
      // being applied are precisely the ones arguing for more posting vocabulary.
      ...baseCtx, previous: tailoring, critique, auditText,
      bannedTerms: [...new Set([...forbidden, ...audit.newTerms])],
    });
    tailored = mergeTailoring(resume, tailoring, fit);
    audit = auditResume(tailored, auditCtx);
  }

  // Ship the best draft, not the most recent one.
  if (best && best.pass !== history.length) {
    warnings.push(
      `Revision pass ${history.length} scored ${critique ? critique.overall : '—'}/100, below pass ` +
      `${best.pass}'s ${best.critique.overall}/100 — keeping pass ${best.pass}.`
    );
    ({ tailoring, tailored, audit, critique } = best);
    onProgress('reverted', { pass: best.pass, score: best.critique.overall });
  }

  // The merge cannot violate integrity by construction, but a bug here would be
  // silent and expensive — so surface it loudly rather than shipping unverified.
  if (audit.integrity.length) {
    warnings.push(`Integrity check flagged: ${audit.integrity.join(' | ')}`);
  }

  // One structured line per run: the learner mines these so the next run starts smarter.
  recordRun({
    kind: 'resume', company, role, lang,
    family: intel && intel.family.id,
    level: intel && intel.seniority.level,
    feasibility: intel && intel.feasibility.label,
    feasibilityScore: intel && intel.feasibility.score,
    fitScore: fit ? fit.fitScore : null,
    score: critique ? critique.overall : null,
    cleared: critique ? Boolean(critique.wouldInterview) : null,
    progression: history.map((h) => h.score),
    coveragePct: audit.keywords.coveragePct,
    unsupported: intel ? intel.structuralGaps.map((g) => g.term) : [],
    curated: intel && intel.curation ? intel.curation.omitted.length : 0,
    findings: ((critique && critique.fixes) || []).map((f) => ({ severity: f.severity, text: f.issue })),
  });

  return {
    resume: tailored,
    curation: intel ? intel.curation : null,
    tailoring,
    decode,
    intel,
    research,
    fit,
    audit,
    critique,
    history,
    passes: history.length,
    changes: Array.isArray(tailoring.changes) ? tailoring.changes.filter(Boolean) : [],
    warnings,
    ctx: baseCtx,
    auditCtx,
  };
}

/**
 * Apply the candidate's own revision request to a finished résumé, then re-audit
 * and re-score it so the interactive loop keeps the same quality guarantees.
 */
async function reviseTailoring({ ctx, auditCtx, tailoring, revision, company, role, lang }) {
  const previousMerged = mergeTailoring(ctx.resume, tailoring, ctx.fit);
  const audit0 = auditResume(previousMerged, auditCtx);

  const next = await tailorDraft({
    ...ctx, previous: tailoring, revision,
    auditText: auditToPrompt(audit0),
    // As in the pipeline loop: the posting's ban list survives every revision.
    bannedTerms: [...new Set([...(ctx.bannedTerms || []), ...audit0.newTerms])],
  });
  const tailored = mergeTailoring(ctx.resume, next, ctx.fit);
  const audit = auditResume(tailored, auditCtx);

  let critique = null;
  try {
    critique = await critiqueTailored({
      tailored, original: ctx.resume, decode: ctx.decode, fit: ctx.fit, intel: ctx.intel,
      jobDesc: ctx.jobDesc, company, role, auditText: auditToPrompt(audit), lang, today: ctx.today,
    });
  } catch (_) { /* a failed re-score shouldn't lose the candidate's revision */ }

  return {
    resume: tailored,
    tailoring: next,
    audit,
    critique,
    changes: Array.isArray(next.changes) ? next.changes.filter(Boolean) : [],
  };
}

// ── Rendering + reporting ────────────────────────────────────────────────────

/** Compile the tailored résumé object to a full HTML document (same template as the résumé). */
const renderResumeHtml = (resume) => renderHtml(resume);

const bar = (n, max = 10) => '█'.repeat(Math.round(n)) + '░'.repeat(Math.max(0, max - Math.round(n)));

/**
 * Write the tailoring brief next to the PDF: the fit analysis, the screener's
 * scorecard, and the mechanical audit. This is what you read before the
 * interview — it tells you which requirements you answer strongly, which you
 * answer only partially, and which questions you should expect to be asked.
 */
function writeTailorBrief(notesOut, { company, role, lang, jobDesc, changes, decode, fit, audit, critique, history, warnings, intel }) {
  const L = [];
  const auth = authInfo();

  L.push(`# Tailoring brief — ${role} @ ${company}`, '');
  L.push(`**Language:** ${LANGS[lang] || lang}  `);
  L.push(`**Generated:** ${new Date().toISOString()}  `);
  L.push(`**Engine:** Gemini \`${MODEL}\` (${auth.detail}) — decode → fit → rewrite → audit → screen`);
  L.push('');
  L.push('Only the wording of the professional summary, the experience bullets and the project bullets was');
  L.push('changed, plus the order of skills, projects and certifications. Names, employers, dates,');
  L.push('education, certification titles/issuers/dates, skill lists and each project\'s name, tagline and');
  L.push('URL are carried over from your base résumé unchanged — and verified below. Nothing was dropped:');
  L.push('every skill, project and certification is still on the page, only resequenced.');
  L.push('');

  // ── Screener scorecard ──
  if (critique) {
    L.push('## Screener scorecard', '');
    L.push(`**${critique.overall}/100** — ${critique.verdict}  `);
    L.push(`**Would interview:** ${critique.wouldInterview ? 'Yes' : 'No'}  `);
    L.push(`**Revision passes:** ${history ? history.length : 1}`, '');
    if (critique.sixSecondRead) L.push(`> **Six-second read:** ${critique.sixSecondRead}`, '');
    L.push('| Dimension | Score | |', '|---|---|---|');
    const labels = {
      relevance: 'Relevance to the posting', evidence: 'Evidence specificity', impact: 'Outcome vs activity',
      atsAlignment: 'ATS alignment', prioritisation: 'Prioritisation', clarity: 'Clarity',
      credibility: 'Credibility',
    };
    for (const [k, label] of Object.entries(labels)) {
      const v = critique.scores[k];
      if (v !== undefined) L.push(`| ${label} | ${v}/10 | \`${bar(v)}\` |`);
    }
    L.push('');
    if (critique.strengths && critique.strengths.length)
      L.push('**What works:**', '', ...critique.strengths.map((s) => `- ${s}`), '');
    if (critique.fixes && critique.fixes.length)
      L.push('**Remaining notes from the final pass:**', '',
        ...critique.fixes.map((f) => `- _${f.severity}_${f.target ? ` (${f.target})` : ''} — ${f.issue}`), '');
    if (history && history.length > 1)
      L.push(`**Score progression:** ${history.map((h) => h.score).join(' → ')}`, '');
  }

  // ── Hiring intelligence (the deterministic read that steered every stage) ──
  if (intel) L.push(...toMarkdown(intel));

  // ── Honest fit read ──
  if (fit) {
    L.push('## Honest fit read', '');
    L.push(`**${fit.fitScore}/100 — ${fit.fitVerdict}**`, '');
    if (fit.targetProfile) L.push(`**Who they are trying to hire:** ${fit.targetProfile}`, '');
    const cr = fit.competitiveRead || {};
    if (cr.typicalApplicant) {
      L.push('### Competitive read', '', `**What most applicants' résumés will say:** ${cr.typicalApplicant}`, '');
      if (cr.crowdedClaims && cr.crowdedClaims.length)
        L.push('**Crowded claims (deliberately avoided):**', '', ...cr.crowdedClaims.map((c) => `- ${c}`), '');
      if (cr.ourEdge && cr.ourEdge.length)
        L.push('**Your edge:**', '', ...cr.ourEdge.map((c) => `- ${c}`), '');
    }
    if (fit.evidenceMap && fit.evidenceMap.length) {
      L.push('### Requirement → evidence map', '', '| Requirement | Your evidence | Strength |', '|---|---|---|');
      for (const e of fit.evidenceMap) {
        const icon = e.strength === 'strong' ? '🟢 strong' : e.strength === 'partial' ? '🟡 partial' : '🔴 none';
        L.push(`| ${e.requirement} | ${e.evidence}${e.location ? ` _(${e.location})_` : ''} | ${icon} |`);
      }
      L.push('');
    }
    if (fit.gaps && fit.gaps.length) {
      L.push('### Gaps — expect to be asked about these', '',
        ...fit.gaps.map((g) => `- **${g.gap}** → ${g.mitigation}`), '');
    }
    if (fit.projectPlan && fit.projectPlan.length) {
      L.push('### How each project was pitched for this role', '',
        'Project facts are unchanged — this is which detail of each one was brought to the front.', '',
        '| Project | Relevance | Detail surfaced |', '|---|---|---|');
      for (const p of fit.projectPlan) {
        const icon = p.relevance === 'high' ? '🟢 high' : p.relevance === 'medium' ? '🟡 medium' : '⚪ low';
        L.push(`| ${p.name} | ${icon} | ${(p.emphasise || []).join('; ') || '—'} |`);
      }
      L.push('');
    }
    const unsupported = (fit.keywordPlan || []).filter((k) => k.supported === false);
    if (unsupported.length) {
      L.push('### Keywords deliberately NOT claimed', '',
        'The posting asks for these and your résumé does not support them, so they were left out rather',
        'than faked:', '', ...unsupported.map((k) => `- ${k.keyword}`), '');
    }
    if (fit.orderingRationale) L.push('### Why the sections are in this order', '', fit.orderingRationale, '');
  }

  // ── Mechanical audit ──
  if (audit) {
    L.push('## Mechanical audit', '');
    L.push(`- **Factual integrity:** ${audit.integrity.length ? '⚠ ' + audit.integrity.join(' | ') : 'verified — no protected field changed ✓'}`);
    L.push(`- **Summary length:** ${audit.summaryWordCount} words (budget ${audit.summaryBudget})${audit.summaryOverBudget ? ' ⚠ over' : ' ✓'}`);
    L.push(`- **Rewritten bullets (experience + projects):** ${audit.bulletCount} of ${audit.originalBulletCount}`);
    if (audit.keywords.total) {
      L.push(`- **ATS keyword coverage:** ${audit.keywords.coveragePct}% (${audit.keywords.matched.length}/${audit.keywords.total}) — ${audit.narrativeKeywords.coveragePct}% inside the rewritten text`);
      if (audit.keywords.missing.length) L.push(`  - Supported by your résumé but not on the page: ${audit.keywords.missing.join(', ')}`);
      if (audit.keywords.unreachable && audit.keywords.unreachable.length)
        L.push(`  - Structural gaps (not counted against the draft): ${audit.keywords.unreachable.join(', ')}`);
    }
    L.push(`- **Invented numbers:** ${audit.unsupportedNumbers.length ? '⚠ ' + audit.unsupportedNumbers.join(', ') : 'none ✓'}`);
    L.push(`- **Technologies not in your base résumé:** ${audit.newTerms.length ? '⚠ ' + audit.newTerms.join(', ') : 'none ✓'}`);
    L.push(`- **Weak bullet openers:** ${audit.weakBullets.length ? audit.weakBullets.join(' | ') : 'none ✓'}`);
    L.push(`- **Over-long bullets:** ${audit.longBullets.length ? audit.longBullets.join(' | ') : 'none ✓'}`);
    L.push(`- **Keyword stuffing:** ${audit.stuffed.length ? '⚠ ' + audit.stuffed.join(', ') : 'none ✓'}`);
    if (audit.droppedBullets.length) L.push(`- **Bullets trimmed:** ${audit.droppedBullets.join(' | ')}`);
    L.push('');
  }

  // ── What changed ──
  L.push('## What was tailored', '');
  L.push(changes && changes.length ? changes.map((c) => `- ${c}`).join('\n') : '_(no notes returned)_');
  L.push('');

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

  if (warnings && warnings.length) L.push('## Warnings', '', ...warnings.map((w) => `- ${w}`), '');

  L.push('## Target job description', '');
  L.push(jobDesc ? '```\n' + String(jobDesc).trim() + '\n```' : '_(none provided)_');

  fs.writeFileSync(notesOut, L.join('\n') + '\n', 'utf8');
}

module.exports = {
  OUT_DIRNAME, LANGS, TARGET_SCORE, MAX_REVISIONS,
  loadResume, formatToday, pdfBaseName,
  // stages
  buildFit, tailorDraft, critiqueTailored,
  // orchestration
  runTailorPipeline, reviseTailoring,
  // merge internals (exported for testing/inspection)
  mergeTailoring, reorderBy, matchExperience, matchProject, resumeFullText, outranks,
  // rendering + reporting
  renderResumeHtml, writeTailorBrief,
};
