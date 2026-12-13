/**
 * company-research.js – deep, planned, verified research on the company you are applying to.
 *
 * The old research stage was one static prompt sent to every company alike. A startup, a
 * consultancy, a staffing intermediary and a bank need different questions, and the answer
 * that matters most to THIS candidate (is a Lahore-based junior even hireable here? is the
 * "3+ years" boilerplate or real?) is not on anyone's generic checklist. So the work is
 * split the way a research team would split it:
 *
 *   1 PROFILE      deterministic: what kind of organisation is this, is its identity even known,
 *                  what distinctive phrases in the posting could identify it            [no model]
 *   2 PLAN         a research director designs 5–8 investigation TRACKS for this company, this
 *                  role and this candidate's hard filters and gaps — each with concrete search
 *                  queries, what to extract and what red flags to hunt       [model, medium think]
 *   3 INVESTIGATE  every track runs as its own Google-Search-grounded call (Vertex AI), under an
 *                  advanced evidence-rules instruction composed for that track   [grounded, parallel]
 *   4 TRIAGE       (deep only) which critical questions are still unanswered → a follow-up round
 *   5 SYNTHESISE   findings → a dossier: facts with sources + confidence, hiring reality, answers
 *                  to the posting's hard filters, risks, interview prep, and application angles
 *                                                                          [model, high think]
 *   6 VERIFY       deterministic: every figure, quote and cited source in the dossier is checked
 *                  against what the searches actually returned; unverifiable ones are marked or
 *                  dropped, never silently trusted                                      [no model]
 *
 * Depths: quick = one grounded call (profile-aware prompt); standard = plan + 5 tracks + synthesis;
 * deep = plan + 8 tracks + triage/follow-up + synthesis. Results are cached per company+role for a
 * week so the résumé and the cover letter of one application share a single investigation.
 *
 * Everything the downstream pipelines consume goes through dossierToBrief(), the only place
 * where unverified material is filtered out of what the writers see.
 */

const fs = require('fs');
const path = require('path');
const { research, writeJson, THINK, OUTPUT_FOR } = require('./gemini');
const { normalize, numbersIn } = require('./text-metrics');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIRNAME = 'company research';
const OUT_DIR = path.join(ROOT, OUT_DIRNAME);
const CACHE_DIR = path.join(OUT_DIR, '.cache');
const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;

const DEPTHS = {
  quick: { tracks: 0, followUps: 0 },
  standard: { tracks: 5, followUps: 0 },
  deep: { tracks: 8, followUps: 3 },
};
const CONCURRENCY = 3;

const todayStr = () => new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
const slug = (s) => String(s || '').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60);

// ── 1. PROFILE (deterministic) ───────────────────────────────────────────────

const ORG_SIGNALS = [
  ['staffing', /(our client|on behalf of|recruit(ing|ment) (agency|firm|partner)|staffing|talent (partner|acquisition firm)|confidential (client|company|employer)|headhunt)/i],
  ['consultancy', /(consultanc|consulting firm|digital agency|software house|services company|outsourc|nearshor|offshor|our clients|client projects|bench)/i],
  ['startup', /(seed|series [a-d]\b|pre-seed|early[- ]stage|startup|start-up|founding (engineer|team)|well[- ]funded|y combinator|\byc\b|stealth)/i],
  ['public-sector', /(government|ministry|public sector|municipal|nonprofit|non-profit|\bngo\b|university|institute|foundation)/i],
  ['enterprise', /(fortune \d+|global leader|multinational|publicly traded|nyse|nasdaq|\b\d{2,3},\d{3}\+? (employees|people|colleagues)|worldwide offices|business unit|division)/i],
];

function profileCompany({ company, role, jobDesc = '', location = '', intel = null }) {
  const text = `${company}\n${jobDesc}`;
  const unknownName = !company || /^(not[- ]known|unknown|confidential|n\/?a|stealth|-+|tbd)$/i.test(String(company).trim());
  let orgType = 'unknown';
  for (const [type, re] of ORG_SIGNALS) if (re.test(text)) { orgType = type; break; }
  if (orgType === 'unknown' && !unknownName) orgType = 'company';
  const intermediary = orgType === 'staffing' || unknownName;

  // Distinctive sentences: quoting them in a search often finds the original listing or the real employer.
  const sentences = String(jobDesc).split(/(?<=[.!?])\s+|\n+/).map((s) => s.replace(/^[-•*\s]+/, '').trim())
    .filter((s) => s.length >= 50 && s.length <= 160 && !/(equal opportunity|benefits|apply now|salary|401k)/i.test(s));
  const phrases = sentences.sort((a, b) => b.length - a.length).slice(0, 2);

  const domainHints = intel
    ? intel.terms.filter((t) => t.tier === 'A').slice(0, 4).map((t) => t.surface)
    : [];

  return {
    company: unknownName ? '' : company,
    role, location,
    orgType,
    identityKnown: !intermediary,
    intermediary,
    distinctivePhrases: phrases,
    domainHints,
  };
}

// ── 2. PLAN ──────────────────────────────────────────────────────────────────

const str = { type: 'string' };
const strs = { type: 'array', items: str };

const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    companyHypothesis: str,
    orgType: str,
    disambiguation: str,
    researchGoal: str,
    assumptions: strs,
    tracks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: str, title: str, objective: str, whyItMatters: str,
          queries: strs, extract: strs, redFlags: strs,
          priority: { type: 'integer' },
        },
        required: ['id', 'title', 'objective', 'queries', 'extract'],
      },
    },
  },
  required: ['companyHypothesis', 'tracks'],
};

/** What a research director needs to know about the candidate — facts, not a résumé dump. */
function candidateSituation(resume, intel) {
  const p = (resume && resume.personal) || {};
  const lines = [
    `Based in ${p.location || 'unknown'}; availability: ${p.availability || 'not stated'}.`,
  ];
  const edu = ((resume && resume.education) || []).slice(0, 1).map((e) => `${e.degree}, ${e.institution}${e.detail ? ` (${e.detail})` : ''}`);
  if (edu.length) lines.push(`Education: ${edu[0]}.`);
  if (intel) {
    lines.push(`Professional experience on the résumé: ${intel.seniority.candidateYears} year(s). Posting level: ${intel.seniority.level} (asks ~${intel.seniority.requiredYears} y).`);
    lines.push(`Role family: ${intel.family.label}. Deterministic feasibility: ${intel.feasibility.label} (${intel.feasibility.score}/100).`);
    if (intel.knockouts.length) lines.push('Hard filters in the posting: ' + intel.knockouts.map((k) => `${k.type} [${k.risk}] — "${k.evidence}"`).join(' | '));
    if (intel.structuralGaps.length) lines.push('Requirements the candidate cannot show: ' + intel.structuralGaps.map((g) => g.term).join(', '));
    const strengths = intel.terms.filter((t) => t.reach === 'ready' && t.tier !== 'C').slice(0, 8).map((t) => t.surface);
    if (strengths.length) lines.push('Supported strengths relevant to the posting: ' + strengths.join(', '));
  }
  return lines.join('\n');
}

