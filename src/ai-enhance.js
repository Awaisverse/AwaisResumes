#!/usr/bin/env node
/**
 * ai-enhance.js – Use Claude to tailor resume.json for a specific job description
 *
 * Usage:
 *   node src/ai-enhance.js                               # interactive: paste job description
 *   node src/ai-enhance.js --job "job desc text"         # inline job description
 *   node src/ai-enhance.js --input data/resume.json --job "..." --out data/tailored.json
 *   node src/ai-enhance.js --ats                         # ATS analysis only (no job desc needed)
 *
 * Env: ANTHROPIC_API_KEY must be set (or in .env)
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const Anthropic = require('@anthropic-ai/sdk');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const ROOT = path.resolve(__dirname, '..');
const MODEL = 'claude-sonnet-4-6';

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    input: path.join(ROOT, 'data', 'resume.json'),
    out: null,
    job: null,
    ats: false,
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--input' && args[i + 1]) opts.input = path.resolve(args[++i]);
    else if (args[i] === '--out' && args[i + 1]) opts.out = path.resolve(args[++i]);
    else if (args[i] === '--job' && args[i + 1]) opts.job = args[++i];
    else if (args[i] === '--ats') opts.ats = true;
  }
  if (!opts.out) {
    const base = path.basename(opts.input, '.json');
    opts.out = path.join(ROOT, 'data', `${base}-tailored.json`);
  }
  return opts;
}

async function readFromStdin(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    console.log(prompt);
    console.log('(Paste text, then press Enter twice + Ctrl+D on Unix, or Ctrl+Z on Windows)\n');
    let text = '';
    rl.on('line', (line) => { text += line + '\n'; });
    rl.on('close', () => resolve(text.trim()));
  });
}

async function tailorResume(client, resumeData, jobDescription) {
  console.log('\nClaude is tailoring your resume...\n');

  const message = await client.messages.create({
    model: MODEL,
    max_tokens: 4096,
    system: `You are an expert resume writer and ATS optimization specialist.
You receive a resume in JSON format and a job description.
Your task: rewrite ONLY the resume fields that benefit from tailoring — summary, bullet points, and skills ordering.
Do NOT invent experience or qualifications the candidate doesn't have.
Do NOT change personal info, education dates, or company names.
Return ONLY valid JSON matching the exact same schema as the input.`,
    messages: [
      {
        role: 'user',
        content: `Here is my resume JSON:\n\n${JSON.stringify(resumeData, null, 2)}\n\n---\n\nJob Description:\n\n${jobDescription}\n\n---\n\nReturn the tailored resume as valid JSON only, no markdown fences.`,
      },
    ],
  });

  const rawText = message.content[0].text.trim();
  // Strip markdown fences if Claude included them
  const jsonText = rawText.replace(/^```(?:json)?\n?/i, '').replace(/\n?```$/i, '');

  try {
    return JSON.parse(jsonText);
  } catch {
    console.error('Claude returned invalid JSON. Raw output saved to output/ai-raw.txt');
    fs.mkdirSync(path.join(ROOT, 'output'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'output', 'ai-raw.txt'), rawText, 'utf8');
    throw new Error('JSON parse failed — check output/ai-raw.txt');
  }
}

async function atsAnalysis(client, resumeData) {
  console.log('\nClaude is analysing your resume for ATS compatibility...\n');

  const message = await client.messages.create({
    model: MODEL,
    max_tokens: 2048,
    system: `You are an ATS (Applicant Tracking System) expert.
Analyse the resume and return a structured report with:
1. ATS Score (0-100)
2. Keyword density issues
3. Formatting warnings (anything that confuses parsers)
4. Top 5 missing keywords for a Software Engineer role
5. Concrete action items (numbered list)
Be direct and specific.`,
    messages: [
      {
        role: 'user',
        content: `Analyse this resume JSON for ATS compatibility:\n\n${JSON.stringify(resumeData, null, 2)}`,
      },
    ],
  });

  return message.content[0].text;
}

async function main() {
  const opts = parseArgs();

  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('Error: ANTHROPIC_API_KEY is not set.\nCreate a .env file with:\n  ANTHROPIC_API_KEY=sk-ant-...\n');
    process.exit(1);
  }

  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const resumeData = JSON.parse(fs.readFileSync(opts.input, 'utf8'));

  if (opts.ats) {
    const report = await atsAnalysis(client, resumeData);
    console.log('\n── ATS Analysis Report ──────────────────────────────────\n');
    console.log(report);
    const reportPath = path.join(ROOT, 'output', 'ats-report.md');
    fs.mkdirSync(path.join(ROOT, 'output'), { recursive: true });
    fs.writeFileSync(reportPath, `# ATS Analysis\n\n${report}\n`, 'utf8');
    console.log(`\nReport saved → ${reportPath}`);
    return;
  }

  const jobDesc = opts.job || (await readFromStdin('Paste the job description:'));
  if (!jobDesc) {
    console.error('No job description provided.');
    process.exit(1);
  }

  const tailored = await tailorResume(client, resumeData, jobDesc);
  fs.writeFileSync(opts.out, JSON.stringify(tailored, null, 2), 'utf8');
  console.log(`Tailored resume saved → ${opts.out}`);
  console.log('\nNext step: run  npm run generate -- ' + opts.out);
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
