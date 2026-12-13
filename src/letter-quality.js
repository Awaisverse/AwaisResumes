/**
 * letter-quality.js – Deterministic, zero-cost checks on a drafted letter.
 *
 * Why this exists: asking a model "did you cover the keywords?" or "did you
 * invent any numbers?" gets you a guess. Computing it in JS gets you the truth.
 * The audit runs before the critique stage and is fed INTO it, so the critic
 * reasons over measured facts instead of impressions — which is both cheaper
 * and far more reliable than a second opinion from the same model.
 *
 * Checks:
 *   • word count vs the target budget
 *   • ATS keyword coverage (which of the job's exact phrases actually appear)
 *   • clichés / filler openers that make a letter read like every other one
 *   • formatting that breaks ATS parsers (markdown, bullets, headings)
 *   • numbers that trace to neither the résumé nor the research — the
 *     hallucination guard: every figure must be attributable to a source
 *   • narrative voice — a cover letter is signed by the candidate, so it must
 *     read "I built", never "Awais built" or "the candidate has". The strategy
 *     stage necessarily talks ABOUT the applicant in the third person, and that
 *     phrasing leaks into the draft unless something catches it.
 *
 * The string-measuring primitives live in text-metrics.js, shared with the
 * résumé audit so both features count words and keywords identically.
 */

const { normalize, countWords, keywordCoverage, numbersIn } = require('./text-metrics');
const { intelCoverage, summaryMisses } = require('./hiring-intel');

// Openers and phrases that appear in a large share of cover letters. Presence
// isn't fatal, but each one costs the letter its distinctiveness.
const CLICHES = [
  'i am writing to apply',
  'i am writing to express',
  'i would like to apply',
  'please find attached',
  'please find enclosed',
  'i believe i am the perfect candidate',
  'i am the ideal candidate',
  'perfect fit for this role',
  'team player',
  'think outside the box',
  'hit the ground running',
  'wealth of experience',
  'proven track record',
  'passionate about technology',
  'i am excited about the opportunity to',
  'thank you for your time and consideration',
  'i look forward to hearing from you at your earliest convenience',
  'dynamic and results-driven',
  'self-starter',
  'go-getter',
  'detail-oriented professional',
  'as you can see from my resume',
  'as you can see from my cv',
  'i feel that i would be a great asset',
];

// Markdown / list syntax that survives into a PDF and confuses ATS parsers.
const FORMATTING_PATTERNS = [
  { re: /^\s*[-*•]\s+/m, label: 'bullet list' },
  { re: /^\s*\d+[.)]\s+/m, label: 'numbered list' },
  { re: /^#{1,6}\s+/m, label: 'markdown heading' },
  { re: /\*\*[^*]+\*\*/, label: 'bold markdown' },
  { re: /\|.*\|/, label: 'table row' },
  { re: /\[[^\]]+\]\([^)]+\)/, label: 'markdown link' },
];

// Phrases that describe the applicant as a third party. In a letter they sign
// themselves, any of these is a drafting failure, not a style preference.
const SELF_REFERENCE = {
  en: ['the candidate', 'this candidate', 'the applicant', 'this applicant', 'the author of this letter'],
  fr: ['le candidat', 'la candidate', 'ce candidat', 'cette candidate', 'le postulant'],
  es: ['el candidato', 'la candidata', 'este candidato', 'esta candidata', 'el solicitante'],
  de: ['der kandidat', 'die kandidatin', 'dieser kandidat', 'der bewerber', 'die bewerberin'],
  ar: ['المرشح', 'هذا المرشح', 'المتقدم'],
};

