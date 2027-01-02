'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { BaseConnector, tokenizeSimple } = require('./base-connector');
const { resolveSafeLocalPath } = require('./json-connector');

const CHUNK_SIZE = 700;
const CHUNK_OVERLAP = 120;
const MAX_PARENT_CHARS = 1600;

const DOC_STOP_WORDS = new Set([
  'the', 'is', 'at', 'which', 'on', 'a', 'an', 'and', 'or', 'to', 'of', 'in',
  'for', 'with', 'about', 'can', 'you', 'your', 'me', 'my', 'do', 'does', 'how',
  'what', 'when', 'where', 'who', 'why', 'are', 'have', 'has', 'it', 'this',
  'that', 'from', 'by', 'as', 'be', 'will', 'work', 'works'
]);

function splitIntoChunks(text, sourceLabel = 'Document', { version = '1' } = {}) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return [];

  // Parent-child contextual chunking: split on Markdown headings for coherent
  // parent sections, slice oversized sections into overlapping child chunks,
  // and deduplicate identical normalized chunks.
  const sections = raw.split(/\n(?=#{1,3}\s+)/);
  const chunks = [];
  const seenHashes = new Set();

  for (let secIdx = 0; secIdx < sections.length; secIdx += 1) {
    const sec = sections[secIdx];
    const headingMatch = sec.match(/^#{1,3}\s+([^\n]+)/);
    const heading = headingMatch ? headingMatch[1].trim() : '';
    const cleaned = sec.replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;

    const parentId = `${sourceLabel}::sec_${secIdx}`;

    const pushUnique = (sliceText, chunkIdx, windowStart = 0) => {
      const normHash = crypto.createHash('sha256').update(sliceText.toLowerCase()).digest('hex').slice(0, 16);
      if (seenHashes.has(normHash)) return;
      seenHashes.add(normHash);
      // Center parentText around the child chunk so deep passages always remain inside parentText
      let parentText;
      if (cleaned.length <= MAX_PARENT_CHARS) {
        parentText = cleaned;
      } else {
        const pStart = Math.max(0, windowStart - 450);
        const pEnd = Math.min(cleaned.length, pStart + MAX_PARENT_CHARS);
        const adjStart = Math.max(0, pEnd - MAX_PARENT_CHARS);
        parentText = cleaned.slice(adjStart, pEnd).trim();
      }
      chunks.push({
        text: sliceText,
        heading,
        source: sourceLabel,
        parentId,
        parentText,
        chunkIndex: chunkIdx,
        version: String(version)
      });
    };

    if (cleaned.length <= CHUNK_SIZE) {
      pushUnique(cleaned, 0, 0);
      continue;
    }

    let start = 0;
    let cIdx = 0;
    while (start < cleaned.length && chunks.length < 200) {
      const slice = cleaned.slice(start, start + CHUNK_SIZE).trim();
      if (slice) pushUnique(slice, cIdx++, start);
      if (start + CHUNK_SIZE >= cleaned.length) break;
      start += CHUNK_SIZE - CHUNK_OVERLAP;
    }
  }
  return chunks;
}

function escapeDocRe(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rankChunks(chunks, query, topK = 3) {
  const tokens = tokenizeSimple(query).filter(t => !DOC_STOP_WORDS.has(t));
  if (!tokens.length || !chunks.length) return [];

  const scored = chunks.map(ch => {
    const hay = `${ch.heading || ''} ${ch.text}`.toLowerCase();
    const headHay = String(ch.heading || '').toLowerCase();
    let score = 0;
    let hits = 0;
    for (const t of tokens) {
      const wordRe = new RegExp(`(?:^|[^a-z0-9])${escapeDocRe(t)}(?:$|[^a-z0-9])`, 'gi');
      const headRe = new RegExp(`(?:^|[^a-z0-9])${escapeDocRe(t)}(?:$|[^a-z0-9])`, 'i');
      if (headRe.test(headHay)) {
        score += 4.0;
        hits += 1;
      } else {
        const matches = hay.match(wordRe);
        if (matches && matches.length > 0) {
          // Count bounded term frequency (BM25-lite saturation) on WHOLE word boundaries
          // so "ram" never matches "program" or "diagram"!
          const freq = Math.min(3, matches.length);
          score += 1.5 + (freq - 1) * 0.6;
          hits += 1;
        } else if (t.length >= 5) {
          const stemRe = new RegExp(`(?:^|[^a-z0-9])${escapeDocRe(t.slice(0, 5))}`, 'i');
          if (stemRe.test(hay)) {
            score += 0.9;
            hits += 1;
          }
        }
      }
    }
    return { ...ch, score, hits };
  });

  return scored
    .filter(c => c.hits > 0 && c.score >= 1.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

async function extractPdfTextFromBuffer(buffer) {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const data = new Uint8Array(buffer);
  const pdf = await getDocumentProxy(data);
  const { totalPages, text } = await extractText(pdf, { mergePages: true });
  return { totalPages, text: String(text || '').trim() };
}

class DocsConnector extends BaseConnector {
  constructor(def = {}) {
    super({ ...def, type: 'docs', capability: def.capability || 'docs' });
  }

  async loadChunks() {
    if (typeof this.settings.text === 'string' && this.settings.text.trim()) {
      return splitIntoChunks(this.settings.text, this.name);
    }
    if (Array.isArray(this.settings.chunks)) {
      return this.settings.chunks;
    }
    if (this.settings.filePath) {
      const safePath = resolveSafeLocalPath(this.settings.filePath);
      if (!fs.existsSync(safePath)) throw new Error('Documentation file not found.');
      const ext = path.extname(safePath).toLowerCase();
      if (ext === '.pdf') {
        const buffer = fs.readFileSync(safePath);
        const { text, totalPages } = await extractPdfTextFromBuffer(buffer);
        if (!text) throw new Error('PDF contains no selectable text (scanned PDFs require OCR).');
        return splitIntoChunks(text, `${this.name} (${totalPages}p PDF)`);
      }
      const text = fs.readFileSync(safePath, 'utf8');
      return splitIntoChunks(text, path.basename(safePath));
    }
    return [];
  }

  async testConnection() {
    const start = Date.now();
    try {
      const chunks = await this.loadChunks();
      return {
        ok: true,
        latencyMs: Date.now() - start,
        summary: `Connected — ${chunks.length} searchable passage(s) indexed.`
      };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: err.message };
    }
  }

  async query(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    const chunks = await this.loadChunks();
    const matches = rankChunks(chunks, params.query || '', Math.min(5, Number(params.limit) || 3));
    return {
      ok: true,
      connectorId: this.id,
      connectorName: this.name,
      connectorType: this.type,
      capability: this.capability,
      records: matches.map(m => ({
        heading: m.heading || this.name,
        excerpt: m.text,
        source: m.source || this.name,
        score: Number(m.score.toFixed(2))
      })),
      totalMatched: matches.length,
      sources: matches.map(m => ({ label: m.heading || m.source || this.name, url: m.sourceUrl || '' }))
    };
  }
}

module.exports = {
  DocsConnector,
  splitIntoChunks,
  rankChunks,
  extractPdfTextFromBuffer
};
