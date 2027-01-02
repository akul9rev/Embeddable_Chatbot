'use strict';

/**
 * Deterministic entity extraction for English, Hindi (Devanagari), and Hinglish.
 * Handles informal prices ("2k", "1.5k", "3000 ke andar"), ranges, exclusions,
 * colours, sizes, dietary filters, dates, SKUs, order IDs, counts, and superlatives.
 */

const { KNOWN_CATEGORY_ALIASES } = require('../connectors/json-connector');
const { intersectConstraintsByField } = require('./constraint-algebra');

const CATEGORY_PATTERNS = [
  ['jacket', /\b(jackets?|utility\s+jackets?)\b|जैकेट/i],
  ['outerwear', /\b(coats?|wool\s+coats?|outerwear|blazers?)\b|कोट/i],
  ['essentials', /\b(tees?|t-?shirts?|shirts?|essentials?)\b|टी[\s-]?शर्ट/i],
  ['trousers', /\b(trousers?|pants?)\b|पैंट/i],
  ['knitwear', /\b(knits?|knitwear|sweaters?|merino)\b|स्वेटर/i],
  ['accessories', /\b(bags?|totes?|accessories?|jewelry|jewellery)\b|बैग/i],
  ['shoes', /\b(shoes?|sneakers?|boots?|sandals?|footwear)\b|जूते/i],
  ['mains', /\b(mains?|main\s+courses?|entrees?)\b/i],
  ['starters', /\b(starters?|appetizers?|kulchas?|snacks?)\b/i],
  ['drinks', /\b(drinks?|beverages?|cold\s+brew|chai|tea)\b|\bcoffees?(?!\s+(?:grinder|maker|machine|table|mug|cup|press|pot|scale|filter|kettle)s?\b)\b|चाय/i],
  ['desserts', /\b(desserts?|sweets?|cakes?)\b|मिठाई/i],
  ['laptops', /\b(laptops?|notebooks?|ultrabooks?)\b/i],
  ['tablets', /\b(tablets?|ipads?|tabs?)\b/i],
  ['courses', /\b(courses?|bootcamps?|classes?|programs?)\b/i],
  ['lamps', /\b(lamps?|lights?|lighting)\b/i],
  ['chairs', /\b(chairs?|seating)\b/i]
];

const KNOWN_BRANDS = ['hp', 'dell', 'lenovo', 'samsung', 'apple', 'asus', 'acer', 'nike', 'puma', 'adidas', 'noir vogue'];

const KNOWN_COLORS = [
  'black', 'white', 'charcoal', 'bone', 'espresso', 'grey', 'gray',
  'navy', 'blue', 'red', 'green', 'brown', 'beige', 'cream', 'olive',
  'pink', 'yellow', 'purple', 'orange', 'silver', 'gold', 'maroon'
];

const COLOR_ALIASES = {
  kaala: 'black', kala: 'black', 'काला': 'black',
  safed: 'white', 'सफेद': 'white',
  neela: 'blue', nila: 'blue',
  laal: 'red', lal: 'red',
  hara: 'green', bhura: 'brown'
};

const KNOWN_SIZES = ['XXS', 'XS', 'XXL', 'XL', 'S', 'M', 'L', '28', '30', '32', '34', '36', '38', '40'];

const CONSERVATIVE_TYPOS = {
  jaket: 'jacket', jakets: 'jackets', jcket: 'jacket',
  cheepest: 'cheapest', chepest: 'cheapest', chapest: 'cheapest',
  prcie: 'price', pric: 'price', prize: 'price',
  shose: 'shoes', sheos: 'shoes', sneekers: 'sneakers',
  trouers: 'trousers', trouses: 'trousers',
  vegen: 'vegan', vegn: 'vegan', vegeterian: 'vegetarian',
  apointment: 'appointment', appoitment: 'appointment',
  availble: 'available', avilable: 'available', avaliable: 'available',
  delivry: 'delivery', delivary: 'delivery', shiping: 'shipping',
  retun: 'return', refnd: 'refund', opning: 'opening',
  expenive: 'expensive', expnsive: 'expensive',
  colur: 'color', colour: 'color', colours: 'colors'
};

function normalizeNumberToken(raw, suffix) {
  const num = Number(String(raw || '').replace(/,/g, ''));
  if (!Number.isFinite(num)) return null;
  if (suffix && /^k$/i.test(suffix)) return Math.round(num * 1000);
  return num;
}

function normalizeText(text) {
  const unicode = String(text || '').normalize('NFKC').trim();
  const replaced = unicode
    .replace(/\u20B9/g, '₹')
    .replace(/\bin[-–]stock\b/gi, 'in stock')
    .replace(/\bout[-–]of[-–]stock\b/gi, 'out of stock')
    .replace(/\s+/g, ' ');
  return replaced
    .split(' ')
    .map(tok => {
      const bare = tok.toLowerCase().replace(/^[^a-z0-9\u0900-\u097f]+|[^a-z0-9\u0900-\u097f]+$/g, '');
      // Never alter IDs/SKUs/numbers
      if (/^[a-z]{2,4}[-_][a-z0-9-]+$/i.test(tok) || /\d/.test(tok)) return tok;
      if (CONSERVATIVE_TYPOS[bare]) {
        return tok.toLowerCase().replace(bare, CONSERVATIVE_TYPOS[bare]);
      }
      return tok;
    })
    .join(' ');
}

// Keep SKU tokenization untouched. Split compact amounts only for price parsing.
function splitCurrencyAmounts(text) {
  return String(text || '')
    .replace(/\b(inr|usd|eur|gbp|cad|aud|aed)(?=\d)/gi, '$1 ')
    .replace(/(\d)(inr|usd|eur|gbp|cad|aud|aed)\b/gi, '$1 $2');
}

function detectCurrencyInfo(s) {
  const code = String(s || '').match(/\b(aud|cad|aed)\b/i);
  if (code) return { currency: code[1].toUpperCase(), explicit: true };
  const low = String(s || '');
  if (/\b(eur|euro|euros)\b|€/i.test(low)) return { currency: 'EUR', explicit: true };
  if (/\b(gbp|pound|pounds)\b|£/i.test(low)) return { currency: 'GBP', explicit: true };
  if (/\b(usd|dollar|dollars)\b|\$/i.test(low)) return { currency: 'USD', explicit: true };
  if (/\b(inr|rupee|rupees|rs\.?)\b|₹/i.test(low)) return { currency: 'INR', explicit: true };
  return { currency: 'INR', explicit: false };
}

function extractRequestedDisplayCurrency(text) {
  const m = String(text || '').match(/\bin\s+(dollars?|usd|euros?|eur|pounds?|gbp|rupees?|inr)\b/i);
  if (!m) return null;
  const tok = m[1].toLowerCase();
  if (tok.startsWith('dollar') || tok === 'usd') return 'USD';
  if (tok.startsWith('euro') || tok === 'eur') return 'EUR';
  if (tok.startsWith('pound') || tok === 'gbp') return 'GBP';
  return 'INR';
}

const WRITTEN_QTY_MAP = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  'a pair of': 2, 'a pair': 2, 'pair of': 2, 'a couple of': 2, 'a couple': 2,
  'half a dozen': 6, 'half dozen': 6, 'a dozen': 12, dozen: 12
};

const QTY_TOKEN_SRC = '(?:half\\s+(?:a\\s+)?dozen|a\\s+dozen|dozen|a\\s+pair(?:\\s+of)?|pair\\s+of|a\\s+couple(?:\\s+of)?|couple|\\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty)';

