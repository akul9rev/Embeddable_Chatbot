'use strict';

/**
 * Universal Application-Storage Adapter Contract (v4.0).
 *
 * Separates chatbot APPLICATION data (configs, versions, connectors, profiles,
 * leads, feedback, unanswered questions, analytics, optional conversations)
 * from external BUSINESS data (products, inventory, orders, menus, bookings).
 *
 * Every storage backend (`local-json`, `sqlite`, `postgres`) implements this
 * consistent surface so business logic and HTTP routes stay adapter-agnostic.
 */

const STORAGE_MODES = Object.freeze({
  LOCAL_JSON: 'local-json',
  SQLITE: 'sqlite',
  POSTGRES: 'postgres'
});

const STORAGE_CAPABILITIES = Object.freeze({
  'local-json': {
    implemented: true,
    persistentOnServerless: false,
    multiInstanceSafe: false,
    transactions: false,
    backupSupported: false,
    recommendedFor: 'Local development, evaluation, and JSON migration source'
  },
  sqlite: {
    implemented: true,
    persistentOnServerless: false,
    multiInstanceSafe: false,
    transactions: true,
    backupSupported: true,
    recommendedFor: 'Self-hosted single-instance servers or VPS with a confirmed persistent disk volume'
  },
  postgres: {
    implemented: true,
    persistentOnServerless: true,
    multiInstanceSafe: true,
    transactions: true,
    backupSupported: false, // Managed externally (pg_dump / provider snapshots)
    recommendedFor: 'Production, multi-instance scaling, serverless hosts, Supabase, and Neon'
  },
  mysql: {
    implemented: false,
    persistentOnServerless: true,
    multiInstanceSafe: true,
    transactions: true,
    backupSupported: false,
    recommendedFor: 'Planned adapter (not yet implemented)'
  },
  mongodb: {
    implemented: false,
    persistentOnServerless: true,
    multiInstanceSafe: true,
    transactions: true,
    backupSupported: false,
    recommendedFor: 'Planned adapter (not yet implemented)'
  }
});

class BaseStorageAdapter {
  constructor(mode) {
    this.mode = mode;
  }

  getCapabilities() {
    return STORAGE_CAPABILITIES[this.mode] || { implemented: false };
  }

  async init() { throw new Error(`${this.mode}: init() not implemented.`); }
  async ping() { throw new Error(`${this.mode}: ping() not implemented.`); }
  async close() {}

  async healthCheck() {
    const start = Date.now();
    try {
      const p = await this.ping();
      return {
        ok: true,
        mode: this.mode,
        latencyMs: Date.now() - start,
        ...p,
        capabilities: this.getCapabilities()
      };
    } catch (err) {
      return {
        ok: false,
        mode: this.mode,
        latencyMs: Date.now() - start,
        error: err.message,
        capabilities: this.getCapabilities()
      };
    }
  }

  async getStorageSummary() {
    throw new Error(`${this.mode}: getStorageSummary() not implemented.`);
  }

  async exportAll() {
    throw new Error(`${this.mode}: exportAll() not implemented.`);
  }

  async deleteBusinessData() {
    throw new Error(`${this.mode}: deleteBusinessData() not implemented.`);
  }

  async backup() {
    throw new Error(`backup() is not supported by the "${this.mode}" storage adapter.`);
  }
}

module.exports = {
  STORAGE_MODES,
  STORAGE_CAPABILITIES,
  BaseStorageAdapter
};
