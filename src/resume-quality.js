/**
 * resume-quality.js – Deterministic, zero-cost checks on a tailored résumé.
 *
 * The résumé counterpart of letter-quality.js, and it exists for the same
 * reason: the critique stage should argue about judgement, not about facts it
 * could have measured. Everything here is computed in JS from the tailored
 * résumé and the ORIGINAL résumé it was derived from, then handed to the critic
 * as ground truth.
 *
 * Checks:
 *   • INTEGRITY      — every protected field (names, employers, dates, schools,
 *                      certification titles/issuers/dates, skill lists, and each
 *                      project's name, tagline and URL) is still byte-identical
 *                      to the base résumé, and nothing was dropped from a list.
 *                      This is the promise the whole feature rests on, so it is
 *                      verified, not assumed. Bullet WORDING — experience and
 *                      project alike — is the tailor's to change; the number and
 *                      provenance guards below are what police it.
 *   • KEYWORDS       — which of the posting's exact phrases the résumé actually
 *                      contains, measured over the whole document AND over just
 *                      the rewritten narrative (summary + bullets).
 *   • NUMBERS        — any figure in the rewritten text that does not trace back
 *                      to the base résumé. The hallucination guard.
 *   • TERMS          — any technology-shaped token (PostgreSQL, Kafka, K8s…)
 *                      that appears in the rewrite but nowhere in the base
 *                      résumé. Catches the model quietly adopting the posting's
 *                      stack as if the candidate had used it.
 *   • BULLET CRAFT   — weak/passive openers, over-long bullets, repeated opening
 *                      verbs, bullets silently dropped, keyword stuffing.
 */

const { normalize, countWords, keywordCoverage, numbersIn } = require('./text-metrics');
const { intelCoverage, summaryMisses } = require('./hiring-intel');

// Openers that describe a job description rather than an achievement.
const WEAK_OPENERS = [
  'responsible for', 'worked on', 'worked with', 'helped', 'assisted', 'assisted with',
  'participated in', 'involved in', 'tasked with', 'duties included', 'in charge of',
  'was part of', 'contributed to the', 'familiar with', 'exposure to',
];

// Vague quantity words that make an achievement unverifiable.
const VAGUE = ['various', 'several', 'numerous', 'many different', 'a variety of', 'multiple various'];

// Roughly how many words a language needs to say the same thing as English.
// Without this, an English-calibrated word budget flags every French, Spanish
// and Arabic summary as too long and burns a revision pass fixing nothing.
const VERBOSITY = { en: 1, de: 1.05, fr: 1.25, es: 1.25, ar: 1.25 };
const SUMMARY_WORDS_EN = 95;

/** Fields the tailor is allowed to touch. Everything else must survive verbatim. */
const MUTABLE = {
  summary: true, experienceBullets: true, projectBullets: true,
  skillsOrder: true, projectsOrder: true, certificationsOrder: true,
};

const eq = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);

/**
 * Just the parts the tailor may rewrite — summary, experience bullets and
 * project bullets. Everything downstream that asks "did the model make this up?"
 * reads this string, so a field becoming mutable without being added here would
 * be a fabrication guard silently switched off.
 */
function resumeNarrative(resume) {
  const parts = [resume.summary || ''];
  for (const job of resume.experience || []) parts.push(...(job.bullets || []));
  for (const proj of resume.projects || []) parts.push(...(proj.bullets || []));
  return parts.filter(Boolean).join('\n');
}

/** The whole document as an ATS would read it — this is what keyword coverage means. */
function resumeFullText(resume) {
  const parts = [
    (resume.personal && resume.personal.title) || '',
    resume.summary || '',
  ];
  for (const job of resume.experience || []) {
    parts.push(job.role, job.company, ...(job.bullets || []));
  }
  for (const s of resume.skills || []) parts.push(s.category, s.items);
  for (const p of resume.projects || []) parts.push(p.name, p.tagline, ...(p.bullets || []));
  for (const c of resume.certifications || []) parts.push(c.name, c.issuer);
  for (const e of resume.education || []) parts.push(e.degree, e.institution, e.detail);
  return parts.filter(Boolean).join('\n');
}

/**
 * Every rewritable bullet in the tailored résumé, tagged with where it lives.
 * Project bullets are included because they are now rewritten too, and a weak or
 * bloated bullet reads exactly as badly under "Projects" as under a job.
 */
