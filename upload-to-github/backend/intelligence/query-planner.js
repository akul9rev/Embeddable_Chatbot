'use strict';

/**
 * Shared Query Planner — builds a validated, normalized query object used by
 * both local intelligence and cloud AI tool routing.
 */

const { extractEntities } = require('./entity-extractor');
const { classifyIntent } = require('./intent-classifier');
const { extractProductTypeTokens } = require('../connectors/json-connector');

const VALID_SORT_MODES = new Set(['price_asc', 'price_desc', 'rating_desc', 'battery_desc', null]);

/**
 * Extracts explicit database-side aggregation intent (SUM / AVG / MIN / MAX)
 * without hijacking multi-item purchase quotes ("total for 2 Desk Fans and 1 Table Fan")
 * or simple product-count / cheapest-item queries.
 */
function extractAggregationIntent(rawText, entities) {
  if (!rawText || entities.purchaseQuantity != null || (Array.isArray(entities.purchaseItems) && entities.purchaseItems.length > 0)) {
    return { aggregateOp: null, aggregateTargetHint: null };
  }
  const s = String(rawText).toLowerCase().trim();
  // Explicit field/column aggregation phrases
  const sumRe = /\b(?:what(?:'s|\s+is)\s+(?:the\s+)?|calculate\s+(?:the\s+)?|show\s+(?:the\s+)?|give\s+(?:me\s+)?(?:the\s+)?)?(?:total|sum(?:\s+of)?|combined)\s+([a-z_][a-z0-9_]{1,40})(?:\s+value)?\b|\bhow\s+many\s+(units?|total_units|items?|stock|pieces)\s+(?:do\s+you\s+have\s+)?in\s+total\b/i;
  const avgRe = /\b(?:average|avg|mean)(?:\s+of)?\s+([a-z_][a-z0-9_]{1,40})\b/i;
  const minRe = /\b(?:minimum|min)(?:\s+of)?\s+([a-z_][a-z0-9_]{1,40})\b/i;
  const maxRe = /\b(?:maximum|max)(?:\s+of)?\s+([a-z_][a-z0-9_]{1,40})\b/i;

  const rejectTarget = /^(?:for|order|orders|products?|items?|catalog(?:ue)?|results?|matching|available|in|the|my|our|of|to|with|under|above|please|this|that)$/i;
  const normalizeHint = raw => {
    const h = String(raw || '').toLowerCase().trim();
    if (!h || rejectTarget.test(h)) return null;
    if (/^(?:prices?|selling_price|mrp)$/.test(h)) return 'price';
    if (/^(?:costs?|unit_cost)$/.test(h)) return 'cost';
    if (/^(?:inventory|stocks?|qty|quantity|units?|total_units|pieces?)$/.test(h)) return h === 'total_units' ? 'total_units' : 'stock';
    if (/^(?:ratings?|stars?)$/.test(h)) return 'rating';
    return h;
  };

  let m;
  if ((m = s.match(sumRe))) {
    const hint = normalizeHint(m[1] || m[2]);
    if (hint) return { aggregateOp: 'sum', aggregateTargetHint: hint };
  }
  if ((m = s.match(avgRe))) {
    const hint = normalizeHint(m[1]);
    if (hint) return { aggregateOp: 'avg', aggregateTargetHint: hint };
  }
  if ((m = s.match(minRe))) {
    const hint = normalizeHint(m[1]);
    if (hint) return { aggregateOp: 'min', aggregateTargetHint: hint };
  }
  if ((m = s.match(maxRe))) {
    const hint = normalizeHint(m[1]);
    if (hint) return { aggregateOp: 'max', aggregateTargetHint: hint };
  }
  return { aggregateOp: null, aggregateTargetHint: null };
}

function buildQueryPlan(message, prevState = null, options = {}) {
  const entities = extractEntities(message);
  const classified = classifyIntent(message, { entities });
  const isFollowUp = Boolean(
    !entities.asksReset &&
    (classified.isFollowUp || entities.brand || entities.minRamGb != null || entities.asksBattery || entities.ordinalRef !== null || entities.asksSameBudget || (entities.sortBy && !entities.category && !/product|item|all/i.test(entities.normalized)) || /^actually\s+show/i.test(entities.normalized)) &&
    prevState &&
    (prevState.connectorId || prevState.capability)
  );

  // Explicit "Actually show me tablets instead" switches category & resets incompatible filters!
  const isCategorySwitch = Boolean(isFollowUp && entities.category && prevState?.category && entities.category !== prevState.category);

  let capability = null;
  if (classified.intent === 'orders') capability = 'orders';
  else if (classified.intent === 'menu') capability = 'menu';
  else if (classified.intent === 'appointments') capability = 'appointments';
  else if (classified.intent === 'docs_rag') capability = 'docs';
  else if (entities.category === 'courses') capability = 'courses';
  else if (['product_search', 'product_price', 'inventory', 'compare', 'count', 'attribute_check'].includes(classified.intent)) {
    capability = (prevState && isFollowUp && prevState.capability) ? prevState.capability : 'products';
  } else if (isFollowUp) {
    capability = prevState.capability || 'products';
  }

  // Merge constraints only when refining the active search topic (NOT on category switch!)
  const category = entities.category || (isFollowUp ? prevState.category : null);
  const dietary = entities.dietary || (isFollowUp && !isCategorySwitch ? prevState.dietary : null);
  const brand = entities.brand || (isFollowUp && !isCategorySwitch ? prevState.brand : null);
  const minRamGb = entities.minRamGb != null ? entities.minRamGb : (isFollowUp && !isCategorySwitch ? prevState.minRamGb ?? null : null);

  let minPrice = entities.minPrice;
  let maxPrice = entities.maxPrice;
  let minPriceInclusive = entities.minPriceInclusive !== false;
  let maxPriceInclusive = entities.maxPriceInclusive !== false;

  if (entities.asksCheaper && isFollowUp && prevState?.lastRecords?.length > 0) {
    const lowestShown = Math.min(...prevState.lastRecords.map(r => Number(r.price)).filter(Number.isFinite));
    if (Number.isFinite(lowestShown)) {
      maxPrice = lowestShown - 1;
      maxPriceInclusive = true;
    }
  } else if (isFollowUp && minPrice === null && maxPrice === null && (!isCategorySwitch || entities.asksSameBudget)) {
    minPrice = prevState.minPrice ?? null;
    maxPrice = prevState.maxPrice ?? null;
    maxPriceInclusive = prevState.maxPriceInclusive !== false;
  } else if (isCategorySwitch && minPrice === null && maxPrice === null && !entities.asksSameBudget) {
    minPrice = null;
    maxPrice = null;
  }

  const isFoodDishAsk = /\b(dish|dishes|food|meal|meals|khana)\b/i.test(entities.normalized)
    && !/\b(drink|drinks|beverage|beverages|coffee|chai|tea)\b/i.test(entities.normalized);
  const excludeCategory = entities.excludeCategory.length
    ? [...new Set([...(isFollowUp && !isCategorySwitch ? (prevState.excludeCategory || []) : []), ...entities.excludeCategory])]
    : (isFollowUp && !isCategorySwitch ? (prevState.excludeCategory || []) : []);
  if (isFoodDishAsk && !category && !excludeCategory.includes('drinks')) {
    excludeCategory.push('drinks');
  }

  const excludeKeywords = entities.excludeKeywords.length
    ? [...new Set([...(isFollowUp && !isCategorySwitch ? (prevState.excludeKeywords || []) : []), ...entities.excludeKeywords])]
    : (isFollowUp && !isCategorySwitch ? (prevState.excludeKeywords || []) : []);
  // When user wrote full excluded product names (e.g. "excluding Orbit Lamp"),
  // do NOT also put the first word "orbit" in excludeKeywords (would over-exclude Orbit Lamp Pro!).
  const excludeNames = Array.isArray(entities.excludeNames) && entities.excludeNames.length
    ? [...new Set([...(isFollowUp && !isCategorySwitch ? (prevState.excludeNames || []) : []), ...entities.excludeNames])]
    : (isFollowUp && !isCategorySwitch ? (prevState.excludeNames || []) : []);
  const finalExcludeKeywords = excludeNames.length
    ? excludeKeywords.filter(kw => !excludeNames.some(en => en.toLowerCase().includes(kw) && en.trim().includes(' ')))
    : excludeKeywords;

  // Distinct availability status semantics: 'in_stock' | 'out_of_stock' | 'preorder' | 'unknown' | 'any'
  const asksIncludeOutOfStock = /\b(?:includ(?:e|ing)|even|also\s+show)\s+(?:the\s+)?(?:out\s+of\s+stock|sold\s+out|unavailable)\b/i.test(entities.normalized);
  const countAsksOutOfStock = Boolean(!asksIncludeOutOfStock && entities.asksCount && /\b(out\s+of\s+stock|sold\s+out|unavailable|zero\s+stock|not\s+in\s+stock|not\s+available)\b/i.test(entities.normalized));
  const countAsksInStock = Boolean(!asksIncludeOutOfStock && entities.asksCount && !countAsksOutOfStock && /\b(in\s+stock|available|availability|ready\s+to\s+ship)\b/i.test(entities.normalized));
  let availabilityStatus = 'any';
  if (asksIncludeOutOfStock) availabilityStatus = 'any';
  else if (entities.asksOutOfStockOnly || countAsksOutOfStock) availabilityStatus = 'out_of_stock';
  else if (entities.asksPreorderOnly) availabilityStatus = 'preorder';
  else if (entities.asksInStockOnly || countAsksInStock) availabilityStatus = 'in_stock';
  else if (classified.intent === 'inventory') availabilityStatus = 'any';
  else if (capability === 'appointments' || capability === 'menu') {
    availabilityStatus = /\bout\s+of\s+stock|sold\s+out|unavailable\b/i.test(entities.normalized) ? 'any' : 'in_stock';
  } else if (isFollowUp && !isCategorySwitch && prevState?.availabilityStatus && prevState.availabilityStatus !== 'any') {
    availabilityStatus = prevState.availabilityStatus;
  } else if (isFollowUp && !isCategorySwitch && prevState?.inStockOnly) {
    availabilityStatus = 'in_stock';
  } else if (/\b(available\s+(?:jackets?|coats?|tees?|trousers?|items?|products?|options?|lamps?|chairs?|dishes?)|only\s+available|in\s+stock\s+(?:jackets?|coats?|tees?|trousers?|items?|products?|lamps?|chairs?|dishes?))\b/i.test(entities.normalized)) {
    availabilityStatus = 'in_stock';
  }
  const inStockOnly = availabilityStatus === 'in_stock';

  const sortBy = VALID_SORT_MODES.has(entities.sortBy)
    ? (entities.sortBy || (isFollowUp && !entities.category ? prevState.sortBy : null))
    : null;

  // Residual search query excludes already-structured category/price/filler tokens.
  // On follow-up refinements without an explicit product noun ("actually make it under 1000",
  // "only the ones above 900"), NEVER treat conversational filler as a product search term!
  const rawResidual = category ? '' : extractProductTypeTokens(entities.normalized).join(' ');
  const residual = (isFollowUp && !entities.category && !rawResidual) ? '' : rawResidual;

  const filterExpr = entities.filterExpr
    || (isFollowUp && !isCategorySwitch && entities.minPrice === null && entities.maxPrice === null ? (prevState.filterExpr || null) : null);

  const { aggregateOp, aggregateTargetHint } = extractAggregationIntent(message, entities);

  return {
    intent: classified.intent,
    intentConfidence: classified.confidence,
    language: classified.language,
    capability,
    isFollowUp,
    isAmbiguousRef: entities.isAmbiguousRef,
    asksCount: entities.asksCount,
    aggregateOp,
    aggregateTargetHint,
    asksRemainingStock: Boolean(entities.asksRemainingStock),
    asksCompare: entities.asksCompare,
    asksComparative: Boolean(entities.asksComparative),
    asksPrice: entities.asksPrice,
    asksStock: entities.asksStock,
    asksColor: entities.asksColor,
    asksSize: entities.asksSize,
    asksCheaper: entities.asksCheaper,
    superlative: entities.superlative,
    sku: entities.sku,
    orderId: entities.orderId,
    category,
    hasExplicitCategory: Boolean(entities.category),
    brand,
    minRamGb,
    ordinalRef: entities.ordinalRef,
    asksBattery: entities.asksBattery,
    asksReset: entities.asksReset,
    excludeCategory,
    excludeKeywords: finalExcludeKeywords,
    excludeNames,
    excludeSpans: entities.excludeSpans || [],
    dietary,
    color: entities.color || null,
    size: entities.size || null,
    date: entities.date || null,
    minPrice,
    maxPrice,
    minPriceInclusive,
    maxPriceInclusive,
    filterExpr,
    minStock: entities.minStock,
    minStockInclusive: entities.minStockInclusive !== false,
    maxStock: entities.maxStock,
    maxStockInclusive: entities.maxStockInclusive !== false,
    purchaseQuantity: entities.purchaseQuantity,
    purchaseItems: Array.isArray(entities.purchaseItems) ? entities.purchaseItems : [],
    purchaseOps: Array.isArray(entities.purchaseOps) ? entities.purchaseOps : [],
    purchaseUnresolved: Array.isArray(entities.purchaseUnresolved) ? entities.purchaseUnresolved : [],
    minRating: entities.minRating,
    minRatingInclusive: entities.minRatingInclusive !== false,
    minDiscountPct: entities.minDiscountPct,
    capacity: entities.capacity,
    deliveryDays: entities.deliveryDays,
    currency: entities.currency,
    currencyExplicit: Boolean(entities.currencyExplicit),
    requestedCurrency: entities.requestedCurrency || null,
    availabilityStatus,
    inStockOnly,
    sortBy,
    limit: entities.single ? 1 : (options.limit || 6),
    query: residual,
    raw: String(message || '').trim(),
    normalized: entities.normalized
  };
}

function toConnectorParams(plan) {
  return {
    query: plan.query || '',
    sku: plan.sku || undefined,
    orderId: plan.orderId || undefined,
    category: plan.category || undefined,
    brand: plan.brand || undefined,
    minRamGb: plan.minRamGb != null ? plan.minRamGb : undefined,
    excludeCategory: plan.excludeCategory?.length ? plan.excludeCategory : undefined,
    excludeKeywords: plan.excludeKeywords?.length ? plan.excludeKeywords : undefined,
    excludeNames: plan.excludeNames?.length ? plan.excludeNames : undefined,
    dietary: plan.dietary || undefined,
    color: plan.color || undefined,
    size: plan.size || undefined,
    date: plan.date || undefined,
    minPrice: plan.minPrice,
    maxPrice: plan.maxPrice,
    minPriceInclusive: plan.minPriceInclusive,
    maxPriceInclusive: plan.maxPriceInclusive,
    filterExpr: plan.filterExpr || undefined,
    minStock: plan.minStock != null ? plan.minStock : undefined,
    minStockInclusive: plan.minStockInclusive !== false,
    maxStock: plan.maxStock != null ? plan.maxStock : undefined,
    maxStockInclusive: plan.maxStockInclusive !== false,
    minRating: plan.minRating != null ? plan.minRating : undefined,
    minRatingInclusive: plan.minRatingInclusive !== false,
    currency: plan.currencyExplicit ? plan.currency : undefined,
    currencyExplicit: Boolean(plan.currencyExplicit),
    availabilityStatus: plan.availabilityStatus || (plan.inStockOnly ? 'in_stock' : 'any'),
    inStockOnly: Boolean(plan.inStockOnly),
    sortBy: plan.sortBy || undefined,
    limit: plan.limit || 6
  };
}

module.exports = { buildQueryPlan, toConnectorParams };
