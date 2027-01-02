'use strict';

/**
 * Unified Monetary Normalization Module (v4.3)
 *
 * Single source of truth for parsing, currency detection, and validation
 * across SQLite, JSON/CSV, catalog indexing, comparisons, sorting, and aggregations.
 *
 * Returns a structured monetary object:
 *   {
 *     ok: boolean,               // true only when amount & currency are valid and unambiguous
 *     amount: number | null,     // finite non-negative numeric amount
 *     currency: string | null,   // uppercase ISO code (preserved for diagnostics even when unsupported)
 *     currencyExplicit: boolean, // true if currency came from explicitCurrency or embedded symbol/code
 *     reliable: boolean,         // true iff amount & currency are unambiguous and supported
 *     reason: string | null      // null | 'empty' | 'formula' | 'non_numeric' | 'negative' |
 *                                // 'ambiguous_format' | 'unsupported_currency' | 'currency_conflict'
 *   }
 */

const SUPPORTED_CURRENCIES = Object.freeze(['INR', 'USD', 'EUR', 'GBP', 'AUD', 'CAD', 'AED']);
const SUPPORTED_CURRENCY_SET = new Set(SUPPORTED_CURRENCIES);

// Ordered longest-first so compound symbols/codes match before single-char symbols (e.g. "AU$" before "$")
const CURRENCY_TOKENS = [
  { re: /^(?:AU\$|A\$|AUD)(?=\s|\d|$|-)/i, code: 'AUD' },
  { re: /^(?:CA\$|C\$|CAD)(?=\s|\d|$|-)/i, code: 'CAD' },
  { re: /^(?:US\$|USD)(?=\s|\d|$|-)/i, code: 'USD' },
  { re: /^(?:₹|RS\.|RS|INR)(?=\s|\d|$|-)/i, code: 'INR' },
  { re: /^(?:€|EUR)(?=\s|\d|$|-)/i, code: 'EUR' },
  { re: /^(?:£|GBP)(?=\s|\d|$|-)/i, code: 'GBP' },
  { re: /^(?:DHS\.?|DH\.?|AED)(?=\s|\d|$|-)/i, code: 'AED' },
  { re: /^\$/i, code: 'USD' }
];

const SUFFIX_CURRENCY_TOKENS = [
  { re: /(?:\s|\d)(AU\$|A\$|AUD)$/i, code: 'AUD' },
  { re: /(?:\s|\d)(CA\$|C\$|CAD)$/i, code: 'CAD' },
  { re: /(?:\s|\d)(US\$|USD)$/i, code: 'USD' },
  { re: /(?:\s|\d)(₹|RS\.|RS|INR)$/i, code: 'INR' },
  { re: /(?:\s|\d)(€|EUR)$/i, code: 'EUR' },
  { re: /(?:\s|\d)(£|GBP)$/i, code: 'GBP' },
  { re: /(?:\s|\d)(DHS\.?|DH\.?|AED)$/i, code: 'AED' },
  { re: /(?:\s|\d)(\$)$/i, code: 'USD' }
];

