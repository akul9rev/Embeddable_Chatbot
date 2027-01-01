'use strict';

/**
 * Bounded LRU cache with TTL and hit/miss counters for public, non-sensitive
 * retrieval results & precomputed query embeddings.
 *
 * SECURITY: Never cache inventory mutations, order lookups, or customer-scoped responses.
 */
class LruCache {
  constructor({ maxSize = 256, ttlMs = 5 * 60 * 1000, name = 'cache' } = {}) {
    this.name = name;
    this.maxSize = Math.max(8, Number(maxSize) || 256);
    this.ttlMs = Math.max(1000, Number(ttlMs) || 5 * 60 * 1000);
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (Date.now() > entry.expiresAt) {
      this.map.delete(key);
      this.misses += 1;
      return undefined;
    }
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  set(key, value, ttlMs = this.ttlMs) {
    if (this.map.has(key)) this.map.delete(key);
    while (this.map.size >= this.maxSize) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  invalidatePrefix(prefix) {
    for (const k of [...this.map.keys()]) {
      if (String(k).startsWith(prefix)) this.map.delete(k);
    }
  }

  clear() {
    this.map.clear();
  }

  getStats() {
    const total = this.hits + this.misses;
    return {
      name: this.name,
      size: this.map.size,
      maxSize: this.maxSize,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Number(((this.hits / total) * 100).toFixed(1)) : 0
    };
  }
}

module.exports = { LruCache };
