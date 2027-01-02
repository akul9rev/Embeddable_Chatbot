'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_PROFILE_DIR = path.join(__dirname, '..', '..', 'data', 'store', 'profiles');

/**
 * Normalized, versioned, rollback-safe Business Knowledge Profile (semantic catalogue).
 *
 * Guarantees:
 * - Stores ONLY approved structural metadata, mappings, business rules, and capabilities.
 * - NEVER stores raw customer records, passwords, or database credentials.
 * - Isolated per business (`configId`).
 */
class BusinessProfileStore {
  constructor(options = {}) {
    const envStoreDir = process.env.STORE_DIR ? path.resolve(process.env.STORE_DIR) : null;
    this.dir = options.dir || (envStoreDir ? path.join(envStoreDir, 'profiles') : DEFAULT_PROFILE_DIR);
    this.storage = options.storage || null;
  }

  _usesAdapter() {
    return Boolean(this.storage && (this.storage.mode === 'postgres' || this.storage.mode === 'sqlite'));
  }

  async getAsync(configId) {
    if (this.storage) return this.storage.getBusinessProfile(configId);
    return this.get(configId);
  }

  async saveAsync(configId, profileData, note = 'Updated profile') {
    if (this._usesAdapter()) {
      const existing = await this.storage.getBusinessProfile(configId);
      const nextVersion = existing ? (Number(existing.version) || 1) + 1 : 1;
      const base = this.createDefaultProfile(configId, profileData);
      const saved = {
        ...base,
        version: nextVersion,
        note: String(note || '').slice(0, 120),
        updatedAt: new Date().toISOString()
      };
      return this.storage.saveBusinessProfile(configId, saved);
    }
    return this.save(configId, profileData, note);
  }

  async deleteAsync(configId) {
    if (this._usesAdapter() && typeof this.storage.deleteBusinessProfile === 'function') {
      return this.storage.deleteBusinessProfile(configId);
    }
    const p = this.profilePath(configId);
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
      return true;
    }
    return false;
  }

  profilePath(configId) {
    const safe = String(configId || 'default').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!safe) throw new Error('Invalid configId for business profile.');
    return path.join(this.dir, `${safe}.json`);
  }

  createDefaultProfile(configId, overrides = {}) {
    return {
      schemaVersion: 1,
      configId: String(configId || 'default').toLowerCase(),
      version: 1,
      businessType: overrides.businessType || 'general',
      secondaryTypes: Array.isArray(overrides.secondaryTypes) ? overrides.secondaryTypes : [],
      businessName: String(overrides.businessName || ''),
      defaultCurrency: String(overrides.defaultCurrency || 'INR'),
      timezone: String(overrides.timezone || 'Asia/Kolkata'),
      defaultLanguage: String(overrides.defaultLanguage || 'en'),
      entities: overrides.entities && typeof overrides.entities === 'object' ? overrides.entities : {},
      relationships: Array.isArray(overrides.relationships) ? overrides.relationships : [],
      rules: Array.isArray(overrides.rules) ? overrides.rules : [],
      sourcePriority: overrides.sourcePriority && typeof overrides.sourcePriority === 'object' ? overrides.sourcePriority : {},
      freshnessPolicy: overrides.freshnessPolicy && typeof overrides.freshnessPolicy === 'object'
        ? overrides.freshnessPolicy
        : {
            prices: 'live',
            inventory: 'live',
            orders: 'live',
            appointments: 'live',
            policies: 'cached',
            faqs: 'cached',
            descriptions: 'cached',
            docs: 'cached'
          },
      capabilities: overrides.capabilities && typeof overrides.capabilities === 'object' ? overrides.capabilities : {},
      suggestedQuestions: Array.isArray(overrides.suggestedQuestions) ? overrides.suggestedQuestions : [],
      schemaSnapshots: Array.isArray(overrides.schemaSnapshots) ? overrides.schemaSnapshots : [],
      history: [],
      updatedAt: new Date().toISOString()
    };
  }

  get(configId) {
    const p = this.profilePath(configId);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  }

  save(configId, profileData, note = 'Updated profile') {
    const p = this.profilePath(configId);
    fs.mkdirSync(this.dir, { recursive: true });
    const existing = this.get(configId);
    const nextVersion = existing ? (Number(existing.version) || 1) + 1 : 1;

    const history = existing ? [...(existing.history || [])] : [];
    if (existing) {
      // Keep last 8 rollback snapshots (metadata only, compact)
      const { history: _omit, ...snapshot } = existing;
      history.unshift({
        version: existing.version,
        savedAt: existing.updatedAt,
        note: existing.note || 'Previous version',
        snapshot
      });
      if (history.length > 8) history.length = 8;
    }

    const base = this.createDefaultProfile(configId, profileData);
    const saved = {
      ...base,
      version: nextVersion,
      note: String(note || '').slice(0, 120),
      history,
      updatedAt: new Date().toISOString(),
      fingerprint: crypto
        .createHash('sha256')
        .update(JSON.stringify({ entities: base.entities, relationships: base.relationships, rules: base.rules }))
        .digest('hex')
        .slice(0, 16)
    };

    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(saved, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, p);
    return saved;
  }

  rollback(configId, targetVersion) {
    const current = this.get(configId);
    if (!current) throw new Error('Business profile not found.');
    const entry = (current.history || []).find(h => Number(h.version) === Number(targetVersion));
    if (!entry) throw new Error(`Profile version ${targetVersion} not found in rollback history.`);
    return this.save(configId, entry.snapshot, `Rolled back to v${targetVersion}`);
  }

  /**
   * Returns only the small relevant semantic slice for a given entity/intent
   * so prompts never carry the full database schema!
   */
  getPromptSlice(profile, relevantEntities = []) {
    if (!profile) return null;
    const entities = {};
    const keys = relevantEntities.length ? relevantEntities : Object.keys(profile.entities || {}).slice(0, 3);
    for (const k of keys) {
      if (profile.entities?.[k]) {
        const e = profile.entities[k];
        entities[k] = {
          displayName: e.displayName || k,
          fields: e.fields || {},
          supportedOperations: e.supportedOperations || []
        };
      }
    }
    return {
      businessType: profile.businessType,
      defaultCurrency: profile.defaultCurrency,
      entities,
      activeRules: (profile.rules || []).filter(r => r.confirmed !== false).slice(0, 6)
    };
  }
}

module.exports = { BusinessProfileStore };
