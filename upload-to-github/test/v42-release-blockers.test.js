'use strict';

/**
 * Permanent v4.2 Release-Blocker Suite (from independent audit of commit 9cdd7a4):
 *   P0-1. Failed reconciliation inside transaction triggers ROLLBACK (zero partial writes).
 *   P0-2. Complete normalized diffing detects lead message, feedback comment, conversation
 *         message, and draft businessName changes; conflict-aware dry-run & honest stats counters.
 *   P0-3. Mixed currencies embedded inside price strings ("INR 799" vs "USD 19") without
 *         currencyColumn AND cross-currency price sorting both reject loudly.
 *   P1-1. Widget sessionToken lifecycle (standard + SSE meta + X-Session-Token DELETE + CORS).
 *   P1-2. Mandatory backup manifest validation rejects missing sha256, missing counts, etc.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { SqliteStorageAdapter } = require('../backend/storage/sqlite-storage');
const { migrateJsonDirToAdapter } = require('../backend/storage/migration-tool');
const { SqliteConnector } = require('../backend/connectors/sqlite-connector');

describe('v4.2 Release Blockers — Migration Atomicity, Full Diffing, Manifest, Currency & Widget', () => {
  it('P0-1: Rolls back the entire transaction (zero partial writes) if reconciliation fails before COMMIT', async () => {
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v42-rb-src-'));
    const dstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v42-rb-dst-'));
    const sq = new SqliteStorageAdapter({ storeDir: dstDir, persistentConfirmed: true });
    try {
      await sq.init();
      fs.writeFileSync(path.join(srcDir, 'leads.json'), JSON.stringify([
        { id: 'l_new_should_rollback', configId: 'bakery', name: 'Riya', email: 'riya@example.com', consentGiven: true, message: 'Hi' }
      ]));

      // Simulate a reconciliation mismatch by sabotaging exportAll ONLY on the post-write call
      const realExport = sq.exportAll.bind(sq);
      let callCount = 0;
      sq.exportAll = async () => {
        callCount += 1;
        const snap = await realExport();
        if (callCount >= 2) {
          // Drop the newly written lead from reconciliation snapshot to force mismatch!
          return { ...snap, leads: [] };
        }
        return snap;
      };

      const rep = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.equal(rep.verified, false);
      assert.equal(rep.rolledBack, true);
      assert.ok(rep.reconciliation.mismatches.length > 0);

      // Verify ROLLBACK actually wiped the newly written lead from SQLite!
      const afterLeads = (await realExport()).leads;
      assert.equal(afterLeads.length, 0, 'Rolled-back migration MUST leave zero partial lead writes');

      // Migration run log must record failed status, NOT completed!
      const runs = sq.db.prepare('SELECT status FROM ec_migration_runs ORDER BY created_at DESC').all();
      assert.equal(runs[0].status, 'rolled_back_failed');
    } finally {
      await sq.close();
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
  });

  it('P0-2: Detects lead message, feedback comment, conversation content, and draft businessName changes in both dry-run and real run with honest stats', async () => {
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v42-diff-src-'));
    const dstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v42-diff-dst-'));
    const sq = new SqliteStorageAdapter({ storeDir: dstDir, persistentConfirmed: true });
    try {
      await sq.init();
      const baseCfg = {
        bakery: {
          id: 'bakery', status: 'published', version: 1,
          published: { id: 'bakery', title: 'Bake Bot', businessName: 'Bakery', version: 1, status: 'published' },
          draft: { id: 'bakery', title: 'Bake Bot', businessName: 'Bakery', status: 'draft' },
          versions: [{ version: 1, config: { id: 'bakery', title: 'Bake Bot', businessName: 'Bakery', version: 1 }, note: 'v1' }]
        }
      };
      fs.writeFileSync(path.join(srcDir, 'configs.json'), JSON.stringify(baseCfg));
      fs.writeFileSync(path.join(srcDir, 'leads.json'), JSON.stringify([
        { id: 'l1', configId: 'bakery', name: 'Asha', email: 'asha@example.com', message: 'Old message', consentGiven: true }
      ]));
      fs.writeFileSync(path.join(srcDir, 'feedback.json'), JSON.stringify([
        { id: 'fb1', configId: 'bakery', rating: 'down', comment: 'Old comment' }
      ]));
      fs.writeFileSync(path.join(srcDir, 'conversations.json'), JSON.stringify([
        { sessionId: 'c1', configId: 'bakery', messages: [{ role: 'user', content: 'Old question' }], resolved: false }
      ]));

      const first = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.equal(first.verified, true);
      assert.equal(first.stats.imported, 4);

      // Modify all 4 records in source while keeping SAME IDs and SAME titles!
      baseCfg.bakery.draft.businessName = 'Changed Bakery Name';
      fs.writeFileSync(path.join(srcDir, 'configs.json'), JSON.stringify(baseCfg));
      fs.writeFileSync(path.join(srcDir, 'leads.json'), JSON.stringify([
        { id: 'l1', configId: 'bakery', name: 'Asha', email: 'asha@example.com', message: 'New message', consentGiven: true }
      ]));
      fs.writeFileSync(path.join(srcDir, 'feedback.json'), JSON.stringify([
        { id: 'fb1', configId: 'bakery', rating: 'down', comment: 'Changed comment' }
      ]));
      fs.writeFileSync(path.join(srcDir, 'conversations.json'), JSON.stringify([
        { sessionId: 'c1', configId: 'bakery', messages: [{ role: 'user', content: 'New question' }], resolved: false }
      ]));

      // Dry-run must predict ALL 4 conflicts!
      const dry = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, dryRun: true, overwrite: false });
      assert.equal(dry.verified, true);
      assert.equal(dry.stats.conflicted, 4, JSON.stringify(dry.stats));
      assert.equal(dry.stats.preserved, 4);
      assert.equal(dry.stats.imported, 0);

      // Real run with overwrite=false preserves destination AND reports all 4 conflicts honestly!
      const second = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, overwrite: false });
      assert.equal(second.verified, true);
      assert.equal(second.conflicts.length, 4, JSON.stringify(second.conflicts));
      assert.equal(second.stats.preserved, 4);
      assert.equal(second.stats.imported, 0);

      // Destination values stayed untouched
      assert.equal((await sq.listLeads({ configId: 'bakery' }))[0].message, 'Old message');
      assert.equal((await sq.listFeedback({ configId: 'bakery' }))[0].comment, 'Old comment');
      assert.equal((await sq.listConversations({ configId: 'bakery' }))[0].messages[0].content, 'Old question');
      assert.equal((await sq.getConfigRecord('bakery')).draft.businessName, 'Bakery');
    } finally {
      await sq.close();
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
  });

  it('P0-3: Rejects mixed currencies embedded inside price strings (no currencyColumn) AND cross-currency price sorting', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v42-cur-'));
    const dbFile = path.join(tmpDir, 'embedded.sqlite');
    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE emb (sku TEXT PRIMARY KEY, name TEXT, price TEXT);
      INSERT INTO emb VALUES ('1', 'Office Lamp', 'INR 799'), ('2', 'Reading Lamp', 'USD 19');
      CREATE TABLE exp (sku TEXT PRIMARY KEY, name TEXT, price TEXT, currency TEXT);
      INSERT INTO exp VALUES ('1', 'Office Lamp', '799', 'INR'), ('2', 'Reading Lamp', '19', 'USD');
    `);
    seed.close();

    const embConn = new SqliteConnector({
      id: 'emb', configId: 'default', capability: 'products',
      allowedFields: ['sku', 'name', 'price'],
      settings: { _absolutePathInTest: dbFile, allowedTables: ['emb'], table: 'emb', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price' }
    });
    const expConn = new SqliteConnector({
      id: 'exp', configId: 'default', capability: 'products',
      allowedFields: ['sku', 'name', 'price', 'currency'],
      settings: { _absolutePathInTest: dbFile, allowedTables: ['exp'], table: 'exp', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price', currencyColumn: 'currency' }
    });

    try {
      // Embedded currency strings without currencyColumn
      await assert.rejects(() => embConn.aggregate({ op: 'sum', field: 'price' }), /MIXED_CURRENCY_AGGREGATION/);
      await assert.rejects(() => embConn.search({ sortBy: 'price_asc' }), /MIXED_CURRENCY_COMPARISON/);
      await assert.rejects(() => embConn.search({ maxPrice: 1000 }), /MIXED_CURRENCY_COMPARISON/);

      const usdEmb = await embConn.search({ currency: 'USD' });
      assert.equal(usdEmb.totalMatched, 1);
      assert.equal(usdEmb.records[0].name, 'Reading Lamp');

      const inrEmbSum = await embConn.aggregate({ op: 'sum', field: 'price', currency: 'INR' });
      assert.equal(inrEmbSum.value, 799);

      // Explicit currencyColumn must ALSO refuse cross-currency sorting!
      await assert.rejects(() => expConn.search({ sortBy: 'price_asc' }), /MIXED_CURRENCY_COMPARISON/);
    } finally {
      await embConn.close();
      await expConn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P1-2: Rejects backup snapshots missing sha256 checksum, counts, exportedAt, or storageMode', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v42-man-'));
    const sq = new SqliteStorageAdapter({ storeDir: tmpDir, persistentConfirmed: true });
    try {
      await sq.init();
      const valid = await sq.exportAll();

      const noHash = structuredClone(valid);
      delete noHash.manifest.sha256;
      await assert.rejects(() => sq.restoreFromExport(noHash), /sha256/i);

      const noCounts = structuredClone(valid);
      delete noCounts.manifest.counts;
      await assert.rejects(() => sq.restoreFromExport(noCounts), /counts/i);

      const noExportedAt = structuredClone(valid);
      delete noExportedAt.manifest.exportedAt;
      await assert.rejects(() => sq.restoreFromExport(noExportedAt), /exportedAt/i);

      const noMode = structuredClone(valid);
      delete noMode.manifest.storageMode;
      await assert.rejects(() => sq.restoreFromExport(noMode), /storageMode/i);

      const ok = await sq.restoreFromExport(valid);
      assert.equal(ok.ok, true);
    } finally {
      await sq.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P1-1: Widget captures sessionToken from standard & SSE responses and sends X-Session-Token on resetConversation()', () => {
    const widgetSrc = fs.readFileSync(path.join(__dirname, '..', 'widget', 'embeddable-chatbot.js'), 'utf8');
    assert.match(widgetSrc, /saveSessionToken\(data\.sessionToken\)/);
    assert.match(widgetSrc, /saveSessionToken\(payload\.sessionToken\)/);
    assert.match(widgetSrc, /'X-Session-Token':\s*oldToken/);
    assert.match(widgetSrc, /could not confirm deleting the previous server session/i);

    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'backend', 'server.js'), 'utf8');
    assert.match(serverSrc, /allowedHeaders:.*X-Session-Token/);
  });
});
