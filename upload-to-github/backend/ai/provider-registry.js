'use strict';

const { GeminiProvider } = require('./providers/gemini-provider');
const { CloudflareProvider } = require('./providers/cloudflare-provider');
const { GroqProvider } = require('./providers/groq-provider');

const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 60 * 1000;

/**
 * Manages configured online AI providers + lightweight per-provider circuit breakers.
 *
 * Rules:
 * - Preserves backward compatibility: if AI_PROVIDER is unset and GEMINI_API_KEY is set, selects `gemini`.
 * - Never silently switches to another paid provider unless explicitly authorized by AI_FALLBACK_PROVIDER.
 */
class ProviderRegistry {
  constructor(options = {}) {
    this.providers = new Map();
    this.circuits = new Map();
    this.enabled = String(options.enabled ?? process.env.AI_ENABLED ?? 'true').toLowerCase() !== 'false';

    const defaultProviders = [
      new CloudflareProvider(options.cloudflare),
      new GeminiProvider(options.gemini),
      new GroqProvider(options.groq)
    ];
    for (const p of defaultProviders) {
      this.providers.set(p.name, p);
      this.circuits.set(p.name, { failures: 0, openUntil: 0 });
    }

    const requested = String(options.primaryProvider ?? process.env.AI_PROVIDER ?? '').trim().toLowerCase();
    if (requested && requested !== 'auto') {
      this.primaryName = requested === 'none' || requested === 'local' ? 'local' : requested;
    } else if (this.providers.get('gemini')?.isConfigured()) {
      this.primaryName = 'gemini';
    } else if (this.providers.get('cloudflare')?.isConfigured()) {
      this.primaryName = 'cloudflare';
    } else if (this.providers.get('groq')?.isConfigured()) {
      this.primaryName = 'groq';
    } else {
      this.primaryName = 'local';
    }

    this.fallbackMode = String(options.fallbackMode ?? process.env.AI_FALLBACK_MODE ?? 'hybrid').toLowerCase();
    this.authorizedFallbackProvider = String(options.fallbackProvider ?? process.env.AI_FALLBACK_PROVIDER ?? '').trim().toLowerCase() || null;
  }

  getProvider(name) {
    return this.providers.get(String(name || '').toLowerCase()) || null;
  }

  isCircuitOpen(name) {
    const c = this.circuits.get(name);
    if (!c) return false;
    if (c.openUntil && Date.now() < c.openUntil) return true;
    if (c.openUntil && Date.now() >= c.openUntil) {
      c.openUntil = 0;
      c.failures = 0;
    }
    return false;
  }

  recordSuccess(name) {
    const c = this.circuits.get(name);
    if (c) { c.failures = 0; c.openUntil = 0; }
  }

  recordFailure(name) {
    const c = this.circuits.get(name);
    if (!c) return;
    c.failures += 1;
    if (c.failures >= CIRCUIT_FAILURE_THRESHOLD) {
      c.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
    }
  }

  getActiveProvider() {
    if (!this.enabled || this.primaryName === 'local') return null;
    const p = this.getProvider(this.primaryName);
    if (p && p.isConfigured() && !this.isCircuitOpen(p.name)) return p;
    return null;
  }

  getAuthorizedFallbackProvider() {
    if (!this.enabled || !this.authorizedFallbackProvider) return null;
    if (this.authorizedFallbackProvider === this.primaryName) return null;
    const p = this.getProvider(this.authorizedFallbackProvider);
    if (p && p.isConfigured() && !this.isCircuitOpen(p.name)) return p;
    return null;
  }

  setActiveProviderName(name) {
    const norm = String(name || 'local').toLowerCase();
    if (norm === 'local' || norm === 'none') {
      this.primaryName = 'local';
      return { primary: 'local', configured: true };
    }
    const p = this.getProvider(norm);
    if (!p) throw new Error(`Unknown provider: ${name}`);
    this.primaryName = norm;
    return { primary: norm, configured: p.isConfigured() };
  }

  getPublicStatus() {
    const list = [...this.providers.values()].map(p => ({
      ...p.getStatus(),
      circuitOpen: this.isCircuitOpen(p.name),
      failures: this.circuits.get(p.name)?.failures || 0
    }));
    const active = this.getActiveProvider();
    return {
      aiEnabled: this.enabled,
      primaryProvider: this.primaryName,
      activeCloudProvider: active ? active.name : null,
      activeModel: active ? active.model : 'built-in-intelligence',
      fallbackMode: this.fallbackMode,
      authorizedFallbackProvider: this.authorizedFallbackProvider,
      providers: list
    };
  }
}

module.exports = { ProviderRegistry, CIRCUIT_FAILURE_THRESHOLD, CIRCUIT_COOLDOWN_MS };
