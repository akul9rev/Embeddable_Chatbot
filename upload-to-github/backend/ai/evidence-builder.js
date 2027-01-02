'use strict';

/**
 * Builds structured, provenance-tagged Evidence Objects for every grounded turn.
 * Separates verified business facts from generated prose so callers, validators,
 * and audits can verify price, stock, currency, source ID, and freshness timestamp.
 */

function toFiniteOrNull(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function buildEvidenceRecords(records = [], { sourceId = 'unknown', sourceVersion = 1, maxItems = 10, defaultCurrency = 'INR' } = {}) {
  if (!Array.isArray(records) || !records.length) return [];
  const retrievedAt = new Date().toISOString();

  return records.slice(0, maxItems).map(r => {
    if (!r || typeof r !== 'object') return null;
    const selling = r.sellingPrice != null && String(r.sellingPrice).trim() !== ''
      ? toFiniteOrNull(r.sellingPrice)
      : toFiniteOrNull(r.price);
    const original = toFiniteOrNull(r.originalPrice);
    const discountEligible = Boolean(toFiniteOrNull(r.discountedPrice) !== null && (r.saleActive === true || r.discountActive === true));
    const stock = typeof r.stock === 'number' && Number.isFinite(r.stock) ? r.stock : null;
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
      currency: r.currency ? String(r.currency).toUpperCase() : String(defaultCurrency || 'INR').toUpperCase(),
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
