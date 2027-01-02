'use strict';

/**
 * Universal Read-Only Data Connector Contract (v4.0).
 *
 * Every connector implements a consistent, capability-declared interface:
 *   validateConfig(), getCapabilities(), testConnection(), healthCheck(),
 *   discoverSchema(), suggestMappings(), query(), search(), getById(),
 *   aggregate(), getFreshness(), close()
 *
 * Unsupported operations fail loudly with structured errors (`UNSUPPORTED_OPERATION`)
 * instead of returning fake or empty success responses.
 */

const { classifyConnector, isConnectorCloudEligible } = require('../security/privacy-policy');

const CONNECTOR_TYPES = [
  // Implemented (built-in / bundled drivers)
  { type: 'postgres', label: 'PostgreSQL', status: 'implemented', driver: 'pg (bundled)', description: 'Read-only parameterized queries against explicitly allowlisted tables/views and columns.' },
  { type: 'supabase', label: 'Supabase (PostgreSQL)', status: 'implemented', driver: 'pg (bundled)', description: 'Connect via Supabase PostgreSQL connection string with read-only table & column allowlists.' },
  { type: 'sqlite', label: 'SQLite Database', status: 'implemented', driver: 'node:sqlite (built-in)', description: 'Read-only access to an authorized local SQLite database file with schema discovery.' },
  { type: 'graphql', label: 'GraphQL API', status: 'implemented', driver: 'fetch (built-in)', description: 'SSRF-guarded, predefined read-only GraphQL query templates (mutations strictly blocked).' },
  { type: 'rest-api', label: 'REST API', status: 'implemented', driver: 'fetch (built-in)', description: 'SSRF-guarded read-only HTTP GET connector with templated params and response field projection.' },
  { type: 'website', label: 'Website Content', status: 'implemented', driver: 'fetch (built-in)', description: 'Bounded robots.txt-respecting website page extraction with chunked retrieval and source URLs.' },
  { type: 'json', label: 'JSON Dataset', status: 'implemented', driver: 'built-in', description: 'Structured JSON arrays with budget/price, category, inventory, and customer-scoped filters.' },
  { type: 'csv', label: 'CSV File', status: 'implemented', driver: 'built-in', description: 'RFC-4180 CSV datasets with typed numeric filters, search, and customer scoping.' },
  { type: 'docs', label: 'Docs & PDF', status: 'implemented', driver: 'unpdf (bundled)', description: 'Markdown, plain text, and text-based PDF retrieval with chunking and source citations.' },
  // Implemented adapters requiring optional external npm drivers (lazy-loaded)
  { type: 'mysql', label: 'MySQL', status: 'implemented_optional_driver', optionalPackage: 'mysql2', description: 'Read-only parameterized connector via optional lazy-loaded `mysql2` package.' },
  { type: 'mariadb', label: 'MariaDB', status: 'implemented_optional_driver', optionalPackage: 'mysql2', description: 'Compatible read-only MySQL-protocol connector via optional lazy-loaded `mysql2` package.' },
  { type: 'mongodb', label: 'MongoDB / Atlas', status: 'implemented_optional_driver', optionalPackage: 'mongodb', description: 'Read-only collection connector via optional lazy-loaded `mongodb` driver.' },
  // Honestly planned roadmap items (NOT implemented yet — zero fake stubs)
  { type: 'neon', label: 'Neon (PostgreSQL)', status: 'implemented', driver: 'pg (bundled)', description: 'Standard PostgreSQL connection string alias for Neon serverless Postgres.' },
  { type: 'firebase', label: 'Firebase Firestore', status: 'planned', description: 'Planned adapter — not yet implemented.' },
  { type: 'firebase-rtdb', label: 'Firebase Realtime DB', status: 'planned', description: 'Planned adapter — not yet implemented.' },
  { type: 'mssql', label: 'Microsoft SQL Server', status: 'planned', description: 'Planned adapter — not yet implemented.' },
  { type: 'oracle', label: 'Oracle Database', status: 'planned', description: 'Planned adapter — not yet implemented.' },
  { type: 'dynamodb', label: 'AWS DynamoDB', status: 'planned', description: 'Planned adapter — not yet implemented.' },
  { type: 'google-sheets', label: 'Google Sheets', status: 'planned', description: 'Planned OAuth integration — export CSV today as an immediate alternative.' },
  { type: 'airtable', label: 'Airtable', status: 'planned', description: 'Planned API integration — not yet implemented.' },
  { type: 'shopify', label: 'Shopify', status: 'planned', description: 'Planned OAuth/API integration — export CSV or use REST API today.' },
  { type: 'woocommerce', label: 'WooCommerce', status: 'planned', description: 'Planned REST API preset — use REST API connector today.' },
  { type: 'wordpress', label: 'WordPress', status: 'planned', description: 'Planned plugin/REST integration — use Website connector today.' },
  { type: 'xlsx', label: 'Excel (XLSX)', status: 'planned', description: 'Planned XLSX parser — export CSV from Excel today.' },
  { type: 'docx', label: 'Word (DOCX)', status: 'planned', description: 'Planned DOCX extractor — export PDF/Markdown today.' }
];

