'use strict';

const SECRET_LEAK_RE = /\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z]{20,}|GEMINI_API_KEY|CLOUDFLARE_API_TOKEN|GROQ_API_KEY|ADMIN_API_KEY|CUSTOMER_TOKEN_SECRET|DATABASE_URL|process\.env|default\.json|noir-vogue\.json)\b/i;

const CURRENCY_MAP = {
  '₹': 'INR', 'rs': 'INR', 'rs.': 'INR', 'inr': 'INR',
  '$': 'USD', 'usd': 'USD',
  '€': 'EUR', 'eur': 'EUR',
  '£': 'GBP', 'gbp': 'GBP'
};

/**
 * Extracts `{ amount, currency, raw, index }` tuples from text (including zero prices!).
 */
function extractCurrencyMentions(text) {
  const out = [];
  const re = /(₹|rs\.?|inr|\$|usd|€|eur|£|gbp)\s*(\d[\d,]*(?:\.\d+)?)/gi;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const amount = Number(m[2].replace(/,/g, ''));
    const curKey = m[1].toLowerCase();
    const currency = CURRENCY_MAP[curKey] || 'INR';
    if (Number.isFinite(amount) && amount >= 0) {
      out.push({ amount, currency, raw: m[0], index: m.index });
    }
  }
  return out;
}

function extractCurrencyNumbers(text) {
  return extractCurrencyMentions(text).map(m => m.amount);
}

function buildEntityEvidence(records = []) {
  const entities = [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const name = String(r.name || r.dish || r.title || '').trim();
    const selling = r.sellingPrice != null ? Number(r.sellingPrice) : (r.price != null ? Number(r.price) : null);
    const original = r.originalPrice != null ? Number(r.originalPrice) : null;
    const discounted = (r.discountedPrice != null && (r.saleActive === true || r.discountActive === true)) ? Number(r.discountedPrice) : null;
    const currency = String(r.currency || 'INR').toUpperCase();
    if (!name && selling === null && original === null && discounted === null) continue;
    entities.push({
      name,
      nameLow: name.toLowerCase(),
      sellingPrice: Number.isFinite(selling) ? selling : null,
      originalPrice: Number.isFinite(original) ? original : null,
      discountedPrice: Number.isFinite(discounted) ? discounted : null,
      currency
    });
  }
  // Sort longest names first so entity boundaries match accurately
  return entities.sort((a, b) => b.name.length - a.name.length);
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasEntityBoundaryMatch(sentenceLow, nameLow) {
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRe(nameLow)}(?:$|[^a-z0-9])`, 'i');
  return re.test(sentenceLow);
}

function isOriginalPriceContext(sentenceLow) {
  return /\b(original|mrp|was|regular|list\s+price|originally|compare\s+at)\b/i.test(sentenceLow);
}

/**
 * Validates outgoing AI replies BEFORE any chunk is emitted to visitors.
 * Checks:
 *   1. Non-empty output
 *   2. Zero secret / env var / internal filename leaks
 *   3. Entity-specific price & currency verification (incl. zero price $0 / ₹0!):
 *      - "Nova costs $499" when Orbit is $499 and Nova is $799 -> REJECTED!
 *      - "Nova costs $999" when $999 is MRP/originalPrice (not framed as original/MRP) -> REJECTED!
 *      - "Nova costs $0" when Nova is $799 -> REJECTED!
 *      - "Nova costs USD 7999" -> REJECTED!
 */
function validateModelResponse(text, context = {}) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, reason: 'empty', text: '' };
  if (SECRET_LEAK_RE.test(raw)) return { ok: false, reason: 'internal_leak', text: '' };

  const records = Array.isArray(context.evidenceRecords) ? context.evidenceRecords : [];
  const entities = buildEntityEvidence(records);
  const sentences = raw.split(/(?<=[.!?])\s+|\n+/).filter(Boolean);

  if (entities.length > 0) {
    for (const sentence of sentences) {
      const mentions = extractCurrencyMentions(sentence);
      if (!mentions.length) continue;
      const sLow = sentence.toLowerCase();

      // Match the specific entity referenced in this sentence (longest boundary match)
      const matchedEntity = entities.find(e => e.nameLow && hasEntityBoundaryMatch(sLow, e.nameLow));
      if (matchedEntity) {
        const allowOriginal = isOriginalPriceContext(sLow);
        for (const m of mentions) {
          // Currency must match when entity has explicit currency
          if (matchedEntity.currency && m.currency !== matchedEntity.currency) {
            return { ok: false, reason: 'currency_mismatch', offendingPrice: m.raw, text: '' };
          }
          const validAmounts = new Set();
          if (matchedEntity.sellingPrice !== null) validAmounts.add(matchedEntity.sellingPrice);
          if (matchedEntity.discountedPrice !== null) validAmounts.add(matchedEntity.discountedPrice);
          if (allowOriginal && matchedEntity.originalPrice !== null) validAmounts.add(matchedEntity.originalPrice);

          if (validAmounts.size > 0 && !validAmounts.has(m.amount)) {
            return { ok: false, reason: 'entity_price_mismatch', entity: matchedEntity.name, offendingPrice: m.raw, text: '' };
          }
        }
      } else {
        // Sentence mentions a price without naming a specific entity -> verify against global entity prices
        const allowed = new Set();
        for (const e of entities) {
          if (e.sellingPrice !== null) allowed.add(`${e.currency}:${e.sellingPrice}`);
          if (e.discountedPrice !== null) allowed.add(`${e.currency}:${e.discountedPrice}`);
          if (isOriginalPriceContext(sLow) && e.originalPrice !== null) allowed.add(`${e.currency}:${e.originalPrice}`);
        }
        for (const m of mentions) {
          if (allowed.size > 0 && !allowed.has(`${m.currency}:${m.amount}`)) {
            return { ok: false, reason: 'unverified_price', offendingPrice: m.raw, text: '' };
          }
        }
      }
    }
    return { ok: true, text: raw };
  }

  // Fallback for KB-only businesses (no structured connector records)
  const kbText = String(context.knowledgeText || '');
  const kbMentions = extractCurrencyMentions(kbText);
  if (kbMentions.length > 0) {
    const allowedKb = new Set(kbMentions.map(m => `${m.currency}:${m.amount}`));
    for (const m of extractCurrencyMentions(raw)) {
      if (!allowedKb.has(`${m.currency}:${m.amount}`)) {
        return { ok: false, reason: 'unverified_price', offendingPrice: m.raw, text: '' };
      }
    }
  }

  return { ok: true, text: raw };
}

module.exports = {
  validateModelResponse,
  SECRET_LEAK_RE,
  extractCurrencyMentions,
  extractCurrencyNumbers
};
