'use strict';

class ProviderError extends Error {
  constructor(code, message, { provider = 'unknown', status = 500, retryable = false } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code; // 'auth' | 'rate_limit' | 'quota' | 'timeout' | 'unavailable' | 'bad_response' | 'disabled' | 'unsupported'
    this.provider = provider;
    this.status = status;
    this.retryable = retryable;
  }
}

function normalizeProviderError(err, provider = 'unknown') {
  if (err instanceof ProviderError) return err;
  const msg = String(err?.message || '').toLowerCase();
  const status = Number(err?.status || err?.statusCode || 0);

  if (err?.name === 'AbortError' || msg.includes('timeout') || msg.includes('aborted')) {
    return new ProviderError('timeout', `${provider} request timed out.`, { provider, status: 504, retryable: true });
  }
  if (status === 401 || status === 403 || msg.includes('api key') || msg.includes('api_key') || msg.includes('unauthorized') || msg.includes('authentication')) {
    return new ProviderError('auth', `${provider} authentication failed. Verify your API credentials.`, { provider, status: 401, retryable: false });
  }
  if (msg.includes('quota') || msg.includes('neurons') || msg.includes('resource_exhausted') || msg.includes('credit')) {
    return new ProviderError('quota', `${provider} usage quota exhausted.`, { provider, status: status || 429, retryable: false });
  }
  if (status === 429 || msg.includes('rate limit') || msg.includes('too many requests')) {
    return new ProviderError('rate_limit', `${provider} rate limit reached.`, { provider, status: 429, retryable: true });
  }
  return new ProviderError('unavailable', `${provider} is temporarily unavailable.`, { provider, status: status || 502, retryable: true });
}

module.exports = { ProviderError, normalizeProviderError };
