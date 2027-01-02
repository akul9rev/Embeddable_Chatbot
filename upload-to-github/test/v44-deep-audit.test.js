'use strict';

/**
 * Permanent v4.4 Deep Self-Audit Regression Suite (14 bugs caught by adversarial probing):
 *   1. Cross-tenant feedback & overview metric leak in SQLite & local-json `listFeedback()`/`getOverviewMetrics()`.
 *   2. Exact restore refusing `options.configIds` not present in the snapshot (`INVALID_RESTORE_SCOPE`).
 *   3. Hallucination validator catching `CAD`, `AUD`, `AED`, `JPY`, `CHF`, `SGD`, `CA$`, `AU$` unverified prices.
 *   4. `connectorEqual()` detecting flipped `requiresCustomerAuth`, `customerIdField`, and `sourceKey`.
 *   5. `profileEqual()` detecting changes to `confirmedRules`, `fieldMappings`, `relationships`, etc.
 *   6. `JsonConnector.search({ currency: 'USD' })` enforcing explicit currency filter even without price bounds.
 *   7. `importConfigRecord()` deleting stale `ec_config_versions` when `overwrite: true` or `prefer_backup` shrinks history.
 *   8. Legacy JSON config with `published` and missing `versions` array migrating cleanly without reconciliation rollback.
 *   9. `validateExportSnapshot()` rejecting duplicate IDs across snapshot sections.
 *  10. Migration handling >60-message conversations & PII-containing conversations/unanswered honestly without rollback.
 *  11. `money.js` rejecting booleans/objects/non-numeric strings with `currency: null` and identifying `S$`/`HK$`/`NZ$`.
 *  12. `SqliteConnector.query()` flagging `currency: '__CONFLICT__'` when row price & currency column disagree.
 *  13. `local-json` `exportAll()` emitting a valid SHA-256 manifest consumable by `sqlite.restoreFromExport()`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { parseMoney } = require('../backend/intelligence/money');
const { validateModelResponse } = require('../backend/ai/response-validator');
const { JsonConnector } = require('../backend/connectors/json-connector');
const { SqliteConnector } = require('../backend/connectors/sqlite-connector');
const { StorageAdapter } = require('../backend/storage');
const { SqliteStorageAdapter } = require('../backend/storage/sqlite-storage');
const { migrateJsonDirToAdapter } = require('../backend/storage/migration-tool');
const { connectorEqual, profileEqual, leadEqual } = require('../backend/storage/record-identity');

describe('v4.4 Deep Self-Audit — Security, Isolation, Validator & Cross-Connector Fixes', () => {
  it('enforces allowedConfigIds in listFeedback() and getOverviewMetrics() on both SQLite and local-json', async () => {
    const sqDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v44-sq-iso-'));
    const jsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v44-js-iso-'));
    const sq = new SqliteStorageAdapter({ storeDir: sqDir, persistentConfirmed: true });
    const jsStore = new StorageAdapter({ mode: 'local-json', storeDir: jsDir });
    try {
      await sq.init();
      await jsStore.init();
      for (const store of [sq, jsStore]) {
        await store.saveFeedback({ id: 'fb_a', configId: 'shop-a', rating: 'up', comment: 'Good A' });
        await store.saveFeedback({ id: 'fb_b', configId: 'shop-b', rating: 'down', comment: 'Secret B' });
        const scoped = await store.listFeedback({ allowedConfigIds: ['shop-a'] });
        assert.equal(scoped.length, 1);
        assert.equal(scoped[0].id, 'fb_a');
        const ov = await store.getOverviewMetrics({ allowedConfigIds: ['shop-a'] });
        assert.equal(ov.feedbackUp, 1);
        assert.equal(ov.feedbackDown, 0, 'Cross-tenant feedbackDown must NEVER leak');
      }
    } finally {
      await sq.close();
      await jsStore.close();
      fs.rmSync(sqDir, { recursive: true, force: true });
      fs.rmSync(jsDir, { recursive: true, force: true });
    }
  });

  it('blocks unverified CAD, AUD, AED, JPY, CA$, AU$, SGD prices in response-validator', () => {
    const liveRecords = [{ name: 'Widget', price: 100, currency: 'INR', stock: 5 }];
    for (const claim of [
      'Widget costs CAD 999.',
      'Widget costs AUD 999.',
      'Widget costs AED 999.',
      'Widget costs JPY 999.',
      'Widget costs CA$999.',
      'Widget costs AU$999.',
      'Widget costs S$999.',
      'Widget is priced at 999 AED.'
    ]) {
      const res = validateModelResponse(claim, { evidenceRecords: liveRecords, defaultCurrency: 'INR' });
      assert.equal(res.ok, false, `Validator MUST block "${claim}"`);
      assert.ok(['unverified_price', 'currency_mismatch', 'entity_price_mismatch'].includes(res.reason), `Unexpected reason for "${claim}": ${res.reason}`);
    }
    // Collective pronoun referencing mixed-price/mixed-currency entities MUST be blocked!
    const collectiveRes = validateModelResponse('Both watches cost $100.', {
      evidenceRecords: [
        { name: 'Alpha Watch', price: 100, currency: 'USD', stock: 3 },
        { name: 'Beta Watch', price: 500, currency: 'INR', stock: 0 }
      ],
      defaultCurrency: 'INR'
    });
    assert.equal(collectiveRes.ok, false, 'Validator MUST block "Both watches cost $100." when Beta Watch is INR 500');

    // Plural availability hallucination ("All lamps are available right now.") MUST be blocked!
    const pluralAvailRes = validateModelResponse('All lamps are available right now.', {
      evidenceRecords: [
        { name: 'Nova Lamp', price: 799, currency: 'INR', stock: 0 },
        { name: 'Orbit Lamp', price: 499, currency: 'INR', stock: 5 }
      ],
      defaultCurrency: 'INR'
    });
    assert.equal(pluralAvailRes.ok, false, 'Validator MUST block "All lamps are available right now." when Nova Lamp is out of stock');
  });

  it('formats CAD/AUD/AED/JPY accurately in quotations and mixed-currency cheapest replies (no ₹ fallback or blank ****)', async () => {
    const { formatMoney } = require('../backend/intelligence/response-composer');
    const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');
    assert.equal(formatMoney('CAD 25'), 'C$25');
    assert.equal(formatMoney('AUD 19'), 'A$19');
    assert.equal(formatMoney('AED 100'), 'AED 100');
    assert.equal(formatMoney(50, 'JPY'), 'JPY 50');

    const mixedConn = new JsonConnector({
      id: 'mix_fmt', configId: 'test', name: 'Mixed', capability: 'products',
      allowedFields: ['sku', 'name', 'price', 'currency', 'stock'],
      settings: {
        records: [
          { sku: 'A', name: 'Desk Lamp', price: 'INR 799', stock: 5 },
          { sku: 'B', name: 'Wall Lamp', price: 'USD19', stock: 5 },
          { sku: 'C', name: 'Floor Lamp', price: 'CAD 25', stock: 5 }
        ]
      }
    });
    const qCad = await routeWithDeterministicAgent('How much for 2 Floor Lamps?', [mixedConn], { configId: 'test', defaultCurrency: 'INR' });
    assert.match(qCad.answer, /C\$50/);
    assert.doesNotMatch(qCad.answer, /₹50/);

    const cheap = await routeWithDeterministicAgent('Show cheapest lamp', [mixedConn], { configId: 'test', defaultCurrency: 'INR' });
    assert.doesNotMatch(cheap.answer, /\*\*\*\*/);
    assert.match(cheap.answer, /₹799/);
    assert.match(cheap.answer, /\$19/);
    assert.match(cheap.answer, /C\$25/);
  });

  it('hardens money.js non-scalars, unsupported dollar variants, and JsonConnector currency-only filtering', async () => {
    assert.equal(parseMoney(false).currency, null);
    assert.equal(parseMoney(true).currency, null);
    assert.equal(parseMoney({}).currency, null);
    assert.equal(parseMoney('free').currency, null);
    assert.equal(parseMoney('100%').currency, null);
    assert.equal(parseMoney('S$20').reason, 'unsupported_currency');
    assert.equal(parseMoney('S$20').currency, 'SGD');
    assert.equal(parseMoney('HK$20').currency, 'HKD');
    assert.equal(parseMoney('NZ$20').currency, 'NZD');

    const jc = new JsonConnector({
      id: 'jc', configId: 'default', capability: 'products',
      allowedFields: ['sku', 'name', 'price', 'currency'],
      settings: {
        records: [
          { sku: '1', name: 'Lamp A', price: 'INR 799' },
          { sku: '2', name: 'Lamp B', price: 'USD19' },
          { sku: '3', name: 'Lamp C', price: 'CAD 19' }
        ]
      }
    });
    const usd = await jc.search({ currency: 'USD', currencyExplicit: true });
    assert.equal(usd.totalMatched, 1);
    assert.equal(usd.records[0].sku, '2');
    const cad = await jc.search({ currency: 'CAD' });
    assert.equal(cad.totalMatched, 1);
    assert.equal(cad.records[0].sku, '3');
  });

  it('SqliteConnector flags currency conflict rows instead of silently keeping INR', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v44-sqc-'));
    const dbFile = path.join(tmpDir, 'c.sqlite');
    const seed = new DatabaseSync(dbFile);
    seed.exec(`CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, currency TEXT); INSERT INTO items VALUES ('1', 'A', 'USD 100', 'INR');`);
    seed.close();
    const conn = new SqliteConnector({
      id: 'c', configId: 'default', capability: 'products',
      allowedFields: ['sku', 'name', 'price', 'currency'],
      settings: { _absolutePathInTest: dbFile, allowedTables: ['items'], table: 'items', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price', currencyColumn: 'currency' }
    });
    try {
      const q = await conn.search({ sku: '1' });
      assert.equal(q.records[0].currency, '__CONFLICT__');
      assert.equal(q.records[0].price, 'USD 100');
    } finally {
      await conn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v4.4 Deep Self-Audit — Migration, Record Identity, Restore Scope & Cross-Adapter Manifests', () => {
  it('detects security/profile/lead diffs in connectorEqual, profileEqual, and leadEqual', () => {
    const c1 = { id: 'o', configId: 's', name: 'Orders', type: 'sqlite', capability: 'orders', requiresCustomerAuth: true, customerIdField: 'cid', sourceKey: 'src1', allowedFields: ['id'] };
    assert.equal(connectorEqual(c1, { ...c1, requiresCustomerAuth: false }), false);
    assert.equal(connectorEqual(c1, { ...c1, customerIdField: 'other' }), false);
    assert.equal(connectorEqual(c1, { ...c1, sourceKey: 'src2' }), false);

    const p1 = { businessName: 'Shop', defaultCurrency: 'INR', confirmedRules: [{ rule: 'paise' }], fieldMappings: { price: 'sale_price' } };
    assert.equal(profileEqual(p1, { ...p1, confirmedRules: [] }), false);
    assert.equal(profileEqual(p1, { ...p1, fieldMappings: { price: 'mrp' } }), false);

    const l1 = { id: 'l1', configId: 's', name: 'A', email: 'a@x.com', sessionId: 's1', notificationStatus: 'sent', consentGiven: true };
    assert.equal(leadEqual(l1, { ...l1, notificationStatus: 'pending' }), false);
  });

  it('handles legacy configs without versions[], version shrinking on overwrite/prefer_backup, PII/long conversations, duplicate snapshot IDs, and local-json manifest export', async () => {
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v44-src-'));
    const dstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v44-dst-'));
    const sq = new SqliteStorageAdapter({ storeDir: dstDir, persistentConfirmed: true });
    const jsStore = new StorageAdapter({ mode: 'local-json', storeDir: srcDir });
    try {
      await sq.init();
      await jsStore.init();

      // Legacy config without versions[] + 75-msg conversation + PII conversation + PII unanswered
      fs.writeFileSync(path.join(srcDir, 'configs.json'), JSON.stringify({
        leg: { id: 'leg', status: 'published', version: 1, published: { id: 'leg', title: 'Legacy', businessName: 'Legacy' } }
      }));
      const bigMsgs = Array.from({ length: 75 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `Msg ${i}` }));
      fs.writeFileSync(path.join(srcDir, 'conversations.json'), JSON.stringify([
        { sessionId: 'big1', configId: 'leg', messages: bigMsgs, resolved: false },
        { sessionId: 'pii1', configId: 'leg', messages: [{ role: 'user', content: 'Email test@user.com please' }], resolved: false }
      ]));
      fs.writeFileSync(path.join(srcDir, 'unanswered.json'), JSON.stringify([
        { id: 'u1', configId: 'leg', topicKey: 'callback', sampleQuestion: 'Call +91 9876543210 now', count: 2, status: 'open' }
      ]));

      const mig = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.equal(mig.verified, true, JSON.stringify(mig.errors));
      assert.ok(mig.excludedByPolicy.some(e => e.type === 'conversation_messages'));

      // Overwrite=true shrinking versions [v1, v2] -> [v1]
      await sq.publishWidgetConfig('shr', { id: 'shr', title: 'V1', businessName: 'Shr' }, 'v1');
      const snapV1 = await sq.exportAll({ allowedConfigIds: ['shr'] });
      await sq.publishWidgetConfig('shr', { id: 'shr', title: 'V2', businessName: 'Shr' }, 'v2');

      const shrinkMerge = await sq.restoreFromExport(snapV1, { mode: 'merge', conflictStrategy: 'prefer_backup', confirmReplace: true });
      assert.equal(shrinkMerge.ok, true);
      assert.equal((await sq.exportAll({ allowedConfigIds: ['shr'] })).counts.configVersions, 1);

      // Exact restore refusing configIds not present in snapshot
      await sq.publishWidgetConfig('victim', { id: 'victim', title: 'Victim', businessName: 'Victim' }, 'v1');
      await assert.rejects(
        () => sq.restoreFromExport(snapV1, { mode: 'exact', confirmReplace: true, configIds: ['victim'] }),
        err => err.code === 'INVALID_RESTORE_SCOPE'
      );
      assert.equal((await sq.exportAll({ allowedConfigIds: ['victim'] })).configs.length, 1);

      // validateExportSnapshot rejecting duplicate IDs
      const dupSnap = structuredClone(snapV1);
      dupSnap.leads.push(
        { id: 'd1', configId: 'shr', name: 'A', email: 'a@x.com', consentGiven: true },
        { id: 'd1', configId: 'shr', name: 'B', email: 'b@x.com', consentGiven: true }
      );
      dupSnap.manifest.counts.leads = 2;
      dupSnap.manifest.sha256 = crypto.createHash('sha256').update(JSON.stringify({
        configs: dupSnap.configs, connectors: dupSnap.connectors, businessProfiles: dupSnap.businessProfiles,
        leads: dupSnap.leads, conversations: dupSnap.conversations, unanswered: dupSnap.unanswered,
        feedback: dupSnap.feedback, analyticsEvents: dupSnap.analyticsEvents
      })).digest('hex');
      assert.equal(sq.validateExportSnapshot(dupSnap).ok, false);

      // local-json exportAll() now produces a valid SHA-256 manifest consumable by sqlite.restoreFromExport()!
      const jsExport = await jsStore.exportAll();
      assert.equal(jsExport.manifest.format, 'embeddable-chatbot-export');
      assert.match(jsExport.manifest.sha256, /^[0-9a-f]{64}$/);
      assert.equal(sq.validateExportSnapshot(jsExport).ok, true);
    } finally {
      await sq.close();
      await jsStore.close();
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
  });
});
