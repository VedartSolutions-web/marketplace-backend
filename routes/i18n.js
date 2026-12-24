import express from 'express';
import { ApiError, asyncHandler } from '../lib/http.js';
import { requireAuth } from '../lib/auth.js';
import { UI_LANGUAGES, translateTexts } from '../lib/translate.js';

// Language switcher: translate visible panel text (signed-in users only).
const router = express.Router();
router.use(requireAuth);

router.post(
  '/translate',
  asyncHandler(async (req, res) => {
    const lang = String(req.body?.lang || '');
    if (!UI_LANGUAGES.includes(lang)) throw new ApiError(400, 'Unsupported language.', 'BAD_LANGUAGE');
    const texts = Array.isArray(req.body?.texts) ? req.body.texts : [];
    if (texts.length > 100) throw new ApiError(400, 'Send at most 100 texts at a time.', 'TOO_MANY');
    const clean = texts
      .filter((t) => typeof t === 'string')
      .map((t) => t.trim())
      .filter((t) => t.length > 0 && t.length <= 500);
    res.json({ lang, translations: clean.length ? await translateTexts(clean, lang) : {} });
  }),
);

export default router;