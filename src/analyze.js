/**
 * analyze.js – run the hiring-intelligence step on its own (no model, no network).
 *
 *   npm run analyze -- --company "Acme" --role "AI Engineer" --job-file jd.txt
 *   npm run analyze -- --role "AI Engineer" --job "Paste the posting text"
 *   add --json for the raw structure
 *
 * Instant and free: use it to decide whether a posting is worth a full tailoring run.
 */
const fs = require('fs');
const path = require('path');
const { analyzePosting, summarize } = require('./hiring-intel');
const { loadResume } = require('./cover-core');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const jobFile = arg('job-file');
const jobDesc = jobFile ? fs.readFileSync(path.resolve(jobFile), 'utf8') : (arg('job') || '');
if (!jobDesc.trim()) {
  console.error('Provide the posting with --job-file <path> or --job "<text>".');
  process.exit(1);
}
const { resume } = loadResume('en');
const intel = analyzePosting({ jobDesc, role: arg('role') || '', company: arg('company') || '', resume });
console.log(process.argv.includes('--json') ? JSON.stringify(intel, null, 2) : summarize(intel));
