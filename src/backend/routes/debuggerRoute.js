// backend/routes/debuggerRoute.js
// Debugger endpoints — ai_processor only
//
// Existing:
//   POST /api/debugger/check    — AI analysis of selected code
//   POST /api/debugger/suggest  — AI fix prompt generation
//
// New (Round 5):
//   POST /api/debugger/build    — AI rewrites full JSX from fix prompt; returns { code }
//   POST /api/debugger/draft    — Stores draft code in memory cache for preview; returns { ok }
//   POST /api/debugger/save     — Writes accepted draft to disk (save / save-as); returns { filename }
//   POST /api/debugger/discard  — Removes draft from cache; returns { ok }
//
// Draft cache: in-memory Map keyed by `${sessionToken}::${safeName}`
// The render route in configRoutes.js checks draftCache before reading disk.

import express from 'express';
import path from 'path';
import { promises as fs } from 'fs';
import { fileURLToPath } from 'url';
import { aiEngine } from '../services/ai-engine.js';
import checkForDangerousCode from '../utils/checkForDangerousCode.js';
import checkForDangerousCodeEx from '../utils/checkForDangerousCodeEx.js';

const router = express.Router();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(path.dirname(__filename));

const TEMPLATES_DIR = path.join(
  __dirname,
  process.env.HOUSEKEEPER_BEE_REPORT_TEMPLATE_FOLDER || 'templates'
);
// How much of a template's source is sent to the AI per call. A larger
// template gets silently cut off here BEFORE the model ever sees it — the
// model can't fix or even reproduce content past this point, which looks
// like "truncated/garbled output" but is really the input being incomplete.
// This shares the same token budget as Prompt-General.md and the system
// prompt within the Processor's AI_CONTEXT_WINDOW (num_ctx) — raising this
// without also raising AI_CONTEXT_WINDOW on the Processor just moves the
// overflow from "file truncated" to "context overflow", so change both
// together, not independently.
const MAX_SOURCE_CHARS = parseInt(process.env.DEBUGGER_MAX_SOURCE_CHARS || '16000', 10);

// ─── In-memory draft cache ────────────────────────────────────────────────────
// Exported so configRoutes.js render route can read it.
// Key: `${sessionToken}::${safeName}`  Value: JSX code string
export const draftCache = new Map();

// ─── Guards ───────────────────────────────────────────────────────────────────
function requireAiProcessor(req, res, next) {
  if (process.env.AI_ENGINE !== 'ai_processor') {
    return res.status(503).json({
      error: 'Debugger is only available when AI_ENGINE=ai_processor',
    });
  }
  next();
}

const verifyToken = (req, res, next) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token || token === 'Bearer') {
    return res.status(401).json({ error: 'Invalid Session Token.' });
  }
  next();
};

// ─── Helpers ──────────────────────────────────────────────────────────────────
function resolveMode(tier, step) {
  if (step === 'check') {
    // Check needs reasoning to catch scoping/logic bugs, not fast code
    // generation — coder-small missed a plain ReferenceError here, so
    // Check always draws from the thinking family; tier picks its size.
    return tier === 'thinking' ? 'thinking' : 'thinking-small';
  }
  // Suggest (and Review Prompt, which reuses this branch for its own
  // reasons) keeps following the tier's own family at full size.
  return tier === 'thinking' ? 'thinking' : 'coder';
}

// Sends an error response only if the client is still connected. Once a
// request is cancelled (Abort button / tab closed), `res` is already closed,
// and calling res.status().json() on a closed response throws — which is
// exactly what was showing up as a scary-looking stack trace for what is
// actually the cancellation working as intended. Call this instead of
// res.status(status).json(...) directly in every catch block below.
function safeErrorResponse(res, status, body) {
  if (res.writableEnded || res.destroyed) {
    console.log(`[debuggerRoute] Client already disconnected — skipping ${status} response: ${JSON.stringify(body)}`);
    return;
  }
  return res.status(status).json(body);
}

function draftKey(sessionToken, safeName) {
  return `${sessionToken}::${safeName}`;
}

