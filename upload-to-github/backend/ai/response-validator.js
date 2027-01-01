'use strict';

const SECRET_LEAK_RE = /\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z]{20,}|GEMINI_API_KEY|CLOUDFLARE_API_TOKEN|GROQ_API_KEY|ADMIN_API_KEY|CUSTOMER_TOKEN_SECRET|DATABASE_URL|process\.env|default\.json|noir-vogue\.json)\b/i;

/**
 * Validates outgoing AI replies before they reach website visitors.
 * Strips accidental leaks of internal env names or secrets.
 */
function validateModelResponse(text, context = {}) {
  const raw = String(text || '').trim();
  if (!raw) {
    return { ok: false, reason: 'empty', text: '' };
  }
  if (SECRET_LEAK_RE.test(raw)) {
    return { ok: false, reason: 'internal_leak', text: '' };
  }
  return { ok: true, text: raw };
}

module.exports = { validateModelResponse, SECRET_LEAK_RE };
