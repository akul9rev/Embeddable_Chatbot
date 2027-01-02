'use strict';

/**
 * Optional Lazy-Loaded Read-Only MongoDB / Atlas Connector (v4.0).
 *
 * Requires optional user-installed package `mongodb` (`npm install mongodb`).
 * Enforces allowlisted collections, field projection, bounded limits, and
 * rejects dangerous operator injection (`$where`, `$function`, `$eval`, `$accumulator`).
 */

const { BaseConnector, projectRecord, stockPredicates } = require('./base-connector');
const { isAllowedConnectorDbEnv } = require('../security/privacy-policy');

const SAFE_COLL_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const FORBIDDEN_OPERATORS = new Set(['$where', '$function', '$eval', '$accumulator']);

function assertSafeFilter(obj) {
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_OPERATORS.has(k)) {
      throw new Error(`Forbidden MongoDB operator "${k}".`);
    }
    if (v && typeof v === 'object') assertSafeFilter(v);
  }
}

function loadMongoDriver() {
  try {
    return require('mongodb');
  } catch {
    throw new Error('MongoDB connector requires the optional `mongodb` driver. Install it with `npm install mongodb` on your server.');
  }
}

class MongoDbConnector extends BaseConnector {
  constructor(def = {}) {
    super({ ...def, type: 'mongodb' });
    this.allowedCollections = Array.isArray(this.settings.allowedCollections) ? this.settings.allowedCollections.map(String) : [];
    this.collection = String(this.settings.collection || this.allowedCollections[0] || '').trim();
    this.dbName = String(this.settings.database || '').trim();
    this.idField = String(this.settings.idField || this.settings.skuField || 'sku').trim();
    this.categoryField = String(this.settings.categoryField || 'category').trim();
    this.priceField = String(this.settings.priceField || 'price').trim();
    this.stockField = String(this.settings.stockField || 'stock').trim();
    this.nameField = String(this.settings.nameField || 'name').trim();
  }

  getCapabilities() {
    return {
      readOnly: true,
      search: true,
      getById: false,
      aggregate: false,
      discoverSchema: true,
      suggestMappings: false,
      pagination: true,
      freshness: true,
      optionalDriver: 'mongodb'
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
    if (!this.collection || !SAFE_COLL_RE.test(this.collection)) {
      errors.push('A valid allowlisted collection name is required.');
    }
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

  _assertCollection(name) {
    if (!SAFE_COLL_RE.test(name)) throw new Error('Invalid collection name.');
    if (this.allowedCollections.length && !this.allowedCollections.includes(name)) {
      throw new Error(`Collection "${name}" is not in the approved allowlist.`);
    }
    return name;
  }

  async _withClient(fn) {
    const uri = this.getConnectionString();
    if (!uri) throw new Error('MongoDB connection string is not configured.');
    const { MongoClient } = this.settings._driverOverride || loadMongoDriver();
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    try {
      const db = this.dbName ? client.db(this.dbName) : client.db();
      return await fn(db);
    } finally {
      await client.close().catch(() => {});
    }
  }

  async testConnection() {
    const start = Date.now();
    try {
      return await this._withClient(async db => {
        const coll = this._assertCollection(this.collection);
        const count = await db.collection(coll).countDocuments({});
        return { ok: true, latencyMs: Date.now() - start, summary: `Connected (read-only) — ${count} document(s) in "${coll}".` };
      });
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: err.message };
    }
  }

  async discoverSchema() {
    return this._withClient(async db => {
      const list = await db.listCollections().toArray();
      const filtered = this.allowedCollections.length
        ? list.filter(c => this.allowedCollections.includes(c.name))
        : list;
      return {
        ok: true,
        engine: 'mongodb',
        tables: filtered.map(c => ({ name: c.name, kind: 'collection', columns: [] }))
      };
    });
  }

  async query(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    // Loudly reject unsupported filters — never silently drop constraints!
    for (const badKey of ['dietary', 'minRating', 'color', 'size', 'filterExpr', 'excludeCategory', 'excludeKeywords', 'excludeNames', 'minRamGb', 'brand']) {
      if (params[badKey] !== undefined && params[badKey] !== null && params[badKey] !== '' && !(Array.isArray(params[badKey]) && params[badKey].length === 0)) {
        const err = new Error(`UNSUPPORTED_FILTER: "${badKey}" is not supported by MongoDB connector.`);
        err.code = 'UNSUPPORTED_FILTER';
        throw err;
      }
    }

    const collName = this._assertCollection(this.collection);
    const filter = {};
    if (this.requiresCustomerAuth) {
      filter[this.customerIdField] = String(context.verifiedCustomerId);
    }
    if (params.orderId) {
      if (!this.allowedFields.includes(this.orderIdColumn)) throw new Error('UNSUPPORTED_FILTER: order ID field is not configured.');
      filter.$and = [{ [this.orderIdColumn]: String(params.orderId).trim() }];
    }
    if (params.sku || params.id) {
      filter[this.idField] = String(params.sku || params.id).trim();
    }
    if (params.category) {
      const catEsc = String(params.category).trim().slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter[this.categoryField] = { $regex: catEsc, $options: 'i' };
    }
    const priceCond = {};
    if (params.maxPrice != null && params.maxPrice !== '' && Number.isFinite(Number(params.maxPrice))) {
      priceCond[params.maxPriceInclusive === false ? '$lt' : '$lte'] = Number(params.maxPrice);
    }
    if (params.minPrice != null && params.minPrice !== '' && Number.isFinite(Number(params.minPrice))) {
      priceCond[params.minPriceInclusive === false ? '$gt' : '$gte'] = Number(params.minPrice);
    }
    if (Object.keys(priceCond).length > 0) filter[this.priceField] = priceCond;

    const stockOps = { '>': '$gt', '>=': '$gte', '<': '$lt', '<=': '$lte' };
    for (const [op, value] of stockPredicates(params)) {
      if (!this.allowedFields.includes(this.stockField)) throw new Error('UNSUPPORTED_FILTER: stock field is not configured.');
      // Separate terms preserve every bound, including an existing availability constraint.
      (filter.$and ??= []).push({ [this.stockField]: { [stockOps[op]]: value } });
    }
    if (params.query) {
      const escaped = String(params.query).trim().slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter[this.nameField] = { $regex: escaped, $options: 'i' };
    }
    assertSafeFilter(filter);

    const sort = params.sortBy === 'price_asc'
      ? { [this.priceField]: 1, [this.idField]: 1 }
      : params.sortBy === 'price_desc'
        ? { [this.priceField]: -1, [this.idField]: 1 }
        : { [this.idField]: 1 };

    const projection = { _id: 0 };
    for (const f of this.allowedFields) projection[f] = 1;
    const limit = Math.min(200, Math.max(1, Number(params.limit) || 20));
    const skip = Math.max(0, Number(params.offset) || 0);

    return this._withClient(async db => {
      const coll = db.collection(collName);
      const totalMatched = await coll.countDocuments(filter);
      const cursor = coll.find(filter, { projection });
      const sorted = typeof cursor.sort === 'function' ? cursor.sort(sort) : cursor;
      const docs = await sorted.skip(skip).limit(limit).toArray();
      return {
        ok: true,
        connectorId: this.id,
        connectorName: this.name,
        connectorType: this.type,
        capability: this.capability,
        records: docs.map(d => projectRecord(d, this.allowedFields)),
        totalMatched,
        pagination: { limit, offset: skip, hasMore: skip + docs.length < totalMatched },
        sources: [{ label: this.name, type: 'mongodb' }]
      };
    });
  }
}

module.exports = { MongoDbConnector, assertSafeFilter };
