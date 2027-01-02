'use strict';

/**
 * Centralized Security, Data Classification & Cloud Privacy Boundary.
 *
 * All authorization and cloud-eligibility decisions are enforced here in backend
 * code — independently of any LLM prompt or model output.
 */

const DATA_CLASSIFICATION = Object.freeze({
  PUBLIC: 'PUBLIC',
  BUSINESS_INTERNAL: 'BUSINESS_INTERNAL',
  CUSTOMER_PRIVATE: 'CUSTOMER_PRIVATE',
  RESTRICTED: 'RESTRICTED',
  SECRET: 'SECRET'
});

const CLASSIFICATION_RANK = Object.freeze({
  PUBLIC: 0,
  BUSINESS_INTERNAL: 1,
  CUSTOMER_PRIVATE: 2,
  RESTRICTED: 3,
  SECRET: 4
});

const SENSITIVE_FIELD_RE = /(?:^|[_-])(?:email|e_?mail|phone|mobile|tel|cell|address|street|zip|postal|ssn|sin|aadhaar|pan|passport|license|dob|birth|card|cc|cvv|cvc|iban|account_?num|routing|bank|payment|invoice|token|secret|password|passwd|pwd|api_?key|auth|bearer|cookie|session|customer_?id|user_?id|order_?id|tax_?id)(?:$|[_-])/i;

const PRIVATE_CAPABILITIES = new Set(['orders', 'customers', 'accounts', 'support_tickets']);
const RESTRICTED_CAPABILITIES = new Set(['payments', 'billing', 'payroll', 'legal', 'financial']);
const SECRET_CAPABILITIES = new Set(['admin', 'credentials', 'secrets', 'auth']);

function normalizeClassification(value) {
  const upper = String(value || '').trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(DATA_CLASSIFICATION, upper) ? upper : null;
}

function stricterClassification(a, b) {
  const ra = CLASSIFICATION_RANK[normalizeClassification(a) || 'PUBLIC'];
  const rb = CLASSIFICATION_RANK[normalizeClassification(b) || 'PUBLIC'];
  const maxRank = Math.max(ra, rb);
  return Object.keys(CLASSIFICATION_RANK).find(k => CLASSIFICATION_RANK[k] === maxRank) || DATA_CLASSIFICATION.PUBLIC;
}

/**
 * Assigns a conservative effective data classification to a connector.
 * Explicit owner labels may restrict access further, NEVER weaken mandatory floors.
 */
function classifyConnector(conn = {}) {
  const explicit = normalizeClassification(conn.dataClassification || conn.settings?.dataClassification);
  const cap = String(conn.capability || '').trim().toLowerCase();

  let floor = DATA_CLASSIFICATION.PUBLIC;
  if (SECRET_CAPABILITIES.has(cap)) floor = DATA_CLASSIFICATION.SECRET;
  else if (RESTRICTED_CAPABILITIES.has(cap)) floor = DATA_CLASSIFICATION.RESTRICTED;
  else if (conn.requiresCustomerAuth || PRIVATE_CAPABILITIES.has(cap)) floor = DATA_CLASSIFICATION.CUSTOMER_PRIVATE;

  return explicit ? stricterClassification(explicit, floor) : floor;
}

/**
 * Central cloud AI data-eligibility policy enforced identically across ALL providers.
 * Only enabled, unauthenticated, PUBLIC connectors may expose tools/results to cloud LLMs.
 */
function isConnectorCloudEligible(conn) {
  if (!conn || typeof conn !== 'object') return false;
  if (conn.enabled === false) return false;
  if (conn.cloudAiEnabled === false || conn.settings?.cloudAiEnabled === false) return false;
  if (conn.requiresCustomerAuth) return false;
  return classifyConnector(conn) === DATA_CLASSIFICATION.PUBLIC;
}

/**
 * Projects a structured record down to cloud-safe, explicitly approved fields only,
 * stripping PII/credential/private keys even if accidentally present in a public table.
 */
function projectCloudToolRecord(record, conn = {}) {
  if (!record || typeof record !== 'object') return {};
  const explicitCloud = Array.isArray(conn.cloudAllowedFields) && conn.cloudAllowedFields.length > 0
    ? conn.cloudAllowedFields
    : (Array.isArray(conn.settings?.cloudAllowedFields) && conn.settings.cloudAllowedFields.length > 0
        ? conn.settings.cloudAllowedFields
        : null);
  const baseAllowed = explicitCloud || (Array.isArray(conn.allowedFields) && conn.allowedFields.length > 0 ? conn.allowedFields : null);
  const out = {};
  const keys = baseAllowed || Object.keys(record);
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, k)) continue;
    if (SENSITIVE_FIELD_RE.test(k)) continue;
    const val = record[k];
    if (typeof val === 'string') {
      out[k] = redactSensitiveText(val).slice(0, 320);
    } else if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
      out[k] = val;
    } else if (Array.isArray(val)) {
      out[k] = val.slice(0, 12).map(item => (typeof item === 'string' ? redactSensitiveText(item).slice(0, 80) : item));
    }
  }
  return out;
}

