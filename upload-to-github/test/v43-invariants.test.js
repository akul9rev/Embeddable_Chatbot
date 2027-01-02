'use strict';

/**
 * Invariant-Based & Stateful v4.3 Verification Suite (from independent audit of commit 33c3a33):
 *   - P0-1: Unified monetary normalization across ALL supported & unsupported currencies/formats
 *   - P0-2: Table-driven complete canonical config diff (cleared vs missing vs changed vs unchanged)
 *   - P0-3: Explicit restore modes ('exact' vs 'merge'), authorization checks & unrelated-business isolation
 *   - P1-1: Zero analytics duplication on export -> restore into same DB (while preserving distinct duplicates)
 *   - P1-2: Order-independent analytics migration (including legitimate duplicates, append, removal)
 *   - P1-3: Exact dry-run === real-run analytics & stats counter parity
 *   - Stateful end-to-end sequence checked against an independent expected-state model
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { SUPPORTED_CURRENCIES, parseMoney } = require('../backend/intelligence/money');
const { SqliteConnector } = require('../backend/connectors/sqlite-connector');
const { parsePriceValue, getRecordCurrency, getDistinctCurrencies } = require('../backend/connectors/json-connector');
const { SqliteStorageAdapter } = require('../backend/storage/sqlite-storage');
const { migrateJsonDirToAdapter } = require('../backend/storage/migration-tool');
const { diffConfigRecords, assignAnalyticsEventKeys } = require('../backend/storage/record-identity');

describe('v4.3 P0-1 — Unified Monetary Normalization & Cross-Connector Parity', () => {
  it('parses every supported currency consistently with and without whitespace (prefix & suffix)', () => {
    const cases = [
      ['INR 799', 799, 'INR'], ['INR799', 799, 'INR'], ['799INR', 799, 'INR'], ['799 INR', 799, 'INR'],
      ['Rs.799', 799, 'INR'], ['Rs 799', 799, 'INR'], ['₹1,499.50', 1499.5, 'INR'], ['₹12,34,567', 1234567, 'INR'],
      ['USD 19', 19, 'USD'], ['USD19', 19, 'USD'], ['19USD', 19, 'USD'], ['19 USD', 19, 'USD'],
      ['$19.95', 19.95, 'USD'], ['US$19', 19, 'USD'],
      ['EUR 29', 29, 'EUR'], ['EUR29', 29, 'EUR'], ['29EUR', 29, 'EUR'], ['€29.50', 29.5, 'EUR'],
      ['GBP 15', 15, 'GBP'], ['GBP15', 15, 'GBP'], ['15GBP', 15, 'GBP'], ['£15.00', 15, 'GBP'],
      ['AUD 19', 19, 'AUD'], ['AUD19', 19, 'AUD'], ['19AUD', 19, 'AUD'], ['AU$19', 19, 'AUD'], ['A$19', 19, 'AUD'],
      ['CAD 19', 19, 'CAD'], ['CAD19', 19, 'CAD'], ['19CAD', 19, 'CAD'], ['CA$19', 19, 'CAD'], ['C$19', 19, 'CAD'],
      ['AED 19', 19, 'AED'], ['AED19', 19, 'AED'], ['19AED', 19, 'AED'], ['Dhs 19', 19, 'AED']
    ];
    for (const [raw, expectedAmt, expectedCur] of cases) {
      const m = parseMoney(raw);
      assert.equal(m.ok, true, `Expected ok for "${raw}", got ${JSON.stringify(m)}`);
      assert.equal(m.reliable, true, `Expected reliable for "${raw}"`);
      assert.equal(m.amount, expectedAmt, `Amount mismatch for "${raw}"`);
      assert.equal(m.currency, expectedCur, `Currency mismatch for "${raw}"`);
      assert.equal(m.currencyExplicit, true, `Expected explicit currency for "${raw}"`);
      // Parity with JSON connector helpers
      assert.equal(parsePriceValue(raw), expectedAmt, `JSON parsePriceValue mismatch for "${raw}"`);
      assert.equal(getRecordCurrency({ price: raw }), expectedCur, `JSON getRecordCurrency mismatch for "${raw}"`);
    }
  });

  it('rejects unsupported, ambiguous, negative, conflicting, and formula monetary strings loudly', () => {
    const bad = [
      ['1.499,00', 'ambiguous_format'],
      ['12,34', 'ambiguous_format'],
      ['1.2.3', 'ambiguous_format'],
      ['JPY 100', 'unsupported_currency'],
      ['JPY100', 'unsupported_currency'],
      ['100JPY', 'unsupported_currency'],
      ['¥500', 'unsupported_currency'],
      ['CHF 50', 'unsupported_currency'],
      ['SGD20', 'unsupported_currency'],
      ['=1+1', 'formula'],
      ['-10', 'negative'],
      ['USD -5', 'negative'],
      ['NaN', 'non_numeric'],
      ['Infinity', 'non_numeric'],
      ['INR 100 / USD 2', 'currency_conflict']
    ];
    for (const [raw, reason] of bad) {
      const m = parseMoney(raw);
      assert.equal(m.ok, false, `Expected failure for "${raw}", got ${JSON.stringify(m)}`);
      assert.equal(m.reliable, false);
      assert.equal(m.amount, null);
      assert.equal(m.reason, reason, `Reason mismatch for "${raw}"`);
      assert.equal(parsePriceValue(raw), null, `JSON parsePriceValue must return null for "${raw}"`);
    }

    // Explicit currency vs embedded currency disagreement
    const conflict = parseMoney('USD19', { explicitCurrency: 'INR' });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.reason, 'currency_conflict');
    assert.equal(conflict.currency, 'USD');

    // Unsupported explicit currency preserved for diagnostics
    const unsupExp = parseMoney('100', { explicitCurrency: 'JPY' });
    assert.equal(unsupExp.ok, false);
    assert.equal(unsupExp.reason, 'unsupported_currency');
    assert.equal(unsupExp.currency, 'JPY');
  });

  it('SQLite & JSON connectors reject EVERY mixed-currency pairing including USD19, CAD 19, AUD 19, AED 19, and JPY 19', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v43-money-'));
    const dbFile = path.join(tmpDir, 'mixed.sqlite');
    const foreignSamples = [
      'USD 19', 'USD19', 'USD 19.95',
      'CAD 19', 'CAD19',
      'AUD 19', 'AUD19',
      'AED 19', 'AED19',
      'EUR 19', 'EUR19',
      'GBP 19', 'GBP19',
      'JPY 19', 'JPY19'
    ];
    try {
      const seed = new DatabaseSync(dbFile);
      for (let i = 0; i < foreignSamples.length; i += 1) {
        const tbl = `t_${i}`;
        seed.exec(`CREATE TABLE ${tbl} (sku TEXT PRIMARY KEY, name TEXT, price TEXT);`);
        const ins = seed.prepare(`INSERT INTO ${tbl} VALUES (?, ?, ?)`);
        ins.run('A', 'Indian Item', 'INR 799');
        ins.run('B', 'Foreign Item', foreignSamples[i]);
      }
      seed.exec(`CREATE TABLE t_all_bad (sku TEXT PRIMARY KEY, name TEXT, price TEXT);`);
      seed.prepare(`INSERT INTO t_all_bad VALUES ('1', 'Eu Item', '1.499,00'), ('2', 'Junk Item', 'TBD')`).run();
      seed.exec(`CREATE TABLE t_jpy_only (sku TEXT PRIMARY KEY, name TEXT, price TEXT);`);
      seed.prepare(`INSERT INTO t_jpy_only VALUES ('1', 'Yen Item', 'JPY 500')`).run();
      seed.close();

      for (let i = 0; i < foreignSamples.length; i += 1) {
        const sample = foreignSamples[i];
        const tbl = `t_${i}`;
        const conn = new SqliteConnector({
          id: tbl, configId: 'default', capability: 'products',
          allowedFields: ['sku', 'name', 'price'],
          settings: { _absolutePathInTest: dbFile, allowedTables: [tbl], table: tbl, idColumn: 'sku', nameColumn: 'name', priceColumn: 'price' }
        });
        try {
          await assert.rejects(() => conn.aggregate({ op: 'sum', field: 'price' }), /MIXED_CURRENCY_AGGREGATION/, `SQLite sum MUST reject INR 799 + ${sample}`);
          await assert.rejects(() => conn.search({ sortBy: 'price_asc' }), /MIXED_CURRENCY_COMPARISON/, `SQLite sort MUST reject INR 799 + ${sample}`);
          await assert.rejects(() => conn.search({ maxPrice: 1000 }), /MIXED_CURRENCY_COMPARISON/, `SQLite maxPrice MUST reject INR 799 + ${sample}`);
          // Parity with JSON connector getDistinctCurrencies
          const distinct = getDistinctCurrencies([{ price: 'INR 799' }, { price: sample }]);
          assert.ok(distinct.length > 1, `JSON getDistinctCurrencies MUST detect mixed currencies for INR 799 + ${sample} (got ${JSON.stringify(distinct)})`);
        } finally {
          await conn.close();
        }
      }

      // Ambiguous formats & unsupported JPY-only must NEVER return a fake INR sum!
      const badConn = new SqliteConnector({
        id: 'bad', configId: 'default', capability: 'products',
        allowedFields: ['sku', 'name', 'price'],
        settings: { _absolutePathInTest: dbFile, allowedTables: ['t_all_bad'], table: 't_all_bad', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price' }
      });
      const jpyConn = new SqliteConnector({
        id: 'jpy', configId: 'default', capability: 'products',
        allowedFields: ['sku', 'name', 'price'],
        settings: { _absolutePathInTest: dbFile, allowedTables: ['t_jpy_only'], table: 't_jpy_only', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price' }
      });
      try {
        const agg = await badConn.aggregate({ op: 'sum', field: 'price' });
        assert.equal(agg.value, null);
        assert.equal(agg.incomplete, true);
        assert.equal(agg.excludedUnparseableCount, 2);

        const jpyAgg = await jpyConn.aggregate({ op: 'sum', field: 'price' });
        assert.equal(jpyAgg.value, null);
        assert.equal(jpyAgg.incomplete, true);
        assert.equal(jpyAgg.excludedUnparseableCount, 1);
      } finally {
        await badConn.close();
        await jpyConn.close();
      }
      assert.equal(SUPPORTED_CURRENCIES.length, 7);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v4.3 P0-2 — Complete Canonical Configuration Diff (Table-Driven)', () => {
  it('detects bakery theme, primaryColor, and cleared contactEmail in both dry-run and real migration', async () => {
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v43-cfg-src-'));
    const dstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v43-cfg-dst-'));
    const sq = new SqliteStorageAdapter({ storeDir: dstDir, persistentConfirmed: true });
    try {
      await sq.init();
      const base = {
        bakery: {
          id: 'bakery', status: 'published', version: 1,
          published: { id: 'bakery', title: 'Bake', businessName: 'Bakery', theme: 'light', primaryColor: '#111111', contactEmail: 'shop@example.org', version: 1, status: 'published' },
          draft: { id: 'bakery', title: 'Bake', businessName: 'Bakery', theme: 'light', primaryColor: '#111111', contactEmail: 'shop@example.org', status: 'draft' },
          versions: [{ version: 1, config: { id: 'bakery', title: 'Bake', businessName: 'Bakery', theme: 'light', primaryColor: '#111111', contactEmail: 'shop@example.org', version: 1 }, note: 'v1' }]
        }
      };
      fs.writeFileSync(path.join(srcDir, 'configs.json'), JSON.stringify(base));
      const r1 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.equal(r1.verified, true);

      // Apply exact audit mutation: theme dark, primaryColor #999999, contactEmail cleared to ""
      base.bakery.draft.theme = 'dark';
      base.bakery.draft.primaryColor = '#999999';
      base.bakery.draft.contactEmail = '';
      fs.writeFileSync(path.join(srcDir, 'configs.json'), JSON.stringify(base));

      const dry = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, dryRun: true, overwrite: false });
      assert.equal(dry.verified, true);
      assert.equal(dry.conflicts.length, 1);
      const diffFields = new Map(dry.conflicts[0].diffs.map(d => [d.field, d.kind]));
      assert.equal(diffFields.get('draft.theme'), 'changed');
      assert.equal(diffFields.get('draft.primaryColor'), 'changed');
      assert.equal(diffFields.get('draft.contactEmail'), 'cleared');

      const r2 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, overwrite: false });
      assert.equal(r2.verified, true);
      assert.equal(r2.conflicts.length, 1);
      assert.deepEqual(r2.stats, dry.stats, 'Dry-run and real run stats MUST match identically');

      // Destination preserved safely until explicit overwrite
      const destCfg = await sq.getConfigRecord('bakery');
      assert.equal(destCfg.draft.theme, 'light');
      assert.equal(destCfg.draft.primaryColor, '#111111');
      assert.equal(destCfg.draft.contactEmail, 'shop@example.org');
    } finally {
      await sq.close();
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
  });

  it('table-driven check detects mutations across every major persistent config field', () => {
    const baseCfg = {
      id: 't1', status: 'published', version: 1, isDemo: false,
      published: {
        id: 't1', title: 'Shop', businessName: 'Shop', subtitle: 'Sub', welcomeMessage: 'Hi',
        placeholder: 'Ask', position: 'bottom-right', offsetX: 22, offsetY: 22, width: 380, height: 560,
        borderRadius: 18, primaryColor: '#111111', secondaryColor: '#222222', headerTextColor: '#ffffff',
        backgroundColor: '#fafafa', theme: 'light', launcherIcon: 'chat', personality: 'friendly',
        defaultLanguage: 'en', showTypingIndicator: true, showLeadCapture: true, storeConversations: false,
        retentionDays: 30, allowCloudAi: true, contactEmail: 'hi@shop.com', contactPhone: '+91 9876543210',
        whatsappNumber: '+919876543210', bookingUrl: 'https://book.shop.com/', location: 'Mumbai',
        privacyNotice: 'Notice', systemPrompt: 'Be helpful', allowedOrigins: ['https://shop.com'],
        quickReplies: ['Pricing'], leadFields: { name: true, email: true, phone: false, message: true, preferredContact: false },
        knowledgeBase: { description: 'Desc', hours: '9-5', shippingPolicy: 'Free', faqs: [{ id: 'f1', question: 'Q?', answer: 'A' }] }
      },
      draft: null,
      versions: [{ version: 1, note: 'v1', config: { id: 't1', title: 'Shop', businessName: 'Shop', primaryColor: '#111111', theme: 'light' } }]
    };

    const mutations = [
      c => { c.published.theme = 'dark'; },
      c => { c.published.primaryColor = '#999999'; },
      c => { c.published.secondaryColor = '#888888'; },
      c => { c.published.headerTextColor = '#000000'; },
      c => { c.published.backgroundColor = ''; },
      c => { c.published.position = 'bottom-left'; },
      c => { c.published.offsetX = 40; },
      c => { c.published.width = 420; },
      c => { c.published.height = 600; },
      c => { c.published.borderRadius = 12; },
      c => { c.published.launcherIcon = 'sparkle'; },
      c => { c.published.personality = 'formal'; },
      c => { c.published.defaultLanguage = 'hi'; },
      c => { c.published.showTypingIndicator = false; },
      c => { c.published.showLeadCapture = false; },
      c => { c.published.storeConversations = true; },
      c => { c.published.retentionDays = 14; },
      c => { c.published.allowCloudAi = false; },
      c => { c.published.contactEmail = ''; },
      c => { c.published.contactPhone = ''; },
      c => { c.published.whatsappNumber = ''; },
      c => { c.published.bookingUrl = ''; },
      c => { c.published.location = 'Delhi'; },
      c => { c.published.privacyNotice = 'Updated notice'; },
      c => { c.published.systemPrompt = 'Different prompt'; },
      c => { c.published.allowedOrigins = ['https://other.com']; },
      c => { c.published.quickReplies = ['Hours']; },
      c => { c.published.leadFields.phone = true; },
      c => { c.published.knowledgeBase.hours = '10-8'; },
      c => { c.published.knowledgeBase.faqs[0].answer = 'B'; },
      c => { c.versions[0].config.primaryColor = '#ff0000'; },
      c => { c.versions[0].note = 'edited note'; }
    ];

    assert.equal(diffConfigRecords(baseCfg, structuredClone(baseCfg)).equal, true);
    for (let i = 0; i < mutations.length; i += 1) {
      const copy = structuredClone(baseCfg);
      mutations[i](copy);
      const diff = diffConfigRecords(copy, baseCfg);
      assert.equal(diff.equal, false, `Mutation #${i} MUST be detected as changed`);
      assert.ok(diff.diffs.length >= 1);
    }

    // Missing vs cleared distinction
    const omitted = structuredClone(baseCfg);
    delete omitted.published.contactEmail;
    const cleared = structuredClone(baseCfg);
    cleared.published.contactEmail = '';
    assert.equal(diffConfigRecords(omitted, baseCfg).diffs.find(d => d.field === 'published.contactEmail').kind, 'missing_in_source');
    assert.equal(diffConfigRecords(cleared, baseCfg).diffs.find(d => d.field === 'published.contactEmail').kind, 'cleared');
  });
});

describe('v4.3 P0-3 & P1-1 — Exact/Merge Populated Restore & Unified Analytics Event Identities', () => {
  it('enforces exact vs merge restoration modes, protects unrelated businesses, and resets resolved/versions exactly', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v43-r-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v43-r-b-'));
    const sqA = new SqliteStorageAdapter({ storeDir: dirA, persistentConfirmed: true });
    const sqB = new SqliteStorageAdapter({ storeDir: dirB, persistentConfirmed: true });
    try {
      await sqA.init();
      await sqB.init();

      // Audit scenario: 2 published versions + unresolved conversation
      await sqA.publishWidgetConfig('biz', { id: 'biz', title: 'First', businessName: 'Biz' }, 'v1');
      await sqA.publishWidgetConfig('biz', { id: 'biz', title: 'Second', businessName: 'Biz' }, 'v2');
      await sqA.saveConversation({ id: 'conv1', configId: 'biz', messages: [{ role: 'user', content: 'Help' }] });
      await sqA.recordEvent('biz', 'message', 'conv1', { step: 1 });

      const backup = await sqA.exportAll();
      assert.equal(backup.counts.configVersions, 2);
      assert.equal(backup.conversations[0].resolved, false);

      // Restore into B + add unrelated business + mutate B forward (v3 + resolved=true)
      const initMerge = await sqB.restoreFromExport(backup, { mode: 'merge' });
      assert.equal(initMerge.ok, true);
      await sqB.publishWidgetConfig('unrelated', { id: 'unrelated', title: 'Keep Me', businessName: 'Other' }, 'u1');
      await sqB.publishWidgetConfig('biz', { id: 'biz', title: 'Third', businessName: 'Biz' }, 'v3');
      await sqB.setConversationResolved('conv1', true, null);

      // Exact mode WITHOUT confirmReplace MUST refuse!
      await assert.rejects(
        () => sqB.restoreFromExport(backup, { mode: 'exact' }),
        err => err.code === 'RESTORE_CONFIRMATION_REQUIRED'
      );

      // Merge mode (default) MUST preserve v3 & resolved=true and report conflicts honestly!
      const mergeRep = await sqB.restoreFromExport(backup, { mode: 'merge' });
      assert.equal(mergeRep.ok, true);
      assert.equal(mergeRep.mode, 'merge');
      assert.ok(mergeRep.stats.conflicted >= 2, JSON.stringify(mergeRep.stats));
      assert.equal((await sqB.getConfigRecord('biz')).version, 3);
      assert.equal((await sqB.listConversations({ configId: 'biz' }))[0].resolved, true);
      // Analytics MUST NOT duplicate on merge restore!
      assert.equal((await sqB.exportAll({ allowedConfigIds: ['biz'] })).analyticsEvents.length, 1);

      // Merge prefer_backup WITHOUT confirmReplace MUST refuse!
      await assert.rejects(
        () => sqB.restoreFromExport(backup, { mode: 'merge', conflictStrategy: 'prefer_backup' }),
        err => err.code === 'RESTORE_CONFIRMATION_REQUIRED'
      );

      // Exact mode WITH confirmReplace MUST restore exact 2 versions, title='Second', resolved=false, and KEEP 'unrelated'!
      const exactRep = await sqB.restoreFromExport(backup, { mode: 'exact', confirmReplace: true });
      assert.equal(exactRep.ok, true);
      assert.equal(exactRep.mode, 'exact');
      assert.equal(exactRep.verified, true);

      const bizAfter = await sqB.exportAll({ allowedConfigIds: ['biz'] });
      assert.equal(bizAfter.counts.configVersions, 2);
      assert.equal(bizAfter.configs[0].published.title, 'Second');
      assert.equal(bizAfter.conversations[0].resolved, false);
      assert.equal(bizAfter.analyticsEvents.length, 1);

      const otherAfter = await sqB.getConfigRecord('unrelated');
      assert.equal(otherAfter.published.title, 'Keep Me');
    } finally {
      await sqA.close();
      await sqB.close();
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  it('P1-1: never duplicates analytics when restoring a database export into itself (and preserves distinct identical events)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v43-self-'));
    const sq = new SqliteStorageAdapter({ storeDir: tmpDir, persistentConfirmed: true });
    try {
      await sq.init();
      await sq.publishWidgetConfig('shop', { id: 'shop', title: 'Shop', businessName: 'Shop' }, 'v1');
      await sq.recordEvent('shop', 'message', 's1', { x: 1 });
      const snap1 = await sq.exportAll();
      assert.equal(snap1.analyticsEvents.length, 1);
      assert.ok(snap1.analyticsEvents[0].eventUid);

      // Restore own export into SAME database (merge AND exact)
      const rMerge = await sq.restoreFromExport(snap1, { mode: 'merge' });
      assert.equal(rMerge.ok, true);
      assert.equal((await sq.exportAll()).analyticsEvents.length, 1, 'Self-restore (merge) MUST NOT double analytics');

      const rExact = await sq.restoreFromExport(snap1, { mode: 'exact', confirmReplace: true });
      assert.equal(rExact.ok, true);
      assert.equal((await sq.exportAll()).analyticsEvents.length, 1, 'Self-restore (exact) MUST NOT double analytics');

      // Two genuinely distinct events with identical attributes get distinct eventUids & BOTH survive!
      await sq.recordEvent('shop', 'message', 's1', { x: 1 });
      const snap2 = await sq.exportAll();
      assert.equal(snap2.analyticsEvents.length, 2);
      assert.notEqual(snap2.analyticsEvents[0].eventUid, snap2.analyticsEvents[1].eventUid);
      await sq.restoreFromExport(snap2, { mode: 'merge' });
      assert.equal((await sq.exportAll()).analyticsEvents.length, 2);
    } finally {
      await sq.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v4.3 P1-2 & P1-3 — Order-Independent Analytics Migration & Dry-Run Parity', () => {
  it('reordering, duplicating legitimately, appending, and removing events keeps exact counts with 100% dry-run parity', async () => {
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v43-ord-src-'));
    const dstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v43-ord-dst-'));
    const sq = new SqliteStorageAdapter({ storeDir: dstDir, persistentConfirmed: true });
    try {
      await sq.init();
      const evA = { configId: 'shop', eventType: 'message', sessionId: 's1', createdAt: '2026-01-01T10:00:00Z', meta: { n: 1 } };
      const evB = { configId: 'shop', eventType: 'message', sessionId: 's2', createdAt: '2026-01-01T10:01:00Z', meta: { n: 2 } };
      const evC = { configId: 'shop', eventType: 'fallback_reply', sessionId: 's3', createdAt: '2026-01-01T10:02:00Z', meta: { n: 3 } };

      // 1) Initial 3 events: dry-run predicts 3 imported, real imports 3
      fs.writeFileSync(path.join(srcDir, 'analytics.json'), JSON.stringify([evA, evB, evC]));
      const dry1 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, dryRun: true });
      assert.equal(dry1.stats.imported, 3);
      assert.equal(dry1.stats.unchanged, 0);
      const real1 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.deepEqual(real1.stats, dry1.stats);
      assert.equal((await sq.exportAll()).analyticsEvents.length, 3);

      // 2) Repeat unchanged: dry-run predicts 0 imported / 3 unchanged
      const dry2 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, dryRun: true });
      assert.equal(dry2.stats.imported, 0);
      assert.equal(dry2.stats.unchanged, 3);
      const real2 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.deepEqual(real2.stats, dry2.stats);
      assert.equal((await sq.exportAll()).analyticsEvents.length, 3);

      // 3) Reorder SAME 3 events: MUST stay 3 (0 duplicates, 0 imported, 3 unchanged)!
      fs.writeFileSync(path.join(srcDir, 'analytics.json'), JSON.stringify([evC, evA, evB]));
      const dry3 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, dryRun: true });
      assert.equal(dry3.stats.imported, 0);
      assert.equal(dry3.stats.unchanged, 3);
      const real3 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.deepEqual(real3.stats, dry3.stats);
      assert.equal((await sq.exportAll()).analyticsEvents.length, 3);

      // 4) Legitimate duplicate (second evA) + reorder + append evD: only 2 new imported -> total 5!
      const evD = { configId: 'shop', eventType: 'handoff', sessionId: 's4', createdAt: '2026-01-01T10:03:00Z', meta: {} };
      fs.writeFileSync(path.join(srcDir, 'analytics.json'), JSON.stringify([evA, evD, evB, evC, evA]));
      const dry4 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, dryRun: true });
      assert.equal(dry4.stats.imported, 2);
      assert.equal(dry4.stats.unchanged, 3);
      const real4 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.deepEqual(real4.stats, dry4.stats);
      assert.equal((await sq.exportAll()).analyticsEvents.length, 5);

      // 5) Verify unit helper directly on multiset permutation
      const k1 = assignAnalyticsEventKeys([evA, evB, evA]).map(x => x.eventUid).sort();
      const k2 = assignAnalyticsEventKeys([evB, evA, evA]).map(x => x.eventUid).sort();
      assert.deepEqual(k1, k2);
      assert.equal(new Set(k1).size, 3, 'Duplicate occurrences must retain distinct keys');
    } finally {
      await sq.close();
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
  });

  it('upgrades legacy v4.2 SQLite DB without event_uid column cleanly and stays idempotent on export/restore', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v43-leg-'));
    const dbPath = path.join(tmpDir, 'chatbot.sqlite');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE ec_analytics_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        config_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      INSERT INTO ec_analytics_events (config_id, event_type, session_id, meta_json, created_at)
      VALUES ('shop', 'message', 's1', '{}', '2026-01-01T00:00:00Z');
    `);
    legacy.close();

    const sq = new SqliteStorageAdapter({ storeDir: tmpDir, persistentConfirmed: true });
    try {
      await sq.init();
      const exp = await sq.exportAll();
      assert.equal(exp.analyticsEvents.length, 1);
      assert.ok(exp.analyticsEvents[0].eventUid);
      await sq.restoreFromExport(exp, { mode: 'merge' });
      assert.equal((await sq.exportAll()).analyticsEvents.length, 1);
    } finally {
      await sq.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v4.3 Stateful Full-Lifecycle Sequence (Independent Expected-State Model)', () => {
  it('survives create -> publish -> modify/clear -> enquiries -> analytics -> export -> migrate -> edit dest -> reorder -> merge -> exact restore', async () => {
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v43-seq-src-'));
    const dstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v43-seq-dst-'));
    const sq = new SqliteStorageAdapter({ storeDir: dstDir, persistentConfirmed: true });
    try {
      await sq.init();

      // Independent expected-state snapshot A
      const cfgV1 = {
        shop: {
          id: 'shop', status: 'published', version: 1,
          published: { id: 'shop', title: 'Initial Shop', businessName: 'Shop', theme: 'light', primaryColor: '#111111', contactEmail: 'owner@shop.example', version: 1, status: 'published' },
          draft: { id: 'shop', title: 'Initial Shop', businessName: 'Shop', theme: 'light', primaryColor: '#111111', contactEmail: 'owner@shop.example', status: 'draft' },
          versions: [{ version: 1, note: 'init', config: { id: 'shop', title: 'Initial Shop', businessName: 'Shop', theme: 'light', primaryColor: '#111111', contactEmail: 'owner@shop.example', version: 1 } }]
        }
      };
      const leads = [{ id: 'l1', configId: 'shop', name: 'Meera', email: 'meera@shop.example', message: 'Price?', consentGiven: true }];
      const convs = [{ sessionId: 'c1', configId: 'shop', messages: [{ role: 'user', content: 'Hello' }], resolved: false }];
      const events = [
        { configId: 'shop', eventType: 'message', sessionId: 'c1', createdAt: '2026-02-01T10:00:00Z', meta: { i: 1 } },
        { configId: 'shop', eventType: 'message', sessionId: 'c1', createdAt: '2026-02-01T10:01:00Z', meta: { i: 2 } }
      ];
      fs.writeFileSync(path.join(srcDir, 'configs.json'), JSON.stringify(cfgV1));
      fs.writeFileSync(path.join(srcDir, 'leads.json'), JSON.stringify(leads));
      fs.writeFileSync(path.join(srcDir, 'conversations.json'), JSON.stringify(convs));
      fs.writeFileSync(path.join(srcDir, 'analytics.json'), JSON.stringify(events));

      // 1. Migrate JSON -> SQLite
      const m1 = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.equal(m1.verified, true);
      assert.equal(m1.stats.imported, 5);

      // 2. Export Snapshot A
      const snapA = await sq.exportAll();
      assert.equal(snapA.counts.analyticsEvents, 2);
      assert.equal(snapA.counts.configVersions, 1);

      // 3. Edit destination forward & record new analytics
      await sq.publishWidgetConfig('shop', { id: 'shop', title: 'Dest v2', businessName: 'Shop', theme: 'dark', primaryColor: '#333333' }, 'v2');
      await sq.setConversationResolved('c1', true, null);
      await sq.recordEvent('shop', 'handoff', 'c1', { i: 3 });

      // 4. Reorder source + clear contactEmail -> dry-run MUST detect 1 config conflict, 0 new analytics
      const cfgCleared = structuredClone(cfgV1);
      cfgCleared.shop.draft.contactEmail = '';
      fs.writeFileSync(path.join(srcDir, 'configs.json'), JSON.stringify(cfgCleared));
      fs.writeFileSync(path.join(srcDir, 'analytics.json'), JSON.stringify([events[1], events[0]]));

      const dryRetry = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq, dryRun: true });
      assert.equal(dryRetry.stats.imported, 0);
      assert.equal(dryRetry.stats.conflicted, 2, JSON.stringify(dryRetry.conflicts)); // config + conversation resolved conflict
      const realRetry = await migrateJsonDirToAdapter({ sourceDir: srcDir, targetAdapter: sq });
      assert.deepEqual(realRetry.stats, dryRetry.stats);

      // Destination still has 3 analytics events (2 migrated + 1 new) and v2!
      assert.equal((await sq.exportAll()).counts.analyticsEvents, 3);
      assert.equal((await sq.getConfigRecord('shop')).version, 2);

      // 5. Merge restore of snapA preserves destination v2 & resolved=true & 3 events
      const mergeA = await sq.restoreFromExport(snapA, { mode: 'merge' });
      assert.equal(mergeA.verified, true);
      assert.equal((await sq.exportAll()).counts.analyticsEvents, 3);
      assert.equal((await sq.getConfigRecord('shop')).version, 2);

      // 6. Exact restore of snapA returns DB EXACTLY to expected-state snapshot A!
      const exactA = await sq.restoreFromExport(snapA, { mode: 'exact', confirmReplace: true });
      assert.equal(exactA.verified, true);
      const afterExact = await sq.exportAll();
      assert.equal(afterExact.counts.configs, 1);
      assert.equal(afterExact.counts.configVersions, 1);
      assert.equal(afterExact.configs[0].published.title, 'Initial Shop');
      assert.equal(afterExact.configs[0].published.contactEmail, 'owner@shop.example');
      assert.equal(afterExact.conversations[0].resolved, false);
      assert.equal(afterExact.counts.analyticsEvents, 2);
      assert.equal(afterExact.leads[0].message, 'Price?');
    } finally {
      await sq.close();
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
  });
});
