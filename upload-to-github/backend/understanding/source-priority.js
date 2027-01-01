'use strict';

/**
 * Multi-source Authority & Freshness Matrix.
 * Decides which connected source is authoritative for each domain question
 * and detects unresolved contradictions instead of silently merging them.
 */

const DEFAULT_AUTHORITY_ORDER = {
  orders: ['orders'],
  inventory: ['inventory', 'products', 'variants', 'menu'],
  prices: ['products', 'variants', 'menu', 'courses', 'kb'],
  appointments: ['appointments'],
  policies: ['docs', 'kb', 'website'],
  faqs: ['kb', 'website', 'docs'],
  docs: ['docs', 'website'],
  descriptions: ['products', 'kb', 'website']
};

const FRESHNESS_RULES = {
  orders: 'live',
  inventory: 'live',
  prices: 'live',
  appointments: 'live',
  policies: 'cached',
  faqs: 'cached',
  docs: 'cached',
  descriptions: 'cached'
};

function resolveAuthoritativeSources(topic, connectors = [], customPriority = {}) {
  const order = customPriority[topic] || DEFAULT_AUTHORITY_ORDER[topic] || ['products', 'docs', 'website'];
  const enabled = connectors.filter(c => c && c.enabled !== false);
  const ranked = [];
  for (const cap of order) {
    for (const conn of enabled) {
      if (conn.capability === cap && !ranked.includes(conn)) {
        ranked.push(conn);
      }
    }
  }
  return {
    topic,
    freshness: FRESHNESS_RULES[topic] || 'cached',
    sources: ranked,
    primary: ranked[0] || null
  };
}

/**
 * Detects numeric conflicts between two sources for the same entity (e.g. price mismatch).
 * Returns `{ conflict: true, values }` instead of silently blending contradictory figures.
 */
function detectPriceConflict(candidates = []) {
  const valid = candidates.filter(c => c && Number.isFinite(Number(c.price)) && c.source);
  if (valid.length < 2) return { conflict: false, chosen: valid[0] || null };
  const unique = [...new Set(valid.map(v => Number(v.price)))];
  if (unique.length === 1) return { conflict: false, chosen: valid[0] };

  // Prefer higher-authority live source if explicitly marked authoritative
  const authoritative = valid.find(v => v.authoritative);
  if (authoritative) {
    return { conflict: true, resolvedByAuthority: true, chosen: authoritative, alternatives: valid.filter(v => v !== authoritative) };
  }
  return { conflict: true, resolvedByAuthority: false, chosen: null, alternatives: valid };
}

module.exports = {
  DEFAULT_AUTHORITY_ORDER,
  FRESHNESS_RULES,
  resolveAuthoritativeSources,
  detectPriceConflict
};