/**
 * Redacts credentials, tokens, emails, phone numbers, card-like sequences,
 * and sensitive key=value fragments before text can enter external AI prompts or logs.
 */
function redactSensitiveText(text) {
  let out = String(text || '');
  // API keys / bearer tokens / JWTs / PEM blocks
  out = out.replace(/-----BEGIN [A-Z\s]+-----[\s\S]*?-----END [A-Z\s]+-----/gi, '[redacted-key]');
  out = out.replace(/\b(?:sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{16,}|ghp_[0-9A-Za-z]{20,}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g, '[redacted-secret]');
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, 'Bearer [redacted-token]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-jwt]');
  // Sensitive query/inline params
  out = out.replace(/\b(token|api_?key|secret|password|passwd|auth|session|access_token|refresh_token)=([^\s&"']+)/gi, '$1=[redacted]');
  // Emails
  out = out.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[redacted-email]');
  // Credit/debit card-like 13-19 digit numbers (with optional spaces/hyphens)
  out = out.replace(/\b(?:\d[ -]?){13,19}\b/g, m => (m.replace(/\D/g, '').length >= 13 ? '[redacted-card]' : m));
  // Phone numbers (8-15 digits, allowing +, spaces, hyphens, parens)
  out = out.replace(/(?<![a-zA-Z0-9])\+?\d[\d\s().-]{7,}\d(?![a-zA-Z0-9])/g, m => {
    const digits = m.replace(/\D/g, '');
    return digits.length >= 8 && digits.length <= 15 ? '[redacted-phone]' : m;
  });
  return out;
}

const SECRET_MSG_RE = /\b(?:api[_ -]?key|password|passwd|secret[_ -]?key|access[_ -]?token|private[_ -]?key|bearer\s+[a-z0-9._-]{10,}|sk-[a-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{16,}|eyJ[a-zA-Z0-9_-]{10,}\.)\b|-----BEGIN/i;
const PAYMENT_MSG_RE = /\b(?:credit\s+card|debit\s+card|card\s+number|cvv|cvc|bank\s+account|iban|upi\s+pin|payment\s+details|otp)\b|\b(?:\d[ -]?){13,19}\b/i;
const PRIVATE_MSG_RE = /\b(?:my\s+order|track\s+(?:my\s+)?order|order\s*(?:id|number|#)?\s*[#:]?\s*(?:ord[-_ ]?)?[a-z0-9]*\d{3,}|my\s+invoice|my\s+receipt|my\s+account|my\s+booking|my\s+appointment|my\s+address|my\s+phone|my\s+email|signed?\s+in\s+as|personal\s+details)\b|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/i;

/**
 * Classifies an individual visitor message so private/restricted/secret turns
 * are kept local and excluded from all future cloud AI context.
 */
function classifyMessageSensitivity(text) {
  const s = String(text || '');
  const reasons = [];
  if (SECRET_MSG_RE.test(s)) {
    reasons.push('credential_or_secret');
    return { classification: DATA_CLASSIFICATION.SECRET, isSensitive: true, cloudEligible: false, reasons };
  }
  if (PAYMENT_MSG_RE.test(s)) {
    reasons.push('payment_or_financial');
    return { classification: DATA_CLASSIFICATION.RESTRICTED, isSensitive: true, cloudEligible: false, reasons };
  }
  if (PRIVATE_MSG_RE.test(s)) {
    reasons.push('customer_private');
    return { classification: DATA_CLASSIFICATION.CUSTOMER_PRIVATE, isSensitive: true, cloudEligible: false, reasons };
  }
  // Phone numbers also mark a message private
  const phoneHits = s.match(/(?<![a-zA-Z0-9])\+?\d[\d\s().-]{7,}\d(?![a-zA-Z0-9])/g) || [];
  if (phoneHits.some(h => { const d = h.replace(/\D/g, '').length; return d >= 8 && d <= 15; })) {
    reasons.push('phone_number');
    return { classification: DATA_CLASSIFICATION.CUSTOMER_PRIVATE, isSensitive: true, cloudEligible: false, reasons };
  }
  return { classification: DATA_CLASSIFICATION.PUBLIC, isSensitive: false, cloudEligible: true, reasons };
}

function sanitizePathname(rawPath) {
  const clean = String(rawPath || '').split('?')[0].split('#')[0];
  const segments = clean
    .split('/')
    .slice(0, 12)
    .map(seg => {
      if (!seg) return '';
      if (/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(seg)) return '[redacted]';
      if (/^[a-f0-9]{32,}$/i.test(seg) || /^eyJ[a-zA-Z0-9_-]{12,}/.test(seg)) return '[id]';
      return seg.replace(/[^\w.~:@!$&'()*+,;=-]/g, '').slice(0, 64);
    });
  const joined = segments.join('/') || '/';
  return joined.startsWith('/') ? joined.slice(0, 200) : `/${joined.slice(0, 199)}`;
}

/**
 * Minimizes a browser URL by stripping query parameters, fragments, and credentials.
 * Returns `{ origin, pathname, url }` or `null` if invalid/disallowed.
 */
function sanitizeMinimizedUrl(rawUrl, options = {}) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const origin = parsed.origin;
  if (Array.isArray(options.allowedOrigins) && options.allowedOrigins.length > 0) {
    const allowed = options.allowedOrigins.map(o => String(o || '').trim().replace(/\/+$/, '').toLowerCase());
    if (!allowed.includes(origin.toLowerCase())) return null;
  }
  const pathname = sanitizePathname(parsed.pathname || '/');
  return {
    origin,
    pathname,
    url: `${origin}${pathname}`
  };
}

/**
 * Minimizes pageContext sent by the widget before it enters prompts, logs, or storage.
 * Drops query parameters, URL fragments, credentials, and arbitrary extra keys by default.
 */
function sanitizePageContext(rawContext, options = {}) {
  if (options.sharePageContext === false) return null;
  if (!rawContext || typeof rawContext !== 'object') return null;

  const out = {};
  const title = rawContext.title ? redactSensitiveText(String(rawContext.title).trim()).slice(0, 160) : '';
  if (title) out.title = title;

  const minUrl = rawContext.url
    ? sanitizeMinimizedUrl(rawContext.url, options)
    : (rawContext.origin ? sanitizeMinimizedUrl(`${rawContext.origin}${rawContext.pathname || '/'}`, options) : null);

  if (minUrl) {
    out.origin = minUrl.origin;
    out.pathname = minUrl.pathname;
    out.url = minUrl.url;
  } else if (rawContext.pathname) {
    out.pathname = sanitizePathname(rawContext.pathname);
  }

  if (typeof rawContext.productId === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(rawContext.productId.trim())) {
    out.productId = rawContext.productId.trim();
  }

  return Object.keys(out).length ? out : null;
}

function sanitizeLeadPageUrl(rawUrl, options = {}) {
  const min = sanitizeMinimizedUrl(rawUrl, options);
  return min ? min.url.slice(0, 300) : '';
}

const FORBIDDEN_HTTP_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'cookie', 'connection', 'upgrade', 'proxy-authorization', 'te'
]);

const RESERVED_SECRET_ENV_RE = /^(?:ADMIN_API_KEY|BUSINESS_API_KEYS|CUSTOMER_TOKEN_SECRET|DATABASE_URL|POSTGRES_URL|SUPABASE_.*|GEMINI_.*|GROQ_.*|CLOUDFLARE_.*|OPENAI_.*|ANTHROPIC_.*|EMAIL_API_KEY|LEAD_WEBHOOK_URL|NOTIFICATION_EMAIL_.*|AWS_.*|GCP_.*|GOOGLE_.*|AZURE_.*|SECRET_.*|JWT_.*|SESSION_.*|PATH|HOME|USER|USERPROFILE|COMSPEC|TEMP|TMP)$/i;

function isAllowedConnectorApiKeyEnv(envName) {
  const clean = String(envName || '').trim();
  if (!clean) return true;
  if (!/^[A-Z][A-Z0-9_]{1,95}$/.test(clean)) return false;
  if (RESERVED_SECRET_ENV_RE.test(clean)) return false;
  const customList = String(process.env.ALLOWED_CONNECTOR_ENV_VARS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (customList.includes(clean)) return true;
  return /^(?:CONNECTOR_API_KEY_|EXTERNAL_API_KEY_|EXT_API_KEY_)/.test(clean);
}

function isAllowedConnectorDbEnv(envName) {
  const clean = String(envName || '').trim();
  if (!clean) return true;
  if (!/^[A-Z][A-Z0-9_]{1,95}$/.test(clean)) return false;
  if (RESERVED_SECRET_ENV_RE.test(clean)) return false;
  const customList = String(process.env.ALLOWED_CONNECTOR_DB_ENV_VARS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (customList.includes(clean)) return true;
  return /^(?:CONNECTOR_DB_URL_|EXTERNAL_DB_URL_)/.test(clean);
}

function isSafeHttpHeaderName(name) {
  const clean = String(name || '').trim();
  if (!/^[a-zA-Z][a-zA-Z0-9-]{0,63}$/.test(clean)) return false;
  return !FORBIDDEN_HTTP_HEADERS.has(clean.toLowerCase());
}

function stripInternalKeys(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 8) return obj;
  if (Array.isArray(obj)) return obj.map(item => stripInternalKeys(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith('_') || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = stripInternalKeys(v, depth + 1);
  }
  return out;
}

module.exports = {
  DATA_CLASSIFICATION,
  CLASSIFICATION_RANK,
  normalizeClassification,
  stricterClassification,
  classifyConnector,
  isConnectorCloudEligible,
  projectCloudToolRecord,
  redactSensitiveText,
  classifyMessageSensitivity,
  sanitizePathname,
  sanitizeMinimizedUrl,
  sanitizePageContext,
  sanitizeLeadPageUrl,
  isAllowedConnectorApiKeyEnv,
  isAllowedConnectorDbEnv,
  isSafeHttpHeaderName,
  stripInternalKeys
};
