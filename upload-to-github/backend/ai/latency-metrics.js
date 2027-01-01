'use strict';

/**
 * Bounded ring-buffer latency tracker separating customer-visible response time
 * into: planMs, retrievalMs, toolMs, modelMs, validationMs, and totalMs.
 * Zero PII stored — only aggregate millisecond timings.
 */

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

class LatencyMetrics {
  constructor(maxSamples = 500) {
    this.maxSamples = Math.max(20, Number(maxSamples) || 500);
    this.samples = [];
  }

  record({ planMs = 0, retrievalMs = 0, toolMs = 0, modelMs = 0, validationMs = 0, totalMs = 0, engine = 'lite' } = {}) {
    if (this.samples.length >= this.maxSamples) this.samples.shift();
    this.samples.push({
      planMs: Number(planMs) || 0,
      retrievalMs: Number(retrievalMs) || 0,
      toolMs: Number(toolMs) || 0,
      modelMs: Number(modelMs) || 0,
      validationMs: Number(validationMs) || 0,
      totalMs: Number(totalMs) || 0,
      engine: String(engine || 'lite')
    });
  }

  _statsFor(field) {
    if (!this.samples.length) return { p50: 0, p95: 0, p99: 0, avg: 0 };
    const vals = this.samples.map(s => s[field]).sort((a, b) => a - b);
    const sum = vals.reduce((a, b) => a + b, 0);
    return {
      p50: percentile(vals, 50),
      p95: percentile(vals, 95),
      p99: percentile(vals, 99),
      avg: Number((sum / vals.length).toFixed(2))
    };
  }

  getSummary() {
    return {
      sampleCount: this.samples.length,
      planMs: this._statsFor('planMs'),
      retrievalMs: this._statsFor('retrievalMs'),
      toolMs: this._statsFor('toolMs'),
      modelMs: this._statsFor('modelMs'),
      validationMs: this._statsFor('validationMs'),
      totalMs: this._statsFor('totalMs')
    };
  }
}

module.exports = { LatencyMetrics, percentile };