function planSystem({ trackCount }) {
  return [
    'You are a research director at an executive-search firm. You do not do the research — you DESIGN it, so',
    'that a team of analysts running web searches in parallel returns exactly what a job applicant needs in',
    'order to decide whether to apply, how to position themselves, and what to say. A generic checklist is a',
    'failure: the plan must be specific to THIS organisation, THIS role and THIS candidate.',
    '',
    `Design exactly ${trackCount} investigation tracks. Think before choosing:`,
    '',
    'MANDATORY COVERAGE (merge where sensible, never skip):',
    '- identity: who exactly is this organisation, what do they sell/do, how big, where, how are they doing.',
    '  If the posting comes from an intermediary or the name is hidden, the first job is to find the REAL',
    '  employer (quote distinctive sentences from the posting, look for the original listing).',
    '- recent signals: what happened in 2025–2026 (funding, launches, leadership, layoffs, acquisitions,',
    '  pivots, partnerships) and what pressure each puts on the team this role belongs to.',
    '- hiring reality for THIS role: why it is open, which team, who it reports to (public professional info',
    '  only), how this company interviews, whether seniority wording in the posting is real or boilerplate,',
    '  whether they hire juniors / internationally / remotely / via contractors or an employer-of-record.',
    '- engineering and culture evidence: tech blog, open-source repos, product docs, conference talks, public',
    '  statements about AI/tooling, values in their own words.',
    '- reputation and risk: layoffs, funding trouble, legal issues, employee sentiment (label as sentiment),',
    '  turnover, scams or fake-listing signals.',
    '',
    'ADAPT to the kind of organisation:',
    '- startup: investors, runway, founders, traction, pivots, how long since the last round.',
    '- scale-up: growth rate, leadership churn, product lines, hiring velocity.',
    '- enterprise: which division/org owns the role, strategy, earnings/restructuring, internal mobility.',
    '- consultancy/agency/software house: client base, delivery model, bench vs billable, how engineers are',
    '  staffed and rotated, who the end clients are, retention.',
    '- staffing intermediary: the real client, contract form (employee / contractor / EOR), who pays and when.',
    '- public sector/NGO/university: mandate, funding, procurement and eligibility rules, language requirements.',
    '',
    'ADAPT to the candidate (given below):',
    '- For EACH hard filter in the posting (on-site, citizenship, work authorisation, timezone, clearance,',
    '  language, degree) add queries that find the company\'s REAL policy — careers/FAQ pages, remote-work',
    '  policy, "hiring in Pakistan", contractor/EOR (Deel, Remote, Oyster) arrangements — because a posting',
    '  boilerplate often differs from what recruiters actually do.',
    '- For EACH requirement the candidate cannot show, find evidence of whether it is genuinely central at this',
    '  company (their actual stack and projects) or a wish-list line.',
    '- Role-specific depth: for AI roles — which models/vendors, evaluation maturity, production vs demo;',
    '  front-end — design system and stack; backend — scale, data stores, reliability posture; and so on.',
    '',
    'QUERIES: concrete and search-engine shaped (3–8 words), not questions. Include the company name plus a',
    'disambiguator (industry word, city, product) and the year where recency matters. Mix primary-source',
    'targeting (site:company-domain, "careers", "engineering blog", GitHub organisation, press release) with',
    'neutral ones. Give 3–5 distinct queries per track; no two tracks should repeat a query.',
    'extract: the specific facts to pull out. redFlags: the specific bad signs to actively look for.',
    'priority: 1 = the application decision turns on it, 3 = nice context.',
    'disambiguation: name collisions to guard against (same-name companies in other industries).',
    'assumptions: what you are assuming that the analysts should verify first.',
  ].join('\n');
}

function planPrompt({ profile, resume, intel, jobDesc }) {
  return [
    `Today: ${todayStr()}`,
    `Company: ${profile.company || '(hidden — posted by an intermediary or without a name)'}`,
    `Role: ${profile.role}`,
    profile.location ? `Location in posting: ${profile.location}` : '',
    `Organisation type (heuristic, may be wrong): ${profile.orgType}${profile.intermediary ? ' — IDENTITY NOT KNOWN: finding the real employer is track 1' : ''}`,
    profile.distinctivePhrases.length ? `Distinctive sentences from the posting (quote-search these): ${profile.distinctivePhrases.map((p) => `"${p}"`).join(' | ')}` : '',
    '',
    '=== CANDIDATE SITUATION ===',
    candidateSituation(resume, intel),
    '',
    '=== JOB POSTING ===',
    String(jobDesc || '(none provided)').slice(0, 7000),
    '',
    'Design the research plan now.',
  ].filter((l) => l !== '').join('\n');
}

