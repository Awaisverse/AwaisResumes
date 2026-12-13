/**
 * learn.js – turns previous runs into rules for the next one.
 *
 * Every run already leaves a brief behind (tailored resumes/*-notes.md,
 * cover letters/*-research.md) and, from now on, one structured line in
 * data/runs-log.jsonl. This module reads both and distils what repeats:
 *
 *   - which findings the hostile reviewer raises again and again (and what the
 *     writer should therefore do BEFORE the first draft rather than after),
 *   - which requirements the résumé could never support (so they stop being chased),
 *   - how often a revision pass actually improves a score (so the loop stops early),
 *   - how each role family and feasibility band have turned out.
 *
 * The result is cached in data/learned.json and rebuilt whenever a newer brief
 * appears. Nothing here is a model call — it is bookkeeping over files.
 *
 * `npm run learn` rebuilds it and prints what it found.
 */

const fs = require('fs');
const path = require('path');
const { normalize } = require('./text-metrics');

const ROOT = path.resolve(__dirname, '..');
const DIRS = {
  resume: { dir: path.join(ROOT, 'tailored resumes'), match: /-notes\.md$/ },
  letter: { dir: path.join(ROOT, 'cover letters'), match: /-research\.md$/ },
};
const LOG_FILE = path.join(ROOT, 'data', 'runs-log.jsonl');
const OUT_FILE = path.join(ROOT, 'data', 'learned.json');

/** What the reviewer's recurring complaints mean for the next draft. */
const THEMES = [
  { id: 'seniority', re: /(years of|\d\+?\s*years|mid-senior|senior|tenure|insufficient professional|experience (gap|level)|too junior|junior)/i,
    label: 'seniority / years of experience',
    advice: 'Tenure gaps are structural — wording cannot add years. Never state or imply years; let the scope of what was built carry the weight, and do not spend a revision pass on it.' },
  { id: 'activity', re: /(activity|outcome|quantif|metric|measurable|impact|results?[- ]first|so what)/i,
    label: 'bullets describe activity, not outcomes',
    advice: 'Write every bullet result-first: what changed, who used the output, then how. Use only numbers that exist in the base résumé.' },
  { id: 'ats', re: /(\bats\b|keyword|coverage)/i,
    label: 'low ATS keyword coverage',
    advice: 'Put the heaviest supported terms in the summary AND a bullet in the posting\'s exact wording — a skills-list mention alone scores weakly.' },
  { id: 'missing-tech', re: /(missing|lack|no experience|not mention|does not mention|absent|no explicit|not explicitly)/i,
    label: 'a required technology/skill is missing',
    advice: 'Do not paper over missing requirements. Route to adjacent real evidence once, plainly, and spend the space on strengths.' },
  { id: 'credibility', re: /(fabricat|invent|unsupported|unverified|not in the base|overclaim|exaggerat)/i,
    label: 'unsupported or overstated claims',
    advice: 'Every noun, number and technology must trace to the base résumé. When in doubt, say what was actually done.' },
  { id: 'generic', re: /(generic|cliche|cliché|boilerplate|template|interchangeable|vague|buzzword)/i,
    label: 'generic / interchangeable wording',
    advice: 'Replace adjectives with mechanism + object + result. If another applicant could say the sentence, cut it.' },
  { id: 'length', re: /(word budget|over the|too long|concis|verbose|length|wordy)/i,
    label: 'length / concision',
    advice: 'Stay inside the word budget on the first draft; one idea per sentence/bullet.' },
];

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

// ── Parsing past briefs ──────────────────────────────────────────────────────

function section(md, heading) {
  const re = new RegExp(`^#{2,3} ${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\n]*\\n([\\s\\S]*?)(?=^#{1,3} |\\Z)`, 'm');
  const m = md.match(re);
  return m ? m[1] : '';
}

function parseFindings(md) {
  const out = [];
  const re = /^- _(critical|major|minor)_\s*(?:\(([^)]*)\)\s*)?[—-]\s*(.+)$/gm;
  let m;
  while ((m = re.exec(md))) out.push({ severity: m[1], target: m[2] || '', text: m[3].trim() });
  return out;
}