function allBullets(resume) {
  const out = [];
  (resume.experience || []).forEach((job, i) => {
    (job.bullets || []).forEach((text, j) => {
      out.push({ text: String(text), kind: 'experience', job: `${job.role} @ ${job.company}`, entryIndex: i, index: j });
    });
  });
  (resume.projects || []).forEach((proj, i) => {
    (proj.bullets || []).forEach((text, j) => {
      out.push({ text: String(text), kind: 'project', job: `Project: ${proj.name}`, entryIndex: i, index: j });
    });
  });
  return out;
}

// ── Integrity ────────────────────────────────────────────────────────────────

/**
 * Verify that nothing outside the mutable surface changed. Returns a list of
 * human-readable violations — empty means the safety guarantee held.
 */
function integrityIssues(original, tailored) {
  const issues = [];
  if (!original || !tailored) return ['Cannot verify integrity: missing the base or tailored résumé.'];

  for (const key of ['meta', 'personal', 'education']) {
    if (!eq(original[key], tailored[key])) issues.push(`"${key}" was modified — it must be identical to the base résumé.`);
  }

  // Experience: identity fields per entry must match, only bullets may differ.
  const oExp = original.experience || [];
  const tExp = tailored.experience || [];
  if (oExp.length !== tExp.length) {
    issues.push(`Experience count changed (${oExp.length} → ${tExp.length}).`);
  } else {
    oExp.forEach((o, i) => {
      const t = tExp[i] || {};
      for (const f of ['role', 'company', 'location', 'startDate', 'endDate']) {
        if (!eq(o[f], t[f])) issues.push(`Experience #${i + 1}: "${f}" changed ("${o[f]}" → "${t[f]}").`);
      }
      const ob = (o.bullets || []).length;
      const tb = (t.bullets || []).length;
      if (tb > ob) issues.push(`Experience #${i + 1} (${o.role}): ${tb - ob} bullet(s) invented.`);
    });
  }

  // Skills / projects / certifications: the same set must still be present, and
  // each item's protected content unchanged. Order is deliberately NOT checked —
  // resequencing by relevance is a tailoring decision, dropping an item is not.
  const setCheck = (name, oArr = [], tArr = [], keyOf, cmp) => {
    if (oArr.length !== tArr.length) {
      issues.push(`${name} count changed (${oArr.length} → ${tArr.length}).`);
      return;
    }
    for (const o of oArr) {
      const t = tArr.find((x) => keyOf(x) === keyOf(o));
      if (!t) issues.push(`${name}: "${keyOf(o)}" is missing from the tailored résumé.`);
      else if (!cmp(o, t)) issues.push(`${name}: "${keyOf(o)}" had its content changed.`);
    }
  };
  setCheck('Skills', original.skills, tailored.skills, (s) => s.category, (a, b) => eq(a.items, b.items));
  // A certification is a credential someone else issued: the title, the issuer,
  // the dates and the verification URL are not ours to reword, only to reorder.
  setCheck('Certifications', original.certifications, tailored.certifications, (c) => c.name,
    (a, b) => eq(a.issuer, b.issuer) && eq(a.startDate, b.startDate) && eq(a.endDate, b.endDate) && eq(a.url, b.url));
  // Projects keep their identity — name, tagline, link — while the bullets are
  // rewritable, capped at the source count exactly as experience bullets are.
  setCheck('Projects', original.projects, tailored.projects, (p) => p.name,
    (a, b) => eq(a.tagline, b.tagline) && eq(a.url, b.url));
  for (const o of original.projects || []) {
    const t = (tailored.projects || []).find((x) => x.name === o.name);
    if (!t) continue;
    const ob = (o.bullets || []).length;
    const tb = (t.bullets || []).length;
    if (tb > ob) issues.push(`Project "${o.name}": ${tb - ob} bullet(s) invented.`);
  }

  return issues;
}

// ── Narrative voice ──────────────────────────────────────────────────────────

const THIRD_PERSON_EN = /\b(he|she|his|hers?|him|himself|herself)\b/i;
const CANDIDATE_REF_EN = /\b(the candidate|the applicant|this candidate)\b/i;

/**
 * A résumé is written BY the person it describes: implied first person ("Builds…", "Engineer who…")
 * or, if asked for, "I". It is never written ABOUT them. The tailor's own planning stage reasons about
 * the candidate in the third person, and the summary is told to open on that plan, so "M. Awais builds…"
 * and "He designs…" leak straight onto the page unless this catches it (the cover-letter bot has the
 * same guard for the same reason). Names are checked everywhere; pronouns only in the summary, where a
 * "he/she" can only refer to the candidate — a bullet may legitimately mention someone else.
 *
 * @returns {string[]} violations, empty when the voice is right
 */
