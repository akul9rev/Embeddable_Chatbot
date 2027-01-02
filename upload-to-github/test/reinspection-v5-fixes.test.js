'use strict';

/**
 * Permanent Regression Suite for ALL Reinspection Findings (post-54fe5a7):
 *   P0-1: Authoritative remote conflict resolution BEYOND 200 records (201 items!)
 *   P0-2: Distinct SKUs (AA-001 vs AA-002) with identical product name ("Metro Lamp") remain distinct!
 *   P0-3: Negative availability filtering ("How many lamps are out of stock?", "Show sold out lamps")
 *   P0-4: Hallucination validator rejects wrong stock units, unverified discount %, and unapproved free shipping
 *   P0-5: Instrumented proof that CatalogIndex is ACTUALLY CALLED during real CSV-backed chatbot requests!
 *   P1-6: Atomic publish validates spreadsheet BEFORE mutating config (invalid sheet leaves config unchanged!)
 *   P1-7/8: Postgres descending tuple cursor pagination: `("price", "id") < ($1, $2) ORDER BY "price" DESC, "id" DESC`
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'indep-v5-admin-key';
process.env.AI_PROVIDER = 'local';
process.env.CHAT_RATE_LIMIT_MAX = '500';

const app = require('../backend/server');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');
const { validateModelResponse } = require('../backend/ai/response-validator');
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { CsvConnector } = require('../backend/connectors/csv-connector');
const { clearSharedCatalogCache } = require('../backend/connectors/catalog-index');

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

describe('P0-1: Authoritative conflict resolution beyond 200 remote records', () => {
  it('shadows item #201 priced ₹499 locally when live remote has ₹899 and keeps count at 201', async () => {
    const remoteRows = [];
    for (let i = 1; i <= 201; i++) {
      remoteRows.push({
        sku: `L-${String(i).padStart(3, '0')}`,
        name: `Lamp ${i}`,
        category: 'lamps',
        price: 899,
        stock: 5,
        currency: 'INR'
      });
    }
    const remoteBySku = new Map(remoteRows.map(r => [r.sku.toLowerCase(), r]));

    const highPriorityRemote = {
      id: 'rem-201',
      name: 'Live API 201',
      type: 'rest-api',
      capability: 'products',
      priority: 100,
      enabled: true,
      async lookupByIds(ids = []) {
        const hits = ids.map(id => remoteBySku.get(String(id).toLowerCase())).filter(Boolean);
        return { ok: true, records: hits };
      },
      async query(params = {}) {
        let rows = remoteRows.slice();
        if (params.sku) {
          const hit = remoteBySku.get(String(params.sku).toLowerCase());
          rows = hit ? [hit] : [];
        }
        if (params.maxPrice != null) rows = rows.filter(r => r.price < Number(params.maxPrice));
        return {
          ok: true,
          records: rows.slice(0, Number(params.limit) || 20),
          totalMatched: rows.length,
          sources: [{ label: 'Live API 201', type: 'rest-api' }]
        };
      }
    };

    const oldCsv = {
      id: 'old-csv-201',
      name: 'Old CSV',
      type: 'csv',
      capability: 'products',
      priority: 1,
      enabled: true,
      loadRecords: () => [
        { sku: 'L-201', name: 'Lamp 201', category: 'lamps', price: 499, stock: 5, currency: 'INR' }
      ]
    };

    const qUnder600 = await routeWithDeterministicAgent('Show lamps under ₹600', [oldCsv, highPriorityRemote], {});
    assert.equal(qUnder600.records.length, 0);
    assert.doesNotMatch(qUnder600.answer, /499/);

    const qCount = await routeWithDeterministicAgent('How many lamps do you have?', [oldCsv, highPriorityRemote], {});
    assert.match(qCount.answer, /\*\*201\*\*/);
    assert.equal(qCount.totalMatched, 201);
  });
});