// Unsupported currency symbols we must NEVER silently treat as defaultCurrency
const UNSUPPORTED_PREFIX_TOKENS = [
  { re: /^(?:SG\$|S\$)(?=\s|\d|$|-)/i, code: 'SGD' },
  { re: /^(?:HK\$)(?=\s|\d|$|-)/i, code: 'HKD' },
  { re: /^(?:NZ\$)(?=\s|\d|$|-)/i, code: 'NZD' },
  { re: /^(?:NT\$)(?=\s|\d|$|-)/i, code: 'TWD' },
  { re: /^(?:R\$)(?=\s|\d|$|-)/i, code: 'BRL' },
  { re: /^(?:MX\$)(?=\s|\d|$|-)/i, code: 'MXN' },
  { re: /^(?:CHF)(?=\s|\d|$|-)/i, code: 'CHF' }
];
const UNSUPPORTED_SUFFIX_TOKENS = [
  { re: /(?:\s|\d)(SG\$|S\$)$/i, code: 'SGD' },
  { re: /(?:\s|\d)(HK\$)$/i, code: 'HKD' },
  { re: /(?:\s|\d)(NZ\$)$/i, code: 'NZD' },
  { re: /(?:\s|\d)(NT\$)$/i, code: 'TWD' },
  { re: /(?:\s|\d)(R\$)$/i, code: 'BRL' },
  { re: /(?:\s|\d)(MX\$)$/i, code: 'MXN' },
  { re: /(?:\s|\d)(CHF)$/i, code: 'CHF' }
];
const UNSUPPORTED_SYMBOL_MAP = new Map([
  ['¥', 'JPY'],
  ['₩', 'KRW'],
  ['₽', 'RUB'],
  ['฿', 'THB'],
  ['₫', 'VND'],
  ['₺', 'TRY'],
  ['₪', 'ILS'],
  ['₱', 'PHP'],
  ['₦', 'NGN'],
  ['₴', 'UAH'],
  ['₡', 'CRC'],
  ['₲', 'PYG'],
  ['₵', 'GHS'],
  ['₸', 'KZT']
]);

// Matches common 3-letter ISO-like prefix/suffix attached to numeric values (with or without space)
const UNKNOWN_PREFIX_CODE_RE = /^([A-Z]{3})(?=\s*\d|\s*-)/i;
const UNKNOWN_SUFFIX_CODE_RE = /(?:\d)\s*([A-Z]{3})$/i;

function normalizeCurrencyCode(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().toUpperCase();
  if (!s) return null;
  if (s === 'RS' || s === 'RS.' || s === '₹' || s === 'RUPEE' || s === 'RUPEES') return 'INR';
  if (s === '$' || s === 'US$' || s === 'DOLLAR' || s === 'DOLLARS') return 'USD';
  if (s === '€' || s === 'EURO' || s === 'EUROS') return 'EUR';
  if (s === '£' || s === 'POUND' || s === 'POUNDS') return 'GBP';
  if (s === 'AU$' || s === 'A$') return 'AUD';
  if (s === 'CA$' || s === 'C$') return 'CAD';
  if (s === 'DHS' || s === 'DHS.' || s === 'DH' || s === 'DH.') return 'AED';
  if (UNSUPPORTED_SYMBOL_MAP.has(s)) return UNSUPPORTED_SYMBOL_MAP.get(s);
  return s;
}

function parseStrictNumericString(numStr) {
  const s = String(numStr || '').trim();
  if (!s) return { ok: false, amount: null, reason: 'empty' };
  if (/^-/.test(s)) return { ok: false, amount: null, reason: 'negative' };
  if (/^(?:=|\+)/.test(s)) return { ok: false, amount: null, reason: 'formula' };
  if (/^(?:infinity|nan)$/i.test(s)) return { ok: false, amount: null, reason: 'non_numeric' };

  // Plain integer or decimal: 799, 19.95, 0.50
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? { ok: true, amount: n, reason: null } : { ok: false, amount: null, reason: 'non_numeric' };
  }

  // Space thousands grouping (ISO/SI style): 1 234 | 1 234.50 | 12 345 678.99
  // Validate BEFORE removing spaces so "10 20" or "10.99 20" are REJECTED!
  if (/^\d{1,3}(?: \d{3})+(?:\.\d+)?$/.test(s)) {
    const n = Number(s.replace(/ /g, ''));
    return Number.isFinite(n) ? { ok: true, amount: n, reason: null } : { ok: false, amount: null, reason: 'non_numeric' };
  }

  // Any other internal whitespace is malformed/ambiguous ("10 20", "10.99 20", "1 23", "1,234 567")
  if (/\s/.test(s)) {
    return { ok: false, amount: null, reason: 'ambiguous_format' };
  }

  // Standard thousands grouping: 1,499 | 1,234,567.89
  // OR Indian grouping: 12,34,567 | 1,23,456.50
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(s) || /^\d{1,2}(?:,\d{2})*,\d{3}(?:\.\d+)?$/.test(s)) {
    const n = Number(s.replace(/,/g, ''));
    return Number.isFinite(n) ? { ok: true, amount: n, reason: null } : { ok: false, amount: null, reason: 'non_numeric' };
  }

  // Explicitly detect ambiguous European/regional formats like "1.499,00" or "12,34"
  if (/^\d{1,3}(?:\.\d{3})*,\d{1,2}$/.test(s) || /^\d+,\d{1,2}$/.test(s) || (s.includes(',') && s.includes('.'))) {
    return { ok: false, amount: null, reason: 'ambiguous_format' };
  }

  // Multiple decimal points or weird separators like "1.2.3"
  if ((s.match(/\./g) || []).length > 1) {
    return { ok: false, amount: null, reason: 'ambiguous_format' };
  }

  return { ok: false, amount: null, reason: 'non_numeric' };
}

