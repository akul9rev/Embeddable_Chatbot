'use strict';

/**
 * Permanent Regression Suite for ALL 10 Independent Inspection Findings (commit 56254c1):
 *   P0-1: Freshness — live price edit (₹499 -> ₹899) with identical id/version/updatedAt/count
 *   P0-2: Priority — higher-priority remote REST API (₹899, p=100) overrides old CSV (₹499, p=1)
 *         across exact lookup, listing, filtered query, and deduplicated count (1, NOT 2!)
 *   P0-3: Validator — rejects collective "both cost $499", bare "priced at 499",
 *         and pronoun availability contradiction ("Nova costs $799. It is in stock.")
 *   P1-4: Inventory count — "How many lamps are in stock?" and "How many lamps are available?" -> 2 (not 3!)
 *   P1-5: Nonexistent variant — "How much is Orbit Lamp Deluxe?" -> NOT FOUND (never Orbit Lamp)
 *   P1-6: Comparison missing model — "Compare Orbit Lamp and Orbit Lamp Max" -> reports missing model
 *   P1-7: Catalog-driven SKU lookup — A-101, 123456, lamp_black_01, PROD12345
 *   P1-8: Dashboard draft rule isolation & reset/remove controls (static contract check)
 *   P1-9: Comparison source attribution cites ALL unique matched connectors
 *   P1-10: Dashboard publish order validates config BEFORE saving spreadsheet connector
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'indep-v4-admin-key';
process.env.AI_PROVIDER = 'local';
process.env.CHAT_RATE_LIMIT_MAX = '500';

const app = require('../backend/server');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');
const { validateModelResponse } = require('../backend/ai/response-validator');

function makeLiveConnector({ id, name, type = 'rest-api', capability = 'products', priority = 100, updatedAt = '2026-01-01T00:00:00.000Z', getRows }) {
  return {
    id,
    name,
    type,
    capability,
    priority,
    version: 1,
    updatedAt,
    enabled: true,
    loadRecords: type === 'json' || type === 'csv' ? () => getRows() : undefined,
    async query(params = {}) {
      let rows = getRows().slice();
      if (params.category) {
        const cat = String(params.category).toLowerCase();
        rows = rows.filter(r => String(r.category || '').toLowerCase() === cat);
      }
      if (params.maxPrice != null) {
        rows = rows.filter(r => Number(r.price) <= Number(params.maxPrice));
      }
      if (params.minPrice != null) {
        rows = rows.filter(r => Number(r.price) >= Number(params.minPrice));
      }
      if (params.inStockOnly) {
        rows = rows.filter(r => Number(r.stock) > 0);
      }
      if (params.query) {
        const q = String(params.query).toLowerCase();
        const filtered = rows.filter(r =>
          String(r.name || '').toLowerCase().includes(q) ||
          String(r.sku || '').toLowerCase().includes(q) ||
          String(r.category || '').toLowerCase().includes(q)
        );
        if (filtered.length) rows = filtered;
      }
      return {
        ok: true,
        records: rows.slice(0, Number(params.limit) || 20),
        totalMatched: rows.length,
        sources: [{ label: name, type }]
      };
    }
  };
}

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

describe('P0-1: Connector record freshness (no stale price caching)', () => {
  it('immediately reflects a live price change from ₹499 to ₹899 with identical connector metadata', async () => {
    let currentPrice = 499;
    const csvConn = makeLiveConnector({
      id: 'live-csv',
      name: 'Live Lamp Feed',
      type: 'csv',
      priority: 10,
      updatedAt: '2026-01-01T00:00:00.000Z',
      getRows: () => [{ sku: 'L-001', name: 'Nova Lamp', category: 'lamps', price: currentPrice, stock: 5, currency: 'INR' }]
    });

    const first = await routeWithDeterministicAgent('How much is Nova Lamp?', [csvConn], {});
    assert.equal(first.handled, true);
    assert.match(first.answer, /499/);

    // Mutate price in place — id, version, updatedAt, and record count remain IDENTICAL!
    currentPrice = 899;

    const second = await routeWithDeterministicAgent('How much is Nova Lamp?', [csvConn], {});
    assert.equal(second.handled, true);
    assert.match(second.answer, /899/);
    assert.doesNotMatch(second.answer, /499/);
  });
});

describe('P0-2: Unified priority & deduplication across local + remote connectors', () => {
  it('higher-priority REST API (₹899, p=100) wins over old CSV (₹499, p=1) on lookup, list, filter, and count', async () => {
    const oldCsv = makeLiveConnector({
      id: 'old-csv',
      name: 'Old Spreadsheet',
      type: 'csv',
      priority: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      getRows: () => [{ sku: 'L-001', name: 'Nova Lamp', category: 'lamps', price: 499, stock: 3, currency: 'INR' }]
    });
    const liveRest = makeLiveConnector({
      id: 'live-api',
      name: 'Live REST API',
      type: 'rest-api',
      priority: 100,
      updatedAt: '2026-01-02T00:00:00.000Z',
      getRows: () => [{ sku: 'L-001', name: 'Nova Lamp', category: 'lamps', price: 899, stock: 3, currency: 'INR' }]
    });

    const qExact = await routeWithDeterministicAgent('How much is Nova Lamp?', [oldCsv, liveRest], {});
    assert.match(qExact.answer, /899/);
    assert.doesNotMatch(qExact.answer, /499/);

    const qList = await routeWithDeterministicAgent('Show lamps', [oldCsv, liveRest], {});
    assert.match(qList.answer, /899/);
    assert.doesNotMatch(qList.answer, /499/);
    assert.equal(qList.records.length, 1);

    const qFiltered = await routeWithDeterministicAgent('Show lamps under ₹600', [oldCsv, liveRest], {});
    assert.equal(qFiltered.records.length, 0);
    assert.doesNotMatch(qFiltered.answer, /499/);

    const qCount = await routeWithDeterministicAgent('How many lamps do you have?', [oldCsv, liveRest], {});
    assert.match(qCount.answer, /\*\*1\*\*/);
    assert.equal(qCount.totalMatched, 1);
  });

  it('surfaces unavailable remote source explicitly instead of silently hiding failure', async () => {
    const brokenRest = {
      id: 'broken-api',
      name: 'Broken REST API',
      type: 'rest-api',
      capability: 'products',
      priority: 100,
      enabled: true,
      async query() {
        return { ok: false, error: 'timeout' };
      }
    };
    const res = await routeWithDeterministicAgent('Show lamps', [brokenRest], {});
    assert.equal(res, null); // does not fake an empty "0 lamps" response
  });
});

