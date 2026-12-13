/**
 * posting-fetch.js – turn a job-posting LINK into the three things every pipeline needs:
 * company, role and the full posting text (plus location / remote / salary when shown).
 *
 *   1 BROWSER   open the link in a real (headless) browser, as any visitor would. Most boards embed a
 *               schema.org JobPosting block for Google Jobs — when present it is used directly, with no
 *               model involved. Otherwise the visible posting text is taken from the page.
 *   2 EXTRACT   (only if there was no JobPosting block) a model separates the posting from the page chrome
 *               — nav, cookie banners, "similar jobs" — copying the posting VERBATIM, because the exact wording
 *               of the requirements is what the ATS term map matches on.
 *   3 FALLBACK  if the page is bot-protected or login-gated (Indeed and LinkedIn often are), ask Gemini on
 *               Vertex AI to retrieve the URL with its URL-context tool, and if that fails to find the same
 *               listing elsewhere via Google Search grounding (company careers page, other boards).
 *   4 VERIFY    deterministic: the extracted description must actually be present in the retrieved text
 *               (fidelity %), be long enough to be a posting, and carry no block-page markers. A model that
 *               "helpfully" rewrote or invented a posting is caught here, not trusted.
 *
 * What this deliberately does NOT do: defeat CAPTCHAs, log in, or evade bot protection. If a site refuses a
 * normal visitor and the fallback cannot find the listing, it says so and asks for the text to be pasted —
 * that is the honest outcome, and the pipelines work identically from pasted text.
 */

const { launchBrowser } = require('./generate');
const { research, writeJson, THINK, OUTPUT_FOR } = require('./gemini');
const { normalize } = require('./text-metrics');

const BLOCK_RE = /(captcha|verify you are (a )?human|verifying you are human|access denied|just a moment|unusual traffic|enable javascript and cookies|are you a robot|attention required|checking your browser|sign in to continue|log in to continue|please log in|security check)/i;
const MIN_POSTING_CHARS = 300;

// ── URL handling ─────────────────────────────────────────────────────────────

function assertPublicUrl(raw, allowPrivate = false) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { throw new Error('That does not look like a valid link.'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) links are supported.');
  const h = u.hostname.toLowerCase();
  if (!allowPrivate && (h === 'localhost' || h.endsWith('.local') || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1)/.test(h))) {
    throw new Error('Links to local or private addresses are not allowed.');
  }
  return u;
}

/**
 * Reduce a listing link to its canonical form. Search-result URLs on Indeed carry the open job as `vjk`,
 * and LinkedIn collection pages carry it as `currentJobId`; opening the canonical page is far more reliable
 * than opening a search page whose right-hand pane loads lazily.
 */
function normalizeUrl(raw, allowPrivate = false) {
  const u = assertPublicUrl(raw, allowPrivate);
  const h = u.hostname.toLowerCase();
  if (/(^|\.)indeed\./.test(h)) {
    const id = u.searchParams.get('jk') || u.searchParams.get('vjk');
    if (id) return `${u.protocol}//${u.hostname}/viewjob?jk=${id}`;
  }
  if (/(^|\.)linkedin\.com$/.test(h)) {
    const m = u.pathname.match(/\/jobs\/view\/(?:[^/]*-)?(\d{6,})/);
    const id = (m && m[1]) || u.searchParams.get('currentJobId');
    if (id) return `https://www.linkedin.com/jobs/view/${id}`;
  }
  ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'trackingId', 'refId', 'trk', 'fbclid', 'gclid'].forEach((p) => u.searchParams.delete(p));
  u.hash = '';
  return u.toString();
}

const siteOf = (url) => new URL(url).hostname.replace(/^www\./, '');

// ── 1. BROWSER ───────────────────────────────────────────────────────────────

