/**
 * hiring-intel.js – the thinking engine that runs BEFORE any model is asked to write.
 *
 * Both document pipelines used to start from "here is a posting, tailor to it". That
 * leaves the hard questions to the model's mood on the day: which requirements are
 * really mandatory, which wording the ATS will match literally, whether the résumé
 * can honestly satisfy a term, and whether the role is even winnable. This module
 * answers those deterministically, from the posting and the résumé, and hands the
 * answers to the model as ground truth:
 *
 *   1. READ     the posting by section (required / preferred / duties / noise) and weight
 *               every term by where it sits, how often it recurs and how hard it is pushed.
 *   2. CLASSIFY the role family and seniority, and parse the experience the posting asks
 *               for against the experience the résumé can honestly show.
 *   3. MAP      every term to the résumé: exact, equivalent (same thing, different words —
 *               safe to mirror), partial, related (adjacent — do NOT claim) or absent.
 *   4. SCREEN   hard knock-outs (clearance, citizenship, on-site, timezone, language) that
 *               no amount of good writing overcomes.
 *   5. PLAN     where each supported term must appear, which ATS and human-psychology
 *               rules apply to this family/level, and what past runs taught us.
 *
 * The rules themselves live in data/playbook.json so they can be tuned without code.
 * Nothing here calls a model, a network or a clock other than `today`.
 */

const fs = require('fs');
const path = require('path');
const { normalize, stemAll, countWords } = require('./text-metrics');

const ROOT = path.resolve(__dirname, '..');

// ── Playbook ─────────────────────────────────────────────────────────────────

let _playbook;
function playbook() {
  if (!_playbook) {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'playbook.json'), 'utf8'));
    raw.lexicon = raw.lexicon.map((e) => ({
      ...e,
      forms: [...new Set((e.a || []).map(normalize).filter(Boolean))],
      related: (e.r || []).map(normalize),
      strip: (e.s || []).map(normalize),
    }));
    _playbook = raw;
  }
  return _playbook;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WORD_CACHE = new Map();
const flat = (s) => s.replace(/-/g, ' ');
/** Boundary-anchored matcher over *normalised* text, tolerant of a plural suffix. */
function formRegex(form) {
  let re = WORD_CACHE.get(form);
  if (!re) {
    re = new RegExp(`(?:^|\\s)${esc(form)}(?:s|es)?(?=\\s|$)`, 'g');
    WORD_CACHE.set(form, re);
  }
  re.lastIndex = 0;
  return re;
}
// Hyphens are word separators for matching ("end-to-end" ≡ "end to end", "scikit-learn" ≡ "scikit learn").
const countForm = (normText, form) => (flat(normText).match(formRegex(flat(form))) || []).length;
const containsForm = (normText, form) => countForm(normText, form) > 0;

// ── Candidate side ───────────────────────────────────────────────────────────

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/** "Jan 2026" / "June 2026" / "22 Feb 2026" / "Present" → month index, or null. */
function monthIndex(s, today) {
  const str = String(s || '').trim();
  if (/^(present|current|now|ongoing)$/i.test(str)) return today.getFullYear() * 12 + today.getMonth();
  const m = str.match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{4})/);
  if (!m || MONTHS[m[1].toLowerCase()] === undefined) return null;
  return Number(m[2]) * 12 + MONTHS[m[1].toLowerCase()];
}

/** Union of employment intervals, in years — overlapping roles are not double counted. */
function professionalYears(resume, today = new Date()) {
  const spans = [];
  for (const job of (resume && resume.experience) || []) {
    const a = monthIndex(job.startDate, today);
    const b = monthIndex(job.endDate, today);
    if (a !== null && b !== null && b >= a) spans.push([a, b + 1]);
  }
  spans.sort((x, y) => x[0] - y[0]);
  let months = 0;
  let end = -Infinity;
  for (const [s, e] of spans) {
    if (s > end) { months += e - s; end = e; }
    else if (e > end) { months += e - end; end = e; }
  }
  return { months, years: Math.round((months / 12) * 10) / 10, parsed: spans.length };
}

/** Every searchable line of the résumé with where it lives, for evidence lookup. */
function corpusLines(resume) {
  const out = [];
  const add = (where, text) => { if (text && String(text).trim()) out.push({ where, text: String(text).trim() }); };
  const r = resume || {};
  add('Summary', r.summary);
  add('Title', r.personal && r.personal.title);
  for (const j of r.experience || []) {
    add(`Experience: ${j.role}`, `${j.role} ${j.company}`);
    (j.bullets || []).forEach((b) => add(`Experience: ${j.role}`, b));
  }
  for (const s of r.skills || []) {
    String(s.items || '').split(/,(?![^()]*\))/).forEach((i) => add(`Skills: ${s.category}`, i));
    add(`Skills: ${s.category}`, s.category);
  }
  for (const p of r.projects || []) {
    add(`Project: ${p.name}`, `${p.name} ${p.tagline || ''}`);
    (p.bullets || []).forEach((b) => add(`Project: ${p.name}`, b));
  }
  for (const c of r.certifications || []) add('Certifications', `${c.name} ${c.issuer || ''}`);
  for (const e of r.education || []) add('Education', `${e.degree} ${e.institution}`);
  return out.map((l) => ({ ...l, norm: normalize(l.text) }));
}

function buildCorpus(resume) {
  const lines = corpusLines(resume);
  return { lines, norm: lines.map((l) => l.norm).join(' \n ') };
}

/** First résumé line that evidences `form`, formatted for a prompt. */
function evidenceFor(corpus, form, strip = []) {
  for (const l of corpus.lines) {
    let n = l.norm;
    for (const s of strip) n = n.split(s).join(' ');
    if (containsForm(n, form)) {
      const t = l.text.length > 110 ? `${l.text.slice(0, 107)}…` : l.text;
      return `${l.where} — "${t}"`;
    }
  }
  return null;
}

// ── Posting side ─────────────────────────────────────────────────────────────

