'use strict';

/**
 * Builds structured, provenance-tagged Evidence Objects for every grounded turn.
 * Separates verified business facts from generated prose so callers, validators,
 * and audits can verify price, stock, currency, source ID, and freshness timestamp.
 */

const { parseMoney } = require('../intelligence/money');

function toFiniteOrNull(val, defaultCurrency = 'INR') {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  const m = parseMoney(val, { defaultCurrency });
  return m.ok && m.reliable ? m.amount : null;
}

function toStockOrNull(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && /^-?\d+(?:\.\d+)?$/.test(val.trim())) return Number(val.trim());
  return null;
}

function buildEvidenceRecords(records = [], { sourceId = 'unknown', sourceVersion = 1, maxItems = 10, defaultCurrency = 'INR' } = {}) {
  if (!Array.isArray(records) || !records.length) return [];
  const retrievedAt = new Date().toISOString();

  return records.slice(0, maxItems).map(r => {
    if (!r || typeof r !== 'object') return null;
    const rawSelling = r.sellingPrice != null && String(r.sellingPrice).trim() !== '' ? r.sellingPrice : r.price;
    const parsedSelling = (rawSelling !== null && rawSelling !== undefined && String(rawSelling).trim() !== '')
      ? parseMoney(rawSelling, { explicitCurrency: r.currency, defaultCurrency })
      : null;
    const selling = parsedSelling && parsedSelling.ok && parsedSelling.reliable ? parsedSelling.amount : null;
    const original = toFiniteOrNull(r.originalPrice, defaultCurrency);
    const discountEligible = Boolean(toFiniteOrNull(r.discountedPrice, defaultCurrency) !== null && (r.saleActive === true || r.discountActive === true));
    const stock = toStockOrNull(r.stock);
    const available = stock !== null
      ? stock > 0
      : (typeof r.available === 'boolean' ? r.available : (typeof r.inStock === 'boolean' ? r.inStock : null));

    return {
      entityId: String(r.sku || r.orderId || r.id || r.name || r.dish || 'item'),
      sourceId: String(r._ecSourceId || r._sourceId || sourceId),
      sourceLabel: r._ecSourceLabel ? String(r._ecSourceLabel) : undefined,
      sourceVersion: Number(r._sourceVersion || sourceVersion) || 1,
      name: String(r.name || r.dish || r.title || r.heading || '').trim() || undefined,
      price: selling,
      currency: String((parsedSelling && parsedSelling.currency) || r.currency || defaultCurrency || 'INR').toUpperCase(),
      originalPrice: original,
      discountEligible,
      stock,
      available,
      date: r.date || undefined,
      retrievedAt
    };
  }).filter(Boolean);
}

module.exports = { buildEvidenceRecords };
