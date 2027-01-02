'use strict';

/**
 * Restricted Read-Only GraphQL Connector (v4.0).
 *
 * Security guarantees:
 * - Executes ONLY owner-predefined read-only `query` operations (NEVER accepts
 *   AI-generated GraphQL, `mutation`, or `subscription` operations!).
 * - SSRF-guarded via `assertPublicHost()`, `redirect: 'manual'`, 5s timeout, 256KB cap.
 * - Credentials strictly via allowlisted `apiKeyEnv` (`isAllowedConnectorApiKeyEnv`).
 */

const { BaseConnector, projectRecord } = require('./base-connector');
const { assertPublicHost } = require('../url-inspector');
const { filterRecords } = require('./json-connector');
const { extractAtPath } = require('./rest-api-connector');
const { isAllowedConnectorApiKeyEnv, isSafeHttpHeaderName } = require('../security/privacy-policy');

const MAX_RESPONSE_BYTES = 256 * 1024;
const TIMEOUT_MS = 5000;

function assertReadOnlyGraphqlDocument(doc) {
  const cleaned = String(doc || '').replace(/#[^\n]*/g, '').trim();
  if (!cleaned) throw new Error('Predefined GraphQL query document is required.');
  if (/\b(?:mutation|subscription)\b/i.test(cleaned)) {
    throw new Error('Only read-only GraphQL queries are allowed (mutations and subscriptions are blocked).');
  }
  if (!/(?:^\s*\{|\bquery\b)/i.test(cleaned)) {
    throw new Error('GraphQL operation must be a valid read-only query.');
  }
  return cleaned;
}

class GraphqlConnector extends BaseConnector {
  constructor(def = {}) {
    super({ ...def, type: 'graphql' });
  }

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
    const base = super.validateConfig();
    const errors = [...base.errors];
    if (!this.settings.endpoint) errors.push('settings.endpoint is required.');
    try {
      assertReadOnlyGraphqlDocument(this.settings.queryDocument);
    } catch (err) {
      errors.push(err.message);
    }
    if (this.settings.apiKeyEnv && !isAllowedConnectorApiKeyEnv(this.settings.apiKeyEnv)) {
      errors.push(`Disallowed apiKeyEnv "${this.settings.apiKeyEnv}".`);
    }
    return { ok: errors.length === 0, errors };
  }

  buildHeaders() {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': 'EmbeddableChatbotConnector/4.0'
    };
    const apiKeyEnv = String(this.settings.apiKeyEnv || '').trim();
    if (apiKeyEnv) {
      if (!isAllowedConnectorApiKeyEnv(apiKeyEnv)) {
        throw new Error(`Disallowed apiKeyEnv "${apiKeyEnv}".`);
      }
      if (process.env[apiKeyEnv]) {
        const headerName = String(this.settings.authHeader || 'Authorization').trim();
        if (!isSafeHttpHeaderName(headerName)) throw new Error(`Invalid or forbidden authHeader "${headerName}".`);
        const prefix = this.settings.authPrefix !== undefined ? String(this.settings.authPrefix) : (headerName.toLowerCase() === 'authorization' ? 'Bearer ' : '');
        headers[headerName] = `${prefix}${process.env[apiKeyEnv]}`.replace(/[\r\n]/g, '');
      }
    }
    return headers;
  }

  async executeQuery(params = {}, context = {}) {
    const query = assertReadOnlyGraphqlDocument(this.settings.queryDocument);
    const endpoint = String(this.settings.endpoint || '').trim();
    if (!endpoint) throw new Error('GraphQL endpoint URL is required.');
    if (!this.settings._allowPrivateInTest) {
      await assertPublicHost(endpoint, this.settings._lookupFn);
    }

    const allowedVars = Array.isArray(this.settings.allowedVariables) ? this.settings.allowedVariables : ['query', 'limit', 'category', 'sku', 'maxPrice', 'minPrice'];
    const variables = {};
    for (const v of allowedVars) {
      if (v === 'customerId' && context.verifiedCustomerId) variables.customerId = context.verifiedCustomerId;
      else if (params[v] !== undefined && params[v] !== null && params[v] !== '') variables[v] = params[v];
    }

    const fetchFn = this.settings._fetchFn || global.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetchFn(endpoint, {
        method: 'POST',
        redirect: 'manual',
        signal: controller.signal,
        headers: this.buildHeaders(),
        body: JSON.stringify({ query, variables })
      });
      if (!res.ok) throw new Error(`GraphQL endpoint returned HTTP ${res.status}.`);
      const text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
        throw new Error(`GraphQL response exceeds maximum allowed size (${MAX_RESPONSE_BYTES} bytes).`);
      }
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
        throw new Error('GraphQL query returned an error.');
      }
      const extracted = extractAtPath(parsed.data, this.settings.dataPath);
      if (Array.isArray(extracted)) return extracted;
      if (extracted && typeof extracted === 'object') return [extracted];
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async testConnection() {
    const start = Date.now();
    try {
      const rows = await this.executeQuery({ limit: 1 }, {});
      return { ok: true, latencyMs: Date.now() - start, summary: `Connected — read-only GraphQL query returned ${rows.length} record(s).` };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: err.message };
    }
  }

  async query(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    const rawRows = await this.executeQuery(params, context);
    const { records, totalMatched } = filterRecords(rawRows, params, this, context);
    return {
      ok: true,
      connectorId: this.id,
      connectorName: this.name,
      connectorType: this.type,
      capability: this.capability,
      records: records.map(r => projectRecord(r, this.allowedFields)),
      totalMatched,
      sources: [{ label: this.name, type: 'graphql' }]
    };
  }
}

module.exports = { GraphqlConnector, assertReadOnlyGraphqlDocument };