function extractEmbeddedCurrency(rawStr) {
  let work = String(rawStr || '').trim();
  const foundCodes = [];

  // Check unsupported single-char currency symbols anywhere at start or end
  const leadSym = work.charAt(0);
  if (UNSUPPORTED_SYMBOL_MAP.has(leadSym)) {
    foundCodes.push({ code: UNSUPPORTED_SYMBOL_MAP.get(leadSym), supported: false });
    work = work.slice(1).trim();
  }
  const trailSym = work.charAt(work.length - 1);
  if (work.length > 0 && UNSUPPORTED_SYMBOL_MAP.has(trailSym)) {
    foundCodes.push({ code: UNSUPPORTED_SYMBOL_MAP.get(trailSym), supported: false });
    work = work.slice(0, -1).trim();
  }

  // Prefix unsupported compound tokens (e.g. "S$20", "HK$20", "NZ$20") BEFORE generic "$"
  for (const tok of UNSUPPORTED_PREFIX_TOKENS) {
    const m = work.match(tok.re);
    if (m) {
      foundCodes.push({ code: tok.code, supported: false });
      work = work.slice(m[0].length).trim();
      break;
    }
  }
  // Suffix unsupported compound tokens
  for (const tok of UNSUPPORTED_SUFFIX_TOKENS) {
    const m = work.match(tok.re);
    if (m) {
      foundCodes.push({ code: tok.code, supported: false });
      work = work.slice(0, work.length - m[1].length).trim();
      break;
    }
  }

  // Prefix supported tokens (with or without space) — skip if unsupported compound token already matched
  if (foundCodes.length === 0) {
    for (const tok of CURRENCY_TOKENS) {
      const m = work.match(tok.re);
      if (m) {
        foundCodes.push({ code: tok.code, supported: true });
        work = work.slice(m[0].length).trim();
        break;
      }
    }
  }

  // Suffix supported tokens (with or without space)
  if (!foundCodes.some(f => !f.supported)) {
    for (const tok of SUFFIX_CURRENCY_TOKENS) {
      const m = work.match(tok.re);
      if (m) {
        foundCodes.push({ code: tok.code, supported: true });
        work = work.slice(0, work.length - m[1].length).trim();
        break;
      }
    }
  }

  // Check unknown 3-letter prefix code attached to digits (e.g. "JPY 100", "JPY100", "CHF 50", "SGD20")
  if (foundCodes.length === 0) {
    const pm = work.match(UNKNOWN_PREFIX_CODE_RE);
    if (pm) {
      const code = pm[1].toUpperCase();
      // Reject non-supported explicit currency codes instead of assuming defaultCurrency
      if (!SUPPORTED_CURRENCY_SET.has(code)) {
        foundCodes.push({ code, supported: false });
        work = work.slice(pm[1].length).trim();
      }
    }
  }

  // Check unknown 3-letter suffix code attached to digits (e.g. "100 JPY", "100JPY", "50 CHF")
  if (foundCodes.length === 0) {
    const sm = work.match(UNKNOWN_SUFFIX_CODE_RE);
    if (sm) {
      const code = sm[1].toUpperCase();
      if (!SUPPORTED_CURRENCY_SET.has(code)) {
        foundCodes.push({ code, supported: false });
        work = work.slice(0, work.length - sm[1].length).trim();
      }
    }
  }

  // Also check if another supported currency token remains inside (e.g. "INR 100 / USD 2")
  // Only check when there is a second currency NOT matching the trailing dot of "100 USD."
  const hasSecondaryCurrency =
    /[₹$€£¥₩₽฿]/.test(work) ||
    /\b(?:inr|usd|eur|gbp|aud|cad|aed|rs\.?|jpy|chf|sgd|hkd|nzd|cny|sek|nok|zar|myr)\b/i.test(work);

  return { numericPart: work, foundCodes, hasSecondaryCurrency };
}

