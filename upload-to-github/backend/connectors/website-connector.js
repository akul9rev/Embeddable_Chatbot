'use strict';

const { BaseConnector } = require('./base-connector');
const { extractWebsiteOnboarding } = require('../url-inspector');
const { splitIntoChunks, rankChunks } = require('./docs-connector');

class WebsiteConnector extends BaseConnector {
  constructor(def = {}) {
    super({ ...def, type: 'website', capability: def.capability || 'website' });
    this.cache = null;
    this.cacheAt = 0;
  }

  async loadChunks() {
    const ttlMs = (Number(this.settings.cacheTtlSeconds) || 600) * 1000;
    const cacheKey = String(this.settings.url || '');
    if (this.cache && this.cacheUrl === cacheKey && Date.now() - this.cacheAt < ttlMs) return this.cache;

    if (Array.isArray(this.settings.pages)) {
      const chunks = [];
      for (const p of this.settings.pages) {
        const sub = splitIntoChunks(p.content || '', p.title || p.url || this.name);
        for (const c of sub) chunks.push({ ...c, sourceUrl: p.url || '' });
      }
      this.cache = chunks;
      this.cacheUrl = cacheKey;
      this.cacheAt = Date.now();
      return chunks;
    }

    if (!this.settings.url) return [];
    const { draftConfig } = await extractWebsiteOnboarding(this.settings.url, this.settings._testOptions || {});
    const kb = draftConfig.knowledgeBase || {};
    const combined = [
      kb.description,
      kb.pricing,
      kb.hours,
      kb.shippingPolicy,
      kb.returnPolicy,
      ...(kb.faqs || []).map(f => `## ${f.question}\n${f.answer}`)
    ].filter(Boolean).join('\n\n');

    const chunks = splitIntoChunks(combined, draftConfig.businessName || this.name).map(c => ({
      ...c,
      sourceUrl: this.settings.url
    }));
    this.cache = chunks;
    this.cacheUrl = cacheKey;
    this.cacheAt = Date.now();
    return chunks;
  }

  async testConnection() {
    const start = Date.now();
    try {
      const chunks = await this.loadChunks();
      return {
        ok: true,
        latencyMs: Date.now() - start,
        summary: `Connected — ${chunks.length} website passage(s) indexed.`
      };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: err.message };
    }
  }

  async query(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    const chunks = await this.loadChunks();
    const matches = rankChunks(chunks, params.query || '', Math.min(4, Number(params.limit) || 3));
    return {
      ok: true,
      connectorId: this.id,
      connectorName: this.name,
      connectorType: this.type,
      capability: this.capability,
      records: matches.map(m => ({ heading: m.heading || this.name, excerpt: m.text, sourceUrl: m.sourceUrl || '' })),
      totalMatched: matches.length,
      sources: matches.filter(m => m.sourceUrl).map(m => ({ label: m.heading || this.name, url: m.sourceUrl }))
    };
  }
}

module.exports = { WebsiteConnector };
