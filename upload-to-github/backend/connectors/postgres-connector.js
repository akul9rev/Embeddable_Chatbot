'use strict';

const { Pool } = require('pg');
const { escapeLike, BaseConnector } = require('./base-connector');
const { isAllowedConnectorDbEnv } = require('../security/privacy-policy');

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;

function assertSafeIdentifier(name, allowlist, label) {
  const clean = String(name || '').trim();
  if (!SAFE_IDENT_RE.test(clean)) {
    throw new Error(`Invalid SQL identifier for ${label}.`);
  }
  if (Array.isArray(allowlist) && allowlist.length > 0 && !allowlist.includes(clean)) {
    throw new Error(`${label} "${clean}" is not in the approved allowlist.`);
  }
  return clean;
}

function quoteIdent(name) {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Strictly read-only, parameterized PostgreSQL & Supabase connector.
 *
 * Security guarantees:
 * - NEVER accepts or executes AI-generated SQL.
 * - Executes inside READ ONLY transaction (`BEGIN READ ONLY`).
 * - Only queries explicitly allowlisted table/view and allowlisted columns.
 * - When `requiresCustomerAuth` is true, ALWAYS injects `WHERE "customerIdColumn" = $1`
 *   using the cryptographically verified customerId.
 */
class PostgresConnector extends BaseConnector {
  constructor(def = {}) {
    super({ ...def, type: def.type === 'supabase' ? 'supabase' : 'postgres' });
    this.allowedTables = Array.isArray(this.settings.allowedTables) ? this.settings.allowedTables.map(String) : [];
    this.table = String(this.settings.table || this.allowedTables[0] || '').trim();
    this.searchableColumns = Array.isArray(this.settings.searchableColumns) ? this.settings.searchableColumns.map(String) : [];
    this.priceColumn = String(this.settings.priceColumn || '').trim();
    this.stockColumn = String(this.settings.stockColumn || '').trim();
    this.categoryColumn = String(this.settings.categoryColumn || '').trim();
    this.brandColumn = String(this.settings.brandColumn || '').trim();
    this.colorColumn = String(this.settings.colorColumn || '').trim();
    this.sizeColumn = String(this.settings.sizeColumn || '').trim();
    this.dateColumn = String(this.settings.dateColumn || '').trim();
    this.skuColumn = String(this.settings.skuColumn || '').trim();
    this.nameColumn = String(this.settings.nameColumn || '').trim();
    if (!this.searchableColumns.length && this.nameColumn) this.searchableColumns = [this.nameColumn];
    this.ratingColumn = String(this.settings.ratingColumn || '').trim();
    this.batteryColumn = String(this.settings.batteryColumn || '').trim();
    this.defaultCurrency = String(this.settings.currency || 'INR').toUpperCase();
    this.fieldMap = this.settings.fieldMap && typeof this.settings.fieldMap === 'object' ? this.settings.fieldMap : {};
    this.cursorColumn = String(this.settings.cursorColumn || '').trim();
    this.statementTimeoutMs = Math.min(15000, Math.max(500, Number(this.settings.statementTimeoutMs) || 3000));
    this.rejectUnauthorized = this.settings.rejectUnauthorized !== false;
    this.pool = null;
  }

  getConnectionString() {
    const envName = String(this.settings.connectionStringEnv || '').trim();
    if (envName) {
      if (!isAllowedConnectorDbEnv(envName)) {
        throw new Error(`Disallowed connectionStringEnv "${envName}". Use CONNECTOR_DB_URL_* or configure ALLOWED_CONNECTOR_DB_ENV_VARS.`);
      }
      if (process.env[envName]) return process.env[envName];
    }
    return String(this.settings.connectionString || '').trim();
  }

  buildReadOnlyQuery(params = {}, context = {}) {
    const table = assertSafeIdentifier(this.table, this.allowedTables, 'table');
    if (!this.allowedFields.length) {
      throw new Error('At least one approved column must be specified in allowedFields.');
    }
    const cols = this.allowedFields.map(c => assertSafeIdentifier(c, this.allowedFields, 'column'));
    const sqlCols = cols.map(quoteIdent).join(', ');
    const where = [];
    const values = [];

    const pushParam = val => {
      values.push(val);
      return `$${values.length}`;
    };

    // Mandatory customer isolation clause
    if (this.requiresCustomerAuth) {
      if (!context || !context.verifiedCustomerId) {
        throw new Error('Customer authentication is required for this table.');
      }
      const cidCol = assertSafeIdentifier(this.customerIdField, this.allowedFields, 'customerIdField');
      where.push(`${quoteIdent(cidCol)} = ${pushParam(String(context.verifiedCustomerId))}`);
    }

    if (params.orderId) {
      if (!this.orderIdColumn) throw new Error('UNSUPPORTED_FILTER: orderId');
      const col = assertSafeIdentifier(this.orderIdColumn, this.allowedFields, 'orderIdColumn');
      where.push(`${quoteIdent(col)} = ${pushParam(String(params.orderId))}`);
    }

    if (params.sku) {
      if (!this.skuColumn) throw new Error('UNSUPPORTED_FILTER: sku');
      const col = assertSafeIdentifier(this.skuColumn, this.allowedFields, 'skuColumn');
      where.push(`LOWER(${quoteIdent(col)}::text) = LOWER(${pushParam(String(params.sku).trim().slice(0, 80))})`);
    }

    if (params.category) {
      if (!this.categoryColumn) throw new Error('UNSUPPORTED_FILTER: category');
      const col = assertSafeIdentifier(this.categoryColumn, this.allowedFields, 'categoryColumn');
      where.push(`${quoteIdent(col)} ILIKE ${pushParam(`%${escapeLike(String(params.category).slice(0, 80))}%`)} ESCAPE '!'`);
    }

    if (params.dietary) {
      throw new Error('UNSUPPORTED_FILTER: dietary');
    }

    if (params.brand) {
      if (!this.brandColumn) throw new Error('UNSUPPORTED_FILTER: brand');
      const col = assertSafeIdentifier(this.brandColumn, this.allowedFields, 'brandColumn');
      where.push(`${quoteIdent(col)} ILIKE ${pushParam(`%${escapeLike(String(params.brand).slice(0, 80))}%`)} ESCAPE '!'`);
    }

    if (params.color) {
      if (!this.colorColumn) throw new Error('UNSUPPORTED_FILTER: color');
      const col = assertSafeIdentifier(this.colorColumn, this.allowedFields, 'colorColumn');
      where.push(`${quoteIdent(col)} ILIKE ${pushParam(`%${escapeLike(String(params.color).slice(0, 60))}%`)} ESCAPE '!'`);
    }

    if (params.size) {
      if (!this.sizeColumn) throw new Error('UNSUPPORTED_FILTER: size');
      const col = assertSafeIdentifier(this.sizeColumn, this.allowedFields, 'sizeColumn');
      where.push(`${quoteIdent(col)}::text ILIKE ${pushParam(escapeLike(String(params.size).slice(0, 30)))} ESCAPE '!'`);
    }

    if (params.excludeCategory) {
      if (!this.categoryColumn) throw new Error('UNSUPPORTED_FILTER: excludeCategory');
      const col = assertSafeIdentifier(this.categoryColumn, this.allowedFields, 'categoryColumn');
      const exList = Array.isArray(params.excludeCategory) ? params.excludeCategory : [params.excludeCategory];
      for (const ex of exList) {
        if (!ex) continue;
        where.push(`${quoteIdent(col)} NOT ILIKE ${pushParam(`%${escapeLike(String(ex).slice(0, 80))}%`)} ESCAPE '!'`);
      }
    }

    if (params.date) {
      if (!this.dateColumn) throw new Error('UNSUPPORTED_FILTER: date');
      const col = assertSafeIdentifier(this.dateColumn, this.allowedFields, 'dateColumn');
      where.push(`${quoteIdent(col)}::text ILIKE ${pushParam(`%${escapeLike(String(params.date).slice(0, 40))}%`)} ESCAPE '!'`);
    }

    const compileFilterExpr = expr => {
      if (!expr || typeof expr !== 'object') {
        throw new Error('UNSUPPORTED_FILTER: invalid_filterExpr');
      }
      if (expr.operator === 'AND' && Array.isArray(expr.conditions)) {
        if (!expr.conditions.length) throw new Error('UNSUPPORTED_FILTER: empty_and_expr');
        const parts = expr.conditions.map(compileFilterExpr);
        return `(${parts.join(' AND ')})`;
      }
      if (expr.operator === 'OR' && Array.isArray(expr.conditions)) {
        if (!expr.conditions.length) throw new Error('UNSUPPORTED_FILTER: empty_or_expr');
        const parts = expr.conditions.map(compileFilterExpr);
        return `(${parts.join(' OR ')})`;
      }
      if (expr.operator === 'NOT' && expr.condition) {
        return `(NOT ${compileFilterExpr(expr.condition)})`;
      }
      const ops = new Set(['<', '<=', '>', '>=', '=', '!=']);
      if (!ops.has(expr.operator)) {
        throw new Error(`UNSUPPORTED_FILTER: operator_${String(expr.operator || 'unknown')}`);
      }
      const colName = expr.field === 'price'
        ? this.priceColumn
        : (expr.field === 'stock'
            ? this.stockColumn
            : (expr.field === 'rating' ? this.ratingColumn : ''));
      if (!colName) throw new Error(`UNSUPPORTED_FILTER: ${expr.field}`);
      const col = assertSafeIdentifier(colName, this.allowedFields, `${expr.field}Column`);
      const numVal = Number(expr.value);
      if (!Number.isFinite(numVal)) {
        throw new Error(`UNSUPPORTED_FILTER: non_numeric_${expr.field}`);
      }
      const cmp = `${quoteIdent(col)} ${expr.operator} ${pushParam(numVal)}`;
      if (expr.field === 'price' && expr.currency) {
        const reqCur = String(expr.currency).toUpperCase();
        if (this.allowedFields.includes('currency')) {
          return `(${cmp} AND UPPER(${quoteIdent('currency')}::text) = ${pushParam(reqCur)})`;
        }
        if (reqCur !== this.defaultCurrency) {
          throw new Error('UNSUPPORTED_FILTER: currency');
        }
      }
      return cmp;
    };

    // Explicit currency filter when user specifies a currency (e.g. "under $600")
    if (params.currencyExplicit && params.currency) {
      const reqCur = String(params.currency).toUpperCase();
      if (this.allowedFields.includes('currency')) {
        where.push(`UPPER(${quoteIdent('currency')}::text) = ${pushParam(reqCur)}`);
      } else if (reqCur !== this.defaultCurrency) {
        throw new Error('UNSUPPORTED_FILTER: currency');
      }
    }

    if (params.filterExpr && typeof params.filterExpr === 'object') {
      const exprSql = compileFilterExpr(params.filterExpr);
      if (exprSql) where.push(exprSql);
    } else {
      if (params.maxPrice != null && params.maxPrice !== '') {
        if (!this.priceColumn) throw new Error('UNSUPPORTED_FILTER: maxPrice');
        const maxP = Number(params.maxPrice);
        if (Number.isFinite(maxP)) {
          const col = assertSafeIdentifier(this.priceColumn, this.allowedFields, 'priceColumn');
          const op = params.maxPriceInclusive === false ? '<' : '<=';
          where.push(`${quoteIdent(col)} ${op} ${pushParam(maxP)}`);
        }
      }

      if (params.minPrice != null && params.minPrice !== '') {
        if (!this.priceColumn) throw new Error('UNSUPPORTED_FILTER: minPrice');
        const minP = Number(params.minPrice);
        if (Number.isFinite(minP)) {
          const col = assertSafeIdentifier(this.priceColumn, this.allowedFields, 'priceColumn');
          const op = params.minPriceInclusive === false ? '>' : '>=';
          where.push(`${quoteIdent(col)} ${op} ${pushParam(minP)}`);
        }
      }
    }

    if (params.minStock != null && params.minStock !== '' && Number.isFinite(Number(params.minStock))) {
      if (!this.stockColumn) throw new Error('UNSUPPORTED_FILTER: minStock');
      const col = assertSafeIdentifier(this.stockColumn, this.allowedFields, 'stockColumn');
      const op = params.minStockInclusive === false ? '>' : '>=';
      where.push(`${quoteIdent(col)} ${op} ${pushParam(Number(params.minStock))}`);
    }
    if (params.maxStock != null && params.maxStock !== '' && Number.isFinite(Number(params.maxStock))) {
      if (!this.stockColumn) throw new Error('UNSUPPORTED_FILTER: maxStock');
      const col = assertSafeIdentifier(this.stockColumn, this.allowedFields, 'stockColumn');
      const op = params.maxStockInclusive === false ? '<' : '<=';
      where.push(`${quoteIdent(col)} ${op} ${pushParam(Number(params.maxStock))}`);
    }

    if (params.minRating != null && params.minRating !== '' && Number.isFinite(Number(params.minRating))) {
      if (!this.ratingColumn) throw new Error('UNSUPPORTED_FILTER: minRating');
      const col = assertSafeIdentifier(this.ratingColumn, this.allowedFields, 'ratingColumn');
      const op = params.minRatingInclusive === false ? '>' : '>=';
      where.push(`${quoteIdent(col)} ${op} ${pushParam(Number(params.minRating))}`);
    }

    // Availability status filter ('in_stock' | 'out_of_stock' | 'preorder' | 'any')
    const availStatus = params.availabilityStatus && params.availabilityStatus !== 'any'
      ? String(params.availabilityStatus).toLowerCase()
      : (params.inStockOnly ? 'in_stock' : 'any');
    if (availStatus === 'in_stock') {
      if (!this.stockColumn) throw new Error('UNSUPPORTED_FILTER: inStockOnly');
      const col = assertSafeIdentifier(this.stockColumn, this.allowedFields, 'stockColumn');
      where.push(`${quoteIdent(col)} > 0`);
    } else if (availStatus === 'out_of_stock') {
      if (!this.stockColumn) throw new Error('UNSUPPORTED_FILTER: out_of_stock');
      const col = assertSafeIdentifier(this.stockColumn, this.allowedFields, 'stockColumn');
      where.push(`${quoteIdent(col)} <= 0`);
    } else if (availStatus === 'preorder') {
      throw new Error('UNSUPPORTED_FILTER: preorder');
    }

    if (params.query) {
      if (!this.searchableColumns.length) throw new Error('UNSUPPORTED_FILTER: query requires a searchable column');
      const term = String(params.query).trim().slice(0, 120);
      if (term) {
        const placeholder = pushParam(`%${escapeLike(term)}%`);
        const orClauses = this.searchableColumns.map(c => {
          const safe = assertSafeIdentifier(c, this.allowedFields, 'searchableColumn');
          return `${quoteIdent(safe)}::text ILIKE ${placeholder} ESCAPE '!'`;
        });
        where.push(`(${orClauses.join(' OR ')})`);
      }
    }

    // Direction-aware keyset pagination with unique tie-breaker column across ALL rankings!
    //   - price_asc/desc, rating_desc, battery_desc, stock_desc
    //   - Handles nullable ranking columns consistently with `NULLS LAST` on EVERY page!
    //   - Rejects scalar cursors, missing tieBreakers, undefined values, or missing ranking columns!
    const rawCursor = params.afterCursor;
    const hasCursor = rawCursor !== undefined && rawCursor !== null && rawCursor !== '' && Boolean(this.cursorColumn);
    const hasAnyCursorRequest = rawCursor !== undefined && rawCursor !== null && rawCursor !== '';

    const applyRankedSort = (colName, colLabel, sortDir) => {
      const rCol = assertSafeIdentifier(colName, this.allowedFields, colLabel);
      const cmpOp = sortDir === 'DESC' ? '<' : '>';
      if (hasCursor) {
        const idCol = assertSafeIdentifier(this.cursorColumn, this.allowedFields, 'cursorColumn');
        if (typeof rawCursor !== 'object' || rawCursor.value === undefined || rawCursor.tieBreaker === undefined || rawCursor.tieBreaker === null) {
          throw new Error(`UNSUPPORTED_FILTER: afterCursor on ${params.sortBy} requires { value, tieBreaker }`);
        }
        if (rawCursor.value === null) {
          // Already inside the NULLS LAST tail: continue strictly through remaining NULL-ranked rows by tie-breaker!
          const tPh = pushParam(rawCursor.tieBreaker);
          where.push(`(${quoteIdent(rCol)} IS NULL AND ${quoteIdent(idCol)} ${cmpOp} ${tPh})`);
        } else {
          // Still inside non-null rows: continue strictly past tuple OR enter the NULLS LAST tail!
          const vPh = pushParam(rawCursor.value);
          const tPh = pushParam(rawCursor.tieBreaker);
          where.push(`((${quoteIdent(rCol)}, ${quoteIdent(idCol)}) ${cmpOp} (${vPh}, ${tPh}) OR ${quoteIdent(rCol)} IS NULL)`);
        }
        return ` ORDER BY ${quoteIdent(rCol)} ${sortDir} NULLS LAST, ${quoteIdent(idCol)} ${sortDir}`;
      }
      if (hasAnyCursorRequest && !this.cursorColumn) {
        throw new Error(`UNSUPPORTED_FILTER: afterCursor on ${params.sortBy} requires cursorColumn`);
      }
      return this.cursorColumn
        ? ` ORDER BY ${quoteIdent(rCol)} ${sortDir} NULLS LAST, ${quoteIdent(assertSafeIdentifier(this.cursorColumn, this.allowedFields, 'cursorColumn'))} ${sortDir}`
        : ` ORDER BY ${quoteIdent(rCol)} ${sortDir} NULLS LAST`;
    };

    let orderBySql = '';
    let rankingIsGlobal = true;
    if ((params.sortBy === 'price_asc' || params.sortBy === 'price_desc') && Boolean(this.priceColumn)) {
      orderBySql = applyRankedSort(this.priceColumn, 'priceColumn', params.sortBy === 'price_desc' ? 'DESC' : 'ASC');
    } else if (params.sortBy === 'rating_desc') {
      if (this.ratingColumn) {
        orderBySql = applyRankedSort(this.ratingColumn, 'ratingColumn', 'DESC');
      } else if (hasAnyCursorRequest) {
        throw new Error('UNSUPPORTED_FILTER: afterCursor on rating_desc requires ratingColumn');
      } else {
        rankingIsGlobal = false;
      }
    } else if (params.sortBy === 'battery_desc') {
      if (this.batteryColumn) {
        orderBySql = applyRankedSort(this.batteryColumn, 'batteryColumn', 'DESC');
      } else if (hasAnyCursorRequest) {
        throw new Error('UNSUPPORTED_FILTER: afterCursor on battery_desc requires batteryColumn');
      } else {
        rankingIsGlobal = false;
      }
    } else if (params.sortBy === 'stock_desc') {
      if (this.stockColumn) {
        orderBySql = applyRankedSort(this.stockColumn, 'stockColumn', 'DESC');
      } else if (hasAnyCursorRequest) {
        throw new Error('UNSUPPORTED_FILTER: afterCursor on stock_desc requires stockColumn');
      } else {
        rankingIsGlobal = false;
      }
    } else if (hasCursor) {
      const cCol = assertSafeIdentifier(this.cursorColumn, this.allowedFields, 'cursorColumn');
      const scalarVal = typeof rawCursor === 'object' ? rawCursor.tieBreaker ?? rawCursor.value : rawCursor;
      where.push(`${quoteIdent(cCol)} > ${pushParam(scalarVal)}`);
      orderBySql = ` ORDER BY ${quoteIdent(cCol)} ASC`;
    }

    const limit = Math.min(200, Math.max(1, Number(params.limit) || 6));
    const limitPh = pushParam(limit);
    const includeTotal = params.includeTotalCount !== false;
    const countExpr = includeTotal ? ', COUNT(*) OVER() AS _ec_total_matched' : '';
    const sql = `SELECT ${sqlCols}${countExpr} FROM ${quoteIdent(table)}${where.length ? ' WHERE ' + where.join(' AND ') : ''}${orderBySql} LIMIT ${limitPh}`;
    return { sql, values, includeTotal, rankingIsGlobal };
  }

  async executeReadOnly(sql, values = []) {
    if (typeof this.settings._queryFn === 'function') {
      return this.settings._queryFn(sql, values);
    }

    const dsn = this.getConnectionString();
    if (!dsn) throw new Error('PostgreSQL connection string (or connectionStringEnv) is not configured.');

    if (!this.pool) {
      const isLocal = /^postgres(ql)?:\/\/[^@]*@?(localhost|127\.0\.0\.1)\b/i.test(dsn);
      const rejectUnauthorized = process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'false' ? false : this.rejectUnauthorized;
      this.pool = new Pool({
        connectionString: dsn,
        ssl: this.settings.ssl === false || isLocal ? false : { rejectUnauthorized },
        max: 4,
        connectionTimeoutMillis: 5000
      });
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = '${Math.trunc(this.statementTimeoutMs)}ms'`);
      const result = await client.query(sql, values);
      await client.query('COMMIT');
      return result.rows;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async testConnection() {
    const start = Date.now();
    try {
      const table = assertSafeIdentifier(this.table, this.allowedTables, 'table');
      const cols = this.allowedFields.slice(0, 1).map(c => assertSafeIdentifier(c, this.allowedFields, 'column'));
      const sql = `SELECT ${quoteIdent(cols[0])} FROM ${quoteIdent(table)} LIMIT 1`;
      await this.executeReadOnly(sql, []);
      return {
        ok: true,
        latencyMs: Date.now() - start,
        summary: `Connected (read-only) — table "${table}" verified.`
      };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: err.message };
    }
  }

  /**
   * Normalizes raw PostgreSQL rows (custom column names & string-encoded
   * NUMERIC/BIGINT values from `node-pg`) into canonical fields consumed by
   * tool-router, response-composer, evidence-builder, and response-validator.
   */
  normalizeDbRow(row = {}) {
    if (!row || typeof row !== 'object') return {};
    const out = { ...row };
    delete out._ec_total_matched;

    const mapAlias = (col, canonical, { force = false } = {}) => {
      if (!col) return;
      if (!force && out[canonical] !== undefined) return;
      if (Object.prototype.hasOwnProperty.call(out, col)) out[canonical] = out[col];
    };

    // Owner's EXPLICIT column mappings ALWAYS take precedence over raw canonical names!
    // (e.g. priceColumn: 'final_amount' overrides raw row.price; stockColumn: 'qty' overrides row.stock)
    mapAlias(this.nameColumn, 'name', { force: true });
    mapAlias(this.skuColumn, 'sku', { force: true });
    mapAlias(this.priceColumn, 'price', { force: true });
    mapAlias(this.stockColumn, 'stock', { force: true });
    mapAlias(this.categoryColumn, 'category', { force: true });
    mapAlias(this.brandColumn, 'brand', { force: true });
    mapAlias(this.colorColumn, 'color', { force: true });
    mapAlias(this.sizeColumn, 'size', { force: true });
    mapAlias(this.dateColumn, 'date', { force: true });
    mapAlias(this.orderIdColumn, 'orderId', { force: true });
    mapAlias(this.ratingColumn, 'rating', { force: true });
    mapAlias(this.batteryColumn, 'batteryHours', { force: true });

    // Preserve raw unmapped price/stock under distinct metadata if overwritten by explicit mapping
    if (this.priceColumn && this.priceColumn !== 'price' && Object.prototype.hasOwnProperty.call(row, 'price') && out.originalPrice === undefined) {
      out.originalPrice = row.price;
    }
    // If owner explicitly mapped stockColumn, don't let stale raw boolean flags contradict it!
    if (this.stockColumn && this.stockColumn !== 'inStock' && this.stockColumn !== 'available') {
      delete out.inStock;
      delete out.available;
    }

    for (const [srcCol, canonical] of Object.entries(this.fieldMap)) {
      mapAlias(srcCol, canonical, { force: true });
    }

    // Coerce node-pg NUMERIC / DECIMAL / BIGINT strings into finite JS numbers
    for (const numField of ['price', 'sellingPrice', 'originalPrice', 'discountedPrice', 'stock', 'quantity', 'rating', 'batteryHours']) {
      if (typeof out[numField] === 'string' && out[numField].trim() !== '' && /^-?\d+(?:\.\d+)?$/.test(out[numField].trim())) {
        const parsed = Number(out[numField].trim());
        if (Number.isFinite(parsed)) out[numField] = parsed;
      }
    }

    if (!out.currency && (out.price !== undefined || out.sellingPrice !== undefined)) {
      out.currency = this.defaultCurrency;
    }
    return out;
  }

  /**
   * Targeted batched SKU lookup (`WHERE LOWER("sku") = ANY($1::text[])`) for
   * conflict resolution against lower-priority local sources past 200 records.
   */
  async lookupByIds(ids = [], context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;
    const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map(x => String(x || '').trim().toLowerCase()).filter(Boolean))].slice(0, 200);
    if (!cleanIds.length) return { ok: true, records: [] };
    if (!this.skuColumn) return { ok: false, error: 'unsupported_filter', message: 'skuColumn is not configured' };

    const table = assertSafeIdentifier(this.table, this.allowedTables, 'table');
    const cols = this.allowedFields.map(c => assertSafeIdentifier(c, this.allowedFields, 'column'));
    const skuCol = assertSafeIdentifier(this.skuColumn, this.allowedFields, 'skuColumn');
    const where = [`LOWER(${quoteIdent(skuCol)}::text) = ANY($1::text[])`];
    const values = [cleanIds];

    if (this.requiresCustomerAuth) {
      if (!context || !context.verifiedCustomerId) {
        return { ok: false, error: 'auth_required', message: 'Customer authentication required.' };
      }
      const cidCol = assertSafeIdentifier(this.customerIdField, this.allowedFields, 'customerIdField');
      values.push(String(context.verifiedCustomerId));
      where.push(`${quoteIdent(cidCol)} = $${values.length}`);
    }

    const sql = `SELECT ${cols.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)} WHERE ${where.join(' AND ')}`;
    const rows = await this.executeReadOnly(sql, values);
    return {
      ok: true,
      records: rows.map(r => this.normalizeDbRow(r))
    };
  }

  async query(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    let built;
    try {
      built = this.buildReadOnlyQuery(params, context);
    } catch (err) {
      if (String(err.message || '').startsWith('UNSUPPORTED_FILTER:')) {
        return {
          ok: false,
          error: 'unsupported_filter',
          message: err.message
        };
      }
      throw err;
    }
    const rows = await this.executeReadOnly(built.sql, built.values);
    const totalMatched = rows.length > 0 && rows[0]._ec_total_matched != null
      ? Number(rows[0]._ec_total_matched)
      : rows.length;
    const cleanRows = rows.map(r => this.normalizeDbRow(r));
    return {
      ok: true,
      connectorId: this.id,
      connectorName: this.name,
      connectorType: this.type,
      capability: this.capability,
      records: cleanRows,
      totalMatched,
      totalIsExact: built.includeTotal,
      rankingIsGlobal: built.rankingIsGlobal !== false,
      sources: [{ label: `${this.name} (${this.table})`, type: this.type }]
    };
  }

  toPublicSummary() {
    return {
      ...super.toPublicSummary(),
      table: this.table,
      allowedTables: this.allowedTables,
      usesEnvSecret: Boolean(this.settings.connectionStringEnv)
    };
  }

  async close() {
    if (this.pool) {
      await this.pool.end().catch(() => {});
      this.pool = null;
    }
  }
}

module.exports = { PostgresConnector, assertSafeIdentifier };
