'use strict';

/**
 * Permanent Independent Audit Regression Suite (v4.0 — fixes from commit d4e4adf audit).
 * Covers P0-1..P0-5, P1-1..P1-7, and P1-14 with real SQLite databases & real HTTP workflows.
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
const { BusinessProfileStore } = require('../backend/understanding/business-profile');
const { SqliteConnector, parseStrictNumeric } = require('../backend/connectors/sqlite-connector');
const { MySqlConnector } = require('../backend/connectors/mysql-connector');
const { MongoDbConnector } = require('../backend/connectors/mongodb-connector');

async function startSqliteServer(port, storeDir, extraEnv = {}) {
  const serverPath = path.join(__dirname, '..', 'backend', 'server.js');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      STORE_DIR: storeDir,
      STORAGE_MODE: 'sqlite',
      SQLITE_PERSISTENT_CONFIRMED: 'true',
      REQUIRE_PERSISTENT_DB: 'true',
      ADMIN_API_KEY: 'audit-v4-key',
      ...extraEnv
    },
    stdio: 'pipe'
  });
  let stderrBuf = '';
  child.stderr.on('data', d => { stderrBuf += d.toString(); });
  const base = `http://127.0.0.1:${port}`;
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`SQLite server timeout${stderrBuf ? `: ${stderrBuf}` : ''}`)), 12000);
    const poll = async () => {
      try { if ((await fetch(`${base}/api/health`)).ok) { clearTimeout(t); resolve(); return; } } catch {}
      setTimeout(poll, 120);
    };
    child.once('exit', code => { clearTimeout(t); reject(new Error(`Server exited early (${code})${stderrBuf ? `: ${stderrBuf}` : ''}`)); });
    poll();
  });
  return { child, base };
}

describe('v4.0 Audit Fixes — Storage, Migration, Export & Profile Parity', () => {
  it('P0-1 & P1-14: SQLite spreadsheet import is immediately visible to dashboard & chatbot, survives restart, and privacy summary discloses external webhook', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-aud-sq-'));
    const adminH = { 'Content-Type': 'application/json', 'X-Admin-Key': 'audit-v4-key' };
    const p1 = 47500 + Math.floor(Math.random() * 400);
    const s1 = await startSqliteServer(p1, tmpDir, { LEAD_WEBHOOK_URL: 'https://hooks.example.invalid/lead' });

    try {
      await fetch(`${s1.base}/api/admin/configs/sq-shop/publish`, {
        method: 'POST', headers: adminH,
        body: JSON.stringify({ config: { id: 'sq-shop', businessName: 'SQLite Fan Shop', status: 'published' } })
      });
      const imp = await fetch(`${s1.base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminH,
        body: JSON.stringify({
          configId: 'sq-shop',
          sourceName: 'Fans Sheet',
          saveAsConnector: true,
          mode: 'replace',
          csvText: 'sku,name,price,stock\nF-1,Desk Fan,799,5\nF-2,Table Fan,249,2\n'
        })
      });
      assert.equal(imp.status, 201);

      // Connector MUST be visible to dashboard immediately (NOT 0!)
      const list = await (await fetch(`${s1.base}/api/admin/connectors?configId=sq-shop`, { headers: adminH })).json();
      assert.equal(list.count, 1);

      // Chatbot MUST answer ₹799 immediately
      const chat1 = await (await fetch(`${s1.base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: 'sq-shop', sessionId: 'sq_s1', message: 'How much is Desk Fan?' })
      })).json();
      assert.ok(chat1.response.includes('₹799'), `Expected ₹799 under SQLite, got:\n${chat1.response}`);
      assert.ok(/5\s+left/i.test(chat1.response), `Expected stock 5 left, got:\n${chat1.response}`);

      // Privacy disclosure must mention outbound webhook rather than claiming nothing leaves server
      const st = await (await fetch(`${s1.base}/api/admin/storage/summary`, { headers: adminH })).json();
      assert.match(st.disclosure.externalAiProcessing, /webhook/i);
    } finally {
      s1.child.kill();
      await new Promise(r => s1.child.once('exit', r));
    }

    // Restart completely fresh server process against the same SQLite database
    const s2 = await startSqliteServer(p1 + 1, tmpDir);
    try {
      const list2 = await (await fetch(`${s2.base}/api/admin/connectors?configId=sq-shop`, { headers: adminH })).json();
      assert.equal(list2.count, 1);
      const chat2 = await (await fetch(`${s2.base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: 'sq-shop', sessionId: 'sq_s2', message: 'How much is Desk Fan?' })
      })).json();
      assert.ok(chat2.response.includes('₹799'), `Expected ₹799 after restart, got:\n${chat2.response}`);
    } finally {
      s2.child.kill();
      await new Promise(r => s2.child.once('exit', r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P0-2: BusinessProfileStore routes saveAsync/getAsync/deleteAsync directly through SQLite without writing stray JSON files', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-aud-prof-'));
    const store = new SqliteStorageAdapter({ storeDir: tmpDir, persistentConfirmed: true });
    const profStore = new BusinessProfileStore({ storage: store, dir: path.join(tmpDir, 'stray-profiles') });
    try {
      await store.init();
      await profStore.saveAsync('myshop', { businessType: 'retail', rules: [{ type: 'divide_price', factor: 100 }] }, 'Initial');
      assert.equal(fs.existsSync(path.join(tmpDir, 'stray-profiles', 'myshop.json')), false, 'Must NOT write local JSON when using SQLite');
      const loaded = await profStore.getAsync('myshop');
      assert.equal(loaded.businessType, 'retail');
      assert.equal(loaded.rules.length, 1);
      assert.equal(await profStore.deleteAsync('myshop'), true);
      assert.equal(await profStore.getAsync('myshop'), null);
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P0-3, P0-4 & P1-2: Migration preserves drafts/versions/counts/analytics, stays idempotent on rerun, and rejects missing or corrupted sources', async () => {
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-aud-mig-src-'));
    const dstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-aud-mig-dst-'));
    const sq = new SqliteStorageAdapter({ storeDir: dstDir, persistentConfirmed: true });

    try {
      await sq.init();

      // Write realistic JSON store with 2 published versions, 1 newer unpublished draft, count=7 unanswered, 1 analytics event
      fs.writeFileSync(path.join(srcDir, 'configs.json'), JSON.stringify({
        histbiz: {
          id: 'histbiz',
          status: 'published',
          version: 2,
          published: { id: 'histbiz', title: 'Second', businessName: 'Hist Biz', version: 2, status: 'published' },
          draft: { id: 'histbiz', title: 'Third draft', businessName: 'Hist Biz', status: 'draft' },
          versions: [
            { version: 1, config: { id: 'histbiz', title: 'First', businessName: 'Hist Biz', version: 1 }, note: 'v1', publishedAt: '2026-01-01T00:00:00.000Z' },
            { version: 2, config: { id: 'histbiz', title: 'Second', businessName: 'Hist Biz', version: 2 }, note: 'v2', publishedAt: '2026-01-02T00:00:00.000Z' }
          ]
        }
      }));
      fs.writeFileSync(path.join(srcDir, 'unanswered.json'), JSON.stringify([
        { id: 'uq_7', configId: 'histbiz', topicKey: 'gift wrap', sampleQuestion: 'Do you gift wrap?', count: 7, status: 'open', firstSeenAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-03T00:00:00.000Z' }
      ]));
      fs.writeFileSync(path.join(srcDir, 'analytics.json'), JSON.stringify([
        { configId: 'histbiz', eventType: 'message', sessionId: 's1', meta: {}, createdAt: '2026-01-02T00:00:00.000Z' }
      ]));

      // Run 1
      const r1 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.equal(r1.verified, true, JSON.stringify(r1));
      assert.equal(r1.reconciliation.checked, true);
      assert.equal(r1.reconciliation.mismatches.length, 0);

      const exp1 = await sq.exportAll();
      const cfg1 = exp1.configs.find(c => c.id === 'histbiz');
      assert.equal(cfg1.published.title, 'Second');
      assert.equal(cfg1.draft.title, 'Third draft');
      assert.equal(cfg1.versions.length, 2);
      assert.equal(exp1.unanswered.find(u => u.topicKey === 'gift wrap').count, 7);
      assert.equal(exp1.analyticsEvents.length, 1);

      // Run 2 (repeatability — MUST NOT duplicate versions, double counts, or duplicate analytics!)
      const r2 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.equal(r2.verified, true, JSON.stringify(r2));
      const exp2 = await sq.exportAll();
      assert.equal(exp2.configs.find(c => c.id === 'histbiz').versions.length, 2);
      assert.equal(exp2.unanswered.find(u => u.topicKey === 'gift wrap').count, 7);
      assert.equal(exp2.analyticsEvents.length, 1);

      // P0-4: Missing source directory MUST fail (dry-run AND real!)
      const missingDry = await migrateJsonDirToAdapter({ sourceDir: path.join(os.tmpdir(), 'does-not-exist-ec-999'), targetAdapter: sq, dryRun: true });
      assert.equal(missingDry.verified, false);
      assert.ok(missingDry.errors.length > 0);

      // P0-4: Corrupted leads.json MUST fail (dry-run AND real!)
      fs.writeFileSync(path.join(srcDir, 'leads.json'), '{not valid json');
      const badDry = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, dryRun: true });
      assert.equal(badDry.verified, false);
      assert.ok(badDry.errors.some(e => /corrupted/i.test(e)));
      const badReal = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.equal(badReal.verified, false);
    } finally {
      await sq.close();
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
  });

  it('P1-1: Complete exportAll() returns >500 records without truncation and round-trips via restoreFromExport()', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-exp-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-exp-b-'));
    const sqA = new SqliteStorageAdapter({ storeDir: dirA, persistentConfirmed: true });
    const sqB = new SqliteStorageAdapter({ storeDir: dirB, persistentConfirmed: true });
    try {
      await sqA.init();
      await sqB.init();
      for (let i = 0; i < 520; i += 1) {
        await sqA.importUnansweredRecord({ id: `uq_${i}`, configId: 'bulk', topicKey: `topic_${i}`, sampleQuestion: `Question ${i}?`, count: i % 3 + 1 });
      }
      await sqA.saveBusinessProfile('bulk', { businessType: 'ecommerce' });

      const exported = await sqA.exportAll();
      assert.equal(exported.unanswered.length, 520);
      assert.equal(exported.counts.unanswered, 520);
      assert.equal(exported.businessProfiles.length, 1);

      await sqB.restoreFromExport(exported);
      const restored = await sqB.exportAll();
      assert.equal(restored.unanswered.length, 520);
      assert.equal(restored.businessProfiles.length, 1);
    } finally {
      await sqA.close();
      await sqB.close();
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });
});

describe('v4.0 Audit Fixes — SQLite Formatted Numbers, Filtered Aggregates & DB Query Parity', () => {
  it('P0-5 & P1-7: Handles "1,499" formatted text correctly across filter, sort, SUM, and rejects ambiguous formats & unsupported filters', async () => {
    assert.equal(parseStrictNumeric('1,499'), 1499);
    assert.equal(parseStrictNumeric('12,34,567'), 1234567);
    assert.equal(parseStrictNumeric('1.499,00'), null, 'Ambiguous European format must NOT be guessed');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-aud-num-'));
    const dbFile = path.join(tmpDir, 'prices.sqlite');
    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, category TEXT, price TEXT, stock INTEGER);
      INSERT INTO items VALUES
        ('1', 'Office Lamp', 'lamp', '799', 5),
        ('2', 'Reading Lamp', 'lamp', '1,499', 3),
        ('3', 'Desk Fan', 'fan', '249', 4);
    `);
    seed.close();

    const conn = new SqliteConnector({
      id: 'sq_num', configId: 'default', capability: 'products',
      allowedFields: ['sku', 'name', 'category', 'price', 'stock'],
      settings: { _absolutePathInTest: dbFile, allowedTables: ['items'], table: 'items', idColumn: 'sku', nameColumn: 'name', categoryColumn: 'category', priceColumn: 'price', stockColumn: 'stock' }
    });

    try {
      const under800 = await conn.search({ maxPrice: 800 });
      assert.equal(under800.totalMatched, 2);

      const above1000 = await conn.search({ minPrice: 1000, minPriceInclusive: false });
      assert.equal(above1000.totalMatched, 1);
      assert.equal(above1000.records[0].name, 'Reading Lamp');

      const cheapest = await conn.search({ sortBy: 'price_asc', limit: 3 });
      assert.equal(cheapest.records[0].name, 'Desk Fan');
      assert.equal(cheapest.records[2].name, 'Reading Lamp');

      const sum = await conn.aggregate({ op: 'sum', field: 'price' });
      assert.equal(sum.value, 2547);

      const fanCount = await conn.aggregate({ op: 'count', category: 'fan' });
      assert.equal(fanCount.value, 1);

      await assert.rejects(() => conn.search({ dietary: 'vegan' }), /UNSUPPORTED_FILTER/);
      await assert.rejects(() => conn.aggregate({ op: 'count', dietary: 'vegan' }), /UNSUPPORTED_FILTER/);
    } finally {
      await conn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P1-6: MySQL & MongoDB implement minPrice/maxPrice/exclusive/category/sortBy and reject unsupported filters loudly', async () => {
    let mySqlSeen = '';
    const my = new MySqlConnector({
      id: 'my_p', configId: 'default', capability: 'products',
      allowedFields: ['sku', 'name', 'category', 'price', 'stock'],
      settings: {
        allowedTables: ['products'], table: 'products', idColumn: 'sku', nameColumn: 'name', categoryColumn: 'category', priceColumn: 'price', stockColumn: 'stock',
        connectionString: 'mysql://mock',
        _driverOverride: {
          createConnection: async () => ({
            query: async () => {},
            execute: async sql => { mySqlSeen = sql; return [[{ n: 0 }]]; },
            end: async () => {}
          })
        }
      }
    });
    await my.search({ minPrice: 100, minPriceInclusive: false, maxPrice: 500, maxPriceInclusive: false, category: 'lamp', sortBy: 'price_asc' });
    assert.match(mySqlSeen, /`price` < \?/);
    assert.match(mySqlSeen, /`price` > \?/);
    assert.match(mySqlSeen, /`category`/);
    assert.match(mySqlSeen, /ORDER BY `price` IS NULL ASC, `price` ASC/);
    await assert.rejects(() => my.search({ minRating: 4 }), /UNSUPPORTED_FILTER/);

    let moFilter = null;
    const mo = new MongoDbConnector({
      id: 'mo_p', configId: 'default', capability: 'products',
      allowedFields: ['sku', 'name', 'category', 'price', 'stock'],
      settings: {
        allowedCollections: ['products'], collection: 'products', connectionString: 'mongodb://mock',
        _driverOverride: {
          MongoClient: class {
            async connect() {}
            async close() {}
            db() {
              return {
                collection: () => ({
                  countDocuments: async f => { moFilter = f; return 0; },
                  find: () => ({ sort: () => ({ skip: () => ({ limit: () => ({ toArray: async () => [] }) }) }) })
                })
              };
            }
          }
        }
      }
    });
    await mo.search({ minPrice: 100, minPriceInclusive: false, maxPrice: 500, maxPriceInclusive: false, category: 'lamp', sortBy: 'price_desc' });
    assert.deepEqual(moFilter.price, { $lt: 500, $gt: 100 });
    assert.ok(moFilter.category);
    await assert.rejects(() => mo.search({ dietary: 'vegan' }), /UNSUPPORTED_FILTER/);
  });

  it('P1-3, P1-4, P1-5: Dashboard exposes all v4 connectors, uses CONNECTOR_DB_URL_SHOP, and guards new-business routing', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'demo', 'dashboard.html'), 'utf8');
    for (const val of ['postgres', 'supabase', 'neon', 'sqlite', 'mysql', 'mariadb', 'mongodb', 'graphql', 'rest-api', 'website', 'json', 'csv', 'docs']) {
      assert.ok(html.includes(`option value="${val}"`), `Missing connector option "${val}" in dashboard.html`);
    }
    assert.equal(html.includes('SHOP_DATABASE_URL'), false, 'Outdated SHOP_DATABASE_URL placeholder must be removed');
    assert.ok(html.includes('CONNECTOR_DB_URL_SHOP'));
    assert.ok(html.includes('ensureWizBusinessSelected'));
  });
});
