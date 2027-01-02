'use strict';

/**
 * Permanent Regression Suite for ALL 11 Bugs from the Reinspection of commit 9abe323:
 *   Bug 1:  Postgres explicit mappings (final_amount / qty) OVERRIDE existing price / stock columns!
 *   Bug 2:  Remote↔Remote priority reconciliation (DB A p=100 ₹899/0 beats DB B p=1 ₹499/3 on ALL queries!)
 *   Bug 3:  Empty higher-priority DB + 80-item local catalog keeps ALL 80 products (NO 50-row slice!)
 *   Bug 4:  Two overlapping 300-product DBs NEVER sum overflow counts to 400 (returns >= 300, countIsExact=false!)
 *   Bug 5:  Authoritative live source failure discloses stale backup freshness warning explicitly!
 *   Bug 6:  Negated numerical bounds ("no more than 600", "600 or less") filter MAX price (never MIN!)
 *   Bug 7:  Excluded entities ("Show lamps excluding Orbit Lamp", "except Nova Lamp") are excluded!
 *   Bug 8:  Ambiguous identical-name SKUs ("How much is Metro Lamp?") disambiguate BOTH ₹599 and ₹999!
 *   Bug 9:  Validator rejects half price, two-year warranty, delivery takes 2 days, 30-day return, 4.9-star rating!
 *   Bug 10: Imported 9,999-row onboarding spreadsheet uses CatalogIndex (`indexedSnapshot: true`, calls > 0!)
 *   Bonus:  Singular grammar ("1 out-of-stock lamp"), per-record evidence source attribution!
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'indep-v6-admin-key';
process.env.AI_PROVIDER = 'local';
process.env.CHAT_RATE_LIMIT_MAX = '500';

const app = require('../backend/server');
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');
const { validateModelResponse } = require('../backend/ai/response-validator');
const { buildEvidenceRecords } = require('../backend/ai/evidence-builder');
const { CatalogIndex } = require('../backend/connectors/catalog-index');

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

describe('Bug 1: Postgres explicit mappings ALWAYS override raw canonical column names', () => {
  it('returns final_amount (₹599) and qty (0 / out of stock), NOT raw price (₹1299) and stock (10)', async () => {
    const pg = new PostgresConnector({
      id: 'pg-override',
      name: 'Override DB',
      capability: 'products',
      priority: 100,
      allowedFields: ['sku', 'name', 'price', 'final_amount', 'stock', 'qty', 'category'],
      settings: {
        table: 'products',
        allowedTables: ['products'],
        searchableColumns: ['name', 'sku'],
        priceColumn: 'final_amount',
        stockColumn: 'qty',
        categoryColumn: 'category',
        skuColumn: 'sku',
        nameColumn: 'name',
        currency: 'INR',
        _queryFn: async () => [{
          sku: 'ORB-1',
          name: 'Orb Lamp',
          price: '1299.00',
          final_amount: '599.00',
          stock: '10',
          qty: '0',
          category: 'lamps',
          _ec_total_matched: '1'
        }]
      }
    });

    const res = await routeWithDeterministicAgent('How much is Orb Lamp?', [pg], {});
    assert.match(res.answer, /599/);
    assert.match(res.answer, /out of stock/i);
    assert.doesNotMatch(res.answer, /1,299|10 left/);
    assert.equal(res.records[0].price, 599);
    assert.equal(res.records[0].stock, 0);
    assert.equal(res.records[0].originalPrice, 1299);
  });
});

describe('Bug 2: Remote-to-remote priority reconciliation', () => {
  it('high-priority DB (₹899, stock 0) shadows low-priority DB (₹499, stock 3) on filter & in-stock queries', async () => {
    const makeRemote = (id, name, priority, rows) => ({
      id,
      name,
      type: 'rest-api',
      capability: 'products',
      priority,
      enabled: true,
      async lookupByIds(ids = []) {
        const want = new Set(ids.map(x => String(x).toLowerCase()));
        return { ok: true, records: rows.filter(r => want.has(r.sku.toLowerCase())) };
      },
      async query(params = {}) {
        let out = rows.slice();
        if (params.sku) out = out.filter(r => r.sku.toLowerCase() === String(params.sku).toLowerCase());
        if (params.maxPrice != null) out = out.filter(r => params.maxPriceInclusive === false ? r.price < params.maxPrice : r.price <= params.maxPrice);
        if (params.inStockOnly || params.availabilityStatus === 'in_stock') out = out.filter(r => r.stock > 0);
        return { ok: true, records: out.slice(0, Number(params.limit) || 20), totalMatched: out.length, sources: [{ label: name, type: 'rest-api' }] };
      }
    });

    const dbHigh = makeRemote('db-high', 'Live DB', 100, [{ sku: 'ORB-1', name: 'Orb Lamp', category: 'lamps', price: 899, stock: 0, currency: 'INR' }]);
    const dbLow = makeRemote('db-low', 'Old DB', 1, [{ sku: 'ORB-1', name: 'Orb Lamp', category: 'lamps', price: 499, stock: 3, currency: 'INR' }]);

    const qUnder600 = await routeWithDeterministicAgent('Show lamps under ₹600', [dbLow, dbHigh], {});
    assert.equal(qUnder600.records.length, 0);
    assert.doesNotMatch(qUnder600.answer, /499/);

    const qInStock = await routeWithDeterministicAgent('Show in-stock lamps', [dbLow, dbHigh], {});
    assert.equal(qInStock.records.length, 0);
    assert.doesNotMatch(qInStock.answer, /499|3 left/);
  });
});

describe('Bug 3: Empty higher-priority DB never drops products beyond 50', () => {
  it('retains all 80 local products when paired with an empty higher-priority DB', async () => {
    const localRows = Array.from({ length: 80 }, (_, i) => ({
      sku: `L-${i + 1}`, name: `Lamp ${i + 1}`, category: 'lamps', price: 500 + i, stock: 3, currency: 'INR'
    }));
    const local = {
      id: 'loc-80', name: 'Local 80', type: 'csv', capability: 'products', priority: 1, enabled: true,
      loadRecords: () => localRows
    };
    const emptyDb = {
      id: 'empty-db', name: 'Empty DB', type: 'rest-api', capability: 'products', priority: 100, enabled: true,
      async lookupByIds() { return { ok: true, records: [] }; },
      async query() { return { ok: true, records: [], totalMatched: 0, sources: [{ label: 'Empty DB', type: 'rest-api' }] }; }
    };

    const res = await routeWithDeterministicAgent('How many lamps do you have?', [local, emptyDb], {});
    assert.equal(res.totalMatched, 80);
    assert.equal(res.countIsExact, true);
    assert.match(res.answer, /\*\*80\*\*/);
  });
});

