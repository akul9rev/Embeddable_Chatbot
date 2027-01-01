'use strict';

const SECRET_LEAK_RE = /\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z]{20,}|GEMINI_API_KEY|CLOUDFLARE_API_TOKEN|GROQ_API_KEY|ADMIN_API_KEY|CUSTOMER_TOKEN_SECRET|DATABASE_URL|process\.env|default\.json|noir-vogue\.json)\b/i;

const CURRENCY_MAP = {
  '₹': 'INR', 'rs': 'INR', 'rs.': 'INR', 'inr': 'INR', 'rupee': 'INR', 'rupees': 'INR',
  '$': 'USD', 'usd': 'USD', 'dollar': 'USD', 'dollars': 'USD',
  '€': 'EUR', 'eur': 'EUR', 'euro': 'EUR', 'euros': 'EUR',
  '£': 'GBP', 'gbp': 'GBP', 'pound': 'GBP', 'pounds': 'GBP'
};

/**
 * Extracts `{ amount, currency, raw, index }` tuples from text, supporting
 * BOTH prefix symbols (`$799`, `USD 799`, `₹799`) AND spoken suffix words (`100 dollars`, `500 rupees`).
 * Includes zero prices (`$0`, `₹0`).
 */
function extractCurrencyMentions(text) {
  const s = String(text || '');
  const out = [];

  const prefixRe = /(₹|rs\.?|inr|\$|usd|€|eur|£|gbp)\s*(\d[\d,]*(?:\.\d+)?)/gi;
  let m;
  while ((m = prefixRe.exec(s)) !== null) {
    const amount = Number(m[2].replace(/,/g, ''));
    const currency = CURRENCY_MAP[m[1].toLowerCase()] || 'INR';
    if (Number.isFinite(amount) && amount >= 0) {
      out.push({ amount, currency, raw: m[0], index: m.index });
    }
  }

  const suffixRe = /\b(\d[\d,]*(?:\.\d+)?)\s*(dollars?|rupees?|euros?|pounds?|usd|inr|eur|gbp)\b/gi;
  while ((m = suffixRe.exec(s)) !== null) {
    const amount = Number(m[1].replace(/,/g, ''));
    const currency = CURRENCY_MAP[m[2].toLowerCase()] || 'INR';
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
  return entities.sort((a, b) => b.name.length - a.name.length);
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasEntityBoundaryMatch(clauseLow, nameLow) {
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRe(nameLow)}(?:$|[^a-z0-9])`, 'i');
  return re.test(clauseLow);
}

function isOriginalPriceContext(clauseLow) {
  return /\b(original|mrp|was|regular|list\s+price|originally|compare\s+at)\b/i.test(clauseLow);
}

/**
 * Splits text into entity-local clauses so multi-product sentences such as:
 *   "Nova costs $799 and Orbit costs $499." -> ACCEPT
 *   "Nova costs $499 and Orbit costs $499." -> REJECT!
 * validate each product strictly against its own price and currency.
 */
function splitIntoEntityClauses(text) {
  return String(text || '')
    .split(/(?<=[.!?])\s+|\n+|\s+(?:and|while|whereas|vs\.?|versus)\s+|;\s*|,\s+(?=[A-Z])/i)
    .map(c => c.trim())
    .filter(Boolean);
}

function validateModelResponse(text, context = {}) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, reason: 'empty', text: '' };
  if (SECRET_LEAK_RE.test(raw)) return { ok: false, reason: 'internal_leak', text: '' };

  const records = Array.isArray(context.evidenceRecords) ? context.evidenceRecords : [];
  const entities = buildEntityEvidence(records);

  if (entities.length > 0) {
    const clauses = splitIntoEntityClauses(raw);
    for (const clause of clauses) {
      const mentions = extractCurrencyMentions(clause);
      if (!mentions.length) continue;
      const cLow = clause.toLowerCase();

      const matchedEntity = entities.find(e => e.nameLow && hasEntityBoundaryMatch(cLow, e.nameLow));
      if (matchedEntity) {
        const allowOriginal = isOriginalPriceContext(cLow);
        for (const m of mentions) {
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
        const allowed = new Set();
        for (const e of entities) {
          if (e.sellingPrice !== null) allowed.add(`${e.currency}:${e.sellingPrice}`);
          if (e.discountedPrice !== null) allowed.add(`${e.currency}:${e.discountedPrice}`);
          if (isOriginalPriceContext(cLow) && e.originalPrice !== null) allowed.add(`${e.currency}:${e.originalPrice}`);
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
  extractCurrencyNumbers,
  splitIntoEntityClauses
};