/** Deterministic tracks — the floor under the model's plan, and the whole plan if planning fails. */
function defaultTracks(profile, intel, n) {
  const c = profile.company || 'the employer';
  const r = profile.role;
  const y = new Date().getFullYear();
  const all = [
    { id: 'identity', title: 'Who they are and how they are doing', priority: 1,
      objective: `Establish exactly what ${c} does, its size, location and standing.`,
      whyItMatters: 'Everything else depends on researching the right entity.',
      queries: profile.intermediary && profile.distinctivePhrases.length
        ? profile.distinctivePhrases.map((p) => `"${p.slice(0, 90)}"`).concat([`${r} job ${y} original listing employer`])
        : [`${c} company overview`, `${c} about us`, `${c} headquarters employees`, `${c} products customers`],
      extract: ['What the company sells and to whom', 'Size, HQ, offices', 'Stage / ownership'],
      redFlags: ['Name collisions with other companies', 'No verifiable web presence'] },
    { id: 'recent', title: 'Recent signals (2025–2026)', priority: 1,
      objective: `Find dated, specific recent developments at ${c}.`,
      whyItMatters: 'A real, recent event is the strongest hook in a letter and shows where the team is under pressure.',
      queries: [`${c} news ${y}`, `${c} announces`, `${c} funding OR acquisition OR launch ${y}`, `${c} leadership change`],
      extract: ['Funding, launches, partnerships, leadership changes', 'Dates and sources for each'],
      redFlags: ['Layoffs', 'Down-rounds', 'Shutdown rumours'] },
    { id: 'hiring', title: `Hiring reality for ${r}`, priority: 1,
      objective: 'Learn how this company actually hires for this kind of role, and whether the posting wording is real.',
      whyItMatters: 'Decides whether to apply and what to emphasise.',
      queries: [`${c} careers ${r}`, `${c} interview process`, `${c} hiring remote international`, `${c} engineering team structure`],
      extract: ['Interview stages and style', 'Remote / international / contractor hiring', 'Whether they hire juniors'],
      redFlags: ['Ghost-job signals (reposted for months)', 'Unusually long processes'] },
    { id: 'tech', title: 'Engineering and culture evidence', priority: 2,
      objective: `Find first-hand evidence of how ${c} builds and what it values.`,
      whyItMatters: 'Lets the application speak the company\'s language truthfully.',
      queries: [`${c} engineering blog`, `${c} github`, `${c} tech stack`, `${c} values culture`],
      extract: ['Languages, frameworks, infrastructure', 'Open-source activity', 'Values in their own words'],
      redFlags: ['Tech claims in the posting contradicted by their own stack'] },
    { id: 'risk', title: 'Reputation and risk', priority: 2,
      objective: `Look for warning signs about ${c} as an employer.`,
      whyItMatters: 'An application is an investment of time; some employers are not worth it.',
      queries: [`${c} employee reviews`, `${c} layoffs`, `${c} lawsuit OR complaint`, `${c} scam OR fake job`],
      extract: ['Employee sentiment (label as sentiment)', 'Legal or financial trouble', 'Turnover signals'],
      redFlags: ['Fake-recruiter patterns', 'Unpaid-trial or fee requests'] },
    { id: 'policy', title: 'Real location, visa and timezone policy', priority: 1,
      objective: 'Find out whether the posting\'s location/eligibility filters are real for an international remote candidate.',
      whyItMatters: 'A hard filter decides the application before wording does.',
      queries: [`${c} remote work policy`, `${c} hiring in Pakistan`, `${c} contractor employer of record`, `${c} visa sponsorship`],
      extract: ['Remote/hybrid/on-site policy', 'Countries they hire in', 'EOR / contractor use', 'Timezone overlap expectations'],
      redFlags: ['Policy contradicts the posting'] },
    { id: 'product', title: 'Product and strategy', priority: 2,
      objective: `Understand ${c}'s product direction and where this role sits in it.`,
      whyItMatters: 'Connects the candidate\'s work to a real company problem.',
      queries: [`${c} roadmap`, `${c} product documentation`, `${c} customers case study`, `${c} strategy ${y}`],
      extract: ['Core product lines', 'Strategic bets', 'Customers and use cases'], redFlags: [] },
    { id: 'people', title: 'Team and public professional footprint', priority: 3,
      objective: 'Find the public, professional footprint of the team this role would join (talks, posts, repos) — nothing private.',
      whyItMatters: 'Shows who reads the application and what they care about.',
      queries: [`${c} ${r} team lead`, `${c} engineering manager talk`, `${c} head of engineering interview`],
      extract: ['Public roles and talks', 'Topics the team writes about'], redFlags: [] },
  ];
  return all.slice(0, Math.max(1, n));
}

/** Merge the model's plan with the deterministic floor: mandatory tracks always exist. */
function finalizePlan(plan, profile, intel, trackCount) {
  const mandatory = ['identity', 'recent', 'hiring', 'risk'];
  const seenQ = new Set();
  const clean = (plan && Array.isArray(plan.tracks) ? plan.tracks : []).map((t, i) => ({
    id: slug(t.id || `track-${i + 1}`).toLowerCase() || `track-${i + 1}`,
    title: t.title || t.id,
    objective: t.objective || '',
    whyItMatters: t.whyItMatters || '',
    queries: (t.queries || []).map((q) => String(q).trim()).filter((q) => {
      const k = normalize(q);
      if (!k || seenQ.has(k)) return false;
      seenQ.add(k);
      return true;
    }).slice(0, 6),
    extract: (t.extract || []).slice(0, 8),
    redFlags: (t.redFlags || []).slice(0, 6),
    priority: Number.isInteger(t.priority) ? Math.min(3, Math.max(1, t.priority)) : 2,
  })).filter((t) => t.queries.length);

  const floor = defaultTracks(profile, intel, 8);
  // The model names tracks freely ("who-they-are", "market-signals"), so coverage is judged on
  // id + title against what each mandatory track is FOR, not on an exact id.
  const covers = {
    identity: /identity|who|overview|about|employer|company/i,
    recent: /recent|news|signal|develop|2025|2026/i,
    hiring: /hiring|interview|role|recruit|team/i,
    risk: /risk|reputation|sentiment|red flag|review|warning/i,
  };
  let added = 0;
  // Guarantee mandatory coverage even when the model's plan forgot a track.
  for (const id of mandatory) {
    if (!clean.some((t) => covers[id].test(`${t.id} ${t.title}`))) {
      const f = floor.find((x) => x.id === id);
      if (f) { clean.push({ ...f }); added++; }
    }
  }
  // Knock-outs get a policy track when the model didn't plan one.
  if (intel && intel.knockouts.some((k) => k.risk !== 'low') && !clean.some((t) => /polic|eligib|remote|visa|location|authori/i.test(`${t.id} ${t.title}`))) {
    clean.push({ ...floor.find((x) => x.id === 'policy') });
    added++;
  }
  clean.sort((a, b) => a.priority - b.priority);
  // Added tracks are floors, not extras — they are allowed to exceed the budget a little.
  return clean.slice(0, trackCount + Math.min(added, 2));
}

// ── 3. INVESTIGATE (advanced composed instruction) ───────────────────────────

/**
 * The instruction each analyst receives. It is composed per track — the evidence rules are
 * constant, but the subject, objective, queries, extraction list and red flags are not.
 */