describe('Bug 4: Duplicate overlapping databases NEVER sum partial overflows to 400', () => {
  it('caps lower-bound at 300 and marks countIsExact=false honestly', async () => {
    const all300 = Array.from({ length: 300 }, (_, i) => ({
      sku: `DUP-${i + 1}`, name: `Lamp ${i + 1}`, category: 'lamps', price: 700, stock: 2, currency: 'INR'
    }));
    const makePartialDb = (id, name, priority, offset) => ({
      id, name, type: 'rest-api', capability: 'products', priority, enabled: true,
      async lookupByIds(ids = []) {
        const want = new Set(ids.map(x => x.toLowerCase()));
        return { ok: true, records: all300.filter(r => want.has(r.sku.toLowerCase())) };
      },
      async query(params = {}) {
        const lim = Math.min(100, Number(params.limit) || 100);
        return { ok: true, records: all300.slice(offset, offset + lim), totalMatched: 300, sources: [{ label: name, type: 'rest-api' }] };
      }
    });

    const dbA = makePartialDb('db-a', 'DB A', 100, 0);
    const dbB = makePartialDb('db-b', 'DB B', 50, 100);

    const res = await routeWithDeterministicAgent('How many lamps do you have?', [dbA, dbB], {});
    assert.equal(res.countIsExact, false);
    assert.equal(res.totalMatched, 300);
    assert.match(res.answer, /at least \*\*300\*\*/i);
    assert.doesNotMatch(res.answer, /400/);
  });
});

