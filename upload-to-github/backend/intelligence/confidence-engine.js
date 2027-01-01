'use strict';

/**
 * Heuristic confidence estimator for offline retrieval & ranking.
 *
 * NOTE: Scores represent normalized retrieval confidence (0–1) for routing/fallback
 * thresholds — NOT calibrated probabilities of factual correctness.
 */

function estimateConfidence({ source, exactMatch = false, bm25Score = 0, semanticScore = 0, matchRatio = 0, recordCount = 0 } = {}) {
  if (exactMatch) return { score: 0.96, level: 'high', reason: 'exact_entity_match' };
  if (source === 'structured') {
    return recordCount > 0
      ? { score: 0.93, level: 'high', reason: 'structured_filter_match' }
      : { score: 0.88, level: 'high', reason: 'verified_empty_result' };
  }

  const lexNorm = Math.min(1, bm25Score / 5.5);
  const semNorm = Math.max(0, Math.min(1, (semanticScore - 0.68) / 0.25)); // e5-small cosine sits ~0.70–0.94
  const combined = semanticScore > 0
    ? 0.45 * semNorm + 0.35 * lexNorm + 0.2 * matchRatio
    : 0.65 * lexNorm + 0.35 * matchRatio;

  const score = Number(Math.max(0, Math.min(0.95, combined)).toFixed(3));
  const level = score >= 0.58 ? 'high' : score >= 0.36 ? 'medium' : 'low';
  return { score, level, reason: semanticScore > 0 ? 'hybrid_rrf' : 'lexical_bm25' };
}

module.exports = { estimateConfidence };
