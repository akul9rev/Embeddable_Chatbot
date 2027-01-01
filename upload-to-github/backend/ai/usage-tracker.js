'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_USAGE_FILE = path.join(__dirname, '..', '..', 'data', 'store', 'ai-usage.json');

/**
 * Tracks visitor messages, actual cloud provider inference requests (including
 * tool-calling rounds!), failures, avoided cloud calls, and token usage.
 * Optionally persists daily counters atomically to disk so quotas survive restarts.
 */
class UsageTracker {
  constructor(options = {}) {
    this.dailyGlobalCap = Math.max(0, Number(options.dailyGlobalCap ?? process.env.DAILY_AI_REQUEST_CAP) || 0);
    this.persistPath = options.persistPath === null ? null : (options.persistPath || DEFAULT_USAGE_FILE);
    this.reset();
    this.load();
  }

  dayKey() {
    return new Date().toISOString().slice(0, 10);
  }

  reset() {
    this.day = this.dayKey();
    this.visitorMessages = 0;
    this.cloudRequests = 0; // actual provider HTTP/SDK calls (incl. tool rounds!)
    this.toolRounds = 0;
    this.localAvoided = 0;
    this.providerFailures = 0;
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.byBusiness = new Map();
    this.byProvider = new Map();
    this.failuresByProvider = new Map();
  }

  load() {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
      if (data && data.day === this.dayKey()) {
        this.day = data.day;
        this.visitorMessages = Number(data.visitorMessages) || 0;
        this.cloudRequests = Number(data.cloudRequests) || 0;
        this.toolRounds = Number(data.toolRounds) || 0;
        this.localAvoided = Number(data.localCallsAvoided ?? data.localAvoided) || 0;
        this.providerFailures = Number(data.providerFailures) || 0;
        this.inputTokens = Number(data.inputTokens) || 0;
        this.outputTokens = Number(data.outputTokens) || 0;
        this.byBusiness = new Map(Object.entries(data.byBusiness || {}));
        this.byProvider = new Map(Object.entries(data.byProvider || {}));
        this.failuresByProvider = new Map(Object.entries(data.failuresByProvider || {}));
      }
    } catch {
      // ignore corrupted usage cache
    }
  }

  save() {
    if (!this.persistPath) return;
    try {
      const dir = path.dirname(this.persistPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.persistPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.getSummary(), null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.persistPath);
    } catch {
      // never crash chat path on telemetry write
    }
  }

  rollDayIfNeeded() {
    if (this.day !== this.dayKey()) this.reset();
  }

  canCallCloud() {
    this.rollDayIfNeeded();
    if (this.dailyGlobalCap > 0 && this.cloudRequests >= this.dailyGlobalCap) return false;
    return true;
  }

  canMakeCloudCall() {
    return this.canCallCloud();
  }

  recordCloudCall({ configId = 'default', provider = 'unknown', inputTokens = 0, outputTokens = 0, providerRounds = 1, toolCalls = 0 } = {}) {
    this.rollDayIfNeeded();
    const rounds = Math.max(1, Number(providerRounds) || 1);
    this.visitorMessages += 1;
    this.cloudRequests += rounds;
    if (toolCalls > 0) this.toolRounds += Math.max(0, rounds - 1);
    this.inputTokens += Number(inputTokens) || 0;
    this.outputTokens += Number(outputTokens) || 0;
    this.byBusiness.set(configId, (this.byBusiness.get(configId) || 0) + rounds);
    this.byProvider.set(provider, (this.byProvider.get(provider) || 0) + rounds);
    this.save();
  }

  recordLocalAvoided() {
    this.rollDayIfNeeded();
    this.visitorMessages += 1;
    this.localAvoided += 1;
    this.save();
  }

  recordProviderFailure(provider = 'unknown', configId = 'default', code = 'unknown') {
    this.rollDayIfNeeded();
    this.providerFailures += 1;
    const key = `${provider}:${code}`;
    this.failuresByProvider.set(key, (this.failuresByProvider.get(key) || 0) + 1);
    this.save();
  }

  getSummary() {
    this.rollDayIfNeeded();
    return {
      day: this.day,
      visitorMessages: this.visitorMessages,
      cloudRequests: this.cloudRequests,
      toolRounds: this.toolRounds,
      dailyCap: this.dailyGlobalCap > 0 ? this.dailyGlobalCap : null,
      localCallsAvoided: this.localAvoided,
      providerFailures: this.providerFailures,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      byProvider: Object.fromEntries(this.byProvider.entries()),
      byBusiness: Object.fromEntries(this.byBusiness.entries()),
      failuresByProvider: Object.fromEntries(this.failuresByProvider.entries())
    };
  }
}

module.exports = { UsageTracker };
