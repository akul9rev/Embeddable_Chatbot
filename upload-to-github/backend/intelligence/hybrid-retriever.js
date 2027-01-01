'use strict';

const { cosineSimilarity } = require('./embedding-service');
const { estimateConfidence } = require('./confidence-engine');
const { LruCache } = require('./cache-manager');

const RRF_K = 60;

/**
 * Hybrid Retriever combining BM25 lexical search and optional local semantic
 * embeddings via Reciprocal Rank Fusion (RRF).
 *
 * Uses a bounded LRU query cache for public knowledge retrieval (never used
 * for live inventory, orders, or authenticated customer lookups).
 */
class HybridRetriever {
  constructor(embeddingService = null) {
    this.embeddingService = embeddingService;
    this.indexes = new Map(); // configId -> KnowledgeIndex
    this.queryCache = new LruCache({ name: 'hybrid_retrieval', maxSize: 256, ttlMs: 5 * 60 * 1000 });
  }

  getIndex(config, KnowledgeIndexClass) {
    const id = String(config?.id || 'default');
    let idx = this.indexes.get(id);
    if (!idx) {
      idx = new KnowledgeIndexClass(id, this.embeddingService);
      this.indexes.set(id, idx);
    }
    const rebuilt = idx.ensureSynced(config);
    if (rebuilt) this.queryCache.invalidatePrefix(`${id}::`);
    return idx;
  }

  async retrieve(query, config, KnowledgeIndexClass, { topK = 4 } = {}) {
    const idx = this.getIndex(config, KnowledgeIndexClass);
    if (!idx.documents.length) return { hits: [], mode: 'lite', cached: false };

    const cacheKey = `${idx.configId}::${idx.contentHash}::${String(query || '').trim().toLowerCase()}`;
    const cached = this.queryCache.get(cacheKey);
    if (cached) return { ...cached, cached: true };

    const lexResults = idx.bm25.search(query, { topK: Math.max(8, topK * 2) });
    const hasVectors = await idx.ensureEmbeddings();
    let semResults = [];
    if (hasVectors) {
      const qVec = await this.embeddingService.embedOne(query, 'query');
      if (qVec) {
        semResults = idx.vectors
          .map((vec, i) => ({
            id: idx.documents[i].id,
            doc: idx.documents[i],
            score: cosineSimilarity(qVec, vec)
          }))
          .filter(r => r.score >= 0.72) // e5-small similarity floor
          .sort((a, b) => b.score - a.score)
          .slice(0, Math.max(8, topK * 2));
      }
    }

    // Reciprocal Rank Fusion
    const fused = new Map();
    const upsert = (id, doc) => {
      if (!fused.has(id)) {
        fused.set(id, { id, doc, rrfScore: 0, bm25Score: 0, semanticScore: 0, matchRatio: 0 });
      }
      return fused.get(id);
    };

    lexResults.forEach((r, rank) => {
      const entry = upsert(r.id, r.doc);
      entry.rrfScore += 1 / (RRF_K + rank + 1);
      entry.bm25Score = r.score;
      entry.matchRatio = r.matchRatio;
    });

    semResults.forEach((r, rank) => {
      const entry = upsert(r.id, r.doc);
      entry.rrfScore += 1 / (RRF_K + rank + 1);
      entry.semanticScore = r.score;
    });

    const hits = [...fused.values()]
      .sort((a, b) => b.rrfScore - a.rrfScore)
      .slice(0, topK)
      .map(h => ({
        ...h,
        confidence: estimateConfidence({
          source: 'knowledge',
          bm25Score: h.bm25Score,
          semanticScore: h.semanticScore,
          matchRatio: h.matchRatio
        })
      }));

    const out = { hits, mode: hasVectors ? 'smart' : 'lite', cached: false };
    this.queryCache.set(cacheKey, out);
    return out;
  }

  getStats() {
    return {
      indexedBusinesses: this.indexes.size,
      cache: this.queryCache.getStats()
    };
  }
}

module.exports = { HybridRetriever };
