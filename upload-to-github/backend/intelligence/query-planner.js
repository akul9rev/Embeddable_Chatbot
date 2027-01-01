'use strict';

/**
 * Shared Query Planner — builds a validated, normalized query object used by
 * both local intelligence and cloud AI tool routing.
 */

const { extractEntities } = require('./entity-extractor');
const { classifyIntent } = require('./intent-classifier');
const { extractProductTypeTokens } = require('../connectors/json-connector');

const VALID_SORT_MODES = new Set(['price_asc', 'price_desc', 'rating_desc', 'battery_desc', null]);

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
    ? [...new Set([...(isFollowUp ? (prevState.excludeCategory || []) : []), ...entities.excludeCategory])]
    : (isFollowUp ? (prevState.excludeCategory || []) : []);
  if (isFoodDishAsk && !category && !excludeCategory.includes('drinks')) {
    excludeCategory.push('drinks');
  }

  const excludeKeywords = entities.excludeKeywords.length
    ? [...new Set([...(isFollowUp ? (prevState.excludeKeywords || []) : []), ...entities.excludeKeywords])]
    : (isFollowUp ? (prevState.excludeKeywords || []) : []);

  // Distinct semantics for inStockOnly:
  // - "Show available jackets" / "in stock only" / "How many lamps are in stock?" / "How many lamps are available?" -> true!
  // - "Is Double-Breasted Wool Coat in stock?" -> false (must return out-of-stock record honestly!)
  const countAsksAvailability = Boolean(entities.asksCount && /\b(in\s+stock|available|availability|ready\s+to\s+ship)\b/i.test(entities.normalized));
  const inStockOnly = (entities.asksInStockOnly || countAsksAvailability)
    ? true
    : (classified.intent === 'inventory' ? false : (capability === 'appointments' || capability === 'menu' ? !/\bout\s+of\s+stock|sold\s+out|unavailable\b/i.test(entities.normalized) : (isFollowUp ? Boolean(prevState.inStockOnly) : /\b(available\s+(?:jackets?|coats?|tees?|trousers?|items?|products?|options?|lamps?|chairs?|dishes?)|only\s+available|in\s+stock\s+(?:jackets?|coats?|tees?|trousers?|items?|products?|lamps?|chairs?|dishes?))\b/i.test(entities.normalized))));

  const sortBy = VALID_SORT_MODES.has(entities.sortBy)
    ? (entities.sortBy || (isFollowUp && !entities.category ? prevState.sortBy : null))
    : null;

  // Residual search query excludes already-structured category/price/filler tokens
  const residual = category ? '' : extractProductTypeTokens(entities.normalized).join(' ');

  return {
    intent: classified.intent,
    intentConfidence: classified.confidence,
    language: classified.language,
    capability,
    isFollowUp,
    isAmbiguousRef: entities.isAmbiguousRef,
    asksCount: entities.asksCount,
    asksCompare: entities.asksCompare,
    asksPrice: entities.asksPrice,
    asksStock: entities.asksStock,
    asksColor: entities.asksColor,
    asksSize: entities.asksSize,
    asksCheaper: entities.asksCheaper,
    superlative: entities.superlative,
    sku: entities.sku,
    orderId: entities.orderId,
    category,
    brand,
    minRamGb,
    ordinalRef: entities.ordinalRef,
    asksBattery: entities.asksBattery,
    asksReset: entities.asksReset,
    excludeCategory,
    excludeKeywords,
    dietary,
    color: entities.color || null,
    size: entities.size || null,
    date: entities.date || null,
    minPrice,
    maxPrice,
    minPriceInclusive,
    maxPriceInclusive,
    currency: entities.currency,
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
    dietary: plan.dietary || undefined,
    color: plan.color || undefined,
    size: plan.size || undefined,
    date: plan.date || undefined,
    minPrice: plan.minPrice,
    maxPrice: plan.maxPrice,
    minPriceInclusive: plan.minPriceInclusive,
    maxPriceInclusive: plan.maxPriceInclusive,
    inStockOnly: Boolean(plan.inStockOnly),
    sortBy: plan.sortBy || undefined,
    limit: plan.limit || 6
  };
}

module.exports = { buildQueryPlan, toConnectorParams };
