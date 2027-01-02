'use strict';

const { GoogleGenAI } = require('@google/genai');
const { BaseProvider } = require('./base-provider');
const { normalizeProviderError, ProviderError } = require('../provider-errors');

const PLACEHOLDERS = new Set(['', 'your_gemini_api_key_here', 'your_api_key_here', 'replace_me']);

class GeminiProvider extends BaseProvider {
  constructor(options = {}) {
    super({
      name: 'gemini',
      label: 'Google Gemini',
      model: options.model || process.env.GEMINI_MODEL || 'gemini-flash-latest',
      timeoutMs: options.timeoutMs,
      maxOutputTokens: options.maxOutputTokens,
      capabilities: { streaming: true, toolCalling: true, structuredOutput: true }
    });
    const rawKey = String(options.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
    this.apiKey = rawKey && !PLACEHOLDERS.has(rawKey.toLowerCase()) ? rawKey : '';
    this.client = options.client || null;
  }

  isConfigured() {
    return Boolean(this.client || this.apiKey);
  }

  getClient() {
    if (!this.client) {
      if (!this.apiKey) throw new ProviderError('auth', 'GEMINI_API_KEY is not configured.', { provider: 'gemini', status: 401 });
      this.client = new GoogleGenAI({ apiKey: this.apiKey });
    }
    return this.client;
  }

  toGeminiContents(messages = []) {
    return messages.map(m => ({
      role: m.role === 'assistant' || m.role === 'model' ? 'model' : 'user',
      parts: [{ text: String(m.content || '') }]
    }));
  }

  async generate({ messages, systemInstruction, tools = [], executeTool, maxOutputTokens, maxRounds = 2, beforeRound, signal, onStatus, onChunk }) {
    const client = this.getClient();
    const maxTokens = Number(maxOutputTokens) || this.maxOutputTokens;
    const contents = this.toGeminiContents(messages);
    const toolsCalled = [];
    const collectedSources = [];
    const usage = { inputTokens: 0, outputTokens: 0, providerRequests: 0 };
    const effectiveMaxRounds = Math.max(1, Number(maxRounds) || 2);
    const guardRound = async () => {
      if (usage.providerRequests >= effectiveMaxRounds) {
        throw new ProviderError('rate_limit', 'AI provider round budget exhausted.', { provider: 'gemini', status: 429, code: 'budget_exhausted' });
      }
      if (typeof beforeRound === 'function') {
        const res = await beforeRound({ round: usage.providerRequests + 1, provider: 'gemini' });
        if (!res || !res.ok) {
          throw new ProviderError('rate_limit', `AI request budget exhausted (${res?.reason || 'cap'}).`, { provider: 'gemini', status: 429, code: 'budget_exhausted' });
        }
      }
    };

    const addUsage = meta => {
      if (!meta) return;
      usage.inputTokens += Number(meta.promptTokenCount) || 0;
      usage.outputTokens += Number(meta.candidatesTokenCount) || 0;
    };

    try {
      const withTimeout = (promise, label) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new ProviderError('timeout', label, { provider: 'gemini', status: 504, retryable: true }));
        }, this.timeoutMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new ProviderError('timeout', 'Cancelled.', { provider: 'gemini', status: 499 }));
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(promise).then(
          val => {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          err => {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
            reject(err);
          }
        );
      });

      const hasTools = Array.isArray(tools) && tools.length > 0 && typeof executeTool === 'function';

      if (hasTools) {
        const declarations = tools.map(t => ({
          name: t.name,
          description: t.description,
          parameters: {
            type: 'OBJECT',
            properties: Object.fromEntries(
              Object.entries(t.parameters?.properties || {}).map(([k, v]) => [
                k,
                { type: String(v.type || 'STRING').toUpperCase(), description: v.description }
              ])
            )
          }
        }));

        for (let round = 0; round < Math.min(2, effectiveMaxRounds); round += 1) {
          if (signal?.aborted) throw new ProviderError('timeout', 'Cancelled.', { provider: 'gemini', status: 499 });
          await guardRound();
          usage.providerRequests += 1;
          const res = await withTimeout(
            client.models.generateContent({
              model: this.model,
              contents,
              config: {
                systemInstruction,
                temperature: 0.4,
                maxOutputTokens: maxTokens,
                tools: [{ functionDeclarations: declarations }]
              }
            }),
            'Gemini tool-calling request timed out.'
          );
          addUsage(res?.usageMetadata);

          const calls = res?.functionCalls || [];
          if (!calls.length) {
            const text = String(res?.text || '').trim();
            if (text && typeof onChunk === 'function') onChunk(text);
            return { text, toolsCalled, sources: collectedSources, usage, model: this.model, provider: 'gemini' };
          }

          const modelParts = res?.candidates?.[0]?.content?.parts || [];
          if (modelParts.length) contents.push({ role: 'model', parts: modelParts });

          const responseParts = [];
          for (const call of calls.slice(0, 4)) {
            if (typeof onStatus === 'function') onStatus(`Checking ${call.name.replace(/^query_/, '').replace(/_/g, ' ')}…`);
            toolsCalled.push(call.name);
            const output = await executeTool(call.name, call.args || {});
            if (Array.isArray(output?.sources)) collectedSources.push(...output.sources);
            responseParts.push({ functionResponse: { name: call.name, response: output } });
          }
          contents.push({ role: 'user', parts: responseParts });
        }
      }

      if (typeof onChunk === 'function') {
        await guardRound();
        usage.providerRequests += 1;
        const stream = await withTimeout(
          client.models.generateContentStream({
            model: this.model,
            contents,
            config: { systemInstruction, temperature: 0.4, maxOutputTokens: maxTokens }
          }),
          'Gemini stream timed out.'
        );
        let text = '';
        let lastStreamMeta = null;
        const deadline = Date.now() + this.timeoutMs;
        for await (const chunk of stream) {
          if (signal?.aborted) break;
          if (Date.now() > deadline) {
            throw new ProviderError('timeout', 'Gemini stream stalled and timed out.', { provider: 'gemini', status: 504, retryable: true });
          }
          // Gemini stream usageMetadata is cumulative — only add once after the stream ends!
          if (chunk?.usageMetadata) lastStreamMeta = chunk.usageMetadata;
          if (chunk?.text) {
            text += chunk.text;
            onChunk(chunk.text);
          }
        }
        addUsage(lastStreamMeta);
        return { text: text.trim(), toolsCalled, sources: collectedSources, usage, model: this.model, provider: 'gemini' };
      }

      await guardRound();
      usage.providerRequests += 1;
      const finalRes = await withTimeout(
        client.models.generateContent({
          model: this.model,
          contents,
          config: { systemInstruction, temperature: 0.4, maxOutputTokens: maxTokens }
        }),
        'Gemini request timed out.'
      );
      addUsage(finalRes?.usageMetadata);
      return {
        text: String(finalRes?.text || '').trim(),
        toolsCalled,
        sources: collectedSources,
        usage,
        model: this.model,
        provider: 'gemini'
      };
    } catch (err) {
      throw normalizeProviderError(err, 'gemini');
    }
  }
}

module.exports = { GeminiProvider };
