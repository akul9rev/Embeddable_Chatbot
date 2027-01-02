'use strict';

/**
 * Permanent v4.1 Acceptance & Audit Follow-Up Suite (from commit 4748178 audit).
 * Covers ALL 13 findings:
 *   1. Repeated migration never overwrites newer destination config or lead notes.
 *   2. Duplicate source identifiers rejected before writing.
 *   3. Atomic migration rollback + trustworthy dry-run on malformed records.
 *   4. Historical conversations preserved during migration (or reported in excludedByPolicy).
 *   5. Complete field-level reconciliation.
 *   6. Configurable LEGACY_STORE_DIR migration source.
 *   7. Explicit UNSUPPORTED_OPERATION error when Postgres lacks atomic import helpers.
 *   8. Repeated backup restoration after deleteBusinessData() preserves analytics events!
 *   9. Empty / incomplete / tampered backup snapshots rejected loudly.
 *  10. Currency-aware SQLite search & aggregate (mixed currency refused, ambiguous flagged incomplete).
 *  11. Dashboard SQLite form exposes SKU/ID, searchable columns & currency column.
 *  12. Server-issued X-Session-Token ownership verification on GET/DELETE /api/chat/history/:sessionId.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { SqliteStorageAdapter } = require('../backend/storage/sqlite-storage');
const { migrateJsonDirToAdapter } = require('../backend/storage/migration-tool');
const { SqliteConnector } = require('../backend/connectors/sqlite-connector');

describe('v4.1 Phase 1 & 2 — Conflict-Safe Atomic Migration, Backup Manifest & Dedupe Lifecycle', () => {
  it('#1 & #5: Repeated migration preserves newer destination config and lead follow-up notes', async () => {
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v41-src-'));
    const dstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v41-dst-'));
    const sq = new SqliteStorageAdapter({ storeDir: dstDir, persistentConfirmed: true });
    try {
      await sq.init();
      fs.writeFileSync(path.join(srcDir, 'configs.json'), JSON.stringify({
        shop: {
          id: 'shop', status: 'published', version: 2,
          published: { id: 'shop', title: 'Old Source V2', businessName: 'Shop', version: 2, status: 'published' },
          versions: [
            { version: 1, config: { id: 'shop', title: 'Old V1', businessName: 'Shop', version: 1 }, note: 'v1' },
            { version: 2, config: { id: 'shop', title: 'Old Source V2', businessName: 'Shop', version: 2 }, note: 'v2' }
          ]
        }
      }));
      fs.writeFileSync(path.join(srcDir, 'leads.json'), JSON.stringify([
        { id: 'lead_1', configId: 'shop', name: 'Asha', email: 'asha@example.com', consentGiven: true, status: 'new', notes: '' }
      ]));

      const first = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.equal(first.verified, true, JSON.stringify(first));

      // Edit destination directly after first migration
      await sq.publishWidgetConfig('shop', { id: 'shop', title: 'Newer Dest V3', businessName: 'Shop' }, 'Live edit');
      await sq.updateLead('lead_1', { status: 'contacted', notes: 'Called customer back' });

      // Repeat original migration — MUST preserve newer destination config & lead notes!
      const second = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.equal(second.verified, true, JSON.stringify(second));
      assert.ok(second.conflicts.some(c => c.type === 'config' && c.id === 'shop'));
      assert.ok(second.conflicts.some(c => c.type === 'lead' && c.id === 'lead_1'));

      const cfg = await sq.getWidgetConfig('shop');
      assert.equal(cfg.title, 'Newer Dest V3');
      const lead = (await sq.listLeads({ configId: 'shop' }))[0];
      assert.equal(lead.notes, 'Called customer back');
      assert.equal(lead.status, 'contacted');
    } finally {
      await sq.close();
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
  });

  it('#2 & #3: Rejects duplicate source IDs, catches malformed individual records in dry-run, and leaves zero partial writes on failure', async () => {
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v41-bad-'));
    const dstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v41-baddst-'));
    const sq = new SqliteStorageAdapter({ storeDir: dstDir, persistentConfirmed: true });
    try {
      await sq.init();
      fs.writeFileSync(path.join(srcDir, 'configs.json'), JSON.stringify({
        okbiz: { id: 'okbiz', status: 'published', version: 1, published: { id: 'okbiz', title: 'Should Not Persist', businessName: 'OK' }, versions: [] }
      }));
      // Duplicate lead IDs with conflicting data
      fs.writeFileSync(path.join(srcDir, 'leads.json'), JSON.stringify([
        { id: 'dup_1', configId: 'okbiz', name: 'First', email: 'a@example.com' },
        { id: 'dup_1', configId: 'okbiz', name: 'Second', email: 'b@example.com' }
      ]));

      const dupDry = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, dryRun: true });
      assert.equal(dupDry.verified, false);
      assert.ok(dupDry.errors.some(e => /duplicate lead/i.test(e)));

      const dupReal = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.equal(dupReal.verified, false);
      assert.equal((await sq.exportAll()).configs.length, 0, 'Failed migration must leave zero partial writes');

      // Malformed individual lead inside valid JSON array
      fs.writeFileSync(path.join(srcDir, 'leads.json'), JSON.stringify([
        { id: 'bad_lead_no_email', configId: 'okbiz', name: 'Broken' }
      ]));
      const malDry = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, dryRun: true });
      assert.equal(malDry.verified, false);
      assert.ok(malDry.errors.some(e => /missing string "email"/i.test(e)));
    } finally {
      await sq.close();
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
  });

  it('#4 & #7: Preserves historical (>30d) conversations during migration, reports policy exclusions when opted out, and refuses silent Postgres downgrade', async () => {
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v41-hist-'));
    const dstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v41-histdst-'));
    const sq = new SqliteStorageAdapter({ storeDir: dstDir, persistentConfirmed: true });
    try {
      await sq.init();
      const oldIso = new Date(Date.now() - 90 * 86400000).toISOString();
      const newIso = new Date().toISOString();
      fs.writeFileSync(path.join(srcDir, 'conversations.json'), JSON.stringify([
        { sessionId: 'old_s', configId: 'hist', messages: [{ role: 'user', content: 'hi' }], createdAt: oldIso, updatedAt: oldIso },
        { sessionId: 'new_s', configId: 'hist', messages: [{ role: 'user', content: 'yo' }], createdAt: newIso, updatedAt: newIso }
      ]));

      const keepAll = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, preserveExpired: true });
      assert.equal(keepAll.verified, true);
      assert.equal((await sq.listConversations({ configId: 'hist' })).length, 2);

      // Policy exclusion reporting check (dry-run)
      const excl = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, dryRun: true, preserveExpired: false, retentionDays: 30 });
      assert.equal(excl.excludedByPolicy.length, 1);
      assert.equal(excl.excludedByPolicy[0].id, 'old_s');

      // Postgres stub lacking atomic helpers must fail loudly with UNSUPPORTED_OPERATION
      const pgStub = { mode: 'postgres' };
      const pgRes = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: pgStub });
      assert.equal(pgRes.verified, false);
      assert.ok(pgRes.errors.some(e => /UNSUPPORTED_OPERATION/i.test(e)));
    } finally {
      await sq.close();
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
  });

  it('#8 & #9: Rejects empty/tampered backup snapshots and preserves analytics across export -> restore -> delete -> re-restore', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v41-bk-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v41-bk-b-'));
    const sqA = new SqliteStorageAdapter({ storeDir: dirA, persistentConfirmed: true });
    const sqB = new SqliteStorageAdapter({ storeDir: dirB, persistentConfirmed: true });
    try {
      await sqA.init();
      await sqB.init();

      // #9: Empty / incomplete / tampered snapshots MUST throw!
      await assert.rejects(() => sqB.restoreFromExport({}), /Invalid backup snapshot/i);
      await assert.rejects(() => sqB.restoreFromExport({ configs: [] }), /Missing required backup manifest/i);

      await sqA.publishWidgetConfig('restbiz', { id: 'restbiz', businessName: 'Restore Biz', title: 'RB' }, 'v1');
      await sqA.recordEvent('restbiz', 'message', 's1', { ok: true });
      const snap = await sqA.exportAll();
      assert.equal(snap.manifest.format, 'embeddable-chatbot-export');
      assert.equal(snap.manifest.schemaVersion, 1);
      assert.ok(snap.manifest.sha256);

      // Tampered checksum rejected
      const tampered = structuredClone(snap);
      tampered.analyticsEvents[0].eventType = 'tampered';
      await assert.rejects(() => sqB.restoreFromExport(tampered), /checksum mismatch/i);

      // #8: Restore -> Delete -> Re-restore MUST keep analytics event!
      const r1 = await sqB.restoreFromExport(snap);
      assert.equal(r1.ok, true);
      assert.equal((await sqB.exportAll()).analyticsEvents.length, 1);

      await sqB.deleteBusinessData('restbiz');
      assert.equal((await sqB.exportAll()).analyticsEvents.length, 0);

      const r2 = await sqB.restoreFromExport(snap);
      assert.equal(r2.ok, true);
      assert.equal((await sqB.exportAll()).analyticsEvents.length, 1, 'Analytics MUST survive delete + second restore!');
    } finally {
      await sqA.close();
      await sqB.close();
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });
});

describe('v4.1 Phase 3 & 4 — Currency-Aware SQLite, Session Tokens & Legacy Migration Dir', () => {
  it('#10: SQLite enforces currency separation, refuses mixed-currency sums, and flags ambiguous prices as incomplete', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v41-cur-'));
    const dbFile = path.join(tmpDir, 'mixed.sqlite');
    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, currency TEXT, stock INTEGER);
      INSERT INTO items VALUES
        ('A', 'Product A', '799', 'INR', 5),
        ('B', 'Product B', '19', 'USD', 5),
        ('C', 'Product C', '1.499,00', 'INR', 5);
    `);
    seed.close();

    const conn = new SqliteConnector({
      id: 'sq_cur', configId: 'default', capability: 'products',
      allowedFields: ['sku', 'name', 'price', 'currency', 'stock'],
      settings: { _absolutePathInTest: dbFile, allowedTables: ['items'], table: 'items', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price', currencyColumn: 'currency', currency: 'INR', stockColumn: 'stock' }
    });
    try {
      const usdOnly = await conn.search({ currency: 'USD' });
      assert.equal(usdOnly.totalMatched, 1);
      assert.equal(usdOnly.records[0].name, 'Product B');

      const inrUnder1000 = await conn.search({ currency: 'INR', maxPrice: 1000 });
      assert.equal(inrUnder1000.totalMatched, 1);
      assert.equal(inrUnder1000.records[0].name, 'Product A');

      // Mixed-currency SUM without currency filter MUST reject loudly!
      await assert.rejects(() => conn.aggregate({ op: 'sum', field: 'price' }), /MIXED_CURRENCY_AGGREGATION/);

      // INR SUM excludes ambiguous "1.499,00" AND explicitly reports incomplete: true!
      const inrSum = await conn.aggregate({ op: 'sum', field: 'price', currency: 'INR' });
      assert.equal(inrSum.value, 799);
      assert.equal(inrSum.incomplete, true);
      assert.equal(inrSum.excludedUnparseableCount, 1);
      assert.match(inrSum.warning, /ambiguous/i);
    } finally {
      await conn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#6, #11 & #12: Enforces server-issued X-Session-Token on history routes, honors LEGACY_STORE_DIR, and exposes SQLite SKU/search/currency fields in dashboard', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'demo', 'dashboard.html'), 'utf8');
    for (const id of ['cn-sq-sku', 'cn-sq-search', 'cn-sq-currency']) {
      assert.ok(html.includes(`id="${id}"`), `Missing dashboard field ${id}`);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v41-srv-'));
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v41-leg-'));
    fs.writeFileSync(path.join(legacyDir, 'leads.json'), JSON.stringify([
      { id: 'leg_1', configId: 'default', name: 'Legacy', email: 'leg@example.com', consentGiven: true }
    ]));

    const port = 49600 + Math.floor(Math.random() * 300);
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
      env: {
        ...process.env,
        PORT: String(port),
        STORE_DIR: tmpDir,
        LEGACY_STORE_DIR: legacyDir,
        STORAGE_MODE: 'sqlite',
        SQLITE_PERSISTENT_CONFIRMED: 'true',
        REQUIRE_PERSISTENT_DB: 'true',
        ADMIN_API_KEY: 'v41-admin-key'
      },
      stdio: 'pipe'
    });
    const base = `http://127.0.0.1:${port}`;
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout')), 12000);
      const poll = async () => { try { if ((await fetch(`${base}/api/health`)).ok) { clearTimeout(t); resolve(); return; } } catch {} setTimeout(poll, 120); };
      poll();
    });

    try {
      // #12: Session ownership token enforcement
      const chatRes = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: 'default', sessionId: 'sess_v41_tok', message: 'Hello' })
      })).json();
      assert.ok(chatRes.sessionToken, 'Chat must issue sessionToken');

      assert.equal((await fetch(`${base}/api/chat/history/sess_v41_tok?configId=default`)).status, 401);
      assert.equal((await fetch(`${base}/api/chat/history/sess_v41_tok?configId=default`, { headers: { 'X-Session-Token': 'wrong-token' } })).status, 401);
      assert.equal((await fetch(`${base}/api/chat/history/sess_v41_tok?configId=default`, { headers: { 'X-Session-Token': chatRes.sessionToken } })).status, 200);
      assert.equal((await fetch(`${base}/api/chat/history/sess_v41_tok?configId=default`, { method: 'DELETE' })).status, 401);
      assert.equal((await fetch(`${base}/api/chat/history/sess_v41_tok?configId=default`, { method: 'DELETE', headers: { 'X-Session-Token': chatRes.sessionToken } })).status, 200);

      // #6: LEGACY_STORE_DIR honored by POST /api/admin/storage/migrate
      const migRes = await (await fetch(`${base}/api/admin/storage/migrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'v41-admin-key' },
        body: JSON.stringify({ dryRun: false })
      })).json();
      assert.equal(migRes.success, true, JSON.stringify(migRes));
      assert.equal(migRes.report.counts.leads.migrated, 1);
      assert.equal(migRes.report.sourceDir, path.resolve(legacyDir));
    } finally {
      child.kill();
      await new Promise(r => child.once('exit', r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});
