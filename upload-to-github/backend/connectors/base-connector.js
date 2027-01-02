'use strict';

/**
 * Universal read-only data connector contract.
 * Every implemented connector extends BaseConnector so the AI agent
 * can discover tools, test connectivity, and query data uniformly
 * without ever exposing credentials or executing unrestricted queries.
 */

const CONNECTOR_TYPES = [
  { type: 'postgres', label: 'PostgreSQL', status: 'implemented', description: 'Read-only parameterized queries against explicitly allowlisted tables/views and columns.' },
  { type: 'supabase', label: 'Supabase (PostgreSQL)', status: 'implemented', description: 'Connect via Supabase PostgreSQL connection string with read-only table & column allowlists.' },
  { type: 'rest-api', label: 'REST API', status: 'implemented', description: 'SSRF-guarded read-only HTTP GET connector with templated params and response field projection.' },
  { type: 'website', label: 'Website Content', status: 'implemented', description: 'Bounded robots.txt-respecting website page extraction with chunked retrieval and source URLs.' },
  { type: 'json', label: 'JSON Dataset', status: 'implemented', description: 'Structured JSON arrays with budget/price, category, inventory, and customer-scoped filters.' },
  { type: 'csv', label: 'CSV File', status: 'implemented', description: 'RFC-4180 CSV datasets with typed numeric filters, search, and customer scoping.' },
  { type: 'docs', label: 'Docs & PDF', status: 'implemented', description: 'Markdown, plain text, and text-based PDF retrieval with chunking and source citations.' },
  { type: 'mysql', label: 'MySQL', status: 'planned', description: 'Interface reserved for future implementation (not yet implemented).' },
  { type: 'mongodb', label: 'MongoDB', status: 'planned', description: 'Interface reserved for future implementation (not yet implemented).' },
  { type: 'firebase', label: 'Firebase / Firestore', status: 'planned', description: 'Interface reserved for future implementation (not yet implemented).' }
];

const SUPPORTED_IMPLEMENTED_TYPES = new Set(
  CONNECTOR_TYPES.filter(c => c.status === 'implemented').map(c => c.type)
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

const { classifyConnector, isConnectorCloudEligible } = require('../security/privacy-policy');

class BaseConnector {
  constructor(def = {}) {
    this.id = String(def.id || 'conn_default');
    this.configId = String(def.configId || 'default').toLowerCase();
    this.name = String(def.name || 'Data Source').slice(0, 80);
    this.type = String(def.type || 'json').toLowerCase();
    this.capability = String(def.capability || 'general').toLowerCase(); // 'products' | 'menu' | 'appointments' | 'docs' | 'orders' | 'website' | 'general'
    this.description = String(def.description || '').slice(0, 240);
    this.enabled = def.enabled !== false;
    this.readOnly = true; // Strictly enforced read-only by default
    this.requiresCustomerAuth = Boolean(def.requiresCustomerAuth);
    this.customerIdField = String(def.customerIdField || '').trim();
    this.allowedFields = Array.isArray(def.allowedFields) ? def.allowedFields.map(String) : [];
    this.cloudAllowedFields = Array.isArray(def.cloudAllowedFields) ? def.cloudAllowedFields.map(String) : [];
    this.priority = Number.isFinite(Number(def.priority)) ? Number(def.priority) : 0;
    this.version = Math.max(1, Number(def.version) || 1);
    this.sourceKey = String(def.sourceKey || '').trim();
    this.updatedAt = def.updatedAt || null;
    this.settings = def.settings && typeof def.settings === 'object' ? def.settings : {};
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
   * Ensures customer-scoped connectors refuse unauthenticated callers.
   */
  assertCustomerAccess(context = {}) {
    if (this.requiresCustomerAuth) {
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
    throw new Error(`${this.type}: testConnection() not implemented.`);
  }

  async query(params = {}, context = {}) {
    throw new Error(`${this.type}: query() not implemented.`);
  }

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
      sourceKey: this.sourceKey || undefined,
      updatedAt: this.updatedAt || undefined
    };
  }
}

module.exports = {
  CONNECTOR_TYPES,
  SUPPORTED_IMPLEMENTED_TYPES,
  BaseConnector,
  tokenizeSimple,
  projectRecord
};
