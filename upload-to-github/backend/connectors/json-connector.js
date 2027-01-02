'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { BaseConnector, tokenizeSimple, projectRecord } = require('./base-connector');
const { CatalogIndex, getCachedCatalog, setCachedCatalog } = require('./catalog-index');

const ALLOWED_DATA_ROOT = path.resolve(__dirname, '..', '..', 'data');

const NOISE_WORDS = new Set([
  'under', 'below', 'less', 'than', 'above', 'over', 'more', 'between', 'within', 'upto', 'max', 'min',
  'price', 'prices', 'cost', 'how', 'much', 'show', 'find', 'have', 'has', 'what', 'which', 'when',
  'where', 'who', 'with', 'your', 'only', 'please', 'plz', 'pls', 'give', 'list', 'get', 'tell',
  'all', 'any', 'anything', 'something', 'everything', 'are', 'you', 'can', 'for', 'the', 'and', 'but', 'from', 'about', 'that', 'this',
  'item', 'items', 'product', 'products', 'dish', 'dishes', 'food', 'menu', 'option', 'options', 'kuch', 'koi',
  'stock', 'inventory', 'available', 'availability', 'left', 'out', 'inr', 'usd', 'rs', 'rupees',
  'cheapest', 'cheap', 'lowest', 'affordable', 'expensive', 'priciest', 'highest', 'most', 'least',
  'sort', 'sorted', 'order', 'compare', 'excluding', 'exclude', 'without', 'except', 'not', 'low', 'high', 'first', 'last', 'top', 'best',
  'make', 'change', 'switch', 'keep', 'put', 'set', 'ones', 'one', 'those', 'these', 'them', 'actually', 'instead', 'fewer', 'units', 'unit', 'pcs', 'pieces',
  'vegan', 'vegetarian', 'veg', 'non', 'gluten', 'free', 'slot', 'slots', 'appointment', 'appointments',
  'jacket', 'jackets', 'coat', 'coats', 'tee', 'tees', 'shirt', 'shirts',
  'color', 'colour', 'colors', 'colours', 'size', 'sizes', 'many', 'count', 'number',
  'black', 'white', 'charcoal', 'bone', 'espresso', 'grey', 'gray', 'navy', 'blue', 'red', 'green', 'brown',
  'shipping', 'deliver', 'delivery', 'return', 'returns', 'refund', 'hours', 'open', 'close', 'medium', 'small', 'large', 'cost',
  'ram', 'memory', 'battery', 'life', 'actually', 'instead', 'same', 'budget', 'start', 'over', 'cheaper', 'second', 'first', 'third',
  'hp', 'dell', 'lenovo', 'samsung', 'apple', 'asus', 'acer', 'nike', 'puma', 'adidas',
  'tomorrow', 'today', 'mein', 'hain', 'hai', 'kya', 'ke', 'andar', 'se', 'kam', 'dikhao', 'batao', 'iska', 'uska', 'milega', 'wala', 'sasta', 'mehenga', 'sabse', 'kaunsa', 'kaunsi', 'kitne', 'kitna', 'bhi', 'aur', 'abhi', 'nahi'
]);

const KNOWN_CATEGORY_ALIASES = {
  jacket: 'jacket', jackets: 'jacket',
  coat: 'outerwear', coats: 'outerwear', outerwear: 'outerwear',
  tee: 'essentials', tees: 'essentials', tshirt: 'essentials', tshirts: 'essentials', shirt: 'essentials', shirts: 'essentials',
  trouser: 'trousers', trousers: 'trousers', pant: 'trousers', pants: 'trousers',
  knit: 'knitwear', knits: 'knitwear', knitwear: 'knitwear', sweater: 'knitwear', sweaters: 'knitwear',
  bag: 'accessories', bags: 'accessories', tote: 'accessories', totes: 'accessories', accessories: 'accessories', jewelry: 'accessories',
  main: 'mains', mains: 'mains', entree: 'mains', entrees: 'mains',
  starter: 'starters', starters: 'starters', appetizer: 'starters', appetizers: 'starters',
  drink: 'drinks', drinks: 'drinks', beverage: 'drinks', beverages: 'drinks', coffee: 'drinks', chai: 'drinks',
  dessert: 'desserts', desserts: 'desserts',
  lamp: 'lamps', lamps: 'lamps', light: 'lamps', lights: 'lamps', lighting: 'lamps',
  chair: 'chairs', chairs: 'chairs', seating: 'chairs'
};

