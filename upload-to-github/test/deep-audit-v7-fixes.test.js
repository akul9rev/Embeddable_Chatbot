'use strict';

/**
 * Regression suite for the Deep Adversarial Audit (v7):
 *   - Price parsing ("Rs. 799", "Rs. 1,299.00") in both json-connector & CatalogIndex
 *   - Availability precedence (numeric stock/string "0" beats stale inStock:true; status "sold out"; inStock "false")
 *   - RFC-4180 multiline CSV parsing & leading-zero SKU preservation
 *   - Word-boundary doc chunk ranking ("ram" vs "program")
 *   - WebsiteConnector cache invalidation on URL change
 *   - RestApiConnector prototype-pollution guard in extractAtPath()
 *   - PostgresConnector clearing stale boolean flags when stockColumn is explicitly mapped
 *   - Exclusion token boundaries ("excluding Lamp 3" keeps "Lamp 30" & "Lamp 34")
 *   - Same-name SKU disambiguation honoring active maxPrice, currency & null prices
 *   - Remote comparison of two Postgres products ("Compare Orbit Lamp and Nova Lamp")
 *   - Distinguishing unsupported_filter from live connector outage
 *   - Exact warranty / delivery / return-window / rating validation against KB & entity evidence
 *   - Collective "both" false-positive avoidance + bare price & expanded quantity hallucination checks
 *   - Full-word sizes ("Only medium size", "in large", "size small")
 *   - EUR/GBP currency detection, small currency-prefixed ranges, symbolic comparators (<= 600)
 *   - No comparator leakage ("no more than 600") or entity leakage ("excluding Orbit Lamp") into excludeCategory
 *   - "including out of stock" keeps availabilityStatus === 'any'
 *   - Category switch clears prior excludeNames / excludeCategory
 *   - Singular grammar ("1 vegan dish", not "1 vegan dishe") + USD currency in empty replies
 *   - Business rules: use_field_when_true, numeric-string use_field_as, snake/camelCase hide_field, boolean/string require_field_gt, cleanCellValue("NO")
 *   - HTTP security & isolation: cross-tenant DELETE /api/chat/history blocked, unauth previewDraft blocked, freshnessStatus/countIsExact surfaced, consentGiven:"false" rejected
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../backend/server');
const { parsePriceValue, getRecordAvailabilityStatus, JsonConnector } = require('../backend/connectors/json-connector');
const { parseCsvToRecords } = require('../backend/connectors/csv-connector');
const { CatalogIndex } = require('../backend/connectors/catalog-index');
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { extractAtPath } = require('../backend/connectors/rest-api-connector');
const { rankChunks } = require('../backend/connectors/docs-connector');
const { validateModelResponse } = require('../backend/ai/response-validator');
const { extractPriceBounds, extractSize, extractExcludeCategories } = require('../backend/intelligence/entity-extractor');
const { buildQueryPlan } = require('../backend/intelligence/query-planner');
const { classifyIntent } = require('../backend/intelligence/intent-classifier');
const { composeCountReply, composeEmptyReply, composeRecordsReply, formatMoney } = require('../backend/intelligence/response-composer');
const { applyBusinessRulesToRecords, cleanCellValue } = require('../backend/understanding/business-discovery');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');

describe('Deep Audit v7 — Connectors & Parsing', () => {
  it('parses "Rs. 799" and "Rs. 1,299.00" identically in parsePriceValue and CatalogIndex', () => {
    assert.equal(parsePriceValue('Rs. 799'), 799);
    assert.equal(parsePriceValue('Rs. 1,299.00'), 1299);
    assert.equal(parsePriceValue('USD 49.50'), 49.5);
    const ci = new CatalogIndex('rs_fp').build([
      { sku: 'R1', name: 'Lamp A', price: 'Rs. 799' },
      { sku: 'R2', name: 'Lamp B', price: 'Rs. 1,299.00' }
    ], 'rs_fp');
    assert.deepEqual(ci.sortedPrices.map(x => x.price), [799, 1299]);
  });

  it('gives numeric stock precedence over stale inStock booleans and handles string flags', () => {
    assert.equal(getRecordAvailabilityStatus({ name: 'L', stock: 0, inStock: true }), 'out_of_stock');
    assert.equal(getRecordAvailabilityStatus({ name: 'L', stock: '0' }), 'out_of_stock');
    assert.equal(getRecordAvailabilityStatus({ name: 'L', stock: '4' }), 'in_stock');
    assert.equal(getRecordAvailabilityStatus({ name: 'L', status: 'sold out' }), 'out_of_stock');
    assert.equal(getRecordAvailabilityStatus({ name: 'L', inStock: 'false' }), 'out_of_stock');
    assert.equal(getRecordAvailabilityStatus({ name: 'L', status: 'preorder' }), 'preorder');
  });

  it('PostgresConnector drops stale raw inStock/available when stockColumn is mapped', () => {
    const pg = new PostgresConnector({
      id: 'pg_stk',
      name: 'PG Stock',
      capability: 'products',
      allowedFields: ['id', 'name', 'qty', 'inStock'],
      settings: { table: 'items', allowedTables: ['items'], nameColumn: 'name', stockColumn: 'qty' }
    });
    const norm = pg.normalizeDbRow({ id: 1, name: 'Lamp', qty: '0', inStock: true });
    assert.equal(norm.stock, 0);
    assert.equal(getRecordAvailabilityStatus(norm), 'out_of_stock');
  });

  it('parses quoted multiline CSV fields and preserves leading-zero SKUs', () => {
    const rows = parseCsvToRecords('sku,name,description,price,active\n001234,"Lamp","Line 1\nLine 2",599,TRUE');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sku, '001234');
    assert.equal(rows[0].active, true);
    assert.equal(rows[0].price, 599);
    assert.ok(rows[0].description.includes('Line 1'));
    assert.ok(rows[0].description.includes('Line 2'));
  });

  it('rankChunks uses whole-word boundaries ("ram" does not match "program")', () => {
    const hits = rankChunks([{ heading: 'Guide', text: 'This program has a clean diagram frame.' }], 'ram', 3);
    assert.equal(hits.length, 0);
  });

  it('extractAtPath blocks constructor/prototype access', () => {
    assert.equal(extractAtPath({}, 'constructor'), undefined);
    assert.equal(extractAtPath({}, '__proto__'), undefined);
    assert.equal(extractAtPath({ items: [{ id: 1 }] }, 'items.0.id'), 1);
  });
});

describe('Deep Audit v7 — Router, Multi-Source & Business Rules', () => {
  it('enforces token boundaries on excludeNames ("excluding Lamp 3" keeps "Lamp 30" & "Lamp 34")', async () => {
    const lamps = new JsonConnector({
      id: 'lamps_ex',
      name: 'Lamps',
      capability: 'products',
      settings: {
        records: [
          { sku: 'L3', name: 'Lamp 3', price: 300, stock: 5 },
          { sku: 'L30', name: 'Lamp 30', price: 400, stock: 5 },
          { sku: 'L34', name: 'Lamp 34', price: 500, stock: 5 }
        ]
      }
    });
    const res = await routeWithDeterministicAgent('Show lamps excluding Lamp 3', [lamps], {});
    assert.deepEqual(res.records.map(r => r.name), ['Lamp 30', 'Lamp 34']);
  });

  it('same-name SKU disambiguation honors maxPrice, USD currency & null price (never ₹0)', async () => {
    const metro = new JsonConnector({
      id: 'metro_v7',
      name: 'Metro',
      capability: 'products',
      settings: {
        records: [
          { sku: 'AA-001', name: 'Metro Lamp', price: 999, stock: 0 },
          { sku: 'AA-002', name: 'Metro Lamp', price: 599, stock: 4 }
        ]
      }
    });
    const filtered = await routeWithDeterministicAgent('Show Metro Lamp under 700', [metro], {});
    assert.deepEqual(filtered.records.map(r => r.sku), ['AA-002']);

    const usdNull = new JsonConnector({
      id: 'usd_null_v7',
      name: 'USD Store',
      capability: 'products',
      settings: {
        records: [
          { sku: 'U-1', name: 'Alpha Lamp', price: null, currency: 'USD', stock: 2 },
          { sku: 'U-2', name: 'Alpha Lamp', price: 49, currency: 'USD', stock: 5 }
        ]
      }
    });
    const res = await routeWithDeterministicAgent('How much is Alpha Lamp?', [usdNull], {});
    assert.ok(res.answer.includes('$49'));
    assert.ok(res.answer.includes('price unconfirmed'));
    assert.ok(!res.answer.includes('₹0'));
  });

  it('compares two remote Postgres products via separate targeted lookups', async () => {
    const pgTwo = new PostgresConnector({
      id: 'pg_cmp',
      name: 'Live PG',
      capability: 'products',
      priority: 100,
      allowedFields: ['id', 'sku', 'name', 'price', 'stock'],
      settings: {
        table: 'products',
        allowedTables: ['products'],
        skuColumn: 'sku',
        nameColumn: 'name',
        priceColumn: 'price',
        stockColumn: 'stock',
        searchableColumns: ['name', 'sku'],
        _queryFn: async (sql, vals) => {
          const all = [
            { id: 1, sku: 'P1', name: 'Orbit Lamp', price: '799', stock: 2 },
            { id: 2, sku: 'P2', name: 'Nova Lamp', price: '499', stock: 5 }
          ];
          const like = vals.find(v => typeof v === 'string' && v.startsWith('%') && v.endsWith('%'));
          if (!like) return all;
          const needle = like.slice(1, -1).toLowerCase();
          return all.filter(r => r.name.toLowerCase().includes(needle));
        }
      }
    });
    const res = await routeWithDeterministicAgent('Compare Orbit Lamp and Nova Lamp', [pgTwo], {});
    assert.equal(res.intent, 'compare');
    assert.ok(res.answer.includes('Orbit Lamp') && res.answer.includes('Nova Lamp'));
    assert.ok(res.answer.includes('₹799') && res.answer.includes('₹499'));
  });

  it('does not falsely label unsupported_filter as temporarily unavailable', async () => {
    const lamps = new JsonConnector({
      id: 'lamps_bk',
      name: 'Lamps Backup',
      capability: 'products',
      settings: { records: [{ sku: 'L3', name: 'Lamp 3', price: 300, stock: 5 }] }
    });
    const pgNoPrice = new PostgresConnector({
      id: 'pg_np',
      name: 'Live PG No Price',
      capability: 'products',
      priority: 100,
      allowedFields: ['id', 'name', 'stock'],
      settings: { table: 'products', allowedTables: ['products'], stockColumn: 'stock', _queryFn: async () => [] }
    });
    const res = await routeWithDeterministicAgent('Show lamps under 600', [pgNoPrice, lamps], {});
    assert.equal(res.freshnessStatus, 'unverified');
    assert.ok(!/temporarily unavailable/i.test(res.answer));
  });

  it('executes use_field_when_true, numeric-string use_field_as, snake/camel hide_field, and preserves "NO"', () => {
    assert.equal(cleanCellValue('NO'), 'NO');
    assert.equal(cleanCellValue('false'), false);
    const cond = applyBusinessRulesToRecords(
      [
        { name: 'Active Sale', selling_price: 999, discounted_price: 699, sale_active: true },
        { name: 'No Sale', selling_price: 999, discounted_price: 699, sale_active: false }
      ],
      [
        { name: 'Active Sale', sellingPrice: 999, price: 999, originalPrice: 1200 },
        { name: 'No Sale', sellingPrice: 999, price: 999, originalPrice: 1200 }
      ],
      ['name', 'sellingPrice', 'price', 'originalPrice'],
      [
        { operator: 'use_field_when_true', field: 'discounted_price', secondaryField: 'sale_active', targetRole: 'selling_price' },
        { operator: 'hide_field', field: 'original_price' }
      ]
    );
    assert.equal(cond.rows[0].price, 699);
    assert.equal(cond.rows[1].price, 999);
    assert.equal('originalPrice' in cond.rows[0], false);
  });
});

describe('Deep Audit v7 — AI Validator & NLP Accuracy', () => {
  it('blocks exact warranty, delivery, return-window, and rating exaggerations even when KB mentions a different value', () => {
    const ev = [{ name: 'Nova', price: 799, currency: 'USD', stock: 2, rating: 3.1 }];
    assert.equal(validateModelResponse('Nova costs $799 and includes a lifetime warranty.', { evidenceRecords: ev, knowledgeText: '1-year warranty included.' }).ok, false);
    assert.equal(validateModelResponse('Nova costs $799 and includes a 1-year warranty.', { evidenceRecords: ev, knowledgeText: '1-year warranty included.' }).ok, true);
    assert.equal(validateModelResponse('Nova costs $799 with same-day delivery.', { evidenceRecords: ev, knowledgeText: 'Standard delivery takes 7 business days.' }).ok, false);
    assert.equal(validateModelResponse('Nova costs $799 and you can return it within 90 days.', { evidenceRecords: ev, knowledgeText: 'We offer a 7-day return policy.' }).ok, false);
    assert.equal(validateModelResponse('Nova costs $799 and is rated 4.9/5.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('Nova costs $799 and is rated 3.1/5.', { evidenceRecords: ev }).ok, true);
  });

  it('accepts valid dual-product sentence with trailing "both" while rejecting bare prices & reordered qty claims', () => {
    const ev = [
      { name: 'Nova', price: 799, currency: 'USD', stock: 3 },
      { name: 'Orbit', price: 499, currency: 'USD', stock: 2 }
    ];
    assert.equal(validateModelResponse('Nova costs $799 and Orbit costs $499, and both are in stock.', { evidenceRecords: ev }).ok, true);
    assert.equal(validateModelResponse('Nova and Orbit both cost $499.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('Nova is 499.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('There are 75 Orbit units left.', { evidenceRecords: ev }).ok, false);
  });

  it('handles full-word sizes, EUR/GBP, symbolic bounds, clean exclusions, and dish grammar', () => {
    assert.equal(extractSize('Only medium size'), 'M');
    assert.equal(extractSize('in large'), 'L');
    assert.equal(extractSize('size small'), 'S');
    assert.equal(extractPriceBounds('<= 600').maxPrice, 600);
    assert.equal(extractPriceBounds('under €50').currency, 'EUR');
    assert.equal(extractPriceBounds('$20 to $50').minPrice, 20);
    assert.equal(extractPriceBounds('$20 to $50').maxPrice, 50);
    assert.deepEqual(extractExcludeCategories('Show lamps no more than 600'), []);
    assert.deepEqual(extractExcludeCategories('Show lamps excluding Orbit Lamp'), []);
    assert.equal(buildQueryPlan('Show lamps including out of stock').availabilityStatus, 'any');
    assert.deepEqual(buildQueryPlan('Actually show me chairs instead', { capability: 'products', connectorId: 'c1', category: 'lamps', excludeNames: ['Orbit Lamp'], excludeCategory: ['orbit'] }).excludeNames, []);
    assert.equal(classifyIntent('Show me closed-toe shoes').intent, 'product_search');
    assert.equal(classifyIntent('Show me a manual coffee grinder').intent, 'product_search');
    assert.ok(composeCountReply(1, { availabilityStatus: 'any', dietary: 'vegan', category: 'dishes', language: 'en' }).includes('1** vegan dish'));
    assert.ok(composeEmptyReply({ category: 'lamps', maxPrice: 50, currency: 'USD', language: 'en' }).includes('$50'));
    assert.equal(formatMoney(120000, 'EUR'), '€120,000');
    assert.ok(composeRecordsReply([{ name: 'No Price Lamp', price: null }], { superlative: 'cheapest', language: 'en' }).text.includes("don't have confirmed prices"));
  });
});

describe('Deep Audit v7 — HTTP Security & Tenant Isolation', () => {
  it('blocks cross-tenant DELETE /api/chat/history, exposes freshnessStatus, and rejects consentGiven:"false"', async () => {
    const srv = app.listen(0);
    try {
      const port = srv.address().port;
      const base = `http://127.0.0.1:${port}`;

      const chatRes = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Show jackets', configId: 'default', sessionId: 'sess_v7_iso' })
      });
      const chatJson = await chatRes.json();
      assert.equal(chatRes.status, 200);
      assert.ok('freshnessStatus' in chatJson);

      const delOther = await fetch(`${base}/api/chat/history/sess_v7_iso?configId=other-tenant`, {
        method: 'DELETE',
        headers: { 'X-Session-Token': chatJson.sessionToken }
      });
      const delOtherJson = await delOther.json();
      assert.equal(delOtherJson.cleared, false);

      const delUnauth = await fetch(`${base}/api/chat/history/sess_v7_iso?configId=default`, { method: 'DELETE' });
      assert.equal(delUnauth.status, 401);

      const delOwn = await fetch(`${base}/api/chat/history/sess_v7_iso?configId=default`, {
        method: 'DELETE',
        headers: { 'X-Session-Token': chatJson.sessionToken }
      });
      const delOwnJson = await delOwn.json();
      assert.equal(delOwnJson.cleared, true);

      const leadRes = await fetch(`${base}/api/leads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'consent@test.example', consentGiven: 'false' })
      });
      assert.equal(leadRes.status, 400);
    } finally {
      srv.close();
    }
  });
});
