/**
 * apply.js – one link in, a finished application out.
 *
 *   npm run apply -- --url "https://www.indeed.com/viewjob?jk=..."
 *   options:  --docs both|resume|cover   (default both)
 *             --research quick|standard|deep|off   (default standard)
 *             --lang en|fr|es|de|ar   --manager "Jane Doe"   --fresh (redo cached research)
 *             --yes   do not stop to ask when the role looks like a long shot
 *
 * The whole chain, in order:
 *   1 FETCH     open the link, read the posting (browser → embedded job data → Vertex AI fallback), verify it
 *   2 ANALYSE   the hiring-intelligence read: feasibility, hard filters, which requirements you can honestly show
 *   3 RESEARCH  planned, Google-grounded investigation of the employer → company dossier (cached)
 *   4 WRITE     tailored résumé and cover letter, each analysed → drafted → audited → screened
 *
 * Steps 1–3 happen once; the two documents then reuse the posting file and the cached dossier, so nothing is
 * fetched or researched twice. The posting is archived to "job postings/" so the application can be re-run later.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');
const { loadPostingFromUrl } = require('./posting-fetch');
const { analyzePosting, summarize } = require('./hiring-intel');
const { runResearch, reportResearch, saveDossier } = require('./company-research');
const { loadResume, sanitize } = require('./cover-core');
const { hasKey } = require('./gemini');

const ROOT = path.resolve(__dirname, '..');
const POSTINGS_DIR = path.join(ROOT, 'job postings');

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : undefined; };
const flag = (n) => process.argv.includes(`--${n}`);
const ask = (q) => new Promise((res) => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question(q, (a) => { rl.close(); res(a.trim()); });
});

function run(script, args) {
  const r = spawnSync(process.execPath, [path.join(__dirname, script), ...args], { stdio: 'inherit', cwd: ROOT });
  return r.status === 0;
}

(async () => {
  const url = arg('url');
  if (!url) { console.error('Usage: npm run apply -- --url "<link to the job posting>"'); process.exit(1); }
  if (!hasKey()) { console.error('No Gemini credentials — see .env.example.'); process.exit(1); }

  const docs = ['both', 'resume', 'cover'].includes(arg('docs')) ? arg('docs') : 'both';
  const depth = ['off', 'quick', 'standard', 'deep'].includes(arg('research')) ? arg('research') : 'standard';
  const lang = arg('lang') || 'en';
  const interactive = Boolean(process.stdin.isTTY) && !flag('yes');

  // ── 1. FETCH ──
  console.log('\n🔗 Step 1/4 — reading the posting');
  const p = await loadPostingFromUrl(url);
  const role = arg('role') || p.role;
  const company = arg('company') || p.company;
  if (!company || !role) throw new Error('The posting did not name a company and role — pass --company and --role.');

  fs.mkdirSync(POSTINGS_DIR, { recursive: true });
  const postingFile = path.join(POSTINGS_DIR, `${sanitize(company)}-${sanitize(role)}.txt`);
  fs.writeFileSync(postingFile, [
    `${role} — ${company}`, p.location ? `Location: ${p.location}` : '', p.employmentType ? `Type: ${p.employmentType}` : '',
    p.salary ? `Salary: ${p.salary}` : '', `Source: ${p.url}`, `Retrieved: ${new Date().toISOString()} via ${p.via}`, '', p.description, '',
  ].filter((l, i) => l !== '' || i > 4).join('\n'), 'utf8');
  console.log(`   Archived → ${postingFile}`);

  // ── 2. ANALYSE ──
  console.log('\n🧭 Step 2/4 — can this application be won?');
  const { resume } = loadResume('en');
  const intel = analyzePosting({ jobDesc: p.description, role, company, resume });
  console.log(summarize(intel).split('\n').map((l) => `   ${l}`).join('\n'));
  if (intel.feasibility.label === 'long-shot' && interactive) {
    const a = await ask('\n   This looks like a long shot. Continue anyway? [y/N] ');
    if (!/^y/i.test(a)) { console.log('   Stopped. Nothing was written. (Re-run with --yes to skip this question.)'); return; }
  }

  // ── 3. RESEARCH ──
  if (depth !== 'off') {
    console.log(`\n🔬 Step 3/4 — researching ${company} (${depth})`);
    const r = await runResearch({
      company, role, location: p.location, jobDesc: p.description, intel, resume, depth,
      force: flag('fresh'), onProgress: (s, d) => reportResearch(s, d),
    });
    try { saveDossier(r); } catch { /* the dossier file is a courtesy */ }
    if (r.dossier && r.dossier.verdict) {
      console.log(`\n   🎯 Research verdict: ${r.dossier.verdict.worthApplying.toUpperCase()} — ${r.dossier.verdict.reasoning.slice(0, 280)}`);
      if (r.dossier.verdict.worthApplying === 'no' && interactive) {
        const a = await ask('\n   The research advises against this role. Continue anyway? [y/N] ');
        if (!/^y/i.test(a)) { console.log('   Stopped. The dossier is saved in "company research/".'); return; }
      }
    }
  } else {
    console.log('\n🔬 Step 3/4 — research skipped (--research off)');
  }

  // ── 4. WRITE ──
  const common = ['--company', company, '--role', role, '--job-file', postingFile, '--lang', lang, '--research', depth];
  let ok = true;
  if (docs !== 'cover') {
    console.log('\n📄 Step 4/4 — tailored résumé');
    ok = run('tailor-resume.js', common) && ok;
  }
  if (docs !== 'resume') {
    console.log('\n✉️  Step 4/4 — cover letter');
    const extra = [];
    if (p.location) extra.push('--location', p.location);
    if (arg('manager')) extra.push('--manager', arg('manager'));
    ok = run('cover-letter.js', [...common, ...extra]) && ok;
  }

  console.log(ok
    ? '\n✅ Application ready — see "tailored resumes/", "cover letters/" and "company research/".'
    : '\n⚠ Finished with errors — see the messages above.');
})().catch((e) => { console.error(`\n❌ ${e.message}`); process.exit(1); });