/** Runs INSIDE the page. Self-contained: no closures over Node variables. */
function pageExtractor() {
  const q = (sel) => document.querySelector(sel);
  const txt = (el) => (el ? (el.innerText || el.textContent || '').trim() : '');
  const first = (sels, min = 1) => {
    for (const s of sels) { const t = txt(q(s)); if (t.length >= min) return { text: t, sel: s }; }
    return { text: '', sel: '' };
  };
  const out = { title: document.title, og: {}, ld: [], body: '', url: location.href };
  document.querySelectorAll('meta[property^="og:"],meta[name="description"]').forEach((m) => {
    out.og[m.getAttribute('property') || m.getAttribute('name')] = m.content;
  });
  document.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
    try { out.ld.push(JSON.parse(s.textContent)); } catch (e) { /* malformed block */ }
  });
  const desc = first([
    '#jobDescriptionText', '.jobsearch-JobComponent-description', '.jobs-description__content', '.show-more-less-html__markup',
    '.description__text', '[data-testid="job-description"]', '[class*="job-description"]', '[class*="jobDescription"]',
    '[id*="job-description"]', '[id*="jobDescription"]', 'article', 'main',
  ], 300);
  out.description = desc.text;
  out.company = first(['[data-testid="inlineHeader-companyName"]', '[data-testid="company-name"]', '[data-company-name="true"]', '.topcard__org-name-link', '.jobsearch-CompanyInfoContainer a', 'a[href*="/company/"]']).text;
  out.role = first(['[data-testid="jobsearch-JobInfoHeader-title"]', '.jobsearch-JobInfoHeader-title', '.top-card-layout__title', 'h1']).text;
  out.location = first(['[data-testid="inlineHeader-companyLocation"]', '[data-testid="job-location"]', '.topcard__flavor--bullet']).text;
  out.body = (document.body.innerText || '').slice(0, 60000);
  return out;
}

async function scrapePage(url) {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    // An ordinary desktop browser identity — no stealth tricks. A site that still refuses is respected.
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
    await page.setViewport({ width: 1366, height: 900 });
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForNetworkIdle({ idleTime: 800, timeout: 8000 }).catch(() => {});
    const data = await page.evaluate(pageExtractor);
    return { ...data, status: resp ? resp.status() : 0 };
  } finally {
    await browser.close();
  }
}

// ── schema.org JobPosting ────────────────────────────────────────────────────

function htmlToText(html) {
  return String(html || '')
    .replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6]|ul|ol)>/gi, '\n').replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
}

function findJobPosting(ld) {
  const queue = [].concat(ld || []);
  while (queue.length) {
    const n = queue.shift();
    if (!n || typeof n !== 'object') continue;
    if (Array.isArray(n)) { queue.push(...n); continue; }
    if (n['@graph']) queue.push(...[].concat(n['@graph']));
    const type = [].concat(n['@type'] || []).join(' ');
    if (/JobPosting/i.test(type)) return n;
  }
  return null;
}

function fromJobPosting(jp) {
  const org = jp.hiringOrganization;
  const addr = [].concat(jp.jobLocation || [])[0];
  const a = (addr && addr.address) || {};
  const loc = [a.addressLocality, a.addressRegion, typeof a.addressCountry === 'string' ? a.addressCountry : a.addressCountry && a.addressCountry.name]
    .filter(Boolean).join(', ');
  const sal = jp.baseSalary && jp.baseSalary.value;
  const salary = sal ? [sal.minValue, sal.maxValue].filter((x) => x != null).join('–') + (jp.baseSalary.currency ? ` ${jp.baseSalary.currency}` : '') + (sal.unitText ? ` per ${String(sal.unitText).toLowerCase()}` : '') : '';
  const remote = /TELECOMMUTE/i.test(String(jp.jobLocationType || '')) ? 'remote' : 'unknown';
  return {
    company: (typeof org === 'string' ? org : org && org.name) || '',
    role: jp.title || '',
    location: loc,
    remote,
    employmentType: [].concat(jp.employmentType || []).join(', '),
    salary,
    postedDate: jp.datePosted || '',
    description: htmlToText(jp.description),
  };
}

// ── 2. EXTRACT (model separates the posting from the page) ───────────────────

const str = { type: 'string' };
const EXTRACT_SCHEMA = {
  type: 'object',
  properties: {
    isJobPosting: { type: 'boolean' },
    company: str, role: str, location: str,
    remote: { type: 'string', enum: ['remote', 'hybrid', 'onsite', 'unknown'] },
    employmentType: str, salary: str, postedDate: str,
    description: str,
    notes: str,
  },
  required: ['isJobPosting', 'company', 'role', 'description'],
};