function resolveSafeLocalPath(filePath) {
  const rootResolved = path.resolve(ALLOWED_DATA_ROOT);
  const storeResolved = path.resolve(ALLOWED_DATA_ROOT, 'store');
  const resolved = path.resolve(rootResolved, String(filePath || ''));
  const norm = p => (process.platform === 'win32' ? p.toLowerCase() : p);

  if (!norm(resolved).startsWith(norm(rootResolved) + path.sep)) {
    throw new Error('Connector file path must stay inside the allowed data directory.');
  }
  if (norm(resolved) === norm(storeResolved) || norm(resolved).startsWith(norm(storeResolved) + path.sep)) {
    throw new Error('Access to internal platform store directory is forbidden.');
  }
  // Defend against symlink escapes when target exists on disk
  if (fs.existsSync(resolved)) {
    const realRoot = fs.realpathSync(rootResolved);
    const realStore = fs.existsSync(storeResolved) ? fs.realpathSync(storeResolved) : path.join(realRoot, 'store');
    const realTarget = fs.realpathSync(resolved);
    if (!norm(realTarget).startsWith(norm(realRoot) + path.sep)) {
      throw new Error('Connector file path cannot escape the allowed data directory via symlink.');
    }
    if (norm(realTarget) === norm(realStore) || norm(realTarget).startsWith(norm(realStore) + path.sep)) {
      throw new Error('Access to internal platform store directory is forbidden.');
    }
  }
  return resolved;
}

function parsePriceValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  // Reject non-finite strings, formulas, and negative prices cleanly
  if (/^(?:=|\+|-?infinity$|nan$)/i.test(raw)) return null;
  // Strip currency codes/symbols (including "Rs." so the period doesn't corrupt decimals!)
  const stripped = raw
    .replace(/\b(?:rs\.|rs|inr|usd|eur|gbp|aud|cad|aed)(?=\s|\d|$)/gi, '')
    .replace(/[₹$€£,\s]/g, '');
  if (!/^\d+(?:\.\d+)?$/.test(stripped)) return null;
  const n = Number(stripped);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Shared price boundary comparison helper (used across JSON, CSV, and Relational connectors).
 *   under / below / less than -> exclusive (<)
 *   up to / at most / max / within -> inclusive (<=)
 *   above / over / more than -> exclusive (>)
 *   at least / min -> inclusive (>=)
 */
function matchesPriceBounds(price, { minPrice = null, maxPrice = null, minPriceInclusive = true, maxPriceInclusive = true } = {}) {
  const hasMin = minPrice !== null && minPrice !== undefined && minPrice !== '' && Number.isFinite(Number(minPrice));
  const hasMax = maxPrice !== null && maxPrice !== undefined && maxPrice !== '' && Number.isFinite(Number(maxPrice));
  if (!hasMin && !hasMax) return true;
  const p = parsePriceValue(price);
  if (p === null) return false;
  if (hasMax) {
    const maxP = Number(maxPrice);
    if (maxPriceInclusive ? p > maxP : p >= maxP) return false;
  }
  if (hasMin) {
    const minP = Number(minPrice);
    if (minPriceInclusive ? p < minP : p <= minP) return false;
  }
  return true;
}