// First-person markers, checked as whole tokens against normalized text.
// Arabic marks the first person with attached affixes rather than free pronouns,
// so it is deliberately absent: for `ar` we report null (not measurable) instead
// of guessing, and fall back to the name + self-reference checks, which work in
// every language because proper nouns stay untranslated across the résumé set.
const FIRST_PERSON = {
  en: ['i', 'my', 'me', 'mine', 'myself'],
  fr: ['je', 'j', 'mon', 'ma', 'mes', 'moi', 'mien'],
  es: ['yo', 'mi', 'mis', 'me', 'mí', 'mío', 'mía'],
  de: ['ich', 'mein', 'meine', 'meinen', 'meiner', 'meinem', 'mir', 'mich'],
};

const letterText = (letter) =>
  [letter.subject, letter.greeting, ...(letter.paragraphs || []), letter.signoff]
    .filter(Boolean)
    .join('\n\n');

/** The distinctive parts of a name — drops initials like "M." that match noise. */
function nameTokens(fullName) {
  return normalize(fullName)
    .split(' ')
    .filter((t) => t.length >= 3);
}

/**
 * Does the letter speak in the candidate's own voice?
 *
 * Only the body paragraphs are examined. The letterhead and the signature block
 * carry the name by design, and a subject line may legitimately repeat it — it
 * is the prose that must not.
 */
function voiceCheck(letter, { resume, lang = 'en' } = {}) {
  const body = (letter.paragraphs || []).filter((p) => String(p || '').trim()).join('\n\n');
  const normBody = normalize(body);
  const tokens = new Set(normBody.split(' '));

  const name = (resume && resume.personal && resume.personal.name) || '';
  const nameMentions = nameTokens(name).filter((t) => tokens.has(t));

  const selfReferences = (SELF_REFERENCE[lang] || SELF_REFERENCE.en)
    .filter((phrase) => normBody.includes(normalize(phrase)));

  const markers = FIRST_PERSON[lang];
  const firstPersonHits = markers ? markers.filter((m) => tokens.has(m)).length : null;

  const violations = [];
  if (nameMentions.length) {
    violations.push(
      `writes about the candidate by name in the body ("${nameMentions.join('", "')}") instead of "I"`
    );
  }
  if (selfReferences.length) {
    violations.push(`refers to the candidate in the third person: "${selfReferences.join('", "')}"`);
  }
  if (firstPersonHits === 0 && countWords(body) > 0) {
    violations.push('contains no first-person voice at all — the letter never says "I"');
  }

  return { nameMentions, selfReferences, firstPersonHits, violations };
}

/**
 * Audit a drafted letter.
 *
 * @param {object} letter    the letter JSON ({ subject, greeting, paragraphs, … })
 * @param {object} ctx
 *   atsKeywords   string[] – exact phrases the posting uses (from the decode stage)
 *   words         number   – target word budget
 *   resume        object   – the source résumé (for the number-provenance check)
 *   researchText  string   – the research brief (numbers here are also legitimate)
 *   lang          string   – cliché scanning only applies to English letters
 * @returns {object} audit report
 */