function composeTrackInstruction({ profile, plan, track, intel }) {
  const subject = profile.company || '(employer name hidden — identify it first)';
  return [
    'ROLE',
    'You are an investigative analyst supporting a job application. Your findings will be used to decide',
    'whether to apply and to write the application — so accuracy matters far more than volume.',
    `Today is ${todayStr()}. Use Google Search for every claim; do not answer from memory.`,
    '',
    'SUBJECT',
    `Organisation: ${subject}`,
    `Role being applied for: ${profile.role}${profile.location ? ` (${profile.location})` : ''}`,
    plan && plan.companyHypothesis ? `Working hypothesis (verify, do not assume): ${plan.companyHypothesis}` : '',
    plan && plan.disambiguation ? `Name-collision guard: ${plan.disambiguation}` : '',
    '',
    `YOUR TRACK — ${track.title}`,
    `Objective: ${track.objective}`,
    track.whyItMatters ? `Why it matters: ${track.whyItMatters}` : '',
    '',
    'SEARCH PLAN (starting points — run more searches whenever a lead appears or a gap remains):',
    ...track.queries.map((q, i) => `  ${i + 1}. ${q}`),
    '',
    'EXTRACT:',
    ...track.extract.map((e) => `  - ${e}`),
    track.redFlags && track.redFlags.length ? '\nHUNT FOR THESE RED FLAGS (report if present, and say plainly if you looked and found none):' : '',
    ...(track.redFlags || []).map((e) => `  - ${e}`),
    intel && intel.knockouts.length && /polic|eligib|remote|visa|location|hiring/i.test(track.id + track.title)
      ? `\nCANDIDATE CONTEXT: based in Pakistan (GMT+5), seeking remote work. Posting filters to resolve: ${intel.knockouts.map((k) => `${k.type} ("${k.evidence.slice(0, 120)}")`).join('; ')}.`
      : '',
    '',
    'RULES OF EVIDENCE — non-negotiable',
    '1. Prefer primary sources: the organisation\'s own site, docs, engineering blog, repositories, press',
    '   releases, regulatory filings, then reputable press. Forums and review sites are acceptable only for',
    '   sentiment, and must be labelled as sentiment.',
    '2. Tag every finding: [Verified — source, date] when a primary or reputable source states it;',
    '   [Reported — source, date] when only a secondary source does; [Unverified] when you infer it.',
    '3. Date-stamp everything. Prioritise 2025–2026; mark anything older than ~18 months as possibly stale.',
    '4. Check the identity first. If what you find may be a different organisation with a similar name, say so',
    '   explicitly and discard it.',
    '5. When sources conflict, report both and say which you trust and why.',
    '6. Absence is a finding. If you searched and found nothing, write "Nothing found for: …" — never fill a',
    '   gap with a plausible guess. A fabricated fact in a cover letter is worse than a blank.',
    '7. Quote their own words only when you have the exact text; otherwise paraphrase and say so.',
    '8. Public professional information only. Nothing about private individuals beyond their public role.',
    '',
    'OUTPUT — concise bullets, no preamble, under exactly these headings:',
    '  Findings (each tagged and dated, with the source named)',
    '  Conflicts and caveats',
    '  Nothing found for',
    '  Single most useful fact for the applicant (one line)',
  ].filter((l) => l !== '').join('\n');
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

async function investigate(tracks, ctx, onProgress) {
  let done = 0;
  return pool(tracks, CONCURRENCY, async (track) => {
    try {
      const r = await research(composeTrackInstruction({ ...ctx, track }), { thinkingBudget: THINK.low, temperature: 0.3 });
      onProgress('research-track', { done: ++done, total: tracks.length, title: track.title, sources: r.sources.length });
      return { id: track.id, title: track.title, priority: track.priority, text: r.text, sources: r.sources, queries: r.queries, error: null };
    } catch (err) {
      onProgress('research-track', { done: ++done, total: tracks.length, title: track.title, error: err.message });
      return { id: track.id, title: track.title, priority: track.priority, text: '', sources: [], queries: [], error: err.message };
    }
  });
}

// ── 4. TRIAGE (deep): what is still unanswered? ──────────────────────────────

const TRIAGE_SCHEMA = {
  type: 'object',
  properties: {
    unanswered: {
      type: 'array',
      items: {
        type: 'object',
        properties: { question: str, whyCritical: str, queries: strs },
        required: ['question', 'queries'],
      },
    },
  },
  required: ['unanswered'],
};

async function triage({ findings, profile, intel }) {
  const body = findings.filter((f) => f.text).map((f) => `## ${f.title}\n${f.text.slice(0, 3500)}`).join('\n\n');
  return writeJson(
    [
      'You review research findings gathered for a job application and decide what is still missing.',
      'List at most 3 questions that (a) the findings did not answer or answered only as [Unverified], and',
      '(b) would change whether the candidate applies or what they would write. Prefer questions about identity,',
      'hiring policy for an international remote candidate, and anything contradictory between sources.',
      'For each give 3 concrete search queries. If the findings are already sufficient, return an empty list.',
    ].join('\n'),
    [
      `Company: ${profile.company || '(hidden)'}  Role: ${profile.role}`,
      intel ? `Hard filters: ${intel.knockouts.map((k) => k.type).join(', ') || 'none'}` : '',
      '', '=== FINDINGS SO FAR ===', body,
    ].filter(Boolean).join('\n'),
    { responseSchema: TRIAGE_SCHEMA, temperature: 0.3, thinkingBudget: THINK.low, maxOutputTokens: OUTPUT_FOR(THINK.low, 2048), label: 'Gemini research triage' }
  );
}

// ── 5. SYNTHESISE ────────────────────────────────────────────────────────────

const sourced = (props) => ({ type: 'object', properties: { ...props, source: str, confidence: { type: 'string', enum: ['high', 'medium', 'low'] } }, required: [Object.keys(props)[0]] });

const DOSSIER_SCHEMA = {
  type: 'object',
  properties: {
    snapshot: { type: 'object', properties: { whatTheyDo: str, stage: str, size: str, hq: str, markets: str }, required: ['whatTheyDo'] },
    identityConfidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    identityNote: str,
    recentSignals: { type: 'array', items: sourced({ signal: str, date: str, implication: str }) },
    valuesAndCulture: { type: 'array', items: sourced({ point: str, quote: str }) },
    tech: { type: 'array', items: sourced({ item: str }) },
    hiring: {
      type: 'object',
      properties: {
        whyRoleIsOpen: str, team: str, process: strs, remotePolicy: str,
        locationAndVisa: str, seniorityReality: str, publicTeamSignals: str, compensationSignals: str,
      },
    },
    knockoutAnswers: { type: 'array', items: sourced({ filter: str, finding: str }) },
    risks: { type: 'array', items: { type: 'object', properties: { risk: str, evidence: str, severity: { type: 'string', enum: ['high', 'medium', 'low'] }, source: str }, required: ['risk'] } },
    pressures: strs,
    applicationAngles: {
      type: 'object',
      properties: {
        letterHooks: { type: 'array', items: sourced({ hook: str, evidence: str }) },
        resumeEmphasis: strs,
        companyVocabulary: strs,
        avoid: strs,
      },
    },
    interviewPrep: { type: 'object', properties: { likelyQuestions: strs, questionsToAsk: strs } },
    verdict: { type: 'object', properties: { worthApplying: { type: 'string', enum: ['yes', 'conditional', 'no'] }, reasoning: str }, required: ['worthApplying', 'reasoning'] },
    openQuestions: strs,
  },
  required: ['snapshot', 'identityConfidence', 'hiring', 'applicationAngles', 'verdict'],
};

function synthSystem() {
  return [
    'You are a senior analyst compiling a dossier on an employer for a job applicant. You are given raw',
    'findings from several analysts, each tagged [Verified]/[Reported]/[Unverified] with sources and dates.',
    '',
    'Rules:',
    '- Use ONLY the findings. If a fact is not in them, it does not exist for this dossier. Leave the field',
    '  empty rather than fill it from your own knowledge — an invented fact in a cover letter is worse than a gap.',
    '- Every item that has a `source` field must name the actual publication or site the finding cites (e.g.',
    '  "Stripe engineering blog, Feb 2026", "glassdoor.com") — NEVER the analyst track it came from. confidence:',
    '  high = a primary or reputable source states it; medium = secondary/reported; low = inference.',
    '- Quotes: include `quote` only if the exact words appear in the findings.',
    '- Dates matter. Prefer 2025–2026 and say when something may be stale.',
    '- knockoutAnswers: for each hard filter the candidate faces, report the company\'s REAL policy and the',
    '  evidence, or say it could not be established. Be direct about what this means for an applicant based in',
    '  Pakistan working GMT+5.',
    '- risks: warning signs with evidence and severity; do not manufacture risks and do not hide real ones.',
    '- pressures: the business problem this hire is meant to relieve, inferred from the signals (say it is',
    '  inferred).',
    '- applicationAngles.letterHooks must each tie one VERIFIED company fact to something the candidate really',
    '  did (candidate evidence is supplied; never invent candidate experience). resumeEmphasis lists what to',
    '  foreground. companyVocabulary lists the company\'s own terms for things — wording to mirror ONLY where the',
    '  candidate\'s real work matches. avoid: things that would land badly here.',
    '- interviewPrep: likely questions given what is known about their process and stack; sharp questions the',
    '  candidate can ask that show they did the work.',
    '- verdict.worthApplying: yes / conditional (state the condition) / no — judged on the evidence, including',
    '  hard filters and risks. Be honest.',
    '- openQuestions: what remains unverified and would matter.',
  ].join('\n');
}

function synthPrompt({ profile, plan, findings, resume, intel }) {
  const body = findings.filter((f) => f.text).map((f) =>
    `### TRACK: ${f.title}\n${f.text}\n(searches: ${f.queries.slice(0, 6).join(' | ') || 'n/a'})`).join('\n\n');
  const failed = findings.filter((f) => f.error).map((f) => f.title);
  return [
    `Today: ${todayStr()}`,
    `Company: ${profile.company || '(hidden)'}   Role: ${profile.role}   Org type: ${profile.orgType}`,
    plan && plan.researchGoal ? `Research goal: ${plan.researchGoal}` : '',
    failed.length ? `Tracks that FAILED to run (treat as unknown, not as clean): ${failed.join(', ')}` : '',
    '', '=== CANDIDATE (the only source of candidate facts) ===',
    candidateSituation(resume, intel),
    resume ? `Résumé headline evidence: ${(resume.experience || []).slice(0, 1).map((j) => `${j.role} at ${j.company}: ${(j.bullets || []).slice(0, 3).join(' ')}`).join('')} Projects: ${(resume.projects || []).map((p) => `${p.name} (${p.tagline})`).join('; ')}` : '',
    '', '=== RAW FINDINGS ===', body, '', 'Compile the dossier now.',
  ].filter((l) => l !== '').join('\n');
}

// ── 6. VERIFY (deterministic) ────────────────────────────────────────────────

const hostOf = (uri) => { try { return new URL(uri).hostname.replace(/^www\./, ''); } catch { return ''; } };

/**
 * Check the dossier against the searches it claims to come from. Cheap, and it is the
 * difference between "the model said so" and "the searches returned it".
 */
function verifyDossier(dossier, findings, sources) {
  const allText = findings.map((f) => f.text).join('\n');
  const textNorm = normalize(allText);
  const known = numbersIn(allText);
  const sourceTokens = sources.flatMap((s) => [
    ...normalize(s.title).split(' ').filter((w) => w.length >= 4),
    ...hostOf(s.uri).split('.').filter((w) => w.length >= 4 && !['com', 'org', 'net', 'google', 'vertexaisearch', 'grounding', 'api', 'redirect'].includes(w)),
  ]);
  const tokenSet = new Set(sourceTokens);
  // Source names the analysts themselves wrote into their findings count as grounded too.
  const textTokens = new Set(textNorm.split(' ').filter((w) => w.length >= 4));
  const v = { unverifiedFigures: [], ungroundedSources: [], droppedQuotes: [] };

  const checkNumbers = (where, s) => {
    if (!s) return false;
    const bad = [...numbersIn(s)].filter((n) => !known.has(n) && !/^\d{1,2}$/.test(n) && !/^(19|20)\d{2}$/.test(n));
    if (bad.length) v.unverifiedFigures.push(`${where}: ${bad.join(', ')}`);
    return bad.length > 0;
  };
  const checkSource = (where, item) => {
    if (!item || !item.source) return;
    const toks = normalize(item.source).split(' ').filter((w) => w.length >= 4);
    // A track name is where the analyst looked, not a source.
    const ok = !/^\s*track\b/i.test(item.source) && toks.some((t) => tokenSet.has(t) || textTokens.has(t));
    if (!ok) { v.ungroundedSources.push(`${where}: "${item.source}"`); item.confidence = 'low'; }
  };

  const walk = (arr, label, fields) => (arr || []).forEach((it, i) => {
    const where = `${label} #${i + 1}`;
    it._badFigure = fields.some((f) => checkNumbers(where, it[f]));
    checkSource(where, it);
    if (it.quote) {
      if (!textNorm.includes(normalize(it.quote))) { v.droppedQuotes.push(`${where}: "${String(it.quote).slice(0, 80)}"`); delete it.quote; }
    }
  });
  walk(dossier.recentSignals, 'recent signal', ['signal', 'implication']);
  walk(dossier.valuesAndCulture, 'culture', ['point']);
  walk(dossier.tech, 'tech', ['item']);
  walk(dossier.knockoutAnswers, 'filter', ['finding']);
  walk(dossier.applicationAngles && dossier.applicationAngles.letterHooks, 'hook', ['hook', 'evidence']);

  const s = dossier.snapshot || {};
  for (const k of ['whatTheyDo', 'stage', 'size', 'hq', 'markets']) if (checkNumbers(`snapshot.${k}`, s[k])) s[`_bad_${k}`] = true;
  const h = dossier.hiring || {};
  for (const k of ['whyRoleIsOpen', 'team', 'remotePolicy', 'locationAndVisa', 'seniorityReality', 'publicTeamSignals', 'compensationSignals']) {
    if (checkNumbers(`hiring.${k}`, h[k])) h[`_bad_${k}`] = true;
  }
  dossier.verification = v;
  return dossier;
}

// ── Rendering: what downstream stages are allowed to see ─────────────────────

const FLAG = ' (figure not found in the searches — do not cite)';
const clip = (t, n) => { const x = String(t || '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };
const conf = (it) => (it && it.confidence ? ` [${it.confidence}${it.source ? ` · ${it.source}` : ''}]` : '');

/**
 * Compact text for the writers and critics. Items whose figures could not be verified are
 * annotated, and low-confidence items are labelled, so the model cannot quote them as fact.
 * mode 'letter' includes hooks; 'resume' keeps only emphasis/vocabulary and context.
 */
function dossierToBrief(d, mode = 'letter') {
  if (!d) return '';
  const L = [];
  const s = d.snapshot || {};
  const bad = (obj, k) => (obj[`_bad_${k}`] ? FLAG : '');
  L.push(`COMPANY DOSSIER (researched ${todayStr()} via Google-Search-grounded analysis; identity confidence: ${d.identityConfidence || 'unknown'}${d.identityNote ? ` — ${d.identityNote}` : ''})`);
  L.push(`What they do: ${clip(s.whatTheyDo, 260) || 'not established'}${bad(s, 'whatTheyDo')}`);
  const meta = ['stage', 'size', 'hq'].filter((k) => s[k]).map((k) => `${k}: ${clip(s[k], 120)}${bad(s, k)}`).join(' · ');
  if (meta) L.push(meta);

  if ((d.recentSignals || []).length) {
    L.push('', 'Recent signals:');
    d.recentSignals.slice(0, 5).forEach((x) => L.push(`- ${x.date ? `${x.date}: ` : ''}${clip(x.signal, 170)}${x._badFigure ? FLAG : ''}${x.implication ? ` → ${clip(x.implication, 100)}` : ''}${conf(x)}`));
  }
  if ((d.valuesAndCulture || []).length) {
    L.push('', 'Culture / values:');
    d.valuesAndCulture.slice(0, 3).forEach((x) => L.push(`- ${clip(x.point, 140)}${x.quote ? ` — their words: “${clip(x.quote, 140)}”` : ''}${conf(x)}`));
  }
  if ((d.tech || []).length) L.push('', `Tech they use (context only — NEVER a source of candidate skills): ${d.tech.slice(0, 10).map((x) => x.item).join('; ')}`);

  const h = d.hiring || {};
  const hi = [['Why the role is open', 'whyRoleIsOpen'], ['Team', 'team'], ['Remote policy', 'remotePolicy'], ['Location / visa', 'locationAndVisa'],
    ['Seniority reality', 'seniorityReality'], ['Public team signals', 'publicTeamSignals']].filter(([, k]) => h[k]);
  if (hi.length || (h.process || []).length) {
    L.push('', 'Hiring reality:');
    hi.forEach(([label, k]) => L.push(`- ${label}: ${clip(h[k], 260)}${bad(h, k)}`));
    if ((h.process || []).length) L.push(`- Process: ${clip(h.process.join(' → '), 300)}`);
  }
  if ((d.knockoutAnswers || []).length) {
    L.push('', 'The posting\'s hard filters, as this company actually treats them:');
    d.knockoutAnswers.forEach((x) => L.push(`- ${clip(x.filter, 90)}: ${clip(x.finding, 320)}${x._badFigure ? FLAG : ''}${conf(x)}`));
  }
  const risks = (d.risks || []).filter((r) => r.risk);
  if (risks.length) { L.push('', 'Risks:'); risks.slice(0, 4).forEach((r) => L.push(`- [${r.severity || '?'}] ${clip(r.risk, 110)}${r.evidence ? ` — ${clip(r.evidence, 200)}` : ''}`)); }
  if ((d.pressures || []).length) L.push('', `Pressures the hire is meant to relieve (inferred): ${d.pressures.slice(0, 4).map((p) => clip(p, 160)).join('; ')}`);

  const a = d.applicationAngles || {};
  if (mode === 'letter' && (a.letterHooks || []).length) {
    L.push('', 'Hooks that tie a verified company fact to real candidate work:');
    a.letterHooks.slice(0, 4).forEach((x) => L.push(`- ${clip(x.hook, 190)}${x.evidence ? ` (candidate evidence: ${clip(x.evidence, 110)})` : ''}${x._badFigure ? FLAG : ''}${conf(x)}`));
  }
  if ((a.resumeEmphasis || []).length) L.push('', `Foreground: ${a.resumeEmphasis.slice(0, 5).map((p) => clip(p, 100)).join('; ')}`);
  if ((a.companyVocabulary || []).length) L.push(`Company's own vocabulary (mirror only where the candidate's real work matches): ${a.companyVocabulary.slice(0, 10).join('; ')}`);
  if ((a.avoid || []).length) L.push(`Avoid: ${a.avoid.slice(0, 5).map((p) => clip(p, 120)).join('; ')}`);
  if (d.verdict) L.push('', `Research verdict: ${d.verdict.worthApplying} — ${clip(d.verdict.reasoning, 300)}`);
  if ((d.openQuestions || []).length) L.push(`Unverified: ${d.openQuestions.slice(0, 5).map((p) => clip(p, 140)).join('; ')}`);
  const v = d.verification;
  if (v && (v.unverifiedFigures.length || v.ungroundedSources.length)) {
    L.push('', `Verification: ${v.unverifiedFigures.length} figure(s) and ${v.ungroundedSources.length} source citation(s) could not be matched to the searches — treat those items as unconfirmed.`);
  }
  return L.join('\n');
}

// ── Quick depth ──────────────────────────────────────────────────────────────

function quickPrompt({ profile, jobDesc }) {
  const subject = profile.company || '(employer name hidden — identify it first)';
  const byType = {
    startup: ['funding stage, investors, runway and last round date', 'founders and their public background', 'traction and customers'],
    consultancy: ['client base and delivery model', 'how engineers are staffed (bench / billable)', 'retention and turnover'],
    staffing: ['the real client behind the listing', 'contract form (employee / contractor / EOR)', 'whether the listing is genuine'],
    enterprise: ['which division owns this role', 'strategy and recent restructuring', 'earnings or public filings'],
    'public-sector': ['mandate and funding', 'eligibility and language rules', 'procurement context'],
  }[profile.orgType] || ['product, market and size', 'leadership and recent changes'];
  return [
    `You are researching ${subject} so a job applicant can decide whether to apply and write a factually grounded application.`,
    `Today is ${todayStr()}. Use Google Search for every claim; prioritise 2025–2026 sources.`,
    `Role applied for: ${profile.role}${profile.location ? ` (${profile.location})` : ''}. Organisation type (heuristic): ${profile.orgType}.`,
    profile.distinctivePhrases.length ? `If the employer is unclear, search these sentences from the posting: ${profile.distinctivePhrases.map((p) => `"${p}"`).join(' | ')}` : '',
    '',
    'Cover, as tight bullets with the source named and the date given:',
    '1. Identity — what they do, size, HQ; confirm it is the right organisation.',
    '2. The most recent specific developments (funding, launches, leadership, layoffs).',
    `3. Type-specific: ${byType.join('; ')}.`,
    '4. Hiring reality for this role — interview process, remote/international/contractor policy, seniority reality.',
    '5. Tech stack and values in their own words.',
    '6. Red flags: layoffs, complaints, fake-listing signals.',
    jobDesc ? `\nPosting for context:\n"""\n${String(jobDesc).slice(0, 5000)}\n"""` : '',
    '',
    'Tag each fact [Verified]/[Reported]/[Unverified]. If you found nothing, write "Nothing found for: …" —',
    'never invent. An unverified claim in an application is worse than none.',
  ].filter(Boolean).join('\n');
}

// ── Orchestration ────────────────────────────────────────────────────────────

function cachePath(company, role) { return path.join(CACHE_DIR, `${slug(company)}__${slug(role)}.json`); }
const depthRank = { quick: 0, standard: 1, deep: 2 };

function readCache(company, role, depth) {
  try {
    const c = JSON.parse(fs.readFileSync(cachePath(company, role), 'utf8'));
    if (Date.now() - c.createdAt > CACHE_TTL_MS) return null;
    if ((depthRank[c.depth] ?? 0) < (depthRank[depth] ?? 0)) return null; // a deeper request beats a shallower cache
    return c;
  } catch { return null; }
}

function writeCache(result) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cachePath(result.company, result.role), JSON.stringify(result));
  } catch { /* cache is an optimisation */ }
}

