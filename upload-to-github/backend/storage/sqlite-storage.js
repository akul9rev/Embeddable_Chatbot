'use strict';

/**
 * Built-in Transactional SQLite Storage Adapter (v4.0) using Node's native `node:sqlite`.
 *
 * Guarantees:
 * - Zero external native dependencies (requires Node.js with `node:sqlite`).
 * - WAL journal mode + foreign keys + busy timeout + transactional writes.
 * - Automatic versioned schema migrations (`ec_schema_migrations`).
 * - Ephemeral-host safety: refuses silent activation when `REQUIRE_PERSISTENT_DB=true`
 *   unless owner explicitly confirms `SQLITE_PERSISTENT_CONFIRMED=true`.
 * - Real online backup via `node:sqlite` `backup()` + `PRAGMA integrity_check`.
 * - Strict business-scope filtering (`configId` / `allowedConfigIds`) on every query.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { BaseStorageAdapter, STORAGE_MODES } = require('./storage-adapter');
const {
  listConfigs,
  loadConfig,
  normalizeConfig,
  sanitizeConfigId,
  isValidConfigId
} = require('../config-store');
const {
  diffConfigRecords,
  configContentEqual,
  leadEqual,
  feedbackEqual,
  conversationEqual,
  unansweredEqual,
  connectorEqual,
  profileEqual,
  assignAnalyticsEventKeys
} = require('./record-identity');

function loadNodeSqlite() {
  try {
    return require('node:sqlite');
  } catch (err) {
    throw new Error(`SQLite storage requires Node.js with built-in node:sqlite support (${err.message}). Use STORAGE_MODE=postgres or upgrade Node.js.`);
  }
}

function normalizeTopicKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(the|a|an|is|are|do|you|have|your|can|i|my|we|to|of|for|in|on|what|when|where|how|please|tell|me|about)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function redactPii(text) {
  return String(text || '')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[email]')
    .replace(/\+?\d[\d\s\-()]{7,}\d/g, '[phone]')
    .trim()
    .slice(0, 300);
}

const MIGRATIONS = [
  {
    version: 1,
    name: 'init_v4_sqlite_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS ec_schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ec_configs (
        id TEXT PRIMARY KEY,
        is_demo INTEGER NOT NULL DEFAULT 0,
        draft_json TEXT,
        published_json TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
        updated_at TEXT NOT NULL,
        published_at TEXT
      );

      CREATE TABLE IF NOT EXISTS ec_config_versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        config_id TEXT NOT NULL REFERENCES ec_configs(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        config_json TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        published_at TEXT NOT NULL,
        UNIQUE (config_id, version)
      );
      CREATE INDEX IF NOT EXISTS idx_sq_cfg_ver ON ec_config_versions (config_id, version DESC);

      CREATE TABLE IF NOT EXISTS ec_leads (
        id TEXT PRIMARY KEY,
        config_id TEXT NOT NULL,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        phone TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        preferred_contact TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'qualified', 'resolved', 'closed')),
        notes TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL DEFAULT '',
        page_url TEXT NOT NULL DEFAULT '',
        consent_given INTEGER NOT NULL DEFAULT 1,
        notification_status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sq_leads_cfg ON ec_leads (config_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sq_leads_dedupe ON ec_leads (config_id, LOWER(email), created_at DESC);

      CREATE TABLE IF NOT EXISTS ec_conversations (
        session_id TEXT PRIMARY KEY,
        config_id TEXT NOT NULL,
        messages_json TEXT NOT NULL DEFAULT '[]',
        resolved INTEGER NOT NULL DEFAULT 0,
        message_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sq_conv_cfg ON ec_conversations (config_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS ec_unanswered (
        id TEXT PRIMARY KEY,
        config_id TEXT NOT NULL,
        topic_key TEXT NOT NULL,
        sample_question TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'dismissed')),
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        UNIQUE (config_id, topic_key)
      );
      CREATE INDEX IF NOT EXISTS idx_sq_uq_cfg ON ec_unanswered (config_id, status, count DESC);

      CREATE TABLE IF NOT EXISTS ec_feedback (
        id TEXT PRIMARY KEY,
        config_id TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        message_id TEXT NOT NULL DEFAULT '',
        rating TEXT NOT NULL CHECK (rating IN ('up', 'down')),
        comment TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sq_fb_cfg ON ec_feedback (config_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS ec_analytics_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_uid TEXT,
        config_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sq_ev_cfg ON ec_analytics_events (config_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS ec_connectors (
        id TEXT PRIMARY KEY,
        config_id TEXT NOT NULL,
        source_key TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 0,
        definition_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sq_conn_cfg ON ec_connectors (config_id, priority DESC, updated_at DESC);

      CREATE TABLE IF NOT EXISTS ec_business_profiles (
        config_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL DEFAULT 1,
        profile_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ec_migrated_events (
        event_key TEXT PRIMARY KEY,
        config_id TEXT NOT NULL DEFAULT '',
        migrated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ec_migration_runs (
        id TEXT PRIMARY KEY,
        source_fingerprint TEXT NOT NULL,
        source_dir TEXT NOT NULL,
        status TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `
  }
];

function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

class SqliteStorageAdapter extends BaseStorageAdapter {
  constructor(options = {}) {
    super(STORAGE_MODES.SQLITE);
    const defaultDir = options.storeDir || (process.env.STORE_DIR ? path.resolve(process.env.STORE_DIR) : path.join(__dirname, '..', '..', 'data', 'store'));
    this.storeDir = defaultDir;
    this.dbPath = options.sqlitePath || process.env.SQLITE_PATH || path.join(defaultDir, 'chatbot.sqlite');
    this.persistentConfirmed = String(options.persistentConfirmed ?? process.env.SQLITE_PERSISTENT_CONFIRMED ?? '').toLowerCase() === 'true';
    this.requirePersistent = String(options.requirePersistent ?? process.env.REQUIRE_PERSISTENT_DB ?? '').toLowerCase() === 'true';
    this.db = null;
    this.sqliteMod = null;
    this.lastBackupAt = null;
    this.ready = false;
  }

  _withTx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  async init() {
    if (this.ready && this.db) return;

    if (this.requirePersistent && !this.persistentConfirmed) {
      throw new Error('SQLite requires explicit persistence confirmation (SQLITE_PERSISTENT_CONFIRMED=true) when REQUIRE_PERSISTENT_DB=true. Do not enable SQLite on ephemeral hosting.');
    }

    this.sqliteMod = loadNodeSqlite();
    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    this.db = new this.sqliteMod.DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA synchronous = NORMAL;');

    try {
      if (process.platform !== 'win32' && fs.existsSync(this.dbPath)) {
        fs.chmodSync(this.dbPath, 0o600);
      }
    } catch {}

    this._runMigrations();
    this.ready = true;
  }

  _runMigrations() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ec_schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    const applied = new Set(
      this.db.prepare('SELECT version FROM ec_schema_migrations').all().map(r => Number(r.version))
    );
    for (const mig of MIGRATIONS) {
      if (applied.has(mig.version)) continue;
      this._withTx(() => {
        this.db.exec(mig.sql);
        this.db.prepare('INSERT INTO ec_schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(mig.version, mig.name, new Date().toISOString());
      });
    }
    // Backwards-compatible column upgrade for existing v4.0–v4.2 SQLite DBs
    this.db.exec(`CREATE TABLE IF NOT EXISTS ec_migrated_events (event_key TEXT PRIMARY KEY, config_id TEXT NOT NULL DEFAULT '', migrated_at TEXT NOT NULL);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS ec_migration_runs (id TEXT PRIMARY KEY, source_fingerprint TEXT NOT NULL, source_dir TEXT NOT NULL, status TEXT NOT NULL, summary_json TEXT NOT NULL, created_at TEXT NOT NULL);`);
    const meCols = this.db.prepare('PRAGMA table_info(ec_migrated_events)').all().map(c => c.name);
    if (!meCols.includes('config_id')) {
      this.db.exec("ALTER TABLE ec_migrated_events ADD COLUMN config_id TEXT NOT NULL DEFAULT '';");
    }
    const evCols = this.db.prepare('PRAGMA table_info(ec_analytics_events)').all().map(c => c.name);
    if (!evCols.includes('event_uid')) {
      this.db.exec('ALTER TABLE ec_analytics_events ADD COLUMN event_uid TEXT;');
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_sq_ev_uid ON ec_analytics_events (event_uid) WHERE event_uid IS NOT NULL;');
    const nullUidRows = this.db.prepare(
      'SELECT id, config_id AS configId, event_type AS eventType, session_id AS sessionId, meta_json AS metaJson, created_at AS createdAt FROM ec_analytics_events WHERE event_uid IS NULL ORDER BY id ASC'
    ).all();
    if (nullUidRows.length > 0) {
      const mapped = assignAnalyticsEventKeys(nullUidRows.map(r => ({
        configId: r.configId,
        eventType: r.eventType,
        sessionId: r.sessionId,
        meta: safeJsonParse(r.metaJson, {}),
        createdAt: r.createdAt
      })));
      const upd = this.db.prepare('UPDATE ec_analytics_events SET event_uid = ? WHERE id = ?');
      this._withTx(() => {
        for (let i = 0; i < nullUidRows.length; i += 1) {
          upd.run(mapped[i].eventUid, nullUidRows[i].id);
        }
      });
    }
  }

  async ensureReady() {
    if (!this.ready || !this.db) await this.init();
  }

  async ping() {
    await this.ensureReady();
    const row = this.db.prepare('SELECT 1 AS ok').get();
    return { ok: row?.ok === 1, mode: this.mode, dbPath: this.dbPath };
  }

  async close() {
    if (this.db) {
      try { this.db.close(); } catch {}
      this.db = null;
      this.ready = false;
    }
  }

  // -------------------------------------------------------------------
  // Configs & Versioning
  // -------------------------------------------------------------------

  async listWidgetConfigs(options = {}) {
    await this.ensureReady();
    const map = new Map();
    for (const seed of listConfigs()) {
      map.set(seed.id, {
        id: seed.id,
        title: seed.title,
        businessName: seed.businessName,
        subtitle: seed.subtitle,
        primaryColor: seed.primaryColor,
        secondaryColor: seed.secondaryColor,
        theme: seed.theme,
        status: 'published',
        version: 1,
        isDemo: Boolean(seed.isDemo),
        updatedAt: seed.updatedAt || null
      });
    }

    const rows = this.db.prepare('SELECT id, is_demo, draft_json, published_json, version, status, updated_at FROM ec_configs').all();
    for (const row of rows) {
      const active = row.published_json ? safeJsonParse(row.published_json, null) : safeJsonParse(row.draft_json, null);
      if (!active) continue;
      map.set(row.id, {
        id: row.id,
        title: active.title,
        businessName: active.businessName,
        subtitle: active.subtitle,
        primaryColor: active.primaryColor,
        secondaryColor: active.secondaryColor,
        theme: active.theme,
        status: row.status,
        version: row.version,
        isDemo: Boolean(row.is_demo),
        updatedAt: row.updated_at
      });
    }

    let list = Array.from(map.values());
    if (options.publishedOnly) list = list.filter(c => c.status === 'published');
    if (Array.isArray(options.allowedConfigIds)) {
      const allowed = new Set(options.allowedConfigIds);
      list = list.filter(c => allowed.has(c.id));
    }
    return list.sort((a, b) => a.id.localeCompare(b.id));
  }

  async getWidgetConfig(rawId = 'default', options = {}) {
    await this.ensureReady();
    const id = sanitizeConfigId(rawId);
    const row = this.db.prepare('SELECT draft_json, published_json, version, status, updated_at FROM ec_configs WHERE id = ?').get(id);
    if (row) {
      const source = options.includeDraft
        ? (safeJsonParse(row.draft_json, null) || safeJsonParse(row.published_json, null))
        : (safeJsonParse(row.published_json, null) || (options.allowUnpublished ? safeJsonParse(row.draft_json, null) : null));
      if (source) {
        return normalizeConfig({ ...source, id, version: row.version, status: row.status, updatedAt: row.updated_at }, id);
      }
    }
    return loadConfig(id);
  }

  async getConfigRecord(rawId) {
    await this.ensureReady();
    const id = sanitizeConfigId(rawId);
    const row = this.db.prepare('SELECT id, is_demo, draft_json, published_json, version, status, updated_at, published_at FROM ec_configs WHERE id = ?').get(id);
    if (row) {
      const versions = this.db.prepare(
        'SELECT version, note, published_at AS publishedAt FROM ec_config_versions WHERE config_id = ? ORDER BY version DESC LIMIT 25'
      ).all(id);
      return {
        id: row.id,
        isDemo: Boolean(row.is_demo),
        draft: row.draft_json ? normalizeConfig(safeJsonParse(row.draft_json, {}), id) : null,
        published: row.published_json ? normalizeConfig(safeJsonParse(row.published_json, {}), id) : null,
        version: row.version,
        status: row.status,
        updatedAt: row.updated_at,
        publishedAt: row.published_at,
        versions
      };
    }
    const seed = loadConfig(id);
    return {
      id: seed.id,
      isDemo: Boolean(seed.isDemo),
      draft: seed,
      published: seed,
      version: 1,
      status: 'published',
      updatedAt: seed.updatedAt || new Date().toISOString(),
      publishedAt: seed.updatedAt || null,
      versions: []
    };
  }

  async saveDraftConfig(rawId, configData) {
    await this.ensureReady();
    if (!isValidConfigId(rawId)) throw new Error('Invalid configId. Use 2–48 lowercase letters, numbers, hyphens, or underscores.');
    const id = sanitizeConfigId(rawId);
    const normalized = normalizeConfig({ ...configData, id, status: 'draft', updatedAt: new Date().toISOString() }, id);
    const nowIso = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO ec_configs (id, is_demo, draft_json, status, updated_at)
      VALUES (?, ?, ?, 'draft', ?)
      ON CONFLICT(id) DO UPDATE SET
        draft_json = excluded.draft_json,
        updated_at = excluded.updated_at
    `).run(id, normalized.isDemo ? 1 : 0, JSON.stringify(normalized), nowIso);

    return normalized;
  }

  async publishWidgetConfig(rawId, configData = null, note = '') {
    await this.ensureReady();
    const id = sanitizeConfigId(rawId);
    const nowIso = new Date().toISOString();

    return this._withTx(() => {
      const cur = this.db.prepare('SELECT draft_json, published_json, version FROM ec_configs WHERE id = ?').get(id);
      const nextVersion = cur ? (Number(cur.version) || 0) + 1 : 1;
      const base = configData
        || (cur?.draft_json ? safeJsonParse(cur.draft_json, null) : null)
        || (cur?.published_json ? safeJsonParse(cur.published_json, null) : null)
        || loadConfig(id);
      const normalized = normalizeConfig({ ...base, id, version: nextVersion, status: 'published', updatedAt: nowIso }, id);

      this.db.prepare(`
        INSERT INTO ec_configs (id, is_demo, draft_json, published_json, version, status, updated_at, published_at)
        VALUES (?, ?, ?, ?, ?, 'published', ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          draft_json = excluded.draft_json,
          published_json = excluded.published_json,
          version = excluded.version,
          status = 'published',
          updated_at = excluded.updated_at,
          published_at = excluded.published_at
      `).run(id, normalized.isDemo ? 1 : 0, JSON.stringify(normalized), JSON.stringify(normalized), nextVersion, nowIso, nowIso);

      this.db.prepare(`
        INSERT OR REPLACE INTO ec_config_versions (config_id, version, config_json, note, published_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, nextVersion, JSON.stringify(normalized), String(note || '').slice(0, 200), nowIso);

      return normalized;
    });
  }

  async rollbackWidgetConfig(rawId, targetVersion) {
    await this.ensureReady();
    const id = sanitizeConfigId(rawId);
    const ver = Number(targetVersion);
    if (!Number.isInteger(ver) || ver < 1) throw new Error('Invalid version number.');

    const row = this.db.prepare('SELECT config_json FROM ec_config_versions WHERE config_id = ? AND version = ?').get(id, ver);
    if (!row) throw new Error(`Version ${ver} not found for "${id}".`);
    return this.publishWidgetConfig(id, safeJsonParse(row.config_json, {}), `Rolled back to v${ver}`);
  }

  async saveWidgetConfig(rawId, configData) {
    return this.publishWidgetConfig(rawId, configData, 'Saved via API');
  }

  async deleteWidgetConfig(rawId) {
    await this.ensureReady();
    const id = sanitizeConfigId(rawId);
    if (id === 'default') throw new Error('The default configuration cannot be deleted.');
    const info = this.db.prepare('DELETE FROM ec_configs WHERE id = ?').run(id);
    return info.changes > 0;
  }

  // -------------------------------------------------------------------
  // Leads
  // -------------------------------------------------------------------

  async findDuplicateLead(configId, email, windowMs = 10 * 60 * 1000) {
    await this.ensureReady();
    const cid = sanitizeConfigId(configId);
    const cutoff = new Date(Date.now() - windowMs).toISOString();
    const row = this.db.prepare(`
      SELECT id, created_at AS createdAt
      FROM ec_leads
      WHERE config_id = ? AND LOWER(email) = LOWER(?) AND created_at >= ?
      ORDER BY created_at DESC LIMIT 1
    `).get(cid, String(email || '').trim(), cutoff);
    return row || null;
  }

  async saveLead(lead) {
    await this.ensureReady();
    const nowIso = lead.createdAt || new Date().toISOString();
    const record = {
      id: lead.id || 'lead_' + crypto.randomBytes(8).toString('hex'),
      configId: sanitizeConfigId(lead.configId || 'default'),
      name: String(lead.name || 'Website Visitor').slice(0, 120),
      email: String(lead.email || '').trim().slice(0, 200),
      phone: String(lead.phone || '').slice(0, 40),
      message: String(lead.message || '').slice(0, 2000),
      preferredContact: String(lead.preferredContact || '').slice(0, 40),
      status: ['new', 'contacted', 'qualified', 'resolved', 'closed'].includes(lead.status) ? lead.status : 'new',
      notes: String(lead.notes || '').slice(0, 2000),
      sessionId: String(lead.sessionId || '').slice(0, 128),
      pageUrl: String(lead.pageUrl || '').slice(0, 300),
      consentGiven: lead.consentGiven === true,
      notificationStatus: String(lead.notificationStatus || 'pending').slice(0, 32),
      createdAt: nowIso,
      updatedAt: nowIso
    };

    this.db.prepare(`
      INSERT OR REPLACE INTO ec_leads (
        id, config_id, name, email, phone, message, preferred_contact, status, notes,
        session_id, page_url, consent_given, notification_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id, record.configId, record.name, record.email, record.phone, record.message,
      record.preferredContact, record.status, record.notes, record.sessionId, record.pageUrl,
      record.consentGiven ? 1 : 0, record.notificationStatus, record.createdAt, record.updatedAt
    );

    return record;
  }

  _mapLeadRow(r) {
    return {
      id: r.id,
      configId: r.config_id,
      name: r.name,
      email: r.email,
      phone: r.phone,
      message: r.message,
      preferredContact: r.preferred_contact,
      status: r.status,
      notes: r.notes,
      sessionId: r.session_id,
      pageUrl: r.page_url,
      consentGiven: Boolean(r.consent_given),
      notificationStatus: r.notification_status,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  }

  async updateLead(leadId, patch = {}) {
    await this.ensureReady();
    const existing = this.db.prepare('SELECT * FROM ec_leads WHERE id = ?').get(String(leadId));
    if (!existing) return null;
    const validStatus = ['new', 'contacted', 'qualified', 'resolved', 'closed'];
    const status = validStatus.includes(patch.status) ? patch.status : existing.status;
    const notes = patch.notes !== undefined ? String(patch.notes).slice(0, 2000) : existing.notes;
    const notif = patch.notificationStatus !== undefined ? String(patch.notificationStatus).slice(0, 32) : existing.notification_status;
    const nowIso = new Date().toISOString();

    this.db.prepare('UPDATE ec_leads SET status = ?, notes = ?, notification_status = ?, updated_at = ? WHERE id = ?')
      .run(status, notes, notif, nowIso, String(leadId));
    return this._mapLeadRow(this.db.prepare('SELECT * FROM ec_leads WHERE id = ?').get(String(leadId)));
  }

  async listLeads(filters = {}) {
    await this.ensureReady();
    const where = [];
    const vals = [];
    if (filters.configId) {
      where.push('config_id = ?');
      vals.push(sanitizeConfigId(filters.configId));
    }
    if (Array.isArray(filters.allowedConfigIds)) {
      if (!filters.allowedConfigIds.length) return [];
      where.push(`config_id IN (${filters.allowedConfigIds.map(() => '?').join(',')})`);
      vals.push(...filters.allowedConfigIds);
    }
    if (filters.status) {
      where.push('status = ?');
      vals.push(String(filters.status));
    }
    if (filters.q) {
      const q = `%${String(filters.q).trim().toLowerCase()}%`;
      where.push('(LOWER(name) LIKE ? OR LOWER(email) LIKE ? OR LOWER(message) LIKE ?)');
      vals.push(q, q, q);
    }
    const sql = `SELECT * FROM ec_leads ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT 500`;
    return this.db.prepare(sql).all(...vals).map(r => this._mapLeadRow(r));
  }

  async deleteLead(leadId, allowedConfigIds = null) {
    await this.ensureReady();
    if (Array.isArray(allowedConfigIds)) {
      if (!allowedConfigIds.length) return false;
      const placeholders = allowedConfigIds.map(() => '?').join(',');
      return this.db.prepare(`DELETE FROM ec_leads WHERE id = ? AND config_id IN (${placeholders})`)
        .run(String(leadId), ...allowedConfigIds).changes > 0;
    }
    return this.db.prepare('DELETE FROM ec_leads WHERE id = ?').run(String(leadId)).changes > 0;
  }

  // -------------------------------------------------------------------
  // Conversations
  // -------------------------------------------------------------------

  async pruneExpiredConversations(retentionDays = 30) {
    await this.ensureReady();
    const days = Math.min(365, Math.max(1, Number(retentionDays) || 30));
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    return this.db.prepare('DELETE FROM ec_conversations WHERE updated_at < ?').run(cutoff).changes;
  }

  async saveConversation(session, options = {}) {
    await this.ensureReady();
    if (options.retentionDays && options.skipRetentionPrune !== true) {
      await this.pruneExpiredConversations(options.retentionDays);
    }
    const msgs = (Array.isArray(session.messages) ? session.messages : [])
      .slice(-60)
      .filter(m => m && (m.role === 'user' || m.role === 'assistant'))
      .map(m => {
        const sensitive = Boolean(
          m.isSensitive ||
          m.cloudEligible === false ||
          (m.classification && m.classification !== 'PUBLIC')
        );
        return {
          role: m.role,
          content: sensitive ? '[sensitive message omitted]' : redactPii(m.content),
          timestamp: m.timestamp || new Date().toISOString(),
          classification: m.classification || (sensitive ? 'CUSTOMER_PRIVATE' : 'PUBLIC'),
          isSensitive: sensitive
        };
      });
    const nowIso = session.lastActivity || new Date().toISOString();
    const createdAt = session.createdAt || nowIso;
    const configId = sanitizeConfigId(session.configId || 'default');
    const sessionId = String(session.id || session.sessionId);

    this.db.prepare(`
      INSERT INTO ec_conversations (session_id, config_id, messages_json, resolved, message_count, created_at, updated_at)
      VALUES (?, ?, ?, 0, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        messages_json = excluded.messages_json,
        message_count = excluded.message_count,
        updated_at = excluded.updated_at
    `).run(sessionId, configId, JSON.stringify(msgs), msgs.length, createdAt, nowIso);
  }

  async listConversations(filters = {}) {
    await this.ensureReady();
    const where = [];
    const vals = [];
    if (filters.configId) {
      where.push('config_id = ?');
      vals.push(sanitizeConfigId(filters.configId));
    }
    if (Array.isArray(filters.allowedConfigIds)) {
      if (!filters.allowedConfigIds.length) return [];
      where.push(`config_id IN (${filters.allowedConfigIds.map(() => '?').join(',')})`);
      vals.push(...filters.allowedConfigIds);
    }
    const sql = `SELECT session_id, config_id, messages_json, resolved, message_count, created_at, updated_at FROM ec_conversations ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC LIMIT 200`;
    let rows = this.db.prepare(sql).all(...vals).map(r => ({
      sessionId: r.session_id,
      configId: r.config_id,
      messages: safeJsonParse(r.messages_json, []),
      resolved: Boolean(r.resolved),
      messageCount: r.message_count,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
    if (filters.q) {
      const q = String(filters.q).trim().toLowerCase();
      rows = rows.filter(c => c.messages.some(m => String(m.content || '').toLowerCase().includes(q)));
    }
    return rows;
  }

  async setConversationResolved(sessionId, resolved, allowedConfigIds = null) {
    await this.ensureReady();
    const nowIso = new Date().toISOString();
    let info;
    if (Array.isArray(allowedConfigIds)) {
      if (!allowedConfigIds.length) return null;
      const placeholders = allowedConfigIds.map(() => '?').join(',');
      info = this.db.prepare(`UPDATE ec_conversations SET resolved = ?, updated_at = ? WHERE session_id = ? AND config_id IN (${placeholders})`)
        .run(resolved ? 1 : 0, nowIso, String(sessionId), ...allowedConfigIds);
    } else {
      info = this.db.prepare('UPDATE ec_conversations SET resolved = ?, updated_at = ? WHERE session_id = ?')
        .run(resolved ? 1 : 0, nowIso, String(sessionId));
    }
    if (!info.changes) return null;
    return { sessionId: String(sessionId), resolved: Boolean(resolved) };
  }

  async deleteConversation(sessionId, allowedConfigIds = null) {
    await this.ensureReady();
    if (Array.isArray(allowedConfigIds)) {
      if (!allowedConfigIds.length) return false;
      const placeholders = allowedConfigIds.map(() => '?').join(',');
      return this.db.prepare(`DELETE FROM ec_conversations WHERE session_id = ? AND config_id IN (${placeholders})`)
        .run(String(sessionId), ...allowedConfigIds).changes > 0;
    }
    return this.db.prepare('DELETE FROM ec_conversations WHERE session_id = ?').run(String(sessionId)).changes > 0;
  }

  // -------------------------------------------------------------------
  // Unanswered Questions
  // -------------------------------------------------------------------

  async recordUnanswered(configId, rawQuestion) {
    await this.ensureReady();
    const cid = sanitizeConfigId(configId);
    const cleanedSample = redactPii(rawQuestion);
    const topicKey = normalizeTopicKey(rawQuestion);
    if (!topicKey || topicKey.length < 3) return null;
    const nowIso = new Date().toISOString();
    const id = 'uq_' + crypto.randomBytes(6).toString('hex');

    this.db.prepare(`
      INSERT INTO ec_unanswered (id, config_id, topic_key, sample_question, count, status, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, 1, 'open', ?, ?)
      ON CONFLICT(config_id, topic_key) DO UPDATE SET
        count = count + 1,
        last_seen_at = excluded.last_seen_at,
        status = 'open'
    `).run(id, cid, topicKey, cleanedSample, nowIso, nowIso);

    return this.db.prepare(`
      SELECT id, config_id AS configId, topic_key AS topicKey, sample_question AS sampleQuestion,
             count, status, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt
      FROM ec_unanswered WHERE config_id = ? AND topic_key = ?
    `).get(cid, topicKey);
  }

  async listUnanswered(filters = {}) {
    await this.ensureReady();
    const where = [];
    const vals = [];
    if (filters.configId) {
      where.push('config_id = ?');
      vals.push(sanitizeConfigId(filters.configId));
    }
    if (Array.isArray(filters.allowedConfigIds)) {
      if (!filters.allowedConfigIds.length) return [];
      where.push(`config_id IN (${filters.allowedConfigIds.map(() => '?').join(',')})`);
      vals.push(...filters.allowedConfigIds);
    }
    if (filters.status) {
      where.push('status = ?');
      vals.push(String(filters.status));
    }
    const sql = `SELECT id, config_id AS configId, topic_key AS topicKey, sample_question AS sampleQuestion, count, status, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt FROM ec_unanswered ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY count DESC, last_seen_at DESC LIMIT 200`;
    return this.db.prepare(sql).all(...vals);
  }

  async getUnansweredById(id) {
    await this.ensureReady();
    return this.db.prepare(`
      SELECT id, config_id AS configId, topic_key AS topicKey, sample_question AS sampleQuestion,
             count, status, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt
      FROM ec_unanswered WHERE id = ?
    `).get(String(id)) || null;
  }

  async markUnansweredStatus(id, status) {
    await this.ensureReady();
    if (!['open', 'answered', 'dismissed'].includes(status)) return false;
    return this.db.prepare('UPDATE ec_unanswered SET status = ? WHERE id = ?').run(status, String(id)).changes > 0;
  }

  async deleteUnanswered(id) {
    await this.ensureReady();
    return this.db.prepare('DELETE FROM ec_unanswered WHERE id = ?').run(String(id)).changes > 0;
  }

  // -------------------------------------------------------------------
  // Feedback & Analytics
  // -------------------------------------------------------------------

  async saveFeedback(entry) {
    await this.ensureReady();
    const record = {
      id: entry.id || 'fb_' + crypto.randomBytes(6).toString('hex'),
      configId: sanitizeConfigId(entry.configId || 'default'),
      sessionId: String(entry.sessionId || '').slice(0, 128),
      messageId: String(entry.messageId || '').slice(0, 64),
      rating: entry.rating === 'down' ? 'down' : 'up',
      comment: String(entry.comment || '').slice(0, 500),
      createdAt: entry.createdAt || new Date().toISOString()
    };
    this.db.prepare(`
      INSERT OR REPLACE INTO ec_feedback (id, config_id, session_id, message_id, rating, comment, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(record.id, record.configId, record.sessionId, record.messageId, record.rating, record.comment, record.createdAt);
    return record;
  }

  async listFeedback(filters = {}) {
    await this.ensureReady();
    const where = [];
    const vals = [];
    if (filters.configId) {
      where.push('config_id = ?');
      vals.push(sanitizeConfigId(filters.configId));
    }
    if (Array.isArray(filters.allowedConfigIds)) {
      if (!filters.allowedConfigIds.length) return [];
      where.push(`config_id IN (${filters.allowedConfigIds.map(() => '?').join(',')})`);
      vals.push(...filters.allowedConfigIds.map(id => sanitizeConfigId(id)));
    }
    const sql = `SELECT id, config_id AS configId, session_id AS sessionId, message_id AS messageId, rating, comment, created_at AS createdAt FROM ec_feedback ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT 500`;
    return this.db.prepare(sql).all(...vals);
  }

  async recordEvent(configId, eventType, sessionId = '', meta = {}) {
    await this.ensureReady();
    const eventUid = 'ev_' + crypto.randomUUID();
    this.db.prepare('INSERT INTO ec_analytics_events (event_uid, config_id, event_type, session_id, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(eventUid, sanitizeConfigId(configId), String(eventType), String(sessionId || '').slice(0, 128), JSON.stringify(meta || {}), new Date().toISOString());
    return { eventUid };
  }

  async getOverviewMetrics({ configId = null, allowedConfigIds = null, days = 30 } = {}) {
    await this.ensureReady();
    const cutoff = new Date(Date.now() - Math.max(1, Number(days) || 30) * 86400000).toISOString();
    const cid = configId ? sanitizeConfigId(configId) : null;
    const allowedSet = Array.isArray(allowedConfigIds) ? new Set(allowedConfigIds) : null;

    const filterScope = item => {
      if (cid && item.configId !== cid) return false;
      if (allowedSet && !allowedSet.has(item.configId)) return false;
      return true;
    };

    const events = this.db.prepare(
      'SELECT config_id AS configId, event_type AS eventType, session_id AS sessionId, created_at AS createdAt FROM ec_analytics_events WHERE created_at >= ? ORDER BY created_at DESC LIMIT 5000'
    ).all(cutoff).filter(filterScope);

    const leads = (await this.listLeads({ configId: cid, allowedConfigIds })).filter(l => l.createdAt >= cutoff);
    const unanswered = await this.listUnanswered({ configId: cid, allowedConfigIds, status: 'open' });
    const feedback = (await this.listFeedback({ configId: cid, allowedConfigIds })).filter(f => f.createdAt >= cutoff);

    const uniqueSessions = new Set(events.map(e => e.sessionId).filter(Boolean));
    return {
      periodDays: Math.max(1, Number(days) || 30),
      totalConversations: uniqueSessions.size,
      uniqueSessions: uniqueSessions.size,
      messagesReceived: events.filter(e => e.eventType === 'message').length,
      leadsCaptured: leads.length,
      unansweredCount: unanswered.reduce((sum, u) => sum + (Number(u.count) || 1), 0),
      unansweredTopics: unanswered.length,
      handoffRequests: events.filter(e => e.eventType === 'handoff').length,
      aiReplies: events.filter(e => e.eventType === 'ai_reply').length,
      fallbackReplies: events.filter(e => e.eventType === 'fallback_reply').length,
      feedbackUp: feedback.filter(f => f.rating === 'up').length,
      feedbackDown: feedback.filter(f => f.rating === 'down').length,
      recentLeads: leads.slice(0, 5),
      topUnanswered: unanswered.slice(0, 5),
      storageMode: this.mode
    };
  }

  // -------------------------------------------------------------------
  // Connectors & Business Profiles
  // -------------------------------------------------------------------

  async listConnectorDefs() {
    await this.ensureReady();
    const rows = this.db.prepare('SELECT definition_json FROM ec_connectors ORDER BY priority DESC, updated_at DESC').all();
    return rows.map(r => safeJsonParse(r.definition_json, null)).filter(Boolean);
  }

  async saveConnectorDef(def) {
    await this.ensureReady();
    const nowIso = def.updatedAt || new Date().toISOString();
    this.db.prepare(`
      INSERT INTO ec_connectors (id, config_id, source_key, version, priority, definition_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        config_id = excluded.config_id,
        source_key = excluded.source_key,
        version = excluded.version,
        priority = excluded.priority,
        definition_json = excluded.definition_json,
        updated_at = excluded.updated_at
    `).run(
      String(def.id),
      sanitizeConfigId(def.configId || 'default'),
      String(def.sourceKey || ''),
      Number(def.version) || 1,
      Number(def.priority) || 0,
      JSON.stringify(def),
      nowIso
    );
    return def;
  }

  async deleteConnectorDef(id) {
    await this.ensureReady();
    return this.db.prepare('DELETE FROM ec_connectors WHERE id = ?').run(String(id)).changes > 0;
  }

  async getBusinessProfile(configId) {
    await this.ensureReady();
    const safe = sanitizeConfigId(configId);
    const row = this.db.prepare('SELECT profile_json FROM ec_business_profiles WHERE config_id = ?').get(safe);
    return row ? safeJsonParse(row.profile_json, null) : null;
  }

  async saveBusinessProfile(configId, profile) {
    await this.ensureReady();
    const safe = sanitizeConfigId(configId);
    const nowIso = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO ec_business_profiles (config_id, version, profile_json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(config_id) DO UPDATE SET
        version = excluded.version,
        profile_json = excluded.profile_json,
        updated_at = excluded.updated_at
    `).run(safe, Number(profile.version) || 1, JSON.stringify(profile), nowIso);
    return profile;
  }

  async deleteBusinessProfile(configId) {
    await this.ensureReady();
    const safe = sanitizeConfigId(configId);
    return this.db.prepare('DELETE FROM ec_business_profiles WHERE config_id = ?').run(safe).changes > 0;
  }

  // -------------------------------------------------------------------
  // Transparency, Backup, Export & Complete Business Deletion
  // -------------------------------------------------------------------

  async backup(destPath) {
    await this.ensureReady();
    const target = destPath
      ? path.resolve(destPath)
      : path.join(path.dirname(this.dbPath), `chatbot-backup-${Date.now()}.sqlite`);
    const dir = path.dirname(target);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    await this.sqliteMod.backup(this.db, target);

    // Verify backup integrity independently
    const checkDb = new this.sqliteMod.DatabaseSync(target, { readOnly: true });
    let integrity = 'unknown';
    try {
      integrity = checkDb.prepare('PRAGMA integrity_check').get()?.integrity_check || 'unknown';
    } finally {
      checkDb.close();
    }
    if (integrity !== 'ok') {
      throw new Error(`Backup integrity check failed: ${integrity}`);
    }
    const stat = fs.statSync(target);
    this.lastBackupAt = new Date().toISOString();
    return { ok: true, backupPath: target, sizeBytes: stat.size, integrity, createdAt: this.lastBackupAt };
  }

  async getStorageSummary() {
    await this.ensureReady();
    const count = table => Number(this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n || 0);
    const sizeBytes = fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0;
    const journalMode = this.db.prepare('PRAGMA journal_mode').get()?.journal_mode || 'unknown';
    const migrationVersion = Number(this.db.prepare('SELECT MAX(version) AS v FROM ec_schema_migrations').get()?.v || 0);
    return {
      mode: this.mode,
      connected: true,
      dbPath: this.dbPath,
      sizeBytes,
      journalMode,
      migrationVersion,
      persistentConfirmed: this.persistentConfirmed,
      lastBackupAt: this.lastBackupAt,
      counts: {
        configs: count('ec_configs'),
        configVersions: count('ec_config_versions'),
        connectors: count('ec_connectors'),
        businessProfiles: count('ec_business_profiles'),
        leads: count('ec_leads'),
        conversations: count('ec_conversations'),
        unanswered: count('ec_unanswered'),
        feedback: count('ec_feedback'),
        analyticsEvents: count('ec_analytics_events')
      },
      capabilities: this.getCapabilities()
    };
  }

  async exportAll({ allowedConfigIds = null } = {}) {
    await this.ensureReady();
    const allow = Array.isArray(allowedConfigIds) ? new Set(allowedConfigIds) : null;
    const byScope = row => !allow || allow.has(row.configId || row.id);

    // Complete un-truncated queries (NEVER reuse dashboard-limited list methods!)
    const cfgRows = this.db.prepare('SELECT id, is_demo, draft_json, published_json, version, status, updated_at, published_at FROM ec_configs ORDER BY id ASC').all();
    const verRows = this.db.prepare('SELECT config_id, version, config_json, note, published_at FROM ec_config_versions ORDER BY config_id ASC, version ASC').all();
    const verByCfg = new Map();
    for (const v of verRows) {
      if (allow && !allow.has(v.config_id)) continue;
      if (!verByCfg.has(v.config_id)) verByCfg.set(v.config_id, []);
      verByCfg.get(v.config_id).push({
        version: Number(v.version),
        config: safeJsonParse(v.config_json, {}),
        note: v.note || '',
        publishedAt: v.published_at || null
      });
    }
    const configs = cfgRows
      .filter(r => !allow || allow.has(r.id))
      .map(r => ({
        id: r.id,
        isDemo: Boolean(r.is_demo),
        draft: r.draft_json ? safeJsonParse(r.draft_json, null) : null,
        published: r.published_json ? safeJsonParse(r.published_json, null) : null,
        version: Number(r.version) || 1,
        status: r.status,
        updatedAt: r.updated_at,
        publishedAt: r.published_at,
        versions: verByCfg.get(r.id) || []
      }));

    const leads = this.db.prepare('SELECT * FROM ec_leads ORDER BY created_at DESC').all()
      .map(r => this._mapLeadRow(r)).filter(byScope);
    const conversations = this.db.prepare('SELECT session_id, config_id, messages_json, resolved, message_count, created_at, updated_at FROM ec_conversations ORDER BY updated_at DESC').all()
      .map(r => ({
        sessionId: r.session_id,
        configId: r.config_id,
        messages: safeJsonParse(r.messages_json, []),
        resolved: Boolean(r.resolved),
        messageCount: r.message_count,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      })).filter(byScope);
    const unanswered = this.db.prepare('SELECT id, config_id AS configId, topic_key AS topicKey, sample_question AS sampleQuestion, count, status, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt FROM ec_unanswered ORDER BY count DESC, last_seen_at DESC').all()
      .filter(byScope);
    const feedback = this.db.prepare('SELECT id, config_id AS configId, session_id AS sessionId, message_id AS messageId, rating, comment, created_at AS createdAt FROM ec_feedback ORDER BY created_at DESC').all()
      .filter(byScope);
    const analyticsEvents = this.db.prepare('SELECT id, event_uid AS eventUid, config_id AS configId, event_type AS eventType, session_id AS sessionId, meta_json AS metaJson, created_at AS createdAt FROM ec_analytics_events ORDER BY id ASC').all()
      .map(r => ({ id: r.id, eventUid: r.eventUid || null, configId: r.configId, eventType: r.eventType, sessionId: r.sessionId, meta: safeJsonParse(r.metaJson, {}), createdAt: r.createdAt }))
      .filter(byScope);
    const connectors = (await this.listConnectorDefs()).filter(byScope);
    const businessProfiles = this.db.prepare('SELECT config_id AS configId, version, profile_json AS profileJson, updated_at AS updatedAt FROM ec_business_profiles ORDER BY config_id ASC').all()
      .map(r => ({ configId: r.configId, version: Number(r.version) || 1, profile: safeJsonParse(r.profileJson, null), updatedAt: r.updatedAt }))
      .filter(byScope);

    const counts = {
      configs: configs.length,
      configVersions: configs.reduce((sum, c) => sum + c.versions.length, 0),
      connectors: connectors.length,
      businessProfiles: businessProfiles.length,
      leads: leads.length,
      conversations: conversations.length,
      unanswered: unanswered.length,
      feedback: feedback.length,
      analyticsEvents: analyticsEvents.length
    };
    const payload = { configs, connectors, businessProfiles, leads, conversations, unanswered, feedback, analyticsEvents };
    const sha256 = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const exportedAt = new Date().toISOString();

    return {
      manifest: {
        format: 'embeddable-chatbot-export',
        schemaVersion: 1,
        exportedAt,
        storageMode: this.mode,
        counts,
        sha256
      },
      exportedAt,
      storageMode: this.mode,
      counts,
      ...payload
    };
  }

  /**
   * Idempotent exact-record import helpers (used by verified migration & backup restore).
   * Preserves drafts separately from published configs, full version history, exact
   * unanswered counts/timestamps, and deduplicated analytics events.
   */
  async importConfigRecord(rawId, rec = {}) {
    await this.ensureReady();
    const id = sanitizeConfigId(rawId);
    const nowIso = new Date().toISOString();
    const draft = rec.draft ? normalizeConfig({ ...rec.draft, id }, id) : null;
    const published = rec.published ? normalizeConfig({ ...rec.published, id }, id) : null;
    const versions = Array.isArray(rec.versions) ? rec.versions : [];
    const maxVer = Math.max(
      Number(rec.version) || 1,
      ...versions.map(v => Number(v.version) || 0),
      published ? (Number(published.version) || 1) : 1
    );
    const status = published ? 'published' : 'draft';
    const isDemo = Boolean(rec.isDemo || published?.isDemo || draft?.isDemo);

    const apply = () => {
      this.db.prepare(`
        INSERT INTO ec_configs (id, is_demo, draft_json, published_json, version, status, updated_at, published_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          is_demo = excluded.is_demo,
          draft_json = excluded.draft_json,
          published_json = excluded.published_json,
          version = excluded.version,
          status = excluded.status,
          updated_at = excluded.updated_at,
          published_at = excluded.published_at
      `).run(
        id,
        isDemo ? 1 : 0,
        draft ? JSON.stringify(draft) : null,
        published ? JSON.stringify(published) : null,
        maxVer,
        status,
        rec.updatedAt || nowIso,
        rec.publishedAt || (published ? (rec.updatedAt || nowIso) : null)
      );

      if (Array.isArray(rec.versions)) {
        const keepVers = new Set(versions.map(v => Number(v.version)).filter(n => Number.isInteger(n) && n >= 1));
        if (keepVers.size === 0) {
          this.db.prepare('DELETE FROM ec_config_versions WHERE config_id = ?').run(id);
        } else {
          const placeholders = [...keepVers].map(() => '?').join(',');
          this.db.prepare(`DELETE FROM ec_config_versions WHERE config_id = ? AND version NOT IN (${placeholders})`).run(id, ...keepVers);
        }
      }
      for (const v of versions) {
        const vNum = Number(v.version);
        if (!Number.isInteger(vNum) || vNum < 1) continue;
        const vCfg = v.config ? normalizeConfig({ ...v.config, id, version: vNum }, id) : (published || draft);
        if (!vCfg) continue;
        this.db.prepare(`
          INSERT OR REPLACE INTO ec_config_versions (config_id, version, config_json, note, published_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(id, vNum, JSON.stringify(vCfg), String(v.note || '').slice(0, 200), v.publishedAt || nowIso);
      }
      if (published && !Array.isArray(rec.versions)) {
        this.db.prepare(`
          INSERT OR IGNORE INTO ec_config_versions (config_id, version, config_json, note, published_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(id, Number(published.version) || maxVer, JSON.stringify(published), 'Migrated published version', rec.publishedAt || rec.updatedAt || nowIso);
      }
    };
    if (this._inTx) apply();
    else this._withTx(apply);
  }

  async importUnansweredRecord(item = {}) {
    await this.ensureReady();
    const cid = sanitizeConfigId(item.configId || 'default');
    const topicKey = String(item.topicKey || normalizeTopicKey(item.sampleQuestion || '')).trim();
    if (!topicKey) return null;
    const id = item.id || ('uq_' + crypto.randomBytes(6).toString('hex'));
    const count = Math.max(1, Number(item.count) || 1);
    const status = ['open', 'answered', 'dismissed'].includes(item.status) ? item.status : 'open';
    const firstSeen = item.firstSeenAt || item.lastSeenAt || new Date().toISOString();
    const lastSeen = item.lastSeenAt || firstSeen;
    this.db.prepare(`
      INSERT INTO ec_unanswered (id, config_id, topic_key, sample_question, count, status, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(config_id, topic_key) DO UPDATE SET
        sample_question = excluded.sample_question,
        count = MAX(ec_unanswered.count, excluded.count),
        status = excluded.status,
        first_seen_at = MIN(ec_unanswered.first_seen_at, excluded.first_seen_at),
        last_seen_at = MAX(ec_unanswered.last_seen_at, excluded.last_seen_at)
    `).run(id, cid, topicKey, redactPii(item.sampleQuestion || topicKey), count, status, firstSeen, lastSeen);
    return { id, configId: cid, topicKey, count, status };
  }

  async importAnalyticsEvent(ev = {}, sourceKey = null) {
    await this.ensureReady();
    const cid = sanitizeConfigId(ev.configId || 'default');
    const dedupeKey = (typeof sourceKey === 'string' && sourceKey.trim())
      ? sourceKey.trim()
      : assignAnalyticsEventKeys([ev])[0].eventUid;
    const existingRow = this.db.prepare('SELECT 1 FROM ec_analytics_events WHERE event_uid = ?').get(dedupeKey);
    if (existingRow) return false;
    const existingMig = this.db.prepare('SELECT 1 FROM ec_migrated_events WHERE event_key = ?').get(dedupeKey);
    if (existingMig) return false;
    const apply = () => {
      this.db.prepare('INSERT INTO ec_migrated_events (event_key, config_id, migrated_at) VALUES (?, ?, ?)').run(dedupeKey, cid, new Date().toISOString());
      this.db.prepare('INSERT INTO ec_analytics_events (event_uid, config_id, event_type, session_id, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(dedupeKey, cid, String(ev.eventType || 'event'), String(ev.sessionId || '').slice(0, 128), JSON.stringify(ev.meta || {}), ev.createdAt || new Date().toISOString());
    };
    if (this._inTx) apply();
    else this._withTx(apply);
    return true;
  }

  validateExportSnapshot(snapshot) {
    const errors = [];
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      return { ok: false, errors: ['Backup snapshot must be a JSON object.'] };
    }
    const REQUIRED_SECTIONS = ['configs', 'connectors', 'businessProfiles', 'leads', 'conversations', 'unanswered', 'feedback', 'analyticsEvents'];
    const m = snapshot.manifest;
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      errors.push('Missing required backup manifest.');
    } else {
      if (m.format !== 'embeddable-chatbot-export') {
        errors.push(`Invalid manifest format "${m.format}".`);
      }
      if (m.schemaVersion !== 1) {
        errors.push(`Unsupported manifest schemaVersion "${m.schemaVersion}".`);
      }
      if (typeof m.exportedAt !== 'string' || !m.exportedAt.trim() || Number.isNaN(Date.parse(m.exportedAt))) {
        errors.push('Missing or invalid required manifest "exportedAt" timestamp.');
      }
      if (typeof m.storageMode !== 'string' || !m.storageMode.trim()) {
        errors.push('Missing required manifest "storageMode".');
      }
      if (typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(m.sha256)) {
        errors.push('Missing or invalid required manifest "sha256" checksum.');
      }
      if (!m.counts || typeof m.counts !== 'object' || Array.isArray(m.counts)) {
        errors.push('Missing required manifest "counts" object.');
      } else {
        for (const sec of [...REQUIRED_SECTIONS, 'configVersions']) {
          if (!Number.isInteger(m.counts[sec]) || m.counts[sec] < 0) {
            errors.push(`Missing or invalid required manifest count for "${sec}".`);
          }
        }
      }
    }
    for (const sec of REQUIRED_SECTIONS) {
      if (!Array.isArray(snapshot[sec])) {
        errors.push(`Missing or invalid required section "${sec}" (expected array).`);
      }
    }
    if (errors.length === 0) {
      const payload = {};
      for (const sec of REQUIRED_SECTIONS) payload[sec] = snapshot[sec];
      const computed = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      if (computed !== m.sha256.toLowerCase()) {
        errors.push('Backup checksum mismatch (sha256 integrity verification failed).');
      }
      for (const sec of REQUIRED_SECTIONS) {
        if (m.counts[sec] !== snapshot[sec].length) {
          errors.push(`Manifest count mismatch for "${sec}": expected ${m.counts[sec]}, got ${snapshot[sec].length}.`);
        }
      }
      const actualVersions = snapshot.configs.reduce((sum, c) => sum + (Array.isArray(c?.versions) ? c.versions.length : 0), 0);
      if (m.counts.configVersions !== actualVersions) {
        errors.push(`Manifest count mismatch for "configVersions": expected ${m.counts.configVersions}, got ${actualVersions}.`);
      }
      // Validate identifier uniqueness across every section inside the snapshot
      const checkUnique = (items, keyFn, label) => {
        const seen = new Set();
        for (const item of items) {
          const k = keyFn(item);
          if (!k) continue;
          if (seen.has(k)) errors.push(`Duplicate ${label} identifier "${k}" in backup snapshot.`);
          else seen.add(k);
        }
      };
      checkUnique(snapshot.configs, c => c?.id ? sanitizeConfigId(c.id) : null, 'config');
      checkUnique(snapshot.connectors, c => c?.id ? String(c.id).trim() : null, 'connector');
      checkUnique(snapshot.businessProfiles, p => p?.configId ? sanitizeConfigId(p.configId) : null, 'businessProfile');
      checkUnique(snapshot.leads, l => l?.id ? String(l.id).trim() : null, 'lead');
      checkUnique(snapshot.conversations, c => (c?.sessionId || c?.id) ? String(c.sessionId || c.id).trim() : null, 'conversation');
      checkUnique(snapshot.unanswered, u => u?.topicKey ? `${sanitizeConfigId(u.configId || 'default')}::${u.topicKey}` : null, 'unanswered');
      checkUnique(snapshot.feedback, f => f?.id ? String(f.id).trim() : null, 'feedback');
      checkUnique(snapshot.analyticsEvents, e => (typeof e?.eventUid === 'string' && e.eventUid.trim()) ? e.eventUid.trim() : null, 'analyticsEvent');
    }
    return { ok: errors.length === 0, errors };
  }

  _reconcileScopedSnapshot(scoped, actualAll, targetSet, preservedSet = new Set()) {
    const mismatches = [];
    const inScope = row => targetSet.has(sanitizeConfigId(row?.configId || row?.id || 'default'));

    const dCfgs = new Map((actualAll.configs || []).filter(inScope).map(c => [c.id, c]));
    const sCfgs = new Map(scoped.configs.map(c => [sanitizeConfigId(c.id), c]));
    for (const [id, sc] of sCfgs) {
      const dc = dCfgs.get(id);
      if (!dc) { mismatches.push(`Missing config "${id}".`); continue; }
      if (!preservedSet.has(`config:${id}`)) {
        const diff = diffConfigRecords(sc, dc);
        if (!diff.equal) mismatches.push(`Config "${id}" mismatch (${diff.diffs.map(d => d.field).join(', ')}).`);
      }
    }
    if (preservedSet.size === 0 && dCfgs.size !== sCfgs.size) {
      mismatches.push(`Config count mismatch: expected ${sCfgs.size}, got ${dCfgs.size}.`);
    }

    const checkMap = (sec, label, keyFn, eqFn) => {
      const dMap = new Map((actualAll[sec] || []).filter(inScope).map(x => [keyFn(x), x]));
      const sMap = new Map(scoped[sec].map(x => [keyFn(x), x]));
      for (const [k, sItem] of sMap) {
        const dItem = dMap.get(k);
        if (!dItem) { mismatches.push(`Missing ${label} "${k}".`); continue; }
        if (!preservedSet.has(`${label}:${k}`) && !eqFn(sItem, dItem)) {
          mismatches.push(`${label} "${k}" content mismatch.`);
        }
      }
      if (preservedSet.size === 0 && dMap.size !== sMap.size) {
        mismatches.push(`${label} count mismatch: expected ${sMap.size}, got ${dMap.size}.`);
      }
    };

    checkMap('connectors', 'connector', x => String(x.id), connectorEqual);
    checkMap('businessProfiles', 'businessProfile', x => sanitizeConfigId(x.configId), (a, b) => profileEqual(a.profile, b.profile));
    checkMap('leads', 'lead', x => String(x.id), leadEqual);
    checkMap('conversations', 'conversation', x => String(x.sessionId || x.id), conversationEqual);
    checkMap('unanswered', 'unanswered', x => `${sanitizeConfigId(x.configId || 'default')}::${x.topicKey}`, unansweredEqual);
    checkMap('feedback', 'feedback', x => String(x.id), feedbackEqual);

    const destEvCount = new Map();
    for (const ev of (actualAll.analyticsEvents || []).filter(inScope)) {
      if (ev.eventUid) destEvCount.set(ev.eventUid, (destEvCount.get(ev.eventUid) || 0) + 1);
    }
    for (const ee of scoped.eventEntries) {
      const c = destEvCount.get(ee.eventUid) || 0;
      if (c !== 1) mismatches.push(`analyticsEvent "${ee.eventUid}" count mismatch: expected 1, got ${c}.`);
    }
    if (preservedSet.size === 0) {
      const totalActualEv = (actualAll.analyticsEvents || []).filter(inScope).length;
      if (totalActualEv !== scoped.eventEntries.length) {
        mismatches.push(`analyticsEvent total mismatch: expected ${scoped.eventEntries.length}, got ${totalActualEv}.`);
      }
    }

    return mismatches;
  }

  /**
   * Restores a validated export snapshot with two explicit modes:
   * - `mode: 'exact'`: Replaces ONLY the targeted business(es) with exact snapshot state
   *   (preserving unrelated businesses). Requires `confirmReplace: true` when destination
   *   already contains data for those businesses. Verifies exact normalized equality before COMMIT.
   * - `mode: 'merge'` (default): Preserves conflicting destination records by default
   *   (`conflictStrategy: 'preserve_destination'`), reports every conflict/unchanged/imported
   *   record, and prevents analytics duplication via stable `eventUid`.
   */
  async restoreFromExport(snapshot, options = {}) {
    await this.ensureReady();
    const val = this.validateExportSnapshot(snapshot);
    if (!val.ok) {
      throw new Error(`Invalid backup snapshot: ${val.errors.join(' ')}`);
    }

    const mode = options.mode || 'merge';
    if (mode !== 'exact' && mode !== 'merge') {
      throw new Error(`Invalid restore mode "${mode}". Use "exact" or "merge".`);
    }
    const conflictStrategy = options.conflictStrategy || 'preserve_destination';
    if (conflictStrategy !== 'preserve_destination' && conflictStrategy !== 'prefer_backup') {
      throw new Error(`Invalid conflictStrategy "${conflictStrategy}". Use "preserve_destination" or "prefer_backup".`);
    }
    const confirmReplace = options.confirmReplace === true;
    const dryRun = options.dryRun === true;

    const snapshotCfgIds = new Set();
    for (const c of snapshot.configs) if (c?.id) snapshotCfgIds.add(sanitizeConfigId(c.id));
    for (const sec of ['connectors', 'businessProfiles', 'leads', 'conversations', 'unanswered', 'feedback', 'analyticsEvents']) {
      for (const item of snapshot[sec]) if (item?.configId) snapshotCfgIds.add(sanitizeConfigId(item.configId));
    }
    const allCfgIds = new Set();
    if (Array.isArray(options.configIds)) {
      const missingFromSnap = [];
      for (const cid of options.configIds) {
        const safe = sanitizeConfigId(cid);
        if (!snapshotCfgIds.has(safe)) missingFromSnap.push(safe);
        else allCfgIds.add(safe);
      }
      if (missingFromSnap.length > 0) {
        const err = new Error(`INVALID_RESTORE_SCOPE: Requested configIds [${missingFromSnap.join(', ')}] do not exist in the backup snapshot (refusing to wipe unrelated businesses).`);
        err.code = 'INVALID_RESTORE_SCOPE';
        throw err;
      }
    } else {
      for (const id of snapshotCfgIds) allCfgIds.add(id);
    }
    const targetConfigIds = [...allCfgIds].sort();
    const targetSet = new Set(targetConfigIds);
    const inTarget = row => targetSet.has(sanitizeConfigId(row?.configId || row?.id || 'default'));

    const scoped = {
      configs: snapshot.configs.filter(c => targetSet.has(sanitizeConfigId(c?.id))),
      connectors: snapshot.connectors.filter(inTarget),
      businessProfiles: snapshot.businessProfiles.filter(inTarget),
      leads: snapshot.leads.filter(inTarget),
      conversations: snapshot.conversations.filter(inTarget),
      unanswered: snapshot.unanswered.filter(inTarget),
      feedback: snapshot.feedback.filter(inTarget),
      eventEntries: assignAnalyticsEventKeys(snapshot.analyticsEvents.filter(inTarget))
    };

    const existingAll = await this.exportAll();
    const existingScoped = {
      configs: (existingAll.configs || []).filter(c => targetSet.has(sanitizeConfigId(c.id))),
      connectors: (existingAll.connectors || []).filter(inTarget),
      businessProfiles: (existingAll.businessProfiles || []).filter(inTarget),
      leads: (existingAll.leads || []).filter(inTarget),
      conversations: (existingAll.conversations || []).filter(inTarget),
      unanswered: (existingAll.unanswered || []).filter(inTarget),
      feedback: (existingAll.feedback || []).filter(inTarget),
      analyticsEvents: (existingAll.analyticsEvents || []).filter(inTarget)
    };
    const existingRowTotal =
      existingScoped.configs.length +
      existingScoped.connectors.length +
      existingScoped.businessProfiles.length +
      existingScoped.leads.length +
      existingScoped.conversations.length +
      existingScoped.unanswered.length +
      existingScoped.feedback.length +
      existingScoped.analyticsEvents.length;

    const restoredCounts = {
      configs: scoped.configs.length,
      configVersions: scoped.configs.reduce((s, c) => s + (Array.isArray(c?.versions) ? c.versions.length : 0), 0),
      connectors: scoped.connectors.length,
      businessProfiles: scoped.businessProfiles.length,
      leads: scoped.leads.length,
      conversations: scoped.conversations.length,
      unanswered: scoped.unanswered.length,
      feedback: scoped.feedback.length,
      analyticsEvents: scoped.eventEntries.length
    };

    // ----- EXACT RESTORATION MODE -----
    if (mode === 'exact') {
      if (existingRowTotal > 0 && !confirmReplace && !dryRun) {
        const err = new Error(
          `RESTORE_CONFIRMATION_REQUIRED: Exact restoration replaces existing destination data for [${targetConfigIds.join(', ')}] (${existingRowTotal} row(s)). Pass confirmReplace: true to proceed.`
        );
        err.code = 'RESTORE_CONFIRMATION_REQUIRED';
        err.affectedConfigIds = targetConfigIds;
        throw err;
      }

      const stats = {
        imported: restoredCounts.configs + restoredCounts.connectors + restoredCounts.businessProfiles + restoredCounts.leads + restoredCounts.conversations + restoredCounts.unanswered + restoredCounts.feedback + restoredCounts.analyticsEvents,
        updated: 0,
        unchanged: 0,
        preserved: 0,
        conflicted: 0,
        removed: existingRowTotal,
        excluded: 0
      };
      if (dryRun) {
        return { ok: true, mode: 'exact', dryRun: true, verified: true, wouldReplaceExisting: existingRowTotal > 0, restoredConfigIds: targetConfigIds, stats, restoredCounts };
      }

      this.db.exec('BEGIN IMMEDIATE');
      this._inTx = true;
      try {
        // Delete ONLY targeted businesses; unrelated businesses stay untouched!
        for (const cid of targetConfigIds) {
          this.db.prepare('DELETE FROM ec_configs WHERE id = ?').run(cid);
          this.db.prepare('DELETE FROM ec_leads WHERE config_id = ?').run(cid);
          this.db.prepare('DELETE FROM ec_conversations WHERE config_id = ?').run(cid);
          this.db.prepare('DELETE FROM ec_unanswered WHERE config_id = ?').run(cid);
          this.db.prepare('DELETE FROM ec_feedback WHERE config_id = ?').run(cid);
          this.db.prepare('DELETE FROM ec_analytics_events WHERE config_id = ?').run(cid);
          this.db.prepare('DELETE FROM ec_migrated_events WHERE config_id = ?').run(cid);
          this.db.prepare('DELETE FROM ec_connectors WHERE config_id = ?').run(cid);
          this.db.prepare('DELETE FROM ec_business_profiles WHERE config_id = ?').run(cid);
        }

        for (const c of scoped.configs) {
          if (!c || typeof c !== 'object' || !c.id) throw new Error('Invalid config entry in backup snapshot.');
          await this.importConfigRecord(c.id, c);
        }
        for (const conn of scoped.connectors) {
          if (!conn || typeof conn !== 'object' || !conn.id) throw new Error('Invalid connector entry in backup snapshot.');
          await this.saveConnectorDef(conn);
        }
        for (const bp of scoped.businessProfiles) {
          if (!bp || !bp.configId || !bp.profile) throw new Error('Invalid businessProfile entry in backup snapshot.');
          await this.saveBusinessProfile(bp.configId, bp.profile);
        }
        for (const l of scoped.leads) {
          if (!l || typeof l !== 'object' || !l.id) throw new Error('Invalid lead entry in backup snapshot.');
          await this.saveLead(l);
        }
        for (const conv of scoped.conversations) {
          const sid = conv?.sessionId || conv?.id;
          if (!conv || typeof conv !== 'object' || !sid) throw new Error('Invalid conversation entry in backup snapshot.');
          await this.saveConversation({
            id: sid,
            configId: conv.configId || 'default',
            messages: Array.isArray(conv.messages) ? conv.messages : [],
            createdAt: conv.createdAt,
            lastActivity: conv.updatedAt
          }, { skipRetentionPrune: true });
          this.db.prepare('UPDATE ec_conversations SET resolved = ?, updated_at = ? WHERE session_id = ?')
            .run(conv.resolved ? 1 : 0, conv.updatedAt || new Date().toISOString(), String(sid));
        }
        for (const u of scoped.unanswered) {
          if (!u || typeof u !== 'object' || !u.topicKey) throw new Error('Invalid unanswered entry in backup snapshot.');
          await this.importUnansweredRecord(u);
        }
        for (const fb of scoped.feedback) {
          if (!fb || typeof fb !== 'object' || !fb.id) throw new Error('Invalid feedback entry in backup snapshot.');
          await this.saveFeedback(fb);
        }
        for (const ee of scoped.eventEntries) {
          if (!ee.event || typeof ee.event !== 'object' || !ee.event.eventType) throw new Error('Invalid analyticsEvent entry in backup snapshot.');
          await this.importAnalyticsEvent(ee.event, ee.eventUid);
        }

        const after = await this.exportAll();
        const mismatches = this._reconcileScopedSnapshot(scoped, after, targetSet);
        if (mismatches.length > 0) {
          throw new Error(`Exact restore reconciliation failed: ${mismatches.join(' | ')}`);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        try { this.db.exec('ROLLBACK'); } catch {}
        throw err;
      } finally {
        this._inTx = false;
      }

      const summary = await this.getStorageSummary();
      return { ok: true, mode: 'exact', dryRun: false, verified: true, restoredConfigIds: targetConfigIds, stats, restoredCounts, summary };
    }

    // ----- MERGE RESTORATION MODE (default) -----
    const destConfigs = new Map(existingScoped.configs.map(c => [c.id, c]));
    const destConns = new Map(existingScoped.connectors.map(c => [c.id, c]));
    const destProfs = new Map(existingScoped.businessProfiles.map(p => [sanitizeConfigId(p.configId), p]));
    const destLeads = new Map(existingScoped.leads.map(l => [l.id, l]));
    const destConvs = new Map(existingScoped.conversations.map(c => [c.sessionId, c]));
    const destUq = new Map(existingScoped.unanswered.map(u => [`${sanitizeConfigId(u.configId)}::${u.topicKey}`, u]));
    const destFb = new Map(existingScoped.feedback.map(f => [f.id, f]));
    const destEventUids = new Set(existingScoped.analyticsEvents.map(e => e.eventUid).filter(Boolean));

    const stats = { imported: 0, updated: 0, unchanged: 0, preserved: 0, conflicted: 0, removed: 0, excluded: 0 };
    const conflicts = [];
    const preservedDestination = [];
    const actionMap = new Map();

    const planOne = (label, id, existing, isEqual, diffs = null) => {
      let act = 'import';
      if (existing) {
        if (isEqual) act = 'unchanged';
        else act = conflictStrategy === 'prefer_backup' ? 'update' : 'preserve_conflict';
      }
      actionMap.set(`${label}:${id}`, act);
      if (act === 'import') stats.imported += 1;
      else if (act === 'update') stats.updated += 1;
      else if (act === 'unchanged') stats.unchanged += 1;
      else if (act === 'preserve_conflict') {
        stats.preserved += 1;
        stats.conflicted += 1;
        const entry = { type: label, id, reason: 'Destination record differs from backup; preserved destination.' };
        if (Array.isArray(diffs) && diffs.length) entry.diffs = diffs;
        conflicts.push(entry);
        preservedDestination.push(`${label}:${id}`);
      }
    };

    for (const c of scoped.configs) {
      const id = sanitizeConfigId(c.id);
      const ex = destConfigs.get(id);
      const diff = ex ? diffConfigRecords(c, ex) : { equal: false, diffs: [] };
      planOne('config', id, ex, diff.equal, diff.diffs);
    }
    for (const conn of scoped.connectors) {
      const ex = destConns.get(conn.id);
      planOne('connector', conn.id, ex, ex ? connectorEqual(conn, ex) : false);
    }
    for (const bp of scoped.businessProfiles) {
      const id = sanitizeConfigId(bp.configId);
      const ex = destProfs.get(id);
      planOne('businessProfile', id, ex, ex ? profileEqual(bp.profile, ex.profile) : false);
    }
    for (const l of scoped.leads) {
      const ex = destLeads.get(l.id);
      planOne('lead', l.id, ex, ex ? leadEqual(l, ex) : false);
    }
    for (const conv of scoped.conversations) {
      const sid = conv.sessionId || conv.id;
      const ex = destConvs.get(sid);
      planOne('conversation', sid, ex, ex ? conversationEqual(conv, ex) : false);
    }
    for (const u of scoped.unanswered) {
      const key = `${sanitizeConfigId(u.configId || 'default')}::${u.topicKey}`;
      const ex = destUq.get(key);
      planOne('unanswered', key, ex, ex ? unansweredEqual(u, ex) : false);
    }
    for (const fb of scoped.feedback) {
      const ex = destFb.get(fb.id);
      planOne('feedback', fb.id, ex, ex ? feedbackEqual(fb, ex) : false);
    }
    for (const ee of scoped.eventEntries) {
      const exists = destEventUids.has(ee.eventUid);
      actionMap.set(`analyticsEvent:${ee.eventUid}`, exists ? 'unchanged' : 'import');
      if (exists) stats.unchanged += 1;
      else stats.imported += 1;
    }

    if (conflictStrategy === 'prefer_backup' && !confirmReplace && !dryRun && stats.updated > 0) {
      const err = new Error(`RESTORE_CONFIRMATION_REQUIRED: Merge restore with conflictStrategy="prefer_backup" would overwrite ${stats.updated} existing record(s). Pass confirmReplace: true to proceed.`);
      err.code = 'RESTORE_CONFIRMATION_REQUIRED';
      throw err;
    }

    if (dryRun) {
      return { ok: true, mode: 'merge', dryRun: true, conflictStrategy, verified: true, restoredConfigIds: targetConfigIds, conflicts, preservedDestination, stats, restoredCounts };
    }

    const preservedSet = new Set(preservedDestination);
    this.db.exec('BEGIN IMMEDIATE');
    this._inTx = true;
    try {
      for (const c of scoped.configs) {
        const id = sanitizeConfigId(c.id);
        const act = actionMap.get(`config:${id}`);
        if (act === 'import' || act === 'update') await this.importConfigRecord(id, c);
      }
      for (const conn of scoped.connectors) {
        const act = actionMap.get(`connector:${conn.id}`);
        if (act === 'import' || act === 'update') await this.saveConnectorDef(conn);
      }
      for (const bp of scoped.businessProfiles) {
        const id = sanitizeConfigId(bp.configId);
        const act = actionMap.get(`businessProfile:${id}`);
        if (act === 'import' || act === 'update') await this.saveBusinessProfile(id, bp.profile);
      }
      for (const l of scoped.leads) {
        const act = actionMap.get(`lead:${l.id}`);
        if (act === 'import' || act === 'update') await this.saveLead(l);
      }
      for (const conv of scoped.conversations) {
        const sid = conv.sessionId || conv.id;
        const act = actionMap.get(`conversation:${sid}`);
        if (act === 'import' || act === 'update') {
          await this.saveConversation({
            id: sid,
            configId: conv.configId || 'default',
            messages: Array.isArray(conv.messages) ? conv.messages : [],
            createdAt: conv.createdAt,
            lastActivity: conv.updatedAt
          }, { skipRetentionPrune: true });
          this.db.prepare('UPDATE ec_conversations SET resolved = ?, updated_at = ? WHERE session_id = ?')
            .run(conv.resolved ? 1 : 0, conv.updatedAt || new Date().toISOString(), String(sid));
        }
      }
      for (const u of scoped.unanswered) {
        const key = `${sanitizeConfigId(u.configId || 'default')}::${u.topicKey}`;
        const act = actionMap.get(`unanswered:${key}`);
        if (act === 'import' || act === 'update') await this.importUnansweredRecord(u);
      }
      for (const fb of scoped.feedback) {
        const act = actionMap.get(`feedback:${fb.id}`);
        if (act === 'import' || act === 'update') await this.saveFeedback(fb);
      }
      for (const ee of scoped.eventEntries) {
        const act = actionMap.get(`analyticsEvent:${ee.eventUid}`);
        if (act === 'import') await this.importAnalyticsEvent(ee.event, ee.eventUid);
      }

      const after = await this.exportAll();
      const mismatches = this._reconcileScopedSnapshot(scoped, after, targetSet, preservedSet);
      if (mismatches.length > 0) {
        throw new Error(`Merge restore reconciliation failed: ${mismatches.join(' | ')}`);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    } finally {
      this._inTx = false;
    }

    const summary = await this.getStorageSummary();
    return {
      ok: true,
      mode: 'merge',
      dryRun: false,
      conflictStrategy,
      verified: true,
      restoredConfigIds: targetConfigIds,
      conflicts,
      preservedDestination,
      stats,
      restoredCounts,
      summary
    };
  }

  recordMigrationRun({ sourceFingerprint, sourceDir, status, summary }) {
    const id = 'mig_' + crypto.randomBytes(6).toString('hex');
    this.db.prepare('INSERT INTO ec_migration_runs (id, source_fingerprint, source_dir, status, summary_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, String(sourceFingerprint || ''), String(sourceDir || ''), String(status || 'unknown'), JSON.stringify(summary || {}), new Date().toISOString());
    return id;
  }

  async deleteBusinessData(configId) {
    await this.ensureReady();
    const id = sanitizeConfigId(configId);
    if (id === 'default') throw new Error('The default configuration cannot be deleted.');
    return this._withTx(() => {
      const deleted = {
        configs: this.db.prepare('DELETE FROM ec_configs WHERE id = ?').run(id).changes,
        leads: this.db.prepare('DELETE FROM ec_leads WHERE config_id = ?').run(id).changes,
        conversations: this.db.prepare('DELETE FROM ec_conversations WHERE config_id = ?').run(id).changes,
        unanswered: this.db.prepare('DELETE FROM ec_unanswered WHERE config_id = ?').run(id).changes,
        feedback: this.db.prepare('DELETE FROM ec_feedback WHERE config_id = ?').run(id).changes,
        analyticsEvents: this.db.prepare('DELETE FROM ec_analytics_events WHERE config_id = ?').run(id).changes,
        migratedEventKeys: this.db.prepare('DELETE FROM ec_migrated_events WHERE config_id = ?').run(id).changes,
        connectors: this.db.prepare('DELETE FROM ec_connectors WHERE config_id = ?').run(id).changes,
        profiles: this.db.prepare('DELETE FROM ec_business_profiles WHERE config_id = ?').run(id).changes
      };
      return { ok: true, configId: id, deleted };
    });
  }
}

module.exports = { SqliteStorageAdapter, MIGRATIONS };
