'use strict';

const { BaseConnector, projectRecord } = require('./base-connector');
const { assertPublicHost } = require('../url-inspector');
const { filterRecords } = require('./json-connector');
const { isAllowedConnectorApiKeyEnv, isSafeHttpHeaderName } = require('../security/privacy-policy');

const MAX_RESPONSE_BYTES = 256 * 1024;
const TIMEOUT_MS = 5000;

function extractAtPath(obj, dotPath) {
  if (!dotPath) return obj;
  const parts = String(dotPath).split('.').filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined;
    if (cur == null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

class RestApiConnector extends BaseConnector {
  constructor(def = {}) {
    super({ ...def, type: 'rest-api' });
  }

  buildEndpointUrl(params = {}, context = {}) {
    const template = String(this.settings.endpoint || '').trim();
    if (!template) throw new Error('REST API endpoint URL is required.');

    // Replace typed placeholders safely with encodeURIComponent
    const values = {
      query: params.query || '',
      date: params.date || '',
      category: params.category || '',
      sku: params.sku || '',
      maxPrice: params.maxPrice != null ? String(params.maxPrice) : '',
      minPrice: params.minPrice != null ? String(params.minPrice) : '',
      orderId: params.orderId || '',
      // CRITICAL: customerId comes ONLY from verified server-side token!
      customerId: context.verifiedCustomerId || ''
    };

    return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => encodeURIComponent(values[key] ?? ''));
  }

  buildHeaders() {
    const headers = { Accept: 'application/json', 'User-Agent': 'EmbeddableChatbotConnector/3.0' };
    const apiKeyEnv = String(this.settings.apiKeyEnv || '').trim();
    if (apiKeyEnv) {
      if (!isAllowedConnectorApiKeyEnv(apiKeyEnv)) {
        throw new Error(`Disallowed apiKeyEnv "${apiKeyEnv}". Use CONNECTOR_API_KEY_* or configure ALLOWED_CONNECTOR_ENV_VARS.`);
      }
      if (process.env[apiKeyEnv]) {
        const headerName = String(this.settings.authHeader || 'Authorization').trim();
        if (!isSafeHttpHeaderName(headerName)) {
          throw new Error(`Invalid or forbidden authHeader "${headerName}".`);
        }
        const prefix = this.settings.authPrefix !== undefined ? String(this.settings.authPrefix) : (headerName.toLowerCase() === 'authorization' ? 'Bearer ' : '');
        headers[headerName] = `${prefix}${process.env[apiKeyEnv]}`.replace(/[\r\n]/g, '');
      }
    }
    return headers;
  }

  async fetchJson(params = {}, context = {}) {
    const urlStr = this.buildEndpointUrl(params, context);
    const allowPrivate = Boolean(this.settings._allowPrivateInTest);
    if (!allowPrivate) {
      await assertPublicHost(urlStr, this.settings._lookupFn);
    }

    const fetchFn = this.settings._fetchFn || global.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetchFn(urlStr, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: this.buildHeaders()
      });
      if (!res.ok) throw new Error(`API returned HTTP ${res.status}.`);
      const contentLen = Number(res.headers?.get?.('content-length') || 0);
      if (contentLen > MAX_RESPONSE_BYTES) {
        await res.body?.cancel?.().catch(() => {});
        throw new Error(`API response exceeds maximum allowed size (${MAX_RESPONSE_BYTES} bytes).`);
      }
      let text;
      if (res.body && typeof res.body.getReader === 'function') {
        // Stream and enforce MAX_RESPONSE_BYTES BEFORE buffering the full response into memory!
        const reader = res.body.getReader();
        const chunks = [];
        let totalBytes = 0;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_RESPONSE_BYTES) {
              await reader.cancel().catch(() => {});
              throw new Error(`API response exceeds maximum allowed size (${MAX_RESPONSE_BYTES} bytes).`);
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock?.();
        }
        text = Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8');
      } else {
        text = await res.text();
        if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
          throw new Error(`API response exceeds maximum allowed size (${MAX_RESPONSE_BYTES} bytes).`);
        }
      }
      const parsed = JSON.parse(text);
      const data = extractAtPath(parsed, this.settings.dataPath);
      if (Array.isArray(data)) return data;
      if (data && typeof data === 'object') return [data];
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async testConnection() {
    const start = Date.now();
    try {
      const rows = await this.fetchJson({ limit: 1 }, {});
      return {
        ok: true,
        latencyMs: Date.now() - start,
        summary: `Connected — read-only API responded with ${rows.length} record(s).`
      };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: err.message };
    }
  }

  async query(params = {}, context = {}) {
    const access = this.assertCustomerAccess(context);
    if (!access.ok) return access;

    const rawRows = await this.fetchJson(params, context);
    const { records, totalMatched } = filterRecords(rawRows, params, this, context);
    return {
      ok: true,
      connectorId: this.id,
      connectorName: this.name,
      connectorType: this.type,
      capability: this.capability,
      records: records.map(r => projectRecord(r, this.allowedFields)),
      totalMatched,
      sources: [{ label: this.name, type: 'rest-api' }]
    };
  }

  toPublicSummary() {
    const base = super.toPublicSummary();
    let host = '';
    try { host = new URL(this.settings.endpoint).hostname; } catch {}
    return { ...base, endpointHost: host, hasAuthEnv: Boolean(this.settings.apiKeyEnv) };
  }
}

module.exports = { RestApiConnector, extractAtPath };
