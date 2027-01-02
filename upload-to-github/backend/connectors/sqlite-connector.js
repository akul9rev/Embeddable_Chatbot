'use strict';

/**
 * Read-Only SQLite Business Data Connector (v4.1) using Node's native `node:sqlite`.
 *
 * Security & Financial Correctness guarantees:
 * - Strictly opened with `{ readOnly: true }`.
 * - Path restricted through `resolveSafeLocalPath()` (blocks `data/store/` & symlink escapes).
 * - Allowlisted tables and columns only; identifier validation regex prevents SQL injection.
 * - Parameterized values only (`?`).
 * - Strict currency-aware numeric parsing (`ec_num` deterministic SQL function):
 *   - Handles 799, "799", "1,499", "₹1,499.50", "$19.99", "12,34,567" (Indian grouping).
 *   - Rejects ambiguous regional strings like "1.499,00" to `null` (NEVER silently guesses!).
 *   - Never compares or aggregates mixed currencies (INR vs USD) without explicit currency filter.
 *   - Flags `incomplete: true` with `excludedUnparseableCount` whenever any matching row has an
 *     ambiguous/unparseable price during numeric aggregation.
 */

const fs = require('node:fs');
const { BaseConnector, projectRecord } = require('./base-connector');
const { resolveSafeLocalPath } = require('./json-connector');
const { mapTableColumns } = require('../understanding/field-mapper');
const { parseMoney, normalizeCurrencyCode } = require('../intelligence/money');

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const UNSUPPORTED_FILTER_KEYS = ['dietary', 'minRating', 'color', 'size', 'filterExpr', 'excludeCategory', 'excludeKeywords', 'minRamGb', 'brand'];

function assertIdent(name, allowlist, label) {
  const clean = String(name || '').trim();
  if (!SAFE_IDENT_RE.test(clean)) throw new Error(`Invalid SQL identifier for ${label}.`);
  if (Array.isArray(allowlist) && allowlist.length > 0 && !allowlist.includes(clean)) {
    throw new Error(`${label} "${clean}" is not in the approved allowlist.`);
  }
  return clean;
}

function qIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function parseStrictNumeric(raw, explicitCurrency = null, defaultCurrency = 'INR') {
  const m = parseMoney(raw, { explicitCurrency, defaultCurrency });
  return m.ok && m.reliable ? m.amount : null;
}

function detectCurrencyCode(rawPrice, explicitCurrency, defaultCurrency = 'INR') {
  if (rawPrice === null || rawPrice === undefined || String(rawPrice).trim() === '') {
    if (explicitCurrency && String(explicitCurrency).trim()) {
      return normalizeCurrencyCode(explicitCurrency);
    }
    return null;
  }
  const m = parseMoney(rawPrice, { explicitCurrency, defaultCurrency });
  if (m.reason === 'currency_conflict') return '__CONFLICT__';
  return m.currency || null;
}

function loadSqlite() {
  try {
    return require('node:sqlite');
  } catch (err) {
    throw new Error(`SQLite connector requires Node.js with built-in node:sqlite (${err.message}).`);
  }
}

class SqliteConnector extends BaseConnector {
  constructor(def = {}) {
    super({ ...def, type: 'sqlite' });
    this.allowedTables = Array.isArray(this.settings.allowedTables) ? this.settings.allowedTables.map(String) : [];
    this.table = String(this.settings.table || this.allowedTables[0] || '').trim();
    this.idColumn = String(this.settings.idColumn || this.settings.skuColumn || '').trim();
    this.priceColumn = String(this.settings.priceColumn || '').trim();
    this.currencyColumn = String(this.settings.currencyColumn || '').trim();
    this.defaultCurrency = String(this.settings.currency || 'INR').trim().toUpperCase();
    this.stockColumn = String(this.settings.stockColumn || '').trim();
    this.categoryColumn = String(this.settings.categoryColumn || '').trim();
    this.nameColumn = String(this.settings.nameColumn || '').trim();
    this.searchableColumns = Array.isArray(this.settings.searchableColumns) ? this.settings.searchableColumns.map(String) : [];
    this._db = null;
  }

  getCapabilities() {
    return {
      readOnly: true,
      search: true,
      getById: Boolean(this.idColumn),
      aggregate: true,
      filteredAggregate: true,
      currencyAware: Boolean(this.currencyColumn),
      discoverSchema: true,
      suggestMappings: true,
      pagination: true,
      freshness: true
    };
  }

