'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CONNECTOR_TYPES, SUPPORTED_IMPLEMENTED_TYPES } = require('./base-connector');
const { JsonConnector } = require('./json-connector');
const { CsvConnector } = require('./csv-connector');
const { DocsConnector } = require('./docs-connector');
const { WebsiteConnector } = require('./website-connector');
const { RestApiConnector } = require('./rest-api-connector');
const { PostgresConnector } = require('./postgres-connector');

const STORE_DIR = path.join(__dirname, '..', '..', 'data', 'store');
const CONNECTORS_FILE = path.join(STORE_DIR, 'connectors.json');
const DEMO_CONNECTORS_FILE = path.join(__dirname, '..', '..', 'data', 'demo-datasets', 'connectors.seed.json');

function instantiateConnector(def) {
  if (!def || typeof def !== 'object') throw new Error('Invalid connector definition.');
  const type = String(def.type || '').toLowerCase();
  if (!SUPPORTED_IMPLEMENTED_TYPES.has(type)) {
    throw new Error(`Connector type "${type}" is planned but not yet implemented.`);
  }
  switch (type) {
    case 'json': return new JsonConnector(def);
    case 'csv': return new CsvConnector(def);
    case 'docs': return new DocsConnector(def);
    case 'website': return new WebsiteConnector(def);
    case 'rest-api': return new RestApiConnector(def);
    case 'postgres':
    case 'supabase': return new PostgresConnector(def);
    default: throw new Error(`Unsupported connector type: ${type}`);
  }
}

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

class ConnectorRegistry {
  constructor(options = {}) {
    this.connectorsFile = options.connectorsFile || CONNECTORS_FILE;
    this.seedFile = options.seedFile || DEMO_CONNECTORS_FILE;
    this.storage = options.storage || null;
    this.memoryCache = null; // hydrated from durable DB when storage.mode === 'postgres'
  }

  attachStorage(storage) {
    this.storage = storage;
  }

  async hydrateFromStorage() {
    if (!this.storage) return;
    const defs = await this.storage.listConnectorDefs();
    this.memoryCache = Array.isArray(defs) ? defs : [];
  }

  loadSeedDefs() {
    const seeded = readJsonSafe(this.seedFile, []);
    return Array.isArray(seeded) ? seeded : [];
  }

  loadCustomDefs() {
    if (this.storage?.mode === 'postgres' && Array.isArray(this.memoryCache)) {
      return this.memoryCache;
    }
    const custom = readJsonSafe(this.connectorsFile, []);
    return Array.isArray(custom) ? custom : [];
  }