function parseQuantityToken(raw) {
  const clean = String(raw || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (/^\d+$/.test(clean)) {
    const n = Number(clean);
    return Number.isFinite(n) ? n : null;
  }
  return clean in WRITTEN_QTY_MAP ? WRITTEN_QTY_MAP[clean] : null;
}

/**
 * Strips numeric thousands separators (e.g. "1,299" -> "1299") while PRESERVING
 * list-separating commas (e.g. "2 Orbit Lamps, 1 Nova Lamp, 1 Pine Lamp").
 */
function stripThousandsCommasOnly(text) {
  let out = String(text || '');
  while (/(\d),(\d{3})(?!\d)/.test(out)) {
    out = out.replace(/(\d),(\d{3})(?!\d)/g, '$1$2');
  }
  return out;
}

const PACK_UNIT_MAP = {
  pack: 'pack', packs: 'pack',
  box: 'box', boxes: 'box',
  case: 'case', cases: 'case',
  carton: 'carton', cartons: 'carton',
  bundle: 'bundle', bundles: 'bundle',
  crate: 'crate', crates: 'crate',
  set: 'set', sets: 'set',
  bag: 'bag', bags: 'bag'
};

const NON_UNIT_PACK_SRC = '(?:packs?|boxes?|cases?|cartons?|bundles?|crates?|sets?|bags?)';
const INDIVIDUAL_UNIT_SRC = '(?:units?|pieces?|pcs|pc)';
const UNIT_QUALIFIER_SRC = `(?:(${INDIVIDUAL_UNIT_SRC}|${NON_UNIT_PACK_SRC})\\s+of\\s+)`;
const CONTINUATION_CLAUSE_RE = /^(?:(?:also|and|plus|add|include|grab|get|throw\s+in|along\s+with|as\s+well\s+as|in\s+addition(?:\s+to)?|need|want|order|buy|purchase)\s+)+/i;
const PURCHASE_BODY_SPLIT_RE = /\s*,\s*(?:and|plus)\s+|\s+(?:and|plus|along\s+with|as\s+well\s+as|in\s+addition\s+to)\s+|\s*(?:[+&;,])\s*/i;
const TRAILING_MODIFIER_RE = /\s+(?:in\s+(?:dollars?|usd|rupees?|inr|euros?|eur|pounds?|gbp)|please|right\s+now|thanks|thank\s+you)$/i;
const EMBEDDED_QTY_PRODUCT_RE = new RegExp(`(?<!\\b(?:model|series|edition|gen|ver|version|size|sku|no\\.?|part|type|class|tier|grade|pack|box|case)\\s+)\\b(?:${QTY_TOKEN_SRC})\\s+(?!dollars?|usd|rupees?|inr|euros?|eur|pounds?|gbp|rs\\.?|percent|%|stars?|months?|years?|days?|hrs?|hours?|gb|tb|mb|cm|mm|kg|grams?|ml|watts?|w|v|volts?|inches?|inch|oz|lb|lbs|pack|packs|size)\\b[a-z]{3,}`, 'i');
const STANDALONE_QTY_RE = new RegExp(`\\b(${QTY_TOKEN_SRC})\\b`, 'i');

function stripTrailingModifiers(seg) {
  let out = String(seg || '').trim();
  while (TRAILING_MODIFIER_RE.test(out)) {
    out = out.replace(TRAILING_MODIFIER_RE, '').trim();
  }
  return out;
}

function splitPurchaseSentences(body) {
  // Split on sentence boundaries (`. `, `; `, `! `, `? `) WITHOUT breaking decimal numbers like `1.5`
  return String(body || '')
    .split(/(?<!\d)[.!?]+(?:\s+|$)|(?<=\d)[.!?]+(?=\s+[a-z]|$)/i)
    .map(s => s.trim())
    .filter(Boolean);
}

/**
 * Checks whether a trailing sentence after a purchase request looks like a
 * continuation item clause rather than an unrelated follow-up question
 * (e.g. "Do you deliver tomorrow?" is skipped; "Also include 1 Ceiling Fan." is kept!).
 */
const CORRECTION_SENTENCE_RE = /^(?:actually|sorry|correction|no\s+wait|wait|never\s+mind|instead|make\s+(?:it|that)|change|update|replace|remove|drop|delete|cancel|without|i\s+want|i\s+need|i['’]?d\s+like|give\s+me|only|just|no\s*,)\b|\b(?:instead\s+of|rather\s+than)\b/i;
const REMOVE_OP_RE = /^(?:(?:actually|sorry|no\s+wait|wait|please|just|also)\s+)*(?:remove|drop|delete|cancel|without|no)\s+(?:the\s+|a\s+|an\s+|any\s+)?(.+?)(?:\s+instead|\s+please)?$/i;
const REPLACE_OP_RE = /^(?:(?:actually|sorry|no\s+wait|wait|correction|please|just)\s+)*(?:make\s+(?:it|that)|change\s+(?:it|that)\s+to|set\s+(?:it|that)\s+to|update\s+(?:it|that)\s+to|instead\s+(?:make\s+(?:it|that)|give\s+me|i\s+want|i['’]?d\s+like)|give\s+me|i\s+want|i\s+need|i['’]?d\s+like)\s+(.+?)(?:\s+(?:instead(?:\s+of\s+[^,.!?]+)?|rather\s+than\s+[^,.!?]+|not\s+\d+)|\s+please)?$/i;
const REPLACE_QTY_INSTEAD_RE = new RegExp(`^(?:(?:actually|sorry|no\\s+wait|wait|correction|please|just)\\s+)*(?:i\\s+want|i\\s+need|i['’]?d\\s+like|give\\s+me|make\\s+(?:it|that))?\\s*(${QTY_TOKEN_SRC})\\s+${UNIT_QUALIFIER_SRC}?(?:the\\s+|a\\s+|an\\s+)?([a-z0-9][a-z0-9\\s_-]{1,50}?)\\s+(?:instead(?:\\s+of\\s+[^,.!?]+)?|rather\\s+than\\s+[^,.!?]+)$`, 'i');
const CHANGE_ITEM_TO_RE = new RegExp(`^(?:(?:actually|sorry|no\\s+wait|wait|please|just)\\s+)*(?:change|update|set)\\s+(?:the\\s+)?([a-z0-9][a-z0-9\\s_-]{1,50}?)\\s+to\\s+(${QTY_TOKEN_SRC})(?:\\s+${UNIT_QUALIFIER_SRC}?)?(?:\\s+instead|\\s+please)?$`, 'i');

function isContinuationPurchaseSentence(sentence) {
  const s = String(sentence || '').trim();
  if (!s) return false;
  if (/^(?:also|plus|add|include|along\s+with|as\s+well\s+as|in\s+addition|and\s+|extra\b)/i.test(s)) return true;
  if (CORRECTION_SENTENCE_RE.test(s)) return true;
  if (new RegExp(`^(?:${QTY_TOKEN_SRC})\\s+`, 'i').test(s)) return true;
  // Unrelated question sentence (starts with do/does/is/are/can/will/when/where/what/how/who/why)
  if (/^(?:do|does|did|is|are|was|were|can|could|will|would|should|when|where|what|how|who|why|which)\b/i.test(s)) return false;
  return false;
}

const CLEAR_QUOTE_RE = /^(?:cancel|clear|reset|empty|delete|remove|drop)\s+(?:all\s+(?:the\s+)?(?:items?|products?|things?)|everything|(?:my\s+|the\s+)?(?:quote|quotation|order|cart|list))(?:\s+please)?[.!?\s]*$/i;

/**
 * Parses a single purchase correction sentence (e.g. "Actually make it 3 Desk Fans",
 * "Actually make it 3 Desk Fans and 2 Table Fans", "I want 3 Desk Fans instead of 2",
 * "Change Table Fan to 2", "Remove 1 Desk Fan", "Remove Table Fan").
 * Returns an ARRAY of `{ op, quantity?, phrase, unit? }`, `{ unresolved: true, text }`, or `null`.
 */
function parseCorrectionSentence(sent, itemRe, parseUnitAndPhrase) {
  const cleanSent = String(sent || '').replace(/^[.!;,\s]+|[.!;,\s]+$/g, '').trim();
  if (!cleanSent) return null;

  // 1. "Change Desk Fans to 3"
  const chg = cleanSent.match(CHANGE_ITEM_TO_RE);
  if (chg) {
    const parsed = parseUnitAndPhrase(chg[2], chg[3], chg[1]);
    return parsed ? [{ op: 'replace', ...parsed }] : [{ unresolved: true, text: cleanSent }];
  }
  // 2. "(I want) 3 Desk Fans instead of 2" / "3 Desk Fans rather than 2"
  const inst = cleanSent.match(REPLACE_QTY_INSTEAD_RE);
  if (inst) {
    const parsed = parseUnitAndPhrase(inst[1], inst[2], inst[3]);
    return parsed ? [{ op: 'replace', ...parsed }] : [{ unresolved: true, text: cleanSent }];
  }
  // 3. "Actually make it 3 Desk Fans" OR multi-item "Actually make it 3 Desk Fans and 2 Table Fans"
  const rep = cleanSent.match(REPLACE_OP_RE);
  if (rep) {
    const rawTarget = stripTrailingModifiers(rep[1].replace(/\s+(?:instead(?:\s+of\s+.+)?|rather\s+than\s+.+)$/i, '').replace(/^[.!;,\s]+|[.!;,\s]+$/g, ''));
    const parts = rawTarget.split(PURCHASE_BODY_SPLIT_RE).map(p => stripTrailingModifiers(p)).filter(Boolean);
    if (parts.length > 0) {
      const parsedOps = [];
      let allOk = true;
      for (const part of parts) {
        const m = part.match(itemRe);
        const parsed = m ? parseUnitAndPhrase(m[1], m[2], m[3]) : null;
        if (!parsed) { allOk = false; break; }
        parsedOps.push({ op: 'replace', ...parsed });
      }
      if (allOk && parsedOps.length > 0) return parsedOps;
    }
    return [{ unresolved: true, text: cleanSent }];
  }
  // 4. "Remove 1 Desk Fan" (partial quantity subtraction!) vs "Remove Table Fan" (full product removal!)
  const rem = cleanSent.match(REMOVE_OP_RE);
  if (rem) {
    const target = stripTrailingModifiers(rem[1].replace(/^[.!;,\s]+|[.!;,\s]+$/g, ''));
    if (!target || /^(?:it|that|them|this|one)$/i.test(target)) {
      return [{ unresolved: true, text: cleanSent }];
    }
    const qtyMatch = target.match(itemRe);
    if (qtyMatch) {
      const parsed = parseUnitAndPhrase(qtyMatch[1], qtyMatch[2], qtyMatch[3]);
      if (parsed) return [{ op: 'subtract', ...parsed }];
      return [{ unresolved: true, text: cleanSent }];
    }
    return [{ op: 'remove', phrase: target }];
  }
  return null;
}

/**
 * Extracts standalone multi-turn quotation operations (when a message has NO
 * initial "How much for..." base list, e.g. Turn 2: "Actually make it 3 Desk Fans."
 * or "Remove 1 Desk Fan." or "Remove all items.").
 */
function extractQuotationOps(text) {
  const s = stripThousandsCommasOnly(normalizeText(text)).trim();
  if (!s) return { ops: [], cancel: false, unresolved: [] };
  if (CLEAR_QUOTE_RE.test(s)) {
    return { ops: [], cancel: true, unresolved: [] };
  }
  const itemRe = new RegExp(`^(${QTY_TOKEN_SRC})\\s+${UNIT_QUALIFIER_SRC}?(?:the\\s+|a\\s+|an\\s+)?([a-z0-9][a-z0-9\\s_-]{1,50}?)$`, 'i');
  const parseUnitAndPhrase = (rawQty, rawUnit, rawPhrase) => {
    const qty = parseQuantityToken(rawQty);
    if (qty === null || qty < 0) return null;
    const unitKey = rawUnit ? rawUnit.toLowerCase() : null;
    const mappedPackUnit = unitKey && PACK_UNIT_MAP[unitKey] ? PACK_UNIT_MAP[unitKey] : null;
    const phrase = String(rawPhrase || '').replace(/\s+(?:instead(?:\s+of\s+.+)?|rather\s+than\s+.+)$/i, '').trim();
    if (!phrase || /^(?:unit|units|piece|pieces|pcs|pc|pack|packs|box|boxes|case|cases|carton|cartons|bundle|bundles|crate|crates|set|sets|bag|bags|item|items|more|less|it|that|them|those)$/i.test(phrase)) {
      return null;
    }
    if (EMBEDDED_QTY_PRODUCT_RE.test(phrase)) return null;
    const out = { quantity: qty, phrase };
    if (mappedPackUnit) out.unit = mappedPackUnit;
    return out;
  };
  const sentences = splitPurchaseSentences(s);
  const ops = [];
  const unresolved = [];
  for (const sent of sentences) {
    if (CLEAR_QUOTE_RE.test(sent)) {
      return { ops: [], cancel: true, unresolved: [] };
    }
    const corrList = parseCorrectionSentence(sent, itemRe, parseUnitAndPhrase);
    if (corrList) {
      for (const c of corrList) {
        if (c.unresolved) unresolved.push(c.text);
        else ops.push(c);
      }
      continue;
    }
    if (/^(?:also\s+add|add|also\s+include|include|plus)\s+/i.test(sent)) {
      const target = stripTrailingModifiers(sent.replace(/^(?:also\s+add|add|also\s+include|include|plus)\s+/i, ''));
      const m = target.match(itemRe);
      if (m) {
        const parsed = parseUnitAndPhrase(m[1], m[2], m[3]);
        if (parsed) ops.push({ op: 'add', ...parsed });
        else unresolved.push(sent);
      } else {
        unresolved.push(sent);
      }
    }
  }
  return { ops, cancel: false, unresolved };
}

/**
 * Extracts `{ items: [{ quantity, phrase, unit? }], ops: [{ op: 'replace'|'remove', quantity?, phrase, unit? }], unresolved: [string] }` from requests like:
 *   - "How much for two Orbit Lamps?"
 *   - "Can I buy half a dozen Orbit Lamps?"
 *   - "How much for 2 Desk Fans and 1 Table Fan plus 1 Ceiling Fan?"
 *   - "How much for 2 Desk Fans and 1 Table Fan. Also include 1 Ceiling Fan."
 *   - "How much for 2 Desk Fans and 1 Table Fan. Actually make it 3 Desk Fans."
 *   - "Can I buy 2 packs of Orbit Lamps?" -> { quantity: 2, phrase: 'Orbit Lamps', unit: 'pack' }
 *
 * Completeness invariant:
 *   - Never truncates at the first sentence boundary when continuation/correction sentences follow.
 *   - Preserves list commas while stripping numeric thousands separators.
 *   - Rejects any segment that still contains an embedded standalone quantity+noun pair
 *     (e.g. joined by an unhandled connector word) into `unresolved` instead of
 *     silently dropping products or reassigning quantities!
 */
function extractPurchaseItems(text) {
  const s = stripThousandsCommasOnly(normalizeText(text));
  const isPurchaseAsk = /\b(?:can\s+i\s+(?:buy|order|purchase|get)|i\s+(?:want|need)\s+to\s+(?:buy|order)|how\s+much\s+(?:for|is|are)|(?:total\s+)?(?:price|cost)\s+(?:for|of)|total\s+(?:for|of)|buy|order|purchase)\b/i.test(s);
  if (!isPurchaseAsk) return { items: [], ops: [], unresolved: [] };

  const bodyMatch = s.match(/\b(?:buy|order|purchase|get|need|want|how\s+much\s+(?:for|is|are)|(?:total\s+)?(?:price|cost)\s+(?:for|of)|total\s+(?:for|of))\s+([\s\S]+)$/i);
  if (!bodyMatch) return { items: [], ops: [], unresolved: [] };

  const rawSentences = splitPurchaseSentences(bodyMatch[1]);
  if (!rawSentences.length) return { items: [], ops: [], unresolved: [] };

  const segments = [];
  const ops = [];
  const unresolved = [];
  const itemRe = new RegExp(`^(${QTY_TOKEN_SRC})\\s+${UNIT_QUALIFIER_SRC}?(?:the\\s+|a\\s+|an\\s+)?([a-z0-9][a-z0-9\\s_-]{1,50}?)$`, 'i');

  const parseUnitAndPhrase = (rawQty, rawUnit, rawPhrase) => {
    const qty = parseQuantityToken(rawQty);
    if (qty === null || qty < 0) return null;
    const unitKey = rawUnit ? rawUnit.toLowerCase() : null;
    const mappedPackUnit = unitKey && PACK_UNIT_MAP[unitKey] ? PACK_UNIT_MAP[unitKey] : null;
    const phrase = String(rawPhrase || '').replace(/\s+instead$/i, '').trim();
    if (!phrase || /^(?:unit|units|piece|pieces|pcs|pc|pack|packs|box|boxes|case|cases|carton|cartons|bundle|bundles|crate|crates|set|sets|bag|bags|item|items|more|less|it|that|them|those)$/i.test(phrase)) {
      return null;
    }
    if (EMBEDDED_QTY_PRODUCT_RE.test(phrase)) return null;
    const out = { quantity: qty, phrase };
    if (mappedPackUnit) out.unit = mappedPackUnit;
    return out;
  };

  // Sentence 0: base purchase items
  const firstParts = rawSentences[0]
    .split(PURCHASE_BODY_SPLIT_RE)
    .map(x => stripTrailingModifiers(x.replace(/^[.!;,\s]+|[.!;,\s]+$/g, '')))
    .filter(Boolean);
  for (let idx = 0; idx < firstParts.length; idx += 1) {
    const cleaned = idx > 0 ? firstParts[idx].replace(CONTINUATION_CLAUSE_RE, '').trim() : firstParts[idx];
    if (cleaned) segments.push(cleaned);
  }

  // Trailing sentences: additions, replacements, removals, or unresolved corrections
  for (let i = 1; i < rawSentences.length; i += 1) {
    const sent = rawSentences[i].trim();
    if (!isContinuationPurchaseSentence(sent)) continue;

    const corrList = parseCorrectionSentence(sent, itemRe, parseUnitAndPhrase);
    if (corrList) {
      for (const corr of corrList) {
        if (corr.unresolved) unresolved.push(corr.text);
        else ops.push(corr);
      }
      continue;
    }
    // Unrecognized correction-like sentence ("Actually ...", "I want ... instead ...", etc.) -> fail closed!
    if (CORRECTION_SENTENCE_RE.test(sent)) {
      unresolved.push(sent);
      continue;
    }
    // Continuation additions ("Also include 1 Ceiling Fan.")
    const addClause = sent.replace(CONTINUATION_CLAUSE_RE, '').trim();
    const parts = addClause
      .split(PURCHASE_BODY_SPLIT_RE)
      .map(x => stripTrailingModifiers(x.replace(/^[.!;,\s]+|[.!;,\s]+$/g, '')))
      .filter(Boolean);
    for (const part of parts) {
      const cleaned = part.replace(CONTINUATION_CLAUSE_RE, '').trim();
      if (cleaned) segments.push(cleaned);
    }
  }

  const items = [];
  for (const seg of segments) {
    const m = seg.match(itemRe);
    if (!m) {
      if (segments.length > 1 || ops.length > 0 || STANDALONE_QTY_RE.test(seg)) unresolved.push(seg);
      continue;
    }
    const parsed = parseUnitAndPhrase(m[1], m[2], m[3]);
    if (!parsed) {
      unresolved.push(seg);
      continue;
    }
    items.push(parsed);
  }
  if (!items.length && !ops.length) return { items: [], ops: [], unresolved: [] };
  return { items, ops, unresolved };
}

/**
 * Extracts typed non-price numeric attributes so stock quantities, ratings,
 * discounts, capacity, and delivery days are NEVER misread as prices!
 */
function extractTypedNumericAttributes(text) {
  const s = normalizeText(text).replace(/,/g, '');
  const out = {
    minStock: null,
    minStockInclusive: true,
    maxStock: null,
    maxStockInclusive: true,
    purchaseQuantity: null,
    purchaseItems: [],
    purchaseOps: [],
    purchaseUnresolved: [],
    minRating: null,
    minRatingInclusive: true,
    minDiscountPct: null,
    capacity: null,
    deliveryDays: null
  };

  // Stock quantity constraints (unified comparator table including "fewer than", "at or above/below", "N or more/fewer")
  const stockNoun = '(?:units?|items?|pcs|pieces?)';
  const stockState = '(?:left|remaining|in\\s+stock|available)';
  const stockMinMatch = s.match(new RegExp(`(?:(more\\s+than|over|greater\\s+than|above|>)|(at\\s+least|at\\s+or\\s+above|at\\s+or\\s+over|more\\s+than\\s+or\\s+equal\\s+to|greater\\s+than\\s+or\\s+equal\\s+to|no\\s+less\\s+than|not\\s+less\\s+than|min(?:imum)?|>=))\\s*(\\d+)\\s*(?:${stockNoun}(?:\\s+${stockState})?|${stockState})\\b|\\b(\\d+)\\+\\s*(?:${stockNoun}\\s*)?${stockState}\\b|\\b(\\d+)\\s+or\\s+(?:more|higher|above|over)\\s+${stockNoun}(?:\\s+${stockState})?\\b`, 'i'));
  if (stockMinMatch) {
    const val = Number(stockMinMatch[3] || stockMinMatch[4] || stockMinMatch[5]);
    if (Number.isFinite(val)) {
      out.minStock = val;
      out.minStockInclusive = !stockMinMatch[1];
    }
  }
  const stockMaxMatch = s.match(new RegExp(`(?:(fewer\\s+than|less\\s+than|under|below|<)|(at\\s+most|at\\s+or\\s+below|at\\s+or\\s+under|less\\s+than\\s+or\\s+equal\\s+to|no\\s+more\\s+than|not\\s+more\\s+than|max(?:imum)?|up\\s+to|<=))\\s*(\\d+)\\s*(?:${stockNoun}(?:\\s+${stockState})?|${stockState})\\b|\\b(\\d+)\\s+or\\s+(?:fewer|less|lower|below|under)\\s+${stockNoun}(?:\\s+${stockState})?\\b`, 'i'));
  if (stockMaxMatch) {
    const val = Number(stockMaxMatch[3] || stockMaxMatch[4]);
    if (Number.isFinite(val)) {
      out.maxStock = val;
      out.maxStockInclusive = !stockMaxMatch[1];
    }
  }

  // Purchase quantity & multi-product purchase items (pass ORIGINAL normalized text to preserve list commas!)
  const parsedPurchase = extractPurchaseItems(text);
  out.purchaseItems = parsedPurchase.items;
  out.purchaseOps = Array.isArray(parsedPurchase.ops) ? parsedPurchase.ops : [];
  out.purchaseUnresolved = parsedPurchase.unresolved;
  if (parsedPurchase.items.length >= 1) {
    out.purchaseQuantity = parsedPurchase.items[0].quantity;
  }

  // Ratings: "above 4 stars", "at least 4.5 stars", "4+ stars", "rating above 4"
  const ratingMatch = s.match(/\b(?:(above|over|more\s+than|greater\s+than)|(at\s+least|min(?:imum)?))?\s*(\d(?:\.\d)?)\s*\+?\s*(?:stars?|rating|\/5)\b|\brating\s*(above|over|>=?|>)\s*(\d(?:\.\d)?)\b/i);
  if (ratingMatch) {
    const val = Number(ratingMatch[3] || ratingMatch[5]);
    if (Number.isFinite(val) && val <= 5) {
      out.minRating = val;
      out.minRatingInclusive = !ratingMatch[1] && ratingMatch[4] !== '>';
    }
  }

  // Discounts: "20% discount", "at least 20% off"
  const discMatch = s.match(/\b(\d{1,2})\s*%\s*(?:off|discount)\b/i);
  if (discMatch) out.minDiscountPct = Number(discMatch[1]);

  // Capacity: "for 5 people", "seats 4", "table for 6"
  const capMatch = s.match(/\b(?:for|seats?)\s+(\d{1,3})\s*(?:people|persons?|guests?|adults?|seats?)\b/i);
  if (capMatch) out.capacity = Number(capMatch[1]);

  // Delivery days: "within 3 days"
  const delMatch = s.match(/\b(?:within|in)\s+(\d{1,2})\s*(?:business\s+)?days?\b/i);
  if (delMatch) out.deliveryDays = Number(delMatch[1]);

  return out;
}

/**
 * Parses disjoint logical price OR expressions like:
 *   "Show lamps under 500 or above 950"
 * into a structured AST `{ operator: 'OR', conditions: [...] }`.
 */
function extractDisjointPriceExpr(text) {
  const s = normalizeText(text).replace(/,/g, '');
  const curInfo = detectCurrencyInfo(s);
  const branchRe = '(?:between\\s*(?:₹|rs\\.?|\\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\\s*\\d+(?:\\.\\d+)?\\s*k?\\s*(?:and|to|-|–)\\s*(?:₹|rs\\.?|\\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\\s*\\d+(?:\\.\\d+)?\\s*k?|(?:under|below|less\\s+than|at\\s+most|up\\s+to|<=|<|above|over|more\\s+than|at\\s+least|greater\\s+than|>=|>)\\s*(?:₹|rs\\.?|\\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\\s*\\d+(?:\\.\\d+)?\\s*k?)';
  const orMatch = s.match(new RegExp(`\\b(${branchRe})\\s+or\\s+(${branchRe})\\b`, 'i'));
  if (!orMatch) return null;

  const parseClause = clause => {
    const bm = clause.match(/^between\s*(?:₹|rs\.?|\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\s*(\d+(?:\.\d+)?)\s*(k)?\s*(?:and|to|-|–)\s*(?:₹|rs\.?|\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\s*(\d+(?:\.\d+)?)\s*(k)?$/i);
    if (bm) {
      const a = normalizeNumberToken(bm[1], bm[2]);
      const b = normalizeNumberToken(bm[3], bm[4]);
      if (a === null || b === null) return null;
      const curTag = curInfo.explicit ? { currency: curInfo.currency } : {};
      return {
        operator: 'AND',
        conditions: [
          { field: 'price', operator: '>=', value: Math.min(a, b), ...curTag },
          { field: 'price', operator: '<=', value: Math.max(a, b), ...curTag }
        ]
      };
    }
    const m = clause.match(/^(under|below|less\s+than|at\s+most|up\s+to|<=|<|above|over|more\s+than|at\s+least|greater\s+than|>=|>)\s*(?:₹|rs\.?|\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\s*(\d+(?:\.\d+)?)\s*(k)?$/i);
    if (!m) return null;
    const kw = m[1].toLowerCase();
    const val = normalizeNumberToken(m[2], m[3]);
    if (val === null) return null;
    let op = '<';
    if (kw === '<=' || /at\s+most|up\s+to/.test(kw)) op = '<=';
    else if (kw === '<' || /under|below|less\s+than/.test(kw)) op = '<';
    else if (kw === '>=' || /at\s+least/.test(kw)) op = '>=';
    else op = '>';
    return { field: 'price', operator: op, value: val, ...(curInfo.explicit ? { currency: curInfo.currency } : {}) };
  };

  const left = parseClause(orMatch[1]);
  const right = parseClause(orMatch[2]);
  if (!left || !right) return null;
  return { operator: 'OR', conditions: [left, right] };
}

function extractPriceBounds(text) {
  const s = splitCurrencyAmounts(normalizeText(text)).replace(/,/g, '');
  let minPrice = null;
  let maxPrice = null;
  let maxPriceInclusive = true;
  let minPriceInclusive = true;
  const curInfo = detectCurrencyInfo(s);
  const currency = curInfo.currency;
  const currencyExplicit = curInfo.explicit;

  // Check logical OR disjoint price expression FIRST ("under 500 or above 950")
  const filterExpr = extractDisjointPriceExpr(s);
  if (filterExpr) {
    return { minPrice: null, maxPrice: null, minPriceInclusive, maxPriceInclusive, currency, currencyExplicit, filterExpr };
  }

  // Between X and Y (supports 1.5k / 2k, guards reversed bounds)
  const between = s.match(/\bbetween\s*(?:₹|rs\.?|\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\s*(\d+(?:\.\d+)?)\s*(k)?\s*(?:and|to|-|–)\s*(?:₹|rs\.?|\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\s*(\d+(?:\.\d+)?)\s*(k)?\b/i);
  if (between) {
    const a = normalizeNumberToken(between[1], between[2]);
    const b = normalizeNumberToken(between[3], between[4]);
    if (a !== null && b !== null) {
      minPrice = Math.min(a, b);
      maxPrice = Math.max(a, b);
    }
    return { minPrice, maxPrice, minPriceInclusive, maxPriceInclusive, currency, currencyExplicit, filterExpr: null };
  }

  // Range "1500-3000", "1.5k to 3k", or "$20 to $50" (small currency-prefixed USD/EUR/GBP ranges!)
  const range = s.match(/((?:₹|rs\.?|\$|€|£|usd|eur|gbp|inr|cad|aud|aed)\s*)?(\d+(?:\.\d+)?)\s*(k)?\s*(?:to|se|-|–)\s*((?:₹|rs\.?|\$|€|£|usd|eur|gbp|inr|cad|aud|aed)\s*)?(\d+(?:\.\d+)?)\s*(k)?(?:\s*(?:ke\s+beech|tak|range))?\b/i);
  if (range && !/\b(?:202\d|10:|11:|12:)/.test(range[0])) {
    const hasCurrencyPrefix = Boolean(range[1] || range[4]);
    const a = normalizeNumberToken(range[2], range[3]);
    const b = normalizeNumberToken(range[5], range[6]);
    if (a !== null && b !== null && a < b && (hasCurrencyPrefix || range[3] || range[6] || b >= 100)) {
      minPrice = a;
      maxPrice = b;
      return { minPrice, maxPrice, minPriceInclusive, maxPriceInclusive, currency, currencyExplicit, filterExpr: null };
    }
  }

  // Symbolic comparators: <= 600, < 600, >= 600, > 600
  const symMax = s.match(/(<=|<)\s*(?:₹|rs\.?|\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\s*(\d+(?:\.\d+)?)\s*(k)?\b(?!\s*(?:units?|items?|pcs|pieces?|left|stars?|people|guests?|persons?|seats?|gb|tb|mb|days?|hours?)\b)/i);
  if (symMax) {
    maxPrice = normalizeNumberToken(symMax[2], symMax[3]);
    maxPriceInclusive = symMax[1] === '<=';
  }
  const symMin = s.match(/(>=|>)\s*(?:₹|rs\.?|\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\s*(\d+(?:\.\d+)?)\s*(k)?\b(?!\s*(?:units?|items?|pcs|pieces?|left|stars?|people|guests?|persons?|seats?|gb|tb|mb|days?|hours?)\b)/i);
  if (symMin) {
    minPrice = normalizeNumberToken(symMin[2], symMin[3]);
    minPriceInclusive = symMin[1] === '>=';
  }

  const NON_PRICE_UNIT_RE = '(?!\\s*(?:gb|tb|mb|mah|hrs?|hours?|days?|nights?|years?|months?|cm|mm|inch(?:es)?|kg|ml|hz|fps|%|percent|units?|items?|pcs|pieces?|left|remaining|in\\s+stock|stars?|rating|people|guests?|persons?|seats?)\\b)';
  const collected = [];
  const pushPrice = (op, val, inc = true) => {
    if (val === null || val === undefined || !Number.isFinite(val)) return;
    collected.push({ field: 'price', op, value: val, currency: currencyExplicit ? currency : null, minInclusive: inc, maxInclusive: inc });
  };
  let pm;

  // Negated & inclusive upper bounds ("at or below 199", "no more than 600") — collect ALL!
  const incMaxRe = new RegExp(`(?:at\\s+or\\s+below|at\\s+or\\s+under|less\\s+than\\s+or\\s+equal\\s+to|equal\\s+to\\s+or\\s+less\\s+than|no\\s+more\\s+than|not\\s+more\\s+than|not\\s+over|not\\s+above|no\\s+higher\\s+than|doesn'?t\\s+exceed|cannot\\s+exceed)\\s*(?:₹|rs\\.?|\\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\\s*(\\d+(?:\\.\\d+)?)\\s*(k)?\\b${NON_PRICE_UNIT_RE}`, 'gi');
  while ((pm = incMaxRe.exec(s)) !== null) pushPrice('<=', normalizeNumberToken(pm[1], pm[2]), true);

  // Suffix upper bound: "for ₹600 or less"
  const suffixMaxRe = new RegExp(`(?:₹|rs\\.?|\\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\\s*(\\d+(?:\\.\\d+)?)\\s*(k)?\\s+or\\s+(?:less|lower|below|cheaper|under)\\b`, 'gi');
  while ((pm = suffixMaxRe.exec(s)) !== null) pushPrice('<=', normalizeNumberToken(pm[1], pm[2]), true);

  // Strictly below / under / less than / cheaper than -> exclusive (<) — collect ALL!
  const strictUnderRe = new RegExp(`(?<!\\bnot\\s+)(?<!\\bno\\s+)(?<!\\bor\\s+)(?:under|below|less\\s+than|cheaper\\s+than|se\\s+kam)\\s*(?:₹|rs\\.?|\\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\\s*(\\d+(?:\\.\\d+)?)\\s*(k)?\\b${NON_PRICE_UNIT_RE}`, 'gi');
  while ((pm = strictUnderRe.exec(s)) !== null) pushPrice('<', normalizeNumberToken(pm[1], pm[2]), false);

  // Inclusive up to / at most / max / within / budget of -> inclusive (<=) — collect ALL!
  const incUnderRe = new RegExp(`(?:max(?:imum)?|upto|up\\s+to|at\\s+most|within|budget\\s+(?:of|is))\\s*(?:₹|rs\\.?|\\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\\s*(\\d+(?:\\.\\d+)?)\\s*(k)?\\b${NON_PRICE_UNIT_RE}`, 'gi');
  while ((pm = incUnderRe.exec(s)) !== null) pushPrice('<=', normalizeNumberToken(pm[1], pm[2]), true);

  // Hindi/Hinglish: "3000 ke andar", "2k ke niche", "3000 tak"
  const hindiUnder = s.match(/(?:₹|rs\.?|\$|€|£|inr|usd|eur|gbp|cad|aud|aed)?\s*(\d+(?:\.\d+)?)\s*(k)?\s*(?:ke\s+andar|ke\s+neeche|ke\s+niche|se\s+kam|tak|के\s*अंदर|से\s*कम)\b/i);
  if (hindiUnder) {
    const inc = !/se\s+kam|से\s*कम/i.test(hindiUnder[0]);
    pushPrice(inc ? '<=' : '<', normalizeNumberToken(hindiUnder[1], hindiUnder[2]), inc);
  }

  // Inclusive & negated lower bounds ("at or above 500", "no less than 500") — collect ALL!
  const incMinRe = new RegExp(`(?:at\\s+or\\s+above|at\\s+or\\s+over|more\\s+than\\s+or\\s+equal\\s+to|greater\\s+than\\s+or\\s+equal\\s+to|equal\\s+to\\s+or\\s+(?:more|greater)\\s+than|no\\s+less\\s+than|not\\s+less\\s+than|not\\s+under|not\\s+below)\\s*(?:₹|rs\\.?|\\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\\s*(\\d+(?:\\.\\d+)?)\\s*(k)?\\b${NON_PRICE_UNIT_RE}`, 'gi');
  while ((pm = incMinRe.exec(s)) !== null) pushPrice('>=', normalizeNumberToken(pm[1], pm[2]), true);

  // Suffix lower bound: "500 or more"
  const suffixMinRe = new RegExp(`(?:₹|rs\\.?|\\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\\s*(\\d+(?:\\.\\d+)?)\\s*(k)?\\s+or\\s+(?:more|higher|above|over)\\b`, 'gi');
  while ((pm = suffixMinRe.exec(s)) !== null) pushPrice('>=', normalizeNumberToken(pm[1], pm[2]), true);

  // Strictly above / over / more than / greater than -> exclusive (>) — collect ALL!
  const aboveRe = new RegExp(`(?<!\\bno\\s+)(?<!\\bnot\\s+)(?<!\\bor\\s+)(?:above|over|more\\s+than|at\\s+least|min(?:imum)?|starting\\s+from|greater\\s+than|se\\s+zyada|se\\s+upar)\\s*(?:₹|rs\\.?|\\$|€|£|usd|eur|gbp|inr|cad|aud|aed)?\\s*(\\d+(?:\\.\\d+)?)\\s*(k)?\\b${NON_PRICE_UNIT_RE}`, 'gi');
  while ((pm = aboveRe.exec(s)) !== null) {
    const inc = /(?:at\s+least|min(?:imum)?|starting\s+from)/i.test(pm[0]);
    pushPrice(inc ? '>=' : '>', normalizeNumberToken(pm[1], pm[2]), inc);
  }

  // Canonical intersection: strongest lower/upper bounds win, exclusive dominates inclusive!
  if (collected.length > 0) {
    const symConstraints = [];
    if (minPrice !== null) symConstraints.push({ field: 'price', op: minPriceInclusive ? '>=' : '>', value: minPrice, minInclusive: minPriceInclusive });
    if (maxPrice !== null) symConstraints.push({ field: 'price', op: maxPriceInclusive ? '<=' : '<', value: maxPrice, maxInclusive: maxPriceInclusive });
    const intersected = intersectConstraintsByField([...symConstraints, ...collected]).byField.price;
    if (intersected) {
      minPrice = intersected.min;
      minPriceInclusive = intersected.minInclusive;
      maxPrice = intersected.max;
      maxPriceInclusive = intersected.maxInclusive;
    }
  }

  return { minPrice, maxPrice, minPriceInclusive, maxPriceInclusive, currency, currencyExplicit, filterExpr: null };
}

function extractDietary(text) {
  const s = normalizeText(text).toLowerCase();
  if (/\bvegan\b/.test(s)) return 'vegan';
  if (/\bgluten[- ]?free\b/.test(s)) return 'gluten-free';
  if (/\bnon[- ]?veg\b/.test(s)) return 'non-veg';
  if (/\b(veg|vegetarian|shakahari|शाकाहारी)\b/.test(s)) return 'veg';
  return null;
}

function extractCategory(text) {
  const cleaned = normalizeText(text).replace(/\b(?:exclude|excluding|without|except|no|bina)\s+[a-z]+/gi, ' ');
  for (const [cat, re] of CATEGORY_PATTERNS) {
    if (re.test(cleaned)) return cat;
  }
  return null;
}

function extractExcludeCategories(text) {
  const out = [];
  const norm = normalizeText(text);
  const fullExcluded = extractExcludedEntities(norm).excludeNames;
  const regex = /\b(?:exclude|excluding|without|except|no|bina)\s+([a-z]+)/gi;
  let m;
  while ((m = regex.exec(norm)) !== null) {
    const word = m[1].toLowerCase();
    // Never treat comparator idioms ("no more than", "no less than", "no higher than") as excluded categories!
    if (['credit', 'card', 'delivery', 'extra', 'hidden', 'charge', 'charges', 'sugar', 'problem', 'worries', 'issue', 'more', 'less', 'higher', 'lower', 'over', 'under', 'above', 'below', 'the', 'a', 'an'].includes(word)) {
      continue;
    }
    // Never treat the first word of a multi-word product name ("excluding Orbit Lamp") as an excluded category!
    if (fullExcluded.some(en => en.trim().includes(' ') && en.toLowerCase().startsWith(word + ' '))) {
      continue;
    }
    const mapped = KNOWN_CATEGORY_ALIASES[word];
    if (mapped && !out.includes(mapped)) {
      out.push(mapped);
    }
  }
  return out;
}

function extractExcludeKeywords(text) {
  const out = [];
  const regex = /\b(?:exclude|excluding|without|except|bina)\s+([a-z]+)/gi;
  let m;
  while ((m = regex.exec(normalizeText(text))) !== null) {
    const word = m[1].toLowerCase();
    if (!KNOWN_CATEGORY_ALIASES[word] && !['credit', 'card', 'delivery', 'extra', 'hidden', 'charge', 'charges', 'the'].includes(word)) {
      out.push(word);
    }
  }
  return out;
}

/**
 * Extracts full excluded entity phrases (e.g. "excluding Orbit Lamp and Nova Lamp",
 * "except the Classic Tote") so exclusion intent overrides exact-name matching.
 */
function extractExcludedEntities(text) {
  const s = normalizeText(text);
  const out = [];
  const spans = [];
  const clauseRe = /\b(?:exclude|excluding|except|without|not\s+including|other\s+than|apart\s+from|but\s+not|minus)\s+([^?.!;]+?)(?=\s+(?:under|below|above|over|no\s+more|cheaper|for|with|in\s+stock|out\s+of\s+stock|available|sorted?|and\s+(?:under|below|above|over|cheaper|sorted?|in\s+stock))\b|[?.!;]|$)/gi;
  let m;
  while ((m = clauseRe.exec(s)) !== null) {
    spans.push([m.index, m.index + m[0].length]);
    const parts = m[1].split(/\s*,\s*|\s+\band\b\s+/i);
    for (const part of parts) {
      const clean = part.trim().replace(/^(?:the|a|an)\s+/i, '').trim();
      if (!clean || clean.length < 2) continue;
      // Skip pure category names handled by excludeCategory
      if (KNOWN_CATEGORY_ALIASES[clean.toLowerCase()]) continue;
      if (!out.some(x => x.toLowerCase() === clean.toLowerCase())) {
        out.push(clean);
      }
    }
  }
  return { excludeNames: out, excludeSpans: spans };
}

function extractColor(text) {
  const low = normalizeText(text).toLowerCase();
  for (const [alias, canonical] of Object.entries(COLOR_ALIASES)) {
    if (new RegExp(`(?:^|\\s)${alias}(?:$|\\s|[?.!,])`, 'i').test(low)) return canonical;
  }
  for (const color of KNOWN_COLORS) {
    if (new RegExp(`\\b${color}\\b`, 'i').test(low)) return color === 'gray' ? 'grey' : color;
  }
  return null;
}

const SIZE_WORD_MAP = {
  'extra small': 'XS',
  'extra large': 'XL',
  small: 'S',
  medium: 'M',
  large: 'L'
};

function extractSize(text) {
  const s = String(text || '');
  const explicit = s.match(/\bsize\s+(extra\s+small|extra\s+large|small|medium|large|xxs|xs|xxl|xl|s|m|l|\d{1,2}(?:\.5)?)\b/i);
  if (explicit) {
    const raw = explicit[1].toLowerCase().replace(/\s+/g, ' ');
    return SIZE_WORD_MAP[raw] || raw.toUpperCase();
  }
  const beforeSize = s.match(/\b(extra\s+small|extra\s+large|small|medium|large|xxs|xs|xxl|xl)\s+size\b/i);
  if (beforeSize) {
    const raw = beforeSize[1].toLowerCase().replace(/\s+/g, ' ');
    return SIZE_WORD_MAP[raw] || raw.toUpperCase();
  }
  const inSize = s.match(/\bin\s+(extra\s+small|extra\s+large|small|medium|large|xxs|xs|xxl|xl)\b/i);
  if (inSize) {
    const raw = inSize[1].toLowerCase().replace(/\s+/g, ' ');
    return SIZE_WORD_MAP[raw] || raw.toUpperCase();
  }
  const tok = s.match(/\b(XXS|XS|XXL|XL)\b/);
  if (tok) return tok[1].toUpperCase();
  return null;
}

function extractSku(text) {
  const s = String(text || '');
  const hyphen = s.match(/\b([A-Z]{2,4}-[A-Z0-9]{2,6}(?:-\d{2,4})?)\b/);
  if (hyphen && !/^ORD-/i.test(hyphen[1])) return hyphen[1].toUpperCase();
  const explicit = s.match(/\bsku\s+#?\s*([A-Z0-9][A-Z0-9_-]{1,16})\b/i);
  if (explicit && !/^ORD-/i.test(explicit[1])) return explicit[1].toUpperCase();
  return null;
}

function extractOrderId(text) {
  const m = String(text || '').match(/\b(ORD[-_#]?\d{1,20})\b/i);
  if (m) return m[1].replace('#', '').toUpperCase();
  const numbered = String(text || '').match(/\b(?:order\s*(?:number|id|no\.?|#)\s*#?\s*|my\s+order\s+|track\s+order\s+)(\d{1,20})\b/i);
  return numbered ? numbered[1] : null;
}

function extractDateHint(text) {
  const s = String(text || '');
  const iso = s.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];
  if (/\b(tomorrow|kal|कल)\b/i.test(s)) return 'tomorrow';
  if (/\b(today|aaj|आज)\b/i.test(s)) return 'today';
  const day = s.match(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|somwar|mangalwar|budhwar|guruwar|shukrawar|shaniwar|raviwar)\b/i);
  if (!day) return null;
  const map = { somwar: 'monday', mangalwar: 'tuesday', budhwar: 'wednesday', guruwar: 'thursday', shukrawar: 'friday', shaniwar: 'saturday', raviwar: 'sunday' };
  const k = day[1].toLowerCase();
  return map[k] || k;
}

function extractSortAndLimit(text) {
  const s = normalizeText(text).toLowerCase();
  // Check EXPLICIT multi-item sort directions FIRST (so "sorted by price highest first" -> price_desc!)
  if (/\b(?:sort(?:ed)?|order(?:ed)?)\s+by\s+price\s*(?:desc|descending|high\s+to\s+low|highest\s+first|most\s+expensive\s+first|high|expensive)\b|\b(?:high\s+to\s+low|highest\s+(?:price\s+)?first|most\s+expensive\s+first|expensive\s+to\s+cheap|priciest\s+first|price\s+desc(?:ending)?)\b/i.test(s)) {
    return { sortBy: 'price_desc', single: false, superlative: null };
  }
  if (/\b(?:sort(?:ed)?|order(?:ed)?)\s+by\s+price\s*(?:asc|ascending|low\s+to\s+high|lowest\s+first|cheapest\s+first|low|cheap)\b|\b(?:low\s+to\s+high|lowest\s+(?:price\s+)?first|cheapest\s+first|cheap\s+to\s+expensive|price\s+asc(?:ending)?)\b/i.test(s)) {
    return { sortBy: 'price_asc', single: false, superlative: null };
  }
  if (/\b(?:sort(?:ed)?|order(?:ed)?)\s+by\s+price\b/i.test(s)) {
    return { sortBy: 'price_asc', single: false, superlative: null };
  }
  if (/\b(cheapest|lowest\s+price|least\s+expensive|most\s+affordable|sabse\s+sast[aei]|sasta\s+wala|सबसे\s*सस्त[ाेी])\b/.test(s)) {
    return { sortBy: 'price_asc', single: true, superlative: 'cheapest' };
  }
  if (/\b(most\s+expensive|priciest|highest\s+price|costliest|sabse\s+meheng[aei]|sabse\s+mahang[aei]|सबसे\s*महंग[ाेी])\b/.test(s)) {
    return { sortBy: 'price_desc', single: true, superlative: 'most expensive' };
  }
  if (/\b(highest\s+rated|best\s+rated|top\s+rated)\b/.test(s)) {
    return { sortBy: 'rating_desc', single: true, superlative: 'highest rated' };
  }
  return { sortBy: null, single: false, superlative: null };
}

function extractBrand(text) {
  const low = normalizeText(text).toLowerCase();
  for (const b of KNOWN_BRANDS) {
    if (new RegExp(`\\b${b}\\b`, 'i').test(low)) return b;
  }
  return null;
}

function extractMinRamGb(text) {
  const m = normalizeText(text).match(/(?:at\s+least|min|minimum)?\s*(\d{1,3})\s*gb\s*(?:ram|memory)\b/i);
  if (m) return Number(m[1]);
  const bare = normalizeText(text).match(/(?:at\s+least|min|minimum)\s*(\d{1,2})\s*gb(?!\s*(?:ssd|hdd|storage|rom|nvme))\b/i);
  return bare ? Number(bare[1]) : null;
}

function extractOrdinalRef(text) {
  const s = normalizeText(text).toLowerCase();
  if (/\b(?:the\s+)?cheaper\s+one\b/.test(s)) return 'cheaper';
  if (/\b(?:the\s+)?(?:first|1st)\s+one\b/.test(s)) return 0;
  if (/\b(?:the\s+)?(?:second|2nd)\s+one\b/.test(s)) return 1;
  if (/\b(?:the\s+)?(?:third|3rd)\s+one\b/.test(s)) return 2;
  return null;
}

/**
 * Unified typed numerical constraint extractor (v4.9).
 *
 * Extracts EXPLICIT field-scoped constraints (`stock`, `inventory`, `units`,
 * `qty`, `quantity`, `rating`, `discount`) in BOTH field-first AND operator-first
 * forms BEFORE generic price parsing runs, returning:
 *   { constraints: [...], maskedText, minStock, maxStock, minStockInclusive, maxStockInclusive,
 *     minRating, minRatingInclusive, minDiscountPct, zeroStockRequested }
 */
function extractTypedFieldConstraints(text) {
  const original = normalizeText(text);
  const chars = original.split('');
  const constraints = [];
  let minStock = null;
  let maxStock = null;
  let minStockInclusive = true;
  let maxStockInclusive = true;
  let minRating = null;
  let minRatingInclusive = true;
  let minDiscountPct = null;
  let zeroStockRequested = false;

  const maskRange = (start, end) => {
    for (let i = Math.max(0, start); i < Math.min(chars.length, end); i += 1) chars[i] = ' ';
  };
  const numVal = raw => {
    const n = Number(String(raw || '').replace(/,/g, ''));
    return Number.isFinite(n) ? n : null;
  };
  const stockFieldRe = '(?:(?<!\\b(?:total|sum|combined|average|avg|mean|minimum|min|maximum|max)\\s+)(?:stock(?:\\s+(?:level|count|quantity|qty))?|inventory(?:\\s+(?:level|count|quantity|qty))?|qty|quantity|units?(?:\\s+in\\s+stock)?))';
  const nonCurrencyAhead = '(?!\\s*(?:inr|usd|eur|gbp|aud|cad|aed|rs\\.?|₹|\\$|€|£)\\b)';

  // 1) Stock range (field-first): "stock between 1 and 4", "inventory between 100 and 300"
  const stockRangeFieldFirst = new RegExp(`\\b${stockFieldRe}\\s+(?:is\\s+)?between\\s+${nonCurrencyAhead}(\\d+(?:,\\d{3})*(?:\\.\\d+)?)\\s+(?:and|to|-|–)\\s+${nonCurrencyAhead}(\\d+(?:,\\d{3})*(?:\\.\\d+)?)\\b`, 'gi');
  let m;
  while ((m = stockRangeFieldFirst.exec(original)) !== null) {
    const a = numVal(m[1]);
    const b = numVal(m[2]);
    if (a !== null && b !== null) {
      minStock = Math.min(a, b);
      maxStock = Math.max(a, b);
      minStockInclusive = true;
      maxStockInclusive = true;
      constraints.push({
        field: 'stock', op: 'between', min: minStock, max: maxStock, value: null,
        unit: 'units', currency: null, minInclusive: true, maxInclusive: true,
        sourceSpan: [m.index, m.index + m[0].length], sourceText: m[0],
        confidence: 1.0, ambiguous: false
      });
      maskRange(m.index, m.index + m[0].length);
    }
  }

  // 2) Stock range (operator-first): "between 1 and 4 units in stock"
  const curMasked1 = chars.join('');
  const stockRangeOpFirst = /\bbetween\s+(\d+(?:,\d{3})*(?:\.\d+)?)\s+(?:and|to|-|–)\s+(\d+(?:,\d{3})*(?:\.\d+)?)\s+(?:units?|items?|pcs|pieces?)\s+(?:in\s+stock|left|remaining|available)\b/gi;
  while ((m = stockRangeOpFirst.exec(curMasked1)) !== null) {
    const a = numVal(m[1]);
    const b = numVal(m[2]);
    if (a !== null && b !== null) {
      minStock = Math.min(a, b);
      maxStock = Math.max(a, b);
      minStockInclusive = true;
      maxStockInclusive = true;
      constraints.push({
        field: 'stock', op: 'between', min: minStock, max: maxStock, value: null,
        unit: 'units', currency: null, minInclusive: true, maxInclusive: true,
        sourceSpan: [m.index, m.index + m[0].length], sourceText: m[0],
        confidence: 1.0, ambiguous: false
      });
      maskRange(m.index, m.index + m[0].length);
    }
  }

  // 3) Field-first stock equality & comparisons WITH coordinated field inheritance:
  //    "stock above 2 and below 4" -> stock > 2 AND stock < 4
  //    "stock at least 3 and at most 4" -> stock >= 3 AND stock <= 4
  //    "stock above 2 and price below 300" -> stock > 2 AND price < 300 (explicit override!)
  const opClauseSrc = '(?:(equal\\s+to|equals|==|=|exactly)|(greater\\s+than\\s+or\\s+equal\\s+to|more\\s+than\\s+or\\s+equal\\s+to|at\\s+or\\s+above|at\\s+or\\s+over|at\\s+least|no\\s+less\\s+than|>=)|(less\\s+than\\s+or\\s+equal\\s+to|at\\s+or\\s+below|at\\s+or\\s+under|at\\s+most|no\\s+more\\s+than|<=)|(greater\\s+than|more\\s+than|above|over|>)|(less\\s+than|fewer\\s+than|below|under|<))\\s*';
  const curMasked2 = chars.join('');
  const stockFieldComp = new RegExp(`\\b${stockFieldRe}\\s+(?:is\\s+|of\\s+)?${opClauseSrc}${nonCurrencyAhead}(\\d+(?:,\\d{3})*(?:\\.\\d+)?)\\b`, 'gi');
  const pushStockOp = (gm, startIdx, endIdx, rawText) => {
    const val = numVal(gm[6]);
    if (val === null) return;
    let op = '=';
    if (gm[1]) {
      op = '=';
      if (val === 0) zeroStockRequested = true;
    } else if (gm[2]) op = '>=';
    else if (gm[3]) op = '<=';
    else if (gm[4]) op = '>';
    else if (gm[5]) op = '<';
    constraints.push({
      field: 'stock', op, value: val, min: op.startsWith('>') || op === '=' ? val : null,
      max: op.startsWith('<') || op === '=' ? val : null,
      unit: 'units', currency: null,
      minInclusive: op === '>=' || op === '=', maxInclusive: op === '<=' || op === '=',
      sourceSpan: [startIdx, endIdx], sourceText: rawText,
      confidence: 1.0, ambiguous: false
    });
    maskRange(startIdx, endIdx);
  };
  while ((m = stockFieldComp.exec(curMasked2)) !== null) {
    pushStockOp(m, m.index, m.index + m[0].length, m[0]);
    let cursor = m.index + m[0].length;
    const tailRe = new RegExp(`^\\s+(?:and|&|,)\\s+(?:is\\s+)?${opClauseSrc}${nonCurrencyAhead}(\\d+(?:,\\d{3})*(?:\\.\\d+)?)\\b`, 'i');
    while (cursor < curMasked2.length) {
      const rest = curMasked2.slice(cursor);
      const tm = rest.match(tailRe);
      if (!tm) break;
      // A currency after the amount starts a price clause, not another stock bound.
      if (/^\s*(?:\b(?:inr|rs|rupees?|usd|dollars?|eur|euros?|gbp|pounds?|aud|cad|aed)\b|[$\u20ac\u00a3\u20b9])/i.test(rest.slice(tm[0].length))) break;
      const tStart = cursor;
      const tEnd = cursor + tm[0].length;
      pushStockOp(tm, tStart, tEnd, tm[0]);
      cursor = tEnd;
    }
  }

  // 4) Exact quantity forms:
  //    - "stock of 3", "stock is 3", "inventory of 0"
  //    - "exactly 3 units (in stock)", "exactly 0 units in stock"
  //    - "with 3 units in stock" / "having 3 units in stock"
  const curMasked3 = chars.join('');
  const stockEqBare = new RegExp(`\\b${stockFieldRe}\\s+(?:is\\s+|of\\s+)(\\d+(?:,\\d{3})*)\\b`, 'gi');
  while ((m = stockEqBare.exec(curMasked3)) !== null) {
    const val = numVal(m[1]);
    if (val === null) continue;
    if (val === 0) zeroStockRequested = true;
    constraints.push({
      field: 'stock', op: '=', value: val, min: val, max: val,
      unit: 'units', currency: null, minInclusive: true, maxInclusive: true,
      sourceSpan: [m.index, m.index + m[0].length], sourceText: m[0],
      confidence: 1.0, ambiguous: false
    });
    maskRange(m.index, m.index + m[0].length);
  }
  const curMasked3b = chars.join('');
  const exactUnitsRe = /\b(?:exactly\s+(\d+(?:,\d{3})*)\s+(?:units?|items?|pcs|pieces?)(?:\s+in\s+stock)?|(?:with|having)\s+(\d+(?:,\d{3})*)\s+(?:units?|items?|pcs|pieces?)\s+in\s+stock)\b/gi;
  while ((m = exactUnitsRe.exec(curMasked3b)) !== null) {
    const val = numVal(m[1] || m[2]);
    if (val === null) continue;
    if (val === 0) zeroStockRequested = true;
    constraints.push({
      field: 'stock', op: '=', value: val, min: val, max: val,
      unit: 'units', currency: null, minInclusive: true, maxInclusive: true,
      sourceSpan: [m.index, m.index + m[0].length], sourceText: m[0],
      confidence: 1.0, ambiguous: false
    });
    maskRange(m.index, m.index + m[0].length);
  }

  // 5) "no stock" / "zero stock" (explicit zero/unavailable stock state)
  const curMasked4 = chars.join('');
  const noStockRe = /\b(?:no|zero)\s+stock\b/gi;
  while ((m = noStockRe.exec(curMasked4)) !== null) {
    zeroStockRequested = true;
    constraints.push({
      field: 'stock', op: '<=', value: 0, min: null, max: 0,
      unit: 'units', currency: null, minInclusive: true, maxInclusive: true,
      sourceSpan: [m.index, m.index + m[0].length], sourceText: m[0],
      confidence: 1.0, ambiguous: false
    });
    maskRange(m.index, m.index + m[0].length);
  }

  // 6) Operator-first stock constraints ("at least 4 units in stock", "fewer than 5 units left", "4+ units in stock")
  const curMasked5 = chars.join('');
  const stockNoun = '(?:units?|items?|pcs|pieces?)';
  const stockState = '(?:left|remaining|in\\s+stock|available)';
  const opFirstMinRe = new RegExp(`(?:(more\\s+than|over|greater\\s+than|above|>)|(at\\s+least|at\\s+or\\s+above|at\\s+or\\s+over|more\\s+than\\s+or\\s+equal\\s+to|greater\\s+than\\s+or\\s+equal\\s+to|no\\s+less\\s+than|not\\s+less\\s+than|min(?:imum)?|>=))\\s*(\\d+(?:,\\d{3})*)\\s*(?:${stockNoun}(?:\\s+${stockState})?|${stockState})\\b|\\b(\\d+(?:,\\d{3})*)\\+\\s*(?:${stockNoun}\\s*)?${stockState}\\b|\\b(\\d+(?:,\\d{3})*)\\s+or\\s+(?:more|higher|above|over)\\s+${stockNoun}(?:\\s+${stockState})?\\b`, 'gi');
  while ((m = opFirstMinRe.exec(curMasked5)) !== null) {
    const val = numVal(m[3] || m[4] || m[5]);
    if (val === null) continue;
    const inclusive = !m[1];
    minStock = val; minStockInclusive = inclusive;
    constraints.push({
      field: 'stock', op: inclusive ? '>=' : '>', value: val, min: val, max: null,
      unit: 'units', currency: null, minInclusive: inclusive, maxInclusive: true,
      sourceSpan: [m.index, m.index + m[0].length], sourceText: m[0],
      confidence: 1.0, ambiguous: false
    });
    maskRange(m.index, m.index + m[0].length);
  }

  const curMasked6 = chars.join('');
  const opFirstMaxRe = new RegExp(`(?:(fewer\\s+than|less\\s+than|under|below|<)|(at\\s+most|at\\s+or\\s+below|at\\s+or\\s+under|less\\s+than\\s+or\\s+equal\\s+to|no\\s+more\\s+than|not\\s+more\\s+than|max(?:imum)?|up\\s+to|<=))\\s*(\\d+(?:,\\d{3})*)\\s*(?:${stockNoun}(?:\\s+${stockState})?|${stockState})\\b|\\b(\\d+(?:,\\d{3})*)\\s+or\\s+(?:fewer|less|lower|below|under)\\s+${stockNoun}(?:\\s+${stockState})?\\b`, 'gi');
  while ((m = opFirstMaxRe.exec(curMasked6)) !== null) {
    const val = numVal(m[3] || m[4]);
    if (val === null) continue;
    const inclusive = !m[1];
    maxStock = val; maxStockInclusive = inclusive;
    constraints.push({
      field: 'stock', op: inclusive ? '<=' : '<', value: val, min: null, max: val,
      unit: 'units', currency: null, minInclusive: true, maxInclusive: inclusive,
      sourceSpan: [m.index, m.index + m[0].length], sourceText: m[0],
      confidence: 1.0, ambiguous: false
    });
    maskRange(m.index, m.index + m[0].length);
  }

  // 7) Rating constraints ("above 4 stars", "rating >= 4.5")
  const curMasked7 = chars.join('');
  const ratingRe = /\b(?:(above|over|more\s+than|greater\s+than)|(at\s+least|min(?:imum)?))?\s*(\d(?:\.\d)?)\s*\+?\s*(?:stars?|rating|\/5)\b|\brating\s*(above|over|>=?|>)\s*(\d(?:\.\d)?)\b/gi;
  while ((m = ratingRe.exec(curMasked7)) !== null) {
    const val = Number(m[3] || m[5]);
    if (Number.isFinite(val) && val <= 5) {
      const inclusive = !m[1] && m[4] !== '>' && m[4] !== 'above' && m[4] !== 'over';
      minRating = val; minRatingInclusive = inclusive;
      constraints.push({
        field: 'rating', op: inclusive ? '>=' : '>', value: val, min: val, max: null,
        unit: 'stars', currency: null, minInclusive: inclusive, maxInclusive: true,
        sourceSpan: [m.index, m.index + m[0].length], sourceText: m[0],
        confidence: 1.0, ambiguous: false
      });
      maskRange(m.index, m.index + m[0].length);
    }
  }

  // 8) Discount constraints ("20% discount", "at least 20% off")
  const curMasked8 = chars.join('');
  const discRe = /\b(\d{1,2})\s*%\s*(?:off|discount)\b/gi;
  while ((m = discRe.exec(curMasked8)) !== null) {
    const val = Number(m[1]);
    minDiscountPct = val;
    constraints.push({
      field: 'discount', op: '>=', value: val, min: val, max: null,
      unit: '%', currency: null, minInclusive: true, maxInclusive: true,
      sourceSpan: [m.index, m.index + m[0].length], sourceText: m[0],
      confidence: 1.0, ambiguous: false
    });
    maskRange(m.index, m.index + m[0].length);
  }

  // Intersect ALL collected stock constraints canonically (commutative, associative, idempotent!)
  const stockBound = intersectConstraintsByField(constraints.filter(c => c.field === 'stock')).byField.stock;
  if (stockBound) {
    minStock = stockBound.min;
    minStockInclusive = stockBound.minInclusive;
    maxStock = stockBound.max;
    maxStockInclusive = stockBound.maxInclusive;
    if (stockBound.exact === 0) zeroStockRequested = true;
  }

  return {
    constraints,
    maskedText: chars.join(''),
    minStock,
    maxStock,
    minStockInclusive,
    maxStockInclusive,
    minRating,
    minRatingInclusive,
    minDiscountPct,
    zeroStockRequested
  };
}

/**
 * Detects contradictory constraints BEFORE database execution so queries like
 * "Products under INR 300 and over INR 500" return a clear, friendly clarification
 * instead of silently running an impossible SQL predicate or mislabeling the range.
 */
function detectContradictoryConstraints(plan = {}) {
  const text = splitCurrencyAmounts(plan.normalized);
  // A single interval cannot represent a union. Never silently drop a branch.
  const stockBound = plan.minStock != null || plan.maxStock != null;
  if (stockBound && /\d(?:\s+(?:units?|items?|in|stock))*\s+or\s+(?:(?:stock|inventory|quantity|price)\s+)?(?:(?:above|below|over|under|(?:greater|less|fewer)\s+than|at\s+(?:least|most)|exactly|[<>]=?)\s*)?\d/i.test(text)) {
    return { contradictory: true, field: 'stock', message: 'I can check one stock range at a time. Which range should I check first?' };
  }
  // Keep display currency requests separate from amounts used as bounds.
  const currencies = new Set();
  for (const m of text.matchAll(/(?:\b(?:inr|rs|rupees?|usd|dollars?|eur|euros?|gbp|pounds?|cad|aud|aed)\b|[$\u20ac\u00a3\u20b9])/gi)) {
    if (/\d\s*$/.test(text.slice(0, m.index)) || /^\s*\.?\s*\d/.test(text.slice(m.index + m[0].length))) {
      currencies.add(detectCurrencyInfo(m[0]).currency);
    }
  }
  if (currencies.size > 1) {
    return { contradictory: true, field: 'price', message: 'Those prices use different currencies. Please give both limits in the same currency.' };
  }
  const cur = plan.currency || 'INR';
  if (plan.minPrice != null && plan.maxPrice != null) {
    if (plan.minPrice > plan.maxPrice) {
      return {
        contradictory: true,
        field: 'price',
        message: `Those price filters contradict each other: a product can't be ${plan.maxPriceInclusive === false ? 'under' : 'at or below'} **${plan.maxPrice}** and ${plan.minPriceInclusive === false ? 'over' : 'at or above'} **${plan.minPrice}** (${cur}) at the same time. Did you mean products under ${cur} ${plan.maxPrice} **or** over ${cur} ${plan.minPrice}, or priced between ${cur} ${plan.maxPrice} and ${cur} ${plan.minPrice}?`
      };
    }
    if (plan.minPrice === plan.maxPrice && (!plan.minPriceInclusive || !plan.maxPriceInclusive)) {
      return {
        contradictory: true,
        field: 'price',
        message: `Those price filters contradict each other: a product can't be strictly above and below **${cur} ${plan.minPrice}** at the same time.`
      };
    }
  }
  if (plan.minStock != null && plan.maxStock != null) {
    if (plan.minStock > plan.maxStock) {
      return {
        contradictory: true,
        field: 'stock',
        message: `Those stock filters contradict each other: a product can't have ${plan.maxStockInclusive === false ? 'fewer than' : 'at most'} **${plan.maxStock}** units and ${plan.minStockInclusive === false ? 'more than' : 'at least'} **${plan.minStock}** units at the same time.`
      };
    }
    if (plan.minStock === plan.maxStock && (!plan.minStockInclusive || !plan.maxStockInclusive)) {
      return {
        contradictory: true,
        field: 'stock',
        message: `Those stock filters contradict each other: stock can't be both strictly above and below **${plan.minStock}**.`
      };
    }
  }
  if (plan.availabilityStatus === 'in_stock' && plan.maxStock != null) {
    if (plan.maxStock < 0 || (plan.maxStock === 0 && plan.maxStockInclusive !== false) || (plan.maxStock <= 1 && plan.maxStockInclusive === false)) {
      return {
        contradictory: true,
        field: 'stock',
        message: 'Those availability filters contradict each other: a product can\'t be both **in stock** and have **0 units** available.'
      };
    }
  }
  if (plan.availabilityStatus === 'out_of_stock' && plan.minStock != null) {
    if (plan.minStock > 0 || (plan.minStock === 0 && plan.minStockInclusive === false)) {
      return {
        contradictory: true,
        field: 'stock',
        message: 'Those availability filters contradict each other: a product can\'t be both **out of stock** and have positive units in stock.'
      };
    }
  }
  return null;
}

function extractEntities(text) {
  const normalized = normalizeText(text);
  // Extract explicit field-scoped numeric constraints FIRST (stock, inventory, units, rating, discount)
  // and mask their spans so generic price parsing can NEVER hijack stock quantities!
  const fieldConstraints = extractTypedFieldConstraints(normalized);
  const price = extractPriceBounds(fieldConstraints.maskedText);
  const typed = extractTypedNumericAttributes(normalized);
  const sort = extractSortAndLimit(normalized);
  const asksBattery = /\b(best\s+battery|longest\s+battery|battery\s+life)\b/i.test(normalized);
  const negatedOutOfStock = /\b(?:not|never|no|without|exclude|excluding|except)\s+(?:the\s+)?(?:out\s+of\s+stock|sold\s+out|unavailable)\b/i.test(normalized);
  const asksComparative = /\b(?:is|are)\s+.+?\s+(?:more\s+expensive|pricier|costlier|cheaper|less\s+expensive)\s+than\s+.+/i.test(normalized)
    || /\bwhich\s+(?:is|costs)\s+(?:cheaper|less|more|pricier|more\s+expensive)[,:]?\s+.+\s+or\s+.+/i.test(normalized)
    || /\bprice\s+difference\s+between\s+.+\s+and\s+.+/i.test(normalized);

  // Merge unified price constraint entries for full structured representation
  const typedConstraints = [...fieldConstraints.constraints];
  if (price.minPrice != null && price.maxPrice != null) {
    typedConstraints.push({
      field: 'price', op: 'between', min: price.minPrice, max: price.maxPrice, value: null,
      unit: null, currency: price.currencyExplicit ? price.currency : null,
      minInclusive: price.minPriceInclusive, maxInclusive: price.maxPriceInclusive,
      sourceSpan: null, sourceText: '', confidence: 0.95, ambiguous: false
    });
  } else {
    if (price.minPrice != null) {
      typedConstraints.push({
        field: 'price', op: price.minPriceInclusive ? '>=' : '>', value: price.minPrice, min: price.minPrice, max: null,
        unit: null, currency: price.currencyExplicit ? price.currency : null,
        minInclusive: price.minPriceInclusive, maxInclusive: true,
        sourceSpan: null, sourceText: '', confidence: 0.95, ambiguous: false
      });
    }
    if (price.maxPrice != null) {
      typedConstraints.push({
        field: 'price', op: price.maxPriceInclusive ? '<=' : '<', value: price.maxPrice, min: null, max: price.maxPrice,
        unit: null, currency: price.currencyExplicit ? price.currency : null,
        minInclusive: true, maxInclusive: price.maxPriceInclusive,
        sourceSpan: null, sourceText: '', confidence: 0.95, ambiguous: false
      });
    }
  }

  return {
    normalized,
    ...price,
    ...typed,
    minStock: fieldConstraints.minStock != null ? fieldConstraints.minStock : typed.minStock,
    minStockInclusive: fieldConstraints.minStock != null ? fieldConstraints.minStockInclusive : typed.minStockInclusive,
    maxStock: fieldConstraints.maxStock != null ? fieldConstraints.maxStock : typed.maxStock,
    maxStockInclusive: fieldConstraints.maxStock != null ? fieldConstraints.maxStockInclusive : typed.maxStockInclusive,
    minRating: fieldConstraints.minRating != null ? fieldConstraints.minRating : typed.minRating,
    minRatingInclusive: fieldConstraints.minRating != null ? fieldConstraints.minRatingInclusive : typed.minRatingInclusive,
    minDiscountPct: fieldConstraints.minDiscountPct != null ? fieldConstraints.minDiscountPct : typed.minDiscountPct,
    zeroStockRequested: fieldConstraints.zeroStockRequested,
    typedConstraints,
    requestedCurrency: extractRequestedDisplayCurrency(normalized),
    dietary: extractDietary(normalized),
    category: extractCategory(normalized),
    brand: extractBrand(normalized),
    minRamGb: extractMinRamGb(normalized),
    ordinalRef: extractOrdinalRef(normalized),
    excludeCategory: extractExcludeCategories(normalized),
    excludeKeywords: extractExcludeKeywords(normalized),
    ...extractExcludedEntities(normalized),
    color: extractColor(normalized),
    size: extractSize(normalized),
    sku: extractSku(text),
    orderId: extractOrderId(text),
    date: extractDateHint(normalized),
    ...sort,
    sortBy: asksBattery ? 'battery_desc' : sort.sortBy,
    single: asksBattery ? true : sort.single,
    superlative: asksBattery ? 'longest battery life' : sort.superlative,
    asksBattery,
    asksComparative,
    asksRemainingStock: /\b(?:how\s+many\s+(?:are\s+|is\s+)?left|how\s+many\s+(?:units?\s+|items?\s+)?(?:are\s+)?(?:left|remaining|in\s+stock)|stock\s+left|quantity\s+left|units?\s+left|kitn[aei]\s+(?:bach[aei]|left)|kitna\s+stock\s+hai)\b/i.test(normalized),
    asksCount: /\b(how\s+many|count|number\s+of|kitn[aei]\s+(?:hai|hain|options?|items?|products?|jackets?|dishes?|slots?|lamps?|chairs?)|total\s+(?:available|in\s+stock|number\s+of))\b/i.test(normalized),
    asksCheaper: /\b(anything\s+cheaper|cheaper\s+option|lower\s+price|thoda\s+sasta|aur\s+sasta|sasta\s+dikhao|less\s+expensive)\b/i.test(normalized),
    asksInStockOnly: negatedOutOfStock
      || /\b(?:in\s+stock\s+only|only\s+in\s+stock|only\s+available|available\s+only|available\s+products?\s+only|available\s+now|currently\s+available|ready\s+to\s+ship|exclude\s+sold\s+out|sirf\s+available|cheapest\s+in\s+stock|most\s+expensive\s+in\s+stock|show\s+(?:me\s+)?(?:only\s+)?(?:in\s+stock|available))\b/i.test(normalized)
      || (/\b(?:in\s+stock|available)\s+(?:jackets?|coats?|tees?|trousers?|knits?|bags?|shoes?|items?|products?|lamps?|dishes?|books?|desks?|chairs?|monitors?|laptops?)\b/i.test(normalized) && !/^(?:is|are)\s+/i.test(normalized))
      || (/\b(?:show|find|list|get)\b.+\b(?:in\s+stock|available)\b/i.test(normalized) && !/\b(?:includ(?:e|ing)|even|also\s+show)\s+(?:the\s+)?(?:out\s+of\s+stock|sold\s+out|unavailable)\b/i.test(normalized)),
    asksOutOfStockOnly: fieldConstraints.zeroStockRequested
      || (!negatedOutOfStock
        && /\b(?:out\s+of\s+stock|sold\s+out|unavailable|zero\s+stock|no\s+stock|not\s+in\s+stock|not\s+available|stock\s+khatam)\b/i.test(normalized)
        && !/^(?:is|are)\s+/i.test(normalized)
        && !/\b(?:includ(?:e|ing)|even|also\s+show)\s+(?:the\s+)?(?:out\s+of\s+stock|sold\s+out|unavailable)\b/i.test(normalized)),
    asksPreorderOnly: /\bpre[- ]?order(?:able|s)?\b/i.test(normalized) && !/^(?:is|are)\s+/i.test(normalized),
    asksStock: /\b(in\s+stock|out\s+of\s+stock|sold\s+out|stock|inventory|available|availability|stock\s+mein|milega|mil\s+jayega|उपलब्ध)\b/i.test(normalized),
    asksPrice: /\b(how\s+much|price|cost|pricing|rate|kitn[aei]\s+ka|kya\s+price|daam|kimat|कीमत|कितने)\b/i.test(normalized),
    asksColor: /\b(colou?r|colou?rs|rang|shade|shades)\b/i.test(normalized) || Boolean(extractColor(normalized)),
    asksSize: /\b(sizes?|sizing|fit)\b/i.test(normalized) || Boolean(extractSize(normalized)),
    asksCompare: /\b(compare|comparison|difference\s+between|vs\.?|versus|tulna)\b/i.test(normalized),
    asksSameBudget: /\bsame\s+budget\b/i.test(normalized),
    asksReset: /\b(start\s+over|reset\s+filters|clear\s+filters)\b/i.test(normalized),
    isAmbiguousRef: /\b(this\s+one|that\s+one|these\s+ones|those\s+ones|\bit\b|\biska\b|\buska\b|\byeh\s+wala\b|\bvoh\s+wala\b)\b/i.test(normalized)
  };
}

module.exports = {
  normalizeText,
  detectCurrencyInfo,
  extractRequestedDisplayCurrency,
  parseQuantityToken,
  extractPurchaseItems,
  extractQuotationOps,
  extractTypedFieldConstraints,
  detectContradictoryConstraints,
  extractTypedNumericAttributes,
  extractDisjointPriceExpr,
  extractPriceBounds,
  extractDietary,
  extractCategory,
  extractExcludeCategories,
  extractExcludeKeywords,
  extractExcludedEntities,
  extractColor,
  extractSize,
  extractSku,
  extractOrderId,
  extractDateHint,
  extractSortAndLimit,
  extractEntities,
  extractBrand,
  extractMinRamGb,
  extractOrdinalRef,
  KNOWN_COLORS,
  KNOWN_SIZES,
  KNOWN_BRANDS
};
