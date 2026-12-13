/**
 * gemini.js – Gemini wrapper for the cover-letter bot and the résumé tailor.
 *
 * AUTH — two paths, auto-detected (override with GEMINI_AUTH=vertex|apikey):
 *   • vertex  – a Google service account in .env (GOOGLE_PALM_API_SECRET_*).
 *               Preferred when present: keys don't expire the way pasted
 *               AI-Studio tokens do, and grounding/thinking are all enabled.
 *   • apikey  – a plain AI Studio key in GEMINI_API_KEY (free tier).
 *               Note: only long-lived `AIza…` keys work here. Ephemeral
 *               `AQ.…` tokens are short-lived and return 401 once expired.
 *
 * CAPABILITIES — kept separate because Gemini cannot combine Google Search
 * grounding with JSON output mode in one request:
 *   • research()  → grounded with live Google Search; prose + cited sources.
 *   • writeJson() → strict JSON out, optional responseSchema, optional
 *                   "thinking budget" so the model reasons before answering.
 *
 * Every call retries transient failures (429/500/503) with exponential backoff,
 * and a JSON call that comes back unparseable is retried once at a lower
 * temperature before giving up.
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const LOCATION = process.env.GOOGLE_CLOUD_LOCATION || 'us-central1';

// Thinking budgets (tokens the model may spend reasoning before it answers).
// Higher = more deliberate. Tuned per stage; see cover-core.js.
//
// IMPORTANT: thinking tokens are billed against maxOutputTokens. A call with
// thinkingBudget 8192 and maxOutputTokens 8192 can spend its entire allowance
// reasoning and return a truncated (unparseable) object. Always give a thinking
// stage headroom — roughly 2–3× its budget. See OUTPUT_FOR() below.
const THINK = { off: 0, low: 1024, medium: 4096, high: 8192 };

/** Sensible maxOutputTokens for a stage that thinks: room to reason AND answer. */
const OUTPUT_FOR = (thinkingBudget, answerTokens = 6144) => thinkingBudget + answerTokens;

const SA = 'GOOGLE_PALM_API_SECRET_';

/** Assemble service-account credentials from the flattened .env vars. */
function serviceAccount() {
  const email = process.env[SA + 'CLIENT_EMAIL'];
  const key = process.env[SA + 'PRIVATE_KEY'];
  const project = process.env[SA + 'PROJECT_ID'];
  if (!email || !key || !project) return null;
  return {
    type: 'service_account',
    project_id: project,
    private_key_id: process.env[SA + 'PRIVATE_KEY_ID'],
    // .env stores the PEM with literal \n escapes; the JWT signer needs real newlines.
    private_key: key.replace(/\\n/g, '\n'),
    client_email: email,
    client_id: process.env[SA + 'CLIENT_ID'],
    token_uri: process.env[SA + 'TOKEN_URI'] || 'https://oauth2.googleapis.com/token',
  };
}

function apiKey() {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
}

/** Which auth path will be used: 'vertex' | 'apikey' | null. */
function authMode() {
  const forced = (process.env.GEMINI_AUTH || '').toLowerCase();
  if (forced === 'vertex') return serviceAccount() ? 'vertex' : null;
  if (forced === 'apikey') return apiKey() ? 'apikey' : null;
  if (serviceAccount()) return 'vertex';
  if (apiKey()) return 'apikey';
  return null;
}

/** Human-readable auth/model summary — used by the CLI banner and /api/status. */
function authInfo() {
  const mode = authMode();
  const sa = serviceAccount();
  return {
    mode,
    model: MODEL,
    ready: Boolean(mode),
    detail:
      mode === 'vertex' ? `Vertex AI · project ${sa.project_id} · ${LOCATION}`
      : mode === 'apikey' ? 'Google AI Studio API key'
      : 'no credentials found',
  };
}

let _ai;
// @google/genai ships as an ES module; dynamic import() loads it cleanly
// from this CommonJS project regardless of how it's packaged.
async function getClient() {
  const mode = authMode();
  if (!mode) {
    throw new Error(
      'No Gemini credentials found.\n' +
        'Either add a free AI Studio key (https://aistudio.google.com/apikey) to .env:\n' +
        '  GEMINI_API_KEY=AIza...\n' +
        'or provide a Google service account via the GOOGLE_PALM_API_SECRET_* variables.'
    );
  }
  if (!_ai) {
    const { GoogleGenAI } = await import('@google/genai');
    if (mode === 'vertex') {
      const creds = serviceAccount();
      _ai = new GoogleGenAI({
        vertexai: true,
        project: creds.project_id,
        location: LOCATION,
        googleAuthOptions: {
          credentials: creds,
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
        },
      });
    } else {
      _ai = new GoogleGenAI({ apiKey: apiKey() });
    }
  }
  return _ai;
}

