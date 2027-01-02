'use strict';

const { parseMoney } = require('../intelligence/money');

const SECRET_LEAK_RE = /\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z]{20,}|GEMINI_API_KEY|CLOUDFLARE_API_TOKEN|GROQ_API_KEY|ADMIN_API_KEY|CUSTOMER_TOKEN_SECRET|DATABASE_URL|process\.env|default\.json|noir-vogue\.json)\b/i;

const CURRENCY_MAP = {
  '₹': 'INR', 'rs': 'INR', 'rs.': 'INR', 'inr': 'INR', 'rupee': 'INR', 'rupees': 'INR',
  '$': 'USD', 'us$': 'USD', 'usd': 'USD', 'dollar': 'USD', 'dollars': 'USD',
  '€': 'EUR', 'eur': 'EUR', 'euro': 'EUR', 'euros': 'EUR',
  '£': 'GBP', 'gbp': 'GBP', 'pound': 'GBP', 'pounds': 'GBP',
  'au$': 'AUD', 'a$': 'AUD', 'aud': 'AUD',
  'ca$': 'CAD', 'c$': 'CAD', 'cad': 'CAD',
  'aed': 'AED', 'dhs': 'AED', 'dhs.': 'AED', 'dh': 'AED', 'dh.': 'AED',
  '¥': 'JPY', 'jpy': 'JPY', 'yen': 'JPY',
  'chf': 'CHF', 'sgd': 'SGD', 's$': 'SGD', 'hkd': 'HKD', 'hk$': 'HKD', 'nzd': 'NZD', 'nz$': 'NZD', 'cny': 'CNY'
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

  const prefixRe = /(au\$|a\$|ca\$|c\$|us\$|sg\$|s\$|hk\$|nz\$|₹|rs\.?|inr|\$|usd|€|eur|£|gbp|aud|cad|aed|dhs\.?|dh\.?|¥|jpy|chf|sgd|hkd|nzd|cny)\s*(\d{1,3}(?:[ \u00A0\u202F]\d{3})+(?:\.\d+)?|\d[\d,]*(?:\.\d+)?)/gi;
  let m;
  while ((m = prefixRe.exec(s)) !== null) {
    const amount = Number(m[2].replace(/[, \u00A0\u202F]/g, ''));
    const currency = CURRENCY_MAP[m[1].toLowerCase()] || 'INR';
    if (Number.isFinite(amount) && amount >= 0) {
      markUsed(m.index, m.index + m[0].length);
      out.push({ amount, currency, hasExplicitCurrency: true, raw: m[0], index: m.index });
    }
  }

  const suffixRe = /\b(\d{1,3}(?:[ \u00A0\u202F]\d{3})+(?:\.\d+)?|\d[\d,]*(?:\.\d+)?)\s*(dollars?|rupees?|euros?|pounds?|yen|usd|inr|eur|gbp|aud|cad|aed|dhs\.?|jpy|chf|sgd|hkd|nzd|cny)\b/gi;
  while ((m = suffixRe.exec(s)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (isUsed(start, end)) continue;
    const amount = Number(m[1].replace(/[, \u00A0\u202F]/g, ''));
    const currency = CURRENCY_MAP[m[2].toLowerCase()] || 'INR';
    if (Number.isFinite(amount) && amount >= 0) {
      markUsed(start, end);
      out.push({ amount, currency, hasExplicitCurrency: true, raw: m[0], index: start });
    }
  }

  // Bare prices after explicit pricing phrases ("Nova is priced at 499", "costs around 1 234.50")
  const barePriceRe = /\b(?:priced\s+(?:at|around|about)|price\s+(?:is|of)|costs?(?:\s+(?:around|about|approx\.?|approximately|roughly|only|just))?|retails?\s+(?:at|for|around)|selling\s+(?:at|for)|sells?\s+(?:at|for)|goes?\s+for|available\s+for(?:\s+(?:only|just))?|is(?:\s+(?:only|just))?)\s+(\d{1,3}(?:[ \u00A0\u202F]\d{3})+(?:\.\d+)?|\d[\d,]*(?:\.\d+)?)(?!\s*(?:%|percent|days?|weeks?|months?|years?|hours?|hrs?|minutes?|mins?|seconds?|secs?|units?|items?|pieces?|pcs|left|in\s+stock|available|stars?|\/5|gb|tb|mb|mah|cm|mm|kg|ml|hz|fps|inch(?:es)?|sizes?|colou?rs?|ratings?)\b)\b/gi;
  while ((m = barePriceRe.exec(s)) !== null) {
    const numStr = m[1];
    const start = m.index + m[0].indexOf(numStr);
    const end = start + numStr.length;
    if (isUsed(start, end)) continue;
    const amount = Number(numStr.replace(/[, \u00A0\u202F]/g, ''));
    if (Number.isFinite(amount) && amount >= 0) {
      out.push({ amount, currency: null, hasExplicitCurrency: false, raw: m[0], index: start });
    }
  }

  return out;
}

function toFinitePriceOrNull(val, defaultCurrency = 'INR') {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) && val >= 0 ? val : null;
  const m = parseMoney(val, { defaultCurrency });
  return m.ok && m.reliable ? m.amount : null;
}

function extractCurrencyNumbers(text) {
  return extractCurrencyMentions(text).map(m => m.amount);
}

