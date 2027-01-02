'use strict';

/**
 * Read-Only SQLite Business Data Connector (v4.0) using Node's native `node:sqlite`.
 *
 * Security guarantees:
 * - Strictly opened with `{ readOnly: true }`.
 * - Path restricted through `resolveSafeLocalPath()` (blocks `data/store/` & symlink escapes).
 * - Allowlisted tables and columns only; identifier validation regex prevents SQL injection.
 * - Parameterized values only (`?`).
 * - Customer-scoped tables ALWAYS inject `WHERE "customerIdField" = ?`.
 * - Supports `discoverSchema()`, `suggestMappings()`, `search()`, `getById()`, `aggregate()`.
 */

const fs = require('node:fs');
const { BaseConnector, projectRecord } = require('./base-connector');
const { resolveSafeLocalPath, parsePriceValue } = require('./json-connector');
const { mapTableColumns } = require('../understanding/field-mapper');

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;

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
    return new DatabaseSync(dbPath, { readOnly: true });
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
    const where = [];
    const values = [];

    if (this.requiresCustomerAuth) {
      const cidCol = assertIdent(this.customerIdField, this.allowedFields, 'customerIdField');
      where.push(`${qIdent(cidCol)} = ?`);
      values.push(String(context.verifiedCustomerId));
    }

    if ((params.sku || params.id) && this.idColumn) {
      const idCol = assertIdent(this.idColumn, this.allowedFields, 'idColumn');
      where.push(`LOWER(CAST(${qIdent(idCol)} AS TEXT)) = LOWER(?)`);
      values.push(String(params.sku || params.id).trim());
    }

    if (params.category && this.categoryColumn) {
      const catCol = assertIdent(this.categoryColumn, this.allowedFields, 'categoryColumn');
      where.push(`LOWER(${qIdent(catCol)}) LIKE LOWER(?)`);
      values.push(`%${String(params.category).trim()}%`);
    }

    if (params.maxPrice != null && Number.isFinite(Number(params.maxPrice)) && this.priceColumn) {
      const pCol = assertIdent(this.priceColumn, this.allowedFields, 'priceColumn');
      where.push(`CAST(${qIdent(pCol)} AS REAL) ${params.maxPriceInclusive === false ? '<' : '<='} ?`);
      values.push(Number(params.maxPrice));
    }

    if (params.minPrice != null && Number.isFinite(Number(params.minPrice)) && this.priceColumn) {
      const pCol = assertIdent(this.priceColumn, this.allowedFields, 'priceColumn');
      where.push(`CAST(${qIdent(pCol)} AS REAL) ${params.minPriceInclusive === false ? '>' : '>='} ?`);
      values.push(Number(params.minPrice));
    }

    if (params.inStockOnly && this.stockColumn) {
      const sCol = assertIdent(this.stockColumn, this.allowedFields, 'stockColumn');
      where.push(`CAST(${qIdent(sCol)} AS REAL) > 0`);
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

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    let orderSql = '';
    if (params.sortBy === 'price_asc' && this.priceColumn) {
      orderSql = `ORDER BY CAST(${qIdent(assertIdent(this.priceColumn, this.allowedFields, 'priceColumn'))} AS REAL) ASC`;
    } else if (params.sortBy === 'price_desc' && this.priceColumn) {
      orderSql = `ORDER BY CAST(${qIdent(assertIdent(this.priceColumn, this.allowedFields, 'priceColumn'))} AS REAL) DESC`;
    }

    const limit = Math.min(200, Math.max(1, Number(params.limit) || 20));
    const offset = Math.max(0, Number(params.offset) || 0);

    let db = null;
    try {
      db = this._openReadOnly();
      const totalMatched = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${qIdent(table)} ${whereSql}`).get(...values)?.n || 0);
      const rawRows = db.prepare(
        `SELECT ${cols.map(qIdent).join(', ')} FROM ${qIdent(table)} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`
      ).all(...values, limit, offset);
      const records = rawRows.map(r => {
        const out = projectRecord(r, this.allowedFields);
        if (this.priceColumn && out[this.priceColumn] !== undefined && out.price === undefined) {
          out.price = parsePriceValue(out[this.priceColumn]) ?? out[this.priceColumn];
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

  async aggregate({ op = 'count', field = null } = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    const table = assertIdent(this.table, this.allowedTables, 'table');
    const where = [];
    const values = [];
    if (this.requiresCustomerAuth) {
      const cidCol = assertIdent(this.customerIdField, this.allowedFields, 'customerIdField');
      where.push(`${qIdent(cidCol)} = ?`);
      values.push(String(context.verifiedCustomerId));
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const opUpper = String(op || 'count').toUpperCase();
    if (!['COUNT', 'MIN', 'MAX', 'AVG', 'SUM'].includes(opUpper)) {
      throw new Error(`Unsupported aggregation operation "${op}".`);
    }
    let expr = 'COUNT(*)';
    if (opUpper !== 'COUNT') {
      const col = assertIdent(field || this.priceColumn, this.allowedFields, 'aggregateField');
      expr = `${opUpper}(CAST(${qIdent(col)} AS REAL))`;
    }
    let db = null;
    try {
      db = this._openReadOnly();
      const row = db.prepare(`SELECT ${expr} AS value FROM ${qIdent(table)} ${whereSql}`).get(...values);
      return { ok: true, op: opUpper.toLowerCase(), field: field || (opUpper === 'COUNT' ? '*' : this.priceColumn), value: row?.value ?? null };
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

module.exports = { SqliteConnector };
