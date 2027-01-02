'use strict';

/**
 * Modular lead notification adapter.
 * Supports:
 *  - LEAD_WEBHOOK_URL (Slack, Discord, Zapier, Make, n8n, custom HTTP endpoint)
 *  - Optional email notification via Resend-compatible HTTP API (EMAIL_API_KEY + NOTIFICATION_EMAIL_FROM + NOTIFICATION_EMAIL_TO)
 * Includes idempotency key and bounded retries with backoff.
 */

const { assertPublicHost } = require('./url-inspector');

const RETRY_DELAYS_MS = [300, 900];

async function sendWithRetry(url, init, options = {}) {
  const fetchFn = options.fetchFn || global.fetch;
  const maxAttempts = Number.isInteger(options.maxAttempts) ? options.maxAttempts : 3;
  const timeoutMs = Number(options.timeoutMs) || 5000;
  let lastError = null;
  let lastStatus = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, { ...init, redirect: 'manual', signal: controller.signal });
      lastStatus = res.status;
      if (res.ok) {
        return { sent: true, status: res.status, attempts: attempt };
      }
      // Do not retry 4xx client errors except 429
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        return { sent: false, status: res.status, attempts: attempt, reason: 'client_error' };
      }
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    } finally {
      clearTimeout(timer);
    }

    if (attempt < maxAttempts) {
      const delay = options.noDelay ? 0 : (RETRY_DELAYS_MS[attempt - 1] || 1000);
      if (delay > 0) await new Promise(r => setTimeout(r, delay));
    }
  }

  return {
    sent: false,
    status: lastStatus || 0,
    attempts: maxAttempts,
    reason: lastError ? 'delivery_failed' : 'unknown'
  };
}

function formatLeadText(lead) {
  const parts = [`New enquiry (${lead.configId}): ${lead.name} <${lead.email}>`];
  if (lead.phone) parts.push(`Phone: ${lead.phone}`);
  if (lead.message) parts.push(`Message: ${lead.message}`);
  if (lead.pageUrl) parts.push(`Page: ${lead.pageUrl}`);
  return parts.join(' | ');
}

async function notifyLeadWebhook(lead, options = {}) {
  const webhookUrl = String(options.webhookUrl ?? process.env.LEAD_WEBHOOK_URL ?? '').trim();
  if (!webhookUrl) return { sent: false, reason: 'not_configured' };

  let parsed;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    return { sent: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { sent: false, reason: 'unsupported_protocol' };
  }
  if (!options.fetchFn || options.enforceSsrf === true) {
    try {
      await assertPublicHost(parsed.toString(), options.lookupFn);
    } catch {
      return { sent: false, reason: 'blocked_host' };
    }
  }

  return sendWithRetry(
    parsed.toString(),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': String(lead.id || '')
      },
      body: JSON.stringify({
        event: 'lead.created',
        idempotencyKey: lead.id,
        text: formatLeadText(lead),
        lead
      })
    },
    options
  );
}

async function notifyLeadEmail(lead, options = {}) {
  const apiKey = String(options.emailApiKey ?? process.env.EMAIL_API_KEY ?? '').trim();
  const from = String(options.from ?? process.env.NOTIFICATION_EMAIL_FROM ?? '').trim();
  const to = String(options.to ?? process.env.NOTIFICATION_EMAIL_TO ?? '').trim();
  if (!apiKey || !from || !to) {
    return { sent: false, reason: 'not_configured' };
  }

  const endpoint = String(options.emailEndpoint || process.env.EMAIL_API_URL || 'https://api.resend.com/emails');
  if (!options.fetchFn || options.enforceSsrf === true) {
    try {
      await assertPublicHost(endpoint, options.lookupFn);
    } catch {
      return { sent: false, reason: 'blocked_host' };
    }
  }
  return sendWithRetry(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'Idempotency-Key': `email_${lead.id}`
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject: `New chatbot enquiry from ${lead.name} (${lead.configId})`,
        text: formatLeadText(lead)
      })
    },
    options
  );
}

async function dispatchLeadNotifications(lead, options = {}) {
  const [webhook, email] = await Promise.all([
    notifyLeadWebhook(lead, options),
    notifyLeadEmail(lead, options)
  ]);

  const anyConfigured = webhook.reason !== 'not_configured' || email.reason !== 'not_configured';
  const anySent = webhook.sent || email.sent;
  const status = !anyConfigured ? 'none' : anySent ? 'delivered' : 'failed';

  return { status, webhook, email };
}

module.exports = {
  sendWithRetry,
  formatLeadText,
  notifyLeadWebhook,
  notifyLeadEmail,
  dispatchLeadNotifications
};