const SUPPORTED_IMPLEMENTED_TYPES = new Set(
  CONNECTOR_TYPES
    .filter(c => c.status === 'implemented' || c.status === 'implemented_optional_driver')
    .map(c => c.type)
);

function tokenizeSimple(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f\s.-]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 2);
}

function projectRecord(record, allowedFields) {
  if (!record || typeof record !== 'object') return {};
  if (!Array.isArray(allowedFields) || allowedFields.length === 0) return { ...record };
  const out = {};
  for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(record, field)) {
      out[field] = record[field];
    }
  }
  return out;
}

class UnsupportedOperationError extends Error {
  constructor(type, operation) {
    super(`Connector "${type}" does not support operation "${operation}".`);
    this.code = 'UNSUPPORTED_OPERATION';
    this.connectorType = type;
    this.operation = operation;
  }
}

class BaseConnector {
  constructor(def = {}) {
    this.id = String(def.id || 'conn_default');
    this.configId = String(def.configId || 'default').toLowerCase();
    this.name = String(def.name || 'Data Source').slice(0, 80);
    this.type = String(def.type || 'json').toLowerCase();
    this.capability = String(def.capability || 'general').toLowerCase();
    this.description = String(def.description || '').slice(0, 240);
    this.enabled = def.enabled !== false;
    this.readOnly = true; // Strictly enforced read-only by default
    this.requiresCustomerAuth = this.capability.trim() === 'orders' || Boolean(def.requiresCustomerAuth);
    this.customerIdField = String(def.customerIdField || '').trim();
    this.allowedFields = Array.isArray(def.allowedFields) ? def.allowedFields.map(String) : [];
    this.cloudAllowedFields = Array.isArray(def.cloudAllowedFields) ? def.cloudAllowedFields.map(String) : [];
    this.priority = Number.isFinite(Number(def.priority)) ? Number(def.priority) : 0;
    this.version = Math.max(1, Number(def.version) || 1);
    this.sourceKey = String(def.sourceKey || '').trim();
    this.updatedAt = def.updatedAt || null;
    this.settings = def.settings && typeof def.settings === 'object' ? def.settings : {};
    this.orderIdColumn = String(this.settings.orderIdColumn || this.settings.orderIdField || '').trim()
      || ['orderId', 'order_id', 'id'].find(key => this.allowedFields.includes(key)) || '';
    this.dataClassification = classifyConnector({
      capability: this.capability,
      requiresCustomerAuth: this.requiresCustomerAuth,
      dataClassification: def.dataClassification,
      settings: this.settings
    });
    this.cloudAiEnabled = def.cloudAiEnabled === false || this.settings.cloudAiEnabled === false
      ? false
      : isConnectorCloudEligible({
          enabled: true,
          capability: this.capability,
          requiresCustomerAuth: this.requiresCustomerAuth,
          dataClassification: this.dataClassification,
          settings: this.settings
        });
  }

  /**
   * Explicit capability declaration so callers know exactly what this connector supports.
   */
  getCapabilities() {
    return {
      readOnly: true,
      search: true,
      getById: false,
      aggregate: false,
      discoverSchema: false,
      suggestMappings: false,
      pagination: false,
      freshness: true
    };
  }

  validateConfig() {
    const errors = [];
    if (!this.id) errors.push('Connector id is required.');
    if (!this.configId) errors.push('Connector configId is required.');
    if (this.requiresCustomerAuth && !this.customerIdField) {
      errors.push('customerIdField is required when requiresCustomerAuth is true.');
    }
    return { ok: errors.length === 0, errors };
  }

