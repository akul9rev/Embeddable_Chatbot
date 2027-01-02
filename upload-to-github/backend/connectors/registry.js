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
const { SqliteConnector } = require('./sqlite-connector');
const { GraphqlConnector } = require('./graphql-connector');
const { MySqlConnector } = require('./mysql-connector');
const { MongoDbConnector } = require('./mongodb-connector');
const { classifyConnector, isConnectorCloudEligible, stripInternalKeys } = require('../security/privacy-policy');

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
    case 'supabase':
    case 'neon': return new PostgresConnector(def);
    case 'sqlite': return new SqliteConnector(def);
    case 'graphql': return new GraphqlConnector(def);
    case 'mysql':
    case 'mariadb': return new MySqlConnector(def);
    case 'mongodb': return new MongoDbConnector(def);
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
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

class ConnectorRegistry {
  constructor(options = {}) {
    const envStoreDir = process.env.STORE_DIR ? path.resolve(process.env.STORE_DIR) : null;
    this.connectorsFile = options.connectorsFile || (envStoreDir ? path.join(envStoreDir, 'connectors.json') : CONNECTORS_FILE);
    this.seedFile = options.seedFile || DEMO_CONNECTORS_FILE;
    this.storage = options.storage || null;
    this.memoryCache = null; // hydrated from active durable storage adapter (postgres or sqlite)
  }