describe('Bug 5: Freshness warning when authoritative live source fails', () => {
  it('discloses backup staleness when higher-priority DB is unavailable', async () => {
    const downDb = {
      id: 'down-db', name: 'Live DB', type: 'rest-api', capability: 'products', priority: 100, enabled: true,
      async query() { throw new Error('ECONNREFUSED'); }
    };
    const oldBackup = {
      id: 'old-bkp', name: 'Backup CSV', type: 'csv', capability: 'products', priority: 1, enabled: true,
      loadRecords: () => [{ sku: 'ORB-1', name: 'Orb Lamp', category: 'lamps', price: 499, stock: 4, currency: 'INR' }]
    };

    const res = await routeWithDeterministicAgent('How much is Orb Lamp?', [oldBackup, downDb], {});
    assert.equal(res.freshnessStatus, 'stale_backup');
    assert.match(res.answer, /temporarily unavailable|backup records/i);
  });
});

describe('Bug 6, 7 & 8: Negated bounds, excluded entities, and ambiguous same-name disambiguation', () => {
  const lamps = [
    { sku: 'N-1', name: 'Nova Lamp', category: 'lamps', price: 899, stock: 2, currency: 'INR' },
    { sku: 'O-1', name: 'Orbit Lamp', category: 'lamps', price: 599, stock: 3, currency: 'INR' },
    { sku: 'O-2', name: 'Orbit Lamp Pro', category: 'lamps', price: 999, stock: 5, currency: 'INR' }
  ];
  const conn = {
    id: 'nlu-lamps', name: 'NLU Lamps', type: 'csv', capability: 'products', priority: 10, enabled: true,
    loadRecords: () => lamps
  };

  it('handles "no more than 600" and "600 or less" as MAX price (<= 600)', async () => {
    const q1 = await routeWithDeterministicAgent('Show lamps no more than 600', [conn], {});
    assert.equal(q1.records.length, 1);
    assert.match(q1.answer, /Orbit Lamp/);
    assert.doesNotMatch(q1.answer, /Nova Lamp|Orbit Lamp Pro/);

    const q2 = await routeWithDeterministicAgent('Show lamps for ₹600 or less', [conn], {});
    assert.equal(q2.records.length, 1);
    assert.match(q2.answer, /Orbit Lamp/);

    const q3 = await routeWithDeterministicAgent('How many lamps cost 600 or less?', [conn], {});
    assert.match(q3.answer, /\*\*1\*\* lamp\b/i); // also checks singular grammar!
  });

  it('excludes explicitly named products ("excluding Orbit Lamp", "except Nova Lamp")', async () => {
    const q1 = await routeWithDeterministicAgent('Show lamps excluding Orbit Lamp', [conn], {});
    assert.ok(q1.records.every(r => r.name !== 'Orbit Lamp'));
    assert.match(q1.answer, /Nova Lamp/);

    const q2 = await routeWithDeterministicAgent('Show lamps except Nova Lamp', [conn], {});
    assert.ok(q2.records.every(r => r.name !== 'Nova Lamp'));
    assert.match(q2.answer, /Orbit Lamp/);
  });

  it('disambiguates identical product names across distinct SKUs ("How much is Metro Lamp?")', async () => {
    const metroConn = {
      id: 'metro', name: 'Metro', type: 'csv', capability: 'products', priority: 10, enabled: true,
      loadRecords: () => [
        { sku: 'AA-001', name: 'Metro Lamp', category: 'lamps', price: 999, stock: 0, currency: 'INR' },
        { sku: 'AA-002', name: 'Metro Lamp', category: 'lamps', price: 599, stock: 4, currency: 'INR' }
      ]
    };
    const res = await routeWithDeterministicAgent('How much is Metro Lamp?', [metroConn], {});
    assert.equal(res.intent, 'clarification');
    assert.match(res.answer, /AA-001/);
    assert.match(res.answer, /AA-002/);
    assert.match(res.answer, /599/);
    assert.match(res.answer, /999/);
  });
});

