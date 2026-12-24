import crypto from 'node:crypto';
import { prisma } from '../db.js';

/*
 * Translates panel text for the language switcher. Each phrase is translated
 * once and saved (ui_translations), so later requests come from the database.
 *
 * With GOOGLE_TRANSLATE_API_KEY set, Google Cloud Translation (official,
 * reliable, paid per character) is used. Without it, Google's free public
 * endpoint is used: no setup, but it can be slow or refuse requests at times.
 */
export const UI_LANGUAGES = ['hi', 'mr', 'gu', 'kn', 'ta', 'te', 'bn', 'ml', 'pa', 'or'];

export const sourceHash = (text) => crypto.createHash('sha1').update(text).digest('hex');

async function cloudTranslate(texts, lang, key) {
  const res = await fetch(`https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: texts, source: 'en', target: lang, format: 'text' }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Google Cloud Translation returned HTTP ${res.status}`);
  const data = await res.json();
  return (data?.data?.translations || []).map((t) => t.translatedText);
}

async function freeTranslateOne(text, lang) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=${lang}&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const out = (data?.[0] || []).map((part) => part?.[0] || '').join('');
  if (!out) throw new Error('empty translation');
  return out;
}

/** Run `fn` over items with at most `limit` at a time. */
async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next;
        next += 1;
        results[i] = await fn(items[i]).catch(() => null);
      }
    }),
  );
  return results;
}

/** Google translates; failures come back as null (shown in English, retried later). */
async function translateMissing(texts, lang) {
  const key = String(process.env.GOOGLE_TRANSLATE_API_KEY || '').trim();
  if (key) {
    const out = [];
    for (let i = 0; i < texts.length; i += 100) {
      const chunk = texts.slice(i, i + 100);
      const got = await cloudTranslate(chunk, lang, key).catch(() => chunk.map(() => null));
      out.push(...chunk.map((_, j) => got[j] ?? null));
    }
    return out;
  }
  return pool(texts, 6, (t) => freeTranslateOne(t, lang));
}

/**
 * English texts -> { text: translation } for one language. Unknown phrases
 * are translated and saved; ones that fail are left out.
 */
export async function translateTexts(texts, lang) {
  const unique = [...new Set(texts)];
  const hashes = unique.map(sourceHash);
  const saved = await prisma.uiTranslation.findMany({
    where: { lang, sourceHash: { in: hashes } },
    select: { sourceHash: true, text: true },
  });
  const byHash = new Map(saved.map((r) => [r.sourceHash, r.text]));
  const result = {};
  const missing = [];
  unique.forEach((t, i) => {
    const hit = byHash.get(hashes[i]);
    if (hit !== undefined) result[t] = hit;
    else missing.push(t);
  });
  if (missing.length) {
    const translated = await translateMissing(missing, lang);
    const rows = [];
    missing.forEach((t, i) => {
      if (translated[i]) {
        result[t] = translated[i];
        rows.push({ lang, sourceHash: sourceHash(t), source: t, text: translated[i] });
      }
    });
    if (rows.length) await prisma.uiTranslation.createMany({ data: rows, skipDuplicates: true });
  }
  return result;
}