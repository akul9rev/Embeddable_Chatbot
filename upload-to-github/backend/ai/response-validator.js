'use strict';

const SECRET_LEAK_RE = /\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z]{20,}|GEMINI_API_KEY|CLOUDFLARE_API_TOKEN|GROQ_API_KEY|ADMIN_API_KEY|CUSTOMER_TOKEN_SECRET|DATABASE_URL|process\.env|default\.json|noir-vogue\.json)\b/i;

const CURRENCY_MAP = {
  '₹': 'INR', 'rs': 'INR', 'rs.': 'INR', 'inr': 'INR', 'rupee': 'INR', 'rupees': 'INR',
  '$': 'USD', 'usd': 'USD', 'dollar': 'USD', 'dollars': 'USD',
  '€': 'EUR', 'eur': 'EUR', 'euro': 'EUR', 'euros': 'EUR',
  '£': 'GBP', 'gbp': 'GBP', 'pound': 'GBP', 'pounds': 'GBP'
};

/**
 * Extracts `{ amount, currency, hasExplicitCurrency, raw }` tuples from text:
 *  - Prefix currency (`$799`, `USD 799`, `₹799`)
 *  - Suffix currency words (`100 dollars`, `500 rupees`)
 *  - Bare numbers after pricing verbs/prepositions (`priced at 499`, `costs 499`, `price is 499`)
 */
