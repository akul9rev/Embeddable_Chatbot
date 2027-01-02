'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { BaseConnector } = require('./base-connector');
const { filterRecords, resolveSafeLocalPath } = require('./json-connector');
const { CatalogIndex, getCachedCatalog, setCachedCatalog } = require('./catalog-index');

function sanitizeNumericField(value, { allowZero = true, allowNegative = false } = {}) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') {
    const t = value.trim();
    if (!t || /^(?:=|\+|-?infinity$|nan$)/i.test(t)) return null;
    if (!/^-?\d+(?:\.\d+)?$/.test(t)) return null;
    const n = Number(t);
    if (!Number.isFinite(n)) return null;
    if (!allowNegative && n < 0) return null;
    if (!allowZero && n === 0) return null;
    return n;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (!allowNegative && value < 0) return null;
    if (!allowZero && value === 0) return null;
    return value;
  }
  return null;
}

function parseCsvRow(line) {
  const cols = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

/**
 * RFC-4180 multiline-aware CSV splitter (handles quoted newlines and escaped `""`).
 */
function splitCsvLines(csvText) {
  const text = String(csvText || '');
  const rows = [];
  let row = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      row.push(cur.trim());
      cur = '';
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cur.trim());
      if (row.some(c => c !== '')) rows.push(row);
      row = [];
      cur = '';
    } else {
      cur += ch;
    }
  }
  row.push(cur.trim());
  if (row.some(c => c !== '')) rows.push(row);
  return rows;
}

function coerceValue(raw) {
  const low = String(raw ?? '').toLowerCase();
  if (low === 'true') return true;
  if (low === 'false') return false;
  // Preserve leading-zero SKUs/postal codes ("001234") and long IDs (>= 15 digits) as strings!
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) {
    const digits = raw.replace(/[^0-9]/g, '');
    if (digits.length < 15) return Number(raw);
  }
  return raw;
}

function isNumericCsvHeader(header) {
  const norm = String(header || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  return /(?:^|[_-\s])(?:price|mrp|cost|amount|rate|fee|stock|qty|quantity|inventory|rating|stars|discount|tax)(?:$|[_-\s])/.test(norm);
}

function sanitizeCsvCell(header, raw) {
  const val = coerceValue(raw);
  if (!isNumericCsvHeader(header)) return val;
  if (typeof val === 'number') {
    return sanitizeNumericField(val, { allowZero: true, allowNegative: false });
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed && /^(?:=|\+|@|-?\s*infinity$|nan$|-\s*(?:\d|[$₹€£¥]))/i.test(trimmed)) {
      return sanitizeNumericField(trimmed, { allowZero: true, allowNegative: false });
    }
  }
  return val;
}

function parseCsvToRecords(csvText) {
  const parsedRows = splitCsvLines(csvText);
  if (parsedRows.length < 2) return [];
  const headers = parsedRows[0].map(h => h.trim());
  const rows = [];
  for (let i = 1; i < parsedRows.length && rows.length < 10000; i += 1) {
    const vals = parsedRows[i];
    const rec = {};
    for (let j = 0; j < headers.length; j += 1) {
      if (!headers[j]) continue;
      rec[headers[j]] = sanitizeCsvCell(headers[j], vals[j] ?? '');
    }
    rows.push(rec);
  }
  return rows;
}

class CsvConnector extends BaseConnector {
  constructor(def = {}) {
    super({ ...def, type: 'csv' });
    this._cache = null; // { fingerprint, records, index } — invalidated on content hash or file mtime+size!
  }

  _loadWithIndex() {
    if (typeof this.settings.csvText === 'string') {
      const fp = `csv:${this.settings.csvText.length}:${crypto.createHash('sha256').update(this.settings.csvText).digest('hex').slice(0, 20)}`;
      const cached = getCachedCatalog(fp);
      if (cached) return { fingerprint: fp, ...cached };
      const records = parseCsvToRecords(this.settings.csvText);
      const index = records.length >= 20 ? new CatalogIndex(fp).build(records, fp) : null;
      return { fingerprint: fp, ...setCachedCatalog(fp, records, index) };
    }
    if (this.settings.filePath) {
      const safePath = resolveSafeLocalPath(this.settings.filePath);
      if (!fs.existsSync(safePath)) throw new Error('CSV dataset file not found.');
      const stat = fs.statSync(safePath);
      const fp = `csvfile:${safePath}::${stat.mtimeMs}::${stat.size}`;
      const cached = getCachedCatalog(fp);
      if (cached) return { fingerprint: fp, ...cached };
      const records = parseCsvToRecords(fs.readFileSync(safePath, 'utf8'));
      const index = records.length >= 20 ? new CatalogIndex(fp).build(records, fp) : null;
      return { fingerprint: fp, ...setCachedCatalog(fp, records, index) };
    }
    return { fingerprint: '', records: [], index: null };
  }

  getIndex() {
    try {
      return this._loadWithIndex().index;
    } catch {
      return null;
    }
  }

  loadRecords() {
    return this._loadWithIndex().records;
  }

  async testConnection() {
    const start = Date.now();
    try {
      const rows = this.loadRecords();
      return {
        ok: true,
        latencyMs: Date.now() - start,
        summary: `Connected — ${rows.length} CSV row(s) readable.`
      };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: err.message };
    }
  }

  async query(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    const { records: allRows, index } = this._loadWithIndex();
    const narrowed = index ? index.narrowCandidates(params) : null;
    const rows = narrowed !== null ? narrowed : allRows;
    const { records, totalMatched } = filterRecords(rows, params, this, context);
    return {
      ok: true,
      connectorId: this.id,
      connectorName: this.name,
      connectorType: this.type,
      capability: this.capability,
      records,
      totalMatched,
      sources: [{ label: this.name, type: 'csv' }]
    };
  }
}

module.exports = { CsvConnector, parseCsvToRecords, splitCsvLines, sanitizeNumericField };
