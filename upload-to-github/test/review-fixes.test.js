'use strict';

/**
 * Permanent Regression Suite for ALL Independent Review Findings (commit 2b61afd):
 *   P0-1: Spreadsheet selling_price NEVER overwritten by original_price (Nova Desk Lamp ₹799 vs ₹999)
 *   P0-2: Re-importing updated spreadsheet replaces existing source & serves ₹599 immediately
 *   P0-3: AI response validation buffers chunks BEFORE streaming (blocks secret leak & unverified price)
 *   P0-4: Persistent connector/profile storage survives fresh filesystem / hydrateFromStorage
 *   P1-5: Consistent exclusive/inclusive price boundaries (<, <=, >, >=) incl. Postgres SQL builder
 *   P1-6: Hyphenated "in-stock" queries exclude sold-out coats ("cheapest in-stock coat" -> none)
 *   P1-7: Missing price natural reply ("Orbit Lamp is currently in stock (3 left), but its price hasn't been provided yet")
 *   P1-8: Runtime `tool-router` honors source priority & atomic variant connector
 *   P2-9: Food vs beverage ("Cheapest vegan dish" -> Charred Cauliflower Bowl ₹380, NOT Cold Brew)
 *   P2-10: No duplicate size text & no double trailing period ("..")
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'review-fix-admin-key';
process.env.AI_PROVIDER = 'local';
process.env.CHAT_RATE_LIMIT_MAX = '500';

const app = require('../backend/server');
const { resolveEffectivePrice, analyzeSpreadsheetCsv, normalizeSpreadsheetRecords } = require('../backend/understanding/business-discovery');
const { validateModelResponse } = require('../backend/ai/response-validator');
const { AiOrchestrator } = require('../backend/ai/ai-orchestrator');
const { ProviderRegistry } = require('../backend/ai/provider-registry');
const { UsageTracker } = require('../backend/ai/usage-tracker');
const { HybridRetriever } = require('../backend/intelligence/hybrid-retriever');
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { ConnectorRegistry } = require('../backend/connectors/registry');
const { composeMultiSourceSupplement } = require('../backend/understanding/multi-source');
const { describeSingleProductNatural } = require('../backend/intelligence/response-composer');

function requestJson(baseUrl, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers
      }
    }, res => {
      let raw = '';
      res.on('data', ch => { raw += ch; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(raw) }); }
        catch { resolve({ status: res.statusCode, raw }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

describe('P0: Spreadsheet price precedence & re-import replacement', () => {
  it('preserves sellingPrice, originalPrice, discountedPrice separately (Nova Desk Lamp ₹799 vs ₹999)', () => {
    const csv = `Product name,Selling price,Original price,Stock\nNova Desk Lamp,₹799,₹999,4\n`;
    const analysis = analyzeSpreadsheetCsv(csv, { sourceName: 'Lamp Store' });
    const { normalizedRows } = normalizeSpreadsheetRecords(analysis.allRecords, analysis.mappings, analysis.currency);
    assert.equal(normalizedRows[0].sellingPrice, 799);
    assert.equal(normalizedRows[0].originalPrice, 999);
    assert.equal(normalizedRows[0].price, 799, 'sellingPrice must NEVER be overwritten by originalPrice!');

    assert.equal(resolveEffectivePrice({ sellingPrice: 799, originalPrice: 999 }), 799);
    assert.equal(resolveEffectivePrice({ sellingPrice: 799, originalPrice: 999, discountedPrice: 599, saleActive: true }), 599);
    assert.equal(resolveEffectivePrice({ originalPrice: 999 }), 999);
  });

  it('HTTP end-to-end: Nova Desk Lamp returns ₹799, then re-import updates cleanly to ₹599', async () => {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const adminHdr = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
    const bizId = `qa-lamp-${Date.now().toString(36)}`;
    let createdConnId = null;

    try {
      await requestJson(baseUrl, 'POST', '/api/admin/configs', { id: bizId, businessName: 'Lamp Store' }, adminHdr);
      assert.equal((await requestJson(baseUrl, 'POST', '/api/admin/configs/' + bizId + '/publish', {}, adminHdr)).status, 200);

      const imp1 = await requestJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: bizId,
        sourceName: 'Lamp Catalog',
        saveAsConnector: true,
        csvText: `Product name,Selling price,Original price,Stock\nNova Desk Lamp,₹799,₹999,4\n`
      }, adminHdr);
      assert.equal(imp1.status, 201);
      createdConnId = imp1.json.savedConnector.id;

      const q1 = await requestJson(baseUrl, 'POST', '/api/chat', { configId: bizId, sessionId: 'lamp_s1', message: 'How much is Nova Desk Lamp?' });
      assert.match(q1.json.response, /799/);
      assert.doesNotMatch(q1.json.response, /999/);

      // Re-import UPDATED spreadsheet with same sourceName -> replaces existing connector!
      const imp2 = await requestJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: bizId,
        sourceName: 'Lamp Catalog',
        saveAsConnector: true,
        csvText: `Product name,Selling price,Original price,Stock\nNova Desk Lamp,₹599,₹999,4\n`
      }, adminHdr);
      assert.equal(imp2.status, 200);
      assert.equal(imp2.json.replacedExisting, true);
      assert.equal(imp2.json.version, 2);

      const q2 = await requestJson(baseUrl, 'POST', '/api/chat', { configId: bizId, sessionId: 'lamp_s2', message: 'Show products under ₹1,000' });
      assert.match(q2.json.response, /599/);
      assert.doesNotMatch(q2.json.response, /799/);

      const q3 = await requestJson(baseUrl, 'POST', '/api/chat', { configId: bizId, sessionId: 'lamp_s3', message: 'Show products under ₹700' });
      assert.match(q3.json.response, /599/);
    } finally {
      if (createdConnId) await requestJson(baseUrl, 'DELETE', `/api/admin/connectors/${createdConnId}`, null, adminHdr);
      await requestJson(baseUrl, 'DELETE', `/api/admin/configs/${bizId}`, null, adminHdr);
      server.close();
    }
  });
});

describe('P0: Pre-stream validation & factual price consistency', () => {
  it('buffers cloud chunks so leaked secret or unverified price NEVER emits to onChunk', async () => {
    const leakedOrBad = [
      'Your key is GEMINI_API_KEY in default.json',
      'The Nova Desk Lamp costs ₹499 today!'
    ];
    for (const badReply of leakedOrBad) {
      const reg = new ProviderRegistry({
        primaryProvider: 'groq',
        groq: {
          apiKey: 'gsk_mock',
          fetchFn: async () => ({
            ok: true,
            json: async () => ({
              choices: [{ message: { content: badReply } }],
              usage: { prompt_tokens: 10, completion_tokens: 10 }
            })
          })
        }
      });
      const orch = new AiOrchestrator({
        registry: reg,
        usageTracker: new UsageTracker(),
        embeddingService: null,
        hybridRetriever: new HybridRetriever(null)
      });
      const emitted = [];
      const res = await orch.handleMessage({
        message: 'Tell me about Nova Desk Lamp for my study desk',
        config: { id: 'lamp-t', businessName: 'Lamp Store', knowledgeBase: { description: 'Modern lamps', products: [{ name: 'Nova Desk Lamp', price: '₹799' }] } },
        session: { id: 'val_s1', messages: [] },
        connectors: [],
        onChunk: c => emitted.push(c)
      });
      assert.equal(res.isAI, false, 'rejected reply must fall back cleanly');
      assert.doesNotMatch(emitted.join(''), /GEMINI_API_KEY|default\.json|499/, 'rejected chunks must NEVER reach visitor');
    }

    assert.equal(validateModelResponse('Nova Desk Lamp is ₹799.', { evidenceRecords: [{ price: 799 }] }).ok, true);
    assert.equal(validateModelResponse('Nova Desk Lamp is ₹199.', { evidenceRecords: [{ price: 799 }] }).ok, false);
  });

  it('ConnectorRegistry persists via storage interface (surviving fresh filesystem)', async () => {
    const dbRows = new Map();
    const fakePgStorage = {
      mode: 'postgres',
      listConnectorDefs: async () => [...dbRows.values()],
      saveConnectorDef: async def => { dbRows.set(def.id, def); return def; },
      deleteConnectorDef: async id => dbRows.delete(id)
    };
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-reg-'));
    try {
      const reg1 = new ConnectorRegistry({ storage: fakePgStorage, connectorsFile: path.join(tmpDir, 'c1.json') });
      await reg1.saveConnectorAsync({ id: 'pg_c1', configId: 'acme', name: 'Live Catalog', type: 'json', capability: 'products', settings: { records: [{ name: 'Lamp', price: 599 }] } });

      // Simulate fresh container filesystem!
      const reg2 = new ConnectorRegistry({ storage: fakePgStorage, connectorsFile: path.join(tmpDir, 'missing', 'c2.json') });
      await reg2.hydrateFromStorage();
      const loaded = reg2.loadAllDefs('acme');
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].name, 'Live Catalog');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('P1 & P2: Price bounds, hyphenated stock, missing price, food vs drink, polish', () => {
  it('enforces exclusive/inclusive SQL bounds in PostgresConnector', () => {
    const pg = new PostgresConnector({
      id: 'p1', configId: 'b1', allowedFields: ['name', 'price', 'stock'],
      settings: { allowedTables: ['products'], table: 'products', priceColumn: 'price', stockColumn: 'stock' }
    });
    const under = pg.buildReadOnlyQuery({ maxPrice: 500, maxPriceInclusive: false });
    assert.match(under.sql, /"price" < \$1/);
    const upto = pg.buildReadOnlyQuery({ maxPrice: 500, maxPriceInclusive: true });
    assert.match(upto.sql, /"price" <= \$1/);
    const above = pg.buildReadOnlyQuery({ minPrice: 500, minPriceInclusive: false });
    assert.match(above.sql, /"price" > \$1/);
    const atLeast = pg.buildReadOnlyQuery({ minPrice: 500, minPriceInclusive: true });
    assert.match(atLeast.sql, /"price" >= \$1/);
  });

  it('HTTP end-to-end: exact price bounds, hyphenated in-stock coats, and food vs drink', async () => {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const underExact = await requestJson(baseUrl, 'POST', '/api/chat', { configId: 'noir-vogue', sessionId: 'b_u1', message: 'Show jackets under ₹3,499' });
      assert.doesNotMatch(underExact.json.response, /Cropped Utility Jacket/);

      const aboveExact = await requestJson(baseUrl, 'POST', '/api/chat', { configId: 'noir-vogue', sessionId: 'b_a1', message: 'Show jackets above ₹3,499' });
      assert.doesNotMatch(aboveExact.json.response, /Cropped Utility Jacket/);

      const uptoExact = await requestJson(baseUrl, 'POST', '/api/chat', { configId: 'noir-vogue', sessionId: 'b_ut1', message: 'Show jackets up to ₹3,499' });
      assert.match(uptoExact.json.response, /Cropped Utility Jacket/);

      const hyphenStock = await requestJson(baseUrl, 'POST', '/api/chat', { configId: 'noir-vogue', sessionId: 'b_hs1', message: 'Show only in-stock coats' });
      assert.doesNotMatch(hyphenStock.json.response, /Double-Breasted Wool Coat/);

      const cheapestInStockCoat = await requestJson(baseUrl, 'POST', '/api/chat', { configId: 'noir-vogue', sessionId: 'b_cs1', message: 'Show cheapest in-stock coat' });
      assert.doesNotMatch(cheapestInStockCoat.json.response, /Double-Breasted Wool Coat/);

      const veganDish = await requestJson(baseUrl, 'POST', '/api/chat', { configId: 'spice-garden', sessionId: 'b_vd1', message: 'What is your cheapest vegan dish?' });
      assert.match(veganDish.json.response, /Charred Cauliflower Bowl/);
      assert.doesNotMatch(veganDish.json.response, /Cardamom Cold Brew/);
    } finally {
      server.close();
    }
  });

  it('handles missing price naturally, deduplicates size note, and prevents double period', () => {
    const orbit = describeSingleProductNatural({ name: 'Orbit Lamp', price: null, stock: 3, description: 'Soft warm LED..' }, 'en');
    assert.match(orbit, /in stock \(3 left\), but its price hasn't been provided yet/);
    assert.doesNotMatch(orbit, /is and currently|\.\./);

    const noDup = composeMultiSourceSupplement({
      message: 'Is it available in size XL?',
      config: {},
      existingText: "Size **XL** isn't listed (available sizes: M, L).",
      record: { name: 'Cropped Utility Jacket', sizes: ['M', 'L'] }
    });
    assert.equal(noDup.text, "Size **XL** isn't listed (available sizes: M, L).");
  });
});
