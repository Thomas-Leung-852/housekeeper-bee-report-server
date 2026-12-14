// ─── POST /api/refine-prompt ──────────────────────────────────────────────────
// AI Code Advisor: reads a JSX report template + a user's plain-English
// instruction, then returns a short technical amendment describing *what*
// to change and *where* (line numbers, property names, style keys).
//
// Only available when AI_ENGINE=ai_processor.
// processorMode is selected by the user (default: coder-small).
//
// Request body:
//   file_name        {string}  – .jsx filename (no path)
//   chat_input       {string}  – user's plain-English instruction
//   suggested_prompt {string}  – changes already planned (AI will not repeat them)
//   processor_mode   {string}  – model to use (default: coder-small)
//
// Response:
//   { success: true, amendment: string }
// ─────────────────────────────────────────────────────────────────────────────

import express from 'express';
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { aiEngine } from '../services/ai-engine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(path.dirname(__filename));

const UPLOAD_DIR = path.join(
  __dirname,
  process.env.HOUSEKEEPER_BEE_REPORT_TEMPLATE_FOLDER || 'templates'
);

const router = express.Router();

// ── Session token guard ───────────────────────────────────────────────────────
const verifyToken = (req, res, next) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token || token === 'Bearer') {
    return res.status(401).json({ error: 'Invalid Session Token.' });
  }
  next();
};

// ── Route ─────────────────────────────────────────────────────────────────────
router.post('/refine-prompt', verifyToken, async (req, res) => {
  try {
    // Only available for ai_processor engine
    const engine = (process.env.AI_ENGINE || '').toLowerCase();
    if (engine !== 'ai_processor') {
      return res.status(503).json({
        error: 'AI Code Advisor is only available when AI_ENGINE=ai_processor.',
      });
    }

    const { file_name, chat_input, suggested_prompt = '', processor_mode = 'coder-small' } = req.body;

    if (!file_name || typeof file_name !== 'string' || !file_name.endsWith('.jsx')) {
      return res.status(400).json({ error: 'A valid .jsx file_name is required.' });
    }

    if (!chat_input || typeof chat_input !== 'string' || chat_input.trim().length === 0) {
      return res.status(400).json({ error: 'chat_input cannot be empty.' });
    }

    if (chat_input.trim().length > 2000) {
      return res.status(400).json({ error: 'chat_input exceeds 2000 character limit.' });
    }

    // Security: prevent path traversal
    const safeName = path.basename(file_name);
    const filePath = path.join(UPLOAD_DIR, safeName);

    let jsxCode;
    try {
      jsxCode = await fs.readFile(filePath, 'utf8');
    } catch {
      return res.status(404).json({ error: 'Report file not found.' });
    }

    if (!aiEngine.isConfigured()) {
      return res.status(500).json({ error: 'AI service is not configured.' });
    }

    const isAvailable = await aiEngine.checkAvailability();
    if (!isAvailable) {
      return res.status(503).json({ error: 'AI service is currently unavailable. Please try again later.' });
    }

    // ── Build prompts ─────────────────────────────────────────────────────────
    const systemPrompt = `You are a JSX code analyst reviewing a React report template for a storage management system.

Your job is to read the source code and the user's instruction, then write a plain-English technical amendment — what needs to change and where.

RULES:
- Write 2–4 sentences only.
- Do NOT mention line numbers — the source may be truncated and line numbers will be inaccurate.
- Instead, describe the location by function name, variable name, or surrounding code context.
  Example: "In the cell style object inside renderTable — add whiteSpace: 'pre-wrap' to enable word wrapping."
- Do NOT write actual code blocks or JSX snippets.
- Do NOT suggest dangerous operations (file access, eval, process, network calls outside /api/).
- Do NOT repeat the user's instruction back to them.
- Write as a senior developer giving a concise code review note.
- IMPORTANT: If a "CURRENT SUGGESTED PROMPT" is provided, it lists changes already planned. Do NOT repeat or restate any change already covered there. Focus ONLY on what the user's new instruction adds beyond what is already listed.`;

    const userPrompt = `USER INSTRUCTION:
${chat_input.trim()}

${suggested_prompt.trim() ? `CURRENT SUGGESTED PROMPT (changes already planned — do NOT repeat these):
${suggested_prompt.trim()}

` : ''}SOURCE CODE (${safeName}):
\`\`\`jsx
${jsxCode.substring(0, 8000)}${jsxCode.length > 8000 ? '\n/* ... truncated ... */' : ''}
\`\`\`

Based on the source code and the user's new instruction, write ONLY the additional amendment not already covered in the current suggested prompt (2–4 sentences, referencing function names or surrounding code — never line numbers).`;

    // ── Call AI with abort signal support ─────────────────────────────────────
    const AI_TIMEOUT = parseInt(process.env.AI_REQUEST_TIMEOUT_MS || String(15 * 60 * 1000), 10);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), AI_TIMEOUT);

    let result;
    try {
      result = await aiEngine.generate({
        systemPrompt,
        userPrompt,
        signal: ctrl.signal,
        processorMode: processor_mode,
      });
      clearTimeout(timer);
    } catch (err) {
      clearTimeout(timer);
      if (err.name === 'AbortError') {
        return res.status(504).json({ error: 'The request took too long. Please try again.' });
      }
      throw err;
    }

    const amendment = (result.response || '').trim();
    if (!amendment) {
      return res.status(500).json({ error: 'AI returned an empty response. Please try again.' });
    }

    console.log(`[refine-prompt] Done for ${safeName}`);
    res.json({ success: true, amendment });

  } catch (error) {
    console.error('[refine-prompt] Error:', error);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

export default router;
