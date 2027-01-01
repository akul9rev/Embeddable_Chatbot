'use strict';

class BaseProvider {
  constructor(options = {}) {
    this.name = options.name || 'base';
    this.label = options.label || this.name;
    this.model = options.model || '';
    this.timeoutMs = Number(options.timeoutMs) || Number(process.env.AI_REQUEST_TIMEOUT_MS) || 12000;
    this.maxOutputTokens = Number(options.maxOutputTokens) || Number(process.env.AI_MAX_OUTPUT_TOKENS) || 500;
    this.capabilities = {
      streaming: false,
      toolCalling: false,
      structuredOutput: false,
      ...(options.capabilities || {})
    };
  }

  isConfigured() {
    return false;
  }

  getStatus() {
    return {
      name: this.name,
      label: this.label,
      model: this.model,
      configured: this.isConfigured(),
      capabilities: { ...this.capabilities }
    };
  }

  async generate({ messages, systemInstruction, tools, signal, onStatus, onChunk }) {
    throw new Error(`${this.name}: generate() not implemented.`);
  }

  async testConnection() {
    const start = Date.now();
    if (!this.isConfigured()) {
      return { ok: false, provider: this.name, latencyMs: 0, error: 'Provider credentials are not configured.' };
    }
    try {
      const res = await this.generate({
        messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
        systemInstruction: 'Reply concisely with OK.',
        maxOutputTokens: 16
      });
      return {
        ok: Boolean(res && res.text),
        provider: this.name,
        model: this.model,
        latencyMs: Date.now() - start,
        summary: `Connected to ${this.label} (${this.model}).`
      };
    } catch (err) {
      return {
        ok: false,
        provider: this.name,
        model: this.model,
        latencyMs: Date.now() - start,
        error: err.message
      };
    }
  }
}

module.exports = { BaseProvider };