/**
 * Parses a raw price value + optional explicit currency column into a unified monetary structure.
 */
function parseMoney(rawValue, options = {}) {
  const defaultCur = normalizeCurrencyCode(options.defaultCurrency || 'INR') || 'INR';
  const explicitRaw = options.explicitCurrency;
  const explicitCur = explicitRaw !== undefined && explicitRaw !== null && String(explicitRaw).trim() !== ''
    ? normalizeCurrencyCode(explicitRaw)
    : null;

  // Handle unsupported explicit currency immediately (preserve code for diagnostics)
  if (explicitCur && !SUPPORTED_CURRENCY_SET.has(explicitCur)) {
    return {
      ok: false,
      amount: null,
      currency: explicitCur,
      currencyExplicit: true,
      reliable: false,
      reason: 'unsupported_currency'
    };
  }

  if (rawValue === null || rawValue === undefined || rawValue === '') {
    return {
      ok: false,
      amount: null,
      currency: explicitCur || null,
      currencyExplicit: Boolean(explicitCur),
      reliable: false,
      reason: 'empty'
    };
  }

  if (typeof rawValue === 'boolean' || (rawValue && typeof rawValue === 'object')) {
    if (Array.isArray(rawValue) && rawValue.length === 0) {
      return { ok: false, amount: null, currency: explicitCur || null, currencyExplicit: Boolean(explicitCur), reliable: false, reason: 'empty' };
    }
    return { ok: false, amount: null, currency: explicitCur || null, currencyExplicit: Boolean(explicitCur), reliable: false, reason: 'non_numeric' };
  }

  if (typeof rawValue === 'number') {
    if (!Number.isFinite(rawValue)) {
      return { ok: false, amount: null, currency: explicitCur || defaultCur, currencyExplicit: Boolean(explicitCur), reliable: false, reason: 'non_numeric' };
    }
    if (rawValue < 0) {
      return { ok: false, amount: null, currency: explicitCur || defaultCur, currencyExplicit: Boolean(explicitCur), reliable: false, reason: 'negative' };
    }
    return {
      ok: true,
      amount: rawValue,
      currency: explicitCur || defaultCur,
      currencyExplicit: Boolean(explicitCur),
      reliable: true,
      reason: null
    };
  }

  const rawStr = String(rawValue).trim();
  if (!rawStr) {
    return {
      ok: false,
      amount: null,
      currency: explicitCur || null,
      currencyExplicit: Boolean(explicitCur),
      reliable: false,
      reason: 'empty'
    };
  }

  if (/^=/.test(rawStr) || /^\+[^\d]/.test(rawStr)) {
    return { ok: false, amount: null, currency: explicitCur || null, currencyExplicit: Boolean(explicitCur), reliable: false, reason: 'formula' };
  }
  if (/^-?(?:infinity|nan)$/i.test(rawStr)) {
    return { ok: false, amount: null, currency: explicitCur || null, currencyExplicit: Boolean(explicitCur), reliable: false, reason: 'non_numeric' };
  }

  const { numericPart, foundCodes, hasSecondaryCurrency } = extractEmbeddedCurrency(rawStr);

  if (hasSecondaryCurrency) {
    // Distinguish "USD+5" / "100 USD." cleanly from true multi-currency conflict
    const onlyTrailingDot = /^\d[\d,.]*\s+(?:inr|usd|eur|gbp|aud|cad|aed|jpy|chf|sgd)\.?$/i.test(String(rawStr || '').trim());
    if (onlyTrailingDot) {
      return {
        ok: false,
        amount: null,
        currency: (String(rawStr).match(/(inr|usd|eur|gbp|aud|cad|aed|jpy|chf|sgd)/i) || [])[1]?.toUpperCase() || null,
        currencyExplicit: true,
        reliable: false,
        reason: 'non_numeric'
      };
    }
    return {
      ok: false,
      amount: null,
      currency: foundCodes[0]?.code || explicitCur || null,
      currencyExplicit: true,
      reliable: false,
      reason: 'currency_conflict'
    };
  }

  // Distinct embedded codes conflict (e.g. "USD 100 EUR")
  const uniqueFound = [...new Set(foundCodes.map(f => f.code))];
  if (uniqueFound.length > 1) {
    return {
      ok: false,
      amount: null,
      currency: uniqueFound[0],
      currencyExplicit: true,
      reliable: false,
      reason: 'currency_conflict'
    };
  }

  const embeddedCode = uniqueFound.length === 1 ? uniqueFound[0] : null;
  const embeddedUnsupported = foundCodes.some(f => !f.supported);

  // Explicit currency vs embedded currency disagreement
  if (explicitCur && embeddedCode && explicitCur !== embeddedCode) {
    return {
      ok: false,
      amount: null,
      currency: embeddedCode,
      currencyExplicit: true,
      reliable: false,
      reason: 'currency_conflict'
    };
  }

  // Never silently assign defaultCurrency when an unsupported currency is explicitly present
  if (embeddedUnsupported) {
    return {
      ok: false,
      amount: null,
      currency: embeddedCode,
      currencyExplicit: true,
      reliable: false,
      reason: 'unsupported_currency'
    };
  }

  const currency = embeddedCode || explicitCur || defaultCur;
  const currencyExplicit = Boolean(embeddedCode || explicitCur);

  // Normalize non-breaking / narrow spaces to regular ASCII spaces; NEVER strip internal spaces blindly!
  const cleanedNum = numericPart
    .replace(/[\u00A0\u202F]/g, ' ')
    .trim()
    .replace(/^-\s+/, '-');
  // Guard trailing/leading formula operators attached directly after currency (e.g. "USD+5")
  if (/^\+/.test(cleanedNum)) {
    return { ok: false, amount: null, currency: embeddedCode || explicitCur || null, currencyExplicit, reliable: false, reason: 'formula' };
  }
  const parsed = parseStrictNumericString(cleanedNum);
  if (!parsed.ok) {
    return {
      ok: false,
      amount: null,
      currency: currencyExplicit ? currency : null,
      currencyExplicit,
      reliable: false,
      reason: parsed.reason
    };
  }

  return {
    ok: true,
    amount: parsed.amount,
    currency,
    currencyExplicit,
    reliable: true,
    reason: null
  };
}

function parseStrictAmount(rawValue, options = {}) {
  const m = parseMoney(rawValue, options);
  return m.ok && m.reliable ? m.amount : null;
}

function detectCurrency(rawValue, options = {}) {
  const m = parseMoney(rawValue, options);
  return {
    currency: m.currency,
    currencyExplicit: m.currencyExplicit,
    reliable: m.reliable,
    reason: m.reason
  };
}

module.exports = {
  SUPPORTED_CURRENCIES,
  SUPPORTED_CURRENCY_SET,
  normalizeCurrencyCode,
  parseMoney,
  parseStrictAmount,
  detectCurrency
};