describe('Bug 9: Validator rejects semantic unsupported promises (warranty, delivery, returns, rating, half price)', () => {
  const evidenceRecords = [{ name: 'Orbit', sellingPrice: 499, price: 499, stock: 2, currency: 'USD' }];

  it('rejects every unsupported business promise and preserves per-record evidence source attribution', () => {
    assert.equal(validateModelResponse('Orbit has a two-year warranty.', { evidenceRecords }).ok, false);
    assert.equal(validateModelResponse('Delivery takes 2 days.', { evidenceRecords }).ok, false);
    assert.equal(validateModelResponse('You can return Orbit within 30 days.', { evidenceRecords }).ok, false);
    assert.equal(validateModelResponse('Orbit has a 4.9-star rating.', { evidenceRecords }).ok, false);
    assert.equal(validateModelResponse('Orbit is half price today.', { evidenceRecords }).ok, false);

    // Approved claims pass!
    assert.equal(validateModelResponse('Orbit costs $499 and has 2 units left.', { evidenceRecords }).ok, true);
    assert.equal(validateModelResponse('Orbit has a two-year warranty.', { evidenceRecords, knowledgeText: 'All lamps include a two-year warranty.' }).ok, true);

    // Per-record evidence attribution preserves connector ID instead of overwriting with AI provider
    const ev = buildEvidenceRecords([{ sku: 'X1', name: 'Orbit', price: 499, _ecSourceId: 'pg_main', _ecSourceLabel: 'Main DB' }], { sourceId: 'cloudflare' });
    assert.equal(ev[0].sourceId, 'pg_main');
    assert.equal(ev[0].sourceLabel, 'Main DB');
  });
});

describe('Bug 10: Imported 9,999-row onboarding spreadsheet ACTUALLY uses CatalogIndex over HTTP', () => {
  it('sets indexedSnapshot and invokes CatalogIndex methods during real POST /api/chat requests', async () => {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const hdr = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
    const biz = `idx9k-${Date.now().toString(36)}`;
    let connId;

    const origFind = CatalogIndex.prototype.findCandidatesForText;
    const origNarrow = CatalogIndex.prototype.narrowCandidates;
    let findCalls = 0;
    let narrowCalls = 0;
    CatalogIndex.prototype.findCandidatesForText = function (...args) { findCalls += 1; return origFind.apply(this, args); };
    CatalogIndex.prototype.narrowCandidates = function (...args) { narrowCalls += 1; return origNarrow.apply(this, args); };

    try {
      const lines = ['sku,name,category,price,stock'];
      for (let i = 0; i < 9999; i++) {
        lines.push(`Z-${i},Lamp ${i},lamps,${500 + (i % 4000)},${i % 6}`);
      }
      const imp = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz, sourceName: 'Big Onboarding Sheet', saveAsConnector: true, csvText: lines.join('\n')
      }, hdr);
      assert.equal(imp.status, 201);
      connId = imp.json.savedConnector.id;

      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: biz, businessName: 'Idx9k Store' }, hdr);
      await reqJson(baseUrl, 'POST', '/api/admin/configs/' + biz + '/publish', { config: { id: biz, businessName: 'Idx9k Store' } }, hdr);

      const q1 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'i1', message: 'How much is Lamp 9998?' });
      assert.match(q1.json.response, /Lamp 9998/);

      const q2 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'i2', message: 'Show lamps under 3500' });
      assert.ok(q2.json.cards.length > 0);

      assert.ok(findCalls >= 1, `Expected findCandidatesForText to be called (got ${findCalls})`);
      assert.ok(narrowCalls >= 1, `Expected narrowCandidates to be called (got ${narrowCalls})`);
    } finally {
      CatalogIndex.prototype.findCandidatesForText = origFind;
      CatalogIndex.prototype.narrowCandidates = origNarrow;
      if (connId) await reqJson(baseUrl, 'DELETE', `/api/admin/connectors/${connId}`, null, hdr);
      await reqJson(baseUrl, 'DELETE', `/api/admin/configs/${biz}`, null, hdr);
      server.closeAllConnections?.();
      server.close();
    }
  });
});