function voiceCheck(tailored, lang = 'en') {
  const out = [];
  const nameTokens = String((tailored.personal && tailored.personal.name) || '')
    .toLowerCase().split(/[^\p{L}]+/u).filter((t) => t.length >= 3);
  const nameRe = nameTokens.length ? new RegExp(`\\b(${nameTokens.join('|')})\\b`, 'iu') : null;

  const fields = [{ where: 'summary', text: tailored.summary || '' }];
  for (const j of tailored.experience || []) (j.bullets || []).forEach((b, i) => fields.push({ where: `${j.role} bullet ${i + 1}`, text: b }));
  for (const p of tailored.projects || []) (p.bullets || []).forEach((b, i) => fields.push({ where: `${p.name} bullet ${i + 1}`, text: b }));

  for (const f of fields) {
    const m = nameRe && f.text.match(nameRe);
    if (m) out.push(`${f.where}: names the candidate (“${m[0]}”) — a résumé is written by the person, never about them`);
    if (lang === 'en') {
      const c = f.text.match(CANDIDATE_REF_EN);
      if (c) out.push(`${f.where}: refers to “${c[0]}” in the third person`);
      if (f.where === 'summary') {
        const p = f.text.match(THIRD_PERSON_EN);
        if (p) out.push(`summary: third-person pronoun “${p[0]}” — write it as the candidate`);
      }
    }
  }
  return out;
}

// ── Identity claims ──────────────────────────────────────────────────────────

// Occupations a summary can claim to BE. "engineer"/"developer" are here too: they pass only when a title
// on the résumé already uses them.
const OCCUPATION_NOUNS = ['specialist', 'officer', 'manager', 'coordinator', 'writer', 'editor', 'marketer', 'teacher', 'trainer',
  'analyst', 'designer', 'strategist', 'consultant', 'executive', 'administrator', 'assistant', 'representative', 'advisor',
  'copywriter', 'journalist', 'educator', 'scientist', 'architect', 'developer', 'engineer', 'programmer', 'technician', 'director'];
// "<field> professional" — a generic "detail-oriented professional" is harmless; "communications professional" is a claim.
const FIELD_WORDS = ['communications', 'communication', 'marketing', 'sales', 'education', 'teaching', 'writing', 'media', 'content',
  'customer', 'administrative', 'operations', 'programme', 'program', 'project', 'finance', 'legal', 'creative', 'hr', 'journalism'];

/**
 * A tailored summary may reframe what the candidate did; it may not rename who they are. Opening with
 * "Communications professional…" for a communications job when every title on the résumé is engineering
 * is the single most checkable lie in an application — the first interview question exposes it.
 * The opening words are compared with the titles the résumé itself carries (job titles + headline).
 *
 * @returns {string[]} the occupations claimed that the résumé does not show
 */
function identityClaims(tailored, original) {
  const src = original || tailored;
  const titleWords = new Set(
    [(src.personal && src.personal.title) || '', ...((src.experience || []).map((j) => j.role)), ...((src.education || []).map((e) => e.degree))]
      .join(' ').toLowerCase().split(/[^\p{L}]+/u).filter(Boolean)
  );
  // "engineering" in a degree is not a claim to be an engineer by trade, but the headline/roles carry that.
  const opening = String(tailored.summary || '').toLowerCase().split(/[^\p{L}-]+/u).filter(Boolean).slice(0, 9);
  const claims = [];
  opening.forEach((w, i) => {
    if (OCCUPATION_NOUNS.includes(w) && !titleWords.has(w)) claims.push(`${opening[i - 1] ? opening[i - 1] + ' ' : ''}${w}`);
    if (w === 'professional' && i > 0 && FIELD_WORDS.includes(opening[i - 1]) && !titleWords.has(opening[i - 1])) claims.push(`${opening[i - 1]} professional`);
  });
  return [...new Set(claims)];
}

// ── Provenance guards ────────────────────────────────────────────────────────