  _usesDurableStorage() {
    return Boolean(this.storage && (this.storage.mode === 'postgres' || this.storage.mode === 'sqlite'));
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
    if (this._usesDurableStorage() && Array.isArray(this.memoryCache)) {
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

  buildCleanConnectorDef(rawDef) {
    const type = String(rawDef.type || '').toLowerCase();
    if (!SUPPORTED_IMPLEMENTED_TYPES.has(type)) {
      throw new Error(`Connector type "${type}" is planned but not yet implemented.`);
    }
    const id = String(rawDef.id || `conn_${crypto.randomBytes(5).toString('hex')}`).trim();
    const capability = String(rawDef.capability || 'general').trim().toLowerCase();
    if (capability === 'orders') {
      if (['docs', 'website'].includes(type)) {
        throw new Error('Choose a structured data source for orders so each order can be matched to its customer.');
      }
      if (rawDef.requiresCustomerAuth !== true || !String(rawDef.customerIdField || '').trim()) {
        throw new Error('Orders require signed customer login and a customer ID field.');
      }
    }
    const requiresCustomerAuth = Boolean(rawDef.requiresCustomerAuth);
    const rawSettings = rawDef.settings && typeof rawDef.settings === 'object' ? rawDef.settings : {};
    // Always strip underscore-prefixed internal test hooks (`_allowPrivateInTest`, `_fetchFn`, etc.)
    // so persisted or HTTP-supplied connectors can NEVER bypass SSRF/security guards!
    const settings = stripInternalKeys(rawSettings);
    const dataClassification = classifyConnector({
      capability,
      requiresCustomerAuth,
      dataClassification: rawDef.dataClassification,
      settings
    });
    const explicitCloudOff = rawDef.cloudAiEnabled === false || settings.cloudAiEnabled === false;
    const cloudAiEnabled = explicitCloudOff
      ? false
      : isConnectorCloudEligible({
          enabled: true,
          capability,
          requiresCustomerAuth,
          dataClassification,
          settings
        });
    const cloudAllowedFields = Array.isArray(rawDef.cloudAllowedFields)
      ? rawDef.cloudAllowedFields.map(String).filter(Boolean)
      : (Array.isArray(settings.cloudAllowedFields) ? settings.cloudAllowedFields.map(String).filter(Boolean) : []);

    return {
      id,
      configId: String(rawDef.configId || 'default').toLowerCase(),
      name: String(rawDef.name || `${type} connector`).trim().slice(0, 80),
      sourceKey: String(rawDef.sourceKey || '').trim(),
      type,
      capability,
      description: String(rawDef.description || '').slice(0, 240),
      enabled: rawDef.enabled !== false,
      readOnly: true, // Enforced read-only by default
      priority: Number.isFinite(Number(rawDef.priority)) ? Number(rawDef.priority) : 0,
      version: Math.max(1, Number(rawDef.version) || 1),
      requiresCustomerAuth,
      customerIdField: String(rawDef.customerIdField || '').trim(),
      allowedFields: Array.isArray(rawDef.allowedFields) ? rawDef.allowedFields.map(String) : [],
      dataClassification,
      cloudAiEnabled,
      cloudAllowedFields,
      businessRules: Array.isArray(rawDef.businessRules) ? rawDef.businessRules : [],
      rulesCleared: Boolean(rawDef.rulesCleared),
      settings,
      updatedAt: new Date().toISOString()
    };
  }

  /**
   * Shared connector data-refresh helper used by BOTH spreadsheet replacement and
   * dashboard publication. Preserves existing privacy & operational restrictions
   * unless explicitly overridden, NEVER reactivates disabled connectors, and NEVER
   * silently expands `cloudAllowedFields` when new columns appear!
   */
  mergeConnectorDataPreservingPolicy(existingDef, dataPatch = {}) {
    if (!existingDef) {
      return {
        def: this.buildCleanConnectorDef(dataPatch),
        newUnapprovedColumns: []
      };
    }

    const prevAllowed = Array.isArray(existingDef.allowedFields) ? existingDef.allowedFields.map(String) : [];
    const nextAllowed = Array.isArray(dataPatch.allowedFields) ? dataPatch.allowedFields.map(String) : prevAllowed;
    const prevCloudAllowed = Array.isArray(existingDef.cloudAllowedFields) ? existingDef.cloudAllowedFields.map(String) : [];
    const prevSet = new Set(prevAllowed.map(c => c.toLowerCase()));
    const newColumns = nextAllowed.filter(c => !prevSet.has(c.toLowerCase()));

    const prevSettings = existingDef.settings && typeof existingDef.settings === 'object' ? existingDef.settings : {};
    const patchSettings = dataPatch.settings && typeof dataPatch.settings === 'object' ? dataPatch.settings : {};
    const mergedSettings = {
      ...prevSettings,
      ...patchSettings
    };

    // Preserve policy keys inside settings unless caller explicitly provided them
    for (const policyKey of ['dataClassification', 'cloudAiEnabled', 'cloudAllowedFields', 'businessRules']) {
      if (Object.prototype.hasOwnProperty.call(prevSettings, policyKey) && !Object.prototype.hasOwnProperty.call(patchSettings, policyKey)) {
        mergedSettings[policyKey] = prevSettings[policyKey];
      }
    }

    const prevRules = Array.isArray(existingDef.businessRules) ? existingDef.businessRules : [];
    const hasExplicitRules = Object.prototype.hasOwnProperty.call(dataPatch, 'businessRules');
    const nextRulesCleared = dataPatch.rulesCleared === true
      ? true
      : (hasExplicitRules && Array.isArray(dataPatch.businessRules) && dataPatch.businessRules.length > 0
          ? false
          : Boolean(existingDef.rulesCleared));
    const nextRules = nextRulesCleared
      ? []
      : (hasExplicitRules && Array.isArray(dataPatch.businessRules) && dataPatch.businessRules.length > 0
          ? dataPatch.businessRules
          : prevRules);

    const mergedDef = this.buildCleanConnectorDef({
      ...existingDef,
      id: existingDef.id,
      configId: existingDef.configId,
      name: dataPatch.name !== undefined ? dataPatch.name : existingDef.name,
      sourceKey: dataPatch.sourceKey !== undefined ? dataPatch.sourceKey : existingDef.sourceKey,
      type: dataPatch.type || existingDef.type,
      capability: dataPatch.capability || existingDef.capability,
      description: dataPatch.description !== undefined ? dataPatch.description : existingDef.description,
      version: dataPatch.version !== undefined ? dataPatch.version : ((Number(existingDef.version) || 1) + 1),
      // Operational & privacy fields preserved unless EXPLICITLY changed by authorized owner!
      enabled: dataPatch.enabled !== undefined ? Boolean(dataPatch.enabled) : existingDef.enabled,
      priority: dataPatch.priority !== undefined && Number.isFinite(Number(dataPatch.priority))
        ? Number(dataPatch.priority)
        : existingDef.priority,
      requiresCustomerAuth: dataPatch.requiresCustomerAuth !== undefined
        ? Boolean(dataPatch.requiresCustomerAuth)
        : existingDef.requiresCustomerAuth,
      customerIdField: dataPatch.customerIdField !== undefined
        ? dataPatch.customerIdField
        : existingDef.customerIdField,
      dataClassification: dataPatch.dataClassification !== undefined
        ? dataPatch.dataClassification
        : existingDef.dataClassification,
      cloudAiEnabled: dataPatch.cloudAiEnabled !== undefined
        ? dataPatch.cloudAiEnabled
        : existingDef.cloudAiEnabled,
      // NEVER automatically add newly discovered columns to cloudAllowedFields!
      cloudAllowedFields: dataPatch.cloudAllowedFields !== undefined
        ? dataPatch.cloudAllowedFields
        : prevCloudAllowed,
      allowedFields: nextAllowed,
      businessRules: nextRules,
      rulesCleared: nextRulesCleared,
      settings: mergedSettings
    });

    const restrictedCloud = prevCloudAllowed.length > 0 || mergedDef.dataClassification !== 'PUBLIC' || !mergedDef.cloudAiEnabled;
    const newUnapprovedColumns = restrictedCloud
      ? newColumns.filter(c => !prevCloudAllowed.includes(c))
      : [];

    return { def: mergedDef, newUnapprovedColumns };
  }

  async refreshConnectorDataAsync(existingDef, dataPatch = {}) {
    const { def, newUnapprovedColumns } = this.mergeConnectorDataPreservingPolicy(existingDef, dataPatch);
    const saved = await this.saveConnectorAsync(def);
    return { saved, newUnapprovedColumns };
  }

  saveConnector(rawDef) {
    const clean = this.buildCleanConnectorDef(rawDef);

    // Validate instantiation succeeds before persisting
    instantiateConnector(clean);

    const list = this.loadCustomDefs();
    const idx = list.findIndex(d => d.id === clean.id);
    if (idx === -1) list.push(clean);
    else list[idx] = clean;
    if (Array.isArray(this.memoryCache)) this.memoryCache = list;
    if (!this._usesDurableStorage()) {
      writeJsonAtomic(this.connectorsFile, list);
    }
    return instantiateConnector(clean).toPublicSummary();
  }

  async saveConnectorAsync(rawDef) {
    const clean = this.buildCleanConnectorDef(rawDef);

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
    if (!this._usesDurableStorage()) {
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
