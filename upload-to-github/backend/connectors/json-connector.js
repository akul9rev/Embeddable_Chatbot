'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { BaseConnector, tokenizeSimple, projectRecord } = require('./base-connector');

const ALLOWED_DATA_ROOT = path.resolve(__dirname, '..', '..', 'data');

function resolveSafeLocalPath(filePath) {
  const resolved = path.resolve(ALLOWED_DATA_ROOT, String(filePath || ''));
  if (!resolved.startsWith(ALLOWED_DATA_ROOT + path.sep)) {
    throw new Error('Connector file path must stay inside the allowed data directory.');
  }
  return resolved;
}

function parsePriceValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const cleaned = String(value ?? '').replace(/[^0-9.]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function filterRecords(records, params = {}, connector, context = {}) {
  let rows = records.slice();

  // Strict customer-level isolation for authenticated connectors
  if (connector.requiresCustomerAuth) {
    const cidField = connector.customerIdField || 'customerId';
    const targetCustomer = String(context.verifiedCustomerId || '');
    rows = rows.filter(r => String(r[cidField] || '') === targetCustomer);
  }

  // Exact lookup (SKU / Order ID)
  if (params.sku) {
    const sku = String(params.sku).trim().toLowerCase();
    rows = rows.filter(r => String(r.sku || r.id || '').toLowerCase() === sku);
  }
  if (params.orderId) {
    const oid = String(params.orderId).trim().toLowerCase();
    rows = rows.filter(r => String(r.orderId || r.id || '').toLowerCase() === oid);
  }

  // Category filter
  if (params.category) {
    const cat = String(params.category).trim().toLowerCase();
    rows = rows.filter(r => String(r.category || '').toLowerCase().includes(cat));
  }

  // Dietary filter (restaurant menus)
  if (params.dietary) {
    const diet = String(params.dietary).trim().toLowerCase();
    rows = rows.filter(r => {
      const val = String(r.dietary || r.tags || '').toLowerCase();
      if (diet === 'veg' || diet === 'vegetarian') return val.includes('veg') && !val.includes('non-veg');
      return val.includes(diet);
    });
  }

  // Date filter (appointments)
  if (params.date) {
    const dateStr = String(params.date).trim().toLowerCase();
    rows = rows.filter(r => String(r.date || r.day || '').toLowerCase().includes(dateStr));
  }

  // Budget / price range filters
  if (Number.isFinite(Number(params.maxPrice)) && params.maxPrice !== null && params.maxPrice !== '') {
    const maxP = Number(params.maxPrice);
    rows = rows.filter(r => {
      const p = parsePriceValue(r.price);
      return p !== null && p <= maxP;
    });
  }
  if (Number.isFinite(Number(params.minPrice)) && params.minPrice !== null && params.minPrice !== '') {
    const minP = Number(params.minPrice);
    rows = rows.filter(r => {
      const p = parsePriceValue(r.price);
      return p !== null && p >= minP;
    });
  }

  // Inventory filter
  if (params.inStockOnly) {
    rows = rows.filter(r => {
      if (typeof r.inStock === 'boolean') return r.inStock;
      if (typeof r.available === 'boolean') return r.available;
      if (typeof r.stock === 'number') return r.stock > 0;
      if (typeof r.quantity === 'number') return r.quantity > 0;
      return true;
    });
  }

  // Keyword relevance scoring
  const queryTokens = tokenizeSimple(params.query || '').filter(
    t => !['under', 'below', 'less', 'than', 'above', 'over', 'between', 'price', 'show', 'find', 'have', 'what', 'with', 'your', 'menu', 'stock', 'available', 'item', 'items', 'product', 'products', 'dish', 'dishes', 'order', 'slot', 'slots', 'for', 'the', 'and', 'any', 'are', 'you', 'can', 'get', 'list', 'give', 'me', 'all', 'inr', 'usd', 'rs'].includes(t)
  );

  if (queryTokens.length > 0) {
    const scored = rows.map(r => {
      const hay = JSON.stringify(projectRecord(r, connector.allowedFields)).toLowerCase();
      let score = 0;
      for (const t of queryTokens) {
        if (hay.includes(t)) score += 2;
        else if (t.length >= 4 && hay.includes(t.slice(0, 4))) score += 1;
      }
      return { r, score };
    });
    const matched = scored.filter(s => s.score > 0).sort((a, b) => b.score - a.score);
    // Keep filtered rows if a structured filter (price/dietary/date) already narrowed them down
    if (matched.length > 0) {
      rows = matched.map(s => s.r);
    } else if (!params.maxPrice && !params.minPrice && !params.category && !params.dietary && !params.date && !params.orderId && !params.sku) {
      rows = [];
    }
  }

  const limit = Math.min(20, Math.max(1, Number(params.limit) || 6));
  const projected = rows.slice(0, limit).map(r => projectRecord(r, connector.allowedFields));
  return { records: projected, totalMatched: rows.length };
}

class JsonConnector extends BaseConnector {
  constructor(def = {}) {
    super({ ...def, type: 'json' });
  }

  loadRecords() {
    if (Array.isArray(this.settings.records)) {
      return this.settings.records;
    }
    if (this.settings.filePath) {
      const safePath = resolveSafeLocalPath(this.settings.filePath);
      if (!fs.existsSync(safePath)) throw new Error('JSON dataset file not found.');
      const parsed = JSON.parse(fs.readFileSync(safePath, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === 'object' && this.settings.rootKey && Array.isArray(parsed[this.settings.rootKey])) {
        return parsed[this.settings.rootKey];
      }
      throw new Error('JSON dataset must be an array of records.');
    }
    return [];
  }

  async testConnection() {
    const start = Date.now();
    try {
      const rows = this.loadRecords();
      return {
        ok: true,
        latencyMs: Date.now() - start,
        summary: `Connected — ${rows.length} structured JSON record(s) readable.`
      };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: err.message };
    }
  }

  async query(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    const rows = this.loadRecords();
    const { records, totalMatched } = filterRecords(rows, params, this, context);
    return {
      ok: true,
      connectorId: this.id,
      connectorName: this.name,
      connectorType: this.type,
      capability: this.capability,
      records,
      totalMatched,
      sources: [{ label: this.name, type: 'json' }]
    };
  }
}

module.exports = {
  JsonConnector,
  filterRecords,
  resolveSafeLocalPath,
  parsePriceValue,
  ALLOWED_DATA_ROOT
};
