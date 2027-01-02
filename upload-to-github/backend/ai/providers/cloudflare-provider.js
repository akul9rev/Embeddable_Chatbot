'use strict';

const { BaseProvider } = require('./base-provider');
const { normalizeProviderError, ProviderError } = require('../provider-errors');

const DEFAULT_CF_MODEL = '@cf/ibm-granite/granite-4.0-h-micro';

/**
 * Cloudflare Workers AI REST API adapter.
 * Docs: https://developers.cloudflare.com/workers-ai/get-started/rest-api/
 * Endpoint: POST https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/run/{MODEL}
 */
class CloudflareProvider extends BaseProvider {
  constructor(options = {}) {
    super({
      name: 'cloudflare',
      label: 'Cloudflare Workers AI',
      model: options.model || process.env.CLOUDFLARE_MODEL || DEFAULT_CF_MODEL,
      timeoutMs: options.timeoutMs,
      maxOutputTokens: options.maxOutputTokens,
      capabilities: { streaming: true, toolCalling: true, structuredOutput: true }
    });
    this.accountId = String(options.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
    this.apiToken = String(options.apiToken ?? process.env.CLOUDFLARE_API_TOKEN ?? '').trim();
    this.fetchFn = options.fetchFn || global.fetch;
  }

  isConfigured() {
    return Boolean(this.accountId && this.apiToken);
  }

  getEndpoint() {
    return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.accountId)}/ai/run/${this.model}`;
  }

  formatTools(tools = []) {
    return tools.map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: {
          type: 'object',
          properties: Object.fromEntries(
            Object.entries(t.parameters?.properties || {}).map(([k, v]) => [
              k,
              { type: String(v.type || 'string').toLowerCase(), description: v.description }
            ])
          )
        }
      }
    }));
  }

  async callApi(body, signal) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await this.fetchFn(this.getEndpoint(), {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`Cloudflare Workers AI HTTP ${res.status}: ${text.slice(0, 180)}`);
        err.status = res.status;
        throw normalizeProviderError(err, 'cloudflare');
      }

      const json = await res.json();
      if (json.success === false) {
        const msg = json.errors?.[0]?.message || 'Cloudflare Workers AI request failed.';
        throw normalizeProviderError(new Error(msg), 'cloudflare');
      }
      return json.result || json;
    } catch (err) {
      throw normalizeProviderError(err, 'cloudflare');
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  async generate({ messages, systemInstruction, tools = [], executeTool, maxOutputTokens, maxRounds = 2, beforeRound, signal, onStatus, onChunk }) {
    if (!this.isConfigured()) {
      throw new ProviderError('auth', 'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required.', { provider: 'cloudflare', status: 401 });
    }

    const maxTokens = Number(maxOutputTokens) || this.maxOutputTokens;
    const chatMessages = [
      ...(systemInstruction ? [{ role: 'system', content: systemInstruction }] : []),
      ...messages.map(m => ({ role: m.role === 'model' ? 'assistant' : m.role, content: String(m.content || '') }))
    ];
    const hasTools = Array.isArray(tools) && tools.length > 0 && typeof executeTool === 'function';
    const toolsCalled = [];
    const collectedSources = [];
    const usage = { inputTokens: 0, outputTokens: 0, providerRequests: 0 };
    const effectiveMaxRounds = Math.max(1, Number(maxRounds) || 2);
    const guardRound = async () => {
      if (usage.providerRequests >= effectiveMaxRounds) {
        throw new ProviderError('rate_limit', 'AI provider round budget exhausted.', { provider: 'cloudflare', status: 429, code: 'budget_exhausted' });
      }
      if (typeof beforeRound === 'function') {
        const res = await beforeRound({ round: usage.providerRequests + 1, provider: 'cloudflare' });
        if (!res || !res.ok) {
          throw new ProviderError('rate_limit', `AI request budget exhausted (${res?.reason || 'cap'}).`, { provider: 'cloudflare', status: 429, code: 'budget_exhausted' });
        }
      }
    };

    const addUsage = result => {
      if (result?.usage) {
        usage.inputTokens += Number(result.usage.prompt_tokens) || 0;
        usage.outputTokens += Number(result.usage.completion_tokens) || 0;
      }
    };

    for (let round = 0; round < (hasTools ? Math.min(2, effectiveMaxRounds) : 1); round += 1) {
      const payload = {
        messages: chatMessages,
        max_tokens: maxTokens,
        temperature: 0.4
      };
      if (hasTools) payload.tools = this.formatTools(tools);

      await guardRound();
      usage.providerRequests += 1;
      const result = await this.callApi(payload, signal);
      addUsage(result);

      const toolCalls = result?.tool_calls || result?.choices?.[0]?.message?.tool_calls || [];
      if (hasTools && Array.isArray(toolCalls) && toolCalls.length > 0) {
        chatMessages.push({
          role: 'assistant',
          content: typeof result.response === 'string' ? result.response : '',
          tool_calls: toolCalls
        });

        for (const call of toolCalls.slice(0, 4)) {
          const fnName = call.function?.name || call.name;
          let fnArgs = call.function?.arguments || call.arguments || {};
          if (typeof fnArgs === 'string') {
            try { fnArgs = JSON.parse(fnArgs); } catch { fnArgs = {}; }
          }
          if (typeof onStatus === 'function') onStatus(`Checking ${String(fnName).replace(/^query_/, '').replace(/_/g, ' ')}…`);
          toolsCalled.push(fnName);
          const output = await executeTool(fnName, fnArgs);
          if (Array.isArray(output?.sources)) collectedSources.push(...output.sources);
          chatMessages.push({
            role: 'tool',
            name: fnName,
            tool_call_id: call.id || fnName,
            content: JSON.stringify(output)
          });
        }
        continue;
      }

      const rawResp = typeof result?.response === 'string' && result.response.trim()
        ? result.response
        : (result?.choices?.[0]?.message?.content ?? '');
      const text = (typeof rawResp === 'string' ? rawResp : JSON.stringify(rawResp)).trim();
      if (!text) throw new ProviderError('bad_response', 'Cloudflare returned an empty reply.', { provider: 'cloudflare', status: 502 });
      if (typeof onChunk === 'function') onChunk(text);
      return { text, toolsCalled, sources: collectedSources, usage, model: this.model, provider: 'cloudflare' };
    }

    await guardRound();
    usage.providerRequests += 1;
    const finalResult = await this.callApi({ messages: chatMessages, max_tokens: maxTokens, temperature: 0.4 }, signal);
    addUsage(finalResult);
    const rawFinal = typeof finalResult?.response === 'string' && finalResult.response.trim()
      ? finalResult.response
      : (finalResult?.choices?.[0]?.message?.content ?? '');
    const finalText = (typeof rawFinal === 'string' ? rawFinal : JSON.stringify(rawFinal)).trim();
    if (!finalText) throw new ProviderError('bad_response', 'Cloudflare returned an empty final reply.', { provider: 'cloudflare', status: 502 });
    if (typeof onChunk === 'function') onChunk(finalText);
    return { text: finalText, toolsCalled, sources: collectedSources, usage, model: this.model, provider: 'cloudflare' };
  }
}

module.exports = { CloudflareProvider, DEFAULT_CF_MODEL };