// Resolve the small-model variant of whatever base family is actually
// configured for this deployment (process.env.AI_PROCESSOR_MODE), the same
// way resolveMode() does for Tier. Never returns a model the deployment
// doesn't have configured — e.g. a 'coder'-locked deployment classifies with
// 'coder-small', a 'thinking'-locked one classifies with 'thinking-small'.
function resolveSmallModelForClassifier() {
  const envMode = (process.env.AI_PROCESSOR_MODE || 'coder').toLowerCase();
  if (envMode === 'thinking' || envMode === 'thinking-small') return 'thinking-small';
  return 'coder-small';
}

// Reads backend/public/download/Prompt-General.md (the same file
// configRoutes.js's generate/edit-template flow loads) so the Debugger's
// Check / Suggest / Review Prompt / Build endpoints all see the data
// structure / template conventions it documents — not just the template's
// own JSX source. Read fresh on every call (not cached) so edits to the
// file take effect immediately; returns '' if the file is missing so
// callers degrade gracefully instead of failing.
//
// Prompt-General.md is the single source of truth for generation/formatting
// rules. Every endpoint below (including /build) now receives the FULL,
// unfiltered document — an earlier version of /build only received a
// regex-extracted subset (Sections B + M), on the theory that the rest was
// creation-only scaffolding. That assumption cost /build the styling-key
// list (D), table sorting/filtering conventions (H, I), status-percent
// parsing (J), the CommonJS/SVG rules (K), and the row-count label
// convention (P) — none of which were duplicated anywhere in /build's own
// system prompt either, so that content was simply invisible to the model
// during a fix. Passing the full document costs more context budget per
// call; see MAX_SOURCE_CHARS and AI_CONTEXT_WINDOW (ai-engine.js) for the
// paired budget this trades against.
const PROMPT_GENERAL_PATH = path.join(__dirname, 'public', 'download', 'Prompt-General.md');

async function readPromptGeneral() {
  try {
    return await fs.readFile(PROMPT_GENERAL_PATH, 'utf8');
  } catch {
    return '';
  }
}

// Computes how many lines differ between two versions of a file, using a
// classic LCS-based line diff (not a naive position-by-position compare,
// which would misreport every line after a single insertion/deletion as
// changed). Purely a local string comparison — no AI call, no retry — used
// only to report the size of Build's edit alongside its output, so an
// over-broad rewrite is visible immediately instead of discovered later.
function countChangedLines(originalText, newText) {
  const a = originalText.split('\n');
  const b = newText.split('\n');
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lcsLen = dp[0][0];
  const removed = n - lcsLen;
  const added = m - lcsLen;
  return { linesChanged: Math.max(removed, added), added, removed, totalLines: m };
}

async function callAI({ systemPrompt, userPrompt, processorMode, res: clientRes }) {
  if (!aiEngine.isConfigured()) {
    throw Object.assign(new Error('AI service is not configured.'), { status: 500 });
  }
  const isAvailable = await aiEngine.checkAvailability();
  if (!isAvailable) {
    throw Object.assign(new Error('AI service is currently unavailable. Please try again later.'), { status: 503 });
  }
  const AI_TIMEOUT = parseInt(process.env.AI_REQUEST_TIMEOUT_MS || String(15 * 60 * 1000), 10);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AI_TIMEOUT);
  // If the browser aborts (e.g. the Debugger's Abort button) or otherwise
  // disconnects before we respond, cancel the outbound call to the AI
  // Processor too — closing that connection lets the Processor's own
  // /process/batch handler notice (via its matching res.on('close')) and
  // mark the job cancelled on its side, instead of it running to completion
  // with no client left to receive the result.
  //
  // Deliberately `res`, not `req`: req fires 'close' as soon as the request
  // body is consumed by express.json() — i.e. almost immediately, which
  // would abort every call right away. res only fires 'close' when the
  // socket is destroyed before we finish writing a response — this is the
  // same distinction the AI Processor's own server.js already documents and
  // relies on for its /process/batch route.
  const onClientClose = () => { if (!clientRes?.writableEnded) ctrl.abort(); };
  clientRes?.on('close', onClientClose);
  try {
    const result = await aiEngine.generate({ systemPrompt, userPrompt, signal: ctrl.signal, processorMode });
    clearTimeout(timer);
    return (result.response || '').trim();
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') {
      // Client disconnected (e.g. Abort button) vs. our own timeout firing —
      // the client is gone either way, so there's no response to send back,
      // but the distinct message helps when this shows up in server logs.
      const clientGone = clientRes && !clientRes.writableEnded;
      throw Object.assign(
        new Error(clientGone ? 'Request cancelled by client.' : 'The request took too long. Please try again.'),
        { status: clientGone ? 499 : 504 }
      );
    }
    throw err;
  } finally {
    clientRes?.off('close', onClientClose);
  }
}

