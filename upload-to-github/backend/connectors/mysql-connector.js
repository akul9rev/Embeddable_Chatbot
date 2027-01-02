'use strict';

/**
 * Optional Lazy-Loaded Read-Only MySQL / MariaDB Connector (v4.0).
 *
 * Requires optional user-installed package `mysql2` (`npm install mysql2`).
 * Never fakes success when the driver is missing.
 */

const { escapeLike, BaseConnector, projectRecord, stockPredicates } = require('./base-connector');
const { isAllowedConnectorDbEnv } = require('../security/privacy-policy');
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

function qMy(name) {
  return `\`${String(name).replace(/`/g, '``')}\``;
}

function loadMysql2() {
  try {
    return require('mysql2/promise');
  } catch {
    throw new Error('MySQL/MariaDB connector requires the optional `mysql2` driver. Install it with `npm install mysql2` on your server.');
  }
}

class MySqlConnector extends BaseConnector {
  constructor(def = {}) {
    super({ ...def, type: def.type === 'mariadb' ? 'mariadb' : 'mysql' });
    this.allowedTables = Array.isArray(this.settings.allowedTables) ? this.settings.allowedTables.map(String) : [];
    this.table = String(this.settings.table || this.allowedTables[0] || '').trim();
    this.idColumn = String(this.settings.idColumn || this.settings.skuColumn || '').trim();
    this.priceColumn = String(this.settings.priceColumn || '').trim();
    this.stockColumn = String(this.settings.stockColumn || '').trim();
    this.categoryColumn = String(this.settings.categoryColumn || '').trim();
    this.nameColumn = String(this.settings.nameColumn || '').trim();
    this.searchableColumns = (Array.isArray(this.settings.searchableColumns) ? this.settings.searchableColumns : []).map(String).map(c => c.trim()).filter(Boolean);
    if (!this.searchableColumns.length && this.nameColumn) this.searchableColumns = [this.nameColumn];
  }

  getCapabilities() {
    return {
      readOnly: true,
      search: true,
      getById: false,
      aggregate: false,
      discoverSchema: true,
      suggestMappings: true,
      pagination: true,
      freshness: true,
      optionalDriver: 'mysql2'
    };
  }

  validateConfig() {
    const base = super.validateConfig();
    const errors = [...base.errors];
    if (!this.settings.connectionStringEnv && !this.settings.connectionString) {
      errors.push('settings.connectionStringEnv (preferred: CONNECTOR_DB_URL_*) is required.');
    }
    if (this.settings.connectionStringEnv && !isAllowedConnectorDbEnv(this.settings.connectionStringEnv)) {
      errors.push(`Disallowed connectionStringEnv "${this.settings.connectionStringEnv}".`);
    }
    if (!this.table) errors.push('settings.table (or settings.allowedTables) is required.');
    if (!this.allowedFields.length) errors.push('allowedFields allowlist is required.');
    return { ok: errors.length === 0, errors };
  }

  getConnectionString() {
    const envName = String(this.settings.connectionStringEnv || '').trim();
    if (envName) {
      if (!isAllowedConnectorDbEnv(envName)) {
        throw new Error(`Disallowed connectionStringEnv "${envName}".`);
      }
      if (process.env[envName]) return process.env[envName];
    }
    return String(this.settings.connectionString || '').trim();
  }

  async _withReadOnlyConn(fn) {
    const dsn = this.getConnectionString();
    if (!dsn) throw new Error('MySQL/MariaDB connection string is not configured.');
    const mysql = this.settings._driverOverride || loadMysql2();
    const conn = await mysql.createConnection({ uri: dsn, connectTimeout: 5000 });
    try {
      await conn.query('SET TRANSACTION READ ONLY');
      return await fn(conn);
    } finally {
      await conn.end().catch(() => {});
    }
  }