function auditLetter(letter, { atsKeywords = [], words = 320, resume, researchText = '', lang = 'en', intel = null } = {}) {
  const body = letterText(letter);
  const normText = normalize(body);

  const wordCount = countWords(body);

  // ── ATS keyword coverage ──
  // Alias-aware and fair when hiring intelligence is available: only terms the résumé can
  // honestly back are expected, and structural gaps are reported as not-to-chase.
  const keywords = intel ? intelCoverage(intel, body) : keywordCoverage(body, atsKeywords);
  // A skimming reader decides on the opening: the heaviest supported terms belong up front.
  const opening = (letter.paragraphs || []).slice(0, 2).join(' ');
  const openingMissing = intel && lang === 'en' ? summaryMisses(intel, opening) : [];

  // ── Clichés (English only — the lists don't transfer) ──
  const cliches = lang === 'en' ? CLICHES.filter((c) => normText.includes(c)) : [];

  // ── ATS-hostile formatting ──
  const formatting = FORMATTING_PATTERNS.filter((p) =>
    (letter.paragraphs || []).some((para) => p.re.test(String(para)))
  ).map((p) => p.label);

  // ── Number provenance: every figure must trace to the résumé or the research ──
  const supported = new Set([
    ...numbersIn(JSON.stringify(resume || {})),
    ...numbersIn(researchText),
  ]);
  const unsupportedNumbers = [...numbersIn(body)].filter((n) => {
    if (supported.has(n)) return false;
    // Bare small integers ("three years", "2 teams") and 4-digit years are
    // usually rhetorical rather than claimed metrics — don't cry wolf.
    if (/^\d{1,2}$/.test(n)) return false;
    if (/^(19|20)\d{2}$/.test(n)) return false;
    return true;
  });

  // ── Narrative voice: the letter must be written as "I", not about a third party ──
  const voice = voiceCheck(letter, { resume, lang });

  const paragraphs = (letter.paragraphs || []).filter((p) => String(p || '').trim());

  return {
    wordCount,
    wordBudget: words,
    overBudget: wordCount > words,
    wildlyOver: wordCount > words * 1.15,
    paragraphCount: paragraphs.length,
    longestParagraphWords: Math.max(0, ...paragraphs.map(countWords)),
    keywords,
    openingMissing,
    cliches,
    formatting,
    unsupportedNumbers,
    voice,
  };
}

/** Render the audit as a compact block to paste into the critic's prompt. */
function auditToPrompt(a) {
  const lines = [
    `Word count: ${a.wordCount} (budget ${a.wordBudget})${a.overBudget ? ' — OVER BUDGET, must be cut' : ' — within budget'}`,
    `Paragraphs: ${a.paragraphCount}; longest paragraph ${a.longestParagraphWords} words`,
  ];
  if (a.keywords.total) {
    lines.push(
      `ATS keyword coverage: ${a.keywords.coveragePct}% (${a.keywords.matched.length}/${a.keywords.total})`,
      a.keywords.missing.length
        ? `MISSING keywords (weave in only those the résumé genuinely supports): ${a.keywords.missing.join(', ')}`
        : 'All target keywords present.'
    );
    if (a.keywords.unreachable && a.keywords.unreachable.length)
      lines.push(`STRUCTURAL GAPS (the résumé cannot show these — do NOT add or claim them; at most one calm sentence): ${a.keywords.unreachable.join(', ')}`);
    if (a.openingMissing && a.openingMissing.length)
      lines.push(`The heaviest supported terms are missing from the first two paragraphs, where a skimmer decides: ${a.openingMissing.join(', ')}`);
  }
  if (a.voice && a.voice.violations.length) {
    lines.push(
      `WRONG NARRATIVE VOICE (critical — the candidate signs this letter): ${a.voice.violations.join(' | ')}. ` +
      'Every such sentence must be rewritten in the first person.'
    );
  }
  if (a.cliches.length) lines.push(`CLICHÉS DETECTED (rewrite these): ${a.cliches.join(' | ')}`);
  if (a.formatting.length) lines.push(`ATS-HOSTILE FORMATTING: ${a.formatting.join(', ')} — must be plain prose`);
  if (a.unsupportedNumbers.length)
    lines.push(
      `UNVERIFIED NUMBERS (not found in the résumé or the research — remove or replace): ${a.unsupportedNumbers.join(', ')}`
    );
  return lines.join('\n');
}

/** True when the mechanical checks alone are enough to demand another pass. */
function auditFails(a) {
  return Boolean(
    a.wildlyOver ||
      a.cliches.length ||
      a.formatting.length ||
      a.unsupportedNumbers.length ||
      (a.voice && a.voice.violations.length) ||
      (a.keywords.total >= 5 && a.keywords.coveragePct < 60)
  );
}

module.exports = {
  auditLetter, auditToPrompt, auditFails, letterText, voiceCheck, countWords,
  CLICHES, SELF_REFERENCE, FIRST_PERSON,
};