/**
 * Run the whole investigation.
 * @returns {{text:string, sources:object[], queries:string[], dossier:object|null, plan:object|null,
 *            tracks:object[], depth:string, cached:boolean, profile:object, warnings:string[]}}
 *   `text` is the brief the downstream pipelines consume (same field name the old stage used).
 */
async function runResearch({ company, role, location = '', jobDesc = '', intel = null, resume = null, depth = 'standard', force = false, mode = 'letter', onProgress = () => {} }) {
  const cfg = DEPTHS[depth] || DEPTHS.standard;
  const warnings = [];
  const profile = profileCompany({ company, role, jobDesc, location, intel });

  if (!force && company) {
    const hit = readCache(company, role, depth);
    if (hit) {
      onProgress('research-cached', { createdAt: hit.createdAt, depth: hit.depth });
      return { ...hit, text: hit.dossier ? dossierToBrief(hit.dossier, mode) : hit.text, cached: true };
    }
  }

  // QUICK: one grounded call, but still profile-aware.
  if (!cfg.tracks) {
    onProgress('research-plan', { tracks: [{ title: 'Company overview (single pass)' }], orgType: profile.orgType });
    const r = await research(quickPrompt({ profile, jobDesc }));
    const result = { company, role, depth: 'quick', createdAt: Date.now(), profile, plan: null, dossier: null, tracks: [], text: r.text, sources: r.sources, queries: r.queries, warnings, cached: false };
    if (company) writeCache(result);
    return result;
  }

  // PLAN
  onProgress('research-planning', { orgType: profile.orgType, identityKnown: profile.identityKnown });
  let plan = null;
  try {
    plan = await writeJson(planSystem({ trackCount: cfg.tracks }), planPrompt({ profile, resume, intel, jobDesc }), {
      responseSchema: PLAN_SCHEMA, temperature: 0.5, thinkingBudget: THINK.medium,
      maxOutputTokens: OUTPUT_FOR(THINK.medium, 6144), label: 'Gemini research plan',
    });
  } catch (err) {
    warnings.push(`Research planning failed (${err.message}) — used the standard research plan.`);
  }
  const tracks = finalizePlan(plan, profile, intel, cfg.tracks);
  onProgress('research-plan', { tracks: tracks.map((t) => ({ title: t.title, priority: t.priority, queries: t.queries.length })), orgType: (plan && plan.orgType) || profile.orgType, hypothesis: plan && plan.companyHypothesis });

  // INVESTIGATE
  const ctx = { profile, plan, intel };
  let findings = await investigate(tracks, ctx, onProgress);
  if (!findings.some((f) => f.text)) throw new Error('Every research track failed — no grounded results were returned.');
  findings.filter((f) => f.error).forEach((f) => warnings.push(`Research track "${f.title}" failed: ${f.error}`));

  // TRIAGE + FOLLOW-UP (deep)
  if (cfg.followUps) {
    try {
      onProgress('research-followup', { message: 'Checking what is still unanswered…' });
      const t = await triage({ findings, profile, intel });
      const extra = (t.unanswered || []).slice(0, cfg.followUps).map((u, i) => ({
        id: `followup-${i + 1}`, title: `Follow-up: ${u.question}`.slice(0, 90), priority: 1,
        objective: u.question, whyItMatters: u.whyCritical || 'Left unanswered by the first round.',
        queries: (u.queries || []).slice(0, 4), extract: ['A direct answer, with sources, or "Nothing found"'], redFlags: [],
      })).filter((x) => x.queries.length);
      if (extra.length) findings = findings.concat(await investigate(extra, ctx, onProgress));
    } catch (err) {
      warnings.push(`Follow-up round skipped (${err.message}).`);
    }
  }

  // SYNTHESISE
  onProgress('research-synth', { message: 'Compiling and verifying the dossier…' });
  const sources = [];
  const seen = new Set();
  for (const f of findings) for (const s of f.sources) if (!seen.has(s.uri)) { seen.add(s.uri); sources.push(s); }
  const queries = [...new Set(findings.flatMap((f) => f.queries))];

  let dossier = null;
  try {
    dossier = await writeJson(synthSystem(), synthPrompt({ profile, plan, findings, resume, intel }), {
      responseSchema: DOSSIER_SCHEMA, temperature: 0.3, thinkingBudget: THINK.high,
      maxOutputTokens: OUTPUT_FOR(THINK.high, 12288), label: 'Gemini research dossier',
    });
    dossier = verifyDossier(dossier, findings, sources);
  } catch (err) {
    warnings.push(`Dossier synthesis failed (${err.message}) — returning the raw findings instead.`);
  }

  const raw = findings.filter((f) => f.text).map((f) => `## ${f.title}\n${f.text}`).join('\n\n');
  const result = {
    company, role, depth, createdAt: Date.now(), profile, plan: plan ? { ...plan, tracks } : { tracks },
    dossier, tracks: findings.map((f) => ({ id: f.id, title: f.title, priority: f.priority, text: f.text, error: f.error, sources: f.sources.length, queries: f.queries })),
    text: dossier ? dossierToBrief(dossier, mode) : raw, rawFindings: raw, sources, queries, warnings, cached: false,
  };
  if (company) writeCache(result);
  return result;
}

