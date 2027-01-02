'use strict';

const crypto = require('node:crypto');

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Parses optional BUSINESS_API_KEYS JSON env var:
 *   {"acme-corp":"secret-key-1","brightleaf-clinic":"secret-key-2"}
 * Returns a Map<configId, apiKey>.
 */
function parseBusinessApiKeys(raw = process.env.BUSINESS_API_KEYS) {
  const map = new Map();
  if (!raw || !String(raw).trim()) return map;
  try {
    const parsed = JSON.parse(String(raw));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [bizId, key] of Object.entries(parsed)) {
        if (typeof key === 'string' && key.trim().length >= 8) {
          map.set(String(bizId).trim().toLowerCase(), key.trim());
        }
      }
    }
  } catch {
    console.warn('Invalid BUSINESS_API_KEYS JSON; ignoring per-business API keys.');
  }
  return map;
}

function extractRequestKey(req) {
  const authHeader = req.get('Authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  return (req.get('X-Admin-Key') || bearer || '').trim();
}

const ADMIN_AUTH_FAIL_WINDOW_MS = Number(process.env.ADMIN_AUTH_FAIL_WINDOW_MS) || 15 * 60 * 1000;
const MAX_ADMIN_AUTH_FAILS = Number(process.env.MAX_ADMIN_AUTH_FAILS) || 20;
const MAX_FAILED_IP_ENTRIES = 5000;
const failedAdminAuthMap = new Map();

function checkAdminAuthLockout(ip) {
  const rec = failedAdminAuthMap.get(ip);
  if (!rec) return 0;
  if (Date.now() > rec.resetAt) {
    failedAdminAuthMap.delete(ip);
    return 0;
  }
  return rec.count >= MAX_ADMIN_AUTH_FAILS ? Math.max(1, Math.ceil((rec.resetAt - Date.now()) / 1000)) : 0;
}

function recordAdminAuthFailure(ip) {
  const now = Date.now();
  const existing = failedAdminAuthMap.get(ip);
  if (!existing || now > existing.resetAt) {
    if (failedAdminAuthMap.size >= MAX_FAILED_IP_ENTRIES) {
      const oldest = failedAdminAuthMap.keys().next().value;
      if (oldest) failedAdminAuthMap.delete(oldest);
    }
    failedAdminAuthMap.set(ip, { count: 1, resetAt: now + ADMIN_AUTH_FAIL_WINDOW_MS });
  } else {
    existing.count += 1;
  }
}

/**
 * Express middleware supporting:
 *  - Global ADMIN_API_KEY (full access across all businesses)
 *  - Per-business keys in BUSINESS_API_KEYS (scoped ONLY to that single configId!)
 * Includes bounded per-IP brute-force lockout after repeated failed attempts.
 */
function authenticateAdmin(req, res, next) {
  const globalKey = (process.env.ADMIN_API_KEY || '').trim();
  const businessKeys = parseBusinessApiKeys();

  if (!globalKey && businessKeys.size === 0) {
    return res.status(403).json({
      success: false,
      error: 'Administrative access is not configured on this server. Set ADMIN_API_KEY in your environment.'
    });
  }

  const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
  const retryAfter = checkAdminAuthLockout(clientIp);
  if (retryAfter > 0) {
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({
      success: false,
      error: 'Too many failed authentication attempts. Please try again later.',
      retryAfter
    });
  }

  const provided = extractRequestKey(req);
  if (!provided) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }

  if (globalKey && safeEqual(globalKey, provided)) {
    failedAdminAuthMap.delete(clientIp);
    req.auth = { role: 'superadmin', allowedConfigIds: null };
    return next();
  }

  for (const [configId, key] of businessKeys.entries()) {
    if (safeEqual(key, provided)) {
      failedAdminAuthMap.delete(clientIp);
      req.auth = { role: 'business', allowedConfigIds: [configId] };
      return next();
    }
  }

  recordAdminAuthFailure(clientIp);
  return res.status(401).json({ success: false, error: 'Invalid credentials.' });
}

function canAccessConfig(auth, configId) {
  if (!auth) return false;
  if (auth.role === 'superadmin') return true;
  if (!Array.isArray(auth.allowedConfigIds)) return false;
  return auth.allowedConfigIds.includes(String(configId || '').trim().toLowerCase());
}

function requireConfigScope(paramResolver) {
  return (req, res, next) => {
    const targetId = paramResolver(req);
    if (!targetId) return next();
    if (!canAccessConfig(req.auth, targetId)) {
      return res.status(403).json({
        success: false,
        error: 'You do not have permission to access this business configuration.'
      });
    }
    return next();
  };
}

module.exports = {
  safeEqual,
  parseBusinessApiKeys,
  extractRequestKey,
  authenticateAdmin,
  canAccessConfig,
  requireConfigScope
};
