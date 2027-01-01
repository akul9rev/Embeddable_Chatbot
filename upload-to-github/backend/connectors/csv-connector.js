'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { BaseConnector } = require('./base-connector');
const { filterRecords, resolveSafeLocalPath } = require('./json-connector');
const { CatalogIndex, getCachedCatalog, setCachedCatalog } = require('./catalog-index');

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

function coerceValue(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

function parseCsvToRecords(csvText) {
  const lines = String(csvText || '').split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) return [];
  const headers = parseCsvRow(lines[0]).map(h => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length && rows.length < 10000; i += 1) {
    const vals = parseCsvRow(lines[i]);
    const rec = {};
    for (let j = 0; j < headers.length; j += 1) {
      if (!headers[j]) continue;
      rec[headers[j]] = coerceValue(vals[j] ?? '');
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

module.exports = { CsvConnector, parseCsvToRecords };