// ── Reporting ────────────────────────────────────────────────────────────────

/** The human-readable dossier saved next to the application documents. */
function writeDossier(file, r) {
  const d = r.dossier;
  const L = [`# Company dossier — ${r.company || '(hidden employer)'}`, ''];
  L.push(`**Role:** ${r.role}  `, `**Depth:** ${r.depth}${r.cached ? ' (from cache)' : ''}  `, `**Researched:** ${new Date(r.createdAt).toISOString()}  `,
    `**Method:** profile → plan → ${r.tracks.length} grounded track(s) → ${d ? 'synthesis → verification' : 'raw findings'} (Gemini + Google Search grounding)`, '');
  if (!d) {
    L.push('## Findings', '', r.text || '_(none)_', '');
  } else {
    const s = d.snapshot || {};
    L.push('## Verdict', '', `**${(d.verdict && d.verdict.worthApplying || '?').toUpperCase()}** — ${d.verdict ? d.verdict.reasoning : ''}`, '');
    L.push('## Snapshot', '', `- **What they do:** ${s.whatTheyDo || 'not established'}`);
    ['stage', 'size', 'hq', 'markets'].filter((k) => s[k]).forEach((k) => L.push(`- **${k}:** ${s[k]}`));
    L.push(`- **Identity confidence:** ${d.identityConfidence}${d.identityNote ? ` — ${d.identityNote}` : ''}`, '');
    const list = (title, arr, f) => { if (arr && arr.length) { L.push(`## ${title}`, ''); arr.forEach((x) => L.push(`- ${f(x)}`)); L.push(''); } };
    const c = (x) => (x.confidence ? ` _[${x.confidence}${x.source ? ` · ${x.source}` : ''}]_` : '');
    list('Recent signals', d.recentSignals, (x) => `${x.date ? `**${x.date}** — ` : ''}${x.signal}${x.implication ? ` → ${x.implication}` : ''}${c(x)}`);
    list('Culture and values', d.valuesAndCulture, (x) => `${x.point}${x.quote ? ` — “${x.quote}”` : ''}${c(x)}`);
    list('Tech', d.tech, (x) => `${x.item}${c(x)}`);
    const h = d.hiring || {};
    L.push('## Hiring reality', '');
    [['Why the role is open', 'whyRoleIsOpen'], ['Team', 'team'], ['Remote policy', 'remotePolicy'], ['Location and visa', 'locationAndVisa'], ['Seniority reality', 'seniorityReality'], ['Public team signals', 'publicTeamSignals'], ['Compensation signals', 'compensationSignals']]
      .filter(([, k]) => h[k]).forEach(([l, k]) => L.push(`- **${l}:** ${h[k]}`));
    if ((h.process || []).length) L.push(`- **Process:** ${h.process.join(' → ')}`);
    L.push('');
    list('Hard filters — what the company actually does', d.knockoutAnswers, (x) => `**${x.filter}:** ${x.finding}${c(x)}`);
    list('Risks', d.risks, (x) => `**[${x.severity || '?'}]** ${x.risk}${x.evidence ? ` — ${x.evidence}` : ''}`);
    list('Pressures behind this hire (inferred)', (d.pressures || []).map((p) => ({ p })), (x) => x.p);
    const a = d.applicationAngles || {};
    list('Letter hooks', a.letterHooks, (x) => `${x.hook}${x.evidence ? ` _(your evidence: ${x.evidence})_` : ''}${c(x)}`);
    list('Foreground on the résumé', (a.resumeEmphasis || []).map((p) => ({ p })), (x) => x.p);
    list('Their vocabulary', (a.companyVocabulary || []).map((p) => ({ p })), (x) => x.p);
    list('Avoid', (a.avoid || []).map((p) => ({ p })), (x) => x.p);
    const ip = d.interviewPrep || {};
    list('Likely interview questions', (ip.likelyQuestions || []).map((p) => ({ p })), (x) => x.p);
    list('Questions worth asking them', (ip.questionsToAsk || []).map((p) => ({ p })), (x) => x.p);
    list('Still unverified', (d.openQuestions || []).map((p) => ({ p })), (x) => x.p);
    const v = d.verification;
    if (v) {
      L.push('## Verification', '', `- Figures not found in the searches: ${v.unverifiedFigures.length ? v.unverifiedFigures.join(' | ') : 'none ✓'}`,
        `- Source citations not matched to the searches: ${v.ungroundedSources.length ? v.ungroundedSources.join(' | ') : 'none ✓'}`,
        `- Quotes dropped (exact words not found): ${v.droppedQuotes.length ? v.droppedQuotes.join(' | ') : 'none ✓'}`, '');
    }
  }
  if (r.plan && r.plan.tracks) {
    L.push('## How this was researched', '');
    if (r.plan.companyHypothesis) L.push(`**Working hypothesis:** ${r.plan.companyHypothesis}`, '');
    r.plan.tracks.forEach((t) => L.push(`- **${t.title}** (priority ${t.priority}) — ${t.objective}\n  - queries: ${t.queries.join(' · ')}`));
    L.push('');
  }
  if (r.warnings && r.warnings.length) L.push('## Warnings', '', ...r.warnings.map((w) => `- ${w}`), '');
  if (r.sources && r.sources.length) {
    const shown = r.sources.slice(0, 60);
    L.push(`## Sources (${shown.length} of ${r.sources.length})`, '');
    shown.forEach((s, i) => L.push(`${i + 1}. [${s.title}](${s.uri})`));
    L.push('');
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, L.join('\n'), 'utf8');
  return file;
}

