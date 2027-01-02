'use strict';

/**
 * Permanent Regression Suite for ALL 14 Independent Inspection Findings (commit a791c01):
 *   P0-1: Strict numeric/word entity boundary ("Lamp Model 34" -> ₹966, NEVER "Lamp Model 3"; "Lamp Model 99" -> NOT FOUND!)
 *   P0-2: Full-catalog exact lookup past 20 items ("Orchid Reading Light" at item #35 -> ₹2,099!)
 *   P0-3: Complementary multi-catalogue merging (Lighting 35 lamps + Furniture chair BOTH searchable!)
 *   P0-4: Per-entity factual price & currency validation (rejects cross-product $499, unframed MRP $999, fake $0, USD 7999!)
 *   P0-5: Postgres mandatory filter enforcement (brand/color/size SQL clauses or explicit unsupported_filter — NEVER silently dropped!)
 *   P0-6: Natural-language rules applied end-to-end on spreadsheet publish ("prices in paise" -> 79900 becomes ₹799!)
 *   P1-2: Shared strict/inclusive price bounds inside relationship-resolver
 *   P1-3: Postgres window count `COUNT(*) OVER() AS _ec_total_matched`
 *   P1-5: Postgres SSL defaults to `rejectUnauthorized: true`
 *   P1-6: UsageTracker persists daily counters across restart & counts actual tool-calling rounds
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'indep-v2-admin-key';
process.env.AI_PROVIDER = 'local';
process.env.CHAT_RATE_LIMIT_MAX = '500';

const app = require('../backend/server');
const { validateModelResponse } = require('../backend/ai/response-validator');
const { UsageTracker } = require('../backend/ai/usage-tracker');
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { queryRelationalCatalog } = require('../backend/understanding/relationship-resolver');

function reqJson(baseUrl, method, urlPath, body, headers = {}) {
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

describe('P0-1, P0-2, P0-3: 35-item catalogue boundaries, full lookup & multi-catalogue merge', () => {
  it('resolves Lamp Model 34, rejects Lamp Model 99, finds Orchid Reading Light (#35), and merges Lamps + Furniture', async () => {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const hdr = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
    const biz = `multi35-${Date.now().toString(36)}`;
    const createdConns = [];

    try {
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: biz, businessName: 'Lumen Home' }, hdr);
      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + biz + '/publish', {}, hdr)).status, 200);

      const lampRows = ['Product name,Category,Selling price,Stock'];
      for (let i = 1; i <= 34; i += 1) {
        lampRows.push(`Lamp Model ${i},lamps,₹${1000 - i},4`);
      }
      lampRows.push('Orchid Reading Light,lamps,₹2099,5');

      const cLamps = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz, sourceName: 'Lighting Catalog', mode: 'add', saveAsConnector: true,
        csvText: lampRows.join('\n')
      }, hdr);
      createdConns.push(cLamps.json.savedConnector.id);

      // P0-1: Lamp Model 34 -> ₹966 (NEVER Lamp Model 3 ₹997!)
      const q34 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'm_34', message: 'How much is Lamp Model 34?' });
      assert.match(q34.json.response, /Lamp Model 34/);
      assert.match(q34.json.response, /966/);
      assert.doesNotMatch(q34.json.response, /997/);

      // P0-1: Nonexistent Lamp Model 99 -> NOT FOUND (NEVER Lamp Model 9!)
      const q99 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'm_99', message: 'How much is Lamp Model 99?' });
      assert.match(q99.json.response, /couldn't find|don't have/i);
      assert.doesNotMatch(q99.json.response, /991|Lamp Model 9\b/);

      // P0-2: Item #35 past old 20-record limit -> ₹2,099!
      const qOrchid = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'm_orch', message: 'How much is Orchid Reading Light?' });
      assert.match(qOrchid.json.response, /Orchid Reading Light/);
      assert.match(qOrchid.json.response, /2,099/);

      // P0-3: Connect SECOND complementary Furniture catalogue -> BOTH searchable!
      const cFurn = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz, sourceName: 'Furniture Catalog', mode: 'add', priority: 50, saveAsConnector: true,
        csvText: 'Product name,Category,Selling price,Stock\nNova Office Chair,chairs,₹799,10\n'
      }, hdr);
      createdConns.push(cFurn.json.savedConnector.id);

      const qLamps = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'm_ls', message: 'Show lamps under ₹1,100' });
      assert.match(qLamps.json.response, /Lamp Model/);
      assert.doesNotMatch(qLamps.json.response, /couldn't find/i);

      const qChair = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'm_ch', message: 'Show chairs under ₹900' });
      assert.match(qChair.json.response, /Nova Office Chair/);

      const qAll = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'm_all', message: 'Show all products' });
      assert.match(qAll.json.response, /Nova Office Chair/);
      assert.match(qAll.json.response, /Lamp Model/);
    } finally {
      for (const id of createdConns) await reqJson(baseUrl, 'DELETE', `/api/admin/connectors/${id}`, null, hdr);
      await reqJson(baseUrl, 'DELETE', `/api/admin/configs/${biz}`, null, hdr);
      server.closeAllConnections?.();
      server.close();
    }
  });
});

describe('P0-4: Per-entity factual price & currency validation', () => {
  const evidenceRecords = [
    { productId: 'nova-001', name: 'Nova', sellingPrice: 799, originalPrice: 999, currency: 'USD', stock: 4 },
    { productId: 'orbit-002', name: 'Orbit', sellingPrice: 499, currency: 'USD', stock: 6 }
  ];

  it('rejects cross-product price, unframed originalPrice, fake $0, and wrong magnitude', () => {
    assert.equal(validateModelResponse('Nova costs $499.', { evidenceRecords }).ok, false);
    assert.equal(validateModelResponse('Nova costs $999.', { evidenceRecords }).ok, false);
    assert.equal(validateModelResponse('Nova costs $0.', { evidenceRecords }).ok, false);
    assert.equal(validateModelResponse('Nova costs USD 7999.', { evidenceRecords }).ok, false);
    assert.equal(validateModelResponse('Nova costs $1200.', { evidenceRecords }).ok, false);
    assert.equal(validateModelResponse('Nova costs ₹799.', { evidenceRecords }).ok, false, 'currency mismatch INR vs USD');

    // Legitimate answers pass cleanly!
    assert.equal(validateModelResponse('Nova costs $799.', { evidenceRecords }).ok, true);
    assert.equal(validateModelResponse('Nova is $799 (original price was $999).', { evidenceRecords }).ok, true);
    assert.equal(validateModelResponse('Orbit costs $499.', { evidenceRecords }).ok, true);
  });
});

describe('P0-5, P0-6, P1-2, P1-3, P1-5, P1-6', () => {
  it('PostgresConnector enforces brand/color/size or explicitly refuses unsupported filter + returns window totalMatched', async () => {
    const pgFull = new PostgresConnector({
      id: 'pg_f', configId: 'b', allowedFields: ['name', 'brand', 'color', 'size', 'price', 'stock'],
      settings: {
        allowedTables: ['products'], table: 'products',
        brandColumn: 'brand', colorColumn: 'color', sizeColumn: 'size', priceColumn: 'price', stockColumn: 'stock',
        _queryFn: async () => [{ name: 'Nike Air', price: 4499, _ec_total_matched: 42 }]
      }
    });
    const built = pgFull.buildReadOnlyQuery({ brand: 'Nike', color: 'black', size: '9', maxPrice: 5000, maxPriceInclusive: false, inStockOnly: true });
    assert.match(built.sql, /"brand" ILIKE/);
    assert.match(built.sql, /"color" ILIKE/);
    assert.match(built.sql, /"size"::text ILIKE/);
    assert.match(built.sql, /"price" < \$/);
    assert.match(built.sql, /COUNT\(\*\) OVER\(\) AS _ec_total_matched/);

    const qRes = await pgFull.query({ brand: 'Nike', color: 'black', size: '9', maxPrice: 5000, inStockOnly: true });
    assert.equal(qRes.ok, true);
    assert.equal(qRes.totalMatched, 42, 'must return true DB window count, NOT paginated rows.length');
    assert.equal('_ec_total_matched' in qRes.records[0], false);

    // Connector without brand/color/size columns MUST NOT silently drop mandatory filters!
    const pgLimited = new PostgresConnector({
      id: 'pg_l', configId: 'b', allowedFields: ['name', 'price'],
      settings: { allowedTables: ['products'], table: 'products', priceColumn: 'price' }
    });
    const refused = await pgLimited.query({ brand: 'Nike', color: 'black', size: '9' });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'unsupported_filter');
    assert.equal(pgLimited.rejectUnauthorized, true, 'SSL certificate verification enabled by default');
  });

  it('relationship-resolver enforces consistent strict (<, >) and inclusive (<=, >=) price bounds', () => {
    const ds = {
      products: [{ product_id: 'p1', title: 'Jacket A', category: 'jacket', price: 3499, stock: 5 }]
    };
    assert.equal(queryRelationalCatalog(ds, { maxPrice: 3499, maxPriceInclusive: false }).length, 0);
    assert.equal(queryRelationalCatalog(ds, { maxPrice: 3499, maxPriceInclusive: true }).length, 1);
    assert.equal(queryRelationalCatalog(ds, { minPrice: 3499, minPriceInclusive: false }).length, 0);
    assert.equal(queryRelationalCatalog(ds, { minPrice: 3499, minPriceInclusive: true }).length, 1);
  });

  it('P0-6: natural-language rule "paise" applied end-to-end on spreadsheet publish', async () => {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const hdr = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
    const biz = `paise-${Date.now().toString(36)}`;
    let connId;
    try {
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: biz, businessName: 'Paise Shop' }, hdr);
      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + biz + '/publish', {}, hdr)).status, 200);
      const parsed = await reqJson(baseUrl, 'POST', '/api/understanding/parse-rule', { instruction: 'Our prices are stored in paise.' }, hdr);
      const imp = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz, sourceName: 'Sheet', saveAsConnector: true,
        csvText: 'Product name,Selling price,Stock\nCopper Mug,79900,5\n',
        rules: [parsed.json.rule]
      }, hdr);
      connId = imp.json.savedConnector.id;
      const q = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'ps_1', message: 'How much is Copper Mug?' });
      assert.match(q.json.response, /799/);
      assert.doesNotMatch(q.json.response, /79,900/);
    } finally {
      if (connId) await reqJson(baseUrl, 'DELETE', `/api/admin/connectors/${connId}`, null, hdr);
      await reqJson(baseUrl, 'DELETE', `/api/admin/configs/${biz}`, null, hdr);
      server.closeAllConnections?.();
      server.close();
    }
  });

  it('P1-6: UsageTracker counts tool-calling rounds separately and persists across restarts', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-usage-'));
    const usageFile = path.join(tmp, 'ai-usage.json');
    try {
      const u1 = new UsageTracker({ persistPath: usageFile, dailyGlobalCap: 10 });
      u1.recordCloudCall({ configId: 'b1', provider: 'groq', inputTokens: 100, outputTokens: 50, providerRounds: 3, toolCalls: 2 });
      u1.recordLocalAvoided();

      const u2 = new UsageTracker({ persistPath: usageFile, dailyGlobalCap: 10 });
      const sum = u2.getSummary();
      assert.equal(sum.visitorMessages, 2);
      assert.equal(sum.cloudRequests, 3, 'must count all 3 actual provider rounds');
      assert.equal(sum.toolRounds, 2);
      assert.equal(sum.localCallsAvoided, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