  assertCustomerAccess(context = {}) {
    if (this.requiresCustomerAuth) {
      if (this.capability.trim() === 'orders' && (!this.customerIdField || ['docs', 'website'].includes(this.type))) {
        return { ok: false, error: 'configuration_required', message: 'Order lookup is unavailable until customer matching is configured.' };
      }
      if (!context || !context.verifiedCustomerId) {
        return {
          ok: false,
          error: 'auth_required',
          message: 'Please sign in on this website to view your personal account or order details.'
        };
      }
    }
    return { ok: true };
  }

  async testConnection() {
    throw new UnsupportedOperationError(this.type, 'testConnection');
  }

  async healthCheck() {
    const start = Date.now();
    try {
      const res = await this.testConnection();
      return { ...res, latencyMs: res.latencyMs ?? (Date.now() - start), capabilities: this.getCapabilities() };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: err.message, capabilities: this.getCapabilities() };
    }
  }

  async query(params = {}, context = {}) {
    throw new UnsupportedOperationError(this.type, 'query');
  }

  // Standardized v4.0 aliases / operations
  async search(params = {}, context = {}) {
    return this.query(params, context);
  }

  async getById(id, context = {}) {
    if (!this.getCapabilities().getById) {
      throw new UnsupportedOperationError(this.type, 'getById');
    }
    const res = await this.query({ sku: String(id), limit: 1 }, context);
    if (!res.ok) return res;
    return { ...res, record: res.records?.[0] || null };
  }

  async aggregate() {
    throw new UnsupportedOperationError(this.type, 'aggregate');
  }

  async discoverSchema() {
    throw new UnsupportedOperationError(this.type, 'discoverSchema');
  }

  async suggestMappings() {
    throw new UnsupportedOperationError(this.type, 'suggestMappings');
  }

  getFreshness() {
    return {
      source: this.type,
      version: this.version,
      updatedAt: this.updatedAt,
      mode: ['json', 'csv', 'docs'].includes(this.type) ? 'snapshot' : 'live'
    };
  }

  async close() {}

  /**
   * Safe public metadata for dashboards & diagnostics (never leaks secrets or raw DSNs!).
   */
  toPublicSummary() {
    return {
      id: this.id,
      configId: this.configId,
      name: this.name,
      type: this.type,
      capability: this.capability,
      description: this.description,
      enabled: this.enabled,
      readOnly: this.readOnly,
      requiresCustomerAuth: this.requiresCustomerAuth,
      dataClassification: this.dataClassification,
      cloudAiEnabled: this.cloudAiEnabled,
      allowedFields: this.allowedFields,
      cloudAllowedFields: this.cloudAllowedFields,
      priority: this.priority,
      version: this.version,
      capabilities: this.getCapabilities(),
      freshness: this.getFreshness(),
      sourceKey: this.sourceKey || undefined,
      updatedAt: this.updatedAt || undefined
    };
  }
}

// Shared numeric stock predicates for drivers with native numeric columns.
function stockPredicates(params) {
  const predicates = [];
  const status = params.availabilityStatus;
  if (status && !['any', 'in_stock', 'out_of_stock'].includes(status)) {
    throw Object.assign(new Error('UNSUPPORTED_FILTER: availabilityStatus'), { code: 'UNSUPPORTED_FILTER' });
  }
  if (status === 'out_of_stock') predicates.push(['<=', 0]);
  else if (status === 'in_stock' || params.inStockOnly) predicates.push(['>', 0]);
  for (const [key, op] of [['minStock', '>'], ['maxStock', '<']]) {
    const value = params[key];
    if (value == null || value === '') continue;
    if (!Number.isFinite(Number(value))) {
      throw Object.assign(new Error('UNSUPPORTED_FILTER: ' + key), { code: 'UNSUPPORTED_FILTER' });
    }
    predicates.push([params[key + 'Inclusive'] === false ? op : op + '=', Number(value)]);
  }
  return predicates;
}

// Pair with SQL ESCAPE '!' so catalogue text never becomes a LIKE pattern.
function escapeLike(value) {
  return String(value).replace(/[!%_]/g, ch => '!' + ch);
}

module.exports = {
  escapeLike,
  stockPredicates,
  CONNECTOR_TYPES,
  SUPPORTED_IMPLEMENTED_TYPES,
  UnsupportedOperationError,
  BaseConnector,
  tokenizeSimple,
  projectRecord
};
