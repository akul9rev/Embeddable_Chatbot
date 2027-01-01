'use strict';

const { cosineSimilarity } = require('./embedding-service');
const { estimateConfidence } = require('./confidence-engine');
const { LruCache } = require('./cache-manager');
const { tokenize } = require('./lexical-search');

const RRF_K = 60;

/**
 * Contextual compression: extracts the highest-overlap sentences from a long
 * chunk so cloud prompts stay compact without losing factual context.
 */
function compressPassage(text, query, maxChars = 420) {
  const raw = String(text || '').trim();
  if (raw.length <= maxChars) return raw;
  const qToks = new Set(tokenize(query));
  const sentences = raw.split(/(?<=[.!?])\s+/).filter(Boolean);
  if (sentences.length <= 1 || !qToks.size) return raw.slice(0, maxChars);

  const scored = sentences.map((s, idx) => {
    const toks = tokenize(s);
    const hits = toks.reduce((acc, t) => acc + (qToks.has(t) ? 1 : 0), 0);
    return { s, idx, hits };
  });
  const picked = scored
    .sort((a, b) => (b.hits - a.hits) || (a.idx - b.idx))
    .slice(0, 3)
    .sort((a, b) => a.idx - b.idx)
    .map(x => x.s)
    .join(' ');
  return (picked || raw).slice(0, maxChars);
}

/**
 * Query relaxation rewrite for bounded ONE-PASS corrective retrieval when the
 * initial query produced zero or low-confidence matches.
 */
function buildCorrectiveQuery(query) {
  const toks = tokenize(query, { removeStopWords: true });
  if (toks.length <= 1) return null;
  // Drop shortest/weakest filler-like word or keep top 2 informative tokens
  const sorted = toks.slice().sort((a, b) => b.length - a.length);
  const rewritten = sorted.slice(0, Math.max(2, toks.length - 1)).join(' ');
  return rewritten.toLowerCase() !== String(query || '').trim().toLowerCase() ? rewritten : null;
}

/**
 * Hybrid Retriever combining BM25 lexical search and optional local semantic
 * embeddings via Reciprocal Rank Fusion (RRF), plus:
 *   - Bounded LRU cache (public KB only — never live inventory/orders/PII)
 *   - In-flight request deduplication
 *   - Bounded 1-pass corrective retrieval on weak initial matches
 *   - Deduplication & contextual compression helper
 */
class HybridRetriever {
  constructor(embeddingService = null) {
    this.embeddingService = embeddingService;
    this.indexes = new Map(); // configId -> KnowledgeIndex
    this.queryCache = new LruCache({ name: 'hybrid_retrieval', maxSize: 256, ttlMs: 5 * 60 * 1000 });
    this.inFlight = new Map(); // cacheKey -> Promise
    this.dedupHits = 0;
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

  async _runSearchOnce(idx, query, topK) {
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

    // Reciprocal Rank Fusion + document hash deduplication
    const fused = new Map();
    const seenDocHashes = new Set();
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

    const hits = [];
    for (const h of [...fused.values()].sort((a, b) => b.rrfScore - a.rrfScore)) {
      const dh = h.doc.docHash || h.id;
      if (seenDocHashes.has(dh)) continue;
      seenDocHashes.add(dh);
      hits.push({
        ...h,
        confidence: estimateConfidence({
          source: 'knowledge',
          bm25Score: h.bm25Score,
          semanticScore: h.semanticScore,
          matchRatio: h.matchRatio
        })
      });
      if (hits.length >= topK) break;
    }

    return { hits, mode: hasVectors ? 'smart' : 'lite' };
  }

  async retrieve(query, config, KnowledgeIndexClass, { topK = 4, corrective = true } = {}) {
    const idx = this.getIndex(config, KnowledgeIndexClass);
    if (!idx.documents.length) return { hits: [], mode: 'lite', cached: false, corrected: false };

    const activeMode = this.embeddingService?.getActiveProfile?.() === 'smart' ? 'smart' : 'lite';
    const cacheKey = `${idx.configId}::${idx.contentHash}::${activeMode}::${topK}::${String(query || '').trim().toLowerCase()}`;
    const cached = this.queryCache.get(cacheKey);
    if (cached) return { ...cached, cached: true };

    // Request deduplication for concurrent identical queries
    if (this.inFlight.has(cacheKey)) {
      this.dedupHits += 1;
      const shared = await this.inFlight.get(cacheKey);
      return { ...shared, cached: true, deduplicated: true };
    }

    const work = (async () => {
      let { hits, mode } = await this._runSearchOnce(idx, query, topK);
      let corrected = false;

      // Bounded 1-pass corrective retrieval when initial results are empty/low-confidence
      if (corrective && (!hits.length || hits[0].confidence.level === 'low')) {
        const retryQuery = buildCorrectiveQuery(query);
        if (retryQuery) {
          const retry = await this._runSearchOnce(idx, retryQuery, topK);
          if (retry.hits.length && (!hits.length || retry.hits[0].rrfScore > hits[0].rrfScore)) {
            hits = retry.hits;
            mode = retry.mode;
            corrected = true;
          }
        }
      }

      const out = { hits, mode, cached: false, corrected };
      this.queryCache.set(cacheKey, out);
      return out;
    })();

    this.inFlight.set(cacheKey, work);
    try {
      return await work;
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }

  getStats() {
    return {
      indexedBusinesses: this.indexes.size,
      dedupHits: this.dedupHits,
      cache: this.queryCache.getStats()
    };
  }
}

module.exports = { HybridRetriever, compressPassage, buildCorrectiveQuery };
