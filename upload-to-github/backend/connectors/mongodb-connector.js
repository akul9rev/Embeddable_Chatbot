'use strict';

/**
 * Optional Lazy-Loaded Read-Only MongoDB / Atlas Connector (v4.0).
 *
 * Requires optional user-installed package `mongodb` (`npm install mongodb`).
 * Enforces allowlisted collections, field projection, bounded limits, and
 * rejects dangerous operator injection (`$where`, `$function`, `$eval`, `$accumulator`).
 */

const { BaseConnector, projectRecord } = require('./base-connector');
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

    const collName = this._assertCollection(this.collection);
    const filter = {};
    if (this.requiresCustomerAuth) {
      filter[this.customerIdField] = String(context.verifiedCustomerId);
    }
    if (params.maxPrice != null && Number.isFinite(Number(params.maxPrice))) {
      filter[this.priceField] = { $lte: Number(params.maxPrice) };
    }
    if (params.inStockOnly) {
      filter[this.stockField] = { $gt: 0 };
    }
    if (params.query) {
      const escaped = String(params.query).trim().slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter[this.nameField] = { $regex: escaped, $options: 'i' };
    }
    assertSafeFilter(filter);

    const projection = { _id: 0 };
    for (const f of this.allowedFields) projection[f] = 1;
    const limit = Math.min(200, Math.max(1, Number(params.limit) || 20));
    const skip = Math.max(0, Number(params.offset) || 0);

    return this._withClient(async db => {
      const coll = db.collection(collName);
      const totalMatched = await coll.countDocuments(filter);
      const docs = await coll.find(filter, { projection }).skip(skip).limit(limit).toArray();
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