/** Tokens shaped like a technology name: ACRONYM, camelCase, dotted, C++/C#. */
const TECHY = /^(?:[A-Z]{2,}[\w.+#-]*|[A-Za-z]+[A-Z][\w.+#-]*|[A-Za-z][\w-]*\.(?:js|ts|py|net|io|ai|sh|jsx|tsx)|[A-Za-z]\+\+|[A-Za-z]#)$/;

/** A plain capitalised word — Svelte, Kafka, Google. Only meaningful mid-sentence. */
const PROPER = /^[A-Z][a-z]{2,}$/;

/**
 * Languages where a mid-sentence capital carries no signal at all, because the
 * language capitalises every common noun.
 *
 * German is the case in this project, and it is not a small one: without this,
 * "Systemen", "Teams", "Integrationen" and "Datenbankoperationen" are all
 * reported as invented technologies, auditFails() goes true on the untouched
 * base résumé, and every German run burns its entire pass budget chasing a
 * violation no rewrite can clear.
 *
 * The cost is real and worth stating: TECHY still catches acronyms, camelCase
 * and dotted names in any language, but a single-capital product name — Kafka,
 * Svelte, Django — is no longer detectable in German prose. Prevention covers
 * that gap instead of detection: postingTermsToAvoid() reads the posting in
 * English mode and hands the writer those exact strings as a hard ban before it
 * drafts, so the high-risk path (quietly adopting the posting's stack) is closed
 * in German too. What is lost is only the second, post-hoc net.
 */
const CAPITALISES_NOUNS = new Set(['de']);

/**
 * Every term the rewrite *claims*: technology-shaped tokens wherever they appear,
 * plus plain capitalised words that are not the first word of their sentence.
 *
 * The mid-sentence rule is what catches the common case. Most invented
 * technologies are ordinary capitalised words — "Svelte", "Kubernetes", "Django"
 * — which no camelCase or acronym pattern would ever match, and a model that has
 * just read the posting is exactly the thing likely to name one. Sentence-initial
 * words are exempt because every bullet starts with a capital verb.
 *
 * Compound tokens are split on "/" and "-" so a rephrasing ("CRM-driven" →
 * "CRM-focused") is not mistaken for a new claim.
 *
 * @param {boolean} properNouns  whether a mid-sentence capital is evidence of a
 *   claim. False for noun-capitalising languages — see CAPITALISES_NOUNS.
 */
function claimTokens(text, properNouns = true) {
  const out = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      const words = sentence.trim().split(/\s+/).filter(Boolean);
      words.forEach((word, i) => {
        const bare = word.replace(/^[^\w]+|[^\w.+#]+$/g, '');
        if (!bare) return;
        for (const part of bare.split(/[/-]/)) {
          const p = part.replace(/[.,;:)]+$/, '');
          if (p.length < 2) continue;
          if (TECHY.test(p) || (properNouns && i > 0 && PROPER.test(p))) out.add(p);
        }
      });
    }
  }
  return out;
}

/** Function words never contribute a letter to a spelled-out acronym. */
const ACRONYM_STOPWORDS = new Set([
  'a', 'an', 'and', 'the', 'of', 'for', 'with', 'to', 'in', 'on', 'at', 'by', 'or', 'as', 'from',
]);

/**
 * Acronyms the base résumé genuinely spells out, so that "exploratory data
 * analysis" legitimises "EDA" and "Model Context Protocol" legitimises "MCP".
 * Abbreviating something you already claim is not a new claim.
 *
 * The expansion has to be a real phrase, which is much narrower than "any run of
 * words". Splitting on non-letters alone merges straight across commas and full
 * stops, and a résumé is long enough that nearly every short acronym can then be
 * manufactured out of unrelated neighbours: "Slack API, Python" yields SAP, and
 * silently exempts the one term a candidate with no SAP experience must never be
 * allowed to claim. So candidates are taken inside a punctuation-delimited
 * phrase only, and the run must be consistently cased — a spelled-out technical
 * term is either a proper-noun phrase ("Model Context Protocol") or plain prose
 * ("exploratory data analysis"), never the mixture that "scalable AI powered" is.
 */
function acronymsIn(text) {
  const out = new Set();
  // A comma, full stop, slash or bracket ends the phrase, exactly as it ends the
  // term — anything else lets neighbours that were never a phrase spell a word.
  for (const phrase of String(text || '').split(/[^A-Za-z\s]+|\r?\n/)) {
    const words = phrase.split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      let acc = '';
      let capitalised = null;
      for (let n = 0; n < 5 && i + n < words.length; n++) {
        const word = words[i + n];
        const isCap = /^[A-Z]/.test(word);
        if (capitalised === null) capitalised = isCap;
        if (isCap !== capitalised || ACRONYM_STOPWORDS.has(word.toLowerCase())) break;
        acc += word[0].toUpperCase();
        if (acc.length >= 2) out.add(acc);
      }
    }
  }
  return out;
}