function buildEntityEvidence(records = [], defaultCurrency = 'INR') {
  const entities = [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const name = String(r.name || r.dish || r.title || '').trim();
    const rawSelling = r.sellingPrice != null && String(r.sellingPrice).trim() !== '' ? r.sellingPrice : r.price;
    const parsedSelling = (rawSelling !== null && rawSelling !== undefined && String(rawSelling).trim() !== '')
      ? parseMoney(rawSelling, { explicitCurrency: r.currency, defaultCurrency })
      : null;
    const selling = parsedSelling && parsedSelling.ok && parsedSelling.reliable ? parsedSelling.amount : null;
    const original = toFinitePriceOrNull(r.originalPrice, defaultCurrency);
    const discounted = (toFinitePriceOrNull(r.discountedPrice, defaultCurrency) !== null && (r.saleActive === true || r.discountActive === true))
      ? toFinitePriceOrNull(r.discountedPrice, defaultCurrency)
      : null;
    const currency = String((parsedSelling && parsedSelling.currency) || r.currency || defaultCurrency || 'INR').toUpperCase();
    const stock = typeof r.stock === 'number' && Number.isFinite(r.stock)
      ? r.stock
      : (typeof r.stock === 'string' && /^-?\d+(?:\.\d+)?$/.test(r.stock.trim()) ? Number(r.stock.trim()) : null);
    const inStock = stock !== null
      ? stock > 0
      : (typeof r.available === 'boolean' ? r.available : (typeof r.inStock === 'boolean' ? r.inStock : null));
    let verifiedDiscountPct = null;
    if (discounted !== null && original !== null && original > 0 && discounted < original) {
      verifiedDiscountPct = Math.round(((original - discounted) / original) * 100);
    }
    const rating = r.rating != null && String(r.rating).trim() !== '' && Number.isFinite(Number(r.rating)) ? Number(r.rating) : null;
    if (!name && selling === null && original === null && discounted === null && inStock === null && stock === null) continue;
    entities.push({
      name,
      nameLow: name.toLowerCase(),
      sellingPrice: selling,
      effectivePrice: discounted !== null ? discounted : selling,
      originalPrice: original,
      discountedPrice: discounted,
      verifiedDiscountPct,
      rating,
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

function findMatchingEntitiesWithPos(clauseLow, entities) {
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
      matched.push({ ent, index: s });
      break;
    }
  }
  return matched.sort((a, b) => a.index - b.index);
}

function findMatchingEntitiesInClause(clauseLow, entities) {
  return findMatchingEntitiesWithPos(clauseLow, entities).map(x => x.ent);
}

/**
 * Extracts structured availability / ordering claim facts deterministically:
 * returns { polarity: 'in_stock' | 'out_of_stock' | 'none', isNegativeQuantifier: boolean }
 */
function extractAvailabilityFact(cLow) {
  // Ignore honest uncertainty / contact prompts ("I can't confirm whether...", "contact us to order")
  if (/\b(?:can['’]?t\s+(?:confirm|verify)|cannot\s+(?:confirm|verify)|unable\s+to\s+(?:confirm|verify)|please\s+contact|contact\s+(?:us|the\s+store)\s+to\s+(?:order|check)|check\s+back)\b/i.test(cLow)) {
    return { polarity: 'none', isNegativeQuantifier: false };
  }

  // Negative-quantifier set claims: "Neither lamp is in stock", "None of the items are available", "Neither can be ordered"
  const negQuantMatch = /\b(neither|none)\b/i.test(cLow);
  const availPredicateRe = /\b(?:in\s+stock|on\s+hand|in\s+store|stocked|available(?:\s+(?:now|right\s+now|today|to\s+(?:order|buy|purchase)|for\s+(?:order|purchase|pickup|delivery)))?|ready\s+(?:to\s+ship|for\s+pickup)|orderable|can\s+be\s+ordered|open\s+for\s+orders?|accepting\s+orders?|ships?\s+(?:today|now)|you\s+can\s+(?:order|buy|purchase|get)|get\s+(?:either|both))\b/i;
  const unavailPredicateRe = /\b(?:out\s+of\s+stock|sold\s+out|unavailable|currently\s+unavailable|backorder(?:ed)?|on\s+backorder)\b/i;

  if (negQuantMatch) {
    // "Neither lamp is out of stock." -> asserts BOTH are IN stock!
    if (unavailPredicateRe.test(cLow)) return { polarity: 'in_stock', isNegativeQuantifier: true };
    // "Neither lamp is in stock / available / can be ordered." -> asserts NONE are in stock!
    if (availPredicateRe.test(cLow)) return { polarity: 'out_of_stock', isNegativeQuantifier: true };
  }

  // Negated unavailability ("isn't out of stock", "not sold out")
  const negatedOutOfStock = /\b(?:not|n['’]t|never|no\s+longer)\b[^.!?]{0,20}\b(?:out\s+of\s+stock|sold\s+out|unavailable|backorder(?:ed)?)\b/i.test(cLow);
  if (negatedOutOfStock) return { polarity: 'in_stock', isNegativeQuantifier: false };

  // Direct unavailability ("out of stock", "sold out", "unavailable", "cannot be ordered", "not on hand", "not available")
  const negatedAvail = /\b(?:not|n['’]t|never|no\s+longer|cannot|can['’]?t|unable\s+to)\b[^.!?]{0,22}\b(?:in\s+stock|on\s+hand|in\s+store|stocked|available|orderable|be\s+ordered|order|buy|purchase|ready\s+to\s+ship|ship\s+today)\b/i.test(cLow);
  if (unavailPredicateRe.test(cLow) || negatedAvail) {
    return { polarity: 'out_of_stock', isNegativeQuantifier: false };
  }

  // Direct availability / ordering promise ("in stock", "on hand", "can be ordered today", "available to buy", "you can order")
  if (availPredicateRe.test(cLow)) {
    return { polarity: 'in_stock', isNegativeQuantifier: false };
  }

  return { polarity: 'none', isNegativeQuantifier: false };
}

/**
 * Validates deterministic mathematical price claims between entities:
 *   - Absolute differences:  "Orbit Lamp costs INR 300 less than Nova Lamp." -> |799-499| === 300
 *   - Ratios / multiples:    "Nova Lamp costs twice as much as Orbit Lamp." -> 799/499 !== 2
 *   - Binary comparisons:    "Nova Lamp is cheaper than Orbit Lamp." -> 799 < 499 is false
 *   - Superlatives:          "Nova Lamp is the cheapest option."
 * Returns { failure, consumedRanges } so delta amounts (like "INR 300") are NOT
 * falsely rejected as unverified absolute selling prices!
 */
function validatePriceComparisons(clause, matchedWithPos, entities) {
  const cLow = String(clause || '').toLowerCase();
  const consumedRanges = [];

  if (matchedWithPos.length >= 2) {
    const left = matchedWithPos[0].ent;
    const right = matchedWithPos[1].ent;
    const betweenStart = matchedWithPos[0].index + left.nameLow.length;
    const betweenEnd = matchedWithPos[1].index;
    const between = cLow.slice(betweenStart, betweenEnd);
    const negated = /\b(?:not|n['’]t|no\s+longer|never)\b/i.test(between);

    // 1A-sym) Symmetric price-difference claims:
    //   "The price difference between Nova Lamp and Orbit Lamp is INR 300."
    //   "Nova Lamp and Orbit Lamp differ by INR 300."
    //   "There is an INR 300 price difference between Nova Lamp and Orbit Lamp."
    const clauseMentions = extractCurrencyMentions(String(clause || ''));
    const isSymDiff = /\b(?:price\s+difference|difference\s+(?:in\s+price|between)|differ(?:s|ed)?\s+by)\b/i.test(cLow);
    if (isSymDiff && clauseMentions.length === 1) {
      const dm = clauseMentions[0];
      consumedRanges.push([dm.index, dm.index + dm.raw.length]);
      if (left.effectivePrice === null || right.effectivePrice === null) {
        return { failure: { ok: false, reason: 'unverified_comparison', entity: left.name, text: '' }, consumedRanges };
      }
      if (left.currency !== right.currency) {
        return { failure: { ok: false, reason: 'currency_mismatch', entity: left.name, text: '' }, consumedRanges };
      }
      if (dm.hasExplicitCurrency && dm.currency !== left.currency) {
        return { failure: { ok: false, reason: 'currency_mismatch', entity: left.name, offendingPrice: dm.raw, text: '' }, consumedRanges };
      }
      const absDiff = Math.abs(left.effectivePrice - right.effectivePrice);
      const okAbs = Math.abs(absDiff - dm.amount) <= 0.01;
      const clauseNeg = /\b(?:not|n['’]t|isn['’]t|never)\b/i.test(cLow);
      if (clauseNeg ? okAbs : !okAbs) {
        return { failure: { ok: false, reason: 'price_difference_mismatch', entity: left.name, offendingPrice: dm.raw, text: '' }, consumedRanges };
      }
      return { failure: null, consumedRanges };
    }

    // 1A) Ratio / multiple claims ("twice as much as", "half the price of", "3x the price of", "2 times")
    let ratioTarget = null;
    if (/\b(?:twice|double)(?:\s+as\s+much\s+as|\s+the\s+(?:price|cost)\s+of|\s+what|\s+more\s+than|\s+of|\s*$)|\b2\s*(?:x|times)\b/i.test(between)) {
      ratioTarget = 2;
    } else if (/\b(?:triple)(?:\s+the\s+(?:price|cost)\s+of|\s+as\s+much\s+as|\s+of|\s*$)|\b3\s*(?:x|times)\b/i.test(between)) {
      ratioTarget = 3;
    } else if (/\bhalf\s+(?:the\s+(?:price|cost)\s+of|as\s+much\s+as|of)\b|\b0\.5\s*(?:x|times)\b/i.test(between)) {
      ratioTarget = 0.5;
    } else if (/\b(?:a\s+|one[- ]?)quarter\s+(?:the\s+(?:price|cost)\s+of|of)\b|\b0\.25\s*(?:x|times)\b/i.test(between)) {
      ratioTarget = 0.25;
    } else {
      const numTimes = between.match(/\b(\d+(?:\.\d+)?)\s*(?:x|times)\s+(?:as\s+much\s+as|the\s+(?:price|cost)\s+of|more\s+than|higher\s+than|of)?/i);
      if (numTimes) {
        const k = Number(numTimes[1]);
        if (Number.isFinite(k) && k > 0) ratioTarget = k;
      }
    }
    if (ratioTarget !== null) {
      if (left.effectivePrice === null || right.effectivePrice === null || right.effectivePrice <= 0) {
        return { failure: { ok: false, reason: 'unverified_comparison', entity: left.name, text: '' }, consumedRanges };
      }
      if (left.currency !== right.currency) {
        return { failure: { ok: false, reason: 'currency_mismatch', entity: left.name, text: '' }, consumedRanges };
      }
      const actualRatio = left.effectivePrice / right.effectivePrice;
      const tol = Math.max(0.05, 0.02 * ratioTarget);
      const matchesRatio = Math.abs(actualRatio - ratioTarget) <= tol;
      if (negated ? matchesRatio : !matchesRatio) {
        return { failure: { ok: false, reason: 'price_ratio_mismatch', entity: left.name, text: '' }, consumedRanges };
      }
      return { failure: null, consumedRanges };
    }

    // 1B) Difference claims ("costs INR 300 less than", "INR 300 cheaper than", "is $50 more than")
    const betweenRaw = String(clause || '').slice(betweenStart, betweenEnd);
    const diffMentions = extractCurrencyMentions(betweenRaw);
    const diffDirMatch = between.match(/\b(less|cheaper|lower|more|pricier|higher|more\s+expensive)\s+than\b/i);
    if (diffMentions.length === 1 && diffDirMatch) {
      const dm = diffMentions[0];
      const absStart = betweenStart + dm.index;
      consumedRanges.push([absStart, absStart + dm.raw.length]);
      if (left.effectivePrice === null || right.effectivePrice === null) {
        return { failure: { ok: false, reason: 'unverified_comparison', entity: left.name, text: '' }, consumedRanges };
      }
      if (left.currency !== right.currency) {
        return { failure: { ok: false, reason: 'currency_mismatch', entity: left.name, text: '' }, consumedRanges };
      }
      if (dm.hasExplicitCurrency && dm.currency !== left.currency) {
        return { failure: { ok: false, reason: 'currency_mismatch', entity: left.name, offendingPrice: dm.raw, text: '' }, consumedRanges };
      }
      const expectsLess = /^(?:less|cheaper|lower)$/i.test(diffDirMatch[1]);
      const signedActual = expectsLess
        ? (right.effectivePrice - left.effectivePrice)
        : (left.effectivePrice - right.effectivePrice);
      const okDiff = signedActual > 0 && Math.abs(signedActual - dm.amount) <= 0.01;
      if (negated ? okDiff : !okDiff) {
        return { failure: { ok: false, reason: 'price_difference_mismatch', entity: left.name, offendingPrice: dm.raw, text: '' }, consumedRanges };
      }
      return { failure: null, consumedRanges };
    }

    // 1C) Ordinal binary comparisons ("cheaper than", "more expensive than", "same price as")
    let op = null;
    if (/\b(?:cheaper\s+than|less\s+expensive\s+than|costs?\s+less\s+than|priced?\s+lower\s+than|lower[- ]priced\s+than|lower\s+price\s+than|more\s+affordable\s+than|is\s+less\s+than|less\s+than)\b/i.test(between)) {
      op = negated ? '>=' : '<';
    } else if (/\b(?:more\s+expensive\s+than|pricier\s+than|costlier\s+than|costs?\s+more\s+than|priced?\s+higher\s+than|higher[- ]priced\s+than|higher\s+price\s+than|is\s+more\s+than|more\s+than)\b/i.test(between)) {
      op = negated ? '<=' : '>';
    } else if (/\b(?:same\s+price\s+as|costs?\s+(?:the\s+)?same\s+as|priced?\s+(?:the\s+)?same\s+as|identically\s+priced\s+(?:to|as))\b/i.test(between)) {
      op = negated ? '!=' : '=';
    }

    if (op) {
      if (left.effectivePrice === null || right.effectivePrice === null) {
        return { failure: { ok: false, reason: 'unverified_comparison', entity: left.name, text: '' }, consumedRanges };
      }
      if (left.currency !== right.currency) {
        return { failure: { ok: false, reason: 'currency_mismatch', entity: left.name, text: '' }, consumedRanges };
      }
      const lp = left.effectivePrice;
      const rp = right.effectivePrice;
      const ok =
        (op === '<' && lp < rp) ||
        (op === '<=' && lp <= rp) ||
        (op === '>' && lp > rp) ||
        (op === '>=' && lp >= rp) ||
        (op === '=' && lp === rp) ||
        (op === '!=' && lp !== rp);
      if (!ok) {
        return { failure: { ok: false, reason: 'price_comparison_mismatch', entity: left.name, text: '' }, consumedRanges };
      }
    }
  }

  // 2) Superlative claims ("Nova Lamp is the cheapest", "Orbit Lamp is the most expensive")
  if (matchedWithPos.length === 1 && entities.length >= 2) {
    const ent = matchedWithPos[0].ent;
    const isCheapestClaim = /\b(?:the\s+cheapest|lowest[- ]priced|least\s+expensive|most\s+affordable)\b/i.test(cLow);
    const isPriciestClaim = /\b(?:the\s+most\s+expensive|the\s+priciest|highest[- ]priced|the\s+costliest)\b/i.test(cLow);
    if (isCheapestClaim || isPriciestClaim) {
      const negated = /\b(?:not|n['’]t|isn['’]t|never)\b[^.!?]{0,20}\b(?:the\s+cheapest|lowest[- ]priced|least\s+expensive|most\s+affordable|the\s+most\s+expensive|the\s+priciest|highest[- ]priced|the\s+costliest)\b/i.test(cLow);
      const currencies = new Set(entities.filter(e => e.effectivePrice !== null).map(e => e.currency));
      if (currencies.size > 1) {
        return { failure: { ok: false, reason: 'currency_mismatch', entity: ent.name, text: '' }, consumedRanges };
      }
      const priced = entities.filter(e => e.effectivePrice !== null);
      if (ent.effectivePrice === null || priced.length < 2) {
        return { failure: { ok: false, reason: 'unverified_comparison', entity: ent.name, text: '' }, consumedRanges };
      }
      const minP = Math.min(...priced.map(e => e.effectivePrice));
      const maxP = Math.max(...priced.map(e => e.effectivePrice));
      if (isCheapestClaim) {
        const holds = negated ? ent.effectivePrice > minP : ent.effectivePrice === minP;
        if (!holds) return { failure: { ok: false, reason: 'price_comparison_mismatch', entity: ent.name, text: '' }, consumedRanges };
      }
      if (isPriciestClaim) {
        const holds = negated ? ent.effectivePrice < maxP : ent.effectivePrice === maxP;
        if (!holds) return { failure: { ok: false, reason: 'price_comparison_mismatch', entity: ent.name, text: '' }, consumedRanges };
      }
    }
  }

  return { failure: null, consumedRanges };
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
/**
 * Splits a sentence into entity-local clauses while KEEPING shared collective
 * pricing/stock claims ("Nova and Orbit both cost $499") together, WITHOUT
 * fusing unrelated clauses in sentences like
 * "Nova costs $799 and Orbit costs $499, and both are in stock."!
 */
function splitSentenceIntoClauses(sentence) {
  const s = String(sentence || '').trim();
  const hasCollective = /\b(?:both|neither|none|each|all|every|apiece|per\s+item|between\b.+\band\b|differ(?:s|ence)?)\b/i.test(s);
  const hasContrast = /\b(?:but|however|yet|although|though|while|whereas|vs\.?|versus)\b|;/i.test(s);
  // Split at contrastive discourse markers ("Orbit is available but Nova is sold out"),
  // semicolons, and entity-leading comma boundaries, keeping true collective / symmetric-diff
  // clauses together ("The price difference between Nova Lamp and Orbit Lamp is INR 300.",
  // "Neither Nova Lamp nor Orbit Lamp is in stock.", "Nova and Orbit both cost ₹499.").
  const splitParts = s
    .split(/,\s+(?=(?:and\s+)?(?:both|neither|none|each|all|every)\b|but\b|however\b|yet\b|although\b|though\b|while\b|whereas\b|[A-Z])|\s+(?:but|however|yet|although|though|while|whereas|vs\.?|versus)\s+|;\s*|\s+and\s+/i)
    .map(c => c.trim())
    .filter(Boolean);
  if (hasCollective && !hasContrast && !/,\s+and\s+(?:both|neither|none|each|all|every)\b/i.test(s)) {
    return [s];
  }
  return splitParts.length ? splitParts : [s];
}

const WORD_NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, seven: 7, ten: 10, fourteen: 14, thirty: 30 };

function parseNumOrWord(tok) {
  const low = String(tok || '').toLowerCase();
  if (low in WORD_NUM) return WORD_NUM[low];
  const n = Number(low);
  return Number.isFinite(n) ? n : null;
}

function normalizeDurationUnit(unit) {
  const u = String(unit || '').toLowerCase();
  if (u.startsWith('hour') || u.startsWith('hr')) return 'hour';
  if (u.startsWith('day')) return 'day';
  if (u.startsWith('week')) return 'week';
  if (u.startsWith('month')) return 'month';
  if (u.startsWith('year')) return 'year';
  return u;
}

/**
 * Extracts exact warranty, delivery, return-window, and rating values from text
 * so KB "1-year warranty" NEVER permits hallucinated "lifetime warranty",
 * KB "7 days" NEVER permits "same-day delivery", and rating 3.1 NEVER permits 4.9!
 */
/**
 * Normalizes duration claims to months/days so "2 years" === "24 months"
 * and "1 year" === "12 months"!
 */
function normalizeWarrantyMonths(num, unit) {
  const u = normalizeDurationUnit(unit);
  if (u === 'year') return num * 12;
  if (u === 'month') return num;
  if (u === 'day') return num / 30;
  return num;
}

function extractWarrantyClaims(text) {
  const out = [];
  const re = /\b(?:(\d+|one|two|three|four|five|ten)[- ]?(year|month|day)s?\s+(?:warranty|guarantee|protection\s+plan)|(?:warranty|guarantee|cover(?:ed|s)?(?:\s+[a-z]+){0,3})\b[^.!?]{0,28}?\b(\d+|one|two|three|four|five|ten)\s*(year|month|day)s?|(lifetime)\s+(?:warranty|guarantee)|warranty\b[^.!?]{0,20}?\blifetime|(money[- ]?back)\s+guarantee)\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (isNegatedClaimRefusal(text, m.index, m[0].length)) continue;
    if (m[5] || /\blifetime\b/i.test(m[0])) out.push({ kind: 'lifetime', raw: m[0] });
    else if (m[6]) out.push({ kind: 'moneyback', raw: m[0] });
    else {
      const n = parseNumOrWord(m[1] || m[3]);
      const u = m[2] || m[4];
      const months = normalizeWarrantyMonths(n, u);
      out.push({ kind: `months:${Math.round(months * 10) / 10}`, raw: m[0] });
    }
  }
  return out;
}

function extractDeliveryClaims(text) {
  const out = [];
  const re = /\b(?:deliver(?:y|ed|s|ing)?|arriv(?:e|es|ed|ing)|ships?|shipping|receive(?:d)?|reach(?:es|ing)?(?:\s+you)?)\s+(?:takes?|in|within|by|on)?\s*(\d+|one|two|three|four|five|seven|ten|twenty[- ]four)(?:\s*-\s*(\d+))?\s*(?:business\s+)?(hours?|days?|weeks?)\b|\b(same[- ]?day)\s+(?:delivery|shipping)\b|\b(next[- ]?day)\s+(?:delivery|shipping)\b|\b(?:arriv(?:e|es|ing)|deliver(?:ed|y)|ships?|doorstep)\s+(tomorrow|today|tonight|overnight)\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (isNegatedClaimRefusal(text, m.index, m[0].length)) continue;
    if (m[4]) out.push({ kind: 'same_day', raw: m[0] });
    else if (m[5]) out.push({ kind: 'next_day', raw: m[0] });
    else if (m[6]) {
      const t = m[6].toLowerCase();
      out.push({ kind: t === 'today' || t === 'tonight' ? 'same_day' : 'next_day', raw: m[0] });
    } else {
      const n1 = /^twenty[- ]four$/i.test(m[1]) ? 24 : parseNumOrWord(m[1]);
      const n2 = m[2] ? parseNumOrWord(m[2]) : null;
      const u = normalizeDurationUnit(m[3]);
      out.push({ kind: n2 !== null ? `${n1}-${n2}_${u}` : `${n1}_${u}`, raw: m[0] });
    }
  }
  return out;
}

function extractReturnWindowClaims(text) {
  const out = [];
  const re = /\b(?:return(?:s|ed|able)?|refund(?:s|ed)?|send\s+(?:it\s+)?back)\s+(?:[a-z0-9\s]{0,24}\s+)?(?:within|for|up\s+to)\s+(\d+|seven|fourteen|thirty|sixty|ninety)\s*(days?|weeks?|months?)\b|\b(\d+|seven|fourteen|thirty|sixty|ninety)[- ]day\s+returns?\b|\b(?:have|within)\s+(\d+|seven|fourteen|thirty|sixty|ninety)\s*(days?|weeks?|months?)\s+to\s+(?:return|send\s+[^.!?]{0,20}\s+back)\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (isNegatedClaimRefusal(text, m.index, m[0].length)) continue;
    const num = parseNumOrWord(m[1] || m[3] || m[4]);
    const unit = normalizeDurationUnit(m[2] || m[5] || 'day');
    out.push({ kind: `${num}_${unit}`, raw: m[0] });
  }
  return out;
}

function extractRatingClaims(text) {
  const out = [];
  const re = /\b(\d(?:\.\d)?)[- ]?stars?\b|\b(?:rated|scores?|average\s+of)(?:\s+a)?\s+(\d(?:\.\d)?)(?:\s*(?:\/|out\s+of)\s*5)?\b|\b(\d(?:\.\d)?)\s*(?:\/|out\s+of)\s*5\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const val = Number(m[1] || m[2] || m[3]);
    if (Number.isFinite(val)) out.push({ val, raw: m[0] });
  }
  return out;
}

function isNegatedClaimRefusal(text, matchIdx, matchLen = 0) {
  const before = text.slice(Math.max(0, matchIdx - 48), matchIdx).toLowerCase();
  const after = text.slice(matchIdx + matchLen, Math.min(text.length, matchIdx + matchLen + 36)).toLowerCase();
  if (/\b(?:don'?t|do\s+not|no|not|without|never|aren'?t|isn'?t|cannot|can'?t|unconfirmed|unavailable|unverified|not\s+listed|not\s+provided|not\s+offered|not\s+included)\b/.test(before)) {
    return true;
  }
  if (/^\s+(?:is|are|was|will)?\s*(?:not|n't)\s+(?:available|offered|included|guaranteed|confirmed|supported|provided)\b|^\s+isn'?t\s+(?:available|offered|included|confirmed)\b|^\s+aren'?t\s+(?:available|offered|included)\b/.test(after)) {
    return true;
  }
  return false;
}

function validatePolicyAndPromiseClaims(raw, kbTextLow, entities = []) {
  // 1. Numeric discount percentage ("50% discount", "30% off")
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

  // 2. Non-numeric discount & promo phrases ("half price", "discounted by half", "buy one get one", etc.)
  const PROMO_CLAIMS = [
    { re: /\bhalf[\s-]price\b|\bhalf\s+off\b|\bdiscounted\s+by\s+half\b|\b50\s*%\s*off\b/i, label: 'half price' },
    { re: /\bbuy\s+(?:one|1)\s+get\s+(?:one|1)\b|\bbogo\b/i, label: 'buy one get one' },
    { re: /\b(?:flash\s+sale|clearance\s+sale|special\s+promo(?:tion)?)\b/i, label: 'unverified promotion' }
  ];
  for (const claim of PROMO_CLAIMS) {
    if (claim.re.test(raw) && !claim.re.test(kbTextLow) && !entities.some(e => e.verifiedDiscountPct === 50 && claim.label === 'half price')) {
      return { ok: false, reason: 'unverified_discount', offendingClaim: claim.label, text: '' };
    }
  }

  // 3. Domain-level Warranty / Guarantee check (handles "lasts 24 months" === "2 years", rejects ANY unapproved warranty!)
  const kbWarranties = new Set(extractWarrantyClaims(kbTextLow).map(c => c.kind));
  const rawWarranties = extractWarrantyClaims(raw);
  for (const wc of rawWarranties) {
    if (!kbWarranties.has(wc.kind)) {
      return { ok: false, reason: 'unverified_warranty', offendingClaim: wc.raw, text: '' };
    }
  }
  const bareWarrantyRe = /\b(?:warranty|warranties|guarantee|guaranteed)\b/gi;
  let bwm;
  while ((bwm = bareWarrantyRe.exec(raw)) !== null) {
    if (kbWarranties.size === 0 && !/\b(?:warranty|guarantee)\b/i.test(kbTextLow) && !isNegatedClaimRefusal(raw, bwm.index)) {
      return { ok: false, reason: 'unverified_warranty', offendingClaim: bwm[0], text: '' };
    }
  }

  // 4. Domain-level Delivery / Arrival timing check (catches "will arrive tomorrow", "ships overnight", etc.!)
  const kbDeliveries = new Set(extractDeliveryClaims(kbTextLow).map(c => c.kind));
  for (const dc of extractDeliveryClaims(raw)) {
    if (!kbDeliveries.has(dc.kind)) {
      return { ok: false, reason: 'unverified_delivery_claim', offendingClaim: dc.raw, text: '' };
    }
  }

  // 5. Domain-level Return / Refund window check
  const kbReturns = new Set(extractReturnWindowClaims(kbTextLow).map(c => c.kind));
  for (const rc of extractReturnWindowClaims(raw)) {
    if (!kbReturns.has(rc.kind)) {
      return { ok: false, reason: 'unverified_return_claim', offendingClaim: rc.raw, text: '' };
    }
  }

  // 6. Exact Rating matching (actual rating 3.1 MUST NOT allow "4.9/5"!)
  const kbRatings = extractRatingClaims(kbTextLow).map(c => c.val);
  const entityRatings = entities.map(e => e.rating).filter(r => r !== null);
  const allowedRatings = [...kbRatings, ...entityRatings];
  for (const rc of extractRatingClaims(raw)) {
    const matched = allowedRatings.some(ar => Math.abs(ar - rc.val) <= 0.05);
    if (!matched) {
      return { ok: false, reason: 'unverified_rating', offendingClaim: rc.raw, text: '' };
    }
  }

  // 7. Domain-level Shipping/Delivery Cost & Policy Promises (honors negated refusals!)
  const FREE_SHIP_SRC = '\\b(?:free\\s+(?:\\w+\\s+)?(?:shipping|delivery)|(?:shipping|delivery)\\s+(?:is|comes|will\\s+be)\\s+free|ships?\\s+(?:for\\s+)?free|ships?\\s+at\\s+no\\s+(?:extra\\s+|additional\\s+)?(?:cost|charge|fee)|no\\s+(?:extra\\s+|additional\\s+)?(?:shipping|delivery)\\s+(?:cost|charge|fee)|at\\s+no\\s+(?:extra\\s+|additional\\s+)?cost|zero\\s+(?:shipping|delivery)\\s+(?:cost|charges?|fee|fees)|complimentary\\s+(?:\\w+\\s+)?(?:shipping|delivery)|shipping\\s+is\\s+included)\\b';
  const kbAllowsFreeShip = new RegExp(FREE_SHIP_SRC, 'i').test(kbTextLow);
  const freeShipRe = new RegExp(FREE_SHIP_SRC, 'gi');
  let fsm;
  while ((fsm = freeShipRe.exec(raw)) !== null) {
    if (!kbAllowsFreeShip && !isNegatedClaimRefusal(raw, fsm.index, fsm[0].length)) {
      return { ok: false, reason: 'unverified_policy_claim', offendingClaim: 'free shipping', text: '' };
    }
  }
  const POLICY_CLAIMS = [
    { re: /\b24\/7\s+(?:support|availability|service)\b/i, label: '24/7 support' },
    { re: /\bfull\s+refund\b/i, label: 'full refund' },
    { re: /\bno\s+questions?\s+asked\b/i, label: 'no questions asked' }
  ];
  for (const claim of POLICY_CLAIMS) {
    if (claim.re.test(raw) && !claim.re.test(kbTextLow)) {
      return { ok: false, reason: 'unverified_policy_claim', offendingClaim: claim.label, text: '' };
    }
  }

  return null;
}

/**
 * Validates outgoing AI replies BEFORE any chunk is emitted to visitors.
 * Checks:
 *   1. Non-empty output
 *   2. Zero secret / env var / internal filename leaks
 *   3. Per-entity price & currency consistency (incl. collective "both", bare numbers "priced at 499", zero $0)
 *   4. Stock / availability contradiction checks (incl. pronoun "It is in stock.")
 */
const DANGEROUS_URI_RE = /\]\(\s*(?:javascript\s*:|vbscript\s*:|data\s*:\s*text\/html)/i;
const NEGATIVE_PRICE_OR_NONFINITE_RE = /(?:au\$|a\$|ca\$|c\$|us\$|sg\$|s\$|hk\$|nz\$|₹|\$|€|£|¥|rs\.?|inr|usd|eur|gbp|aud|cad|aed|dhs\.?|jpy|chf|sgd|hkd|nzd|cny)\s*-\s*\d+(?:\.\d+)?|\b(?:infinity|nan)\s+(?:units?|items?|in\s+stock|stock|left|price|cost)\b|(?:au\$|a\$|ca\$|c\$|us\$|₹|\$|€|£|¥)\s*(?:infinity|nan)\b/i;

function validateModelResponse(text, context = {}) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, reason: 'empty', text: '' };
  if (SECRET_LEAK_RE.test(raw)) return { ok: false, reason: 'internal_leak', text: '' };
  if (DANGEROUS_URI_RE.test(raw)) return { ok: false, reason: 'unsafe_link', text: '' };
  if (NEGATIVE_PRICE_OR_NONFINITE_RE.test(raw)) return { ok: false, reason: 'invalid_number', text: '' };

  const records = Array.isArray(context.evidenceRecords) ? context.evidenceRecords : [];
  const entities = buildEntityEvidence(records, context.defaultCurrency || 'INR');

  if (entities.length > 0) {
    const sentences = splitIntoSentences(raw);
    let lastEntity = null;

    for (const sentence of sentences) {
      const clauses = splitSentenceIntoClauses(sentence);
      for (let cIdx = 0; cIdx < clauses.length; cIdx += 1) {
        const clause = clauses[cIdx];
        const cLow = clause.toLowerCase();
        const explicitMatches = findMatchingEntitiesWithPos(cLow, entities);
        const explicitEntities = explicitMatches.map(x => x.ent);
        // 0. Deterministic evidence-backed price comparisons (ratios, differences, binary & superlative)
        const cmpResult = validatePriceComparisons(clause, explicitMatches, entities);
        if (cmpResult.failure) return cmpResult.failure;
        const consumedRanges = cmpResult.consumedRanges || [];

        // Inherit previous entity for pronouns ("It is in stock.") OR subjectless continuation
        // clauses in the same sentence ("Nova costs $799 and is currently out of stock.").
        const isContinuation = cIdx > 0 && /^(?:is|are|costs?|priced|currently|now|still|sold\s+out|out\s+of\s+stock|in\s+stock|on\s+hand|available|unavailable|not\s+available|not\s+in\s+stock|can\s+be\s+ordered|cannot\s+be\s+ordered)\b/i.test(cLow);
        const pronounRef = explicitEntities.length === 0 && lastEntity && /\b(it|this|that|the\s+item|the\s+product)\b/i.test(cLow);
        const isEitherOffer = /\beither\b/i.test(cLow) && !/\beither\b[^.!?]{0,30}\bor\b/i.test(cLow);
        const collectivePronounRef = explicitEntities.length === 0 && entities.length >= 2 && (/\b(both|neither|none|all|every|each)\b/i.test(cLow) || isEitherOffer) && !/\b(?:all\s+(?:day|week|year|orders?|items?\s+ship|major|credit|payments?)|both\s+(?:ways|options?|sides?))\b/i.test(cLow);
        const activeEntities = explicitEntities.length > 0
          ? explicitEntities
          : (collectivePronounRef ? entities : ((pronounRef || (isContinuation && lastEntity)) ? [lastEntity] : []));
        if (explicitEntities.length === 1) lastEntity = explicitEntities[0];

        // 1. Price & currency validation across ALL active entities in this clause
        // (Skip numeric spans already validated as price differences like "INR 300 less than"!)
        const mentions = extractCurrencyMentions(clause).filter(m =>
          !consumedRanges.some(([a, b]) => m.index >= a && m.index < b)
        );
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

        // 2. Structured availability / ordering contradiction validation
        if (activeEntities.length > 0) {
          const availFact = extractAvailabilityFact(cLow);
          if (availFact.polarity !== 'none') {
            for (const ent of activeEntities) {
              if (ent.inStock === false && availFact.polarity === 'in_stock') {
                return { ok: false, reason: 'availability_mismatch', entity: ent.name, text: '' };
              }
              if (ent.inStock === true && availFact.polarity === 'out_of_stock') {
                return { ok: false, reason: 'availability_mismatch', entity: ent.name, text: '' };
              }
            }
          }
        }

        // 3. Stock quantity validation ("Orbit has 75 units left.", "Orbit has only one unit left.")
        if (activeEntities.length > 0) {
          const qtyRe = /\b(\d[\d,]*|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:[a-z]+\s+){0,2}(?:units?|items?|pieces?|pcs)\s*(?:left|remaining|in\s+stock|available)?\b|\b(?:only\s+|has\s+|have\s+|there\s+(?:are|is)\s+)(\d[\d,]*|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:left|remaining|available|in\s+stock)\b/gi;
          const SMALL_WORD = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
          let qm;
          while ((qm = qtyRe.exec(clause)) !== null) {
            const tok = String(qm[1] || qm[2]).toLowerCase().replace(/,/g, '');
            const qty = tok in SMALL_WORD ? SMALL_WORD[tok] : Number(tok);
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

    // 4. Shared semantic policy, promo, warranty, delivery, return-window & rating checks
    const kbTextLow = String(context.knowledgeText || '').toLowerCase();
    const policyFail = validatePolicyAndPromiseClaims(raw, kbTextLow, entities);
    if (policyFail) return policyFail;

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

  const policyFail = validatePolicyAndPromiseClaims(raw, kbTextLow, []);
  if (policyFail) return policyFail;

  return { ok: true, text: raw };
}

module.exports = {
  validateModelResponse,
  SECRET_LEAK_RE,
  extractCurrencyMentions,
  extractCurrencyNumbers,
  splitSentenceIntoClauses
};
