'use strict';

/**
 * Lightweight In-Memory Inverted & Sorted-Price Index for static/file-backed
 * local catalogs (JSON / CSV).
 *
 * Separates stable lookup structures (SKU, category, brand, token postings,
 * sorted price array for binary-search range narrowing) from mutable remote
 * sources — NEVER used to cache live REST/PostgreSQL prices or stock!
 *
 * Automatically invalidated whenever the backing source fingerprint
 * (e.g. file mtime+size or inline text hash) changes.
 */

const { tokenizeSimple } = require('./base-connector');

function normalizeToken(tok) {
  const s = String(tok || '').toLowerCase();
  if (s.length <= 3) return s;
  if (s.endsWith('ies')) return s.slice(0, -3) + 'y';
  if (s.endsWith('es') && /(ches|shes|xes|sses)$/.test(s)) return s.slice(0, -2);
  if (s.endsWith('s') && !s.endsWith('ss')) return s.slice(0, -1);
  return s;
}

function lowerBound(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].price < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].price <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

class CatalogIndex {
  constructor(fingerprint = '') {
    this.fingerprint = fingerprint;
    this.records = [];
    this.bySku = new Map(); // skuLower -> rowIdx
    this.byCategory = new Map(); // catLower -> number[]
    this.byBrand = new Map(); // brandLower -> number[]
    this.postings = new Map(); // token -> number[]
    this.sortedPrices = []; // { price: number, idx: number }[]
    this.sortedNames = []; // { idx, name, nameLow, len }[] sorted longest-first
    this.buildMs = 0;
    this.stats = { skuHits: 0, narrowCalls: 0, tokenLookupCalls: 0 };
  }

  build(records = [], fingerprint = '') {
    const start = Date.now();
    this.fingerprint = fingerprint;
    this.records = records;
    this.bySku.clear();
    this.byCategory.clear();
    this.byBrand.clear();
    this.postings.clear();
    this.sortedPrices = [];
    this.sortedNames = [];

    const addPosting = (map, key, idx) => {
      if (!key) return;
      let list = map.get(key);
      if (!list) { list = []; map.set(key, list); }
      list.push(idx);
    };

    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (!r || typeof r !== 'object') continue;

      const sku = String(r.sku || '').trim().toLowerCase();
      if (sku) this.bySku.set(sku, i);
      const id = String(r.id || '').trim().toLowerCase();
      if (id && !this.bySku.has(id)) this.bySku.set(id, i);

      const cat = String(r.category || '').trim().toLowerCase();
      if (cat) {
        addPosting(this.byCategory, cat, i);
        const sCat = normalizeToken(cat);
        if (sCat !== cat) addPosting(this.byCategory, sCat, i);
      }

      const brand = String(r.brand || '').trim().toLowerCase();
      if (brand) addPosting(this.byBrand, brand, i);

      const nameStr = String(r.name || r.dish || r.title || '').trim();
      if (nameStr.length >= 3) {
        this.sortedNames.push({ idx: i, name: nameStr, nameLow: nameStr.toLowerCase(), len: nameStr.length });
      }

      const rawPrice = r.price;
      let price = NaN;
      if (typeof rawPrice === 'number') {
        price = Number.isFinite(rawPrice) ? rawPrice : NaN;
      } else if (rawPrice !== null && rawPrice !== undefined) {
        const stripped = String(rawPrice)
          .replace(/\b(?:rs\.?|inr|usd|eur|gbp|aud|cad|aed)\b/gi, '')
          .replace(/[₹$€£,\s]/g, '');
        const pm = stripped.match(/-?\d+(?:\.\d+)?/);
        price = pm ? Number(pm[0]) : NaN;
      }
      if (Number.isFinite(price) && price >= 0) {
        this.sortedPrices.push({ price, idx: i });
      }

      const text = `${r.name || r.dish || r.title || ''} ${cat} ${brand} ${sku}`;
      const seen = new Set();
      for (const tok of tokenizeSimple(text)) {
        const norm = normalizeToken(tok);
        if (tok.length >= 2 && !seen.has(tok)) {
          seen.add(tok);
          addPosting(this.postings, tok, i);
        }
        if (norm.length >= 2 && !seen.has(norm)) {
          seen.add(norm);
          addPosting(this.postings, norm, i);
        }
      }
    }

