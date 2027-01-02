'use strict';

const crypto = require('node:crypto');

function getCustomerSecret(override) {
  return String(override || process.env.CUSTOMER_TOKEN_SECRET || process.env.ADMIN_API_KEY || '').trim();
}

function toBase64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str) {
  const normalized = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

/**
 * Signs a short-lived HMAC-SHA256 customer identity token on the host backend.
 * Host website passes this token to the chat widget when a customer is signed in.
 */
function signCustomerToken({ configId, customerId, ttlSeconds = 3600 }, secretOverride) {
  const secret = getCustomerSecret(secretOverride);
  if (!secret) throw new Error('CUSTOMER_TOKEN_SECRET (or ADMIN_API_KEY) is required to sign customer tokens.');
  if (!configId || !customerId) throw new Error('configId and customerId are required.');

  const payload = {
    cid: String(configId).toLowerCase(),
    uid: String(customerId),
    exp: Math.floor(Date.now() / 1000) + Math.max(60, Number(ttlSeconds) || 3600)
  };
  const body = toBase64Url(JSON.stringify(payload));
  const sig = toBase64Url(crypto.createHmac('sha256', secret).update(body).digest());
  return `${body}.${sig}`;
}

/**
 * Verifies a visitor customer token and guarantees it belongs to the active configId.
 */
function verifyCustomerToken(token, expectedConfigId, secretOverride) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const secret = getCustomerSecret(secretOverride);
  if (!secret) return null;

  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;

  const expectedSig = toBase64Url(crypto.createHmac('sha256', secret).update(body).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const payload = JSON.parse(fromBase64Url(body).toString('utf8'));
    if (!payload || !payload.uid || !payload.cid || !payload.exp) return null;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    if (expectedConfigId && payload.cid !== String(expectedConfigId).toLowerCase()) return null;
    return { customerId: String(payload.uid), configId: String(payload.cid) };
  } catch {
    return null;
  }
}

module.exports = { signCustomerToken, verifyCustomerToken };