// ─── POST /api/debugger/check ─────────────────────────────────────────────────
// mode: 'bug' (default) — existing bug/UI/UX/SVG detection prompt, unchanged.
//       'solution'       — answers the user's question directly (including
//                           feature requests), never says "no issues", and
//                           is NOT run through isCleanResult() on the frontend.
//                           `question` is required in this mode.
router.post('/debugger/check', requireAiProcessor, async (req, res) => {
  try {
    const { file_name, selected_code, tier = 'coder', question = '', mode = 'bug' } = req.body;
    if (!file_name || !selected_code) {
      return res.status(400).json({ error: 'file_name and selected_code are required' });
    }
    if (mode === 'solution' && !question.trim()) {
      return res.status(400).json({ error: 'A question is required for Check Solution.' });
    }

    const safeName = path.basename(file_name);
    const templatePath = path.join(TEMPLATES_DIR, safeName);
    let jsxCode;
    try { jsxCode = await fs.readFile(templatePath, 'utf8'); }
    catch { return res.status(404).json({ error: `Template not found: ${safeName}` }); }

    const fullSource = jsxCode.slice(0, MAX_SOURCE_CHARS);
    const snippet = selected_code.slice(0, MAX_SOURCE_CHARS);
    const processorMode = resolveMode(tier, 'check');

    let systemPrompt, userPrompt;

    if (mode === 'solution') {
      // ── Check Solution: directly answer the user's question / feature request ──
      systemPrompt = `You are a JSX/React implementation advisor for report templates in a storage management system.
The user has a specific question or request about the selected code — it may be a bug, a feature request
(e.g. "how do I hide this element?", "how do I add a column?"), or a how-to question. It is NOT necessarily a bug report.
Answer the question directly and concretely: explain WHAT to change, WHERE (which element/attribute/line), and HOW.
Do NOT say "no issues" or evaluate whether something is a bug — that is not what is being asked.
If the request is ambiguous, state your best concrete interpretation and answer that.
Reference specific function names, style keys, or JSX elements where relevant.
Return plain English only — no code blocks, no markdown headers, 2–6 sentences maximum.
IMPORTANT — do NOT suggest changing any of these intentional design patterns:
- Tokens in the format [!PLACEHOLDER_NAME] (e.g. [!MY_API_SRV], [!BASE_URL]) are runtime substitution markers.
- Rendering a barcode <img> tag AND the barcode value as plain text in the same table cell is intentional — the text is used for column sorting in sortable tables.
- Displaying the same data value twice in different forms (image + text, icon + label, etc.) is a deliberate UI pattern for accessibility and sorting, not redundancy.`;

      userPrompt = `Full template source (for context):
\`\`\`jsx
${fullSource}
\`\`\`

Selected code the user is asking about:
\`\`\`jsx
${snippet}
\`\`\`

User's question: ${question.trim()}

Answer the question directly and concretely, based on the selected code above.
Use the report template specification below (data structure, how storageDesc encodes
quantities, styling rules) when it is relevant to the answer.

${await readPromptGeneral()}`;

    } else {
      // ── Check Bug: existing behaviour, byte-for-byte unchanged ──
      systemPrompt = `You are a JSX/React code reviewer specialising in report templates for a storage management system.
Analyse the provided code snippet in the context of the full template source.
Look for ALL of the following types of issues — not just code bugs:
- Code bugs: logic errors, broken JSX, missing variables, incorrect calculations.
- UI/visual issues: wrong colours, missing styles, broken layout, elements not displaying, card view problems, table formatting issues, missing fields, truncated content, overlapping elements.
- UX issues: poor spacing, unreadable text, missing labels, confusing structure.
- SVG/chart issues: check strokeDasharray and strokeDashoffset are computed correctly from percentage, circle circumference matches 2πr, 100% renders as full ring.
Reference specific function names, style keys, or JSX elements where relevant.
Return plain English only — no code blocks, no markdown headers, 2–5 sentences maximum.
If the user asks a specific question, answer it directly even if no bugs exist.
Only say "no issues" if you are genuinely certain after considering all issue types above — do not give a superficial pass.
IMPORTANT — do NOT flag any of these as bugs, they are intentional design patterns of this template system:
- Tokens in the format [!PLACEHOLDER_NAME] (e.g. [!MY_API_SRV], [!BASE_URL]) are runtime substitution markers.
- Rendering a barcode <img> tag AND the barcode value as plain text in the same table cell is intentional — the text is used for column sorting in sortable tables.
- Displaying the same data value twice in different forms (image + text, icon + label, etc.) is a deliberate UI pattern for accessibility and sorting, not redundancy.`;

      userPrompt = `Full template source (for context):
\`\`\`jsx
${fullSource}
\`\`\`

Selected code to analyse:
\`\`\`jsx
${snippet}
\`\`\`

Identify any bugs, UI/visual issues, or UX problems in the selected code.${question.trim() ? ` Pay particular attention to this question: ${question.trim()}` : ''}`;
    }

    const analysis = await callAI({ systemPrompt, userPrompt, processorMode, res });
    if (!analysis) return res.status(500).json({ error: 'AI returned an empty response. Please try again.' });

    // Logged here, before the frontend's isCleanResult() can decide to hide
    // the text behind a "No issues" badge — this is the only place the raw
    // model response is ever visible when that happens.
    console.log(`[debugger /check] Done for ${safeName} (mode: ${mode}, model: ${processorMode})`);
    console.log(`[debugger /check] Raw analysis: ${analysis}`);
    return res.json({ analysis });
  } catch (err) {
    const status = err.status || 500;
    if (status !== 499) console.error('[debuggerRoute /check]', err);
    return safeErrorResponse(res, status, { error: err.message || 'AI check failed' });
  }
});