function parseBrief(file, kind) {
  const md = read(file);
  if (!md) return null;
  const title = (md.match(/^# (?:Tailoring brief|Application brief) — (.+)$/m) || [])[1] || path.basename(file);
  let role = title;
  let company = '';
  const at = title.match(/^(.+) @ (.+)$/);
  if (at) { role = at[1]; company = at[2]; } else { company = title; role = (md.match(/^\*\*Role:\*\*\s*(.+?)\s*$/m) || [])[1] || ''; }
  const score = (md.match(/\*\*(\d{1,3})\/100\*\*/) || [])[1];
  const fit = (md.match(/## Honest fit read\s+\*\*(\d{1,3})\/100/) || [])[1];
  const interview = (md.match(/\*\*Would (?:interview|shortlist):\*\*\s*(Yes|No)/i) || [])[1];
  const prog = (md.match(/\*\*Score progression:\*\*\s*([\d →]+)/) || [])[1];
  const unsupported = [];
  const nc = md.indexOf('### Keywords deliberately NOT claimed');
  if (nc > -1) {
    for (const line of md.slice(nc).split('\n').slice(1)) {
      if (/^#{1,3} /.test(line)) break;
      if (line.startsWith('- ')) unsupported.push(line.slice(2).trim());
    }
  }
  return {
    kind, company, role, key: `${kind}|${normalize(company)}|${normalize(role)}`,
    score: score ? Number(score) : null,
    fitScore: fit ? Number(fit) : null,
    cleared: interview ? /yes/i.test(interview) : null,
    progression: prog ? prog.trim().split(/\s*→\s*/).map(Number).filter((n) => !Number.isNaN(n)) : [],
    unsupported,
    findings: parseFindings(md),
    source: 'brief',
    ts: fs.statSync(file).mtimeMs,
  };
}

function readLog() {
  const text = read(LOG_FILE);
  return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/** Append one structured record. Never throws — logging must not break a run. */
function recordRun(entry) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`);
  } catch { /* ignore */ }
}

// ── Aggregation ──────────────────────────────────────────────────────────────

const median = (xs) => {
  const a = xs.filter((x) => typeof x === 'number').sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : Math.round((a[mid - 1] + a[mid]) / 2);
};

function build() {
  const { classifyFamily } = require('./hiring-intel');
  const byKey = new Map();
  for (const [kind, { dir, match }] of Object.entries(DIRS)) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => match.test(f)); } catch { /* dir may not exist */ }
    for (const f of files) {
      const r = parseBrief(path.join(dir, f), kind);
      if (r) byKey.set(r.key, r);
    }
  }
  // Structured log entries are richer than parsed markdown; they win on conflict.
  for (const e of readLog()) {
    const key = `${e.kind}|${normalize(e.company)}|${normalize(e.role)}`;
    byKey.set(key, { ...(byKey.get(key) || {}), ...e, key, source: 'log' });
  }
  const runs = [...byKey.values()];

  for (const r of runs) {
    if (!r.family) {
      try { r.family = classifyFamily(r.role || '', []).id; } catch { r.family = 'general-software'; }
    }
  }

  // Themes: count RUNS in which a theme appeared, not raw findings.
  const themes = THEMES.map((t) => {
    const hit = runs.filter((r) => (r.findings || []).some((f) => f.severity !== 'minor' && t.re.test(f.text)));
    return { id: t.id, label: t.label, advice: t.advice, runs: hit.length };
  }).filter((t) => t.runs).sort((a, b) => b.runs - a.runs);

  // Unsupported keywords repeated across postings.
  const unsup = new Map();
  for (const r of runs) {
    for (const k of new Set((r.unsupported || []).map((x) => normalize(x)).filter(Boolean))) {
      const cur = unsup.get(k) || { term: k, runs: 0 };
      cur.runs += 1;
      unsup.set(k, cur);
    }
  }
  const unsupported = [...unsup.values()].filter((u) => u.runs >= 2).sort((a, b) => b.runs - a.runs).slice(0, 25);

  // Does revising help? (Only runs that went through more than one pass.)
  const revised = runs.filter((r) => (r.progression || []).length > 1);
  const stuck = revised.filter((r) => Math.max(...r.progression.slice(1)) <= r.progression[0]);
  const regressed = revised.filter((r) => r.progression[r.progression.length - 1] < Math.max(...r.progression));

  const families = {};
  for (const r of runs) {
    const f = families[r.family] || (families[r.family] = { runs: 0, scores: [], cleared: 0, judged: 0 });
    f.runs += 1;
    if (typeof r.score === 'number') f.scores.push(r.score);
    if (typeof r.cleared === 'boolean') { f.judged += 1; if (r.cleared) f.cleared += 1; }
  }
  for (const f of Object.values(families)) { f.medianScore = median(f.scores); delete f.scores; }

  const feas = {};
  for (const r of runs.filter((x) => x.feasibility)) {
    const f = feas[r.feasibility] || (feas[r.feasibility] = { runs: 0, scores: [], cleared: 0, judged: 0 });
    f.runs += 1;
    if (typeof r.score === 'number') f.scores.push(r.score);
    if (typeof r.cleared === 'boolean') { f.judged += 1; if (r.cleared) f.cleared += 1; }
  }
  for (const f of Object.values(feas)) { f.medianScore = median(f.scores); delete f.scores; }

  const learned = {
    generatedAt: new Date().toISOString(),
    runs: runs.length,
    resumeRuns: runs.filter((r) => r.kind === 'resume').length,
    letterRuns: runs.filter((r) => r.kind === 'letter').length,
    medianScore: median(runs.map((r) => r.score)),
    clearedRate: (() => { const j = runs.filter((r) => typeof r.cleared === 'boolean'); return j.length ? Math.round((j.filter((r) => r.cleared).length / j.length) * 100) : null; })(),
    themes,
    unsupported,
    revision: { passes: revised.length, stuck: revised.length ? stuck.length : 0, regressed: regressed.length },
    families,
    feasibility: feas,
  };
  try { fs.writeFileSync(OUT_FILE, `${JSON.stringify(learned, null, 2)}\n`); } catch { /* read-only checkout */ }
  return learned;
}

// ── Cache with staleness check ───────────────────────────────────────────────

function newestInput() {
  let t = 0;
  const bump = (f) => { try { t = Math.max(t, fs.statSync(f).mtimeMs); } catch { /* missing */ } };
  bump(LOG_FILE);
  for (const { dir, match } of Object.values(DIRS)) {
    try { for (const f of fs.readdirSync(dir)) if (match.test(f)) bump(path.join(dir, f)); } catch { /* missing */ }
  }
  return t;
}

let _cache = null;
function loadLearned() {
  let outTime = 0;
  try { outTime = fs.statSync(OUT_FILE).mtimeMs; } catch { /* not built yet */ }
  if (_cache && _cache.at >= newestInput()) return _cache.data;
  let data;
  if (outTime && outTime >= newestInput()) {
    try { data = JSON.parse(read(OUT_FILE)); } catch { data = null; }
  }
  if (!data) data = build();
  _cache = { at: Date.now(), data };
  return data;
}

// ── What the next run should be told ─────────────────────────────────────────

function lessonsFor(intel, resume) {
  const L = loadLearned();
  if (!L || !L.runs) return [];
  const out = [];

  for (const t of L.themes.filter((x) => x.runs >= 3).slice(0, 4)) {
    out.push(`The reviewer flagged "${t.label}" in ${t.runs} of ${L.runs} past runs. ${t.advice}`);
  }

  // Known gaps that this posting also asks for — still unsupported today?
  const gapNow = new Set((intel.structuralGaps || []).map((g) => normalize(g.term)));
  const repeat = (L.unsupported || []).filter((u) => [...gapNow].some((g) => g.includes(u.term) || u.term.includes(g)));
  if (repeat.length) {
    out.push(`You have hit these gaps before (${repeat.map((r) => `${r.term} ×${r.runs}`).join(', ')}). They recur across postings — treat them as known gaps, route to adjacent real evidence once, and do not spend a revision pass on them.`);
  }

  if (L.revision && L.revision.passes >= 4 && L.revision.stuck / L.revision.passes >= 0.4) {
    out.push(`Revision passes failed to beat the first draft in ${L.revision.stuck} of ${L.revision.passes} past multi-pass runs, and ${L.revision.regressed} regressed. Get the first draft right: it is the one that most often ships.`);
  }

  const fam = L.families && L.families[intel.family.id];
  if (fam && fam.runs >= 2 && fam.medianScore != null) {
    out.push(`Past ${intel.family.label} postings: ${fam.runs} runs, median reviewer score ${fam.medianScore}/100${fam.judged ? `, ${fam.cleared}/${fam.judged} judged worth acting on` : ''}.`);
  }
  const band = L.feasibility && L.feasibility[intel.feasibility.label];
  if (band && band.runs >= 2 && band.medianScore != null) {
    out.push(`Past "${intel.feasibility.label}" postings scored a median ${band.medianScore}/100 after full tailoring — that is the realistic range here.`);
  }
  return out.slice(0, 7);
}

function summary(L) {
  const out = [];
  out.push(`Learned from ${L.runs} past runs (${L.resumeRuns} résumés, ${L.letterRuns} letters) — median score ${L.medianScore ?? 'n/a'}, ${L.clearedRate ?? 'n/a'}% judged worth acting on.`);
  if (L.themes.length) { out.push('Recurring reviewer complaints:'); L.themes.forEach((t) => out.push(`  ${String(t.runs).padStart(3)} runs  ${t.label}`)); }
  if (L.unsupported.length) out.push(`Recurring unsupported requirements: ${L.unsupported.slice(0, 12).map((u) => `${u.term} ×${u.runs}`).join(', ')}`);
  out.push(`Revision loops: ${L.revision.passes} multi-pass runs, ${L.revision.stuck} never beat their first draft, ${L.revision.regressed} regressed.`);
  Object.entries(L.families).forEach(([id, f]) => out.push(`  ${id.padEnd(18)} ${f.runs} runs · median ${f.medianScore ?? 'n/a'}`));
  return out.join('\n');
}

if (require.main === module) {
  const L = build();
  console.log(summary(L));
  console.log(`\nSaved → ${OUT_FILE}`);
}

module.exports = { loadLearned, lessonsFor, recordRun, build, summary };
