'use strict';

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

  const prefixRe = /(au\$|a\$|ca\$|c\$|us\$|sg\$|s\$|hk\$|nz\$|₹|rs\.?|inr|\$|usd|€|eur|£|gbp|aud|cad|aed|dhs\.?|dh\.?|¥|jpy|chf|sgd|hkd|nzd|cny)\s*(\d[\d,]*(?:\.\d+)?)/gi;
  let m;
  while ((m = prefixRe.exec(s)) !== null) {
    const amount = Number(m[2].replace(/,/g, ''));
    const currency = CURRENCY_MAP[m[1].toLowerCase()] || 'INR';
    if (Number.isFinite(amount) && amount >= 0) {
      markUsed(m.index, m.index + m[0].length);
      out.push({ amount, currency, hasExplicitCurrency: true, raw: m[0], index: m.index });
    }
  }

  const suffixRe = /\b(\d[\d,]*(?:\.\d+)?)\s*(dollars?|rupees?|euros?|pounds?|yen|usd|inr|eur|gbp|aud|cad|aed|dhs\.?|jpy|chf|sgd|hkd|nzd|cny)\b/gi;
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

  // Bare prices after explicit pricing phrases ("Nova is priced at 499", "costs around 499", "Nova is 499.", "Nova: 499")
  const barePriceRe = /\b(?:priced\s+(?:at|around|about)|price\s+(?:is|of)|costs?(?:\s+(?:around|about|approx\.?|approximately|roughly|only|just))?|retails?\s+(?:at|for|around)|selling\s+(?:at|for)|sells?\s+(?:at|for)|goes?\s+for|available\s+for(?:\s+(?:only|just))?|is(?:\s+(?:only|just))?)\s+(\d[\d,]*(?:\.\d+)?)(?!\s*(?:%|percent|days?|weeks?|months?|years?|hours?|hrs?|minutes?|mins?|seconds?|secs?|units?|items?|pieces?|pcs|left|in\s+stock|available|stars?|\/5|gb|tb|mb|mah|cm|mm|kg|ml|hz|fps|inch(?:es)?|sizes?|colou?rs?|ratings?)\b)\b/gi;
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

function buildEntityEvidence(records = [], defaultCurrency = 'INR') {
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
    const currency = String(r.currency || defaultCurrency || 'INR').toUpperCase();
    const stock = typeof r.stock === 'number' && Number.isFinite(r.stock) ? r.stock : null;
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
/**
 * Splits a sentence into entity-local clauses while KEEPING shared collective
 * pricing/stock claims ("Nova and Orbit both cost $499") together, WITHOUT
 * fusing unrelated clauses in sentences like
 * "Nova costs $799 and Orbit costs $499, and both are in stock."!
 */
function splitSentenceIntoClauses(sentence) {
  const s = String(sentence || '').trim();
  const hasCollective = /\b(?:both|each|all|every|apiece|per\s+item)\b/i.test(s);
  const splitParts = s
    .split(/,\s+(?=and\s+(?:both|each|all|every)\b|[A-Z])|\s+(?:and|while|whereas|vs\.?|versus)\s+|;\s*/i)
    .map(c => c.trim())
    .filter(Boolean);
  // Keep collective pricing sentences together ("Nova and Orbit both cost $499",
  // "Nova and Orbit are $499 each.") while STILL splitting trailing collective
  // statements ("Nova costs $799 and Orbit costs $499, and both are in stock.")!
  if (hasCollective && !/,\s+and\s+(?:both|each|all|every)\b/i.test(s)) {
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
const NEGATIVE_PRICE_OR_NONFINITE_RE = /(?:₹|\$|€|£|rs\.?|inr|usd|eur|gbp)\s*-\s*\d+(?:\.\d+)?|\b(?:infinity|nan)\s+(?:units?|items?|in\s+stock|stock|left|price|cost)\b|(?:₹|\$|€|£)\s*(?:infinity|nan)\b/i;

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
        const explicitEntities = findMatchingEntitiesInClause(cLow, entities);
        // Inherit previous entity for pronouns ("It is in stock.") OR subjectless continuation
        // clauses in the same sentence ("Nova costs $799 and is currently out of stock.").
        const isContinuation = cIdx > 0 && /^(?:is|are|costs?|priced|currently|now|still|sold\s+out|out\s+of\s+stock|in\s+stock|available|unavailable|not\s+available|not\s+in\s+stock)\b/i.test(cLow);
        const pronounRef = explicitEntities.length === 0 && lastEntity && /\b(it|this|that|the\s+item|the\s+product)\b/i.test(cLow);
        const collectivePronounRef = explicitEntities.length === 0 && entities.length >= 2 && /\b(both|all|every|each)\b/i.test(cLow) && !/\b(?:all\s+(?:day|week|year|orders?|items?\s+ship|major|credit|payments?)|both\s+(?:ways|options?|sides?))\b/i.test(cLow);
        const activeEntities = explicitEntities.length > 0
          ? explicitEntities
          : (collectivePronounRef ? entities : ((pronounRef || (isContinuation && lastEntity)) ? [lastEntity] : []));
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
          const claimsOutOfStock = !negatedOutOfStock && /\b(out\s+of\s+stock|sold\s+out|unavailable|currently\s+unavailable|not\s+in\s+stock|not\s+available|isn['’]t\s+available|aren['’]t\s+available)\b/i.test(cLow);
          const claimsInStock = (!claimsOutOfStock && /\b(in\s+stock|currently\s+available|(?:is|are)\s+(?:still\s+|all\s+)?available|available\s+(?:now|right\s+now|today)|ready\s+to\s+ship)\b/i.test(cLow)) || negatedOutOfStock;

          for (const ent of activeEntities) {
            if (ent.inStock === false && claimsInStock) {
              return { ok: false, reason: 'availability_mismatch', entity: ent.name, text: '' };
            }
            if (ent.inStock === true && claimsOutOfStock) {
              return { ok: false, reason: 'availability_mismatch', entity: ent.name, text: '' };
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
