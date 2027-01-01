'use strict';

/**
 * Deterministic entity extraction for English, Hindi (Devanagari), and Hinglish.
 * Handles informal prices ("2k", "1.5k", "3000 ke andar"), ranges, exclusions,
 * colours, sizes, dietary filters, dates, SKUs, order IDs, counts, and superlatives.
 */

const { KNOWN_CATEGORY_ALIASES } = require('../connectors/json-connector');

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
  ['drinks', /\b(drinks?|beverages?|coffees?|cold\s+brew|chai|tea)\b|चाय/i],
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

function extractPriceBounds(text) {
  const s = normalizeText(text).replace(/,/g, '');
  let minPrice = null;
  let maxPrice = null;
  let maxPriceInclusive = true;
  let minPriceInclusive = true;
  const currency = /\b(usd|dollar|\$)\b|\$/i.test(s) ? 'USD' : 'INR';

  // Between X and Y (supports 1.5k / 2k)
  const between = s.match(/\bbetween\s*(?:₹|rs\.?|\$|usd|inr)?\s*(\d+(?:\.\d+)?)\s*(k)?\s*(?:and|to|-|–)\s*(?:₹|rs\.?|\$|usd|inr)?\s*(\d+(?:\.\d+)?)\s*(k)?\b/i);
  if (between) {
    minPrice = normalizeNumberToken(between[1], between[2]);
    maxPrice = normalizeNumberToken(between[3], between[4]);
    return { minPrice, maxPrice, minPriceInclusive, maxPriceInclusive, currency };
  }

  // Range "1500-3000" or "1.5k to 3k"
  const range = s.match(/(?:₹|rs\.?|\$|inr)?\s*(\d+(?:\.\d+)?)\s*(k)?\s*(?:to|se|-|–)\s*(?:₹|rs\.?|\$|inr)?\s*(\d+(?:\.\d+)?)\s*(k)?(?:\s*(?:ke\s+beech|tak|range))?\b/i);
  if (range && !/\b(?:202\d|10:|11:|12:)/.test(range[0])) {
    const a = normalizeNumberToken(range[1], range[2]);
    const b = normalizeNumberToken(range[3], range[4]);
    if (a !== null && b !== null && a < b && (range[2] || range[4] || b >= 100)) {
      minPrice = a;
      maxPrice = b;
      return { minPrice, maxPrice, minPriceInclusive, maxPriceInclusive, currency };
    }
  }

  const NON_PRICE_UNIT_RE = '(?!\\s*(?:gb|tb|mb|mah|hrs?|hours?|days?|nights?|years?|months?|cm|mm|inch(?:es)?|kg|ml|hz|fps|%|percent)\\b)';

  // Strictly below / under / less than / cheaper than -> exclusive (<)
  const strictUnder = s.match(new RegExp(`(?:under|below|less\\s+than|cheaper\\s+than|se\\s+kam)\\s*(?:₹|rs\\.?|\\$|usd|inr)?\\s*(\\d+(?:\\.\\d+)?)\\s*(k)?\\b${NON_PRICE_UNIT_RE}`, 'i'));
  if (strictUnder) {
    maxPrice = normalizeNumberToken(strictUnder[1], strictUnder[2]);
    maxPriceInclusive = false;
  }

  // Inclusive up to / at most / max / within / budget of -> inclusive (<=)
  if (maxPrice === null) {
    const inclusiveUnder = s.match(new RegExp(`(?:max|upto|up\\s+to|at\\s+most|within|budget\\s+(?:of|is))\\s*(?:₹|rs\\.?|\\$|usd|inr)?\\s*(\\d+(?:\\.\\d+)?)\\s*(k)?\\b${NON_PRICE_UNIT_RE}`, 'i'));
    if (inclusiveUnder) {
      maxPrice = normalizeNumberToken(inclusiveUnder[1], inclusiveUnder[2]);
      maxPriceInclusive = true;
    }
  }

  // Hindi/Hinglish: "3000 ke andar", "2k ke niche", "3000 tak"
  if (maxPrice === null) {
    const hindiUnder = s.match(/(?:₹|rs\.?|\$|inr)?\s*(\d+(?:\.\d+)?)\s*(k)?\s*(?:ke\s+andar|ke\s+neeche|ke\s+niche|se\s+kam|tak|के\s*अंदर|से\s*कम)\b/i);
    if (hindiUnder) {
      maxPrice = normalizeNumberToken(hindiUnder[1], hindiUnder[2]);
      maxPriceInclusive = !/se\s+kam|से\s*कम/i.test(hindiUnder[0]);
    }
  }

  // Strictly above / over / more than / greater than -> exclusive (>)
  // Inclusive at least / min / minimum / starting from -> inclusive (>=)
  const above = s.match(new RegExp(`(?:above|over|more\\s+than|at\\s+least|min|minimum|starting\\s+from|greater\\s+than|se\\s+zyada|se\\s+upar)\\s*(?:₹|rs\\.?|\\$|usd|inr)?\\s*(\\d+(?:\\.\\d+)?)\\s*(k)?\\b${NON_PRICE_UNIT_RE}`, 'i'));
  if (above) {
    minPrice = normalizeNumberToken(above[1], above[2]);
    minPriceInclusive = /(?:at\s+least|min|minimum|starting\s+from)/i.test(above[0]);
  }

  return { minPrice, maxPrice, minPriceInclusive, maxPriceInclusive, currency };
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
  const regex = /\b(?:exclude|excluding|without|except|no|bina)\s+([a-z]+)/gi;
  let m;
  while ((m = regex.exec(normalizeText(text))) !== null) {
    const word = m[1].toLowerCase();
    const mapped = KNOWN_CATEGORY_ALIASES[word] || word;
    if (!['credit', 'card', 'delivery', 'extra', 'hidden', 'charge', 'charges', 'sugar', 'problem', 'worries', 'issue'].includes(word) && !out.includes(mapped)) {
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
    if (!KNOWN_CATEGORY_ALIASES[word] && !['credit', 'card', 'delivery', 'extra', 'hidden', 'charge', 'charges'].includes(word)) {
      out.push(word);
    }
  }
  return out;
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

function extractSize(text) {
  const s = String(text || '');
  const explicit = s.match(/\bsize\s+(xxs|xs|xxl|xl|s|m|l|\d{1,2}(?:\.5)?)\b/i);
  if (explicit) return explicit[1].toUpperCase();
  const inSize = s.match(/\bin\s+(xxs|xs|xxl|xl)\b/i);
  if (inSize) return inSize[1].toUpperCase();
  const tok = s.match(/\b(XXS|XS|XXL|XL)\b/);
  if (tok) return tok[1].toUpperCase();
  return null;
}

function extractSku(text) {
  const m = String(text || '').match(/\b([A-Z]{2,4}-[A-Z0-9]{2,6}(?:-\d{2,4})?)\b/);
  if (!m) return null;
  if (/^ORD-/i.test(m[1])) return null;
  return m[1].toUpperCase();
}

function extractOrderId(text) {
  const m = String(text || '').match(/\b(ORD[-_#]?\d{3,10})\b/i);
  return m ? m[1].replace('#', '').toUpperCase() : null;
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
  if (/\b(cheapest|lowest\s+price|least\s+expensive|most\s+affordable|sabse\s+sast[aei]|sasta\s+wala|सबसे\s*सस्त[ाेी])\b/.test(s)) {
    return { sortBy: 'price_asc', single: true, superlative: 'cheapest' };
  }
  if (/\b(most\s+expensive|priciest|highest\s+price|costliest|sabse\s+meheng[aei]|sabse\s+mahang[aei]|सबसे\s*महंग[ाेी])\b/.test(s)) {
    return { sortBy: 'price_desc', single: true, superlative: 'most expensive' };
  }
  if (/\b(highest\s+rated|best\s+rated|top\s+rated)\b/.test(s)) {
    return { sortBy: 'rating_desc', single: true, superlative: 'highest rated' };
  }
  if (/\b(sort|order)\s+by\s+price\s*(?:desc|high|expensive)|high\s+to\s+low/i.test(s)) {
    return { sortBy: 'price_desc', single: false, superlative: null };
  }
  if (/\b(sort|order)\s+by\s+price|low\s+to\s+high|cheapest\s+first/i.test(s)) {
    return { sortBy: 'price_asc', single: false, superlative: null };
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

function extractEntities(text) {
  const normalized = normalizeText(text);
  const price = extractPriceBounds(normalized);
  const sort = extractSortAndLimit(normalized);
  const asksBattery = /\b(best\s+battery|longest\s+battery|battery\s+life)\b/i.test(normalized);
  return {
    normalized,
    ...price,
    dietary: extractDietary(normalized),
    category: extractCategory(normalized),
    brand: extractBrand(normalized),
    minRamGb: extractMinRamGb(normalized),
    ordinalRef: extractOrdinalRef(normalized),
    excludeCategory: extractExcludeCategories(normalized),
    excludeKeywords: extractExcludeKeywords(normalized),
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
    asksCount: /\b(how\s+many|count|number\s+of|kitn[aei]\s+(?:hai|hain|options?|items?|products?|jackets?|dishes?|slots?|lamps?|chairs?)|total\s+(?:available|in\s+stock|number\s+of))\b/i.test(normalized),
    asksCheaper: /\b(anything\s+cheaper|cheaper\s+option|lower\s+price|thoda\s+sasta|aur\s+sasta|sasta\s+dikhao|less\s+expensive)\b/i.test(normalized),
    asksInStockOnly: /\b(?:in\s+stock\s+only|only\s+in\s+stock|only\s+available|available\s+only|available\s+products?\s+only|available\s+now|currently\s+available|ready\s+to\s+ship|exclude\s+sold\s+out|sirf\s+available|cheapest\s+in\s+stock|most\s+expensive\s+in\s+stock|show\s+(?:me\s+)?(?:only\s+)?(?:in\s+stock|available))\b/i.test(normalized)
      || (/\b(?:in\s+stock|available)\s+(?:jackets?|coats?|tees?|trousers?|knits?|bags?|shoes?|items?|products?|lamps?|dishes?|books?|desks?|chairs?|monitors?|laptops?)\b/i.test(normalized) && !/^(?:is|are)\s+/i.test(normalized)),
    asksOutOfStockOnly: (/\b(?:out\s+of\s+stock|sold\s+out|unavailable|zero\s+stock|not\s+in\s+stock|not\s+available|stock\s+khatam)\b/i.test(normalized) && !/^(?:is|are)\s+/i.test(normalized)),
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
  extractPriceBounds,
  extractDietary,
  extractCategory,
  extractExcludeCategories,
  extractExcludeKeywords,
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