  validateConfig() {
    const base = super.validateConfig();
    const errors = [...base.errors];
    if (!this.settings.filePath && !this.settings._absolutePathInTest) {
      errors.push('settings.filePath is required for SQLite connector.');
    }
    if (!this.table) errors.push('settings.table (or settings.allowedTables) is required.');
    if (this.allowedFields.length === 0) errors.push('allowedFields allowlist is required.');
    return { ok: errors.length === 0, errors };
  }

  _resolvePath() {
    if (this.settings._absolutePathInTest) return this.settings._absolutePathInTest;
    return resolveSafeLocalPath(this.settings.filePath);
  }

  _openReadOnly() {
    const dbPath = this._resolvePath();
    if (!fs.existsSync(dbPath)) throw new Error('SQLite database file not found.');
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.function('ec_num', { deterministic: true }, (val, explicitCur) => {
      return parseStrictNumeric(val, explicitCur, this.defaultCurrency);
    });
    db.function('ec_cur', { deterministic: true }, (rawPrice, explicitCur) => {
      return detectCurrencyCode(rawPrice, explicitCur, this.defaultCurrency);
    });
    return db;
  }

  _assertSupportedFilters(params = {}) {
    for (const k of UNSUPPORTED_FILTER_KEYS) {
      if (params[k] !== undefined && params[k] !== null && params[k] !== '' && !(Array.isArray(params[k]) && params[k].length === 0)) {
        const err = new Error(`UNSUPPORTED_FILTER: "${k}" is not supported by SQLite connector.`);
        err.code = 'UNSUPPORTED_FILTER';
        throw err;
      }
    }
    if (params.currency && !this.currencyColumn && !this.priceColumn) {
      const err = new Error('UNSUPPORTED_FILTER: "currency" filtering requires currencyColumn or priceColumn to be configured.');
      err.code = 'UNSUPPORTED_FILTER';
      throw err;
    }
  }

  _currencyExpr() {
    const pExpr = this.priceColumn ? qIdent(assertIdent(this.priceColumn, this.allowedFields, 'priceColumn')) : 'NULL';
    const cExpr = this.currencyColumn ? qIdent(assertIdent(this.currencyColumn, this.allowedFields, 'currencyColumn')) : 'NULL';
    return `ec_cur(${pExpr}, ${cExpr})`;
  }

  _distinctCurrencies(db, table, whereSql, values) {
    if (!this.currencyColumn && !this.priceColumn) return [];
    const expr = this._currencyExpr();
    const rows = db.prepare(`SELECT DISTINCT ${expr} AS c FROM ${qIdent(table)} ${whereSql}`).all(...values);
    return rows.map(r => r.c).filter(Boolean);
  }

  _numExpr(colSql) {
    if (this.currencyColumn) {
      const curSql = qIdent(assertIdent(this.currencyColumn, this.allowedFields, 'currencyColumn'));
      return `ec_num(${colSql}, ${curSql})`;
    }
    return `ec_num(${colSql}, NULL)`;
  }

