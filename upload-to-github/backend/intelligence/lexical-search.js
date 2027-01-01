'use strict';

/**
 * Pure JavaScript BM25 lexical search engine with exact identifier preservation,
 * Unicode normalization, conservative synonym expansion, and phrase boosts.
 */

const { singularize } = require('../connectors/json-connector');

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'as', 'into',
  'and', 'or', 'but', 'if', 'then', 'that', 'this', 'these', 'those',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'it', 'its', 'they', 'their',
  'do', 'does', 'did', 'have', 'has', 'had', 'can', 'could', 'will', 'would',
  'shall', 'should', 'may', 'might', 'what', 'which', 'who', 'whom', 'whose',
  'please', 'plz', 'pls', 'tell', 'show', 'give', 'me', 'about', 'ka', 'ki',
  'ke', 'hai', 'hain', 'ho', 'kya', 'ko', 'se', 'mein', 'par'
]);

const SYNONYM_GROUPS = [
  ['price', 'pricing', 'cost', 'rate', 'fee', 'fees', 'charge', 'charges', 'kitna', 'kitne', 'daam', 'kimat'],
  ['shipping', 'delivery', 'deliver', 'dispatch', 'courier', 'freight'],
  ['return', 'returns', 'refund', 'refunds', 'exchange', 'wapas'],
  ['hours', 'timing', 'timings', 'open', 'opening', 'close', 'schedule', 'samay'],
  ['location', 'address', 'located', 'place', 'pata', 'kahan'],
  ['contact', 'email', 'phone', 'call', 'reach', 'support', 'whatsapp'],
  ['book', 'booking', 'appointment', 'slot', 'schedule', 'reserve'],
  ['buy', 'purchase', 'order', 'shop'],
  ['jacket', 'jackets'],
  ['coat', 'coats', 'outerwear'],
  ['tee', 'tees', 'tshirt', 'tshirts', 'shirt', 'shirts'],
  ['bag', 'bags', 'tote', 'totes'],
  ['cheap', 'cheapest', 'affordable', 'budget', 'lowest', 'sasta'],
  ['expensive', 'priciest', 'costliest', 'highest', 'mehenga']
];

const SYNONYM_MAP = new Map();
for (const group of SYNONYM_GROUPS) {
  for (const term of group) {
    SYNONYM_MAP.set(term, group);
  }
}

function tokenize(text, { keepIdentifiers = true, removeStopWords = true } = {}) {
  const raw = String(text || '').normalize('NFKC').toLowerCase();
  const matches = raw.match(/[a-z0-9\u0900-\u097f]+(?:-[a-z0-9]+)*/g) || [];
  const out = [];
  for (const tok of matches) {
    const isId = keepIdentifiers && (/^[a-z]{2,4}-[a-z0-9-]+$/i.test(tok) || /\d/.test(tok));
    if (!isId && removeStopWords && STOP_WORDS.has(tok)) continue;
    if (tok.length < 2 && !/^\d+$/.test(tok)) continue;
    out.push(isId ? tok : singularize(tok));
  }
  return out;
}

class BM25Index {
  constructor({ k1 = 1.5, b = 0.75 } = {}) {
    this.k1 = k1;
    this.b = b;
    this.docs = [];
    this.docFreq = new Map();
    this.avgDocLen = 0;
  }

  addDocuments(documents = []) {
    this.docs = [];
    this.docFreq = new Map();
    let totalLen = 0;

    for (const doc of documents) {
      const text = `${doc.title || ''} ${doc.title || ''} ${doc.text || ''} ${(doc.tags || []).join(' ')}`;
      const tokens = tokenize(text);
      const tf = new Map();
      for (const tok of tokens) {
        tf.set(tok, (tf.get(tok) || 0) + 1);
      }
      for (const term of tf.keys()) {
        this.docFreq.set(term, (this.docFreq.get(term) || 0) + 1);
      }
      totalLen += tokens.length;
      this.docs.push({
        id: doc.id,
        doc,
        rawLower: `${doc.title || ''} ${doc.text || ''}`.toLowerCase(),
        tf,
        len: tokens.length || 1
      });
    }

    this.avgDocLen = this.docs.length > 0 ? totalLen / this.docs.length : 1;
  }

  search(query, { topK = 5, useSynonyms = true } = {}) {
    if (!this.docs.length) return [];
    const qRaw = String(query || '').toLowerCase().trim();
    const qTokens = tokenize(qRaw);
    if (!qTokens.length) return [];

    const N = this.docs.length;
    const expanded = [];
    const seen = new Set();

    for (const tok of qTokens) {
      if (!seen.has(tok)) {
        seen.add(tok);
        expanded.push({ term: tok, weight: 1.0 });
      }
      if (useSynonyms) {
        const group = SYNONYM_MAP.get(tok);
        if (group) {
          for (const syn of group) {
            const norm = singularize(syn);
            if (!seen.has(norm)) {
              seen.add(norm);
              expanded.push({ term: norm, weight: 0.45 });
            }
          }
        }
      }
    }

    const scored = [];
    for (const entry of this.docs) {
      let score = 0;
      let exactHits = 0;

      for (const { term, weight } of expanded) {
        const f = entry.tf.get(term) || 0;
        if (!f) continue;
        const df = this.docFreq.get(term) || 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const denom = f + this.k1 * (1 - this.b + this.b * (entry.len / this.avgDocLen));
        score += weight * idf * ((f * (this.k1 + 1)) / denom);
        if (weight === 1.0) exactHits += 1;
      }

      // Exact phrase boost
      if (qRaw.length >= 5 && entry.rawLower.includes(qRaw)) {
        score *= 1.5;
      }

      // Exact identifier/SKU boost
      const idMatch = qRaw.match(/\b([a-z]{2,4}-[a-z0-9-]+)\b/i);
      if (idMatch && entry.rawLower.includes(idMatch[1].toLowerCase())) {
        score += 4.0;
        exactHits += 1;
      }

      if (score > 0) {
        scored.push({
          id: entry.id,
          doc: entry.doc,
          score,
          exactHits,
          matchRatio: qTokens.length > 0 ? exactHits / qTokens.length : 0
        });
      }
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, topK);
  }
}

module.exports = { BM25Index, tokenize, STOP_WORDS };
