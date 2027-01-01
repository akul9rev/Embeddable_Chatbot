'use strict';

/**
 * Builds structured, provenance-tagged Evidence Objects for every grounded turn.
 * Separates verified business facts from generated prose so callers, validators,
 * and audits can verify price, stock, currency, source ID, and freshness timestamp.
 */

function buildEvidenceRecords(records = [], { sourceId = 'unknown', sourceVersion = 1, maxItems = 10 } = {}) {
  if (!Array.isArray(records) || !records.length) return [];
  const retrievedAt = new Date().toISOString();

  return records.slice(0, maxItems).map(r => {
    if (!r || typeof r !== 'object') return null;
    const selling = r.sellingPrice != null ? Number(r.sellingPrice) : (r.price != null ? Number(r.price) : null);
    const original = r.originalPrice != null ? Number(r.originalPrice) : null;
    const discountEligible = Boolean(r.discountedPrice != null && (r.saleActive === true || r.discountActive === true));
    const stock = typeof r.stock === 'number' && Number.isFinite(r.stock) ? r.stock : null;
    const available = stock !== null
      ? stock > 0
      : (typeof r.available === 'boolean' ? r.available : (typeof r.inStock === 'boolean' ? r.inStock : null));

    const item = {
      entityId: String(r.sku || r.orderId || r.id || r.name || r.dish || 'item'),
      sourceId: String(r._sourceId || sourceId),
      sourceVersion: Number(r._sourceVersion || sourceVersion) || 1,
      name: String(r.name || r.dish || r.title || r.heading || '').trim() || undefined,
      price: Number.isFinite(selling) ? selling : null,
      currency: r.currency ? String(r.currency).toUpperCase() : 'INR',
      originalPrice: Number.isFinite(original) ? original : null,
      discountEligible,
      stock,
      available,
      date: r.date || undefined,
      retrievedAt
    };

    return item;
  }).filter(Boolean);
}

module.exports = { buildEvidenceRecords };
