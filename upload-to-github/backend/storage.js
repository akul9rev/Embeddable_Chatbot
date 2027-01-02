'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { SqliteStorageAdapter } = require('./storage/sqlite-storage');
const { STORAGE_CAPABILITIES } = require('./storage/storage-adapter');
const {
  listConfigs,
  loadConfig,
  normalizeConfig,
  sanitizeConfigId,
  isValidConfigId
} = require('./config-store');
const { notifyLeadWebhook } = require('./notifications');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_DIR = path.join(DATA_DIR, 'store');
const LEGACY_LEADS_FILE = path.join(DATA_DIR, 'leads.json');
const MIGRATION_FILE = path.join(__dirname, 'migrations', '001_init.sql');

function shouldUseSsl(connectionString) {
  const rejectUnauthorized = process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'false' ? false : true;
  if (process.env.DATABASE_SSL === 'false') return false;
  if (process.env.DATABASE_SSL === 'true') return { rejectUnauthorized };
  try {
    const host = new URL(connectionString).hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1') return false;
  } catch {
    // ignore
  }
  return { rejectUnauthorized };
}

function normalizeTopicKey(question) {
  return String(question || '')
    .toLowerCase()
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, '[email]')
    .replace(/\+?\d[\d\s-]{7,}\d/g, '[number]')
    .replace(/[^a-z0-9\u0900-\u097f\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function redactPii(text) {
  return String(text || '')
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, '[redacted-email]')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '[redacted-number]')
    .trim()
    .slice(0, 240);
}