  loadAllDefs(configId = null) {
    const map = new Map();
    for (const def of this.loadSeedDefs()) map.set(def.id, { ...def, isDemoSeed: true });
    for (const def of this.loadCustomDefs()) map.set(def.id, { ...def, isDemoSeed: false });
    let list = [...map.values()];
    if (configId) {
      const cid = String(configId).toLowerCase();
      list = list.filter(d => String(d.configId || '').toLowerCase() === cid);
    }
    // Authoritative ordering: explicit priority DESC, then newest updatedAt DESC
    return list.sort((a, b) => {
      const pDiff = (Number(b.priority) || 0) - (Number(a.priority) || 0);
      if (pDiff !== 0) return pDiff;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
  }

  getConnectorsForConfig(configId, { enabledOnly = true } = {}) {
    return this.loadAllDefs(configId)
      .filter(def => (!enabledOnly || def.enabled !== false))
      .map(def => instantiateConnector(def));
  }

  listPublicSummaries(configId = null, allowedConfigIds = null) {
    let defs = this.loadAllDefs(configId);
    if (Array.isArray(allowedConfigIds)) {
      const set = new Set(allowedConfigIds);
      defs = defs.filter(d => set.has(String(d.configId || '').toLowerCase()));
    }
    return defs.map(def => {
      const inst = instantiateConnector(def);
      return { ...inst.toPublicSummary(), isDemoSeed: Boolean(def.isDemoSeed) };
    });
  }

  getConnectorById(connectorId) {
    const def = this.loadAllDefs().find(d => d.id === connectorId);
    if (!def) return null;
    return { def, instance: instantiateConnector(def) };
  }

  saveConnector(rawDef) {
    const type = String(rawDef.type || '').toLowerCase();
    if (!SUPPORTED_IMPLEMENTED_TYPES.has(type)) {
      throw new Error(`Connector type "${type}" is planned but not yet implemented.`);
    }
    const id = String(rawDef.id || `conn_${crypto.randomBytes(5).toString('hex')}`).trim();
    const clean = {
      id,
      configId: String(rawDef.configId || 'default').toLowerCase(),
      name: String(rawDef.name || `${type} connector`).trim().slice(0, 80),
      sourceKey: String(rawDef.sourceKey || '').trim(),
      type,
      capability: String(rawDef.capability || 'general').toLowerCase(),
      description: String(rawDef.description || '').slice(0, 240),
      enabled: rawDef.enabled !== false,
      readOnly: true, // Enforced read-only by default
      priority: Number.isFinite(Number(rawDef.priority)) ? Number(rawDef.priority) : 0,
      version: Math.max(1, Number(rawDef.version) || 1),
      requiresCustomerAuth: Boolean(rawDef.requiresCustomerAuth),
      customerIdField: String(rawDef.customerIdField || '').trim(),
      allowedFields: Array.isArray(rawDef.allowedFields) ? rawDef.allowedFields.map(String) : [],
      settings: rawDef.settings && typeof rawDef.settings === 'object' ? rawDef.settings : {},
      updatedAt: new Date().toISOString()
    };

    // Validate instantiation succeeds before persisting
    instantiateConnector(clean);

    const list = this.loadCustomDefs();
    const idx = list.findIndex(d => d.id === id);
    if (idx === -1) list.push(clean);
    else list[idx] = clean;
    if (Array.isArray(this.memoryCache)) this.memoryCache = list;
    if (this.storage?.mode !== 'postgres') {
      writeJsonAtomic(this.connectorsFile, list);
    }
    return instantiateConnector(clean).toPublicSummary();
  }

  async saveConnectorAsync(rawDef) {
    const type = String(rawDef.type || '').toLowerCase();
    if (!SUPPORTED_IMPLEMENTED_TYPES.has(type)) {
      throw new Error(`Connector type "${type}" is planned but not yet implemented.`);
    }
    const id = String(rawDef.id || `conn_${crypto.randomBytes(5).toString('hex')}`).trim();
    const clean = {
      id,
      configId: String(rawDef.configId || 'default').toLowerCase(),
      name: String(rawDef.name || `${type} connector`).trim().slice(0, 80),
      sourceKey: String(rawDef.sourceKey || '').trim(),
      type,
      capability: String(rawDef.capability || 'general').toLowerCase(),
      description: String(rawDef.description || '').slice(0, 240),
      enabled: rawDef.enabled !== false,
      readOnly: true,
      priority: Number.isFinite(Number(rawDef.priority)) ? Number(rawDef.priority) : 0,
      version: Math.max(1, Number(rawDef.version) || 1),
      requiresCustomerAuth: Boolean(rawDef.requiresCustomerAuth),
      customerIdField: String(rawDef.customerIdField || '').trim(),
      allowedFields: Array.isArray(rawDef.allowedFields) ? rawDef.allowedFields.map(String) : [],
      settings: rawDef.settings && typeof rawDef.settings === 'object' ? rawDef.settings : {},
      updatedAt: new Date().toISOString()
    };

    instantiateConnector(clean);

    if (this.storage) {
      await this.storage.saveConnectorDef(clean);
      await this.hydrateFromStorage();
      return instantiateConnector(clean).toPublicSummary();
    }
    return this.saveConnector(clean);
  }

  deleteConnector(connectorId) {
    const list = this.loadCustomDefs();
    const next = list.filter(d => d.id !== connectorId);
    if (next.length === list.length) return false;
    if (Array.isArray(this.memoryCache)) this.memoryCache = next;
    if (this.storage?.mode !== 'postgres') {
      writeJsonAtomic(this.connectorsFile, next);
    }
    return true;
  }

  async deleteConnectorAsync(connectorId) {
    if (this.storage) {
      const ok = await this.storage.deleteConnectorDef(connectorId);
      await this.hydrateFromStorage();
      return ok;
    }
    return this.deleteConnector(connectorId);
  }

  listSupportedTypes() {
    return CONNECTOR_TYPES;
  }
}

module.exports = {
  ConnectorRegistry,
  instantiateConnector,
  CONNECTOR_TYPES,
  SUPPORTED_IMPLEMENTED_TYPES
};