describe('P0-2: Distinct SKUs with identical product names remain distinct', () => {
  it('keeps AA-001 (₹999, stock 0) and AA-002 (₹599, stock 4) both named Metro Lamp', async () => {
    const conn = {
      id: 'dup-name',
      name: 'Metro Catalog',
      type: 'csv',
      capability: 'products',
      priority: 10,
      enabled: true,
      loadRecords: () => [
        { sku: 'AA-001', name: 'Metro Lamp', category: 'lamps', price: 999, stock: 0, currency: 'INR' },
        { sku: 'AA-002', name: 'Metro Lamp', category: 'lamps', price: 599, stock: 4, currency: 'INR' }
      ]
    };

    const qSku = await routeWithDeterministicAgent('How much is AA-002?', [conn], {});
    assert.match(qSku.answer, /599/);
    assert.match(qSku.answer, /4 left/);

    const qInStock = await routeWithDeterministicAgent('Show in-stock lamps', [conn], {});
    assert.equal(qInStock.records.length, 1);
    assert.match(qInStock.answer, /599/);

    const qCount = await routeWithDeterministicAgent('How many lamps do you have?', [conn], {});
    assert.match(qCount.answer, /\*\*2\*\*/);
    assert.equal(qCount.totalMatched, 2);
  });
});

describe('P0-3: Negative availability filtering (out of stock / sold out)', () => {
  it('counts and lists ONLY out-of-stock / sold-out lamps accurately', async () => {
    const conn = {
      id: 'avail-3',
      name: 'Stock Test',
      type: 'csv',
      capability: 'products',
      priority: 10,
      enabled: true,
      loadRecords: () => [
        { sku: 'S-1', name: 'Nova Lamp', category: 'lamps', price: 799, stock: 0, currency: 'INR' },
        { sku: 'S-2', name: 'Orbit Lamp', category: 'lamps', price: 999, stock: 4, currency: 'INR' },
        { sku: 'S-3', name: 'Halo Lamp', category: 'lamps', price: 1199, stock: 6, currency: 'INR' }
      ]
    };

    const qIn = await routeWithDeterministicAgent('How many lamps are in stock?', [conn], {});
    assert.match(qIn.answer, /\*\*2\*\*/);

    const qOut = await routeWithDeterministicAgent('How many lamps are out of stock?', [conn], {});
    assert.match(qOut.answer, /\*\*1\*\*/);

    const qSoldOut = await routeWithDeterministicAgent('Show lamps that are sold out', [conn], {});
    assert.equal(qSoldOut.records.length, 1);
    assert.match(qSoldOut.answer, /Nova Lamp/);
    assert.doesNotMatch(qSoldOut.answer, /Orbit Lamp|Halo Lamp/);
  });
});

describe('P0-4: Validator catches wrong quantities, unverified discount %, and unapproved free shipping', () => {
  const evidenceRecords = [
    { name: 'Nova', sellingPrice: 799, price: 799, stock: 0, currency: 'USD' },
    { name: 'Orbit', sellingPrice: 499, price: 499, stock: 2, currency: 'USD' }
  ];

  it('rejects quantity lies, unverified discount %, and unapproved free shipping', () => {
    const qtyBad = validateModelResponse('Orbit has 75 units left.', { evidenceRecords });
    assert.equal(qtyBad.ok, false);
    assert.equal(qtyBad.reason, 'quantity_mismatch');

    const discBad = validateModelResponse('Orbit costs $499 with a 50% discount.', { evidenceRecords });
    assert.equal(discBad.ok, false);
    assert.equal(discBad.reason, 'unverified_discount');

    const shipBad = validateModelResponse('Nova costs $799. Shipping is free.', { evidenceRecords });
    assert.equal(shipBad.ok, false);
    assert.equal(shipBad.reason, 'unverified_policy_claim');

    // Legitimate claims pass!
    assert.equal(validateModelResponse('Orbit costs $499 and has 2 units left.', { evidenceRecords }).ok, true);
    assert.equal(validateModelResponse('Nova costs $799. Free shipping on orders over $500.', {
      evidenceRecords,
      knowledgeText: 'We offer free shipping on orders over $500.'
    }).ok, true);
  });
});