  async testConnection() {
    const start = Date.now();
    try {
      return await this._withReadOnlyConn(async conn => {
        const table = assertIdent(this.table, this.allowedTables, 'table');
        const [rows] = await conn.execute(`SELECT COUNT(*) AS n FROM ${qMy(table)}`);
        return { ok: true, latencyMs: Date.now() - start, summary: `Connected (read-only) — ${Number(rows?.[0]?.n || 0)} row(s) in "${table}".` };
      });
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: err.message };
    }
  }

  async discoverSchema() {
    return this._withReadOnlyConn(async conn => {
      const [cols] = await conn.execute(
        'SELECT TABLE_NAME AS tableName, COLUMN_NAME AS name, DATA_TYPE AS dataType, IS_NULLABLE AS nullable FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION LIMIT 500'
      );
      const grouped = new Map();
      for (const c of cols) {
        if (this.allowedTables.length && !this.allowedTables.includes(c.tableName)) continue;
        if (!grouped.has(c.tableName)) grouped.set(c.tableName, []);
        grouped.get(c.tableName).push({ name: c.name, dataType: c.dataType, nullable: c.nullable === 'YES' });
      }
      const tables = Array.from(grouped.entries()).map(([name, columns]) => ({
        name, kind: 'table', columns, mappings: mapTableColumns(columns)
      }));
      return { ok: true, engine: this.type, tables };
    });
  }

  async suggestMappings() {
    const schema = await this.discoverSchema();
    const t = schema.tables.find(x => x.name === this.table) || schema.tables[0];
    return { ok: true, table: t?.name || null, mappings: t?.mappings || [] };
  }

  async query(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    // Loudly reject unsupported filters — never silently drop constraints!
    for (const badKey of ['dietary', 'minRating', 'color', 'size', 'filterExpr', 'excludeCategory', 'excludeKeywords', 'excludeNames', 'minRamGb', 'brand']) {
      if (params[badKey] !== undefined && params[badKey] !== null && params[badKey] !== '' && !(Array.isArray(params[badKey]) && params[badKey].length === 0)) {
        const err = new Error(`UNSUPPORTED_FILTER: "${badKey}" is not supported by ${this.type} connector.`);
        err.code = 'UNSUPPORTED_FILTER';
        throw err;
      }
    }

    const table = assertIdent(this.table, this.allowedTables, 'table');
    const cols = this.allowedFields.map(c => assertIdent(c, this.allowedFields, 'column'));
    const where = [];
    const values = [];

    if (this.requiresCustomerAuth) {
      where.push(`${qMy(assertIdent(this.customerIdField, this.allowedFields, 'customerIdField'))} = ?`);
      values.push(String(context.verifiedCustomerId));
    }
    if (params.orderId) {
      if (!this.orderIdColumn) throw new Error('UNSUPPORTED_FILTER: order ID column is not configured.');
      const orderCol = assertIdent(this.orderIdColumn, this.allowedFields, 'orderIdColumn');
      where.push(qMy(orderCol) + ' = ?');
      values.push(String(params.orderId).trim());
    }
    if (params.sku || params.id) {
      if (!this.idColumn) throw new Error('UNSUPPORTED_FILTER: id/sku column is not configured.');
      where.push(`LOWER(${qMy(assertIdent(this.idColumn, this.allowedFields, 'idColumn'))}) = LOWER(?)`);
      values.push(String(params.sku || params.id).trim());
    }
    if (params.category) {
      if (!this.categoryColumn) throw new Error('UNSUPPORTED_FILTER: category column is not configured.');
      where.push(`LOWER(${qMy(assertIdent(this.categoryColumn, this.allowedFields, 'categoryColumn'))}) LIKE LOWER(?) ESCAPE '!'`);
      values.push(`%${escapeLike(String(params.category).trim().slice(0, 80))}%`);
    }
    if (params.maxPrice != null && params.maxPrice !== '' && Number.isFinite(Number(params.maxPrice))) {
      if (!this.priceColumn) throw new Error('UNSUPPORTED_FILTER: price column is not configured.');
      where.push(`${qMy(assertIdent(this.priceColumn, this.allowedFields, 'priceColumn'))} ${params.maxPriceInclusive === false ? '<' : '<='} ?`);
      values.push(Number(params.maxPrice));
    }
    if (params.minPrice != null && params.minPrice !== '' && Number.isFinite(Number(params.minPrice))) {
      if (!this.priceColumn) throw new Error('UNSUPPORTED_FILTER: price column is not configured.');
      where.push(`${qMy(assertIdent(this.priceColumn, this.allowedFields, 'priceColumn'))} ${params.minPriceInclusive === false ? '>' : '>='} ?`);
      values.push(Number(params.minPrice));
    }
    for (const [op, value] of stockPredicates(params)) {
      if (!this.stockColumn) throw new Error('UNSUPPORTED_FILTER: stock column is not configured.');
      where.push(qMy(assertIdent(this.stockColumn, this.allowedFields, 'stockColumn')) + ' ' + op + ' ?');
      values.push(value);
    }
    if (params.query) {
      if (!this.searchableColumns.length) throw new Error('UNSUPPORTED_FILTER: query requires a searchable column');
      const pattern = '%' + escapeLike(String(params.query).trim().slice(0, 120)) + '%';
      const terms = this.searchableColumns.map(column => {
        const col = assertIdent(column, this.allowedFields, 'searchableColumn');
        values.push(pattern);
        return "LOWER(" + qMy(col) + ") LIKE LOWER(?) ESCAPE '!'";
      });
      where.push('(' + terms.join(' OR ') + ')');
    }

    const tieCol = this.idColumn && this.allowedFields.includes(this.idColumn)
      ? qMy(assertIdent(this.idColumn, this.allowedFields, 'idColumn'))
      : (this.nameColumn && this.allowedFields.includes(this.nameColumn) ? qMy(assertIdent(this.nameColumn, this.allowedFields, 'nameColumn')) : null);
    let orderSql = '';
    if (params.sortBy === 'price_asc' && this.priceColumn) {
      const pCol = qMy(assertIdent(this.priceColumn, this.allowedFields, 'priceColumn'));
      orderSql = `ORDER BY ${pCol} IS NULL ASC, ${pCol} ASC${tieCol ? `, ${tieCol} ASC` : ''}`;
    } else if (params.sortBy === 'price_desc' && this.priceColumn) {
      const pCol = qMy(assertIdent(this.priceColumn, this.allowedFields, 'priceColumn'));
      orderSql = `ORDER BY ${pCol} IS NULL ASC, ${pCol} DESC${tieCol ? `, ${tieCol} ASC` : ''}`;
    } else if (tieCol) {
      orderSql = `ORDER BY ${tieCol} ASC`;
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.min(200, Math.max(1, Number(params.limit) || 20));
    const offset = Math.max(0, Number(params.offset) || 0);

    return this._withReadOnlyConn(async conn => {
      const [cntRows] = await conn.execute(`SELECT COUNT(*) AS n FROM ${qMy(table)} ${whereSql}`, values);
      const totalMatched = Number(cntRows?.[0]?.n || 0);
      const [rows] = await conn.execute(
        `SELECT ${cols.map(qMy).join(', ')} FROM ${qMy(table)} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`,
        [...values, limit, offset]
      );
      return {
        ok: true,
        connectorId: this.id,
        connectorName: this.name,
        connectorType: this.type,
        capability: this.capability,
        records: (rows || []).map(r => projectRecord(r, this.allowedFields)),
        totalMatched,
        pagination: { limit, offset, hasMore: offset + (rows?.length || 0) < totalMatched },
        sources: [{ label: this.name, type: this.type }]
      };
    });
  }
}

module.exports = { MySqlConnector };