describe('P0-3: Response validator catches collective, bare-number, and availability hallucinations', () => {
  const evidenceRecords = [
    { name: 'Nova', sellingPrice: 799, price: 799, stock: 0, currency: 'USD' },
    { name: 'Orbit', sellingPrice: 499, price: 499, stock: 4, currency: 'USD' }
  ];

  it('accepts accurate multi-product prices and honest out-of-stock statement', () => {
    assert.equal(validateModelResponse('Nova costs $799 and Orbit costs $499.', { evidenceRecords }).ok, true);
    assert.equal(validateModelResponse('Nova costs $799. It is out of stock.', { evidenceRecords }).ok, true);
  });

  it('rejects wrong individual price, collective "both cost $499", bare "priced at 499", and pronoun stock lie', () => {
    assert.equal(validateModelResponse('Nova costs $499 and Orbit costs $499.', { evidenceRecords }).ok, false);

    const collective = validateModelResponse('Nova and Orbit both cost $499.', { evidenceRecords });
    assert.equal(collective.ok, false);
    assert.equal(collective.reason, 'entity_price_mismatch');

    const bare = validateModelResponse('Nova is priced at 499.', { evidenceRecords });
    assert.equal(bare.ok, false);
    assert.equal(bare.reason, 'entity_price_mismatch');

    const stockLie = validateModelResponse('Nova costs $799. It is in stock.', { evidenceRecords });
    assert.equal(stockLie.ok, false);
    assert.equal(stockLie.reason, 'availability_mismatch');
  });
});

