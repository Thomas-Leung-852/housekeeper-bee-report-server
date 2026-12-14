// ─── GET /api/engine-info ─────────────────────────────────────────────────────
// Returns the currently active AI engine type so the frontend can decide
// which features to show (e.g. the AI Code Advisor panel in ViewFileDialog).
// No auth required — this is non-sensitive config info only.
// ─────────────────────────────────────────────────────────────────────────────

import express from 'express';

const router = express.Router();

router.get('/engine-info', (req, res) => {
  const engine = (process.env.AI_ENGINE || 'ollama_cloud').toLowerCase();
  res.json({ engine });
});

export default router;