    this.sortedPrices.sort((a, b) => a.price - b.price);
    this.sortedNames.sort((a, b) => b.len - a.len);
    this.buildMs = Date.now() - start;
    return this;
  }

  /**
   * Returns candidate records whose name/SKU/brand matches at least one rare
   * informative token from the user's message — drops 9,999-row linear name
   * scans down to a handful of candidates in sub-millisecond time!
   */
  findCandidatesForText(text) {
    this.stats.tokenLookupCalls += 1;
    if (!this.records.length) return [];
    const tokens = tokenizeSimple(text)
      .filter(t => t.length >= 2)
      .map(t => [t, normalizeToken(t)])
      .flat();
    const uniqueToks = [...new Set(tokens)];
    if (!uniqueToks.length) return [];

    // Collect posting lists sorted smallest-first; stop once we have strong rare hits
    const postingLists = [];
    for (const tok of uniqueToks) {
      const list = this.postings.get(tok);
      if (list && list.length > 0) postingLists.push({ tok, list });
    }
    if (!postingLists.length) return [];

    // Pick tokens that actually narrow the catalog (intersecting multi-token rare hits
    // when available, or union of rare tokens for comparisons like "Lamp 1 and Lamp 9998"!)
    const rareIds = new Set();
    for (const { list } of postingLists) {
      // Skip ubiquitous stopwords / generic category words that match > 50% of catalog
      if (list.length > Math.max(25, this.records.length * 0.5)) continue;
      for (const idx of list) rareIds.add(idx);
    }
    if (rareIds.size > 0) {
      return [...rareIds].map(i => this.records[i]);
    }
    // Fallback: smallest posting list when every token was common (e.g. short catalog)
    postingLists.sort((a, b) => a.list.length - b.list.length);
    return postingLists[0].list.slice(0, 200).map(i => this.records[i]);
  }

  /**
   * Returns a narrowed candidate record subset using SKU / price range /
   * brand postings. Falls back cleanly to null (caller scans full array) when
   * no selective index filter applies.
   */
  narrowCandidates(params = {}) {
    this.stats.narrowCalls += 1;
    if (!this.records.length) return [];

    // 1. O(1) exact SKU lookup
    if (params.sku) {
      this.stats.skuHits += 1;
      const idx = this.bySku.get(String(params.sku).trim().toLowerCase());
      return idx !== undefined ? [this.records[idx]] : [];
    }

    const sets = [];

    // 2. O(log n) sorted price-range narrowing (skip single range when logical OR/NOT filterExpr is active!)
    const hasFilterExpr = Boolean(params.filterExpr && typeof params.filterExpr === 'object');
    const hasMin = !hasFilterExpr && params.minPrice !== null && params.minPrice !== undefined && params.minPrice !== '' && Number.isFinite(Number(params.minPrice));
    const hasMax = !hasFilterExpr && params.maxPrice !== null && params.maxPrice !== undefined && params.maxPrice !== '' && Number.isFinite(Number(params.maxPrice));
    if ((hasMin || hasMax) && this.sortedPrices.length > 0) {
      const lo = hasMin
        ? (params.minPriceInclusive === false ? upperBound(this.sortedPrices, Number(params.minPrice)) : lowerBound(this.sortedPrices, Number(params.minPrice)))
        : 0;
      const hi = hasMax
        ? (params.maxPriceInclusive === false ? lowerBound(this.sortedPrices, Number(params.maxPrice)) : upperBound(this.sortedPrices, Number(params.maxPrice)))
        : this.sortedPrices.length;
      const span = hi - lo;
      // Only materialize range slice when it meaningfully shrinks the dataset
      if (span <= this.records.length * 0.65) {
        const rangeIndices = [];
        for (let i = lo; i < hi; i++) rangeIndices.push(this.sortedPrices[i].idx);
        sets.push(rangeIndices);
      }
    }

    // 3. Exact brand lookup (only when exact match exists)
    if (params.brand) {
      const list = this.byBrand.get(String(params.brand).trim().toLowerCase());
      if (list && list.length <= this.records.length * 0.65) {
        sets.push(list);
      }
    }

    // Note: Do NOT narrow substring-capable `params.query` with exact-token postings,
    // because filterRecords() supports partial substring matches (e.g. "wire" -> "wireless").
    // SKU, sorted-price range, and brand postings are exact and never cause false negatives.

    if (!sets.length) return null; // caller does normal scan

    // Pick smallest candidate set first, intersect with any remaining sets
    sets.sort((a, b) => a.length - b.length);
    let current = sets[0];
    for (let s = 1; s < sets.length; s++) {
      const allow = new Set(sets[s]);
      current = current.filter(i => allow.has(i));
      if (!current.length) return [];
    }

    return current.map(i => this.records[i]);
  }
}

const _sharedIndexCache = new Map(); // fingerprint -> { records, index } (bounded, static/file-backed ONLY!)
const MAX_SHARED_INDEXES = 32;

function getCachedCatalog(fingerprint) {
  const entry = _sharedIndexCache.get(fingerprint);
  if (!entry) return null;
  // Refresh LRU order
  _sharedIndexCache.delete(fingerprint);
  _sharedIndexCache.set(fingerprint, entry);
  return entry;
}

function setCachedCatalog(fingerprint, records, index) {
  if (_sharedIndexCache.has(fingerprint)) _sharedIndexCache.delete(fingerprint);
  while (_sharedIndexCache.size >= MAX_SHARED_INDEXES) {
    _sharedIndexCache.delete(_sharedIndexCache.keys().next().value);
  }
  _sharedIndexCache.set(fingerprint, { records, index });
  return { records, index };
}

function clearSharedCatalogCache() {
  _sharedIndexCache.clear();
}

module.exports = {
  CatalogIndex,
  lowerBound,
  upperBound,
  getCachedCatalog,
  setCachedCatalog,
  clearSharedCatalogCache
};
