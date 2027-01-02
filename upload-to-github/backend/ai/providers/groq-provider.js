'use strict';

const { BaseProvider } = require('./base-provider');
const { normalizeProviderError, ProviderError } = require('../provider-errors');

const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-20b';
const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';

/**
 * Groq OpenAI-compatible REST adapter (zero extra SDKs).
 * Verified production models: openai/gpt-oss-20b, openai/gpt-oss-120b,
 * llama-3.1-8b-instant, llama-3.3-70b-versatile.
 */
class GroqProvider extends BaseProvider {
  constructor(options = {}) {
    super({
      name: 'groq',
      label: 'Groq',
      model: options.model || process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL,
      timeoutMs: options.timeoutMs,
      maxOutputTokens: options.maxOutputTokens,
      capabilities: { streaming: true, toolCalling: true, structuredOutput: true }
    });
    this.apiKey = String(options.apiKey ?? process.env.GROQ_API_KEY ?? '').trim();
    this.endpoint = options.endpoint || process.env.GROQ_API_URL || GROQ_ENDPOINT;
    this.fetchFn = options.fetchFn || global.fetch;
  }

  isConfigured() {
    return Boolean(this.apiKey);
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
      const res = await this.fetchFn(this.endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`Groq HTTP ${res.status}: ${text.slice(0, 180)}`);
        err.status = res.status;
        throw normalizeProviderError(err, 'groq');
      }

      if (body.stream) return res;
      return res.json();
    } catch (err) {
      throw normalizeProviderError(err, 'groq');
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  async readSseStream(res, onChunk, signal) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';
    const usage = { inputTokens: 0, outputTokens: 0 };
    const deadline = Date.now() + this.timeoutMs;

    try {
      while (true) {
        if (signal?.aborted) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          throw new ProviderError('timeout', 'Groq stream timed out.', { provider: 'groq', status: 504, retryable: true });
        }
        const readPromise = reader.read();
        let timer;
        const { value, done } = await Promise.race([
          readPromise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new ProviderError('timeout', 'Groq stream stalled.', { provider: 'groq', status: 504, retryable: true })), remaining);
          })
        ]).finally(() => clearTimeout(timer));
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const raw of lines) {
          const line = raw.trim();
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          try {
            const parsed = JSON.parse(data);
            const delta = parsed.choices?.[0]?.delta?.content;
            if (delta) {
              fullText += delta;
              if (typeof onChunk === 'function') onChunk(delta);
            }
            if (parsed.usage) {
              usage.inputTokens = Number(parsed.usage.prompt_tokens) || usage.inputTokens;
              usage.outputTokens = Number(parsed.usage.completion_tokens) || usage.outputTokens;
            }
          } catch {
            // ignore partial keepalive line
          }
        }
      }
      return { text: fullText.trim(), usage };
    } finally {
      reader.releaseLock?.();
    }
  }

  async generate({ messages, systemInstruction, tools = [], executeTool, maxOutputTokens, maxRounds = 2, beforeRound, signal, onStatus, onChunk }) {
    if (!this.isConfigured()) {
      throw new ProviderError('auth', 'GROQ_API_KEY is not configured.', { provider: 'groq', status: 401 });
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
        throw new ProviderError('rate_limit', 'AI provider round budget exhausted.', { provider: 'groq', status: 429, code: 'budget_exhausted' });
      }
      if (typeof beforeRound === 'function') {
        const res = await beforeRound({ round: usage.providerRequests + 1, provider: 'groq' });
        if (!res || !res.ok) {
          throw new ProviderError('rate_limit', `AI request budget exhausted (${res?.reason || 'cap'}).`, { provider: 'groq', status: 429, code: 'budget_exhausted' });
        }
      }
    };

    const addUsage = json => {
      if (json?.usage) {
        usage.inputTokens += Number(json.usage.prompt_tokens) || 0;
        usage.outputTokens += Number(json.usage.completion_tokens) || 0;
      }
    };

    if (hasTools) {
      for (let round = 0; round < Math.min(2, effectiveMaxRounds); round += 1) {
        await guardRound();
        usage.providerRequests += 1;
        const json = await this.callApi({
          model: this.model,
          messages: chatMessages,
          tools: this.formatTools(tools),
          max_tokens: maxTokens,
          temperature: 0.4
        }, signal);
        addUsage(json);

        const msg = json.choices?.[0]?.message || {};
        const calls = msg.tool_calls || [];
        if (!calls.length) {
          const text = String(msg.content || '').trim();
          if (!text) throw new ProviderError('bad_response', 'Groq returned an empty reply.', { provider: 'groq', status: 502 });
          if (typeof onChunk === 'function') onChunk(text);
          return { text, toolsCalled, sources: collectedSources, usage, model: this.model, provider: 'groq' };
        }

        chatMessages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: calls });
        for (const call of calls.slice(0, 4)) {
          const fnName = call.function?.name;
          let fnArgs = call.function?.arguments || {};
          if (typeof fnArgs === 'string') {
            try { fnArgs = JSON.parse(fnArgs); } catch { fnArgs = {}; }
          }
          if (typeof onStatus === 'function') onStatus(`Checking ${String(fnName).replace(/^query_/, '').replace(/_/g, ' ')}…`);
          toolsCalled.push(fnName);
          const output = await executeTool(fnName, fnArgs);
          if (Array.isArray(output?.sources)) collectedSources.push(...output.sources);
          chatMessages.push({
            role: 'tool',
            tool_call_id: call.id || fnName,
            content: JSON.stringify(output)
          });
        }
      }
    }

    if (typeof onChunk === 'function') {
      await guardRound();
      usage.providerRequests += 1;
      const res = await this.callApi({
        model: this.model,
        messages: chatMessages,
        max_tokens: maxTokens,
        temperature: 0.4,
        stream: true,
        stream_options: { include_usage: true }
      }, signal);
      if (res.body && typeof res.body.getReader === 'function') {
        const streamed = await this.readSseStream(res, onChunk, signal);
        usage.inputTokens += streamed.usage.inputTokens;
        usage.outputTokens += streamed.usage.outputTokens;
        return { text: streamed.text, toolsCalled, sources: collectedSources, usage, model: this.model, provider: 'groq' };
      }
      const fallbackJson = await res.json();
      addUsage(fallbackJson);
      const t = String(fallbackJson.choices?.[0]?.message?.content || '').trim();
      if (t) onChunk(t);
      return { text: t, toolsCalled, sources: collectedSources, usage, model: this.model, provider: 'groq' };
    }

    await guardRound();
    usage.providerRequests += 1;
    const finalJson = await this.callApi({
      model: this.model,
      messages: chatMessages,
      max_tokens: maxTokens,
      temperature: 0.4
    }, signal);
    addUsage(finalJson);
    const text = String(finalJson.choices?.[0]?.message?.content || '').trim();
    if (!text) throw new ProviderError('bad_response', 'Groq returned an empty reply.', { provider: 'groq', status: 502 });
    return { text, toolsCalled, sources: collectedSources, usage, model: this.model, provider: 'groq' };
  }
}

module.exports = { GroqProvider, DEFAULT_GROQ_MODEL };