async function extractWithModel(text, url) {
  return writeJson(
    [
      'You extract a single job posting from the raw text of a web page (or from a retrieval result).',
      'Rules:',
      '- `description` is the posting itself: title block, about-the-role, responsibilities, requirements,',
      '  qualifications, preferred skills, benefits and any location / eligibility / on-site / visa / clearance',
      '  statements. Copy it VERBATIM from the text. Never summarise, paraphrase, merge or reorder the requirements —',
      '  their exact wording is matched against a résumé later.',
      '- Remove only the page chrome: navigation, cookie banners, sign-in prompts, "similar jobs", "people also',
      '  viewed", footers, ads, and company boilerplate that is clearly not part of this posting.',
      '- company and role are the hiring employer and the job title as the posting states them. If the page is posted',
      '  by a recruiter or staffing agency and the real employer is not named, put the agency name and say so in notes.',
      '- If the text is not a job posting (a search results page, a login wall, an error page), set',
      '  isJobPosting to false and leave description empty. Do not invent a posting.',
      '- remote: remote / hybrid / onsite only when the text says so; otherwise unknown.',
    ].join('\n'),
    `Page URL: ${url}\n\n=== PAGE TEXT ===\n${String(text).slice(0, 28000)}`,
    { responseSchema: EXTRACT_SCHEMA, temperature: 0.1, thinkingBudget: THINK.low, maxOutputTokens: OUTPUT_FOR(THINK.low, 8192), label: 'Gemini posting extraction' }
  );
}

// ── 3. FALLBACK (Vertex AI: URL context + Google Search grounding) ───────────

async function retrieveWithVertex(url, hint = {}) {
  const prompt = [
    `Retrieve the job posting at this URL using your URL-fetching tool: ${url}`,
    hint.title ? `(The page title was: "${hint.title}")` : '',
    '',
    'Output the COMPLETE posting text verbatim: job title, company, location, employment type and salary if shown,',
    'responsibilities, requirements, qualifications, preferred skills and benefits. Do not summarise or paraphrase',
    'any requirement — quote it exactly.',
    '',
    'If the URL cannot be opened (login wall, bot protection, expired listing), search the web for the SAME listing —',
    'job title + company, quoting distinctive sentences — on the company\'s own careers site or another job board,',
    'and use that. Put the URL you actually used on the first line as: SOURCE: <url>',
    'If you cannot find the posting, reply with exactly: UNABLE TO RETRIEVE',
  ].filter(Boolean).join('\n');
  const r = await research(prompt, {
    tools: [{ urlContext: {} }, { googleSearch: {} }],
    thinkingBudget: THINK.low, temperature: 0.1,
  });
  if (!r.text || /UNABLE TO RETRIEVE/i.test(r.text.slice(0, 200)) || r.text.length < MIN_POSTING_CHARS) {
    throw new Error('Vertex AI could not retrieve this posting.');
  }
  const m = r.text.match(/^\s*SOURCE:\s*(\S+)/im);
  return { text: r.text, sources: r.sources, usedUrl: m ? m[1] : url };
}

// ── 4. VERIFY ────────────────────────────────────────────────────────────────

/**
 * What share of the extracted description's word-sequences appear in the text it was extracted from?
 * ~100% means a clean copy; low means the model rewrote or invented text.
 */
function fidelity(description, sourceText) {
  const words = normalize(description).split(' ').filter(Boolean);
  if (words.length < 12) return 0;
  const src = ` ${normalize(sourceText)} `;
  let hit = 0;
  let total = 0;
  for (let i = 0; i + 6 <= words.length; i += 3) {
    total += 1;
    if (src.includes(` ${words.slice(i, i + 6).join(' ')} `)) hit += 1;
  }
  return total ? Math.round((hit / total) * 100) : 0;
}

// ── Orchestration ────────────────────────────────────────────────────────────

/**
 * @returns {Promise<{url:string, site:string, via:string, company:string, role:string, location:string,
 *   remote:string, employmentType:string, salary:string, postedDate:string, description:string,
 *   fidelity:number, confidence:'high'|'medium'|'low', warnings:string[], sources:object[]}>}
 */