// ─── POST /api/debugger/suggest ───────────────────────────────────────────────
router.post('/debugger/suggest', requireAiProcessor, async (req, res) => {
  try {
    const { file_name, selected_code, analysis = '', tier = 'coder' } = req.body;
    if (!file_name || !selected_code) {
      return res.status(400).json({ error: 'file_name and selected_code are required' });
    }

    const safeName = path.basename(file_name);
    const templatePath = path.join(TEMPLATES_DIR, safeName);
    let jsxCode;
    try { jsxCode = await fs.readFile(templatePath, 'utf8'); }
    catch { return res.status(404).json({ error: `Template not found: ${safeName}` }); }

    const fullSource = jsxCode.slice(0, MAX_SOURCE_CHARS);
    const snippet = selected_code.slice(0, MAX_SOURCE_CHARS);
    const processorMode = resolveMode(tier, 'suggest');
    const analysisSection = analysis.trim() ? `Known problem / diagnosis:\n${analysis.trim()}\n\n` : '';
    const promptGeneral = await readPromptGeneral();

    const systemPrompt = `You are a JSX/React code repair specialist.
Given a code snippet and an optional diagnosis, write a clear plain-English prompt
that a developer (or AI code generator) can use to fix the problem.
The prompt must describe WHAT to change, WHERE (line numbers or function names), and HOW.
Return the fix prompt only — no preamble, no markdown, 3–6 sentences maximum.
IMPORTANT — do NOT suggest changing any of these intentional design patterns:
- Tokens in the format [!PLACEHOLDER_NAME] (e.g. [!MY_API_SRV], [!BASE_URL]) are runtime substitution markers.
- Rendering a barcode <img> tag AND the barcode value as plain text in the same table cell is intentional — the text is used for column sorting in sortable tables.
- Displaying the same data value twice in different forms (image + text, icon + label, etc.) is a deliberate UI pattern for accessibility and sorting, not redundancy.
CRITICAL — styles is a pre-injected global in every template, already declared for you.
NEVER write a fix prompt that tells the developer/AI to "add a styles object", "define
styles", "update the styles object/definition", or declare a new const styles — doing so
throws: Identifier 'styles' has already been declared. If the fix needs a new or changed
style on an element that already uses style={styles.xxx}, phrase the fix prompt to say:
spread the existing style and add/override the key(s) inline, e.g. change style={styles.th}
to style={{ ...styles.th, textAlign: 'center', verticalAlign: 'middle' }} — and say this
for every element the fix touches, never as an edit to a styles object definition itself.`;

    const userPrompt = `Full template source (for context):
\`\`\`jsx
${fullSource}
\`\`\`

Selected code with the problem:
\`\`\`jsx
${snippet}
\`\`\`

${analysisSection}Write a fix prompt for this problem.

${promptGeneral}`;

    const fixPrompt = await callAI({ systemPrompt, userPrompt, processorMode, res });
    if (!fixPrompt) return res.status(500).json({ error: 'AI returned an empty response. Please try again.' });

    console.log(`[debugger /suggest] Done for ${safeName}`);
    return res.json({ prompt: fixPrompt });
  } catch (err) {
    const status = err.status || 500;
    if (status !== 499) console.error('[debuggerRoute /suggest]', err);
    return safeErrorResponse(res, status, { error: err.message || 'AI suggest failed' });
  }
});

