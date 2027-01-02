'use strict';

/**
 * Shared Storage Contract Suite (v4.0).
 * Runs the EXACT same contract assertions across BOTH `local-json` AND real `node:sqlite`,
 * plus migration verification, backup/integrity checks, fail-closed production guards,
 * and a real HTTP server restart persistence check under `STORAGE_MODE=sqlite`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { StorageAdapter } = require('../backend/storage');
const { SqliteStorageAdapter } = require('../backend/storage/sqlite-storage');
const { migrateJsonDirToAdapter } = require('../backend/storage/migration-tool');
const { recommendStorage } = require('../backend/storage/storage-recommender');

function runSharedStorageContract(label, factory) {
  describe(`Storage Contract — ${label}`, () => {
    it('supports config draft/publish/versioning/rollback, leads+dedupe, conversations+retention, unanswered, feedback, connectors, profiles, export, and business deletion', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ec-store-${label}-`));
      const adapter = factory(tmpDir);
      try {
        await adapter.init();
        const hc = await adapter.healthCheck();
        assert.equal(hc.ok, true);
        assert.equal(hc.mode, label);

        // 1. Draft -> publish v1 -> publish v2 -> rollback v1
        await adapter.saveDraftConfig('acme', { businessName: 'Acme Draft', title: 'Acme v0', primaryColor: '#111111' });
        const pub1 = await adapter.publishWidgetConfig('acme', { businessName: 'Acme v1', title: 'Acme One', primaryColor: '#18181b' }, 'Initial');
        assert.equal(pub1.businessName, 'Acme v1');
        const pub2 = await adapter.publishWidgetConfig('acme', { businessName: 'Acme v2', title: 'Acme Two', primaryColor: '#0f766e' }, 'Rebrand');
        assert.ok(pub2.version > pub1.version);
        const rolled = await adapter.rollbackWidgetConfig('acme', pub1.version);
        assert.equal(rolled.businessName, 'Acme v1');

        // 2. Leads CRUD + dedupe + tenant isolation
        const lA = await adapter.saveLead({ id: 'lead_a', configId: 'acme', name: 'Asha', email: 'asha@example.com', consentGiven: true, message: 'Hi' });
        const lB = await adapter.saveLead({ id: 'lead_b', configId: 'other', name: 'Vikram', email: 'vikram@example.com', consentGiven: true, message: 'Yo' });
        const dup = await adapter.findDuplicateLead('acme', 'asha@example.com', 60_000);
        assert.equal(dup?.id, lA.id);
        const acmeLeads = await adapter.listLeads({ allowedConfigIds: ['acme'] });
        assert.equal(acmeLeads.length, 1);
        assert.equal(acmeLeads[0].id, lA.id);
        const upd = await adapter.updateLead(lA.id, { status: 'qualified', notes: 'Called back' });
        assert.equal(upd.status, 'qualified');
        assert.equal(upd.notes, 'Called back');
        assert.equal(await adapter.deleteLead(lB.id, ['acme']), false, 'Cross-tenant delete must be blocked');

        // 3. Conversations + retention cleanup
        const oldIso = new Date(Date.now() - 45 * 86400000).toISOString();
        await adapter.saveConversation({ id: 'sess_old', configId: 'acme', messages: [{ role: 'user', content: 'old' }], createdAt: oldIso, lastActivity: oldIso });
        await adapter.saveConversation({ id: 'sess_new', configId: 'acme', messages: [{ role: 'user', content: 'fresh' }], lastActivity: new Date().toISOString() });
        await adapter.pruneExpiredConversations(30);
        const convs = await adapter.listConversations({ configId: 'acme' });
        assert.equal(convs.length, 1);
        assert.equal(convs[0].sessionId, 'sess_new');

        // 4. Unanswered upsert + status + feedback + analytics overview
        const u1 = await adapter.recordUnanswered('acme', 'Do you offer gift wrapping service?');
        const u2 = await adapter.recordUnanswered('acme', 'Do you offer gift wrapping service?');
        assert.equal(u1.id, u2.id);
        assert.equal(u2.count, 2);
        await adapter.saveFeedback({ configId: 'acme', sessionId: 'sess_new', rating: 'up' });
        await adapter.recordEvent('acme', 'message', 'sess_new', {});
        const ov = await adapter.getOverviewMetrics({ configId: 'acme', days: 30 });
        assert.equal(ov.leadsCaptured, 1);
        assert.equal(ov.messagesReceived, 1);
        assert.equal(ov.feedbackUp, 1);

        // 5. Connectors & Business Profiles
        await adapter.saveConnectorDef({ id: 'conn_1', configId: 'acme', type: 'json', name: 'Catalog', priority: 10, version: 1 });
        assert.equal((await adapter.listConnectorDefs()).length, 1);
        await adapter.saveBusinessProfile('acme', { version: 2, businessType: 'retail' });
        assert.equal((await adapter.getBusinessProfile('acme')).businessType, 'retail');

        // 6. Summary & Scoped Export
        const sum = await adapter.getStorageSummary();
        assert.equal(sum.mode, label);
        assert.ok(sum.counts.leads >= 2);
        const exp = await adapter.exportAll({ allowedConfigIds: ['acme'] });
        assert.equal(exp.leads.length, 1);

        // 7. Complete business deletion leaves other tenant untouched
        const delRes = await adapter.deleteBusinessData('acme');
        assert.equal(delRes.ok, true);
        assert.equal((await adapter.listLeads({ configId: 'acme' })).length, 0);
        assert.equal((await adapter.listLeads({ configId: 'other' })).length, 1);
      } finally {
        await adapter.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
}

runSharedStorageContract('local-json', dir => new StorageAdapter({ mode: 'local-json', storeDir: dir }));
runSharedStorageContract('sqlite', dir => new SqliteStorageAdapter({ storeDir: dir, persistentConfirmed: true }));

describe('v4.0 SQLite Backup, Migration, Persistence Guards & Recommendations', () => {
  it('migrates JSON store -> SQLite with exact verification while preserving original JSON files, and creates integrity-checked backups', async () => {
    const jsonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-mig-src-'));
    const sqliteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-mig-dst-'));
    const jsonStore = new StorageAdapter({ mode: 'local-json', storeDir: jsonDir });
    const sqliteStore = new SqliteStorageAdapter({ storeDir: sqliteDir, persistentConfirmed: true });

    try {
      await jsonStore.init();
      await sqliteStore.init();

      await jsonStore.publishWidgetConfig('bakery', { businessName: 'Golden Crust', title: 'Bakery Bot' }, 'Init');
      await jsonStore.saveLead({ id: 'l_mig_1', configId: 'bakery', name: 'Meera', email: 'meera@example.com', consentGiven: true });
      await jsonStore.saveConnectorDef({ id: 'c_mig_1', configId: 'bakery', type: 'json', name: 'Menu', priority: 5, version: 1 });
      await jsonStore.saveBusinessProfile('bakery', { version: 1, businessType: 'restaurant' });

      const dry = await migrateJsonDirToAdapter({ sourceDir: jsonDir, targetAdapter: sqliteStore, dryRun: true });
      assert.equal(dry.verified, true);
      assert.equal(dry.counts.leads.migrated, 0);

      const report = await migrateJsonDirToAdapter({ sourceDir: jsonDir, targetAdapter: sqliteStore });
      assert.equal(report.verified, true, JSON.stringify(report));
      assert.equal(report.originalFilesPreserved, true);
      assert.equal(fs.existsSync(path.join(jsonDir, 'leads.json')), true, 'Original JSON must never be deleted');
      assert.equal((await sqliteStore.listLeads({ configId: 'bakery' })).length, 1);
      assert.equal((await sqliteStore.getBusinessProfile('bakery')).businessType, 'restaurant');

      // Real SQLite online backup + PRAGMA integrity_check
      const bk = await sqliteStore.backup(path.join(sqliteDir, 'backup.sqlite'));
      assert.equal(bk.ok, true);
      assert.equal(bk.integrity, 'ok');
      assert.ok(bk.sizeBytes > 0);
    } finally {
      await jsonStore.close();
      await sqliteStore.close();
      fs.rmSync(jsonDir, { recursive: true, force: true });
      fs.rmSync(sqliteDir, { recursive: true, force: true });
    }
  });

  it('refuses unconfirmed SQLite when REQUIRE_PERSISTENT_DB=true and fails closed when Postgres is unreachable with requirePersistent', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-guard-'));
    try {
      const sq = new SqliteStorageAdapter({ storeDir: tmpDir, requirePersistent: true, persistentConfirmed: false });
      await assert.rejects(() => sq.init(), /SQLITE_PERSISTENT_CONFIRMED/i);

      const pg = new StorageAdapter({
        mode: 'postgres',
        databaseUrl: 'postgres://invalid:invalid@127.0.0.1:1/nonexistent',
        requirePersistent: true,
        storeDir: tmpDir
      });
      await assert.rejects(() => pg.init(), /Persistent PostgreSQL initialization failed/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists leads & published configs across real HTTP server restarts under STORAGE_MODE=sqlite', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-sq-srv-'));
    const serverPath = path.join(__dirname, '..', 'backend', 'server.js');
    const adminH = { 'Content-Type': 'application/json', 'X-Admin-Key': 'sq-test-key' };

    const spawnServer = async port => {
      const child = spawn(process.execPath, [serverPath], {
        env: {
          ...process.env,
          PORT: String(port),
          STORE_DIR: tmpDir,
          STORAGE_MODE: 'sqlite',
          SQLITE_PERSISTENT_CONFIRMED: 'true',
          REQUIRE_PERSISTENT_DB: 'true',
          ADMIN_API_KEY: 'sq-test-key'
        },
        stdio: 'pipe'
      });
      const base = `http://127.0.0.1:${port}`;
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('SQLite server timeout')), 12000);
        const poll = async () => {
          try { if ((await fetch(`${base}/api/health`)).ok) { clearTimeout(t); resolve(); return; } } catch {}
          setTimeout(poll, 120);
        };
        child.once('exit', code => { clearTimeout(t); reject(new Error(`Exited early ${code}`)); });
        poll();
      });
      return { child, base };
    };

    const p1 = 48000 + Math.floor(Math.random() * 400);
    const s1 = await spawnServer(p1);
    try {
      const h1 = await (await fetch(`${s1.base}/api/health`)).json();
      assert.equal(h1.storage, 'sqlite');
      const leadRes = await fetch(`${s1.base}/api/leads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: 'default', name: 'Riya', email: 'riya@example.com', consentGiven: true, message: 'Persist me' })
      });
      assert.equal(leadRes.status, 201);
      const stSum = await (await fetch(`${s1.base}/api/admin/storage/summary`, { headers: adminH })).json();
      assert.equal(stSum.success, true);
      assert.equal(stSum.storage.mode, 'sqlite');
      assert.equal(stSum.storage.journalMode, 'wal');
      assert.ok(stSum.storage.counts.leads >= 1);
      const bk = await (await fetch(`${s1.base}/api/admin/storage/backup`, { method: 'POST', headers: adminH })).json();
      assert.equal(bk.success, true);
      assert.equal(bk.integrity, 'ok');
    } finally {
      s1.child.kill();
      await new Promise(r => s1.child.once('exit', r));
    }

    // Restart completely fresh server process pointing at same SQLite store
    const p2 = p1 + 1;
    const s2 = await spawnServer(p2);
    try {
      const leads = await (await fetch(`${s2.base}/api/admin/leads`, { headers: adminH })).json();
      assert.equal(leads.count, 1);
      assert.equal(leads.leads[0].email, 'riya@example.com');
    } finally {
      s2.child.kill();
      await new Promise(r => s2.child.once('exit', r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('produces honest storage recommendations across environments', () => {
    assert.equal(recommendStorage({ existingDb: 'supabase' }).recommendedMode, 'postgres');
    assert.equal(recommendStorage({ hosting: 'render-free' }).recommendedMode, 'postgres');
    assert.equal(recommendStorage({ hosting: 'vps', hasPersistentVolume: true }).recommendedMode, 'sqlite');
    assert.match(recommendStorage({ existingDb: 'mongodb' }).reason, /planned/i);
  });
});