describe('P1-4, P1-5, P1-6, P1-7, P1-9: Inventory count, variants, comparisons, SKUs, attribution', () => {
  it('counts only in-stock/available lamps, rejects nonexistent variants/comparisons, resolves varied SKUs, and attributes all comparison sources', async () => {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const hdr = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
    const biz = `v4fix-${Date.now().toString(36)}`;
    const connIds = [];

    try {
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: biz, businessName: 'Lamp Lab' }, hdr);

      const imp1 = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz,
        sourceName: 'Main Lamps',
        saveAsConnector: true,
        csvText: [
          'SKU,Product name,Category,Selling price,Stock',
          'A-101,Nova Lamp,lamps,₹799,0',
          '123456,Orbit Lamp,lamps,₹999,4',
          'lamp_black_01,Orbit Lamp Pro,lamps,₹1299,5'
        ].join('\n')
      }, hdr);
      assert.equal(imp1.status, 201);
      connIds.push(imp1.json.savedConnector.id);

      const imp2 = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz,
        sourceName: 'Desk Collection',
        saveAsConnector: true,
        csvText: [
          'SKU,Product name,Category,Selling price,Stock',
          'PROD12345,Zen Desk Light,lights,₹1499,6'
        ].join('\n')
      }, hdr);
      assert.equal(imp2.status, 201);
      connIds.push(imp2.json.savedConnector.id);

      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + biz + '/publish', {}, hdr)).status, 200);

      // P1-4: in-stock list & availability counts
      const qInStockList = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 's4_1', message: 'Show in-stock lamps' });
      assert.match(qInStockList.json.response, /Orbit Lamp/);
      assert.doesNotMatch(qInStockList.json.response, /Nova Lamp/);

      const qInStockCnt = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 's4_2', message: 'How many lamps are in stock?' });
      assert.match(qInStockCnt.json.response, /\*\*2\*\*/);

      const qAvailCnt = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 's4_3', message: 'How many lamps are available?' });
      assert.match(qAvailCnt.json.response, /\*\*2\*\*/);

      const qTotalCnt = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 's4_4', message: 'How many lamps do you have?' });
      assert.match(qTotalCnt.json.response, /\*\*3\*\*/);

      // P1-5: Nonexistent variant "Orbit Lamp Deluxe"
      const qDeluxe = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 's4_5', message: 'How much is Orbit Lamp Deluxe?' });
      assert.match(qDeluxe.json.response, /couldn't find/i);
      assert.doesNotMatch(qDeluxe.json.response, /999/);

      // P1-6: Comparison with nonexistent "Orbit Lamp Max"
      const qCmpBad = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 's4_6', message: 'Compare Orbit Lamp and Orbit Lamp Max' });
      assert.match(qCmpBad.json.response, /couldn't find/i);
      assert.match(qCmpBad.json.response, /Orbit Lamp Max/i);

      // P1-7: Broad catalog-driven SKU recognition
      const qSku1 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 's4_7', message: 'Price of A-101?' });
      assert.match(qSku1.json.response, /Nova Lamp/);
      assert.match(qSku1.json.response, /799/);

      const qSku2 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 's4_8', message: 'Do you have 123456 in stock?' });
      assert.match(qSku2.json.response, /Orbit Lamp/);
      assert.match(qSku2.json.response, /999/);

      const qSku3 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 's4_9', message: 'Tell me about lamp_black_01' });
      assert.match(qSku3.json.response, /Orbit Lamp Pro/);
      assert.match(qSku3.json.response, /1,299/);

      const qSku4 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 's4_10', message: 'How much is PROD12345?' });
      assert.match(qSku4.json.response, /Zen Desk Light/);
      assert.match(qSku4.json.response, /1,499/);

      // P1-9: Comparison across TWO different connectors cites BOTH sources
      const qCmpTwo = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 's4_11', message: 'Compare Orbit Lamp and Zen Desk Light' });
      assert.match(qCmpTwo.json.response, /Orbit Lamp/);
      assert.match(qCmpTwo.json.response, /Zen Desk Light/);
      const srcLabels = (qCmpTwo.json.sources || []).map(s => s.label);
      assert.ok(srcLabels.includes('Main Lamps'), `Expected Main Lamps in ${JSON.stringify(srcLabels)}`);
      assert.ok(srcLabels.includes('Desk Collection'), `Expected Desk Collection in ${JSON.stringify(srcLabels)}`);
    } finally {
      for (const id of connIds) await reqJson(baseUrl, 'DELETE', `/api/admin/connectors/${id}`, null, hdr);
      await reqJson(baseUrl, 'DELETE', `/api/admin/configs/${biz}`, null, hdr);
      server.closeAllConnections?.();
      server.close();
    }
  });
});

describe('P1-8 & P1-10: Dashboard rule isolation & atomic publish order', () => {
  it('resets draft rules, exposes remove/clear controls, and publishes config BEFORE saving spreadsheet connector', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'demo', 'dashboard.html'), 'utf8');
    assert.match(html, /function resetWizDraftState\(\)/);
    assert.match(html, /function renderWizRules\(\)/);
    assert.match(html, /id="wiz-clear-rules-btn"/);
    assert.match(html, /data-rm-rule=/);

    const publishHandlerStart = html.indexOf("document.getElementById('wiz-publish-btn').addEventListener");
    assert.ok(publishHandlerStart > 0);
    const snippet = html.slice(publishHandlerStart, publishHandlerStart + 900);
    assert.match(snippet, /spreadsheet:/, 'Expected atomic publish payload to include spreadsheet');
    assert.match(snippet, /\/publish/, 'Expected single atomic /publish call');
  });
});
