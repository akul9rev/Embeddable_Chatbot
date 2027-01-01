'use strict';

const crypto = require('node:crypto');
const { BM25Index } = require('./lexical-search');

/**
 * Isolated per-business knowledge index with SHA-256 content-hash invalidation.
 * Supports fast BM25 lexical search immediately and optional precomputed
 * semantic embeddings when EmbeddingService is ready (Smart mode).
 */
class KnowledgeIndex {
  constructor(configId, embeddingService = null) {
    this.configId = String(configId || 'default');
    this.embeddingService = embeddingService;
    this.contentHash = '';
    this.documents = [];
    this.bm25 = new BM25Index();
    this.vectors = []; // parallel Float32Array[] when smart mode ready
    this.vectorHash = '';
    this.lastBuildMs = 0;
  }

  static extractDocuments(config = {}) {
    const kb = config.knowledgeBase || {};
    const docs = [];

    if (kb.description) {
      docs.push({ id: 'kb_desc', kind: 'overview', title: config.businessName || 'About', text: kb.description, sourceLabel: 'Business Overview' });
    }
    if (kb.pricing) {
      docs.push({ id: 'kb_pricing', kind: 'pricing', title: 'Pricing', text: kb.pricing, sourceLabel: 'Pricing' });
    }
    if (kb.hours) {
      docs.push({ id: 'kb_hours', kind: 'hours', title: 'Opening Hours', text: kb.hours, sourceLabel: 'Opening Hours' });
    }
    if (kb.location || config.location) {
      docs.push({ id: 'kb_location', kind: 'location', title: 'Location', text: kb.location || config.location, sourceLabel: 'Location' });
    }
    if (kb.shippingPolicy) {
      docs.push({ id: 'kb_shipping', kind: 'shipping', title: 'Shipping Policy', text: kb.shippingPolicy, sourceLabel: 'Shipping Policy' });
    }
    if (kb.returnPolicy) {
      docs.push({ id: 'kb_returns', kind: 'returns', title: 'Return Policy', text: kb.returnPolicy, sourceLabel: 'Return Policy' });
    }
    if (kb.refundPolicy) {
      docs.push({ id: 'kb_refunds', kind: 'returns', title: 'Refund Policy', text: kb.refundPolicy, sourceLabel: 'Refund Policy' });
    }
    if (Array.isArray(kb.services) && kb.services.length) {
      docs.push({ id: 'kb_services', kind: 'services', title: 'Services', text: kb.services.join('. '), sourceLabel: 'Services' });
    }
    if (Array.isArray(kb.products)) {
      kb.products.forEach((p, idx) => {
        if (!p || !p.name) return;
        docs.push({
          id: `kb_prod_${idx}`,
          kind: 'product',
          title: p.name,
          text: `${p.name} ${p.price || ''} ${p.description || ''}`.trim(),
          sourceLabel: p.name
        });
      });
    }
    if (Array.isArray(kb.faqs)) {
      kb.faqs.forEach((faq, idx) => {
        if (!faq || !faq.question || !faq.answer) return;
        if (faq.approved === false) return;
        docs.push({
          id: faq.id || `kb_faq_${idx}`,
          kind: 'faq',
          title: faq.question,
          text: faq.answer,
          answer: faq.answer,
          sourceLabel: faq.sourceUrl || 'Approved FAQ'
        });
      });
    }
    return docs;
  }

  ensureSynced(config = {}) {
    const docs = KnowledgeIndex.extractDocuments(config);
    const hash = crypto.createHash('sha256').update(JSON.stringify(docs)).digest('hex').slice(0, 16);
    if (hash === this.contentHash) return false;

    const start = Date.now();
    this.documents = docs;
    this.bm25.addDocuments(docs);
    this.contentHash = hash;
    this.vectors = [];
    this.vectorHash = '';
    this.lastBuildMs = Date.now() - start;
    return true;
  }

  async ensureEmbeddings() {
    if (!this.embeddingService || !this.documents.length) return false;
    if (this.vectorHash === this.contentHash && this.vectors.length === this.documents.length) return true;
    const ready = await this.embeddingService.ensureLoaded({ allowDownload: false });
    if (!ready) return false;

    const texts = this.documents.map(d => `${d.title}. ${d.text}`);
    const vecs = await this.embeddingService.embed(texts, 'passage');
    if (!vecs || vecs.length !== this.documents.length) return false;
    this.vectors = vecs;
    this.vectorHash = this.contentHash;
    return true;
  }
}

module.exports = { KnowledgeIndex };
