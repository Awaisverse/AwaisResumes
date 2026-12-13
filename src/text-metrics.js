/**
 * text-metrics.js – Deterministic text measurements shared by the two quality
 * audits (letter-quality.js and resume-quality.js).
 *
 * Everything here is plain JS on plain strings: no model, no network, no cost.
 * That is the whole point. Asking a model "did you cover the keywords?" or
 * "did you invent that number?" returns a guess; computing it returns the truth,
 * and the truth is what we feed into the critique stage so the critic reasons
 * over facts instead of impressions.
 */

/** Lowercase, strip punctuation, collapse whitespace — for tolerant matching. */
const normalize = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s+#.-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Crude but effective suffix trim so "engineering" matches "engineer". */
function stem(word) {
  return word
    .replace(/(ing|ed|es|s)$/u, '')
    .replace(/(i)$/u, 'y');
}

const stemAll = (s) => normalize(s).split(' ').map(stem).join(' ');

const countWords = (s) => (String(s || '').trim().match(/\S+/g) || []).length;

/**
 * Does this keyword phrase appear in the text?
 * Exact-normalized first, then a stemmed pass so plural/tense variants count.
 */
function hasKeyword(normText, stemText, keyword) {
  const k = normalize(keyword);
  if (!k) return false;
  if (normText.includes(k)) return true;
  const ks = stemAll(keyword);
  return Boolean(ks) && stemText.includes(ks);
}

/**
 * Which of `keywords` actually appear in `text`.
 * @returns {{matched:string[], missing:string[], coveragePct:number|null, total:number}}
 */
function keywordCoverage(text, keywords = []) {
  const normText = normalize(text);
  const stemText = stemAll(text);
  const matched = [];
  const missing = [];
  for (const k of keywords) {
    (hasKeyword(normText, stemText, k) ? matched : missing).push(k);
  }
  return {
    matched,
    missing,
    coveragePct: keywords.length ? Math.round((matched.length / keywords.length) * 100) : null,
    total: keywords.length,
  };
}

/** Pull comparable numeric tokens (percentages, counts, money, years). */
function numbersIn(text) {
  const out = new Set();
  const matches = String(text || '').match(/\d[\d,.]*\s*(?:%|[kmb]\b|\+)?/gi) || [];
  for (const m of matches) {
    const cleaned = m.toLowerCase().replace(/[\s,]/g, '').replace(/\.$/, '');
    if (cleaned) out.add(cleaned);
  }
  return out;
}

module.exports = { normalize, stem, stemAll, countWords, hasKeyword, keywordCoverage, numbersIn };