const SECTION_RES = [
  ['preferred', /(nice[- ]to[- ]have|preferred|bonus|desirable|good to have|extra points|a plus\b|would be (a )?(great|nice|plus)|ideally)/i],
  ['legal', /(equal opportunity|eeo\b|privacy (notice|policy)|how to apply|application process|disclaimer|accommodation)/i],
  ['perks', /(benefits|perks|we offer|what we offer|compensation|salary|pay range|why you('|’)?ll love|what('|’)?s in it for)/i],
  ['duties', /(responsibilit|what you('|’)?ll do|what you will do|about the role|the role\b|your role|day[- ]to[- ]day|duties|in this role|key tasks|what you('|’)?ll own|you will\b)/i],
  ['required', /(requirements?|qualifications?|what you('|’)?ll need|what you will need|what we('|’)?re looking for|looking for|must[- ]have|you have|you('|’)?ll bring|about you|who you are|your profile|minimum|essential|mandatory|what you bring|skills)/i],
  ['about', /(about (us|the company|the team)|who we are|our (mission|story|team)|company overview|overview|why join)/i],
];
const SECTION_FACTOR = { required: 1.5, duties: 1.0, body: 0.9, preferred: 0.6, about: 0.3, perks: 0, legal: 0 };
const PREFERRED_CUE = /(preferred|nice to have|bonus|is a plus|are a plus|a plus\b|desirable|ideally|would be (great|nice))/i;
const MUST_CUE = /(must|required|requires?\b|essential|mandatory|minimum|strong|proficien|expert|deep\b|solid|proven|hands[- ]on|extensive)/i;

const stripMarkup = (l) => l.replace(/^[\s>*#\-•·▪●○◦–—]+/, '').replace(/^\d{1,2}[.)]\s+/, '').replace(/[*_`]+/g, '').trim();

function headingSection(line) {
  const t = stripMarkup(line).replace(/[:：]\s*$/, '');
  if (!t || t.length > 70 || /[.!?]$/.test(t)) return null;
  if (t.split(/\s+/).length > 9) return null;
  for (const [name, re] of SECTION_RES) if (re.test(t)) return name;
  return null;
}

/** Split a posting into classified lines. */
function readPosting(jobDesc) {
  let raw = String(jobDesc || '').replace(/\r/g, '');
  let lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  // A pasted wall of text has no line structure — fall back to sentences.
  const expanded = [];
  for (const l of lines) {
    if (l.length > 220) expanded.push(...l.split(/(?<=[.!?])\s+(?=[A-Z•\-*])|\s[•▪●]\s/).map((s) => s.trim()).filter(Boolean));
    else expanded.push(l);
  }
  lines = expanded;

  let section = 'body';
  const out = [];
  lines.forEach((line, i) => {
    const head = headingSection(line);
    if (head) { section = head; return; }
    // "Requirements: 3+ years…" — heading and content on one line.
    const inline = line.match(/^([A-Za-z' ’]{4,40}):\s+(.{20,})$/);
    let text = stripMarkup(line);
    let sec = section;
    if (inline) {
      const h = headingSection(inline[1]);
      if (h) { sec = h; text = stripMarkup(inline[2]); }
    }
    let cue = null;
    if (PREFERRED_CUE.test(text)) cue = 'preferred';
    else if (MUST_CUE.test(text)) cue = 'must';
    out.push({ text, norm: normalize(text), section: sec, cue, pos: lines.length > 1 ? i / (lines.length - 1) : 0 });
  });
  return out;
}

function lineFactor(l) {
  let f = SECTION_FACTOR[l.section] ?? 0.9;
  if (l.cue === 'preferred') f = Math.min(f, 0.6);
  if (l.cue === 'must') f += 0.8;
  if (l.pos < 0.34) f += 0.4;
  return f;
}

// ── Seniority & experience ───────────────────────────────────────────────────

function detectSeniority(role, lines) {
  const { levels, behaviour } = playbook().seniority;
  const find = (text) => {
    let hit = null;
    for (const lv of levels) if (new RegExp(lv.re, 'i').test(text) && (!hit || lv.rank > hit.rank)) hit = lv;
    return hit;
  };
  let hit = find(String(role || ''));
  let source = 'title';
  if (!hit) {
    const head = lines.slice(0, 4).map((l) => l.text).join(' ');
    hit = find(head);
    source = 'posting header';
  }
  return { hit, source, behaviour };
}

/** Largest "N+ years" requirement outside perks/about boilerplate. */
function requiredYears(lines) {
  let best = null;
  for (const l of lines) {
    if (l.section === 'perks' || l.section === 'legal' || l.section === 'about') continue;
    const re = /(\d{1,2})\s*(?:\+|plus)?\s*(?:[-–]|to)?\s*(\d{1,2})?\s*\+?\s*years?/gi;
    let m;
    while ((m = re.exec(l.text))) {
      const n = Number(m[1]);
      if (n < 1 || n > 20) continue;
      // "1+ years building production automation" counts; "founded 10 years ago" does not.
      if (/(founded|established|in business|years? old|anniversary|warranty|growing for|over the (past|last))/i.test(l.text)) continue;
      if (/\byears?\s+(ago|of age)\b/i.test(l.text)) continue;
      const preferred = l.cue === 'preferred' || l.section === 'preferred';
      if (!best || n > best.years) best = { years: n, text: l.text.slice(0, 140), preferred };
    }
  }
  return best;
}

// ── Role family ──────────────────────────────────────────────────────────────

function classifyFamily(role, lines) {
  const fams = playbook().roleFamilies;
  const title = normalize(role);
  const body = lines.filter((l) => l.section !== 'perks' && l.section !== 'legal').map((l) => l.norm).join(' ');
  const scored = fams.map((f) => {
    let score = 0;
    for (const [tok, w] of Object.entries(f.signals)) {
      const t = normalize(tok);
      score += countForm(title, t) * w * 3 + Math.min(4, countForm(body, t)) * w;
    }
    return { id: f.id, score };
  }).sort((a, b) => b.score - a.score);
  const generic = fams.find((f) => f.id === 'general-software');
  let top = scored[0];
  if (!top || top.score < 4) top = { id: generic.id, score: top ? top.score : 0 };

  // A posting with almost no technical vocabulary and no technical word in its title is not a
  // software role, however the weak signals add up: classify it as the best non-technical family
  // (or the general one) so the résumé is curated for it instead of padded with stack names.
  const nonTech = new Set(playbook().nonTechnicalCanon || []);
  const techHits = playbook().lexicon.filter((e) => !nonTech.has(e.c) && e.forms.some((f) => containsForm(body, f))).length;
  const titleTechnical = /(engineer|developer|software|programmer|devops|\bdata\b|machine learning|\bml\b|\bai\b|architect|technical|\bit\b|\bsre\b|\bqa\b|tester|scientist)/i.test(role);
  const topFam = fams.find((f) => f.id === top.id);
  if (topFam.curation !== 'curate' && techHits <= 1 && !titleTechnical && (top.id === 'general-software' || top.score < 8)) {
    const best = scored.find((s) => fams.find((f) => f.id === s.id).curation === 'curate' && s.score >= 2);
    top = best ? { id: best.id, score: best.score } : { id: 'general-non-technical', score: top.score };
  }
  const second = scored.find((s) => s.id !== top.id) || { score: 0 };
  const family = fams.find((f) => f.id === top.id);
  return {
    ...family,
    confidence: top.score + second.score ? Math.round((top.score / (top.score + second.score)) * 100) : 0,
    runnerUp: second.score > 0 ? second.id : null,
  };
}

// ── Terms ────────────────────────────────────────────────────────────────────

const looksStop = (w, stops) => !w || stops.has(w) || w.length < 2;

/**
 * The posting's own spelling of a term, plural included. A posting often says the
 * same thing two ways ("LLM-powered", "LLM APIs"); mirroring either is honest, so
 * up to two distinct spellings are kept, longest first.
 */
function surfaceOf(jobText, forms) {
  const found = [];
  for (const form of [].concat(forms).sort((a, b) => b.length - a.length)) {
    const m = new RegExp(`(?:^|[^A-Za-z0-9])(${esc(form).replace(/\s+/g, '[\\s\\-/]+')}(?:e?s)?)(?![A-Za-z0-9])`, 'i').exec(jobText);
    if (m && !found.some((f) => normalize(f) === normalize(m[1]) || normalize(f).includes(normalize(m[1])))) found.push(m[1].trim());
  }
  return (found.length ? found.slice(0, 2) : [].concat(forms).slice(0, 1)).join(' / ');
}

/**
 * Pull candidate terms out of the posting. Three sources, because no single one is
 * enough: the lexicon (known skills + their aliases), tech-shaped tokens the lexicon
 * has never seen, and "experience with X, Y and Z" phrases that carry the soft
 * requirements a lexicon can't enumerate. The model's own ATS keywords join later.
 */
function discoverTerms(lines, jobText, role, decode) {
  const pb = playbook();
  const stops = new Set(pb.stopTerms.map(normalize));
  const acStop = new Set(pb.acronymStop);
  const titleNorm = normalize(role);
  const terms = new Map();

  const upsert = (key, init) => {
    if (!terms.has(key)) terms.set(key, { weight: 0, count: 0, sections: new Set(), lines: [], viaModel: false, ...init });
    return terms.get(key);
  };
  const hit = (t, l, n = 1) => {
    t.count += n;
    t.weight += lineFactor(l) * n;
    t.sections.add(l.section);
    if (t.lines.length < 3) t.lines.push(l.text.slice(0, 120));
  };

  const lexKeyOf = new Map(); // normalised form → lexicon entry
  for (const e of pb.lexicon) for (const f of e.forms) lexKeyOf.set(f, e);

  // 1) lexicon
  for (const e of pb.lexicon) {
    for (const l of lines) {
      let n = 0;
      let formHit = null;
      for (const f of e.forms) {
        const c = countForm(l.norm, f);
        if (c) { n += c; formHit = formHit || f; }
      }
      if (!n) continue;
      const t = upsert(`lx:${e.c}`, { label: e.c, kind: 'lex', entry: e, postingForms: new Set() });
      hit(t, l, Math.min(n, 2));
      for (const f of e.forms) if (containsForm(l.norm, f)) t.postingForms.add(f);
    }
  }

  // 2) tech-shaped tokens the lexicon doesn't know
  const techRe = /\b[A-Za-z][A-Za-z0-9]*(?:[.+#/][A-Za-z0-9]+)+\b|\b[A-Z]{2,6}\b|\b[A-Z][a-z]+[A-Z][A-Za-z]+\b/g;
  for (const l of lines) {
    if (SECTION_FACTOR[l.section] === 0) continue;
    for (const m of l.text.match(techRe) || []) {
      if (acStop.has(m.toUpperCase()) && m === m.toUpperCase()) continue;
      if (/^(gmt|utc|est|edt|pst|pdt|cet|cest|eet|ist|bst|aest)[+-]?\d*$/i.test(m)) continue; // timezones, not skills
      const n = normalize(m);
      if (!n || lexKeyOf.has(n) || looksStop(n, stops)) continue;
      const t = upsert(`ph:${stemAll(m)}`, { label: m, kind: 'phrase', postingForms: new Set([n]) });
      hit(t, l);
    }
  }

  // 3) "experience with X, Y and Z"
  const lead = /(?:experience|proficien\w*|knowledge|familiar\w*|expertise|skilled|background|understanding|comfort\w*|exposure)\s+(?:with|in|of|using|building|developing|designing|deploying|working with)\s+([^.;:()\n]{3,110})/gi;
  for (const l of lines) {
    if (SECTION_FACTOR[l.section] === 0) continue;
    let m;
    lead.lastIndex = 0;
    while ((m = lead.exec(l.text))) {
      for (let piece of m[1].split(/,|\band\b|\bor\b|\/|&|\bas well as\b/i)) {
        piece = piece.trim().replace(/^(?:a|an|the|strong|solid|good|hands-on|working|practical|deep|some|any|of|in|with)\s+/i, '').trim();
        const words = piece.split(/\s+/).filter(Boolean);
        if (!words.length || words.length > 5) continue;
        const n = normalize(piece);
        if (!n || lexKeyOf.has(n) || words.every((w) => looksStop(normalize(w), stops))) continue;
        const t = upsert(`ph:${stemAll(piece)}`, { label: piece, kind: 'phrase', postingForms: new Set([n]) });
        hit(t, l);
      }
    }
  }

  // 4) the decode stage's ATS keywords (model judgement joins the deterministic read)
  // Keywords are short phrases; a long sentence ("Own features end to end") is a requirement
  // STATEMENT, which already reaches the writer through the requirement lines — mapping it as
  // a keyword would just report a false "absent". Modifiers ("Strong Python") and parentheticals
  // ("cloud deployment (AWS or GCP)") are peeled off so the term merges with its real entry.
  const MODS = /^(?:strong|solid|good|excellent|proven|deep|extensive|hands[- ]on|working|practical|advanced|proficiency in|proficient in|experience (?:with|in|using)|knowledge of|familiarity with|expertise in|understanding of|comfortable with)\s+/i;
  const cleanKw = (kw) => {
    let k = String(kw).replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    for (let i = 0; i < 3 && MODS.test(k); i++) k = k.replace(MODS, '').trim();
    return k.replace(/\s+(?:experience|skills?|knowledge|proficiency)$/i, '').trim();
  };
  const decodeTerms = [
    ...((decode && decode.atsKeywords) || []),
    ...((decode && decode.mustHaves) || []).filter((m) => String(m).split(/\s+/).length <= 4),
  ].map(cleanKw).filter(Boolean);
  for (const kw of decodeTerms) {
    const n = normalize(kw);
    if (!n || n.split(' ').length > 4) continue;
    const e = lexKeyOf.get(n);
    const key = e ? `lx:${e.c}` : `ph:${stemAll(kw)}`;
    const existing = terms.get(key);
    if (existing) { existing.viaModel = true; existing.weight += 0.8; continue; }
    // Skip decode phrases that only restate a term we already hold.
    const stemmed = stemAll(kw);
    if ([...terms.values()].some((t) => t.kind === 'phrase' && stemAll(t.label) === stemmed)) continue;
    let count = 0;
    const t = { weight: 0, count: 0, sections: new Set(), lines: [], viaModel: true, kind: e ? 'lex' : 'phrase', label: e ? e.c : kw, entry: e, postingForms: new Set([n]) };
    for (const l of lines) { const c = countForm(l.norm, n); if (c) { hit(t, l, Math.min(c, 2)); count += c; } }
    if (!count) t.weight = 1.2; // model paraphrase not found literally
    terms.set(key, t);
  }

  // Role-title bonus; prune generic leftovers.
  const out = [];
  for (const t of terms.values()) {
    const forms = t.kind === 'lex' ? t.entry.forms : [...t.postingForms];
    if (forms.some((f) => containsForm(titleNorm, f))) { t.weight += 3; t.inTitle = true; }
    if (t.weight < 1) continue;
    out.push(t);
  }
  // Drop phrase terms whose words are a strict subset of a heavier term's words.
  const toks = (s) => new Set(normalize(s).split(' ').filter((w) => !stops.has(w) && w.length > 1));
  const pruned = out.filter((t) => {
    if (t.kind !== 'phrase') return true;
    const mine = toks(t.label);
    return !out.some((o) => o !== t && o.weight >= t.weight && o.kind === 'phrase' && toks(o.label).size > mine.size &&
      [...mine].every((w) => toks(o.label).has(w)));
  });
  // "JavaScript/TypeScript" adds nothing when both halves are already terms.
  const heldForms = new Set(pruned.filter((t) => t.kind === 'lex').flatMap((t) => t.entry.forms));
  const final = pruned.filter((t) => {
    if (t.kind !== 'phrase') return true;
    const parts = String(t.label).split(/\/|&|,|\band\b|\bor\b/i).map((p) => normalize(p)).filter(Boolean);
    return !(parts.length > 1 && parts.every((p) => heldForms.has(p)));
  });
  return final.sort((a, b) => b.weight - a.weight).slice(0, 30);
}

// ── Résumé ↔ term mapping ────────────────────────────────────────────────────

const sigTokens = (s, stops) => normalize(s).split(' ').filter((w) => w.length > 2 && !stops.has(w));

function mapTerm(t, corpus, jobText) {
  const stops = new Set(playbook().stopTerms.map(normalize));
  const base = { status: 'absent', proof: null };

  if (t.kind === 'lex') {
    const e = t.entry;
    let corpusNorm = corpus.norm;
    for (const s of e.strip) corpusNorm = corpusNorm.split(s).join(' ');
    const resumeForm = e.forms.find((f) => containsForm(corpusNorm, f));
    if (resumeForm) {
      const proof = evidenceFor(corpus, resumeForm, e.strip);
      if (e.p) return { status: 'partial', proof: proof || resumeForm, note: `only "${resumeForm}" is evidenced — not the whole platform` };
      const literal = [...t.postingForms].some((f) => containsForm(corpusNorm, f));
      return { status: literal ? 'exact' : 'equivalent', proof: proof || resumeForm };
    }
    const rel = e.related.find((f) => containsForm(corpus.norm, f));
    if (rel) return { status: 'related', proof: evidenceFor(corpus, rel) || rel };
    return base;
  }

  const form = [...t.postingForms][0] || normalize(t.label);
  if (containsForm(corpus.norm, form)) return { status: 'exact', proof: evidenceFor(corpus, form) || form };

  // Compound forms: "JavaScript/TypeScript", "vector databases and embeddings".
  const parts = String(t.label).split(/\/|&|,|\band\b|\bor\b/i).map((p) => normalize(p)).filter(Boolean);
  if (parts.length > 1) {
    const present = parts.filter((p) => containsForm(corpus.norm, p) ||
      playbook().lexicon.some((e) => e.forms.includes(p) && e.forms.some((f) => containsForm(corpus.norm, f))));
    if (present.length === parts.length) return { status: 'equivalent', proof: present.map((p) => evidenceFor(corpus, p) || p).join('; ') };
    if (present.length) return { status: 'partial', proof: present.map((p) => evidenceFor(corpus, p) || p).join('; '), note: `has ${present.join(', ')} but not the rest` };
  }

  const tokens = sigTokens(t.label, stops);
  if (tokens.length >= 2) {
    const present = tokens.filter((w) => containsForm(corpus.norm, w));
    if (present.length / tokens.length >= 0.6) {
      return { status: 'partial', proof: evidenceFor(corpus, present[0]) || present.join(', '), note: `covers ${present.join(', ')}` };
    }
  }
  return base;
}

const HOW = {
  exact: (t) => `Already in your résumé — place it in context (summary and a bullet), not only in the skills list.`,
  equivalent: (t) => `Same capability, different words. Mirror the posting's phrase "${t.surface}" — it is honest, because: ${t.proof}.`,
  partial: (t) => `PARTIAL. ${t.note || 'Only part of this is evidenced'} (${t.proof}). Describe exactly what you did; do NOT claim the full phrase.`,
  related: (t) => `NOT CLAIMABLE. Closest honest evidence: ${t.proof}. Describe that work in its own words; never use "${t.surface}".`,
  absent: (t) => `NOT IN YOUR RÉSUMÉ. Leave it out entirely. Expect to be asked about it; treat it as a gap.`,
};

// ── Knock-outs, spelling, years ──────────────────────────────────────────────

function findKnockouts(jobText, lines = [], candidate = {}) {
  const out = [];
  // "Right to work in Pakistan" is a filter for someone who lives elsewhere — for a candidate who
  // is IN Pakistan it is simply satisfied. The same goes for a citizenship line naming their country.
  const country = String(candidate.country || '').trim().toLowerCase();
  const remoteFriendly = /(fully remote|100% remote|remote[- ]first|remote (position|role|work|opportunity)|work from anywhere|anywhere in the world|globally distributed)/i.test(jobText);
  for (const k of playbook().knockouts) {
    const m = new RegExp(k.re, 'i').exec(jobText);
    if (!m) continue;
    let risk = k.risk;
    if (k.type === 'onsite' && remoteFriendly && !/(on[- ]?site required|must (be|work) (on[- ]?site|in the office))/i.test(jobText)) risk = 'low';
    if (k.type === 'degree' && /(master|m\.?sc|phd|doctorate)/i.test(m[0])) risk = 'medium';
    if (k.type === 'timezone' && remoteFriendly) risk = 'medium';
    // Quote the posting line itself; fall back to a window for one-line postings.
    const line = lines.find((l) => new RegExp(k.re, 'i').test(l.text));
    const start = Math.max(0, m.index - 50);
    const evidence = line ? line.text : jobText.slice(start, m.index + m[0].length + 50).replace(/\s+/g, ' ').trim();
    let advice = k.advice;
    if (country && /^(work-authorization|citizenship|onsite)$/.test(k.type) && evidence.toLowerCase().includes(country)) {
      const names = candidate.country;
      if (k.type !== 'onsite') {
        risk = 'low';
        advice = `The requirement names ${names}, where you are based — it is satisfied. Say so plainly in one clause (for example "based in ${names}, with the right to work here").`;
      } else if (risk !== 'low') {
        risk = 'low';
        advice = `The location named is in ${names}, where you live; confirm you could attend the office or relocate within the country.`;
      }
    }
    out.push({ type: k.type, risk, evidence: evidence.slice(0, 200), advice });
  }
  return out;
}

const SPELL_PAIRS = [['optimize', 'optimise'], ['organization', 'organisation'], ['specialize', 'specialise'], ['prioritize', 'prioritise'],
  ['analyze', 'analyse'], ['behavior', 'behaviour'], ['center', 'centre'], ['modeling', 'modelling'], ['program', 'programme'], ['summarize', 'summarise'], ['utilize', 'utilise'], ['realize', 'realise'], ['standardize', 'standardise'], ['customize', 'customise']];
function spellingVariant(jobText) {
  const n = normalize(jobText);
  let us = 0;
  let uk = 0;
  for (const [a, b] of SPELL_PAIRS) {
    us += (n.match(new RegExp(`\\b${a}\\w*`, 'g')) || []).length;
    uk += (n.match(new RegExp(`\\b${b}\\w*`, 'g')) || []).length;
  }
  if (us === uk) return null;
  return us > uk ? 'US (optimize, organization, analyze…)' : 'UK (optimise, organisation, analyse…)';
}

// ── The analysis ─────────────────────────────────────────────────────────────

const TIER_ORDER = { A: 0, B: 1, C: 2 };

/**
 * @param {object} input  { jobDesc, role, company, resume, decode?, today?, lang? }
 * @returns {object} intel — plain JSON, safe to log or send to the UI.
 */
function analyzePosting(input) {
  const { jobDesc = '', role = '', company = '', resume, decode = null, keepAll = false } = input;
  const today = input.today instanceof Date ? input.today : new Date();
  const jobText = String(jobDesc || '');
  const lines = readPosting(jobText);
  const corpus = buildCorpus(resume);

  // Terms → tiers → résumé mapping
  const discovered = discoverTerms(lines, jobText, role, decode);
  const terms = discovered.map((t) => {
    const m = mapTerm(t, corpus, jobText);
    const forms = t.kind === 'lex' ? [...new Set([...t.postingForms, ...t.entry.forms])] : [...t.postingForms];
    const surface = t.kind === 'lex'
      ? surfaceOf(jobText, t.postingForms.size ? [...t.postingForms] : [t.label])
      : t.label;
    // A = the posting leans on it (title, required section with weight, or repeated);
    // a term that appears only under "nice to have" can never be tier A.
    const isPref = !t.sections.has('required') && !t.sections.has('duties') && !t.inTitle;
    const tier = !isPref && (t.weight >= 3.5 || t.inTitle || (t.sections.has('required') && t.weight >= 2.2)) ? 'A'
      : t.weight >= 1.6 ? 'B' : 'C';
    const out = {
      term: t.label,
      surface,
      tier,
      weight: Math.round(t.weight * 10) / 10,
      mentions: t.count,
      where: [...t.sections].filter((s) => s !== 'body'),
      inTitle: Boolean(t.inTitle),
      status: m.status,
      proof: m.proof,
      note: m.note || null,
      forms,
      parts: String(t.label).split(/\/|&|\band\b/i).map((p) => normalize(p)).filter(Boolean),
    };
    out.reach = m.status === 'exact' || m.status === 'equivalent' ? 'ready' : m.status === 'partial' ? 'partial' : 'gap';
    out.howToUse = HOW[m.status](out);
    return out;
  }).sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || b.weight - a.weight);

  // Role, level and experience
  const family = classifyFamily(role, lines);
  const sen = detectSeniority(role, lines);
  const req = requiredYears(lines);
  const cand = professionalYears(resume, today);
  const impliedYears = { intern: 0, junior: 1, mid: 3, senior: 5 };
  const level = sen.hit ? sen.hit.id : req ? (req.years >= 5 ? 'senior' : req.years >= 3 ? 'mid' : 'junior') : 'mid';
  const levelRank = { intern: 0, junior: 1, mid: 2, senior: 3 }[level];
  const wantYears = req && !req.preferred ? req.years : (sen.hit ? impliedYears[level] : 0);
  const gapYears = Math.max(0, Math.round((wantYears - cand.years) * 10) / 10);

  // Knock-outs
  const knockouts = findKnockouts(jobText, lines, { country: String(((resume && resume.personal && resume.personal.location) || '').split(',').pop()).trim() });

  // Feasibility: how much of what the posting weighs can the résumé honestly show?
  const weighted = terms.filter((t) => t.tier !== 'C');
  const totalW = weighted.reduce((s, t) => s + t.weight, 0) || 1;
  const readyW = weighted.filter((t) => t.reach === 'ready').reduce((s, t) => s + t.weight, 0);
  const partialW = weighted.filter((t) => t.reach === 'partial').reduce((s, t) => s + t.weight, 0);
  const termFit = (readyW + partialW * 0.5) / totalW;
  const koPenalty = Math.min(40, knockouts.reduce((s, k) => s + (k.risk === 'high' ? 25 : k.risk === 'medium' ? 8 : 0), 0));
  const levelPenalty = levelRank >= 3 ? 15 : levelRank === 2 ? 5 : 0;
  const feasibilityScore = Math.max(0, Math.min(100, Math.round(termFit * 100 - Math.min(45, gapYears * 12) - levelPenalty - koPenalty)));
  const feasibility = feasibilityScore >= 68 ? 'strong' : feasibilityScore >= 42 ? 'stretch' : 'long-shot';

  const structural = terms.filter((t) => t.reach === 'gap' && t.tier !== 'C');
  const partials = terms.filter((t) => t.reach === 'partial' && t.tier !== 'C');
  const ready = terms.filter((t) => t.reach === 'ready');

  const placement = {
    summary: ready.filter((t) => t.tier === 'A').slice(0, 3).map((t) => t.surface),
    bullets: ready.filter((t) => t.tier !== 'C').slice(0, 8).map((t) => t.surface),
    mirror: ready.filter((t) => t.status === 'equivalent').map((t) => ({ say: t.surface, because: t.proof })),
  };

  const requirementLines = lines
    .filter((l) => l.section === 'required' || l.section === 'preferred' || l.cue)
    .filter((l) => l.text.length > 12 && SECTION_FACTOR[l.section] !== 0)
    .slice(0, 14)
    .map((l) => ({ text: l.text.slice(0, 160), kind: l.cue === 'preferred' || l.section === 'preferred' ? 'preferred' : 'required' }));

  const intel = {
    company, role,
    family: { id: family.id, label: family.label, confidence: family.confidence, runnerUp: family.runnerUp },
    seniority: {
      level,
      source: sen.hit ? sen.source : (req ? 'years requirement' : 'default'),
      requiredYears: wantYears,
      requirementText: req ? req.text : null,
      candidateYears: cand.years,
      candidateMonths: cand.months,
      gapYears,
      guidance: sen.behaviour[level],
    },
    feasibility: {
      label: feasibility,
      score: feasibilityScore,
      termFitPct: Math.round(termFit * 100),
      expectation: {
        strong: 'A tailored application is well worth the effort — the résumé can honestly satisfy most of what the posting weighs.',
        stretch: 'Winnable only if the framing is excellent. Lead with the supported strengths and be ready for questions on the gaps.',
        'long-shot': 'The posting weighs things the résumé cannot honestly show, so expect screening to go the other way however well it is written. Apply only if you accept those odds — or put the effort into a better-matched role.',
      }[feasibility],
    },
    terms,
    counts: { ready: ready.length, partial: partials.length, gap: structural.length },
    structuralGaps: structural.map((t) => ({ term: t.surface, tier: t.tier, status: t.status, closest: t.status === 'related' ? t.proof : null })),
    partialTerms: partials.map((t) => ({ term: t.surface, note: t.note, proof: t.proof })),
    placement,
    requirements: requirementLines,
    knockouts,
    spelling: spellingVariant(jobText),
    ats: playbook().atsRules,
    psychology: playbook().psychologyRules,
    family_playbook: {
      recruiterScreens: family.recruiterScreens,
      summaryFormula: family.summaryFormula,
      bulletEmphasis: family.bulletEmphasis,
      proofToLead: family.proofToLead,
      letterAngle: family.letterAngle,
      commonDealbreakers: family.commonDealbreakers,
    },
    lessons: [],
  };

  intel.curation = planCuration(intel, resume || {}, family, Boolean(input.keepAll));

  try {
    const { lessonsFor } = require('./learn');
    intel.lessons = lessonsFor(intel, resume);
  } catch { /* learning is an enhancement, never a dependency */ }
  return intel;
}

// ── Curation: what belongs on the page for THIS role ─────────────────────────

/**
 * For a technical role every project, certification and skill stays on the page — only the order
 * changes. For a non-technical one (communications, education, programme work…) that rule produces a
 * résumé that opens with a communications summary and then spends half the page on Redis, a React
 * certificate and a ride-hailing app. So for those families, items that nothing in the posting — and
 * nothing in the family's transferable cues — connects to are LEFT OFF the page.
 *
 * Nothing is rewritten or invented: the page is a strict subset of the base résumé, and
 * data/resume.json is never touched. `keepAll` opts out. Experience and education are never curated.
 */
function planCuration(intel, resume, fam, keepAll = false) {
  const wantsCuration = fam.curation === 'curate';
  const mode = wantsCuration && !keepAll ? 'curate' : 'keep';
  const cues = (fam.transferable || []).map(normalize);
  const termList = intel.terms.map((t) => ({ forms: t.forms, surface: t.surface, w: t.tier === 'A' ? 3 : t.tier === 'B' ? 2 : 1 }));

  const score = (text) => {
    const n = normalize(text);
    let s = 0;
    const hits = [];
    for (const t of termList) if (t.forms.some((f) => containsForm(n, f))) { s += t.w; hits.push(t.surface); }
    for (const c of cues) if (containsForm(n, c)) { s += 1; hits.push(c); }
    return { s, hits: [...new Set(hits)].slice(0, 5) };
  };

  const MIN_SCORE = 2;
  const rate = (items = [], textOf, nameOf, max) => {
    const rated = items.map((it, index) => ({ index, name: nameOf(it), ...(() => { const r = score(textOf(it)); return { score: r.s, hits: r.hits }; })() }));
    const ranked = [...rated].filter((r) => r.score >= MIN_SCORE).sort((a, b) => b.score - a.score || a.index - b.index).slice(0, max);
    const keepSet = new Set(ranked.map((r) => r.index));
    return rated.map((r) => ({
      ...r,
      keep: mode === 'keep' ? true : keepSet.has(r.index),
      lowRelevance: r.score < MIN_SCORE,
    }));
  };

  const projects = rate(resume.projects, (p) => `${p.name} ${p.tagline || ''} ${(p.bullets || []).join(' ')}`, (p) => p.name, 3);
  const certifications = rate(resume.certifications, (c) => `${c.name} ${c.issuer || ''}`, (c) => c.name, 4);
  const skills = rate(resume.skills, (s) => `${s.category} ${s.items}`, (s) => s.category, 3);

  const omitted = [];
  for (const [kind, list] of [['project', projects], ['certification', certifications], ['skill category', skills]]) {
    list.filter((x) => !x.keep).forEach((x) => omitted.push({ kind, name: x.name, why: 'nothing in the posting or this role\'s transferable skills connects to it' }));
  }
  return {
    mode,
    overridden: wantsCuration && keepAll,
    familyId: fam.id,
    reason: mode === 'curate'
      ? `${fam.label}: items unrelated to the role are left off the page (the base résumé is untouched).`
      : wantsCuration ? 'Curation is switched off — every item is kept.' : 'Technical role — every item is kept and reordered by relevance.',
    projects, certifications, skills, omitted,
    // Dropping off-field projects legitimately shrinks the bullet total; the trim guard must allow for it.
    trimFloor: mode === 'curate' ? 0.4 : 0.6,
  };
}

/** The working résumé for this run: the base résumé minus the items the plan leaves off. */
function applyCuration(resume, plan) {
  if (!plan || plan.mode !== 'curate') return resume;
  const out = JSON.parse(JSON.stringify(resume));
  const filterBy = (key, list) => {
    // Language variants mirror the English file's order; if the shapes ever differ, keep everything.
    if (!Array.isArray(out[key]) || out[key].length !== list.length) return;
    out[key] = out[key].filter((_, i) => list[i].keep);
  };
  filterBy('projects', plan.projects);
  filterBy('certifications', plan.certifications);
  filterBy('skills', plan.skills);
  return out;
}

// ── Coverage (alias-aware; replaces the literal keyword match) ───────────────

const termPresent = (norm, t) =>
  t.forms.some((f) => containsForm(norm, f)) ||
  (t.parts.length > 1 && t.parts.every((p) => containsForm(norm, p)));

/**
 * Keyword coverage the way a recruiter-facing ATS would score it, but fair:
 * only terms the résumé can honestly show are expected (structural gaps are
 * reported separately, never as something to chase), and an equivalent form
 * ("Postgres" for "PostgreSQL") counts.
 */
function intelCoverage(intel, text) {
  const norm = normalize(text);
  const target = intel.terms.filter((t) => t.tier !== 'C' && t.reach === 'ready');
  const matched = [];
  const missing = [];
  let wMatched = 0;
  let wTotal = 0;
  for (const t of target) {
    wTotal += t.weight;
    if (termPresent(norm, t)) { matched.push(t.surface); wMatched += t.weight; } else missing.push(t.surface);
  }
  return {
    matched,
    missing,
    coveragePct: target.length ? Math.round((matched.length / target.length) * 100) : null,
    weightedPct: wTotal ? Math.round((wMatched / wTotal) * 100) : null,
    total: target.length,
    unreachable: intel.structuralGaps.map((g) => g.term),
  };
}

/** The three terms that must sit in the top of the document, and which don't. */
function summaryMisses(intel, summaryText) {
  const norm = normalize(summaryText);
  return intel.terms
    .filter((t) => t.reach === 'ready' && t.tier === 'A')
    .slice(0, 3)
    .filter((t) => !termPresent(norm, t))
    .map((t) => t.surface);
}

// ── Prompt briefs ────────────────────────────────────────────────────────────

const STATUS_TAG = { exact: 'HAVE', equivalent: 'HAVE (other words)', partial: 'PARTIAL', related: 'ADJACENT ONLY', absent: 'ABSENT' };

function termTable(intel, max = 18) {
  return intel.terms.slice(0, max).map((t) =>
    `[${t.tier}] ${t.surface} — ${STATUS_TAG[t.status]}${t.inTitle ? ' · in job title' : ''}${t.where.length ? ` · ${t.where.join('/')}` : ''}\n      ${t.howToUse}`
  ).join('\n');
}

function ruleBlock(rules, mode) {
  return rules.map((r) => `- ${r.principle}\n    → ${r[mode]}`).join('\n');
}

/**
 * The block both writers receive. mode: 'resume' | 'letter'.
 * Written as instructions about THE EVIDENCE, never as a replacement for it —
 * every claim the model makes must still trace to the résumé.
 */
function briefFor(intel, mode = 'resume') {
  const s = intel.seniority;
  const f = intel.feasibility;
  const L = [];
  L.push('=== HIRING INTELLIGENCE (computed from the posting and the résumé — treat as ground truth) ===');
  L.push(`Role family: ${intel.family.label} (${intel.family.confidence}% match${intel.family.runnerUp ? `, runner-up ${intel.family.runnerUp}` : ''})`);
  L.push(`Level: ${s.level}${s.requirementText ? ` — posting says: "${s.requirementText}"` : ''}. The résumé shows ${s.candidateYears} year(s) of professional experience${s.gapYears ? `, so the posting asks for ${s.gapYears} more than can be shown` : ''}.`);
  L.push(`Level behaviour: ${s.guidance}`);
  const cu = intel.curation;
  if (cu && cu.mode === 'curate') {
    L.push('', 'NON-TECHNICAL ROLE — write for a reader who is not an engineer:');
    L.push('- Translate technical work into the outcome and communication terms this reader scores: who it served, what it produced (briefs, reports, documentation, structured communications), what it changed for them.');
    L.push('- Do not lead with, or pile up, tool and framework names. Name a technology only where it is the plain-language answer to "what did you use", and only if it is already in the résumé.');
    if (mode === 'resume' && cu.omitted.length) {
      L.push(`- These items were deliberately left OFF the page as irrelevant to this role; do not mention them or their technologies: ${cu.omitted.map((o) => o.name).join('; ')}.`);
    }
  }
  L.push(`Honest feasibility: ${f.label.toUpperCase()} (${f.score}/100; ${f.termFitPct}% of the weighted requirements are supportable). ${f.expectation}`);
  if (intel.knockouts.length) {
    L.push('', 'HARD FILTERS in the posting (no wording fixes these — state facts plainly, never dodge them):');
    intel.knockouts.forEach((k) => L.push(`- [${k.risk}] ${k.type}: "${k.evidence}" — ${k.advice}`));
  }

  L.push('', 'WHAT A RECRUITER FOR THIS FAMILY ACTUALLY SCREENS FOR:');
  intel.family_playbook.recruiterScreens.forEach((x) => L.push(`- ${x}`));
  L.push(mode === 'resume'
    ? `Summary formula: ${intel.family_playbook.summaryFormula}\nBullet emphasis: ${intel.family_playbook.bulletEmphasis}\nProof to lead with: ${intel.family_playbook.proofToLead.join('; ')}`
    : `Letter angle: ${intel.family_playbook.letterAngle}`);

  if (intel.requirements.length) {
    L.push('', 'REQUIREMENT LINES, as the posting words them:');
    intel.requirements.slice(0, 10).forEach((r) => L.push(`- (${r.kind}) ${r.text}`));
  }

  L.push('', 'TERM MAP — every term the posting weighs, mapped against the résumé (tier A = heaviest):');
  L.push(termTable(intel));

  L.push('', 'PLACEMENT:');
  if (intel.placement.summary.length) L.push(`- ${mode === 'resume' ? 'The first two sentences of the summary' : 'The first two paragraphs'} must carry: ${intel.placement.summary.join(', ')}.`);
  if (mode === 'resume') L.push(`- Each of these should also appear inside a bullet, attached to something actually built: ${intel.placement.bullets.join(', ') || '(none)'}.`);
  else L.push(`- Weave in only terms marked HAVE, each attached to a real piece of work: ${intel.placement.bullets.slice(0, 6).join(', ') || '(none)'}.`);
  if (intel.placement.mirror.length) L.push(`- Use the posting's own phrasing for these (true, just worded differently in the résumé): ${intel.placement.mirror.map((m) => `"${m.say}"`).join(', ')}.`);
  if (intel.spelling) L.push(`- Posting spelling convention: ${intel.spelling}. Use it consistently.`);

  if (intel.structuralGaps.length) {
    L.push('', 'STRUCTURAL GAPS — wording cannot close these. Do not claim them, do not chase them, do not pad around them:');
    L.push(intel.structuralGaps.map((g) => `${g.term}${g.closest ? ` (adjacent: ${g.closest})` : ''}`).join('; '));
  }

  L.push('', 'ATS RULES THAT APPLY:');
  intel.ats.filter((r) => mode === 'letter' ? !['dates-and-headings', 'title-align', 'context-not-lists'].includes(r.id) : r.id !== 'plain-letter')
    .forEach((r) => L.push(`- ${r.rule}`));

  L.push('', 'HUMAN FACTORS (how the person reading this decides):');
  L.push(ruleBlock(intel.psychology, mode));

  if (intel.lessons.length) {
    L.push('', 'LESSONS FROM PREVIOUS RUNS (what went wrong before — pre-empt it):');
    intel.lessons.forEach((x) => L.push(`- ${x}`));
  }
  return L.join('\n');
}

/** Calibration for the hostile reviewer, so it argues about what can be changed. */
function criticBrief(intel) {
  const L = [];
  L.push('=== CALIBRATION FROM THE HIRING-INTELLIGENCE STEP ===');
  L.push(`Deterministic feasibility for this candidate on this posting: ${intel.feasibility.label.toUpperCase()} (${intel.feasibility.score}/100).`);
  if (intel.seniority.gapYears) {
    L.push(`The posting asks for ~${intel.seniority.requiredYears} years; the résumé shows ${intel.seniority.candidateYears}. That gap is STRUCTURAL: do not issue a fix for it (a fix cannot add years), and do not let it, by itself, pull every dimension score down. Score what the writing achieves; state the gap once in the verdict.`);
  }
  if (intel.structuralGaps.length) {
    L.push(`These requirements are not in the résumé and cannot be added by wording: ${intel.structuralGaps.map((g) => g.term).join('; ')}. Do not request fixes that would claim them. Treat a draft that leaves them out as correct.`);
  }
  if (intel.partialTerms.length) L.push(`Only partially evidenced (the draft must not claim more than this): ${intel.partialTerms.map((p) => `${p.term} (${p.note || p.proof})`).join('; ')}.`);
  const ready = intel.terms.filter((t) => t.reach === 'ready' && t.tier === 'A').map((t) => t.surface);
  if (ready.length) L.push(`Heaviest supported terms that the top third of the document must show: ${ready.join(', ')}.`);
  L.push('Judge against the best HONEST document this candidate could produce for this role — not against an imagined candidate. Reserve "would not act on it" for problems wording could still fix, or for a hard filter.');
  if (intel.knockouts.some((k) => k.risk === 'high')) L.push('There is at least one hard filter in the posting; acknowledge it in the verdict.');
  return L.join('\n');
}

/** Compact, human-readable report for the CLI and the brief files. */
function summarize(intel) {
  const L = [];
  const f = intel.feasibility;
  L.push(`${intel.role}${intel.company ? ` @ ${intel.company}` : ''}`);
  L.push(`  family      ${intel.family.label} (${intel.family.confidence}%)`);
  L.push(`  level       ${intel.seniority.level} · asks ${intel.seniority.requiredYears}y · résumé shows ${intel.seniority.candidateYears}y`);
  L.push(`  feasibility ${f.label.toUpperCase()} ${f.score}/100 — ${f.expectation}`);
  if (intel.curation) {
    const c = intel.curation;
    L.push(`  page        ${c.mode === 'curate' ? `CURATED — leaves off ${c.omitted.length} irrelevant item(s)${c.omitted.length ? ': ' + c.omitted.map((o) => o.name).join(', ') : ''}` : c.reason}`);
  }
  if (intel.knockouts.length) intel.knockouts.forEach((k) => L.push(`  ⚠ [${k.risk}] ${k.type}: ${k.evidence}`));
  L.push('  terms:');
  intel.terms.slice(0, 16).forEach((t) => L.push(`    [${t.tier}] ${t.surface.padEnd(28)} ${STATUS_TAG[t.status]}`));
  if (intel.structuralGaps.length) L.push(`  structural gaps: ${intel.structuralGaps.map((g) => g.term).join(', ')}`);
  if (intel.lessons.length) { L.push('  lessons:'); intel.lessons.forEach((x) => L.push(`    - ${x}`)); }
  return L.join('\n');
}

/** The section both briefs carry: what the engine read, in interview-prep terms. */
function toMarkdown(intel) {
  const f = intel.feasibility;
  const s = intel.seniority;
  const L = ['## Hiring intelligence', ''];
  L.push(`**Role family:** ${intel.family.label} (${intel.family.confidence}% match)  `);
  L.push(`**Level:** ${s.level} — the posting asks for ~${s.requiredYears} year(s); your résumé shows ${s.candidateYears}  `);
  L.push(`**Deterministic feasibility:** ${f.label.toUpperCase()} (${f.score}/100, ${f.termFitPct}% of the weighted requirements supportable)  `);
  L.push(`**Read:** ${f.expectation}`, '');
  if (intel.curation) {
    const c = intel.curation;
    L.push('**Page curation**', '', `${c.reason}`);
    if (c.mode === 'curate') {
      const kept = (list) => list.filter((x) => x.keep).map((x) => x.name).join('; ') || 'none';
      L.push(`- Kept — projects: ${kept(c.projects)}; certifications: ${kept(c.certifications)}; skills: ${kept(c.skills)}`);
      c.omitted.forEach((o) => L.push(`- Left off: ${o.kind} “${o.name}”`));
      L.push('- Nothing was edited or invented — the page is a subset of your résumé. Re-run with the keep-all option to show everything.');
    }
    L.push('');
  }
  if (intel.knockouts.length) {
    L.push('**Hard filters in the posting**', '');
    intel.knockouts.forEach((k) => L.push(`- _${k.risk}_ · ${k.type} — “${k.evidence}” — ${k.advice}`));
    L.push('');
  }
  L.push('| Tier | Term the posting weighs | Your résumé | Use |', '|---|---|---|---|');
  const tag = { exact: '✓ have it', equivalent: '✓ have it (other words)', partial: '◐ partial', related: '✗ adjacent only', absent: '✗ absent' };
  intel.terms.slice(0, 18).forEach((t) => {
    const use = t.status === 'exact' ? 'place in context'
      : t.status === 'equivalent' ? `mirror “${t.surface}”`
        : t.status === 'partial' ? 'describe precisely, don’t claim fully'
          : t.status === 'related' ? 'don’t claim — adjacent work only' : 'left out';
    L.push(`| ${t.tier} | ${t.surface} | ${tag[t.status]} | ${use} |`);
  });
  L.push('');
  if (intel.lessons.length) {
    L.push('**Carried forward from earlier runs**', '');
    intel.lessons.forEach((x) => L.push(`- ${x}`));
    L.push('');
  }
  return L;
}

module.exports = {
  toMarkdown, planCuration, applyCuration, analyzePosting, intelCoverage, summaryMisses, briefFor, criticBrief, summarize,
  professionalYears, playbook, corpusLines, buildCorpus, termPresent, classifyFamily, readPosting,
};
