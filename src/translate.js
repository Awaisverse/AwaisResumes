#!/usr/bin/env node
/**
 * translate.js – Use Claude to translate data/resume.json into other languages.
 *
 * Produces data/resume-{lang}.json for each target, preserving the exact JSON
 * schema so the same template renders every language identically.
 *
 * Usage:
 *   node src/translate.js              # translate into all targets (fr, es, de, ar)
 *   node src/translate.js fr de        # only the languages you list
 *
 * Env: ANTHROPIC_API_KEY must be set (or in .env)
 *
 * NOTE: The committed data/resume-*.json files are already translated. Run this
 * only when you change the English source (data/resume.json) and want the other
 * languages refreshed to match.
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const Anthropic = require('@anthropic-ai/sdk');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = path.join(ROOT, 'data', 'resume.json');
const MODEL = 'claude-sonnet-4-6'; // matches src/ai-enhance.js

const TARGETS = {
  fr: { name: 'French', dir: 'ltr' },
  es: { name: 'Spanish', dir: 'ltr' },
  de: { name: 'German', dir: 'ltr' },
  ar: { name: 'Arabic', dir: 'rtl' },
};

function systemPrompt(langName, dir) {
  return `You are an expert professional resume translator. Translate the given resume JSON into ${langName}.

TRANSLATE (into ${langName}):
- personal.title, personal.availability
- summary
- every experience[].role and experience[].bullets[]
- education[].degree and education[].detail (translate label words like "CGPA"/"Grade")
- skills[].category (the category LABELS only)
- projects[].tagline and projects[].bullets[]
- meta.labels (all six section headings)
- month names and the word "Present" inside startDate/endDate (e.g. "Jun 2026" → localized month; "Present" → localized)

KEEP EXACTLY AS-IS (do NOT translate):
- personal.name, personal.phone, personal.email, linkedin/github label + url
- company names, education[].institution names
- skills[].items (technology names stay in English)
- projects[].name and projects[].url
- certifications[].name, certifications[].issuer, certifications[].url
- proper nouns and product names anywhere (Claude API, MCP, HubSpot, Slack, React, Python, etc.)

Also set: meta.lang to the correct ISO code, meta.dir to "${dir}".

Return ONLY valid JSON with the EXACT same structure and keys as the input. No markdown fences, no commentary.`;
}

async function translateTo(client, resume, code) {
  const { name, dir } = TARGETS[code];
  process.stdout.write(`  ${code} (${name})... `);

  const message = await client.messages.create({
    model: MODEL,
    max_tokens: 8192,
    system: systemPrompt(name, dir),
    messages: [
      {
        role: 'user',
        content: `Translate this resume JSON into ${name}:\n\n${JSON.stringify(resume, null, 2)}`,
      },
    ],
  });

  const raw = message.content[0].text.trim();
  const jsonText = raw.replace(/^```(?:json)?\n?/i, '').replace(/\n?```$/i, '');
  const parsed = JSON.parse(jsonText); // throws on bad JSON → caught by caller

  const out = path.join(ROOT, 'data', `resume-${code}.json`);
  fs.writeFileSync(out, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  console.log(`→ ${path.relative(ROOT, out)}`);
}

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('Error: ANTHROPIC_API_KEY is not set. Add it to .env:\n  ANTHROPIC_API_KEY=sk-ant-...');
    process.exit(1);
  }

  const requested = process.argv.slice(2).map((s) => s.toLowerCase());
  const codes = requested.length ? requested.filter((c) => TARGETS[c]) : Object.keys(TARGETS);
  if (!codes.length) {
    console.error(`No valid targets. Choose from: ${Object.keys(TARGETS).join(', ')}`);
    process.exit(1);
  }

  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const resume = JSON.parse(fs.readFileSync(SOURCE, 'utf8'));

  console.log(`Translating ${path.relative(ROOT, SOURCE)} → ${codes.join(', ')}\n`);
  for (const code of codes) {
    try {
      await translateTo(client, resume, code);
    } catch (err) {
      console.error(`\n  Failed on ${code}: ${err.message}`);
    }
  }
  console.log('\nNext: npm run generate:all');
}

main().catch((err) => {
  console.error('translate failed:', err.message);
  process.exit(1);
});