function readJsonFile(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

class StorageAdapter {
  constructor(options = {}) {
    const requestedMode = String(options.mode ?? process.env.STORAGE_MODE ?? 'auto').toLowerCase().trim();
    const rawDbUrl = String(options.databaseUrl ?? process.env.DATABASE_URL ?? '').trim();
    this.databaseUrl = rawDbUrl && !rawDbUrl.includes('your_database_url') ? rawDbUrl : '';
    this.requirePersistent = String(options.requirePersistent ?? process.env.REQUIRE_PERSISTENT_DB ?? '').toLowerCase() === 'true';
    this.isProduction = String(process.env.NODE_ENV || '').toLowerCase() === 'production';

    if (requestedMode === 'sqlite') {
      return new SqliteStorageAdapter({
        storeDir: options.storeDir,
        sqlitePath: options.sqlitePath,
        persistentConfirmed: options.persistentConfirmed,
        requirePersistent: this.requirePersistent
      });
    }

    this.pool = null;
    this.dbReady = false;
    this.initPromise = null;
    this.mode = (requestedMode === 'postgres' || this.databaseUrl) ? 'postgres' : 'local-json';
    this.requestedMode = requestedMode;
    this.dataDir = options.storeDir || (process.env.STORE_DIR ? path.resolve(process.env.STORE_DIR) : STORE_DIR);
  }

  getCapabilities() {
    return STORAGE_CAPABILITIES[this.mode] || { implemented: false };
  }

  file(name) {
    return path.join(this.dataDir, name);
  }

  async init() {
    if (!this.databaseUrl) {
      if (this.requirePersistent || this.requestedMode === 'postgres') {
        throw new Error('Persistent PostgreSQL storage is required, but DATABASE_URL is missing.');
      }
      return;
    }
    if (this.dbReady) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        this.pool = new Pool({
          connectionString: this.databaseUrl,
          ssl: shouldUseSsl(this.databaseUrl),
          max: 8,
          idleTimeoutMillis: 30000,
          connectionTimeoutMillis: 6000
        });

        const sql = fs.readFileSync(MIGRATION_FILE, 'utf8');
        await this.pool.query(sql);

        this.dbReady = true;
        this.mode = 'postgres';
      } catch (error) {
        if (this.pool) {
          await this.pool.end().catch(() => {});
          this.pool = null;
        }
        this.dbReady = false;
        // Never silently downgrade to ephemeral local JSON in production or when persistence is required!
        if (this.requirePersistent || this.isProduction || this.requestedMode === 'postgres') {
          throw new Error(`Persistent PostgreSQL initialization failed: ${error.message}`);
        }
        console.error('PostgreSQL initialization failed; falling back to local JSON storage (non-production only):', error.message);
        this.mode = 'local-json';
      } finally {
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  async healthCheck() {
    const start = Date.now();
    try {
      const p = await this.ping();
      return { ok: true, mode: this.mode, latencyMs: Date.now() - start, ...p, capabilities: this.getCapabilities() };
    } catch (err) {
      return { ok: false, mode: this.mode, latencyMs: Date.now() - start, error: err.message, capabilities: this.getCapabilities() };
    }
  }

  async ensureReady() {
    if (this.databaseUrl && !this.dbReady) {
      await this.init();
    }
  }

  async ping() {
    if (this.dbReady && this.pool) {
      await this.pool.query('SELECT 1');
      return { ok: true, mode: 'postgres' };
    }
    return { ok: true, mode: 'local-json' };
  }

  async close() {
    if (this.pool) {
      await this.pool.end().catch(() => {});
      this.pool = null;
      this.dbReady = false;
    }
  }

  // ---------- Local Store Helpers ----------

  loadLocalConfigsMap() {
    return readJsonFile(this.file('configs.json'), {});
  }

  saveLocalConfigsMap(map) {
    writeJsonAtomic(this.file('configs.json'), map);
  }

  loadLocalLeads() {
    if (fs.existsSync(this.file('leads.json'))) {
      const list = readJsonFile(this.file('leads.json'), []);
      return Array.isArray(list) ? list : [];
    }
    // Backwards compatibility with v2.x leads.json location
    if (fs.existsSync(LEGACY_LEADS_FILE)) {
      const list = readJsonFile(LEGACY_LEADS_FILE, []);
      return Array.isArray(list) ? list : [];
    }
    return [];
  }

  saveLocalLeads(leads) {
    writeJsonAtomic(this.file('leads.json'), leads);
  }

  // ---------- Configs & Versioning ----------

  async listWidgetConfigs(options = {}) {
    await this.ensureReady();
    const map = new Map();

    for (const seed of listConfigs()) {
      map.set(seed.id, { ...seed, source: 'seed' });
    }

    if (this.dbReady && this.pool) {
      const res = await this.pool.query(
        'SELECT id, is_demo, draft_json, published_json, version, status, updated_at FROM ec_configs ORDER BY id ASC'
      );
      for (const row of res.rows) {
        const data = row.published_json || row.draft_json || {};
        map.set(row.id, {
          id: row.id,
          title: data.title || row.id,
          businessName: data.businessName || data.title || row.id,
          subtitle: data.subtitle || '',
          category: data.category || 'Custom',
          isDemo: Boolean(row.is_demo),
          status: row.status,
          version: row.version,
          position: data.position || 'bottom-right',
          theme: data.theme || 'light',
          primaryColor: data.primaryColor || '#18181b',
          secondaryColor: data.secondaryColor || '#3f3f46',
          updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
          source: 'postgres'
        });
      }
    } else {
      const localMap = this.loadLocalConfigsMap();
      for (const [id, entry] of Object.entries(localMap)) {
        const data = entry.published || entry.draft || entry;
        map.set(id, {
          id,
          title: data.title || id,
          businessName: data.businessName || data.title || id,
          subtitle: data.subtitle || '',
          category: data.category || 'Custom',
          isDemo: Boolean(data.isDemo),
          status: entry.published ? 'published' : 'draft',
          version: entry.version || data.version || 1,
          position: data.position || 'bottom-right',
          theme: data.theme || 'light',
          primaryColor: data.primaryColor || '#18181b',
          secondaryColor: data.secondaryColor || '#3f3f46',
          updatedAt: entry.updatedAt || data.updatedAt,
          source: 'local-json'
        });
      }
    }

    let list = [...map.values()];
    if (options.publishedOnly) {
      list = list.filter(c => c.status === 'published');
    }
    if (Array.isArray(options.allowedConfigIds)) {
      const allowed = new Set(options.allowedConfigIds);
      list = list.filter(c => allowed.has(c.id));
    }
    return list;
  }

  async getWidgetConfig(rawId = 'default', options = {}) {
    await this.ensureReady();
    const id = sanitizeConfigId(rawId);
    const wantDraft = Boolean(options.includeDraft);

    if (this.dbReady && this.pool) {
      const res = await this.pool.query(
        'SELECT draft_json, published_json, version, status, is_demo FROM ec_configs WHERE id = $1',
        [id]
      );
      if (res.rows.length > 0) {
        const row = res.rows[0];
        const chosen = wantDraft ? (row.draft_json || row.published_json) : (row.published_json || (options.publishedOnly ? null : row.draft_json));
        if (chosen) {
          return normalizeConfig(
            { ...chosen, id, version: row.version, status: row.status, isDemo: row.is_demo },
            id
          );
        }
      }
    } else {
      const localMap = this.loadLocalConfigsMap();
      const entry = localMap[id];
      if (entry) {
        const chosen = wantDraft ? (entry.draft || entry.published) : (entry.published || (options.publishedOnly ? null : entry.draft));
        if (chosen) {
          return normalizeConfig(
            {
              ...chosen,
              id,
              version: entry.version || chosen.version || 1,
              status: wantDraft && entry.draft ? 'draft' : (entry.published ? 'published' : 'draft')
            },
            id
          );
        }
      }
    }

    return loadConfig(id);
  }

  async getConfigRecord(rawId) {
    await this.ensureReady();
    const id = sanitizeConfigId(rawId);

    if (this.dbReady && this.pool) {
      const res = await this.pool.query(
        'SELECT id, is_demo, draft_json, published_json, version, status, updated_at, published_at FROM ec_configs WHERE id = $1',
        [id]
      );
      const versionsRes = await this.pool.query(
        'SELECT version, note, published_at FROM ec_config_versions WHERE config_id = $1 ORDER BY version DESC LIMIT 20',
        [id]
      );
      if (res.rows.length > 0) {
        const row = res.rows[0];
        return {
          id: row.id,
          isDemo: row.is_demo,
          version: row.version,
          status: row.status,
          draft: row.draft_json ? normalizeConfig(row.draft_json, id) : null,
          published: row.published_json ? normalizeConfig(row.published_json, id) : null,
          versions: versionsRes.rows.map(v => ({
            version: v.version,
            note: v.note,
            publishedAt: v.published_at instanceof Date ? v.published_at.toISOString() : v.published_at
          }))
        };
      }
    } else {
      const localMap = this.loadLocalConfigsMap();
      if (localMap[id]) {
        const entry = localMap[id];
        return {
          id,
          isDemo: Boolean((entry.draft || entry.published)?.isDemo),
          version: entry.version || 1,
          status: entry.published ? 'published' : 'draft',
          draft: entry.draft ? normalizeConfig(entry.draft, id) : null,
          published: entry.published ? normalizeConfig(entry.published, id) : null,
          versions: Array.isArray(entry.versions)
            ? entry.versions.map(v => ({ version: v.version, note: v.note || '', publishedAt: v.publishedAt })).reverse()
            : []
        };
      }
    }

    const seed = loadConfig(id);
    if (seed.id !== id && id !== 'default') return null;
    return {
      id: seed.id,
      isDemo: seed.isDemo,
      version: seed.version || 1,
      status: seed.status || 'published',
      draft: seed,
      published: seed,
      versions: [{ version: seed.version || 1, note: 'Initial preset', publishedAt: seed.updatedAt }]
    };
  }

  async saveDraftConfig(rawId, configData) {
    if (!isValidConfigId(rawId)) {
      throw new Error('Invalid config ID. Use lowercase letters, numbers, hyphens, or underscores.');
    }
    await this.ensureReady();
    const id = sanitizeConfigId(rawId);
    const clean = normalizeConfig({ ...configData, id, status: 'draft', updatedAt: new Date().toISOString() }, id);

    if (this.dbReady && this.pool) {
      const res = await this.pool.query(
        `INSERT INTO ec_configs (id, is_demo, draft_json, status, version, updated_at)
         VALUES ($1, $2, $3::jsonb, 'draft', $4, NOW())
         ON CONFLICT (id) DO UPDATE SET
           draft_json = EXCLUDED.draft_json,
           is_demo = EXCLUDED.is_demo,
           updated_at = NOW()
         RETURNING version, status`,
        [id, clean.isDemo, JSON.stringify(clean), clean.version || 1]
      );
      return { ...clean, version: res.rows[0].version, status: res.rows[0].status };
    }

    const map = this.loadLocalConfigsMap();
    const existing = map[id] || { version: 1, versions: [], published: null };
    map[id] = {
      ...existing,
      draft: clean,
      updatedAt: clean.updatedAt
    };
    this.saveLocalConfigsMap(map);
    return { ...clean, version: existing.version || 1 };
  }

  async publishWidgetConfig(rawId, configData = null, note = '') {
    if (!isValidConfigId(rawId)) {
      throw new Error('Invalid config ID.');
    }
    await this.ensureReady();
    const id = sanitizeConfigId(rawId);
    const nowIso = new Date().toISOString();

    if (this.dbReady && this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const cur = await client.query('SELECT draft_json, published_json, version FROM ec_configs WHERE id = $1 FOR UPDATE', [id]);
        const base = configData || cur.rows[0]?.draft_json || cur.rows[0]?.published_json || loadConfig(id);
        const nextVersion = cur.rows.length > 0 && cur.rows[0].published_json ? Number(cur.rows[0].version) + 1 : 1;
        const published = normalizeConfig({ ...base, id, version: nextVersion, status: 'published', updatedAt: nowIso }, id);

        await client.query(
          `INSERT INTO ec_configs (id, is_demo, draft_json, published_json, version, status, updated_at, published_at)
           VALUES ($1, $2, $3::jsonb, $3::jsonb, $4, 'published', NOW(), NOW())
           ON CONFLICT (id) DO UPDATE SET
             is_demo = EXCLUDED.is_demo,
             draft_json = EXCLUDED.draft_json,
             published_json = EXCLUDED.published_json,
             version = EXCLUDED.version,
             status = 'published',
             updated_at = NOW(),
             published_at = NOW()`,
          [id, published.isDemo, JSON.stringify(published), nextVersion]
        );
        await client.query(
          `INSERT INTO ec_config_versions (config_id, version, config_json, note, published_at)
           VALUES ($1, $2, $3::jsonb, $4, NOW())`,
          [id, nextVersion, JSON.stringify(published), String(note || '').slice(0, 200)]
        );
        await client.query('COMMIT');
        return published;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    const map = this.loadLocalConfigsMap();
    const existing = map[id] || { version: 0, versions: [] };
    const base = configData || existing.draft || existing.published || loadConfig(id);
    const nextVersion = (existing.published ? Number(existing.version || 1) + 1 : 1);
    const published = normalizeConfig({ ...base, id, version: nextVersion, status: 'published', updatedAt: nowIso }, id);
    const versions = Array.isArray(existing.versions) ? [...existing.versions] : [];
    versions.push({ version: nextVersion, note: String(note || '').slice(0, 200), publishedAt: nowIso, config: published });

    map[id] = {
      draft: published,
      published,
      version: nextVersion,
      updatedAt: nowIso,
      publishedAt: nowIso,
      versions: versions.slice(-20)
    };
    this.saveLocalConfigsMap(map);
    return published;
  }

  async rollbackWidgetConfig(rawId, targetVersion) {
    await this.ensureReady();
    const id = sanitizeConfigId(rawId);
    const versionNum = Number(targetVersion);
    if (!Number.isInteger(versionNum) || versionNum < 1) {
      throw new Error('Invalid target version.');
    }

    if (this.dbReady && this.pool) {
      const res = await this.pool.query(
        'SELECT config_json FROM ec_config_versions WHERE config_id = $1 AND version = $2',
        [id, versionNum]
      );
      if (!res.rows.length) {
        throw new Error(`Version ${versionNum} not found.`);
      }
      return this.publishWidgetConfig(id, res.rows[0].config_json, `Rollback to v${versionNum}`);
    }

    const map = this.loadLocalConfigsMap();
    const entry = map[id];
    const match = entry?.versions?.find(v => Number(v.version) === versionNum);
    if (!match || !match.config) {
      throw new Error(`Version ${versionNum} not found.`);
    }
    return this.publishWidgetConfig(id, match.config, `Rollback to v${versionNum}`);
  }

  async saveWidgetConfig(rawId, configData) {
    // Backwards-compatible helper used by PUT /api/widget/config/:id
    return this.publishWidgetConfig(rawId, configData, 'Updated via API');
  }

  async deleteWidgetConfig(rawId) {
    await this.ensureReady();
    const id = sanitizeConfigId(rawId);
    if (this.dbReady && this.pool) {
      const res = await this.pool.query('DELETE FROM ec_configs WHERE id = $1', [id]);
      return res.rowCount > 0;
    }
    const map = this.loadLocalConfigsMap();
    if (!map[id]) return false;
    delete map[id];
    this.saveLocalConfigsMap(map);
    return true;
  }

  // ---------- Leads ----------

  async findDuplicateLead(configId, email, windowMs = 10 * 60 * 1000) {
    await this.ensureReady();
    const cutoffIso = new Date(Date.now() - windowMs).toISOString();
    const normEmail = String(email || '').trim().toLowerCase();

    if (this.dbReady && this.pool) {
      const res = await this.pool.query(
        `SELECT id, created_at FROM ec_leads
         WHERE config_id = $1 AND LOWER(email) = $2 AND created_at >= $3::timestamptz
         ORDER BY created_at DESC LIMIT 1`,
        [configId, normEmail, cutoffIso]
      );
      return res.rows[0] || null;
    }

    const leads = this.loadLocalLeads();
    return (
      leads.find(
        l =>
          l.configId === configId &&
          String(l.email || '').toLowerCase() === normEmail &&
          l.createdAt >= cutoffIso
      ) || null
    );
  }

  async saveLead(lead) {
    await this.ensureReady();
    const record = {
      id: lead.id || 'lead_' + crypto.randomBytes(8).toString('hex'),
      configId: sanitizeConfigId(lead.configId || 'default'),
      name: String(lead.name || 'Website Visitor').slice(0, 120),
      email: String(lead.email || '').trim().slice(0, 200),
      phone: String(lead.phone || '').trim().slice(0, 40),
      message: String(lead.message || '').trim().slice(0, 2000),
      preferredContact: String(lead.preferredContact || '').trim().slice(0, 40),
      status: ['new', 'contacted', 'qualified', 'resolved', 'closed'].includes(lead.status) ? lead.status : 'new',
      notes: String(lead.notes || '').slice(0, 2000),
      sessionId: String(lead.sessionId || '').slice(0, 128),
      pageUrl: String(lead.pageUrl || '').slice(0, 300),
      consentGiven: lead.consentGiven !== false,
      notificationStatus: lead.notificationStatus || 'pending',
      createdAt: lead.createdAt || new Date().toISOString(),
      updatedAt: lead.updatedAt || new Date().toISOString()
    };

    if (this.dbReady && this.pool) {
      await this.pool.query(
        `INSERT INTO ec_leads (id, config_id, name, email, phone, message, preferred_contact, status, notes, session_id, page_url, consent_given, notification_status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          record.id, record.configId, record.name, record.email, record.phone,
          record.message, record.preferredContact, record.status, record.notes,
          record.sessionId, record.pageUrl, record.consentGiven, record.notificationStatus,
          record.createdAt, record.updatedAt
        ]
      );
      return record;
    }

    const leads = this.loadLocalLeads();
    leads.push(record);
    this.saveLocalLeads(leads);
    return record;
  }

  async updateLead(leadId, patch = {}) {
    await this.ensureReady();
    const id = String(leadId || '').trim();
    const allowedStatuses = ['new', 'contacted', 'qualified', 'resolved', 'closed'];
    const nextStatus = patch.status && allowedStatuses.includes(patch.status) ? patch.status : null;
    const nextNotes = typeof patch.notes === 'string' ? patch.notes.slice(0, 2000) : null;
    const nextNotif = typeof patch.notificationStatus === 'string' ? patch.notificationStatus.slice(0, 40) : null;

    if (this.dbReady && this.pool) {
      const sets = ['updated_at = NOW()'];
      const params = [id];
      if (nextStatus) {
        params.push(nextStatus);
        sets.push(`status = $${params.length}`);
      }
      if (nextNotes !== null) {
        params.push(nextNotes);
        sets.push(`notes = $${params.length}`);
      }
      if (nextNotif !== null) {
        params.push(nextNotif);
        sets.push(`notification_status = $${params.length}`);
      }
      const res = await this.pool.query(
        `UPDATE ec_leads SET ${sets.join(', ')} WHERE id = $1
         RETURNING id, config_id AS "configId", name, email, phone, message, preferred_contact AS "preferredContact",
                   status, notes, session_id AS "sessionId", page_url AS "pageUrl",
                   consent_given AS "consentGiven", notification_status AS "notificationStatus",
                   created_at AS "createdAt", updated_at AS "updatedAt"`,
        params
      );
      return res.rows[0] || null;
    }

    const leads = this.loadLocalLeads();
    const idx = leads.findIndex(l => l.id === id);
    if (idx === -1) return null;
    const cur = leads[idx];
    const updated = {
      ...cur,
      ...(nextStatus ? { status: nextStatus } : {}),
      ...(nextNotes !== null ? { notes: nextNotes } : {}),
      ...(nextNotif !== null ? { notificationStatus: nextNotif } : {}),
      updatedAt: new Date().toISOString()
    };
    leads[idx] = updated;
    this.saveLocalLeads(leads);
    return updated;
  }

  async listLeads(filters = {}) {
    await this.ensureReady();
    if (this.dbReady && this.pool) {
      const where = [];
      const params = [];
      if (filters.configId) {
        params.push(sanitizeConfigId(filters.configId));
        where.push(`config_id = $${params.length}`);
      }
      if (Array.isArray(filters.allowedConfigIds)) {
        params.push(filters.allowedConfigIds);
        where.push(`config_id = ANY($${params.length})`);
      }
      if (filters.status) {
        params.push(String(filters.status));
        where.push(`status = $${params.length}`);
      }
      const sql = `
        SELECT id, config_id AS "configId", name, email, phone, message, preferred_contact AS "preferredContact",
               status, notes, session_id AS "sessionId", page_url AS "pageUrl",
               consent_given AS "consentGiven", notification_status AS "notificationStatus",
               created_at AS "createdAt", updated_at AS "updatedAt"
        FROM ec_leads
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY created_at DESC
        LIMIT 500
      `;
      const res = await this.pool.query(sql, params);
      return res.rows.map(row => ({
        ...row,
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
        updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt
      }));
    }

    let leads = this.loadLocalLeads();
    if (filters.configId) {
      const cid = sanitizeConfigId(filters.configId);
      leads = leads.filter(l => l.configId === cid);
    }
    if (Array.isArray(filters.allowedConfigIds)) {
      const allowed = new Set(filters.allowedConfigIds);
      leads = leads.filter(l => allowed.has(l.configId));
    }
    if (filters.status) {
      leads = leads.filter(l => l.status === filters.status);
    }
    if (filters.q) {
      const q = String(filters.q).toLowerCase();
      leads = leads.filter(l =>
        `${l.name} ${l.email} ${l.message} ${l.notes}`.toLowerCase().includes(q)
      );
    }
    return leads.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  async deleteLead(leadId, allowedConfigIds = null) {
    await this.ensureReady();
    const id = String(leadId || '').trim();
    if (!id) return false;

    if (this.dbReady && this.pool) {
      if (Array.isArray(allowedConfigIds)) {
        const res = await this.pool.query('DELETE FROM ec_leads WHERE id = $1 AND config_id = ANY($2)', [id, allowedConfigIds]);
        return res.rowCount > 0;
      }
      const res = await this.pool.query('DELETE FROM ec_leads WHERE id = $1', [id]);
      return res.rowCount > 0;
    }

    const leads = this.loadLocalLeads();
    const allowedSet = Array.isArray(allowedConfigIds) ? new Set(allowedConfigIds) : null;
    const next = leads.filter(l => !(l.id === id && (!allowedSet || allowedSet.has(l.configId))));
    if (next.length === leads.length) return false;
    this.saveLocalLeads(next);
    return true;
  }

  // ---------- Conversations (opt-in audit/owner view with redaction & retention) ----------

  async pruneExpiredConversations(retentionDays = 30) {
    await this.ensureReady();
    const days = Math.min(365, Math.max(1, Number(retentionDays) || 30));
    const cutoffIso = new Date(Date.now() - days * 86400 * 1000).toISOString();
    if (this.dbReady && this.pool) {
      const res = await this.pool.query(
        'DELETE FROM ec_conversations WHERE updated_at < $1',
        [cutoffIso]
      );
      return res.rowCount || 0;
    }
    const list = readJsonFile(this.file('conversations.json'), []);
    const kept = list.filter(c => String(c.updatedAt || c.createdAt || '') >= cutoffIso);
    const removed = list.length - kept.length;
    if (removed > 0) writeJsonAtomic(this.file('conversations.json'), kept);
    return removed;
  }

  async saveConversation(session, options = {}) {
    await this.ensureReady();
    // Never store sensitive private order responses, credentials, or API keys in generic history!
    const safeMessages = (session.messages || [])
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
    const record = {
      sessionId: session.id,
      configId: session.configId || 'default',
      messages: safeMessages,
      resolved: Boolean(session.resolved),
      messageCount: safeMessages.length,
      createdAt: session.createdAt || new Date().toISOString(),
      updatedAt: session.lastActivity || new Date().toISOString()
    };

    if (this.dbReady && this.pool) {
      await this.pool.query(
        `INSERT INTO ec_conversations (session_id, config_id, messages_json, resolved, message_count, created_at, updated_at)
         VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7)
         ON CONFLICT (session_id) DO UPDATE SET
           messages_json = CASE WHEN ec_conversations.config_id = EXCLUDED.config_id THEN EXCLUDED.messages_json ELSE ec_conversations.messages_json END,
           message_count = CASE WHEN ec_conversations.config_id = EXCLUDED.config_id THEN EXCLUDED.message_count ELSE ec_conversations.message_count END,
           updated_at = NOW()`,
        [record.sessionId, record.configId, JSON.stringify(record.messages), record.resolved, record.messageCount, record.createdAt, record.updatedAt]
      );
      if (options.retentionDays) {
        await this.pruneExpiredConversations(options.retentionDays).catch(() => {});
      }
      return record;
    }

    const list = readJsonFile(this.file('conversations.json'), []);
    const retentionDays = Number(options.retentionDays) || 30;
    const cutoffIso = new Date(Date.now() - Math.min(365, Math.max(1, retentionDays)) * 86400 * 1000).toISOString();
    const fresh = list.filter(c => String(c.updatedAt || c.createdAt || '') >= cutoffIso);
    const idx = fresh.findIndex(c => c.sessionId === record.sessionId && c.configId === record.configId);
    if (idx === -1) fresh.push(record);
    else fresh[idx] = { ...fresh[idx], ...record, resolved: fresh[idx].resolved };
    writeJsonAtomic(this.file('conversations.json'), fresh.slice(-500));
    return record;
  }

  async listConversations(filters = {}) {
    await this.ensureReady();
    let list;
    if (this.dbReady && this.pool) {
      const where = [];
      const params = [];
      if (filters.configId) {
        params.push(sanitizeConfigId(filters.configId));
        where.push(`config_id = $${params.length}`);
      }
      if (Array.isArray(filters.allowedConfigIds)) {
        params.push(filters.allowedConfigIds);
        where.push(`config_id = ANY($${params.length})`);
      }
      const res = await this.pool.query(
        `SELECT session_id AS "sessionId", config_id AS "configId", messages_json AS messages,
                resolved, message_count AS "messageCount", created_at AS "createdAt", updated_at AS "updatedAt"
         FROM ec_conversations
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY updated_at DESC LIMIT 200`,
        params
      );
      list = res.rows;
    } else {
      list = readJsonFile(this.file('conversations.json'), []);
      if (filters.configId) {
        const cid = sanitizeConfigId(filters.configId);
        list = list.filter(c => c.configId === cid);
      }
      if (Array.isArray(filters.allowedConfigIds)) {
        const allowed = new Set(filters.allowedConfigIds);
        list = list.filter(c => allowed.has(c.configId));
      }
    }

    if (filters.q) {
      const q = String(filters.q).toLowerCase();
      list = list.filter(c =>
        JSON.stringify(c.messages || []).toLowerCase().includes(q)
      );
    }
    return list.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  async setConversationResolved(sessionId, resolved, allowedConfigIds = null) {
    await this.ensureReady();
    if (this.dbReady && this.pool) {
      if (Array.isArray(allowedConfigIds)) {
        const res = await this.pool.query(
          'UPDATE ec_conversations SET resolved = $2, updated_at = NOW() WHERE session_id = $1 AND config_id = ANY($3) RETURNING session_id AS "sessionId", resolved',
          [sessionId, Boolean(resolved), allowedConfigIds]
        );
        return res.rows[0] || null;
      }
      const res = await this.pool.query(
        'UPDATE ec_conversations SET resolved = $2, updated_at = NOW() WHERE session_id = $1 RETURNING session_id AS "sessionId", resolved',
        [sessionId, Boolean(resolved)]
      );
      return res.rows[0] || null;
    }
    const list = readJsonFile(this.file('conversations.json'), []);
    const allowedSet = Array.isArray(allowedConfigIds) ? new Set(allowedConfigIds) : null;
    const item = list.find(c => c.sessionId === sessionId && (!allowedSet || allowedSet.has(c.configId)));
    if (!item) return null;
    item.resolved = Boolean(resolved);
    item.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.file('conversations.json'), list);
    return { sessionId: item.sessionId, resolved: item.resolved };
  }

  async deleteConversation(sessionId, allowedConfigIds = null) {
    await this.ensureReady();
    if (this.dbReady && this.pool) {
      if (Array.isArray(allowedConfigIds)) {
        const res = await this.pool.query('DELETE FROM ec_conversations WHERE session_id = $1 AND config_id = ANY($2)', [sessionId, allowedConfigIds]);
        return res.rowCount > 0;
      }
      const res = await this.pool.query('DELETE FROM ec_conversations WHERE session_id = $1', [sessionId]);
      return res.rowCount > 0;
    }
    const list = readJsonFile(this.file('conversations.json'), []);
    const allowedSet = Array.isArray(allowedConfigIds) ? new Set(allowedConfigIds) : null;
    const next = list.filter(c => !(c.sessionId === sessionId && (!allowedSet || allowedSet.has(c.configId))));
    if (next.length === list.length) return false;
    writeJsonAtomic(this.file('conversations.json'), next);
    return true;
  }

  // ---------- Unanswered Questions Improvement System ----------

  async recordUnanswered(configId, rawQuestion) {
    await this.ensureReady();
    const cid = sanitizeConfigId(configId);
    const cleanedSample = redactPii(rawQuestion);
    const topicKey = normalizeTopicKey(rawQuestion);
    if (!topicKey || topicKey.length < 3) return null;

    if (this.dbReady && this.pool) {
      const id = 'uq_' + crypto.randomBytes(6).toString('hex');
      const res = await this.pool.query(
        `INSERT INTO ec_unanswered (id, config_id, topic_key, sample_question, count, status, first_seen_at, last_seen_at)
         VALUES ($1, $2, $3, $4, 1, 'open', NOW(), NOW())
         ON CONFLICT (config_id, topic_key) DO UPDATE SET
           count = ec_unanswered.count + 1,
           last_seen_at = NOW(),
           status = 'open'
         RETURNING id, config_id AS "configId", topic_key AS "topicKey", sample_question AS "sampleQuestion", count, status, last_seen_at AS "lastSeenAt"`,
        [id, cid, topicKey, cleanedSample]
      );
      return res.rows[0];
    }

    const list = readJsonFile(this.file('unanswered.json'), []);
    const nowIso = new Date().toISOString();
    let item = list.find(u => u.configId === cid && u.topicKey === topicKey);
    if (item) {
      item.count += 1;
      item.lastSeenAt = nowIso;
      item.status = 'open';
    } else {
      item = {
        id: 'uq_' + crypto.randomBytes(6).toString('hex'),
        configId: cid,
        topicKey,
        sampleQuestion: cleanedSample,
        count: 1,
        status: 'open',
        firstSeenAt: nowIso,
        lastSeenAt: nowIso
      };
      list.push(item);
    }
    writeJsonAtomic(this.file('unanswered.json'), list);
    return item;
  }

  async listUnanswered(filters = {}) {
    await this.ensureReady();
    let list;
    if (this.dbReady && this.pool) {
      const where = [];
      const params = [];
      if (filters.configId) {
        params.push(sanitizeConfigId(filters.configId));
        where.push(`config_id = $${params.length}`);
      }
      if (Array.isArray(filters.allowedConfigIds)) {
        params.push(filters.allowedConfigIds);
        where.push(`config_id = ANY($${params.length})`);
      }
      if (filters.status) {
        params.push(filters.status);
        where.push(`status = $${params.length}`);
      }
      const res = await this.pool.query(
        `SELECT id, config_id AS "configId", topic_key AS "topicKey", sample_question AS "sampleQuestion",
                count, status, first_seen_at AS "firstSeenAt", last_seen_at AS "lastSeenAt"
         FROM ec_unanswered
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY count DESC, last_seen_at DESC LIMIT 200`,
        params
      );
      list = res.rows;
    } else {
      list = readJsonFile(this.file('unanswered.json'), []);
      if (filters.configId) {
        const cid = sanitizeConfigId(filters.configId);
        list = list.filter(u => u.configId === cid);
      }
      if (Array.isArray(filters.allowedConfigIds)) {
        const allowed = new Set(filters.allowedConfigIds);
        list = list.filter(u => allowed.has(u.configId));
      }
      if (filters.status) {
        list = list.filter(u => u.status === filters.status);
      }
    }
    return list.sort((a, b) => (b.count - a.count) || String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
  }

  async getUnansweredById(id) {
    const all = await this.listUnanswered();
    return all.find(u => u.id === id) || null;
  }

  async markUnansweredStatus(id, status) {
    await this.ensureReady();
    if (!['open', 'answered', 'dismissed'].includes(status)) return false;
    if (this.dbReady && this.pool) {
      const res = await this.pool.query('UPDATE ec_unanswered SET status = $2 WHERE id = $1', [id, status]);
      return res.rowCount > 0;
    }
    const list = readJsonFile(this.file('unanswered.json'), []);
    const item = list.find(u => u.id === id);
    if (!item) return false;
    item.status = status;
    writeJsonAtomic(this.file('unanswered.json'), list);
    return true;
  }

  async deleteUnanswered(id) {
    await this.ensureReady();
    if (this.dbReady && this.pool) {
      const res = await this.pool.query('DELETE FROM ec_unanswered WHERE id = $1', [id]);
      return res.rowCount > 0;
    }
    const list = readJsonFile(this.file('unanswered.json'), []);
    const next = list.filter(u => u.id !== id);
    if (next.length === list.length) return false;
    writeJsonAtomic(this.file('unanswered.json'), next);
    return true;
  }

  // ---------- Feedback ----------

  async saveFeedback(entry) {
    await this.ensureReady();
    const record = {
      id: entry.id || ('fb_' + crypto.randomBytes(6).toString('hex')),
      configId: sanitizeConfigId(entry.configId || 'default'),
      sessionId: String(entry.sessionId || '').slice(0, 128),
      messageId: String(entry.messageId || '').slice(0, 64),
      rating: entry.rating === 'down' ? 'down' : 'up',
      comment: String(entry.comment || '').slice(0, 500),
      createdAt: entry.createdAt || new Date().toISOString()
    };

    if (this.dbReady && this.pool) {
      await this.pool.query(
        'INSERT INTO ec_feedback (id, config_id, session_id, message_id, rating, comment, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [record.id, record.configId, record.sessionId, record.messageId, record.rating, record.comment, record.createdAt]
      );
      return record;
    }

    const list = readJsonFile(this.file('feedback.json'), []);
    list.push(record);
    writeJsonAtomic(this.file('feedback.json'), list.slice(-1000));
    return record;
  }

  async listFeedback(filters = {}) {
    await this.ensureReady();
    if (this.dbReady && this.pool) {
      const params = [];
      const where = [];
      if (filters.configId) {
        params.push(sanitizeConfigId(filters.configId));
        where.push(`config_id = $${params.length}`);
      }
      if (Array.isArray(filters.allowedConfigIds)) {
        if (!filters.allowedConfigIds.length) return [];
        params.push(filters.allowedConfigIds.map(id => sanitizeConfigId(id)));
        where.push(`config_id = ANY($${params.length})`);
      }
      const res = await this.pool.query(
        `SELECT id, config_id AS "configId", rating, comment, created_at AS "createdAt"
         FROM ec_feedback ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT 500`,
        params
      );
      return res.rows;
    }
    let list = readJsonFile(this.file('feedback.json'), []);
    if (filters.configId) {
      const cid = sanitizeConfigId(filters.configId);
      list = list.filter(f => f.configId === cid);
    }
    if (Array.isArray(filters.allowedConfigIds)) {
      const allow = new Set(filters.allowedConfigIds.map(id => sanitizeConfigId(id)));
      list = list.filter(f => allow.has(sanitizeConfigId(f.configId || 'default')));
    }
    return list;
  }

  // ---------- Real Analytics Events ----------

  async recordEvent(configId, eventType, sessionId = '', meta = {}) {
    await this.ensureReady();
    const record = {
      eventUid: 'ev_' + crypto.randomUUID(),
      configId: sanitizeConfigId(configId || 'default'),
      eventType: String(eventType || 'message').slice(0, 40),
      sessionId: String(sessionId || '').slice(0, 128),
      meta: meta && typeof meta === 'object' ? meta : {},
      createdAt: new Date().toISOString()
    };

    if (this.dbReady && this.pool) {
      await this.pool.query(
        'INSERT INTO ec_analytics_events (config_id, event_type, session_id, meta_json, created_at) VALUES ($1,$2,$3,$4::jsonb,$5)',
        [record.configId, record.eventType, record.sessionId, JSON.stringify(record.meta), record.createdAt]
      ).catch(() => {});
      return;
    }

    const list = readJsonFile(this.file('analytics.json'), []);
    list.push(record);
    writeJsonAtomic(this.file('analytics.json'), list.slice(-5000));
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

    const events = (this.dbReady && this.pool
      ? (await this.pool.query(
          `SELECT config_id AS "configId", event_type AS "eventType", session_id AS "sessionId", created_at AS "createdAt"
           FROM ec_analytics_events WHERE created_at >= $1::timestamptz ORDER BY created_at DESC LIMIT 5000`,
          [cutoff]
        )).rows
      : readJsonFile(this.file('analytics.json'), []).filter(e => e.createdAt >= cutoff)
    ).filter(filterScope);

    const leads = (await this.listLeads({ configId: cid, allowedConfigIds })).filter(l => l.createdAt >= cutoff);
    const unanswered = (await this.listUnanswered({ configId: cid, allowedConfigIds, status: 'open' }));
    const feedback = (await this.listFeedback({ configId: cid, allowedConfigIds })).filter(f => f.createdAt >= cutoff);

    const uniqueSessions = new Set(events.map(e => e.sessionId).filter(Boolean));
    const messagesReceived = events.filter(e => e.eventType === 'message').length;
    const handoffRequests = events.filter(e => e.eventType === 'handoff').length;
    const aiReplies = events.filter(e => e.eventType === 'ai_reply').length;
    const fallbackReplies = events.filter(e => e.eventType === 'fallback_reply').length;

    return {
      periodDays: Math.max(1, Number(days) || 30),
      totalConversations: uniqueSessions.size,
      uniqueSessions: uniqueSessions.size,
      messagesReceived,
      leadsCaptured: leads.length,
      unansweredCount: unanswered.reduce((sum, u) => sum + (Number(u.count) || 1), 0),
      unansweredTopics: unanswered.length,
      handoffRequests,
      aiReplies,
      fallbackReplies,
      feedbackUp: feedback.filter(f => f.rating === 'up').length,
      feedbackDown: feedback.filter(f => f.rating === 'down').length,
      recentLeads: leads.slice(0, 5),
      topUnanswered: unanswered.slice(0, 5),
      storageMode: this.mode
    };
  }

  // -------------------------------------------------------------------
  // Persistent Connector Definitions & Business Profiles (Postgres / Local)
  // -------------------------------------------------------------------

  async listConnectorDefs() {
    if (this.mode === 'postgres' && this.pool) {
      const { rows } = await this.pool.query(
        'SELECT definition_json FROM ec_connectors ORDER BY priority DESC, updated_at DESC'
      );
      return rows.map(r => r.definition_json).filter(Boolean);
    }
    const file = path.join(this.storeDir || this.dataDir || STORE_DIR, 'connectors.json');
    if (!fs.existsSync(file)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async saveConnectorDef(def) {
    if (this.mode === 'postgres' && this.pool) {
      await this.pool.query(
        `INSERT INTO ec_connectors (id, config_id, source_key, version, priority, definition_json, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET
           config_id = EXCLUDED.config_id,
           source_key = EXCLUDED.source_key,
           version = EXCLUDED.version,
           priority = EXCLUDED.priority,
           definition_json = EXCLUDED.definition_json,
           updated_at = NOW()`,
        [
          String(def.id),
          String(def.configId || 'default'),
          String(def.sourceKey || ''),
          Number(def.version) || 1,
          Number(def.priority) || 0,
          JSON.stringify(def)
        ]
      );
      return def;
    }
    const dir = this.storeDir || this.dataDir || STORE_DIR;
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'connectors.json');
    const list = await this.listConnectorDefs();
    const idx = list.findIndex(d => d.id === def.id);
    if (idx === -1) list.push(def);
    else list[idx] = def;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return def;
  }

  async deleteConnectorDef(id) {
    if (this.mode === 'postgres' && this.pool) {
      const res = await this.pool.query('DELETE FROM ec_connectors WHERE id = $1', [String(id)]);
      return res.rowCount > 0;
    }
    const file = path.join(this.storeDir || this.dataDir || STORE_DIR, 'connectors.json');
    if (!fs.existsSync(file)) return false;
    const list = await this.listConnectorDefs();
    const next = list.filter(d => d.id !== id);
    if (next.length === list.length) return false;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return true;
  }

  async getBusinessProfile(configId) {
    const safe = String(configId || 'default').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (this.mode === 'postgres' && this.pool) {
      const { rows } = await this.pool.query(
        'SELECT profile_json FROM ec_business_profiles WHERE config_id = $1',
        [safe]
      );
      return rows[0]?.profile_json || null;
    }
    const file = path.join(this.storeDir || this.dataDir || STORE_DIR, 'profiles', `${safe}.json`);
    if (!fs.existsSync(file)) return null;
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  }

  async saveBusinessProfile(configId, profile) {
    const safe = String(configId || 'default').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (this.mode === 'postgres' && this.pool) {
      await this.pool.query(
        `INSERT INTO ec_business_profiles (config_id, version, profile_json, updated_at)
         VALUES ($1, $2, $3::jsonb, NOW())
         ON CONFLICT (config_id) DO UPDATE SET
           version = EXCLUDED.version,
           profile_json = EXCLUDED.profile_json,
           updated_at = NOW()`,
        [safe, Number(profile.version) || 1, JSON.stringify(profile)]
      );
      return profile;
    }
    const dir = path.join(this.storeDir || this.dataDir || STORE_DIR, 'profiles');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${safe}.json`);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(profile, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return profile;
  }

  async deleteBusinessProfile(configId) {
    const safe = String(configId || 'default').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (this.mode === 'postgres' && this.pool) {
      const res = await this.pool.query('DELETE FROM ec_business_profiles WHERE config_id = $1', [safe]);
      return res.rowCount > 0;
    }
    const file = path.join(this.storeDir || this.dataDir || STORE_DIR, 'profiles', `${safe}.json`);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  }

  async getStorageSummary() {
    await this.ensureReady();
    if (this.dbReady && this.pool) {
      const count = async tbl => Number((await this.pool.query(`SELECT COUNT(*)::int AS n FROM ${tbl}`)).rows[0]?.n || 0);
      return {
        mode: 'postgres',
        connected: true,
        persistentConfirmed: true,
        counts: {
          configs: await count('ec_configs'),
          configVersions: await count('ec_config_versions'),
          connectors: await count('ec_connectors'),
          businessProfiles: await count('ec_business_profiles'),
          leads: await count('ec_leads'),
          conversations: await count('ec_conversations'),
          unanswered: await count('ec_unanswered'),
          feedback: await count('ec_feedback'),
          analyticsEvents: await count('ec_analytics_events')
        },
        capabilities: this.getCapabilities()
      };
    }
    const configsMap = this.loadLocalConfigsMap();
    const profilesDir = path.join(this.dataDir, 'profiles');
    return {
      mode: 'local-json',
      connected: true,
      dataDir: this.dataDir,
      persistentConfirmed: false,
      counts: {
        configs: Object.keys(configsMap).length,
        connectors: readJsonFile(this.file('connectors.json'), []).length,
        businessProfiles: fs.existsSync(profilesDir) ? fs.readdirSync(profilesDir).filter(f => f.endsWith('.json')).length : 0,
        leads: this.loadLocalLeads().length,
        conversations: readJsonFile(this.file('conversations.json'), []).length,
        unanswered: readJsonFile(this.file('unanswered.json'), []).length,
        feedback: readJsonFile(this.file('feedback.json'), []).length,
        analyticsEvents: readJsonFile(this.file('analytics.json'), []).length
      },
      capabilities: this.getCapabilities()
    };
  }

  async exportAll({ allowedConfigIds = null } = {}) {
    await this.ensureReady();
    const allow = Array.isArray(allowedConfigIds) ? new Set(allowedConfigIds) : null;
    const byScope = row => !allow || allow.has(row.configId || row.id);
    if (this.dbReady && this.pool) {
      const cfgRows = (await this.pool.query('SELECT id, is_demo, draft_json, published_json, version, status, updated_at, published_at FROM ec_configs ORDER BY id ASC')).rows;
      const verRows = (await this.pool.query('SELECT config_id, version, config_json, note, published_at FROM ec_config_versions ORDER BY config_id ASC, version ASC')).rows;
      const verByCfg = new Map();
      for (const v of verRows) {
        if (allow && !allow.has(v.config_id)) continue;
        if (!verByCfg.has(v.config_id)) verByCfg.set(v.config_id, []);
        verByCfg.get(v.config_id).push({ version: Number(v.version), config: v.config_json, note: v.note || '', publishedAt: v.published_at || null });
      }
      const configs = cfgRows.filter(r => !allow || allow.has(r.id)).map(r => ({
        id: r.id, isDemo: Boolean(r.is_demo), draft: r.draft_json || null, published: r.published_json || null,
        version: Number(r.version) || 1, status: r.status, updatedAt: r.updated_at, publishedAt: r.published_at,
        versions: verByCfg.get(r.id) || []
      }));
      const leads = (await this.pool.query('SELECT id, config_id AS "configId", name, email, phone, message, preferred_contact AS "preferredContact", status, notes, session_id AS "sessionId", page_url AS "pageUrl", consent_given AS "consentGiven", notification_status AS "notificationStatus", created_at AS "createdAt", updated_at AS "updatedAt" FROM ec_leads ORDER BY created_at DESC')).rows.filter(byScope);
      const conversations = (await this.pool.query('SELECT session_id AS "sessionId", config_id AS "configId", messages_json AS messages, resolved, message_count AS "messageCount", created_at AS "createdAt", updated_at AS "updatedAt" FROM ec_conversations ORDER BY updated_at DESC')).rows.filter(byScope);
      const unanswered = (await this.pool.query('SELECT id, config_id AS "configId", topic_key AS "topicKey", sample_question AS "sampleQuestion", count, status, first_seen_at AS "firstSeenAt", last_seen_at AS "lastSeenAt" FROM ec_unanswered ORDER BY count DESC')).rows.filter(byScope);
      const feedback = (await this.pool.query('SELECT id, config_id AS "configId", session_id AS "sessionId", message_id AS "messageId", rating, comment, created_at AS "createdAt" FROM ec_feedback ORDER BY created_at DESC')).rows.filter(byScope);
      const analyticsEvents = (await this.pool.query('SELECT id, config_id AS "configId", event_type AS "eventType", session_id AS "sessionId", meta_json AS meta, created_at AS "createdAt" FROM ec_analytics_events ORDER BY id ASC')).rows.filter(byScope);
      const connectors = (await this.listConnectorDefs()).filter(byScope);
      const businessProfiles = (await this.pool.query('SELECT config_id AS "configId", version, profile_json AS profile, updated_at AS "updatedAt" FROM ec_business_profiles ORDER BY config_id ASC')).rows.filter(byScope);
      const counts = {
        configs: configs.length,
        configVersions: configs.reduce((s, c) => s + c.versions.length, 0),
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
          storageMode: 'postgres',
          counts,
          sha256
        },
        exportedAt,
        storageMode: 'postgres',
        counts,
        ...payload
      };
    }

    const configsMap = this.loadLocalConfigsMap();
    const configs = Object.entries(configsMap)
      .filter(([id]) => !allow || allow.has(id))
      .map(([id, rec]) => ({
        id,
        isDemo: Boolean(rec?.isDemo || rec?.published?.isDemo || rec?.draft?.isDemo),
        draft: rec?.draft || null,
        published: rec?.published || null,
        version: Number(rec?.version) || 1,
        status: rec?.status || (rec?.published ? 'published' : 'draft'),
        updatedAt: rec?.updatedAt || null,
        publishedAt: rec?.publishedAt || null,
        versions: Array.isArray(rec?.versions) ? rec.versions : []
      }));
    const leads = this.loadLocalLeads().filter(byScope);
    const conversations = readJsonFile(this.file('conversations.json'), []).filter(byScope);
    const unanswered = readJsonFile(this.file('unanswered.json'), []).filter(byScope);
    const feedback = readJsonFile(this.file('feedback.json'), []).filter(byScope);
    const analyticsEvents = readJsonFile(this.file('analytics.json'), []).filter(byScope);
    const connectors = readJsonFile(this.file('connectors.json'), []).filter(byScope);
    const profilesDir = path.join(this.dataDir, 'profiles');
    const businessProfiles = fs.existsSync(profilesDir)
      ? fs.readdirSync(profilesDir)
          .filter(f => f.endsWith('.json'))
          .map(f => ({ configId: f.replace(/\.json$/i, ''), profile: readJsonFile(path.join(profilesDir, f), null) }))
          .filter(bp => bp.profile && byScope(bp))
      : [];
    const counts = {
      configs: configs.length,
      configVersions: configs.reduce((s, c) => s + c.versions.length, 0),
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

  async deleteBusinessData(configId) {
    await this.ensureReady();
    const id = sanitizeConfigId(configId);
    if (id === 'default') throw new Error('The default configuration cannot be deleted.');
    if (this.dbReady && this.pool) {
      const del = async (tbl, col = 'config_id') => (await this.pool.query(`DELETE FROM ${tbl} WHERE ${col} = $1`, [id])).rowCount;
      return {
        ok: true,
        configId: id,
        deleted: {
          configs: await del('ec_configs', 'id'),
          leads: await del('ec_leads'),
          conversations: await del('ec_conversations'),
          unanswered: await del('ec_unanswered'),
          feedback: await del('ec_feedback'),
          analyticsEvents: await del('ec_analytics_events'),
          connectors: await del('ec_connectors'),
          profiles: await del('ec_business_profiles')
        }
      };
    }
    const deleted = {
      configs: (await this.deleteWidgetConfig(id)) ? 1 : 0,
      profiles: (await this.deleteBusinessProfile(id)) ? 1 : 0
    };
    const filterOut = name => {
      const list = readJsonFile(this.file(name), []);
      const next = list.filter(x => x.configId !== id);
      writeJsonAtomic(this.file(name), next);
      return list.length - next.length;
    };
    deleted.leads = filterOut('leads.json');
    deleted.conversations = filterOut('conversations.json');
    deleted.unanswered = filterOut('unanswered.json');
    deleted.feedback = filterOut('feedback.json');
    deleted.analyticsEvents = filterOut('analytics.json');
    deleted.connectors = filterOut('connectors.json');
    return { ok: true, configId: id, deleted };
  }

  async backup() {
    throw new Error(`Online backup() is built in for STORAGE_MODE=sqlite. For "${this.mode}", use pg_dump / managed snapshots (postgres) or copy your data directory (local-json).`);
  }
}

module.exports = {
  StorageAdapter,
  notifyLeadWebhook,
  normalizeTopicKey,
  redactPii,
  LEGACY_LEADS_FILE,
  STORE_DIR
};