/**
 * Umbrella terms that specific evidence in the base résumé genuinely entails.
 *
 * The direction is the whole point, and it only runs one way: **the general may
 * be inferred from the specific, never the specific from the general.** A résumé
 * listing MERN, Node.js, React and TypeScript has unambiguously claimed
 * JavaScript — naming the language is a summary of the evidence, not a new
 * claim. The reverse ("knows JavaScript" ⇒ "knows React") is exactly the
 * fabrication this module exists to catch, so no entry ever points that way.
 *
 * Without this, the guard flags the umbrella term as an invented technology and
 * marks it *critical*, which forces a rewrite the model cannot satisfy: the word
 * is both banned and the honest way to describe what the candidate does. Runs
 * burn their whole pass budget with the score pinned in place.
 *
 * Keys are single tokens because that is what `claimTokens` produces — it splits
 * on whitespace, "/" and "-", so a multi-word key like "machine learning" could
 * never match and is not worth listing. Entries that plain containment already
 * resolves ("SQL" inside "PostgreSQL", "Git" inside "GitHub") are left out too:
 * this table covers only what substring matching cannot reach.
 */
const IMPLIED_BY = {
  javascript: ['node.js', 'nodejs', 'react', 'express', 'next.js', 'nuxt', 'vue', 'angular',
    'svelte', 'jquery', 'typescript', 'mern', 'es6', 'ecmascript', 'npm', 'webpack'],
  html: ['react', 'vue', 'angular', 'svelte', 'next.js', 'jsx', 'tailwind', 'bootstrap'],
  css: ['tailwind', 'bootstrap', 'sass', 'styled-components', 'material-ui', 'chakra'],
  nosql: ['mongodb', 'dynamodb', 'cassandra', 'couchdb', 'firestore', 'firebase'],
  python: ['pandas', 'numpy', 'django', 'flask', 'fastapi', 'scikit-learn', 'pytorch', 'keras'],
  linux: ['bash', 'ubuntu', 'debian', 'shell scripting'],
  containerization: ['docker', 'kubernetes', 'k8s'],
  containers: ['docker', 'kubernetes', 'k8s'],
};

/** Is this term an umbrella the base résumé's own stack already entails? */
function impliedByBase(term, baseNorm) {
  const evidence = IMPLIED_BY[normalize(term)];
  return Boolean(evidence) && evidence.some((e) => baseNorm.includes(normalize(e)));
}

/**
 * Prefix matches that look morphological but are separate claims. "Java" is not
 * evidenced by "JavaScript" — different language, and the single most common way
 * a résumé overstates itself.
 */
const NEVER_EXTENDS = { java: ['javascript'], type: ['typescript'], react: ['reactive'] };

