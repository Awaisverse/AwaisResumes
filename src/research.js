/**
 * research.js – deep company research as a standalone command.
 *
 *   npm run research -- --company "Acme" --role "AI Engineer" --job-file jd.txt --depth deep
 *   flags: --location "Berlin"  --depth quick|standard|deep (default deep)  --fresh (ignore the cache)
 *
 * Plans an investigation specific to this company, role and your résumé's hard filters and gaps, runs it as
 * Google-Search-grounded tracks on Vertex AI / Gemini, verifies the result against the searches, and saves a
 * dossier to "company research/". The same dossier is reused by `npm run tailor` and `npm run cover`.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { runResearch, reportResearch, saveDossier, DEPTHS } = require('./company-research');
const { analyzePosting } = require('./hiring-intel');
const { loadResume } = require('./cover-core');
const { hasKey } = require('./gemini');

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : undefined; };
const ask = (rl, q) => new Promise((res) => rl.question(q, (a) => res(a.trim())));

(async () => {
  if (!hasKey()) { console.error('No Gemini credentials — see .env.example.'); process.exit(1); }
  let company = arg('company');
  let role = arg('role');
  let jobDesc = arg('job-file') ? fs.readFileSync(path.resolve(arg('job-file')), 'utf8') : (arg('job') || '');
  if (!company || !role) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    company = company || await ask(rl, 'Company: ');
    role = role || await ask(rl, 'Role: ');
    rl.close();
  }
  if (!company) { console.error('A company name is required.'); process.exit(1); }
  const depth = DEPTHS[arg('depth')] ? arg('depth') : 'deep';
  const { resume } = loadResume('en');
  const intel = jobDesc ? analyzePosting({ jobDesc, role, company, resume }) : null;
  if (!jobDesc) console.log('(No posting given — researching the company and role title only.)');

  console.log(`\n🔬 Researching ${company} — ${role} (${depth})`);
  const r = await runResearch({
    company, role, location: arg('location') || '', jobDesc, intel, resume, depth,
    force: process.argv.includes('--fresh'), onProgress: (s, d) => reportResearch(s, d),
  });
  const file = saveDossier(r);
  const d = r.dossier;
  if (d) {
    console.log(`\n🎯 Verdict: ${d.verdict.worthApplying.toUpperCase()} — ${d.verdict.reasoning}`);
    (d.knockoutAnswers || []).forEach((k) => console.log(`   • ${k.filter}: ${k.finding}`));
    const v = d.verification;
    if (v) console.log(`   Verification: ${v.unverifiedFigures.length} unmatched figure(s), ${v.ungroundedSources.length} unmatched source(s), ${v.droppedQuotes.length} dropped quote(s)`);
  }
  (r.warnings || []).forEach((w) => console.log(`   ⚠ ${w}`));
  console.log(`\n✅ Dossier → ${file}\n   ${r.sources.length} sources · ${r.queries.length} searches`);
})().catch((e) => { console.error(`\n❌ ${e.message}`); process.exit(1); });