describe('P0-5: Real CatalogIndex usage proof on CSV-backed queries', () => {
  it('invokes CatalogIndex.bySku, findCandidatesForText, and narrowCandidates on a 1,000-row CSV catalog', async () => {
    clearSharedCatalogCache();
    const lines = ['sku,name,category,price,stock'];
    for (let i = 0; i < 1000; i++) {
      lines.push(`CSV-${i},Widget Lamp ${i},lamps,${500 + (i % 500)},${i % 5}`);
    }
    const conn = new CsvConnector({
      id: 'big-csv-idx',
      name: 'Big CSV',
      capability: 'products',
      priority: 10,
      settings: { csvText: lines.join('\n') }
    });

    const idx = conn.getIndex();
    assert.ok(idx, 'Expected CatalogIndex to be built for 1,000-row CSV');
    assert.equal(idx.stats.tokenLookupCalls, 0);
    assert.equal(idx.stats.narrowCalls, 0);

    const qExact = await routeWithDeterministicAgent('How much is Widget Lamp 998?', [conn], {});
    assert.match(qExact.answer, /Widget Lamp 998/);
    assert.ok(idx.stats.tokenLookupCalls >= 1, 'Expected exact product lookup to call CatalogIndex.findCandidatesForText()');

    const qSku = await routeWithDeterministicAgent('Price of CSV-997?', [conn], {});
    assert.match(qSku.answer, /Widget Lamp 997/);

    const qPrice = await routeWithDeterministicAgent('Show lamps under ₹550', [conn], {});
    assert.ok(idx.stats.narrowCalls >= 1, 'Expected price filtering to call CatalogIndex.narrowCandidates()');
    assert.ok(qPrice.records.length > 0);
  });
});

describe('P1-6: Atomic publish validates spreadsheet before mutating config', () => {
  it('leaves config completely unpublished if attached spreadsheet violates validation rules', async () => {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const hdr = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
    const biz = `atom-${Date.now().toString(36)}`;

    try {
      const badRes = await reqJson(baseUrl, 'POST', `/api/admin/configs/${biz}/publish`, {
        config: { id: biz, businessName: 'Atomic Test Store' },
        spreadsheet: {
          sourceName: 'Bad Sheet',
          csvText: 'name,cost_price,price\nLamp,100,200',
          mappings: [{ sourceField: 'cost_price', semanticRole: 'purchase_cost', visibility: 'public', confirmed: true }]
        }
      }, hdr);
      assert.equal(badRes.status, 400);

      // Config must NOT have been published!
      const check = await reqJson(baseUrl, 'GET', `/api/admin/configs/${biz}`, null, hdr);
      assert.equal(check.status, 404);
    } finally {
      await reqJson(baseUrl, 'DELETE', `/api/admin/configs/${biz}`, null, hdr);
      server.closeAllConnections?.();
      server.close();
    }
  });
});

describe('P1-7 & P1-8: Postgres direction-aware tuple cursor pagination', () => {
  it('uses < for DESC price sort with unique tie-breaker column and rejects scalar cursor on price sort', async () => {
    const pg = new PostgresConnector({
      id: 'pg-tuple',
      name: 'PG Tuple',
      capability: 'products',
      allowedFields: ['id', 'price', 'name', 'stock'],
      settings: { table: 'products', allowedTables: ['products'], priceColumn: 'price', stockColumn: 'stock', cursorColumn: 'id' }
    });

    const descBuilt = pg.buildReadOnlyQuery({
      sortBy: 'price_desc',
      afterCursor: { value: 900, tieBreaker: 42 },
      limit: 10,
      includeTotalCount: false
    });
    assert.match(descBuilt.sql, /\(\("price", "id"\) < \(\$1, \$2\) OR "price" IS NULL\)/);
    assert.match(descBuilt.sql, /ORDER BY "price" DESC NULLS LAST, "id" DESC/);
    assert.deepEqual(descBuilt.values, [900, 42, 10]);

    const ascBuilt = pg.buildReadOnlyQuery({
      sortBy: 'price_asc',
      afterCursor: { value: 500, tieBreaker: 10 },
      limit: 10
    });
    assert.match(ascBuilt.sql, /\(\("price", "id"\) > \(\$1, \$2\) OR "price" IS NULL\)/);
    assert.match(ascBuilt.sql, /ORDER BY "price" ASC NULLS LAST, "id" ASC/);

    const badScalar = await pg.query({ sortBy: 'price_desc', afterCursor: 900 }, {});
    assert.equal(badScalar.ok, false);
    assert.equal(badScalar.error, 'unsupported_filter');

    const outOfStockBuilt = pg.buildReadOnlyQuery({ availabilityStatus: 'out_of_stock', limit: 10 });
    assert.match(outOfStockBuilt.sql, /"stock" <= 0/);
  });
});