// ─── POST /api/debugger/review-prompt ─────────────────────────────────────────
// Takes the user's own draft fix_prompt + selected_code and rewrites the prompt
// to be clearer and more specific (references concrete elements/attributes
// instead of vague positional language). Always uses the -small model for
// both tiers, since this is a prompt-polishing pass, not code generation.
// Body:    { file_name, selected_code, fix_prompt, tier }
// Returns: { prompt }
router.post('/debugger/review-prompt', requireAiProcessor, async (req, res) => {
  try {
    const { file_name, selected_code, fix_prompt, tier = 'coder' } = req.body;
    if (!file_name || !selected_code || !fix_prompt?.trim()) {
      return res.status(400).json({ error: 'file_name, selected_code, and fix_prompt are required' });
    }

    const safeName = path.basename(file_name);
    const templatePath = path.join(TEMPLATES_DIR, safeName);
    let jsxCode;
    try { jsxCode = await fs.readFile(templatePath, 'utf8'); }
    catch { return res.status(404).json({ error: `Template not found: ${safeName}` }); }

    const fullSource = jsxCode.slice(0, MAX_SOURCE_CHARS);
    const snippet = selected_code.slice(0, MAX_SOURCE_CHARS);
    // Always the -small model for both tiers — this reviews/rewrites a prompt,
    // it does not generate code, so it should stay fast and cheap like /check.
    const processorMode = resolveMode(tier, 'check');
    const promptGeneral = await readPromptGeneral();

    const systemPrompt = `You are a prompt-writing coach for a JSX/React code-fix tool.
A user has written their own DRAFT FIX PROMPT, describing a change they want made to
a code snippet. Your job is to rewrite their draft into a clearer, more specific,
more "winning" prompt — one an AI code generator is more likely to apply correctly.

Rewrite rules:
- Preserve the user's original intent exactly. Do not invent a different fix.
- Make vague positional language concrete: name the actual JSX element, tag, id,
  class, or attribute involved (from the selected code / full source below) instead
  of words like "before the selected code", "this part", "it", "that area".
- Prefer insertion/replacement language over deletion language where equivalent
  (e.g. "replace X with nothing" reads more reliably to code-generation models than
  "delete X").
- State WHAT to change, WHERE (a specific element/attribute/line), and HOW.
- Keep it concise: 2–5 sentences. Plain English only — no code blocks, no markdown,
  no preamble, no explanation of what you changed — return ONLY the rewritten prompt.
IMPORTANT — do NOT suggest changing any of these intentional design patterns:
- Tokens in the format [!PLACEHOLDER_NAME] (e.g. [!MY_API_SRV], [!BASE_URL]) are runtime substitution markers.
- Rendering a barcode <img> tag AND the barcode value as plain text in the same table cell is intentional — the text is used for column sorting in sortable tables.
- Displaying the same data value twice in different forms (image + text, icon + label, etc.) is a deliberate UI pattern for accessibility and sorting, not redundancy.
CRITICAL — styles is a pre-injected global in every template, already declared for you.
If the user's draft asks to "add a styles object", "define styles", "update the styles
object/definition", or otherwise declare a new const styles, that will throw: Identifier
'styles' has already been declared. Rewrite that part of the draft instead to say: spread
the existing style and add/override the key(s) inline — e.g. change style={styles.th} to
style={{ ...styles.th, textAlign: 'center', verticalAlign: 'middle' }} — applied to every
element the fix touches, never as an edit to a styles object definition itself.`;

    const userPrompt = `Full template source (for context):
\`\`\`jsx
${fullSource}
\`\`\`

Selected code the user is focused on:
\`\`\`jsx
${snippet}
\`\`\`

User's draft fix prompt:
"""
${fix_prompt.trim()}
"""

Rewrite the draft fix prompt above to be clearer and more specific, per the rules.

${promptGeneral}`;

    const reviewedPrompt = await callAI({ systemPrompt, userPrompt, processorMode, res });
    if (!reviewedPrompt) return res.status(500).json({ error: 'AI returned an empty response. Please try again.' });

    console.log(`[debugger /review-prompt] Done for ${safeName}`);
    return res.json({ prompt: reviewedPrompt });
  } catch (err) {
    const status = err.status || 500;
    if (status !== 499) console.error('[debuggerRoute /review-prompt]', err);
    return safeErrorResponse(res, status, { error: err.message || 'AI prompt review failed' });
  }
});

