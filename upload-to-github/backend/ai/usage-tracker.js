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
    this.dailyBusinessCap = Math.max(0, Number(options.dailyBusinessCap ?? process.env.DAILY_BUSINESS_AI_CAP) || 0);
    this.sessionCap = Math.max(0, Number(options.sessionCap ?? process.env.SESSION_AI_REQUEST_CAP) || 0);
    this.maxConcurrent = Math.max(0, Number(options.maxConcurrent ?? process.env.MAX_CONCURRENT_AI_REQUESTS) || 0);
    this.dailyInputTokenCap = Math.max(0, Number(options.dailyInputTokenCap ?? process.env.DAILY_INPUT_TOKEN_CAP) || 0);
    this.dailyOutputTokenCap = Math.max(0, Number(options.dailyOutputTokenCap ?? process.env.DAILY_OUTPUT_TOKEN_CAP) || 0);
    this.maxProviderRounds = Math.max(1, Number(options.maxProviderRounds ?? process.env.MAX_AI_PROVIDER_ROUNDS) || 3);
    const envStoreDir = process.env.STORE_DIR ? path.resolve(process.env.STORE_DIR) : null;
    this.persistPath = options.persistPath === null ? null : (options.persistPath || (envStoreDir ? path.join(envStoreDir, 'ai-usage.json') : DEFAULT_USAGE_FILE));
    this.inFlight = 0;
    this.bySession = new Map();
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
    this.bySession = new Map();
    this.byProvider = new Map();
    this.failuresByProvider = new Map();
    this.rejectedResponses = 0;
    this.quotaExhaustedCount = 0;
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
        this.bySession = new Map(Object.entries(data.bySession || {}));
        this.byProvider = new Map(Object.entries(data.byProvider || {}));
        this.failuresByProvider = new Map(Object.entries(data.failuresByProvider || {}));
        this.rejectedResponses = Number(data.rejectedResponses) || 0;
        this.quotaExhaustedCount = Number(data.quotaExhaustedCount) || 0;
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

  canCallCloud({ configId = null, sessionId = null } = {}) {
    this.rollDayIfNeeded();
    if (this.dailyGlobalCap > 0 && this.cloudRequests >= this.dailyGlobalCap) return false;
    if (this.dailyBusinessCap > 0 && configId && (this.byBusiness.get(configId) || 0) >= this.dailyBusinessCap) return false;
    if (this.sessionCap > 0 && sessionId && (this.bySession.get(sessionId) || 0) >= this.sessionCap) return false;
    if (this.maxConcurrent > 0 && this.inFlight >= this.maxConcurrent) return false;
    if (this.dailyInputTokenCap > 0 && this.inputTokens >= this.dailyInputTokenCap) return false;
    if (this.dailyOutputTokenCap > 0 && this.outputTokens >= this.dailyOutputTokenCap) return false;
    return true;
  }

  canMakeCloudCall(opts = {}) {
    return this.canCallCloud(opts);
  }

  /**
   * Atomically reserves EXACTLY ONE actual provider round BEFORE sending an
   * individual HTTP/SDK request (used for every tool round, stream call, retry,
   * and fallback provider call so limits can NEVER be overshot!).
   */
  reserveRound({ configId = 'default', sessionId = 'anon', countVisitorMessage = false } = {}) {
    this.rollDayIfNeeded();
    if (this.dailyGlobalCap > 0 && this.cloudRequests >= this.dailyGlobalCap) {
      this.quotaExhaustedCount += 1;
      return { ok: false, reason: 'daily_global_cap' };
    }
    if (this.dailyBusinessCap > 0 && (this.byBusiness.get(configId) || 0) >= this.dailyBusinessCap) {
      this.quotaExhaustedCount += 1;
      return { ok: false, reason: 'daily_business_cap' };
    }
    if (this.sessionCap > 0 && sessionId && (this.bySession.get(sessionId) || 0) >= this.sessionCap) {
      this.quotaExhaustedCount += 1;
      return { ok: false, reason: 'session_cap' };
    }
    if (this.dailyInputTokenCap > 0 && this.inputTokens >= this.dailyInputTokenCap) {
      this.quotaExhaustedCount += 1;
      return { ok: false, reason: 'daily_input_token_cap' };
    }
    if (this.dailyOutputTokenCap > 0 && this.outputTokens >= this.dailyOutputTokenCap) {
      this.quotaExhaustedCount += 1;
      return { ok: false, reason: 'daily_output_token_cap' };
    }

    if (countVisitorMessage) this.visitorMessages += 1;
    this.cloudRequests += 1;
    this.byBusiness.set(configId, (this.byBusiness.get(configId) || 0) + 1);
    if (sessionId) this.bySession.set(sessionId, (this.bySession.get(sessionId) || 0) + 1);
    this.save();
    return { ok: true, configId, sessionId, released: false };
  }

  recordRoundOutcome(reservation, { provider = 'unknown', inputTokens = 0, outputTokens = 0, isToolRound = false, status = 'ok', errorCode = 'unknown' } = {}) {
    if (!reservation || reservation.recorded) return;
    reservation.recorded = true;
    this.rollDayIfNeeded();
    if (isToolRound) this.toolRounds += 1;
    this.inputTokens += Math.max(0, Number(inputTokens) || 0);
    this.outputTokens += Math.max(0, Number(outputTokens) || 0);
    this.byProvider.set(provider, (this.byProvider.get(provider) || 0) + 1);
    if (status === 'rejected') {
      this.rejectedResponses += 1;
      this.providerFailures += 1;
      const key = `${provider}:${errorCode}`;
      this.failuresByProvider.set(key, (this.failuresByProvider.get(key) || 0) + 1);
    } else if (status === 'error') {
      this.providerFailures += 1;
      const key = `${provider}:${errorCode}`;
      this.failuresByProvider.set(key, (this.failuresByProvider.get(key) || 0) + 1);
    }
    this.save();
  }

  acquireConcurrencySlot() {
    this.rollDayIfNeeded();
    if (this.maxConcurrent > 0 && this.inFlight >= this.maxConcurrent) {
      this.quotaExhaustedCount += 1;
      return false;
    }
    this.inFlight += 1;
    return true;
  }

  releaseConcurrencySlot() {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  /**
   * Atomically reserves quota BEFORE invoking a cloud AI provider so concurrent
   * calls, retries, tool rounds, and rejected responses cannot exceed budgets.
   */
  reserveCloudCall({ configId = 'default', sessionId = 'anon', estimatedRounds = 1 } = {}) {
    this.rollDayIfNeeded();
    const rounds = Math.max(1, Math.min(this.maxProviderRounds, Number(estimatedRounds) || 1));
    if (this.dailyGlobalCap > 0 && (this.cloudRequests + rounds) > this.dailyGlobalCap) {
      this.quotaExhaustedCount += 1;
      return { ok: false, reason: 'daily_global_cap' };
    }
    if (this.dailyBusinessCap > 0 && ((this.byBusiness.get(configId) || 0) + rounds) > this.dailyBusinessCap) {
      this.quotaExhaustedCount += 1;
      return { ok: false, reason: 'daily_business_cap' };
    }
    if (this.sessionCap > 0 && sessionId && ((this.bySession.get(sessionId) || 0) + rounds) > this.sessionCap) {
      this.quotaExhaustedCount += 1;
      return { ok: false, reason: 'session_cap' };
    }
    if (this.maxConcurrent > 0 && this.inFlight >= this.maxConcurrent) {
      this.quotaExhaustedCount += 1;
      return { ok: false, reason: 'concurrency_limit' };
    }
    if (this.dailyInputTokenCap > 0 && this.inputTokens >= this.dailyInputTokenCap) {
      this.quotaExhaustedCount += 1;
      return { ok: false, reason: 'daily_input_token_cap' };
    }
    if (this.dailyOutputTokenCap > 0 && this.outputTokens >= this.dailyOutputTokenCap) {
      this.quotaExhaustedCount += 1;
      return { ok: false, reason: 'daily_output_token_cap' };
    }

    this.inFlight += 1;
    this.visitorMessages += 1;
    this.cloudRequests += rounds;
    this.byBusiness.set(configId, (this.byBusiness.get(configId) || 0) + rounds);
    if (sessionId) this.bySession.set(sessionId, (this.bySession.get(sessionId) || 0) + rounds);

    return {
      ok: true,
      configId,
      sessionId,
      reservedRounds: rounds,
      finalized: false
    };
  }

  /**
   * Finalizes an atomic reservation — ALWAYS counts billable attempts, retries,
   * tool rounds, tokens, AND rejected provider outputs!
   */
  finalizeCloudCall(reservation, { provider = 'unknown', inputTokens = 0, outputTokens = 0, actualRounds = 1, toolCalls = 0, status = 'ok', errorCode = 'unknown' } = {}) {
    if (!reservation || reservation.finalized) return;
    reservation.finalized = true;
    this.rollDayIfNeeded();
    this.inFlight = Math.max(0, this.inFlight - 1);

    const rounds = Math.max(1, Number(actualRounds) || reservation.reservedRounds);
    const delta = rounds - reservation.reservedRounds;
    if (delta !== 0) {
      this.cloudRequests = Math.max(0, this.cloudRequests + delta);
      this.byBusiness.set(reservation.configId, Math.max(0, (this.byBusiness.get(reservation.configId) || 0) + delta));
      if (reservation.sessionId) {
        this.bySession.set(reservation.sessionId, Math.max(0, (this.bySession.get(reservation.sessionId) || 0) + delta));
      }
    }
    if (toolCalls > 0) this.toolRounds += Math.max(0, rounds - 1);
    this.inputTokens += Math.max(0, Number(inputTokens) || 0);
    this.outputTokens += Math.max(0, Number(outputTokens) || 0);
    this.byProvider.set(provider, (this.byProvider.get(provider) || 0) + rounds);

    if (status === 'rejected') {
      this.rejectedResponses += 1;
      this.providerFailures += 1;
      const key = `${provider}:${errorCode}`;
      this.failuresByProvider.set(key, (this.failuresByProvider.get(key) || 0) + 1);
    } else if (status === 'error') {
      this.providerFailures += 1;
      const key = `${provider}:${errorCode}`;
      this.failuresByProvider.set(key, (this.failuresByProvider.get(key) || 0) + 1);
    }
    this.save();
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
      dailyBusinessCap: this.dailyBusinessCap > 0 ? this.dailyBusinessCap : null,
      sessionCap: this.sessionCap > 0 ? this.sessionCap : null,
      maxConcurrent: this.maxConcurrent > 0 ? this.maxConcurrent : null,
      inFlight: this.inFlight,
      rejectedResponses: this.rejectedResponses,
      quotaExhaustedCount: this.quotaExhaustedCount,
      localCallsAvoided: this.localAvoided,
      providerFailures: this.providerFailures,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      byProvider: Object.fromEntries(this.byProvider.entries()),
      byBusiness: Object.fromEntries(this.byBusiness.entries()),
      bySession: Object.fromEntries(this.bySession.entries()),
      failuresByProvider: Object.fromEntries(this.failuresByProvider.entries())
    };
  }
}

module.exports = { UsageTracker };
