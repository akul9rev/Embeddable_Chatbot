'use strict';

/**
 * End-to-End Database-to-AI Integration Suite (mocked PostgreSQL):
 * Verifies custom DB column names (product_title, unit_price, qty_in_stock, item_sku),
 * string-encoded node-pg NUMERIC/BIGINT coercion, SKU SQL pushdown, batched
 * `lookupByIds()` conflict resolution, grounded response composition, evidence
 * extraction, and cloud AI response validation over database rows!
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { AiOrchestrator } = require('../backend/ai/ai-orchestrator');
const { ProviderRegistry } = require('../backend/ai/provider-registry');
const { UsageTracker } = require('../backend/ai/usage-tracker');
const { HybridRetriever } = require('../backend/intelligence/hybrid-retriever');

function makeMockPostgres(rows) {
  const seenSql = [];
  const conn = new PostgresConnector({
    id: 'pg-shop',
    name: 'Live Postgres Shop',
    capability: 'products',
    priority: 100,
    allowedFields: ['id', 'item_sku', 'product_title', 'unit_price', 'qty_in_stock', 'product_cat'],
    settings: {
      table: 'inventory',
      allowedTables: ['inventory'],
      searchableColumns: ['product_title', 'item_sku'],
      nameColumn: 'product_title',
      skuColumn: 'item_sku',
      priceColumn: 'unit_price',
      stockColumn: 'qty_in_stock',
      categoryColumn: 'product_cat',
      currency: 'INR',
      _queryFn: async (sql, values) => {
        seenSql.push({ sql, values });
        if (/ANY\(\$1::text\[\]\)/i.test(sql)) {
          const want = new Set(values[0]);
          return rows.filter(r => want.has(String(r.item_sku).toLowerCase()));
        }
        if (/LOWER\("item_sku"::text\) = LOWER/i.test(sql)) {
          const want = String(values[0]).toLowerCase();
          return rows.filter(r => String(r.item_sku).toLowerCase() === want);
        }
        if (/ILIKE/i.test(sql)) {
          const pat = String(values[0]).replace(/%/g, '').toLowerCase();
          const out = rows.filter(r =>
            String(r.product_title).toLowerCase().includes(pat) ||
            String(r.item_sku).toLowerCase().includes(pat) ||
            String(r.product_cat).toLowerCase().includes(pat)
          );
          return out.map(r => ({ ...r, _ec_total_matched: String(out.length) }));
        }
        return rows.map(r => ({ ...r, _ec_total_matched: String(rows.length) }));
      }
    }
  });
  return { conn, seenSql };
}

describe('End-to-end Postgres (custom columns + NUMERIC strings) -> AI pipeline', () => {
  const rawDbRows = [
    { id: 1, item_sku: 'DB-101', product_title: 'Aurora Desk Lamp', unit_price: '1299.00', qty_in_stock: '7', product_cat: 'lamps' },
    { id: 2, item_sku: 'DB-102', product_title: 'Solstice Floor Lamp', unit_price: '3499.50', qty_in_stock: '0', product_cat: 'lamps' }
  ];

  it('normalizes custom column names & numeric strings for exact product, SKU, and out-of-stock queries', async () => {
    const { conn, seenSql } = makeMockPostgres(rawDbRows);
    const reg = new ProviderRegistry({ primaryProvider: 'local', gemini: { apiKey: '' }, cloudflare: { accountId: '', apiToken: '' }, groq: { apiKey: '' } });
    const orch = new AiOrchestrator({ registry: reg, usageTracker: new UsageTracker({ persistPath: null }), embeddingService: null, hybridRetriever: new HybridRetriever(null) });
    const cfg = { id: 'db-store', businessName: 'DB Store', knowledgeBase: {} };

    const qName = await orch.handleMessage({ message: 'How much is Aurora Desk Lamp?', config: cfg, session: { id: 'db1' }, connectors: [conn] });
    assert.match(qName.response, /Aurora Desk Lamp/);
    assert.match(qName.response, /1,299/);
    assert.match(qName.response, /7 left/);
    assert.equal(qName.evidence[0].price, 1299);
    assert.equal(qName.evidence[0].stock, 7);

    const qSku = await orch.handleMessage({ message: 'Is DB-102 in stock?', config: cfg, session: { id: 'db2' }, connectors: [conn] });
    assert.match(qSku.response, /Solstice Floor Lamp/);
    assert.match(qSku.response, /out of stock/i);
    assert.equal(qSku.evidence[0].available, false);

    // Confirm parameterized batch lookupByIds() executes safely
    const batch = await conn.lookupByIds(['db-101', 'DB-999'], {});
    assert.equal(batch.ok, true);
    assert.equal(batch.records.length, 1);
    assert.equal(batch.records[0].name, 'Aurora Desk Lamp');
    assert.equal(batch.records[0].price, 1299);
    assert.ok(seenSql.some(s => /ANY\(\$1::text\[\]\)/i.test(s.sql)));
  });

  it('rejects hallucinated cloud AI price/stock against normalized Postgres rows', async () => {
    const { conn } = makeMockPostgres(rawDbRows);
    let callCount = 0;
    const reg = new ProviderRegistry({
      primaryProvider: 'cloudflare',
      cloudflare: {
        accountId: 'a',
        apiToken: 'b',
        fetchFn: async () => {
          callCount += 1;
          return {
            ok: true,
            json: async () => ({
              success: true,
              result: { response: 'Solstice Floor Lamp costs ₹999 and is in stock with 20 units left.' }
            })
          };
        }
      },
      gemini: { apiKey: '' },
      groq: { apiKey: '' }
    });
    const orch = new AiOrchestrator({ registry: reg, usageTracker: new UsageTracker({ persistPath: null }), embeddingService: null, hybridRetriever: new HybridRetriever(null) });
    const cfg = { id: 'db-store', businessName: 'DB Store', knowledgeBase: {} };

    const res = await orch.handleMessage({
      message: 'Which lamp is best for a gift?',
      config: cfg,
      session: { id: 'db3' },
      connectors: [conn]
    });
    assert.equal(callCount, 1);
    assert.equal(res.isAI, false); // hallucinated ₹999 / in stock / 20 units MUST be rejected!
    assert.doesNotMatch(res.response, /999|20 units/);
  });
});
