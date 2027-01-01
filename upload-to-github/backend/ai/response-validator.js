'use strict';

const SECRET_LEAK_RE = /\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z]{20,}|GEMINI_API_KEY|CLOUDFLARE_API_TOKEN|GROQ_API_KEY|ADMIN_API_KEY|CUSTOMER_TOKEN_SECRET|DATABASE_URL|process\.env|default\.json|noir-vogue\.json)\b/i;

function extractCurrencyNumbers(text) {
  const nums = [];
  const re = /(?:₹|rs\.?|\$)\s*(\d[\d,]*(?:\.\d+)?)/gi;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const val = Number(m[1].replace(/,/g, ''));
    if (Number.isFinite(val) && val > 0) nums.push(val);
  }
  return nums;
}

function collectAllowedPrices(context = {}) {
  const allowed = new Set();
  const records = Array.isArray(context.evidenceRecords) ? context.evidenceRecords : [];
  for (const r of records) {
    for (const k of ['price', 'sellingPrice', 'originalPrice', 'discountedPrice', 'taxInclusivePrice', 'total']) {
      if (r && r[k] != null && Number.isFinite(Number(r[k]))) {
        allowed.add(Number(r[k]));
      }
    }
  }
  const kbText = String(context.knowledgeText || '');
  for (const n of extractCurrencyNumbers(kbText)) {
    allowed.add(n);
  }
  return allowed;
}

/**
 * Validates outgoing AI replies BEFORE any chunk is emitted to visitors.
 * Checks:
 *   1. Non-empty output
 *   2. Zero secret / env var / internal filename leaks
 *   3. Factual price consistency when structured evidence records are present
 *      (prevents an LLM from inventing a price that conflicts with verified data).
 */
function validateModelResponse(text, context = {}) {
  const raw = String(text || '').trim();
  if (!raw) {
    return { ok: false, reason: 'empty', text: '' };
  }
  if (SECRET_LEAK_RE.test(raw)) {
    return { ok: false, reason: 'internal_leak', text: '' };
  }

  const allowedPrices = collectAllowedPrices(context);
  if (allowedPrices.size > 0) {
    const mentioned = extractCurrencyNumbers(raw);
    for (const p of mentioned) {
      if (!allowedPrices.has(p)) {
        return { ok: false, reason: 'unverified_price', offendingPrice: p, text: '' };
      }
    }
  }

  return { ok: true, text: raw };
}

module.exports = { validateModelResponse, SECRET_LEAK_RE, extractCurrencyNumbers };