  _buildWhereClause(params = {}, context = {}, cols = [], db = null, table = null) {
    this._assertSupportedFilters(params);
    const where = [];
    const values = [];

    if (this.requiresCustomerAuth) {
      const cidCol = assertIdent(this.customerIdField, this.allowedFields, 'customerIdField');
      where.push(`${qIdent(cidCol)} = ?`);
      values.push(String(context.verifiedCustomerId));
    }

    if (params.sku || params.id) {
      if (!this.idColumn) throw new Error('UNSUPPORTED_FILTER: sku/id column is not configured.');
      const idCol = assertIdent(this.idColumn, this.allowedFields, 'idColumn');
      where.push(`LOWER(CAST(${qIdent(idCol)} AS TEXT)) = LOWER(?)`);
      values.push(String(params.sku || params.id).trim());
    }

    if (params.category) {
      if (!this.categoryColumn) throw new Error('UNSUPPORTED_FILTER: category column is not configured.');
      const catCol = assertIdent(this.categoryColumn, this.allowedFields, 'categoryColumn');
      where.push(`LOWER(${qIdent(catCol)}) LIKE LOWER(?)`);
      values.push(`%${String(params.category).trim()}%`);
    }

    // Explicit currency filter (works with currencyColumn OR embedded currency codes/symbols!)
    if (params.currency && (this.currencyColumn || this.priceColumn)) {
      where.push(`${this._currencyExpr()} = UPPER(?)`);
      values.push(String(params.currency).trim());
    }

    const hasPriceFilter =
      (params.maxPrice != null && params.maxPrice !== '' && Number.isFinite(Number(params.maxPrice))) ||
      (params.minPrice != null && params.minPrice !== '' && Number.isFinite(Number(params.minPrice)));
    const hasPriceSort = params.sortBy === 'price_asc' || params.sortBy === 'price_desc';

    // NEVER compare or sort raw amounts across mixed currencies (whether via currencyColumn OR embedded strings)!
    if ((hasPriceFilter || hasPriceSort) && !params.currency && (this.currencyColumn || this.priceColumn) && db && table) {
      const preWhere = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const distinct = this._distinctCurrencies(db, table, preWhere, values);
      if (distinct.length > 1) {
        const err = new Error(`MIXED_CURRENCY_COMPARISON: Cannot filter or sort prices across multiple currencies (${distinct.join(', ')}) without specifying a currency filter.`);
        err.code = 'MIXED_CURRENCY_COMPARISON';
        err.currencies = distinct;
        throw err;
      }
    }

    if (params.maxPrice != null && params.maxPrice !== '' && Number.isFinite(Number(params.maxPrice))) {
      if (!this.priceColumn) throw new Error('UNSUPPORTED_FILTER: price column is not configured.');
      const pCol = qIdent(assertIdent(this.priceColumn, this.allowedFields, 'priceColumn'));
      const pExpr = this._numExpr(pCol);
      where.push(`${pExpr} IS NOT NULL AND ${pExpr} ${params.maxPriceInclusive === false ? '<' : '<='} ?`);
      values.push(Number(params.maxPrice));
    }

    if (params.minPrice != null && params.minPrice !== '' && Number.isFinite(Number(params.minPrice))) {
      if (!this.priceColumn) throw new Error('UNSUPPORTED_FILTER: price column is not configured.');
      const pCol = qIdent(assertIdent(this.priceColumn, this.allowedFields, 'priceColumn'));
      const pExpr = this._numExpr(pCol);
      where.push(`${pExpr} IS NOT NULL AND ${pExpr} ${params.minPriceInclusive === false ? '>' : '>='} ?`);
      values.push(Number(params.minPrice));
    }

    if (params.inStockOnly) {
      if (!this.stockColumn) throw new Error('UNSUPPORTED_FILTER: stock column is not configured.');
      const sCol = assertIdent(this.stockColumn, this.allowedFields, 'stockColumn');
      where.push(`ec_num(${qIdent(sCol)}, NULL) > 0`);
    }

    if (params.query) {
      const searchCols = (this.searchableColumns.length ? this.searchableColumns : (this.nameColumn ? [this.nameColumn] : cols.slice(0, 3)))
        .filter(c => this.allowedFields.includes(c))
        .map(c => assertIdent(c, this.allowedFields, 'searchColumn'));
      if (searchCols.length) {
        const q = `%${String(params.query).trim().slice(0, 120)}%`;
        where.push(`(${searchCols.map(c => `LOWER(CAST(${qIdent(c)} AS TEXT)) LIKE LOWER(?)`).join(' OR ')})`);
        for (let i = 0; i < searchCols.length; i += 1) values.push(q);
      }
    }

    return {
      whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '',
      values
    };
  }