// ── Retry ────────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Rate limits, overloads and 5xx are worth retrying; auth/quota errors are not. */
function isTransient(err) {
  const s = String((err && err.message) || err);
  return /\b(429|500|502|503|504)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|overloaded|ECONNRESET|ETIMEDOUT|fetch failed/i.test(s);
}

async function withRetry(fn, { attempts = 3, label = 'Gemini' } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (i === attempts - 1 || !isTransient(err)) break;
      await sleep(700 * 2 ** i + Math.random() * 300); // 0.7s, 1.4s, 2.8s (+jitter)
    }
  }
  const e = new Error(`${label} call failed: ${(last && last.message) || last}`);
  e.cause = last;
  throw e;
}

// ── Capabilities ─────────────────────────────────────────────────────────────

/**
 * Run a research prompt grounded in live Google Search.
 * @returns {{ text: string, sources: {title:string, uri:string}[], queries: string[] }}
 */
async function research(prompt, options = {}) {
  const ai = await getClient();
  const response = await withRetry(
    () =>
      ai.models.generateContent({
        model: MODEL,
        contents: prompt,
        config: {
          // Search grounding by default; callers can add e.g. { urlContext: {} } to fetch a specific link.
          tools: options.tools || [{ googleSearch: {} }],
          temperature: options.temperature ?? 0.4,
          // Grounded research benefits from a little planning before searching.
          thinkingConfig: { thinkingBudget: options.thinkingBudget ?? THINK.low },
        },
      }),
    { label: 'Gemini research' }
  );

  const cand = (response.candidates && response.candidates[0]) || {};
  const gm = cand.groundingMetadata || {};
  const chunks = gm.groundingChunks || [];

  const seen = new Set();
  const sources = [];
  for (const c of chunks) {
    const web = c && c.web;
    if (web && web.uri && !seen.has(web.uri)) {
      seen.add(web.uri);
      sources.push({ title: web.title || web.uri, uri: web.uri });
    }
  }

  return { text: (response.text || '').trim(), sources, queries: gm.webSearchQueries || [] };
}

/** Strip accidental ```json fences the model sometimes adds despite JSON mode. */
const unfence = (s) =>
  String(s || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

/**
 * Generate strict JSON from a system instruction + user prompt (no web tools).
 *
 * @param {object} [options]
 *   temperature      – sampling temperature (default 0.7)
 *   maxOutputTokens  – raise for large payloads (e.g. a whole résumé) so the
 *                      model doesn't truncate mid-object and emit invalid JSON
 *   responseSchema   – OpenAPI-ish schema; makes the shape reliable
 *   thinkingBudget   – tokens for internal reasoning before answering
 *   label            – used in error messages
 * @returns {object}
 */
async function writeJson(systemInstruction, prompt, options = {}) {
  const ai = await getClient();
  const label = options.label || 'Gemini';

  const call = (temperature) =>
    withRetry(
      () =>
        ai.models.generateContent({
          model: MODEL,
          contents: prompt,
          config: {
            systemInstruction,
            responseMimeType: 'application/json',
            temperature,
            ...(options.responseSchema ? { responseSchema: options.responseSchema } : {}),
            ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
            ...(options.thinkingBudget !== undefined
              ? { thinkingConfig: { thinkingBudget: options.thinkingBudget } }
              : {}),
          },
        }),
      { label }
    );

  // A response cut off at the token ceiling is truncated, not malformed — retrying
  // at a lower temperature cannot fix it, and the real cause (thinking tokens
  // eating the output budget) is worth naming instead of hiding behind "bad JSON".
  const truncated = (resp) =>
    ((resp.candidates && resp.candidates[0] && resp.candidates[0].finishReason) || '') === 'MAX_TOKENS';

  const temp = options.temperature ?? 0.7;
  let resp = await call(temp);
  let raw = unfence(resp.text);
  try {
    return JSON.parse(raw);
  } catch (_) {
    if (truncated(resp)) {
      const e = new Error(
        `${label} hit the output token limit and returned truncated JSON. ` +
          `Raise maxOutputTokens (currently ${options.maxOutputTokens || 'default'}) — remember the ` +
          `thinking budget (${options.thinkingBudget ?? 0}) is spent from the same allowance.`
      );
      e.raw = raw;
      throw e;
    }
    // One deterministic retry — malformed JSON is nearly always a sampling fluke.
    resp = await call(Math.min(temp, 0.2));
    raw = unfence(resp.text);
    try {
      return JSON.parse(raw);
    } catch (err) {
      const e = new Error(
        truncated(resp) ? `${label} returned truncated JSON (hit the output token limit).`
                        : `${label} returned invalid JSON.`
      );
      e.raw = raw;
      throw e;
    }
  }
}

module.exports = {
  research,
  writeJson,
  MODEL,
  THINK,
  OUTPUT_FOR,
  authInfo,
  authMode,
  hasKey: () => Boolean(authMode()),
};
