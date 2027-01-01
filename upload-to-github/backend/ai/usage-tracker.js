'use strict';

/**
 * Tracks per-day and per-business AI requests, avoided cloud calls, and token usage.
 */
class UsageTracker {
  constructor(options = {}) {
    this.dailyGlobalCap = Math.max(0, Number(options.dailyGlobalCap ?? process.env.DAILY_AI_REQUEST_CAP) || 0);
    this.reset();
  }

  dayKey() {
    return new Date().toISOString().slice(0, 10);
  }

  reset() {
    this.day = this.dayKey();
    this.cloudRequests = 0;
    this.localAvoided = 0;
    this.providerFailures = 0;
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.byBusiness = new Map();
    this.byProvider = new Map();
    this.failuresByProvider = new Map();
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

  recordCloudCall({ configId = 'default', provider = 'unknown', inputTokens = 0, outputTokens = 0 } = {}) {
    this.rollDayIfNeeded();
    this.cloudRequests += 1;
    this.inputTokens += Number(inputTokens) || 0;
    this.outputTokens += Number(outputTokens) || 0;
    this.byBusiness.set(configId, (this.byBusiness.get(configId) || 0) + 1);
    this.byProvider.set(provider, (this.byProvider.get(provider) || 0) + 1);
  }

  recordLocalAvoided() {
    this.rollDayIfNeeded();
    this.localAvoided += 1;
  }

  recordProviderFailure(provider = 'unknown', configId = 'default', code = 'unknown') {
    this.rollDayIfNeeded();
    this.providerFailures += 1;
    const key = `${provider}:${code}`;
    this.failuresByProvider.set(key, (this.failuresByProvider.get(key) || 0) + 1);
  }

  getSummary() {
    this.rollDayIfNeeded();
    return {
      day: this.day,
      cloudRequests: this.cloudRequests,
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
