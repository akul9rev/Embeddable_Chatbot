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
const { escapeLike, BaseConnector, projectRecord } = require('./base-connector');
const { resolveSafeLocalPath } = require('./json-connector');
const { mapTableColumns } = require('../understanding/field-mapper');
const { classifyField } = require('../understanding/field-types');
const { parseMoney, normalizeCurrencyCode } = require('../intelligence/money');

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const UNSUPPORTED_FILTER_KEYS = ['dietary', 'minRating', 'color', 'size', 'filterExpr', 'excludeCategory', 'excludeKeywords', 'excludeNames', 'minRamGb', 'brand', 'date'];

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
    this.currencyColumns = (this.settings.currencyColumns && typeof this.settings.currencyColumns === 'object' && !Array.isArray(this.settings.currencyColumns))
      ? Object.fromEntries(Object.entries(this.settings.currencyColumns).map(([k, v]) => [String(k).trim(), String(v).trim()]))
      : {};
    this.fieldTypes = (this.settings.fieldTypes && typeof this.settings.fieldTypes === 'object' && !Array.isArray(this.settings.fieldTypes))
      ? this.settings.fieldTypes
      : {};
    this.monetaryFields = Array.isArray(this.settings.monetaryFields) ? this.settings.monetaryFields.map(String) : [];
    this.quantityFields = Array.isArray(this.settings.quantityFields) ? this.settings.quantityFields.map(String) : [];
    this.defaultCurrency = String(this.settings.currency || 'INR').trim().toUpperCase();
    this.stockColumn = String(this.settings.stockColumn || '').trim();
    this.ratingColumn = String(this.settings.ratingColumn || '').trim();
    this.categoryColumn = String(this.settings.categoryColumn || '').trim();
    this.nameColumn = String(this.settings.nameColumn || '').trim();
    this.normalizedNameColumn = String(this.settings.normalizedNameColumn || '').trim();
    this.normalizedIdColumn = String(this.settings.normalizedIdColumn || '').trim();
    this.aliasColumn = String(this.settings.aliasColumn || '').trim();
    this.searchableColumns = Array.isArray(this.settings.searchableColumns) ? this.settings.searchableColumns.map(String) : [];
    this._indexMeta = null;
    this._db = null;
  }

  getCapabilities() {
    return {
      readOnly: true,
      search: true,
      getById: Boolean(this.idColumn),
      exactMatch: Boolean(this.idColumn || this.nameColumn),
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

  _fieldCurrencyCol(fieldName) {
    const clean = String(fieldName || '').trim();
    if (clean && this.currencyColumns[clean] && this.allowedFields.includes(this.currencyColumns[clean])) {
      return this.currencyColumns[clean];
    }
    if (this.priceColumn && clean === this.priceColumn && this.currencyColumn && this.allowedFields.includes(this.currencyColumn)) {
      return this.currencyColumn;
    }
    return null;
  }

  _currencyExpr(fieldName = this.priceColumn) {
    const targetField = fieldName || this.priceColumn;
    const pExpr = targetField ? qIdent(assertIdent(targetField, this.allowedFields, 'currencyTargetField')) : 'NULL';
    const curCol = this._fieldCurrencyCol(targetField);
    const cExpr = curCol ? qIdent(assertIdent(curCol, this.allowedFields, 'currencyColumn')) : 'NULL';
    return `ec_cur(${pExpr}, ${cExpr})`;
  }

  _distinctCurrencies(db, table, whereSql, values, fieldName = this.priceColumn) {
    const targetField = fieldName || this.priceColumn;
    if (!targetField && !this.currencyColumn) return [];
    const expr = this._currencyExpr(targetField);
    const rows = db.prepare(`SELECT DISTINCT ${expr} AS c FROM ${qIdent(table)} ${whereSql}`).all(...values);
    return rows.map(r => r.c).filter(Boolean);
  }

  _numExpr(colSql, fieldName = this.priceColumn) {
    const curCol = this._fieldCurrencyCol(fieldName);
    if (curCol) {
      const curSql = qIdent(assertIdent(curCol, this.allowedFields, 'currencyColumn'));
      return `ec_num(${colSql}, ${curSql})`;
    }
    return `ec_num(${colSql}, NULL)`;
  }

  _getSchemaTypeMap(db, table) {
    const map = {};
    try {
      const rows = db.prepare(`PRAGMA table_info(${qIdent(table)})`).all();
      for (const r of rows) map[r.name] = String(r.type || '');
    } catch {}
    return map;
  }

  getFieldSemanticType(colName, schemaType = '') {
    return classifyField(colName, {
      fieldTypes: this.fieldTypes,
      monetaryFields: this.monetaryFields,
      quantityFields: this.quantityFields,
      currencyColumns: this.currencyColumns,
      priceColumn: this.priceColumn,
      stockColumn: this.stockColumn,
      ratingColumn: this.ratingColumn,
      idColumn: this.idColumn,
      currencyColumn: this.currencyColumn,
      categoryColumn: this.categoryColumn,
      nameColumn: this.nameColumn,
      schemaType
    });
  }

  isMonetaryField(colName, schemaType = '') {
    return this.getFieldSemanticType(colName, schemaType) === 'money';
  }

  _inspectIndexMeta(db, table) {
    if (this._indexMeta && this._indexMeta.table === table) return this._indexMeta;
    const cols = new Map(); // colLow -> { hasPlainIndex, hasNocaseIndex, hasLowerExprIndex, indexNames: [] }
    const ensure = name => {
      const k = String(name || '').toLowerCase();
      if (!cols.has(k)) cols.set(k, { hasPlainIndex: false, hasNocaseIndex: false, hasLowerExprIndex: false, indexNames: [] });
      return cols.get(k);
    };
    try {
      const tableSqlRow = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
      const tSql = String(tableSqlRow?.sql || '');
      const tInfo = db.prepare(`PRAGMA table_info(${qIdent(table)})`).all();
      for (const ti of tInfo) {
        if (ti.pk === 1) {
          const entry = ensure(ti.name);
          entry.hasPlainIndex = true;
          if (new RegExp(`["\`\\[]?${String(ti.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["\`\\]]?\\s+[^,)]*COLLATE\\s+NOCASE`, 'i').test(tSql)) {
            entry.hasNocaseIndex = true;
          }
        }
      }
      const idxList = db.prepare(`PRAGMA index_list(${qIdent(table)})`).all();
      for (const idx of idxList) {
        if (idx.partial) continue;
        const idxName = String(idx.name || '');
        const idxMaster = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`).get(idxName);
        const idxSql = String(idxMaster?.sql || '');
        const xInfo = db.prepare(`PRAGMA index_xinfo(${qIdent(idxName)})`).all();
        const leadingKey = xInfo.find(x => x.seqno === 0 && x.key === 1);
        if (leadingKey && leadingKey.name) {
          const entry = ensure(leadingKey.name);
          entry.hasPlainIndex = true;
          entry.indexNames.push(idxName);
          if (String(leadingKey.coll || '').toUpperCase() === 'NOCASE') {
            entry.hasNocaseIndex = true;
          }
        }
        // Detect expression indexes like CREATE INDEX ... ON tbl (LOWER(col)) or (LOWER(CAST(col AS TEXT)))
        const lowerMatch = idxSql.match(/\(\s*LOWER\s*\(\s*["`\[]?([a-zA-Z_][a-zA-Z0-9_]*)["`\]]?\s*\)/i);
        if (lowerMatch) {
          const entry = ensure(lowerMatch[1]);
          entry.hasLowerExprIndex = true;
          entry.indexNames.push(idxName);
        }
      }
    } catch {}
    this._indexMeta = { table, cols };
    return this._indexMeta;
  }

  _exactStrategyForColumn(db, table, colName, normColName = '') {
    if (normColName && this.allowedFields.includes(normColName)) {
      return { mode: 'normalized_col', col: normColName };
    }
    const meta = this._inspectIndexMeta(db, table);
    const info = meta.cols.get(String(colName || '').toLowerCase());
    if (info?.hasNocaseIndex) return { mode: 'nocase_index', col: colName };
    if (info?.hasLowerExprIndex) return { mode: 'lower_expr_index', col: colName };
    if (info?.hasPlainIndex) return { mode: 'plain_index', col: colName };
    return { mode: 'none', col: colName };
  }

  getIndexDiagnostics() {
    let db = null;
    try {
      const table = assertIdent(this.table, this.allowedTables, 'table');
      db = this._openReadOnly();
      const out = { table, readOnly: true, autoCreateIndexes: false, columns: {} };
      const checkCol = (role, col, normCol) => {
        if (!col) return;
        const strat = this._exactStrategyForColumn(db, table, col, normCol);
        const indexed = (strat.mode === 'normalized_col' && Boolean(this._inspectIndexMeta(db, table).cols.get(strat.col.toLowerCase())?.hasPlainIndex)) || strat.mode === 'nocase_index' || strat.mode === 'lower_expr_index' || (role === 'id' && strat.mode === 'plain_index');
        out.columns[col] = {
          role,
          strategy: strat.mode,
          indexedExactMatch: indexed,
          ...(indexed ? {} : {
            dbaSuggestion: role === 'name'
              ? `CREATE INDEX IF NOT EXISTS "idx_${table}_${col}_nocase" ON "${table}" ("${col}" COLLATE NOCASE);`
              : `CREATE INDEX IF NOT EXISTS "idx_${table}_${col}_lower" ON "${table}" (LOWER("${col}"));`
          })
        };
      };
      checkCol('id', this.idColumn, this.normalizedIdColumn);
      checkCol('name', this.nameColumn, this.normalizedNameColumn);
      checkCol('alias', this.aliasColumn, '');
      return out;
    } finally {
      if (db) db.close();
    }
  }

  explainQueryPlan(params = {}, context = {}) {
    let db = null;
    try {
      const table = assertIdent(this.table, this.allowedTables, 'table');
      const cols = this.allowedFields.map(c => assertIdent(c, this.allowedFields, 'column'));
      db = this._openReadOnly();
      const { whereSql, values } = this._buildWhereClause(params, context, cols, db, table);
      const sql = `EXPLAIN QUERY PLAN SELECT ${cols.map(qIdent).join(', ')} FROM ${qIdent(table)} ${whereSql}`;
      const rows = db.prepare(sql).all(...values);
      return {
        sql: `SELECT ... FROM ${qIdent(table)} ${whereSql}`,
        plan: rows.map(r => r.detail),
        usesIndex: rows.some(r => /USING\s+(?:COVERING\s+)?INDEX/i.test(String(r.detail || '')))
      };
    } finally {
      if (db) db.close();
    }
  }

  _appendExactListClause(where, values, db, table, colName, rawItems, opts = {}) {
    const clean = [...new Set(rawItems.map(x => String(x || '').trim()).filter(Boolean))];
    if (clean.length === 0) {
      where.push('1 = 0');
      return;
    }
    const safeCol = assertIdent(colName, this.allowedFields, opts.label || 'column');
    const strat = (db && table) ? this._exactStrategyForColumn(db, table, safeCol, opts.normCol || '') : { mode: 'none', col: safeCol };
    const qCol = qIdent(strat.col);
    if (strat.mode === 'normalized_col') {
      where.push(`${qCol} IN (${clean.map(() => 'LOWER(?)').join(', ')})`);
      values.push(...clean);
    } else if (strat.mode === 'nocase_index') {
      if (clean.length === 1) {
        where.push(`${qCol} = ? COLLATE NOCASE`);
        values.push(clean[0]);
      } else {
        where.push(`${qCol} COLLATE NOCASE IN (${clean.map(() => '?').join(', ')})`);
        values.push(...clean);
      }
    } else if (strat.mode === 'lower_expr_index') {
      if (clean.length === 1) {
        where.push(`LOWER(${qCol}) = LOWER(?)`);
        values.push(clean[0]);
      } else {
        where.push(`LOWER(${qCol}) IN (${clean.map(() => 'LOWER(?)').join(', ')})`);
        values.push(...clean);
      }
    } else if (strat.mode === 'plain_index' && opts.isIdentifier) {
      // Exact + UPPER + LOWER probes hit ordinary PRIMARY KEY / B-tree index in O(log N)!
      const probes = [];
      const seen = new Set();
      for (const item of clean) {
        for (const variant of [item, item.toUpperCase(), item.toLowerCase()]) {
          if (!seen.has(variant)) { seen.add(variant); probes.push(variant); }
        }
      }
      if (probes.length === 1) {
        where.push(`${qCol} = ?`);
        values.push(probes[0]);
      } else {
        where.push(`${qCol} IN (${probes.map(() => '?').join(', ')})`);
        values.push(...probes);
      }
    } else {
      // Case-insensitive exact match WITHOUT `CAST(...)` so any future expression index can be used
      if (clean.length === 1) {
        where.push(`LOWER(${qCol}) = LOWER(?)`);
        values.push(clean[0]);
      } else {
        where.push(`LOWER(${qCol}) IN (${clean.map(() => 'LOWER(?)').join(', ')})`);
        values.push(...clean);
      }
    }
  }

  _buildWhereClause(params = {}, context = {}, cols = [], db = null, table = null, opts = {}) {
    this._assertSupportedFilters(params);
    const currencyField = opts.currencyTargetField || this.priceColumn;
    const where = [];
    const values = [];

    // 1. Authorization & tenant isolation predicate ALWAYS FIRST (never weakened!)
    if (this.requiresCustomerAuth) {
      const cidCol = assertIdent(this.customerIdField, this.allowedFields, 'customerIdField');
      where.push(`${qIdent(cidCol)} = ?`);
      values.push(String(context.verifiedCustomerId));
    }

    // 2. Apply ALL non-monetary filters BEFORE checking currency compatibility!
    if (params.orderId) {
      if (!this.orderIdColumn) throw new Error('UNSUPPORTED_FILTER: order ID column is not configured.');
      const orderCol = assertIdent(this.orderIdColumn, this.allowedFields, 'orderIdColumn');
      where.push(qIdent(orderCol) + ' = ?');
      values.push(String(params.orderId).trim());
    }
    if (Array.isArray(params.ids) && params.ids.length > 0) {
      if (!this.idColumn) throw new Error('UNSUPPORTED_FILTER: id/sku column is not configured.');
      this._appendExactListClause(where, values, db, table, this.idColumn, params.ids, { label: 'idColumn', normCol: this.normalizedIdColumn, isIdentifier: true });
    } else if (Array.isArray(params.skus) && params.skus.length > 0) {
      if (!this.idColumn) throw new Error('UNSUPPORTED_FILTER: sku/id column is not configured.');
      this._appendExactListClause(where, values, db, table, this.idColumn, params.skus, { label: 'idColumn', normCol: this.normalizedIdColumn, isIdentifier: true });
    } else if (params.sku || params.id) {
      if (!this.idColumn) throw new Error('UNSUPPORTED_FILTER: sku/id column is not configured.');
      const sku = String(params.sku || params.id).trim();
      const idWhere = [], idValues = [];
      this._appendExactListClause(idWhere, idValues, db, table, this.idColumn, [sku], {
        label: 'idColumn', normCol: this.normalizedIdColumn, isIdentifier: true
      });
      // Resolve casing before any optional filters, so a filtered-out SKU never
      // triggers a broader retry. Keep the customer predicate in both lookups.
      if (db && table && this._exactStrategyForColumn(db, table, this.idColumn, this.normalizedIdColumn).mode === 'plain_index') {
        const probe = 'SELECT 1 FROM ' + qIdent(table) + ' WHERE ' + [...where, ...idWhere].join(' AND ') + ' LIMIT 1';
        if (!db.prepare(probe).get(...values, ...idValues)) {
          idWhere[0] = 'LOWER(' + qIdent(this.idColumn) + ') = LOWER(?)';
          idValues.splice(0, idValues.length, sku);
        }
      }
      where.push(...idWhere);
      values.push(...idValues);
    }

    if (Array.isArray(params.exactNames) && params.exactNames.length > 0) {
      if (!this.nameColumn) throw new Error('UNSUPPORTED_FILTER: name column is not configured.');
      this._appendExactListClause(where, values, db, table, this.nameColumn, params.exactNames, { label: 'nameColumn', normCol: this.normalizedNameColumn, isIdentifier: false });
    }

    if (Array.isArray(params.exactAliases) && params.exactAliases.length > 0) {
      if (!this.aliasColumn) throw new Error('UNSUPPORTED_FILTER: alias column is not configured.');
      this._appendExactListClause(where, values, db, table, this.aliasColumn, params.exactAliases, { label: 'aliasColumn', isIdentifier: false });
    }

    if (params.category) {
      if (!this.categoryColumn) throw new Error('UNSUPPORTED_FILTER: category column is not configured.');
      const catCol = assertIdent(this.categoryColumn, this.allowedFields, 'categoryColumn');
      where.push(`LOWER(${qIdent(catCol)}) LIKE LOWER(?) ESCAPE '!'`);
      values.push(`%${escapeLike(String(params.category).trim())}%`);
    }

    const availStatus = params.availabilityStatus && params.availabilityStatus !== 'any'
      ? String(params.availabilityStatus).toLowerCase()
      : (params.inStockOnly ? 'in_stock' : 'any');
    if (availStatus === 'in_stock') {
      if (!this.stockColumn) throw new Error('UNSUPPORTED_FILTER: stock column is not configured.');
      const sCol = assertIdent(this.stockColumn, this.allowedFields, 'stockColumn');
      where.push(`ec_num(${qIdent(sCol)}, NULL) IS NOT NULL AND ec_num(${qIdent(sCol)}, NULL) > 0`);
    } else if (availStatus === 'out_of_stock') {
      if (!this.stockColumn) throw new Error('UNSUPPORTED_FILTER: stock column is not configured.');
      const sCol = assertIdent(this.stockColumn, this.allowedFields, 'stockColumn');
      where.push(`ec_num(${qIdent(sCol)}, NULL) IS NOT NULL AND ec_num(${qIdent(sCol)}, NULL) <= 0`);
    }

    if (params.minStock != null && params.minStock !== '' && Number.isFinite(Number(params.minStock))) {
      if (!this.stockColumn) throw new Error('UNSUPPORTED_FILTER: stock column is not configured.');
      const sCol = assertIdent(this.stockColumn, this.allowedFields, 'stockColumn');
      where.push(`ec_num(${qIdent(sCol)}, NULL) IS NOT NULL AND ec_num(${qIdent(sCol)}, NULL) ${params.minStockInclusive === false ? '>' : '>='} ?`);
      values.push(Number(params.minStock));
    }
    if (params.maxStock != null && params.maxStock !== '' && Number.isFinite(Number(params.maxStock))) {
      if (!this.stockColumn) throw new Error('UNSUPPORTED_FILTER: stock column is not configured.');
      const sCol = assertIdent(this.stockColumn, this.allowedFields, 'stockColumn');
      where.push(`ec_num(${qIdent(sCol)}, NULL) IS NOT NULL AND ec_num(${qIdent(sCol)}, NULL) ${params.maxStockInclusive === false ? '<' : '<='} ?`);
      values.push(Number(params.maxStock));
    }

    if (params.query) {
      const searchCols = (this.searchableColumns.length ? this.searchableColumns : (this.nameColumn ? [this.nameColumn] : cols.slice(0, 3)))
        .filter(c => this.allowedFields.includes(c))
        .map(c => assertIdent(c, this.allowedFields, 'searchColumn'));
      if (!searchCols.length) throw new Error('UNSUPPORTED_FILTER: query requires a searchable column');
      const q = `%${escapeLike(String(params.query).trim().slice(0, 120))}%`;
      where.push(`(${searchCols.map(c => `LOWER(CAST(${qIdent(c)} AS TEXT)) LIKE LOWER(?) ESCAPE '!'`).join(' OR ')})`);
      for (let i = 0; i < searchCols.length; i += 1) values.push(q);
    }

    // Explicit currency filter (uses the actual target field's currency metadata!)
    if (params.currency && (currencyField || this.currencyColumn)) {
      where.push(`${this._currencyExpr(currencyField)} = UPPER(?)`);
      values.push(String(params.currency).trim());
    }

    const hasPriceFilter =
      (params.maxPrice != null && params.maxPrice !== '' && Number.isFinite(Number(params.maxPrice))) ||
      (params.minPrice != null && params.minPrice !== '' && Number.isFinite(Number(params.minPrice)));
    const hasPriceSort = params.sortBy === 'price_asc' || params.sortBy === 'price_desc';

    // 3. Evaluate currency compatibility ONLY on the remaining filtered subset!
    if ((hasPriceFilter || hasPriceSort) && !params.currency && (currencyField || this.currencyColumn) && db && table) {
      const preWhere = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const distinct = this._distinctCurrencies(db, table, preWhere, values, currencyField);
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
      const pExpr = this._numExpr(pCol, this.priceColumn);
      where.push(`${pExpr} IS NOT NULL AND ${pExpr} ${params.maxPriceInclusive === false ? '<' : '<='} ?`);
      values.push(Number(params.maxPrice));
    }

    if (params.minPrice != null && params.minPrice !== '' && Number.isFinite(Number(params.minPrice))) {
      if (!this.priceColumn) throw new Error('UNSUPPORTED_FILTER: price column is not configured.');
      const pCol = qIdent(assertIdent(this.priceColumn, this.allowedFields, 'priceColumn'));
      const pExpr = this._numExpr(pCol, this.priceColumn);
      where.push(`${pExpr} IS NOT NULL AND ${pExpr} ${params.minPriceInclusive === false ? '>' : '>='} ?`);
      values.push(Number(params.minPrice));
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

  async aggregate(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    const table = assertIdent(this.table, this.allowedTables, 'table');
    const cols = this.allowedFields.map(c => assertIdent(c, this.allowedFields, 'column'));
    const opUpper = String(params.op || 'count').toUpperCase();
    if (!['COUNT', 'MIN', 'MAX', 'AVG', 'SUM', 'SUM_PRODUCT'].includes(opUpper)) {
      throw new Error(`Unsupported aggregation operation "${params.op}".`);
    }

    let db = null;
    try {
      db = this._openReadOnly();

      if (opUpper === 'COUNT') {
        const { whereSql, values } = this._buildWhereClause(params, context, cols, db, table);
        const row = db.prepare(`SELECT COUNT(*) AS value FROM ${qIdent(table)} ${whereSql}`).get(...values);
        return {
          ok: true,
          op: 'count',
          field: '*',
          semanticType: 'quantity',
          value: Number(row?.value || 0),
          matchedCount: Number(row?.value || 0),
          incomplete: false,
          missingCount: 0,
          invalidCount: 0,
          excludedCount: 0,
          excludedUnparseableCount: 0
        };
      }

      if (opUpper === 'SUM_PRODUCT') {
        const colName = assertIdent(params.field || this.priceColumn, this.allowedFields, 'aggregateField');
        const weightName = assertIdent(params.weightField || this.stockColumn, this.allowedFields, 'weightField');
        const colSql = qIdent(colName);
        const weightSql = qIdent(weightName);
        const schemaMap = this._getSchemaTypeMap(db, table);
        const semanticType = this.getFieldSemanticType(colName, schemaMap[colName] || '');
        const weightType = this.getFieldSemanticType(weightName, schemaMap[weightName] || '');
        const isMonetaryAgg = semanticType === 'money';
        if (weightType === 'money') {
          throw new Error(`UNSUPPORTED_OPERATION: Weight field "${weightName}" cannot be a monetary field.`);
        }
        const { whereSql, values } = this._buildWhereClause(params, context, cols, db, table, {
          currencyTargetField: isMonetaryAgg ? colName : this.priceColumn
        });
        if (isMonetaryAgg && !params.currency) {
          const distinct = this._distinctCurrencies(db, table, whereSql, values, colName);
          if (distinct.length > 1) {
            const err = new Error(`MIXED_CURRENCY_AGGREGATION: Cannot calculate weighted value for "${colName}" across multiple currencies (${distinct.join(', ')}) without a currency filter or approved conversion rate.`);
            err.code = 'MIXED_CURRENCY_AGGREGATION';
            err.currencies = distinct;
            throw err;
          }
        }
        const numSql = isMonetaryAgg ? this._numExpr(colSql, colName) : `ec_num(${colSql}, NULL)`;
        const wNumSql = `ec_num(${weightSql}, NULL)`;
        const row = db.prepare(
          `SELECT COUNT(*) AS matchedCount,
                  SUM(${numSql} * ${wNumSql}) AS value,
                  SUM(CASE WHEN (${colSql} IS NULL OR TRIM(CAST(${colSql} AS TEXT)) = '' OR ${weightSql} IS NULL OR TRIM(CAST(${weightSql} AS TEXT)) = '') THEN 1 ELSE 0 END) AS missingCount,
                  SUM(CASE WHEN (${colSql} IS NOT NULL AND TRIM(CAST(${colSql} AS TEXT)) != '' AND ${numSql} IS NULL)
                             OR (${weightSql} IS NOT NULL AND TRIM(CAST(${weightSql} AS TEXT)) != '' AND ${wNumSql} IS NULL) THEN 1 ELSE 0 END) AS invalidCount
           FROM ${qIdent(table)} ${whereSql}`
        ).get(...values);
        const matchedCount = Number(row?.matchedCount || 0);
        const missingCount = Number(row?.missingCount || 0);
        const invalidCount = Number(row?.invalidCount || 0);
        const excludedCount = missingCount + invalidCount;
        const incomplete = excludedCount > 0;
        const rawVal = row?.value ?? null;
        const roundedVal = rawVal !== null && isMonetaryAgg ? Math.round((Number(rawVal) + Number.EPSILON) * 100) / 100 : rawVal;
        const out = {
          ok: true,
          op: 'sum_product',
          field: colName,
          weightField: weightName,
          semanticType,
          value: roundedVal,
          matchedCount,
          incomplete,
          missingCount,
          invalidCount,
          excludedCount,
          excludedUnparseableCount: invalidCount
        };
        if (isMonetaryAgg) {
          out.currency = params.currency
            ? String(params.currency).toUpperCase()
            : (this._distinctCurrencies(db, table, whereSql, values, colName)[0] || this.defaultCurrency);
          out.roundingPolicy = 'half_away_from_zero_2dp';
        }
        if (incomplete) {
          const reasons = [];
          if (missingCount > 0) reasons.push(`${missingCount} missing`);
          if (invalidCount > 0) reasons.push(`${invalidCount} invalid/ambiguous or unparseable`);
          out.warning = `Incomplete sum_product calculation: excluded ${excludedCount} record(s) (${reasons.join(' and ')}).`;
        }
        return out;
      }

      const colName = assertIdent(params.field || this.priceColumn, this.allowedFields, 'aggregateField');
      const colSql = qIdent(colName);
      const schemaMap = this._getSchemaTypeMap(db, table);
      const semanticType = this.getFieldSemanticType(colName, schemaMap[colName] || '');
      const isMonetaryAgg = semanticType === 'money';

      // Filter using the ACTUAL field being aggregated for any explicit currency filter!
      const { whereSql, values } = this._buildWhereClause(params, context, cols, db, table, {
        currencyTargetField: isMonetaryAgg ? colName : this.priceColumn
      });

      // Apply currency compatibility checks ONLY to monetary fields, resolved from colName itself!
      if (isMonetaryAgg && !params.currency) {
        const distinct = this._distinctCurrencies(db, table, whereSql, values, colName);
        if (distinct.length > 1) {
          const err = new Error(`MIXED_CURRENCY_AGGREGATION: Cannot aggregate "${colName}" across multiple currencies (${distinct.join(', ')}) without a currency filter or approved conversion rate.`);
          err.code = 'MIXED_CURRENCY_AGGREGATION';
          err.currencies = distinct;
          throw err;
        }
      }

      const numSql = isMonetaryAgg ? this._numExpr(colSql, colName) : `ec_num(${colSql}, NULL)`;
      const row = db.prepare(
        `SELECT COUNT(*) AS matchedCount,
                ${opUpper}(${numSql}) AS value,
                SUM(CASE WHEN ${colSql} IS NULL OR TRIM(CAST(${colSql} AS TEXT)) = '' THEN 1 ELSE 0 END) AS missingCount,
                SUM(CASE WHEN ${colSql} IS NOT NULL AND TRIM(CAST(${colSql} AS TEXT)) != '' AND ${numSql} IS NULL THEN 1 ELSE 0 END) AS invalidCount
         FROM ${qIdent(table)} ${whereSql}`
      ).get(...values);

      const matchedCount = Number(row?.matchedCount || 0);
      const missingCount = Number(row?.missingCount || 0);
      const invalidCount = Number(row?.invalidCount || 0);
      const excludedCount = missingCount + invalidCount;
      const incomplete = excludedCount > 0;
      const rawVal = row?.value ?? null;
      const roundedVal = (rawVal !== null && isMonetaryAgg)
        ? Math.round((Number(rawVal) + Number.EPSILON) * 100) / 100
        : rawVal;

      const out = {
        ok: true,
        op: opUpper.toLowerCase(),
        field: colName,
        semanticType,
        value: roundedVal,
        matchedCount,
        incomplete,
        missingCount,
        invalidCount,
        excludedCount,
        excludedUnparseableCount: invalidCount
      };

      // Attach currency metadata ONLY for monetary aggregations, resolved from colName!
      if (isMonetaryAgg) {
        out.currency = params.currency
          ? String(params.currency).toUpperCase()
          : (this._distinctCurrencies(db, table, whereSql, values, colName)[0] || this.defaultCurrency);
        if (opUpper === 'AVG' || opUpper === 'SUM') {
          out.roundingPolicy = 'half_away_from_zero_2dp';
        }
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