// ─── POST /api/debugger/classify-prompt ───────────────────────────────────────
// Used by the reusable ModelSelector component's "Auto Select Model" mode.
// Classifies a Fix Prompt as SIMPLE or COMPLEX using the deployment's
// configured -small model (never a hardcoded family — see
// resolveSmallModelForClassifier), mirroring the user-supplied Python
// reference pattern (JSON-schema-constrained category, temperature 0).
// Body:    { fix_prompt }
// Returns: { category: 'SIMPLE' | 'COMPLEX' }
router.post('/debugger/classify-prompt', requireAiProcessor, async (req, res) => {
  try {
    const { fix_prompt } = req.body;
    if (!fix_prompt?.trim()) {
      return res.status(400).json({ error: 'fix_prompt is required' });
    }

    const processorMode = resolveSmallModelForClassifier();

    const systemPrompt = `Classify the user request into SIMPLE or COMPLEX.

Rules:
- SIMPLE: Changing/updating/deleting/replacing font size, colors, text, titles, layout
  alignment, or single-step UI/formatting edits. This includes removing or deleting a
  single element — a column, row, cell, label, title, or other single JSX/HTML tag —
  even when the request is phrased using JSX/HTML syntax (e.g. quoting the actual
  <tag>...</tag> to remove) rather than plain English. Quoting a snippet of markup in
  the request does NOT make it COMPLEX by itself — what matters is whether the change
  is a single, well-defined edit (one element, one property, one piece of text) versus
  something that spans multiple elements, adds new logic, or requires understanding
  relationships between parts of the code.
- COMPLEX: Writing new code/logic, debugging a root-cause issue, data analysis,
  multi-step changes across several elements, or open-ended reasoning.

Examples:
Request: "change report title font size to 30px." -> SIMPLE
Request: "add report title - 'Housekeeper Bee Report' with font size 30px." -> SIMPLE
Request: "update report title - 'Housekeeper Bee Report' font size to 30px." -> SIMPLE
Request: "delete report title - 'Housekeeper Bee Report' " -> SIMPLE
Request: "make the header background dark blue." -> SIMPLE
Request: "Replace \`<th style={styles.th}>Stored Items</th>\` with nothing." -> SIMPLE
Request: "Remove the <td>{item.barcode}</td> cell from this row." -> SIMPLE
Request: "write a python script to scrape sales data and plot a chart." -> COMPLEX
Request: "analyze Q3 revenue drops and suggest a recovery plan." -> COMPLEX

Respond with ONLY a JSON object of the form {"category":"SIMPLE"} or {"category":"COMPLEX"}. No other text.`;

    const userPrompt = `Request: "${fix_prompt.trim()}"`;

    const raw = await callAI({ systemPrompt, userPrompt, processorMode, res });
    if (!raw) return res.status(500).json({ error: 'AI returned an empty response. Please try again.' });

    let category = 'COMPLEX';
    try {
      const match = raw.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(match ? match[0] : raw);
      if (parsed.category === 'SIMPLE' || parsed.category === 'COMPLEX') {
        category = parsed.category;
      }
    } catch {
      // Fall back: look for the bare word if JSON parsing fails.
      if (/\bSIMPLE\b/i.test(raw) && !/\bCOMPLEX\b/i.test(raw)) category = 'SIMPLE';
    }

    console.log(`[debugger /classify-prompt] "${fix_prompt.trim().slice(0, 60)}" -> ${category} (model: ${processorMode})`);
    return res.json({ category });
  } catch (err) {
    const status = err.status || 500;
    if (status !== 499) console.error('[debuggerRoute /classify-prompt]', err);
    return safeErrorResponse(res, status, { error: err.message || 'Classification failed' });
  }
});