function singularize(word) {
  const w = String(word || '').toLowerCase();
  if (w.length <= 3) return w;
  if (w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.endsWith('es') && /(ches|shes|xes|sses)$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

function matchesCategoryText(recordCat, requestedCat) {
  const rc = String(recordCat || '').toLowerCase();
  const q = String(requestedCat || '').toLowerCase();
  if (!rc || !q) return false;
  const canonical = KNOWN_CATEGORY_ALIASES[q] || q;
  return (
    rc.includes(canonical) ||
    rc.includes(q) ||
    singularize(rc) === singularize(q) ||
    singularize(rc) === singularize(canonical)
  );
}

function extractProductTypeTokens(text) {
  const cleaned = String(text || '')
    .replace(/,/g, '')
    .replace(/\b(?:exclude|excluding|without|except|no)\s+[a-z]+/gi, ' ');
  return tokenizeSimple(cleaned)
    .map(t => t.replace(/['’]s\b/g, ''))
    .filter(t => t.length >= 3 && !/^\d+(?:\.\d+)?k?$/i.test(t) && !NOISE_WORDS.has(t));
}

function getRecordAvailabilityStatus(r) {
  if (!r || typeof r !== 'object') return 'unknown';
  const statusStr = String(r.status || r.availability || '').trim().toLowerCase();
  if (/\bpre[- ]?order\b/i.test(statusStr)) return 'preorder';
  // Check explicit numeric stock/quantity FIRST (handles numeric strings like "0" / "4")
  // so stale booleans (`inStock: true`) never override explicit `stock: 0`!
  const parseQty = val => {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && /^-?\d+(?:\.\d+)?$/.test(val.trim())) {
      const n = Number(val.trim());
      if (Number.isFinite(n)) return n;
    }
    return null;
  };
  const stockNum = parseQty(r.stock);
  if (stockNum !== null) return stockNum > 0 ? 'in_stock' : 'out_of_stock';
  const qtyNum = parseQty(r.quantity);
  if (qtyNum !== null) return qtyNum > 0 ? 'in_stock' : 'out_of_stock';

  // Explicit status strings
  if (/\b(out\s+of\s+stock|sold\s+out|unavailable|discontinued|inactive)\b/i.test(statusStr)) return 'out_of_stock';
  if (/\b(in\s+stock|available)\b/i.test(statusStr)) return 'in_stock';

  // Booleans and stringified booleans
  const parseBool = val => {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const low = val.trim().toLowerCase();
      if (low === 'true' || low === 'yes') return true;
      if (low === 'false' || low === 'no') return false;
    }
    return null;
  };
  const inStockBool = parseBool(r.inStock);
  if (inStockBool !== null) return inStockBool ? 'in_stock' : 'out_of_stock';
  const availBool = parseBool(r.available);
  if (availBool !== null) return availBool ? 'in_stock' : 'out_of_stock';
  return 'unknown';
}

function escapeRegExpLocal(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesExcludedEntityName(rec, exRaw) {
  const ex = String(exRaw || '').trim().toLowerCase();
  if (!ex) return false;
  const nameLow = String(rec.name || rec.dish || '').trim().toLowerCase();
  const skuLow = String(rec.sku || '').trim().toLowerCase();
  if (nameLow === ex || skuLow === ex) return true;
  if (ex.length >= 3 && nameLow) {
    // Strict token boundary so "excluding Lamp 3" does NOT drop "Lamp 30" or "Lamp 34"!
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExpLocal(ex)}(?:$|[^a-z0-9])`, 'i');
    return re.test(nameLow);
  }
  return false;
}

function isInStockRecord(r) {
  return getRecordAvailabilityStatus(r) === 'in_stock' || getRecordAvailabilityStatus(r) === 'unknown';
}

function getNumericStockOrNull(r) {
  if (!r || typeof r !== 'object') return null;
  const parseQty = val => {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && /^-?\d+(?:\.\d+)?$/.test(val.trim())) {
      const n = Number(val.trim());
      if (Number.isFinite(n)) return n;
    }
    return null;
  };
  const s = parseQty(r.stock);
  if (s !== null) return s;
  return parseQty(r.quantity);
}

function getRecordCurrency(r, defaultCurrency = 'INR') {
  const c = String(r?.currency || '').trim().toUpperCase();
  if (['INR', 'USD', 'EUR', 'GBP', 'AUD', 'CAD', 'AED'].includes(c)) return c;
  // Infer from price symbol if explicit currency field is missing
  const pStr = String(r?.price ?? '');
  if (pStr.includes('$') || /\busd\b/i.test(pStr)) return 'USD';
  if (pStr.includes('€') || /\beur\b/i.test(pStr)) return 'EUR';
  if (pStr.includes('£') || /\bgbp\b/i.test(pStr)) return 'GBP';
  if (pStr.includes('₹') || /\binr\b|\brs\.?\b/i.test(pStr)) return 'INR';
  return String(defaultCurrency || 'INR').toUpperCase();
}

/**
 * Evaluates a validated logical filter AST (`AND` / `OR` / `NOT` / leaf)
 * against a single record. Used for disjoint ranges like "under 500 or above 950".
 */
function evaluateFilterExpr(rec, expr, defaultCurrency = 'INR') {
  if (!expr || typeof expr !== 'object') return true;
  if (expr.operator === 'AND' && Array.isArray(expr.conditions)) {
    return expr.conditions.every(c => evaluateFilterExpr(rec, c, defaultCurrency));
  }
  if (expr.operator === 'OR' && Array.isArray(expr.conditions)) {
    return expr.conditions.some(c => evaluateFilterExpr(rec, c, defaultCurrency));
  }
  if (expr.operator === 'NOT' && expr.condition) {
    return !evaluateFilterExpr(rec, expr.condition, defaultCurrency);
  }
  const field = String(expr.field || '');
  let actual = null;
  if (field === 'price') {
    if (expr.currency && getRecordCurrency(rec, defaultCurrency) !== String(expr.currency).toUpperCase()) {
      return false;
    }
    actual = parsePriceValue(rec.price);
  } else if (field === 'stock') {
    actual = getNumericStockOrNull(rec);
  } else if (field === 'rating') {
    actual = rec.rating != null && String(rec.rating).trim() !== '' ? Number(rec.rating) : null;
  } else if (field === 'discountPct') {
    actual = rec.discountPct != null ? Number(rec.discountPct) : null;
  } else {
    actual = rec[field];
  }
  if (actual === null || actual === undefined || (typeof actual === 'number' && !Number.isFinite(actual))) {
    return false;
  }
  const target = expr.value;
  switch (expr.operator) {
    case '<': return Number(actual) < Number(target);
    case '<=': return Number(actual) <= Number(target);
    case '>': return Number(actual) > Number(target);
    case '>=': return Number(actual) >= Number(target);
    case '=': return String(actual).toLowerCase() === String(target).toLowerCase();
    case '!=': return String(actual).toLowerCase() !== String(target).toLowerCase();
    default: return true;
  }
}

function getDistinctCurrencies(records = [], defaultCurrency = 'INR') {
  const set = new Set();
  for (const r of records) {
    if (parsePriceValue(r?.price) === null) continue;
    set.add(getRecordCurrency(r, defaultCurrency));
  }
  return [...set];
}

function filterRecords(records, params = {}, connector, context = {}) {
  let rows = records.slice();
  const defaultCur = String(context.defaultCurrency || connector.defaultCurrency || 'INR').toUpperCase();

  // Strict customer-level isolation for authenticated connectors
  if (connector.requiresCustomerAuth) {
    const cidField = connector.customerIdField || 'customerId';
    const targetCustomer = String(context.verifiedCustomerId || '');
    rows = rows.filter(r => String(r[cidField] || '') === targetCustomer);
  }

  // Exact lookups (SKU / Order ID)
  if (params.sku) {
    const sku = String(params.sku).trim().toLowerCase();
    rows = rows.filter(r => String(r.sku || r.id || '').toLowerCase() === sku);
  }
  if (params.orderId) {
    const oid = String(params.orderId).trim().toLowerCase();
    rows = rows.filter(r => String(r.orderId || r.id || '').toLowerCase() === oid);
  }

  // Explicit category include filter (strict!)
  if (params.category) {
    const reqCat = String(params.category).trim().toLowerCase();
    rows = rows.filter(r => {
      if (matchesCategoryText(r.category, reqCat)) return true;
      // Also allow matching product name if category field uses a broader label (e.g. "coat" in outerwear)
      const nameLow = String(r.name || r.dish || '').toLowerCase();
      return nameLow.includes(reqCat) || nameLow.includes(singularize(reqCat));
    });
  }

  // Explicit category exclude filter (e.g. "exclude drinks")
  if (params.excludeCategory) {
    const exList = Array.isArray(params.excludeCategory) ? params.excludeCategory : [params.excludeCategory];
    for (const ex of exList) {
      if (!ex) continue;
      rows = rows.filter(r => !matchesCategoryText(r.category, ex));
    }
  }

  // Explicit keyword exclude filter (e.g. "vegetarian food excluding paneer" or "excluding Orbit Lamp")
  if (params.excludeKeywords) {
    const kwList = Array.isArray(params.excludeKeywords) ? params.excludeKeywords : [params.excludeKeywords];
    for (const kw of kwList) {
      const low = String(kw || '').trim().toLowerCase();
      if (!low) continue;
      rows = rows.filter(r => {
        const blob = `${r.name || ''} ${r.dish || ''} ${r.description || ''}`.toLowerCase();
        return !blob.includes(low);
      });
    }
  }

  // Explicit excluded product/entity names or SKUs (strict boundary: "excluding Lamp 3" keeps "Lamp 30")
  if (Array.isArray(params.excludeNames) && params.excludeNames.length > 0) {
    const exNames = params.excludeNames.map(n => String(n || '').trim().toLowerCase()).filter(Boolean);
    if (exNames.length > 0) {
      rows = rows.filter(r => !exNames.some(ex => matchesExcludedEntityName(r, ex)));
    }
  }

  // Brand hard filter (e.g. HP, Nike, Lenovo)
  if (params.brand) {
    const br = String(params.brand).trim().toLowerCase();
    rows = rows.filter(r => {
      const val = String(r.brand || '').toLowerCase();
      const nameLow = String(r.name || r.title || '').toLowerCase();
      return val === br || val.includes(br) || nameLow.includes(br);
    });
  }

  // Minimum RAM filter (e.g. "at least 16 GB RAM")
  if (params.minRamGb != null && Number.isFinite(Number(params.minRamGb))) {
    const minRam = Number(params.minRamGb);
    rows = rows.filter(r => Number(r.ramGb) >= minRam);
  }

  // Dietary filter (restaurant menus)
  if (params.dietary) {
    const diet = String(params.dietary).trim().toLowerCase();
    rows = rows.filter(r => {
      const val = String(r.dietary || r.tags || '').toLowerCase();
      if (diet === 'veg' || diet === 'vegetarian') return val.includes('veg') && !val.includes('non-veg');
      return val.includes(diet);
    });
  }

  // Colour hard filter (checks explicit `colors` array or description honestly)
  if (params.color) {
    const col = String(params.color).trim().toLowerCase();
    rows = rows.filter(r => {
      if (Array.isArray(r.colors) && r.colors.length) {
        return r.colors.some(c => String(c).toLowerCase() === col);
      }
      return String(r.description || '').toLowerCase().includes(col);
    });
  }

  // Size hard filter
  if (params.size) {
    const sz = String(params.size).trim().toUpperCase();
    rows = rows.filter(r => {
      if (!Array.isArray(r.sizes) || !r.sizes.length) return false;
      return r.sizes.some(s => String(s).toUpperCase() === sz || String(s).toUpperCase() === 'ONE SIZE');
    });
  }

  // Date filter (appointments)
  if (params.date) {
    const dateStr = String(params.date).trim().toLowerCase();
    rows = rows.filter(r => String(r.date || r.day || '').toLowerCase().includes(dateStr));
  }

  // Explicit typed stock quantity filters (e.g. "at least 4 units in stock")
  if (params.minStock !== null && params.minStock !== undefined && params.minStock !== '' && Number.isFinite(Number(params.minStock))) {
    const minS = Number(params.minStock);
    rows = rows.filter(r => {
      const s = getNumericStockOrNull(r);
      return s !== null && (params.minStockInclusive === false ? s > minS : s >= minS);
    });
  }
  if (params.maxStock !== null && params.maxStock !== undefined && params.maxStock !== '' && Number.isFinite(Number(params.maxStock))) {
    const maxS = Number(params.maxStock);
    rows = rows.filter(r => {
      const s = getNumericStockOrNull(r);
      return s !== null && (params.maxStockInclusive === false ? s < maxS : s <= maxS);
    });
  }

  // Minimum rating filter (e.g. "above 4 stars")
  if (params.minRating !== null && params.minRating !== undefined && params.minRating !== '' && Number.isFinite(Number(params.minRating))) {
    const minR = Number(params.minRating);
    rows = rows.filter(r => {
      const rv = r.rating != null && String(r.rating).trim() !== '' ? Number(r.rating) : NaN;
      return Number.isFinite(rv) && (params.minRatingInclusive === false ? rv > minR : rv >= minR);
    });
  }

  // Logical expression filter (supports AND / OR / NOT, e.g. "under 500 or above 950")
  if (params.filterExpr && typeof params.filterExpr === 'object') {
    rows = rows.filter(r => evaluateFilterExpr(r, params.filterExpr, defaultCur));
  } else {
    // Currency-aware budget / price range filters: NEVER compare raw numbers across currencies!
    const hasMax = params.maxPrice !== null && params.maxPrice !== undefined && params.maxPrice !== '' && Number.isFinite(Number(params.maxPrice));
    const hasMin = params.minPrice !== null && params.minPrice !== undefined && params.minPrice !== '' && Number.isFinite(Number(params.minPrice));
    const rowCurrencies = (hasMax || hasMin) ? getDistinctCurrencies(rows, defaultCur) : [];
    const enforceCurrency = Boolean((hasMax || hasMin) && ((params.currencyExplicit && params.currency) || rowCurrencies.length > 1));
    const targetCurrency = enforceCurrency
      ? String((params.currencyExplicit && params.currency) ? params.currency : defaultCur).toUpperCase()
      : null;
    if (enforceCurrency) {
      rows = rows.filter(r => getRecordCurrency(r, defaultCur) === targetCurrency);
    }
    if (hasMax) {
      rows = rows.filter(r => matchesPriceBounds(r.price, { maxPrice: params.maxPrice, maxPriceInclusive: params.maxPriceInclusive !== false }));
    }
    if (hasMin) {
      rows = rows.filter(r => matchesPriceBounds(r.price, { minPrice: params.minPrice, minPriceInclusive: params.minPriceInclusive !== false }));
    }
  }

  // Explicit availabilityStatus filter: 'in_stock' | 'out_of_stock' | 'preorder' | 'unknown' | 'any'
  const availStatus = params.availabilityStatus && params.availabilityStatus !== 'any'
    ? String(params.availabilityStatus).toLowerCase()
    : (params.inStockOnly ? 'in_stock' : 'any');
  if (availStatus !== 'any') {
    rows = rows.filter(r => getRecordAvailabilityStatus(r) === availStatus);
  }

  // Strict semantic keyword matching — NEVER silently drop unmatched product terms!
  const queryTokens = extractProductTypeTokens(params.query || '');
  if (queryTokens.length > 0) {
    const scored = rows.map(r => {
      const nameLow = String(r.name || r.dish || r.service || '').toLowerCase();
      const catLow = String(r.category || '').toLowerCase();
      const descLow = String(r.description || '').toLowerCase();
      const skuLow = String(r.sku || r.orderId || '').toLowerCase();
      const wordSet = new Set(
        tokenizeSimple(`${nameLow} ${catLow} ${descLow} ${skuLow}`).flatMap(w => [w, singularize(w)])
      );

      let score = 0;
      let tokenHits = 0;
      for (const tok of queryTokens) {
        const sTok = singularize(tok);
        const alias = KNOWN_CATEGORY_ALIASES[tok];
        if (nameLow.includes(tok) || nameLow.includes(sTok)) {
          score += 4;
          tokenHits += 1;
        } else if (catLow.includes(tok) || catLow.includes(sTok) || (alias && catLow.includes(alias))) {
          score += 3;
          tokenHits += 1;
        } else if (skuLow === tok) {
          score += 6;
          tokenHits += 1;
        } else if (wordSet.has(tok) || wordSet.has(sTok)) {
          score += 1.5;
          tokenHits += 1;
        }
      }
      return { r, score, tokenHits };
    });

    const matched = scored
      .filter(s => s.tokenHits > 0 && s.score >= 1.5)
      .sort((a, b) => b.score - a.score);

    // STRICT FIX: If user asked for a specific item/type (e.g. "shoes", "jackets")
    // and ZERO rows matched, return [] instead of unrelated price-matched items!
    rows = matched.map(s => s.r);
  }

  // Deterministic sorting (cheapest, most expensive, highest rated)
  // Guard: NEVER silently sort mixed currencies by raw numeric value!
  const priceSortCurrencies = (params.sortBy === 'price_asc' || params.sortBy === 'price_desc')
    ? getDistinctCurrencies(rows, defaultCur)
    : [];
  if ((params.sortBy === 'price_asc' || params.sortBy === 'price_desc') && priceSortCurrencies.length <= 1) {
    if (params.sortBy === 'price_asc') {
      rows = rows.slice().sort((a, b) => (parsePriceValue(a.price) ?? Infinity) - (parsePriceValue(b.price) ?? Infinity));
    } else {
      rows = rows.slice().sort((a, b) => (parsePriceValue(b.price) ?? -Infinity) - (parsePriceValue(a.price) ?? -Infinity));
    }
  } else if (params.sortBy === 'rating_desc') {
    rows = rows.slice().sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0));
  } else if (params.sortBy === 'battery_desc') {
    rows = rows.slice().sort((a, b) => (Number(b.batteryHours) || 0) - (Number(a.batteryHours) || 0));
  }

  const totalMatched = rows.length;
  const limit = params.unbounded === true ? rows.length : Math.min(200, Math.max(1, Number(params.limit) || 6));
  const projected = rows.slice(0, limit).map(r => projectRecord(r, connector.allowedFields));
  return { records: projected, totalMatched };
}

class JsonConnector extends BaseConnector {
  constructor(def = {}) {
    super({ ...def, type: 'json' });
    this._fileCache = null; // { fingerprint, records, index } — file-backed ONLY, invalidated on mtime+size!
  }

  _loadFileWithIndex() {
    const safePath = resolveSafeLocalPath(this.settings.filePath);
    if (!fs.existsSync(safePath)) throw new Error('JSON dataset file not found.');
    const stat = fs.statSync(safePath);
    const fingerprint = `jsonfile:${safePath}::${stat.mtimeMs}::${stat.size}`;
    const cached = getCachedCatalog(fingerprint);
    if (cached) return { fingerprint, ...cached };
    const parsed = JSON.parse(fs.readFileSync(safePath, 'utf8'));
    let records;
    if (Array.isArray(parsed)) records = parsed;
    else if (parsed && typeof parsed === 'object' && this.settings.rootKey && Array.isArray(parsed[this.settings.rootKey])) {
      records = parsed[this.settings.rootKey];
    } else {
      throw new Error('JSON dataset must be an array of records.');
    }
    const index = records.length >= 20 ? new CatalogIndex(fingerprint).build(records, fingerprint) : null;
    return { fingerprint, ...setCachedCatalog(fingerprint, records, index) };
  }

  _loadSnapshotWithIndex() {
    const records = this.settings.records;
    const fp = `snapshot:${this.id}:v${this.version}:${this.updatedAt || ''}:${records.length}`;
    const cached = getCachedCatalog(fp);
    if (cached) return { fingerprint: fp, ...cached };
    const index = records.length >= 20 ? new CatalogIndex(fp).build(records, fp) : null;
    return { fingerprint: fp, ...setCachedCatalog(fp, records, index) };
  }

  getIndex() {
    // Versioned imported spreadsheets use an explicit snapshot flag so onboarding
    // gets full CatalogIndex speed while re-imports invalidate cleanly via version/updatedAt.
    // Unflagged mutable in-memory arrays stay uncached so live price edits remain fresh!
    if (Array.isArray(this.settings.records)) {
      if (this.settings.indexedSnapshot === true) {
        return this._loadSnapshotWithIndex().index;
      }
      return null;
    }
    if (this.settings.filePath) {
      try { return this._loadFileWithIndex().index; } catch { return null; }
    }
    return null;
  }

  loadRecords() {
    // Always return live in-memory settings.records without stale caching!
    if (Array.isArray(this.settings.records)) return this.settings.records;
    if (this.settings.filePath) {
      return this._loadFileWithIndex().records;
    }
    return [];
  }

  async testConnection() {
    const start = Date.now();
    try {
      const rows = this.loadRecords();
      return { ok: true, latencyMs: Date.now() - start, summary: `Connected — ${rows.length} structured JSON record(s) readable.` };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: err.message };
    }
  }

  async query(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    let rows;
    if (Array.isArray(this.settings.records)) {
      if (this.settings.indexedSnapshot === true) {
        const loaded = this._loadSnapshotWithIndex();
        const narrowed = loaded.index ? loaded.index.narrowCandidates(params) : null;
        rows = narrowed !== null ? narrowed : loaded.records;
      } else {
        rows = this.settings.records;
      }
    } else if (this.settings.filePath) {
      const loaded = this._loadFileWithIndex();
      // Narrow using inverted/sorted-price index on larger file-backed catalogs
      const narrowed = loaded.index ? loaded.index.narrowCandidates(params) : null;
      rows = narrowed !== null ? narrowed : loaded.records;
    } else {
      rows = [];
    }
    const { records, totalMatched } = filterRecords(rows, params, this, context);
    return {
      ok: true,
      connectorId: this.id,
      connectorName: this.name,
      connectorType: this.type,
      capability: this.capability,
      records,
      totalMatched,
      sources: [{ label: this.name, type: 'json' }]
    };
  }
}

module.exports = {
  JsonConnector,
  filterRecords,
  resolveSafeLocalPath,
  parsePriceValue,
  matchesPriceBounds,
  matchesExcludedEntityName,
  evaluateFilterExpr,
  getRecordCurrency,
  getDistinctCurrencies,
  getNumericStockOrNull,
  singularize,
  extractProductTypeTokens,
  getRecordAvailabilityStatus,
  KNOWN_CATEGORY_ALIASES,
  ALLOWED_DATA_ROOT
};