/** Save the dossier next to the other application documents; returns the file path. */
function saveDossier(r) {
  return writeDossier(path.join(OUT_DIR, `${dossierBaseName(r.company, r.role)}.md`), r);
}

/** Trimmed shape for the web UI. */
function researchView(r) {
  const d = r.dossier;
  return {
    depth: r.depth, cached: r.cached, orgType: r.profile && r.profile.orgType,
    tracks: (r.tracks || []).map((t) => ({ title: t.title, ok: !t.error })),
    sources: (r.sources || []).length,
    verdict: d && d.verdict, snapshot: d && d.snapshot, identityConfidence: d && d.identityConfidence,
    recentSignals: d ? (d.recentSignals || []).slice(0, 6) : [],
    knockoutAnswers: d ? d.knockoutAnswers || [] : [],
    risks: d ? d.risks || [] : [],
    hooks: d && d.applicationAngles ? d.applicationAngles.letterHooks || [] : [],
    interviewPrep: d && d.interviewPrep,
    verification: d && d.verification,
    warnings: r.warnings || [],
    raw: d ? null : r.text,
  };
}

/** Console progress for the research events, shared by every CLI. Returns true when handled. */
function reportResearch(stage, d, log = console.log) {
  switch (stage) {
    case 'research-cached':
      log(`
📚 Using the cached dossier (${d.depth}, researched ${new Date(d.createdAt).toLocaleDateString()}) — pass --fresh to redo it`);
      return true;
    case 'research-planning':
      log(`
🧭 Planning the research (organisation type: ${d.orgType}${d.identityKnown ? '' : ' — employer identity unknown'})…`);
      return true;
    case 'research-plan':
      log(`   ${d.tracks.length} investigation track${d.tracks.length === 1 ? '' : 's'}${d.hypothesis ? ` — hypothesis: ${String(d.hypothesis).slice(0, 140)}` : ''}`);
      d.tracks.forEach((t) => log(`   • ${t.title}${t.priority ? ` (priority ${t.priority})` : ''}`));
      return true;
    case 'research-track':
      log(`   🔎 ${d.done}/${d.total} ${d.title}${d.error ? ` — failed: ${d.error}` : ` — ${d.sources} sources`}`);
      return true;
    case 'research-followup':
      log(`   ${d.message}`);
      return true;
    case 'research-synth':
      log(`   🧪 ${d.message}`);
      return true;
    default:
      return false;
  }
}

const dossierBaseName = (company, role) => `dossier-${slug(company || 'employer')}-${slug(role)}`;

module.exports = {
  runResearch, reportResearch, profileCompany, composeTrackInstruction, dossierToBrief, writeDossier, saveDossier, researchView,
  dossierBaseName, verifyDossier, DEPTHS, OUT_DIR, OUT_DIRNAME,
};
