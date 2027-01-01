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
  }

  loadSeedDefs() {
    const seeded = readJsonSafe(this.seedFile, []);
    return Array.isArray(seeded) ? seeded : [];
  }

  loadCustomDefs() {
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
    return list;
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
      type,
      capability: String(rawDef.capability || 'general').toLowerCase(),
      description: String(rawDef.description || '').slice(0, 240),
      enabled: rawDef.enabled !== false,
      readOnly: true, // Enforced read-only by default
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
    writeJsonAtomic(this.connectorsFile, list);
    return instantiateConnector(clean).toPublicSummary();
  }

  deleteConnector(connectorId) {
    const list = this.loadCustomDefs();
    const next = list.filter(d => d.id !== connectorId);
    if (next.length === list.length) return false;
    writeJsonAtomic(this.connectorsFile, next);
    return true;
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