async function fetchPosting(rawUrl, { log = () => {}, allowPrivate = false } = {}) {
  const url = normalizeUrl(rawUrl, allowPrivate);
  const warnings = [];
  const site = siteOf(url);
  let scraped = null;
  let scrapeError = null;

  log(`🌐 Opening ${site} in a browser…`);
  try {
    scraped = await scrapePage(url);
  } catch (err) {
    scrapeError = err.message;
    log(`   browser could not load the page (${err.message})`);
  }

  // The page itself, if it is a usable posting.
  if (scraped) {
    const head = `${scraped.title}\n${scraped.body.slice(0, 1500)}`;
    const blocked = scraped.status >= 400 || BLOCK_RE.test(head);
    const jp = findJobPosting(scraped.ld);

    if (jp && !blocked) {
      const f = fromJobPosting(jp);
      if (f.description.length >= MIN_POSTING_CHARS && f.role && f.company) {
        log('   ✓ read the structured job data embedded in the page');
        return { url, site, via: 'json-ld', ...f, fidelity: 100, confidence: 'high', warnings, sources: [] };
      }
    }

    const pageText = scraped.description.length >= MIN_POSTING_CHARS ? scraped.description : scraped.body;
    if (!blocked && pageText.length >= MIN_POSTING_CHARS) {
      try {
        log('   reading the posting from the page text…');
        const header = [scraped.role && `Title: ${scraped.role}`, scraped.company && `Company: ${scraped.company}`, scraped.location && `Location: ${scraped.location}`].filter(Boolean).join('\n');
        const source = `${header}\n\n${pageText}`;
        const x = await extractWithModel(source, url);
        const fid = fidelity(x.description, source);
        if (x.isJobPosting && x.description.length >= MIN_POSTING_CHARS && fid >= 70) {
          if (fid < 90) warnings.push(`The extracted text matches the page ${fid}% — a little was reworded; skim it against the listing.`);
          return {
            url, site, via: 'browser', company: x.company || scraped.company, role: x.role || scraped.role,
            location: x.location || scraped.location, remote: x.remote || 'unknown', employmentType: x.employmentType || '',
            salary: x.salary || '', postedDate: x.postedDate || '', description: x.description.trim(),
            fidelity: fid, confidence: fid >= 90 ? 'high' : 'medium', warnings, sources: [],
          };
        }
        log(`   the page did not yield a clean posting${x.isJobPosting ? ` (fidelity ${fid}%)` : ' (not a job posting)'}`);
      } catch (err) {
        log(`   extraction failed (${err.message})`);
      }
    } else if (blocked) {
      log(`   the site served a bot-protection or sign-in page${scraped.status ? ` (HTTP ${scraped.status})` : ''}`);
    }
  }

  // Fallback: Vertex AI retrieves the URL, or finds the same listing elsewhere.
  log('🔎 Asking Gemini on Vertex AI to retrieve the listing (URL context + Google Search)…');
  let got;
  try {
    got = await retrieveWithVertex(url, { title: scraped && scraped.title });
  } catch (err) {
    throw new Error(
      `Could not read that posting automatically${scrapeError ? ` (${scrapeError})` : ''}. ` +
      'The site is probably blocking automated visitors or requiring a sign-in. Open the link, copy the posting text and paste it instead — everything works the same from pasted text.'
    );
  }
  const x = await extractWithModel(got.text, got.usedUrl);
  const fid = fidelity(x.description, got.text);
  if (!x.isJobPosting || x.description.length < MIN_POSTING_CHARS || fid < 70) {
    throw new Error('Gemini found something at that link but it did not look like a complete job posting. Please paste the posting text instead.');
  }
  const sameSite = (() => { try { return siteOf(got.usedUrl) === site; } catch { return false; } })();
  if (!sameSite) warnings.push(`The original link was not readable, so the listing was found at ${got.usedUrl}. Confirm it is the same job.`);
  warnings.push('Retrieved through Google Search grounding rather than the page itself — skim the text against the listing before relying on it.');
  return {
    url, site, via: 'vertex-url-context', company: x.company, role: x.role, location: x.location || '', remote: x.remote || 'unknown',
    employmentType: x.employmentType || '', salary: x.salary || '', postedDate: x.postedDate || '', description: x.description.trim(),
    fidelity: fid, confidence: sameSite && fid >= 90 ? 'medium' : 'low', warnings, sources: got.sources,
  };
}

/** CLI helper: fetch with progress lines and a one-line summary. */
async function loadPostingFromUrl(url, log = console.log) {
  const p = await fetchPosting(url, { log });
  log(`   ✓ ${p.role} @ ${p.company}${p.location ? ` — ${p.location}` : ''} · ${p.description.length} characters · via ${p.via} (${p.confidence} confidence)`);
  p.warnings.forEach((w) => log(`   ⚠ ${w}`));
  return p;
}

module.exports = { fetchPosting, loadPostingFromUrl, normalizeUrl, fidelity, findJobPosting, fromJobPosting, htmlToText, BLOCK_RE };
