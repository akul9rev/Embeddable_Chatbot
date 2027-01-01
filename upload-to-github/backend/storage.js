'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { loadConfig, listConfigs, saveConfig: saveLocalConfig, sanitizeConfigId } = require('./config-store');

const LEADS_FILE = path.join(__dirname, '..', 'data', 'leads.json');

function shouldUseSsl(connectionString) {
  if (process.env.DATABASE_SSL === 'false') return false;
  if (process.env.DATABASE_SSL === 'true') return { rejectUnauthorized: false };
  try {
    const host = new URL(connectionString).hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1') return false;
  } catch {
    // ignore
  }
  return { rejectUnauthorized: false };
}

class StorageAdapter {
  constructor() {
    const rawDbUrl = (process.env.DATABASE_URL || '').trim();
    this.databaseUrl = rawDbUrl && !rawDbUrl.includes('your_database_url') ? rawDbUrl : '';
    this.pool = null;
    this.dbReady = false;
    this.initPromise = null;
    this.mode = this.databaseUrl ? 'postgres' : 'local-json';
  }

  async init() {
    if (!this.databaseUrl) return;
    if (this.dbReady) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        this.pool = new Pool({
          connectionString: this.databaseUrl,
          ssl: shouldUseSsl(this.databaseUrl),
          max: 5,
          idleTimeoutMillis: 30000,
          connectionTimeoutMillis: 5000
        });

        await this.pool.query(`
          CREATE TABLE IF NOT EXISTS ec_leads (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            email TEXT NOT NULL,
            message TEXT NOT NULL DEFAULT '',
            config_id TEXT NOT NULL DEFAULT 'default',
            session_id TEXT NOT NULL DEFAULT '',
            page_url TEXT NOT NULL DEFAULT '',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
        `);

        await this.pool.query(`
          CREATE TABLE IF NOT EXISTS ec_configs (
            id TEXT PRIMARY KEY,
            config_json JSONB NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
        `);

        this.dbReady = true;
        this.mode = 'postgres';
      } catch (error) {
        console.error('PostgreSQL initialization failed; falling back to local JSON storage:', error.message);
        if (this.pool) {
          await this.pool.end().catch(() => {});
          this.pool = null;
        }
        this.dbReady = false;
        this.mode = 'local-json';
      } finally {
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  async close() {
    if (this.pool) {
      await this.pool.end().catch(() => {});
      this.pool = null;
      this.dbReady = false;
    }
  }

  // ---------- Local JSON helpers ----------

  readLocalLeads() {
    if (!fs.existsSync(LEADS_FILE)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(LEADS_FILE, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  writeLocalLeads(leads) {
    const dir = path.dirname(LEADS_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpFile = `${LEADS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(leads, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpFile, LEADS_FILE);
  }

  // ---------- Leads ----------

  async saveLead(lead) {
    if (this.databaseUrl && !this.dbReady) {
      await this.init();
    }

    if (this.dbReady && this.pool) {
      await this.pool.query(
        `INSERT INTO ec_leads (id, name, email, message, config_id, session_id, page_url, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          lead.id,
          lead.name,
          lead.email,
          lead.message || '',
          lead.configId || 'default',
          lead.sessionId || '',
          lead.pageUrl || '',
          lead.createdAt
        ]
      );
      return lead;
    }

    const leads = this.readLocalLeads();
    leads.push(lead);
    this.writeLocalLeads(leads);
    return lead;
  }

  async listLeads() {
    if (this.databaseUrl && !this.dbReady) {
      await this.init();
    }

    if (this.dbReady && this.pool) {
      const result = await this.pool.query(
        `SELECT id, name, email, message, config_id AS "configId", session_id AS "sessionId",
                page_url AS "pageUrl", created_at AS "createdAt"
         FROM ec_leads
         ORDER BY created_at DESC
         LIMIT 500`
      );
      return result.rows.map(row => ({
        ...row,
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt
      }));
    }

    return this.readLocalLeads();
  }

  async deleteLead(leadId) {
    const id = String(leadId || '').trim();
    if (!id) return false;

    if (this.databaseUrl && !this.dbReady) {
      await this.init();
    }

    if (this.dbReady && this.pool) {
      const result = await this.pool.query('DELETE FROM ec_leads WHERE id = $1', [id]);
      return result.rowCount > 0;
    }

    const leads = this.readLocalLeads();
    const next = leads.filter(l => l.id !== id);
    if (next.length === leads.length) return false;
    this.writeLocalLeads(next);
    return true;
  }

  // ---------- Configs ----------

  async listWidgetConfigs() {
    const fileConfigs = listConfigs();
    if (this.databaseUrl && !this.dbReady) {
      await this.init();
    }
    if (!this.dbReady || !this.pool) {
      return fileConfigs;
    }

    const map = new Map(fileConfigs.map(c => [c.id, c]));
    const result = await this.pool.query('SELECT id, config_json FROM ec_configs ORDER BY id ASC');
    for (const row of result.rows) {
      const data = row.config_json || {};
      map.set(row.id, {
        id: data.id || row.id,
        title: data.title || row.id,
        businessName: data.businessName || data.title || row.id,
        position: data.position || 'bottom-right',
        primaryColor: data.primaryColor || '#18181b',
        secondaryColor: data.secondaryColor || '#3f3f46'
      });
    }
    return [...map.values()];
  }

  async getWidgetConfig(rawId = 'default') {
    const id = sanitizeConfigId(rawId);
    if (this.databaseUrl && !this.dbReady) {
      await this.init();
    }
    if (this.dbReady && this.pool) {
      const result = await this.pool.query('SELECT config_json FROM ec_configs WHERE id = $1', [id]);
      if (result.rows.length > 0 && result.rows[0].config_json) {
        return { ...result.rows[0].config_json, id };
      }
    }
    return loadConfig(id);
  }

  async saveWidgetConfig(rawId, configData) {
    const id = sanitizeConfigId(rawId);
    if (this.databaseUrl && !this.dbReady) {
      await this.init();
    }
    if (this.dbReady && this.pool) {
      const clean = { ...configData, id };
      await this.pool.query(
        `INSERT INTO ec_configs (id, config_json, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET config_json = EXCLUDED.config_json, updated_at = NOW()`,
        [id, JSON.stringify(clean)]
      );
      return clean;
    }
    return saveLocalConfig(rawId, configData);
  }
}

async function notifyLeadWebhook(lead, options = {}) {
  const webhookUrl = String(options.webhookUrl || process.env.LEAD_WEBHOOK_URL || '').trim();
  if (!webhookUrl) return { sent: false, reason: 'not_configured' };

  let parsed;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    return { sent: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { sent: false, reason: 'unsupported_protocol' };
  }

  const fetchFn = options.fetchFn || global.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetchFn(parsed.toString(), {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'lead.created',
        text: `New chatbot lead (${lead.configId}): ${lead.name} <${lead.email}>${lead.message ? ` — ${lead.message}` : ''}`,
        lead
      })
    });
    return { sent: res.ok, status: res.status };
  } catch (error) {
    console.error('Lead webhook delivery failed:', error.message);
    return { sent: false, reason: 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  StorageAdapter,
  notifyLeadWebhook,
  LEADS_FILE
};