// ─── POST /api/debugger/build ─────────────────────────────────────────────────
// Body:    { file_name, fix_prompt, tier }
// Returns: { code }   — full rewritten JSX (NOT saved to disk yet)
router.post('/debugger/build', verifyToken, requireAiProcessor, async (req, res) => {
  try {
    const { file_name, fix_prompt, tier = 'coder', model } = req.body;
    if (!file_name || !fix_prompt?.trim()) {
      return res.status(400).json({ error: 'file_name and fix_prompt are required' });
    }

    const safeName = path.basename(file_name);
    const templatePath = path.join(TEMPLATES_DIR, safeName);
    let jsxCode;
    try { jsxCode = await fs.readFile(templatePath, 'utf8'); }
    catch { return res.status(404).json({ error: `Template not found: ${safeName}` }); }

    // ModelSelector (manual pick or Auto classification) can explicitly choose
    // which model handles this Build, overriding the Tier-derived default —
    // this is what lets a trivial one-line fix use the small/fast model
    // instead of always paying the full model's latency.
    const ALLOWED_BUILD_MODELS = ['coder', 'coder-small', 'thinking', 'thinking-small'];
    const processorMode = ALLOWED_BUILD_MODELS.includes(model)
      ? model
      : resolveMode(tier, 'suggest'); // fallback: full model for build (unchanged default)

    // Prompt-General.md is the single source of truth — same full document
    // every other endpoint (check/suggest/review-prompt) already receives.
    // No section-extraction here any more: see readPromptGeneral()'s comment
    // for why a filtered subset previously left Build without the styling,
    // sorting/filtering, status-parsing and row-count rules it needed.
    const promptGeneral = await readPromptGeneral();

    const systemPrompt = `You are a JSX/React code repair engineer for a storage management report system.
You will receive the full source of a CommonJS JSX report template and a plain-English fix instruction.
Apply ONLY the described fix. Do not restructure, reformat, or change anything else.

SURGICAL EDIT REQUIREMENT:
Before producing your final answer, mentally compare your output to the FULL SOURCE below,
line by line. Every line that is not part of the described fix must match the source exactly —
same spacing, same variable names, same comments, same formatting. Do NOT "clean up",
reformat, reorder, rename, or rewrap anything else, even if it looks like an improvement.
Example: if the fix instruction says "change the Stored Items column font size to 10px",
touch ONLY that one style property. Do not also reindent the table, rename variables,
adjust unrelated styles, or restructure nearby JSX — those changes are forbidden even
though they were not asked for and even if they seem harmless.

The report template specification below (CommonJS format, styles usage, security rules,
data structure, barcode convention, table sorting/filtering, etc.) is the single source of
truth for all generation and formatting rules — follow it exactly, same as initial generation.

Only modify the code needed for this fix. Do not touch unrelated files, functions, or formatting.

FORMAT CONTRACT (required for automated post-processing — do not deviate):
- Your response must start with either the original /* User Prompt: ... */ comment block
  (kept exactly as-is) or directly with: const React = require('react');
- Your response must end with: module.exports = ComponentName;
- No markdown code blocks, no explanations, no comments you invented.

OUTPUT FORMAT:
- Pure CommonJS JSX code only, matching the specification below.`;

    const userPrompt = `FIX INSTRUCTION:
${fix_prompt.trim()}

FULL SOURCE (${safeName}):
\`\`\`jsx
${jsxCode.substring(0, MAX_SOURCE_CHARS)}${jsxCode.length > MAX_SOURCE_CHARS ? '\n/* ... truncated ... */' : ''}
\`\`\`

Apply the fix instruction to the source above. Output ONLY the corrected CommonJS JSX code.

${promptGeneral}`;

    let code = await callAI({ systemPrompt, userPrompt, processorMode, res });
    if (!code) return res.status(500).json({ error: 'AI returned an empty response. Please try again.' });

    // Clean up markdown fences the AI might add
    code = code
      .replace(/```javascript\n?/g, '')
      .replace(/```jsx?\n?/g, '')
      .replace(/```\n?$/g, '')
      .replace(/```/g, '')
      .trim();

    // Strip any preamble before first require()
    code = code.replace(/^[\s\S]*?((?:\/\*[\s\S]*?\*\/\s*)?const\s+\w+\s*=\s*require\()/, (_, m) => m);
    // Strip postamble after module.exports
    code = code.replace(/(module\.exports\s*=\s*\w+\s*;)[\s\S]*$/, '$1');

    // Security check — same as generate-report-template
    const dangerous = checkForDangerousCode(code);
    const dangerous2 = checkForDangerousCodeEx(code);
    if (dangerous.length > 0 || dangerous2.length > 0) {
      return res.status(400).json({
        error: 'Built code contains dangerous patterns and was rejected.',
        details: dangerous.map(p => `${p.name} [${p.severity}]: ${p.examples[0]}`).slice(0, 5),
      });
    }

    const diffSummary = countChangedLines(jsxCode, code);
    console.log(
      `[debugger /build] Done for ${safeName} — ${diffSummary.linesChanged} line(s) changed ` +
      `of ${diffSummary.totalLines} (added: ${diffSummary.added}, removed: ${diffSummary.removed})`
    );
    return res.json({ code, diffSummary });
  } catch (err) {
    const status = err.status || 500;
    if (status !== 499) console.error('[debuggerRoute /build]', err);
    return safeErrorResponse(res, status, { error: err.message || 'Build failed' });
  }
});

// ─── POST /api/debugger/draft ─────────────────────────────────────────────────
// Stores draft code in memory so the render route can serve it for preview.
// Body:    { file_name, code }
// Headers: Authorization: Bearer <sessionToken>
// Returns: { ok: true, draft_key }
router.post('/debugger/draft', verifyToken, async (req, res) => {
  try {
    const { file_name, code } = req.body;
    if (!file_name || !code) {
      return res.status(400).json({ error: 'file_name and code are required' });
    }
    const token = req.headers.authorization.replace('Bearer ', '');
    const safeName = path.basename(file_name);
    const key = draftKey(token, safeName);
    draftCache.set(key, code);
    console.log(`[debugger /draft] Stored draft for ${safeName} (key length: ${key.length})`);
    return res.json({ ok: true, draft_key: key });
  } catch (err) {
    console.error('[debuggerRoute /draft]', err);
    return res.status(500).json({ error: err.message || 'Draft store failed' });
  }
});

// ─── POST /api/debugger/save ──────────────────────────────────────────────────
// Writes the draft (or supplied code) to disk and clears the draft cache entry.
// Body:    { file_name, new_file_name? }   (new_file_name = Save As)
// Headers: Authorization: Bearer <sessionToken>
// Returns: { ok: true, filename }
router.post('/debugger/save', verifyToken, async (req, res) => {
  try {
    const { file_name, new_file_name } = req.body;
    if (!file_name) {
      return res.status(400).json({ error: 'file_name is required' });
    }

    const token = req.headers.authorization.replace('Bearer ', '');
    const safeName = path.basename(file_name);
    const key = draftKey(token, safeName);
    const code = draftCache.get(key);

    if (!code) {
      return res.status(404).json({ error: 'No draft found. Build first, then save.' });
    }

    // Save As: use new filename; Save: overwrite original
    const targetName = new_file_name
      ? path.basename(new_file_name).replace(/[^a-zA-Z0-9._-]/g, '-')
      : safeName;

    if (!targetName.endsWith('.jsx')) {
      return res.status(400).json({ error: 'Target filename must end with .jsx' });
    }

    const targetPath = path.join(TEMPLATES_DIR, targetName);
    await fs.writeFile(targetPath, code, 'utf8');

    // Clear draft after successful save
    draftCache.delete(key);

    console.log(`[debugger /save] Saved draft → ${targetName}`);
    return res.json({ ok: true, filename: targetName });
  } catch (err) {
    console.error('[debuggerRoute /save]', err);
    return res.status(500).json({ error: err.message || 'Save failed' });
  }
});

// ─── POST /api/debugger/discard ───────────────────────────────────────────────
// Removes draft from cache (Reset / Close without saving).
// Body:    { file_name }
// Headers: Authorization: Bearer <sessionToken>
// Returns: { ok: true }
router.post('/debugger/discard', verifyToken, async (req, res) => {
  try {
    const { file_name } = req.body;
    if (!file_name) return res.status(400).json({ error: 'file_name is required' });
    const token = req.headers.authorization.replace('Bearer ', '');
    const key = draftKey(token, path.basename(file_name));
    draftCache.delete(key);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
export { draftKey };