function extractCurrencyMentions(text) {
  const s = String(text || '');
  const out = [];
  const usedRanges = [];
  const markUsed = (start, end) => usedRanges.push([start, end]);
  const isUsed = (start, end) => usedRanges.some(([a, b]) => start < b && end > a);

  const prefixRe = /(₹|rs\.?|inr|\$|usd|€|eur|£|gbp)\s*(\d[\d,]*(?:\.\d+)?)/gi;
  let m;
  while ((m = prefixRe.exec(s)) !== null) {
    const amount = Number(m[2].replace(/,/g, ''));
    const currency = CURRENCY_MAP[m[1].toLowerCase()] || 'INR';
    if (Number.isFinite(amount) && amount >= 0) {
      markUsed(m.index, m.index + m[0].length);
      out.push({ amount, currency, hasExplicitCurrency: true, raw: m[0], index: m.index });
    }
  }

  const suffixRe = /\b(\d[\d,]*(?:\.\d+)?)\s*(dollars?|rupees?|euros?|pounds?|usd|inr|eur|gbp)\b/gi;
  while ((m = suffixRe.exec(s)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (isUsed(start, end)) continue;
    const amount = Number(m[1].replace(/,/g, ''));
    const currency = CURRENCY_MAP[m[2].toLowerCase()] || 'INR';
    if (Number.isFinite(amount) && amount >= 0) {
      markUsed(start, end);
      out.push({ amount, currency, hasExplicitCurrency: true, raw: m[0], index: start });
    }
  }

  // Bare prices after explicit pricing phrases ("Nova is priced at 499", "costs around 499", "is 499")
  const barePriceRe = /\b(?:priced\s+(?:at|around|about)|price\s+(?:is|of)|costs?(?:\s+(?:around|about|approx\.?|approximately|roughly|only|just))?|retails?\s+(?:at|for|around)|selling\s+(?:at|for))\s+(\d[\d,]*(?:\.\d+)?)\b/gi;
  while ((m = barePriceRe.exec(s)) !== null) {
    const numStr = m[1];
    const start = m.index + m[0].indexOf(numStr);
    const end = start + numStr.length;
    if (isUsed(start, end)) continue;
    const amount = Number(numStr.replace(/,/g, ''));
    if (Number.isFinite(amount) && amount >= 0) {
      out.push({ amount, currency: null, hasExplicitCurrency: false, raw: m[0], index: start });
    }
  }

  return out;
}

function toFinitePriceOrNull(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function extractCurrencyNumbers(text) {
  return extractCurrencyMentions(text).map(m => m.amount);
}

function buildEntityEvidence(records = []) {
  const entities = [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const name = String(r.name || r.dish || r.title || '').trim();
    const selling = r.sellingPrice != null && String(r.sellingPrice).trim() !== ''
      ? toFinitePriceOrNull(r.sellingPrice)
      : toFinitePriceOrNull(r.price);
    const original = toFinitePriceOrNull(r.originalPrice);
    const discounted = (toFinitePriceOrNull(r.discountedPrice) !== null && (r.saleActive === true || r.discountActive === true))
      ? toFinitePriceOrNull(r.discountedPrice)
      : null;
    const currency = String(r.currency || 'INR').toUpperCase();
    const stock = typeof r.stock === 'number' && Number.isFinite(r.stock) ? r.stock : null;
    const inStock = stock !== null
      ? stock > 0
      : (typeof r.available === 'boolean' ? r.available : (typeof r.inStock === 'boolean' ? r.inStock : null));
    let verifiedDiscountPct = null;
    if (discounted !== null && original !== null && original > 0 && discounted < original) {
      verifiedDiscountPct = Math.round(((original - discounted) / original) * 100);
    }
    if (!name && selling === null && original === null && discounted === null && inStock === null && stock === null) continue;
    entities.push({
      name,
      nameLow: name.toLowerCase(),
      sellingPrice: selling,
      originalPrice: original,
      discountedPrice: discounted,
      verifiedDiscountPct,
      currency,
      stock,
      inStock
    });
  }
  return entities.sort((a, b) => b.name.length - a.name.length);
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findMatchingEntitiesInClause(clauseLow, entities) {
  const matched = [];
  const occupied = [];
  const isOcc = (s, e) => occupied.some(([a, b]) => s < b && e > a);
  for (const ent of entities) {
    if (!ent.nameLow) continue;
    const re = new RegExp(`(?:^|[^a-z0-9])(${escapeRe(ent.nameLow)})(?:$|[^a-z0-9])`, 'gi');
    let m;
    while ((m = re.exec(clauseLow)) !== null) {
      const s = m.index + m[0].indexOf(m[1]);
      const e = s + m[1].length;
      if (isOcc(s, e)) continue;
      occupied.push([s, e]);
      matched.push(ent);
      break;
    }
  }
  return matched;
}

function isOriginalPriceContext(clauseLow) {
  return /\b(original|mrp|was|regular|list\s+price|originally|compare\s+at)\b/i.test(clauseLow);
}

function splitIntoSentences(text) {
  return String(text || '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map(c => c.trim())
    .filter(Boolean);
}

/**
 * Splits a sentence into entity-local clauses while KEEPING collective phrasing
 * ("Nova and Orbit both cost $499") together so BOTH entities are validated against $499!
 */
function splitSentenceIntoClauses(sentence) {
  // Keep collective quantifiers together so EVERY mentioned entity is validated against shared claims!
  if (/\b(?:both|each|all|every|apiece|per\s+item)\b/i.test(sentence)) return [sentence];
  return String(sentence || '')
    .split(/\s+(?:and|while|whereas|vs\.?|versus)\s+|;\s*|,\s+(?=[A-Z])/i)
    .map(c => c.trim())
    .filter(Boolean);
}

/**
 * Validates outgoing AI replies BEFORE any chunk is emitted to visitors.
 * Checks:
 *   1. Non-empty output
 *   2. Zero secret / env var / internal filename leaks
 *   3. Per-entity price & currency consistency (incl. collective "both", bare numbers "priced at 499", zero $0)
 *   4. Stock / availability contradiction checks (incl. pronoun "It is in stock.")
 */
function validateModelResponse(text, context = {}) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, reason: 'empty', text: '' };
  if (SECRET_LEAK_RE.test(raw)) return { ok: false, reason: 'internal_leak', text: '' };

  const records = Array.isArray(context.evidenceRecords) ? context.evidenceRecords : [];
  const entities = buildEntityEvidence(records);

  if (entities.length > 0) {
    const sentences = splitIntoSentences(raw);
    let lastEntity = null;

    for (const sentence of sentences) {
      const clauses = splitSentenceIntoClauses(sentence);
      for (let cIdx = 0; cIdx < clauses.length; cIdx += 1) {
        const clause = clauses[cIdx];
        const cLow = clause.toLowerCase();
        const explicitEntities = findMatchingEntitiesInClause(cLow, entities);
        // Inherit previous entity for pronouns ("It is in stock.") OR subjectless continuation
        // clauses in the same sentence ("Nova costs $799 and is currently out of stock.").
        const isContinuation = cIdx > 0 && /^(?:is|are|costs?|priced|currently|now|still|sold\s+out|out\s+of\s+stock|in\s+stock|available|unavailable|not\s+available|not\s+in\s+stock)\b/i.test(cLow);
        const pronounRef = explicitEntities.length === 0 && lastEntity && /\b(it|this|that|the\s+item|the\s+product)\b/i.test(cLow);
        const activeEntities = explicitEntities.length > 0
          ? explicitEntities
          : ((pronounRef || (isContinuation && lastEntity)) ? [lastEntity] : []);
        if (explicitEntities.length === 1) lastEntity = explicitEntities[0];

        // 1. Price & currency validation across ALL active entities in this clause
        const mentions = extractCurrencyMentions(clause);
        if (mentions.length > 0) {
          const allowOriginal = isOriginalPriceContext(cLow);
          if (activeEntities.length > 0) {
            for (const ent of activeEntities) {
              for (const m of mentions) {
                if (m.hasExplicitCurrency && ent.currency && m.currency !== ent.currency) {
                  return { ok: false, reason: 'currency_mismatch', entity: ent.name, offendingPrice: m.raw, text: '' };
                }
                const validAmounts = new Set();
                if (ent.sellingPrice !== null) validAmounts.add(ent.sellingPrice);
                if (ent.discountedPrice !== null) validAmounts.add(ent.discountedPrice);
                if (allowOriginal && ent.originalPrice !== null) validAmounts.add(ent.originalPrice);

                if (validAmounts.size === 0) {
                  return { ok: false, reason: 'unverified_price', entity: ent.name, offendingPrice: m.raw, text: '' };
                }
                if (!validAmounts.has(m.amount)) {
                  return { ok: false, reason: 'entity_price_mismatch', entity: ent.name, offendingPrice: m.raw, text: '' };
                }
              }
            }
          } else {
            const allowed = new Set();
            const allowedNoCur = new Set();
            for (const e of entities) {
              if (e.sellingPrice !== null) { allowed.add(`${e.currency}:${e.sellingPrice}`); allowedNoCur.add(e.sellingPrice); }
              if (e.discountedPrice !== null) { allowed.add(`${e.currency}:${e.discountedPrice}`); allowedNoCur.add(e.discountedPrice); }
              if (allowOriginal && e.originalPrice !== null) { allowed.add(`${e.currency}:${e.originalPrice}`); allowedNoCur.add(e.originalPrice); }
            }
            // Also allow verified thresholds explicitly quoted in approved KB/policy text (e.g. "Free shipping over $500")
            if (context.knowledgeText) {
              for (const km of extractCurrencyMentions(context.knowledgeText)) {
                if (km.hasExplicitCurrency) allowed.add(`${km.currency}:${km.amount}`);
                allowedNoCur.add(km.amount);
              }
            }
            for (const m of mentions) {
              const ok = m.hasExplicitCurrency ? allowed.has(`${m.currency}:${m.amount}`) : allowedNoCur.has(m.amount);
              if (allowed.size > 0 && !ok) {
                return { ok: false, reason: 'unverified_price', offendingPrice: m.raw, text: '' };
              }
            }
          }
        }

        // 2. Availability / stock contradiction validation (incl. "It is in stock." & negated phrasing!)
        if (activeEntities.length > 0) {
          const negatedOutOfStock = /\b(?:neither|none|not|never)\b.{0,24}\b(?:out\s+of\s+stock|sold\s+out|unavailable)\b/i.test(cLow);
          const claimsOutOfStock = !negatedOutOfStock && /\b(out\s+of\s+stock|sold\s+out|unavailable|currently\s+unavailable|not\s+in\s+stock|not\s+available)\b/i.test(cLow);
          const claimsInStock = (!claimsOutOfStock && /\b(in\s+stock|currently\s+available|is\s+available|available\s+now|ready\s+to\s+ship)\b/i.test(cLow)) || negatedOutOfStock;

          for (const ent of activeEntities) {
            if (ent.inStock === false && claimsInStock) {
              return { ok: false, reason: 'availability_mismatch', entity: ent.name, text: '' };
            }
            if (ent.inStock === true && claimsOutOfStock) {
              return { ok: false, reason: 'availability_mismatch', entity: ent.name, text: '' };
            }
          }
        }

        // 3. Stock quantity validation ("Orbit has 75 units left." vs actual stock 2)
        if (activeEntities.length > 0) {
          const qtyRe = /\b(\d[\d,]*)\s+(?:units?|items?|pieces?|pcs)\s*(?:left|remaining|in\s+stock|available)?\b|\b(?:only\s+|has\s+|have\s+)(\d[\d,]*)\s+left\b/gi;
          let qm;
          while ((qm = qtyRe.exec(clause)) !== null) {
            const qty = Number((qm[1] || qm[2]).replace(/,/g, ''));
            if (!Number.isFinite(qty)) continue;
            for (const ent of activeEntities) {
              if (ent.stock !== null && qty !== ent.stock) {
                return { ok: false, reason: 'quantity_mismatch', entity: ent.name, offendingValue: qty, text: '' };
              }
            }
          }
        }
      }
    }

    // 4. Discount percentage claims ("50% discount" / "30% off") — must exist in verified evidence or KB!
    const kbTextLow = String(context.knowledgeText || '').toLowerCase();
    const discRe = /\b(\d+(?:\.\d+)?)\s*%\s*(?:off|discount|savings?)\b|\b(?:discount|off)\s+(?:of\s+)?(\d+(?:\.\d+)?)\s*%/gi;
    let dm;
    while ((dm = discRe.exec(raw)) !== null) {
      const pct = Number(dm[1] || dm[2]);
      if (!Number.isFinite(pct)) continue;
      const inEvidence = entities.some(e => e.verifiedDiscountPct !== null && Math.abs(e.verifiedDiscountPct - pct) <= 1);
      const inKb = new RegExp(`\\b${Math.round(pct)}\\s*%`).test(kbTextLow);
      if (!inEvidence && !inKb) {
        return { ok: false, reason: 'unverified_discount', offendingValue: `${pct}%`, text: '' };
      }
    }

    // 5. Unauthorized policy / guarantee / free-shipping claims
    const POLICY_CLAIMS = [
      { re: /\bfree\s+(?:\w+\s+)?shipping\b|\bshipping\s+(?:is|comes|will\s+be)\s+free\b/i, label: 'free shipping' },
      { re: /\bfree\s+(?:\w+\s+)?delivery\b|\bdelivery\s+(?:is|comes|will\s+be)\s+free\b/i, label: 'free delivery' },
      { re: /\bsame[- ]?day\s+delivery\b/i, label: 'same-day delivery' },
      { re: /\bnext[- ]?day\s+delivery\b/i, label: 'next-day delivery' },
      { re: /\bmoney[- ]?back\s+guarantee\b/i, label: 'money-back guarantee' },
      { re: /\blifetime\s+warranty\b/i, label: 'lifetime warranty' },
      { re: /\b24\/7\s+(?:support|availability|service)\b/i, label: '24/7 support' },
      { re: /\bfull\s+refund\b/i, label: 'full refund' }
    ];
    for (const claim of POLICY_CLAIMS) {
      if (claim.re.test(raw) && !claim.re.test(kbTextLow)) {
        return { ok: false, reason: 'unverified_policy_claim', offendingClaim: claim.label, text: '' };
      }
    }

    return { ok: true, text: raw };
  }

  // KB-only fallback (no structured connector records)
  const kbText = String(context.knowledgeText || '');
  const kbTextLow = kbText.toLowerCase();
  const kbMentions = extractCurrencyMentions(kbText).filter(m => m.hasExplicitCurrency);
  const allowedKb = new Set(kbMentions.map(m => `${m.currency}:${m.amount}`));
  const allowedKbNoCur = new Set(kbMentions.map(m => m.amount));

  // Even when zero structured records AND zero KB prices exist, reject invented prices!
  for (const m of extractCurrencyMentions(raw)) {
    const ok = m.hasExplicitCurrency ? allowedKb.has(`${m.currency}:${m.amount}`) : allowedKbNoCur.has(m.amount);
    if (!ok) {
      return { ok: false, reason: 'unverified_price', offendingPrice: m.raw, text: '' };
    }
  }

  // Also reject unverified discount % and policy promises without structured records
  const discRe = /\b(\d+(?:\.\d+)?)\s*%\s*(?:off|discount|savings?)\b|\b(?:discount|off)\s+(?:of\s+)?(\d+(?:\.\d+)?)\s*%/gi;
  let dm;
  while ((dm = discRe.exec(raw)) !== null) {
    const pct = Number(dm[1] || dm[2]);
    if (Number.isFinite(pct) && !new RegExp(`\\b${Math.round(pct)}\\s*%`).test(kbTextLow)) {
      return { ok: false, reason: 'unverified_discount', offendingValue: `${pct}%`, text: '' };
    }
  }

  const POLICY_CLAIMS = [
    { re: /\bfree\s+(?:\w+\s+)?shipping\b|\bshipping\s+(?:is|comes|will\s+be)\s+free\b/i, label: 'free shipping' },
    { re: /\bfree\s+(?:\w+\s+)?delivery\b|\bdelivery\s+(?:is|comes|will\s+be)\s+free\b/i, label: 'free delivery' },
    { re: /\bmoney[- ]?back\s+guarantee\b/i, label: 'money-back guarantee' },
    { re: /\blifetime\s+warranty\b/i, label: 'lifetime warranty' },
    { re: /\b24\/7\s+(?:support|availability|service)\b/i, label: '24/7 support' },
    { re: /\bfull\s+refund\b/i, label: 'full refund' }
  ];
  for (const claim of POLICY_CLAIMS) {
    if (claim.re.test(raw) && !claim.re.test(kbTextLow)) {
      return { ok: false, reason: 'unverified_policy_claim', offendingClaim: claim.label, text: '' };
    }
  }

  return { ok: true, text: raw };
}

module.exports = {
  validateModelResponse,
  SECRET_LEAK_RE,
  extractCurrencyMentions,
  extractCurrencyNumbers,
  splitSentenceIntoClauses
};