/** Base-résumé tokens with their original casing — the evidence `baseClaims` reads. */
const baseTokens = (text) => String(text || '').split(/[\s,;:()[\]{}"'’]+/).filter(Boolean);

/** "React.js" and "React" are the same claim; so are "Node" and "Node.js". */
const alias = (s) => normalize(s).replace(/\.js$/, '');

/**
 * Does the base résumé genuinely claim this term?
 *
 * Raw substring containment fails in both directions at once. It is too generous
 * — "scalable" vouches for Scala, "MongoDB" vouches for Go — letting real
 * fabrications through the one guard meant to stop them. Yet it still has to
 * accept "RESTful" as evidence for REST and "PostgreSQL" for Postgres, so it
 * cannot simply be tightened to exact matching either.
 *
 * Casing is the discriminator that separates the two: a résumé writes its
 * technologies capitalised (RESTful, PostgreSQL, Node.js) and its prose in
 * lowercase (scalable, ongoing, reactive). So an exact token match always
 * counts, while a prefix extension counts only when the containing token is
 * itself capitalised — and never when it is a known false friend.
 */
function baseClaims(term, tokens) {
  const t = normalize(term);
  if (!t) return false;
  const shadows = NEVER_EXTENDS[t] || [];
  return tokens.some((tok) => {
    const low = normalize(tok);
    if (low === t) return true;                                  // an outright claim
    if (!low.startsWith(t) || shadows.includes(low)) return false;
    return /^[A-Z]/.test(tok);                                   // REST → RESTful
  });
}

/**
 * Terms the rewrite introduced that the base résumé never mentions. Three
 * allowances keep honest rewording out of the results: the casing-aware
 * containment test above, the acronym expansion, and the implication table.
 */
function unsupportedTerms(narrative, original, lang = 'en') {
  const baseText = resumeFullText(original);
  const baseNorm = normalize(baseText);
  const tokens = baseTokens(baseText);
  const acronyms = acronymsIn(baseText);
  return [...claimTokens(narrative, !CAPITALISES_NOUNS.has(lang))].filter((t) => {
    if (baseClaims(t, tokens)) return false;
    if (/^[A-Z]{2,5}$/.test(t) && acronyms.has(t)) return false;
    if (impliedByBase(t, baseNorm)) return false;
    return true;
  });
}

/**
 * Every technology the POSTING names that the base résumé does not — computed
 * before a single word is written, and handed to the writer as a hard ban list.
 *
 * Catching an invented technology after the fact costs a whole revision pass and
 * the model tends to re-add it anyway: the posting demands "JavaScript", the
 * résumé says React and Node.js, and the model decides that is close enough.
 * Naming the exact forbidden strings up front prevents the claim instead of
 * spending the pass budget chasing it.
 *
 * Deliberately stays in English proper-noun mode whatever language the résumé is
 * in: this reads the POSTING, which is where the dangerous names live, and
 * over-banning here costs a synonym while under-banning costs the interview.
 */
function postingTermsToAvoid(jobDesc, decode, original) {
  const postingText = [
    jobDesc || '',
    ...((decode && decode.atsKeywords) || []),
    ...((decode && decode.mustHaves) || []),
    ...((decode && decode.niceToHaves) || []),
  ].join('\n');
  const banned = new Set(unsupportedTerms(postingText, original));

  // Stricter than the post-hoc audit on exactly one point: an acronym the
  // POSTING is pushing is banned unless the résumé writes it out literally.
  // The audit exempts any acronym the résumé spells out, which is the right call
  // when judging a finished draft — but far too generous for a ban list, because
  // "AWS Certified Solutions Architect Professional" spells SAP, and the one
  // thing an SAP posting must never do is talk the writer into claiming SAP.
  // A false positive costs a synonym; a false negative costs the interview.
  const literal = new Set(baseTokens(resumeFullText(original)).map(normalize));
  for (const term of claimTokens(postingText)) {
    if (/^[A-Z]{2,5}$/.test(term) && !literal.has(normalize(term))) banned.add(term);
  }
  return [...banned];
}

// ── Audit ────────────────────────────────────────────────────────────────────

/**
 * Audit a tailored résumé against the base résumé and the target posting.
 *
 * @param {object} tailored  the merged, render-ready résumé
 * @param {object} ctx
 *   original      object   – the base résumé it was derived from (required)
 *   atsKeywords   string[] – exact phrases from the posting (decode stage)
 *   keywordPlan   object[] – [{ keyword, supported }] from the fit stage; only
 *                            `supported` keywords may legitimately be woven in
 *   bulletWords   number   – max words per bullet before it reads as a paragraph
 *   summaryWords  number   – max words for the professional summary. Omit to
 *                            derive it: scaled for the language, and never
 *                            stricter than the base résumé's own summary, since
 *                            tailoring should never make the summary longer.
 *   lang          string   – craft heuristics (weak openers) are English-only
 * @returns {object} audit report
 */
function auditResume(tailored, ctx = {}) {
  const {
    original, atsKeywords = [], keywordPlan = [], intel = null,
    bulletWords = 34, lang = 'en', trimFloor = 0.6,
  } = ctx;
  const summaryWords = ctx.summaryWords || Math.max(
    Math.round(SUMMARY_WORDS_EN * (VERBOSITY[lang] || 1)),
    countWords((original && original.summary) || '')
  );

  const narrative = resumeNarrative(tailored);
  const narrNorm = normalize(narrative);
  const bullets = allBullets(tailored);

  // ── Keywords: the full document is what an ATS scans; the narrative is what
  //    the tailor actually controls. Reporting both prevents pointless stuffing
  //    of keywords the skills section already covers.
  //
  // With hiring intelligence the match is alias-aware ("Postgres" satisfies "PostgreSQL") and
  // fair: only terms the résumé can honestly show are expected, so structural gaps are reported
  // separately and never counted against the draft — a rewrite cannot close them, and asking it
  // to is what burned revision passes in earlier runs.
  const fullText = resumeFullText(tailored);
  const keywords = intel ? intelCoverage(intel, fullText) : keywordCoverage(fullText, atsKeywords);
  const narrativeKeywords = intel ? intelCoverage(intel, narrative) : keywordCoverage(narrative, atsKeywords);

  // Keywords the résumé genuinely supports but that still do not appear anywhere —
  // the only ones worth another pass. With intel that is the heavy (tier A) terms; without
  // it, whatever the fit stage planned.
  let missingSupported;
  if (intel) {
    const heavy = new Set(intel.terms.filter((t) => t.tier === 'A' && t.reach === 'ready').map((t) => t.surface));
    missingSupported = keywords.missing.filter((k) => heavy.has(k));
  } else {
    const planned = keywordPlan.filter((k) => k && k.supported !== false).map((k) => k.keyword || k);
    missingSupported = planned.filter((k) => keywords.missing.includes(k));
  }
  // The top of the page is what both the recruiter and the parser weigh most.
  const summaryMissing = intel && lang === 'en' ? summaryMisses(intel, tailored.summary || '') : [];

  // ── Provenance ──
  const supportedNumbers = numbersIn(JSON.stringify(original || {}));
  const unsupportedNumbers = [...numbersIn(narrative)].filter((n) => {
    if (supportedNumbers.has(n)) return false;
    // Single digits ("3 teams") read as rhetorical. Anything larger on a résumé
    // is a claim — "12 years of experience" is exactly what must be caught.
    if (/^\d$/.test(n)) return false;
    if (/^(19|20)\d{2}$/.test(n)) return false;     // years
    return true;
  });
  const newTerms = original ? unsupportedTerms(narrative, original, lang) : [];

  // ── Integrity ──
  const integrity = integrityIssues(original, tailored);

  // ── Bullet craft (English heuristics only) ──
  const weakBullets = [];
  const longBullets = [];
  const vagueBullets = [];
  const firstWords = new Map();

  for (const b of bullets) {
    const n = normalize(b.text);
    const words = countWords(b.text);
    if (lang === 'en') {
      const weak = WEAK_OPENERS.find((w) => n.startsWith(w));
      if (weak) weakBullets.push(`${b.job} #${b.index + 1}: starts with "${weak}"`);
      const vague = VAGUE.find((v) => n.includes(v));
      if (vague) vagueBullets.push(`${b.job} #${b.index + 1}: vague quantifier "${vague}"`);
    }
    if (words > bulletWords) longBullets.push(`${b.job} #${b.index + 1}: ${words} words (max ${bulletWords})`);
    const first = n.split(' ')[0];
    if (first) firstWords.set(first, (firstWords.get(first) || 0) + 1);
  }

  const repeatedOpeners = [...firstWords.entries()]
    .filter(([, n]) => n >= 3)
    .map(([w, n]) => `"${w}" opens ${n} bullets`);

  // ── Dropped content: compressing a low-relevance job is a legitimate tailoring
  //    move, but silently deleting most of the résumé is a failure, not a choice.
  const droppedBullets = [];
  let originalBulletCount = 0;
  const countDrops = (oArr, tArr, find, label) => {
    (oArr || []).forEach((o, i) => {
      const t = find(tArr || [], o, i);
      const ob = (o.bullets || []).length;
      const tb = t ? (t.bullets || []).length : 0;
      originalBulletCount += ob;
      if (tb < ob) droppedBullets.push(`${label(o)}: ${ob} → ${tb} bullets`);
    });
  };
  // Experience keeps its order, so position is the match. Projects are
  // resequenced by relevance, so position means nothing there — match by name.
  countDrops(original && original.experience, tailored.experience,
    (arr, _o, i) => arr[i], (o) => `${o.role} @ ${o.company}`);
  countDrops(original && original.projects, tailored.projects,
    (arr, o) => arr.find((x) => x.name === o.name), (o) => `Project: ${o.name}`);
  const heavyTrim = originalBulletCount > 0 && bullets.length < originalBulletCount * trimFloor;

  // ── Stuffing: the same keyword hammered in repeatedly reads as spam to a human
  //    even when it pleases the filter.
  const stuffed = keywords.matched.filter((k) => {
    const nk = normalize(k);
    if (nk.length < 4) return false;
    const hits = narrNorm.split(nk).length - 1;
    return hits >= 4;
  });

  const summaryWordCount = countWords(tailored.summary || '');

  return {
    integrity,
    summaryWordCount,
    summaryBudget: summaryWords,
    summaryOverBudget: summaryWordCount > summaryWords,
    bulletCount: bullets.length,
    originalBulletCount,
    heavyTrim,
    keywords,
    narrativeKeywords,
    missingSupported,
    summaryMissing,
    unsupportedNumbers,
    newTerms,
    weakBullets,
    longBullets,
    vagueBullets,
    repeatedOpeners,
    droppedBullets,
    stuffed,
    voiceViolations: voiceCheck(tailored, lang),
    identityClaims: lang === 'en' ? identityClaims(tailored, original) : [],
  };
}

/** Render the audit as a compact block to paste into the critic's prompt. */
function auditToPrompt(a) {
  const lines = [
    `Summary length: ${a.summaryWordCount} words (budget ${a.summaryBudget})${a.summaryOverBudget ? ' — OVER, must be cut' : ' — ok'}`,
    `Rewritable bullets (experience + projects): ${a.bulletCount} (base résumé has ${a.originalBulletCount})`,
  ];
  if (a.heavyTrim)
    lines.push(
      'TOO MUCH CONTENT REMOVED: more than 40% of the base résumé\'s bullets are gone. Restore the ones ' +
      'that still carry relevant evidence — compressing a low-relevance job is fine, gutting it is not.'
    );
  if (a.keywords.total) {
    lines.push(
      `ATS keyword coverage (whole résumé): ${a.keywords.coveragePct}% (${a.keywords.matched.length}/${a.keywords.total})`,
      `Keyword coverage in the rewritten summary + bullets: ${a.narrativeKeywords.coveragePct}%`
    );
    if (a.keywords.missing.length) lines.push(`Supported by the résumé but not on the page: ${a.keywords.missing.join(', ')}`);
    if (a.keywords.unreachable && a.keywords.unreachable.length)
      lines.push(
        `STRUCTURAL GAPS (the résumé cannot honestly show these — do NOT add, claim or chase them): ${a.keywords.unreachable.join(', ')}`
      );
    if (a.summaryMissing && a.summaryMissing.length)
      lines.push(
        `The heaviest supported terms are missing from the top of the page — they belong in the summary's first two sentences: ${a.summaryMissing.join(', ')}`
      );
    if (a.missingSupported.length)
      lines.push(
        `MISSING BUT GENUINELY SUPPORTED (the candidate has this experience — it must appear): ${a.missingSupported.join(', ')}`
      );
  }
  if (a.voiceViolations && a.voiceViolations.length)
    lines.push(
      `WRONG NARRATIVE VOICE (critical — the candidate signs this résumé): ${a.voiceViolations.join(' | ')}. ` +
      'Rewrite in the candidate\'s own voice: implied first person with no name and no he/she (e.g. "AI Automation Engineer who builds…", "Designs…").'
    );
  if (a.identityClaims && a.identityClaims.length)
    lines.push(
      `CLAIMS AN OCCUPATION THE RÉSUMÉ DOES NOT SHOW (critical): “${a.identityClaims.join('”, “')}”. Open the summary with the candidate\'s real title ` +
      '(the one on the résumé), then reframe what they did in the target role\'s terms — never rename who they are.'
    );
  if (a.integrity.length) lines.push(`INTEGRITY VIOLATIONS (critical): ${a.integrity.join(' | ')}`);
  if (a.unsupportedNumbers.length)
    lines.push(`UNVERIFIED NUMBERS (not in the base résumé — remove or restate): ${a.unsupportedNumbers.join(', ')}`);
  if (a.newTerms.length)
    lines.push(`TECHNOLOGIES NOT IN THE BASE RÉSUMÉ (the candidate never claimed these — remove): ${a.newTerms.join(', ')}`);
  if (a.weakBullets.length) lines.push(`WEAK OPENERS: ${a.weakBullets.join(' | ')}`);
  if (a.longBullets.length) lines.push(`OVER-LONG BULLETS: ${a.longBullets.join(' | ')}`);
  if (a.vagueBullets.length) lines.push(`VAGUE QUANTIFIERS: ${a.vagueBullets.join(' | ')}`);
  if (a.repeatedOpeners.length) lines.push(`REPETITIVE BULLET OPENERS: ${a.repeatedOpeners.join(', ')}`);
  if (a.droppedBullets.length) lines.push(`BULLETS DROPPED vs the base résumé: ${a.droppedBullets.join(' | ')}`);
  if (a.stuffed.length) lines.push(`KEYWORD STUFFING (repeated 4+ times): ${a.stuffed.join(', ')}`);
  return lines.join('\n');
}

/** True when the mechanical checks alone are enough to demand another pass. */
function auditFails(a) {
  return Boolean(
    a.integrity.length ||
      (a.voiceViolations && a.voiceViolations.length) ||
      (a.identityClaims && a.identityClaims.length) ||
      a.unsupportedNumbers.length ||
      a.newTerms.length ||
      a.weakBullets.length ||
      a.stuffed.length ||
      a.heavyTrim ||
      a.summaryOverBudget ||
      a.longBullets.length ||
      a.missingSupported.length ||
      (a.summaryMissing && a.summaryMissing.length >= 2) ||
      (a.keywords.total >= 5 && a.keywords.coveragePct < 55)
  );
}

module.exports = {
  auditResume, auditToPrompt, auditFails,
  integrityIssues, resumeNarrative, resumeFullText, allBullets,
  postingTermsToAvoid, unsupportedTerms,
  WEAK_OPENERS, MUTABLE,
};