  async testConnection() {
    const start = Date.now();
    let db = null;
    try {
      const table = assertIdent(this.table, this.allowedTables, 'table');
      db = this._openReadOnly();
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${qIdent(table)}`).get();
      return {
        ok: true,
        latencyMs: Date.now() - start,
        summary: `Connected (read-only) — ${Number(row?.n || 0)} row(s) in "${table}".`
      };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: err.message };
    } finally {
      if (db) db.close();
    }
  }

  async discoverSchema() {
    let db = null;
    try {
      db = this._openReadOnly();
      const allTables = db.prepare(
        "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT 50"
      ).all();
      const filtered = this.allowedTables.length > 0
        ? allTables.filter(t => this.allowedTables.includes(t.name))
        : allTables;
      const tables = filtered.map(t => {
        const safeT = assertIdent(t.name, null, 'table');
        const cols = db.prepare(`PRAGMA table_info(${qIdent(safeT)})`).all().map(c => ({
          name: c.name,
          dataType: String(c.type || 'TEXT'),
          nullable: c.notnull === 0,
          isPrimaryKey: c.pk > 0
        }));
        const approxRows = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${qIdent(safeT)}`).get()?.n || 0);
        return { name: safeT, kind: t.type, approxRows, columns: cols, mappings: mapTableColumns(cols) };
      });
      return { ok: true, engine: 'sqlite', tables };
    } finally {
      if (db) db.close();
    }
  }

  async suggestMappings() {
    const schema = await this.discoverSchema();
    const target = schema.tables.find(t => t.name === this.table) || schema.tables[0];
    return {
      ok: true,
      table: target?.name || null,
      mappings: target?.mappings || []
    };
  }

  async query(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    const table = assertIdent(this.table, this.allowedTables, 'table');
    if (!this.allowedFields.length) throw new Error('allowedFields allowlist is required.');
    const cols = this.allowedFields.map(c => assertIdent(c, this.allowedFields, 'column'));

    let db = null;
    try {
      db = this._openReadOnly();
      const { whereSql, values } = this._buildWhereClause(params, context, cols, db, table);

      const tieCol = this.idColumn && this.allowedFields.includes(this.idColumn)
        ? qIdent(assertIdent(this.idColumn, this.allowedFields, 'idColumn'))
        : (this.nameColumn && this.allowedFields.includes(this.nameColumn) ? qIdent(assertIdent(this.nameColumn, this.allowedFields, 'nameColumn')) : null);

      let orderSql = '';
      if (params.sortBy === 'price_asc' && this.priceColumn) {
        const pExpr = this._numExpr(qIdent(assertIdent(this.priceColumn, this.allowedFields, 'priceColumn')));
        orderSql = `ORDER BY ${pExpr} IS NULL ASC, ${pExpr} ASC${tieCol ? `, ${tieCol} ASC` : ''}`;
      } else if (params.sortBy === 'price_desc' && this.priceColumn) {
        const pExpr = this._numExpr(qIdent(assertIdent(this.priceColumn, this.allowedFields, 'priceColumn')));
        orderSql = `ORDER BY ${pExpr} IS NULL ASC, ${pExpr} DESC${tieCol ? `, ${tieCol} ASC` : ''}`;
      } else if (tieCol) {
        orderSql = `ORDER BY ${tieCol} ASC`;
      }

      const limit = Math.min(200, Math.max(1, Number(params.limit) || 20));
      const offset = Math.max(0, Number(params.offset) || 0);

      const totalMatched = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${qIdent(table)} ${whereSql}`).get(...values)?.n || 0);
      const rawRows = db.prepare(
        `SELECT ${cols.map(qIdent).join(', ')} FROM ${qIdent(table)} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`
      ).all(...values, limit, offset);
      const records = rawRows.map(r => {
        const out = projectRecord(r, this.allowedFields);
        if (this.priceColumn && out[this.priceColumn] !== undefined) {
          const m = parseMoney(out[this.priceColumn], {
            explicitCurrency: this.currencyColumn ? out[this.currencyColumn] : null,
            defaultCurrency: this.defaultCurrency
          });
          if (m.ok && m.reliable && out.price === undefined) {
            out.price = m.amount;
          }
          if (m.reason === 'currency_conflict') {
            out.currency = '__CONFLICT__';
          } else if (m.currency && (out.currency === undefined || out.currency === null || String(out.currency).trim() === '')) {
            out.currency = m.currency;
          }
        }
        return out;
      });
      return {
        ok: true,
        connectorId: this.id,
        connectorName: this.name,
        connectorType: this.type,
        capability: this.capability,
        records,
        totalMatched,
        pagination: { limit, offset, hasMore: offset + records.length < totalMatched },
        sources: [{ label: this.name, type: 'sqlite' }]
      };
    } finally {
      if (db) db.close();
    }
  }

  isMonetaryField(colName) {
    const clean = String(colName || '').trim();
    if (this.priceColumn && clean === this.priceColumn) return true;
    if (this.stockColumn && clean === this.stockColumn) return false;
    // Exclude non-monetary *_rate / ratio / percentage fields (tax_rate, exchange_rate, frame_rate, rating, etc.)
    if (/(?:^|_)(?:tax_rate|exchange_rate|interest_rate|frame_rate|refresh_rate|conversion_rate|success_rate|heart_rate|bit_rate|sample_rate|rating|discount_pct|percent|pct)(?:$|_)/i.test(clean)) {
      return false;
    }
    return /(?:^|_)(?:price|mrp|cost|amount|total|fee|fare|tariff|salary|budget|revenue|subtotal|discount_amount)(?:$|_)/i.test(clean);
  }

  async aggregate(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    const table = assertIdent(this.table, this.allowedTables, 'table');
    const cols = this.allowedFields.map(c => assertIdent(c, this.allowedFields, 'column'));
    const opUpper = String(params.op || 'count').toUpperCase();
    if (!['COUNT', 'MIN', 'MAX', 'AVG', 'SUM'].includes(opUpper)) {
      throw new Error(`Unsupported aggregation operation "${params.op}".`);
    }

    let db = null;
    try {
      db = this._openReadOnly();
      const { whereSql, values } = this._buildWhereClause(params, context, cols, db, table);

      if (opUpper === 'COUNT') {
        const row = db.prepare(`SELECT COUNT(*) AS value FROM ${qIdent(table)} ${whereSql}`).get(...values);
        return { ok: true, op: 'count', field: '*', value: Number(row?.value || 0), incomplete: false, missingCount: 0, invalidCount: 0, excludedCount: 0, excludedUnparseableCount: 0 };
      }

      const colName = assertIdent(params.field || this.priceColumn, this.allowedFields, 'aggregateField');
      const colSql = qIdent(colName);
      const isMonetaryAgg = this.isMonetaryField(colName);

      // Apply currency checks ONLY to monetary fields — NEVER reject SUM(stock) on mixed-currency catalogues!
      if (isMonetaryAgg && (this.currencyColumn || this.priceColumn) && !params.currency) {
        const distinct = this._distinctCurrencies(db, table, whereSql, values);
        if (distinct.length > 1) {
          const err = new Error(`MIXED_CURRENCY_AGGREGATION: Cannot aggregate across multiple currencies (${distinct.join(', ')}) without a currency filter or approved conversion rate.`);
          err.code = 'MIXED_CURRENCY_AGGREGATION';
          err.currencies = distinct;
          throw err;
        }
      }

      const numSql = (this.priceColumn && colName === this.priceColumn) ? this._numExpr(colSql) : `ec_num(${colSql}, NULL)`;
      const row = db.prepare(
        `SELECT ${opUpper}(${numSql}) AS value,
                SUM(CASE WHEN ${colSql} IS NULL OR TRIM(CAST(${colSql} AS TEXT)) = '' THEN 1 ELSE 0 END) AS missingCount,
                SUM(CASE WHEN ${colSql} IS NOT NULL AND TRIM(CAST(${colSql} AS TEXT)) != '' AND ${numSql} IS NULL THEN 1 ELSE 0 END) AS invalidCount
         FROM ${qIdent(table)} ${whereSql}`
      ).get(...values);

      const missingCount = Number(row?.missingCount || 0);
      const invalidCount = Number(row?.invalidCount || 0);
      const excludedCount = missingCount + invalidCount;
      const incomplete = excludedCount > 0;

      const out = {
        ok: true,
        op: opUpper.toLowerCase(),
        field: colName,
        value: row?.value ?? null,
        incomplete,
        missingCount,
        invalidCount,
        excludedCount,
        excludedUnparseableCount: invalidCount
      };

      // Attach currency metadata ONLY for monetary aggregations
      if (isMonetaryAgg) {
        out.currency = params.currency
          ? String(params.currency).toUpperCase()
          : ((this.currencyColumn || this.priceColumn) ? (this._distinctCurrencies(db, table, whereSql, values)[0] || this.defaultCurrency) : this.defaultCurrency);
      }

      if (incomplete) {
        const reasons = [];
        if (missingCount > 0) reasons.push(`${missingCount} missing`);
        if (invalidCount > 0) reasons.push(`${invalidCount} invalid/ambiguous or unparseable`);
        out.warning = `Incomplete ${opUpper.toLowerCase()} calculation: excluded ${excludedCount} record(s) (${reasons.join(' and ')}).`;
      }

      return out;
    } finally {
      if (db) db.close();
    }
  }

  getFreshness() {
    let mtime = this.updatedAt;
    try {
      const p = this._resolvePath();
      if (fs.existsSync(p)) mtime = fs.statSync(p).mtime.toISOString();
    } catch {}
    return { source: 'sqlite', mode: 'live', version: this.version, updatedAt: mtime };
  }

  async close() {
    if (this._db) {
      try { this._db.close(); } catch {}
      this._db = null;
    }
  }
}

module.exports = { SqliteConnector, parseStrictNumeric, detectCurrencyCode };
