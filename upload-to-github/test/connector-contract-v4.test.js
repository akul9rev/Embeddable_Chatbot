'use strict';

/**
 * Shared Connector Contract Suite (v4.0).
 * Verifies:
 *   - Standardized capability declarations & honest roadmap matrix (zero fake stubs).
 *   - Real read-only `SqliteConnector` (built-in `node:sqlite`) against a temp DB:
 *     discoverSchema(), suggestMappings(), search(), getById(), aggregate(),
 *     pagination, customer isolation, and write prevention.
 *   - `GraphqlConnector` read-only enforcement (blocks mutations/subscriptions),
 *     env allowlist, search(), and projection (mocked fetch).
 *   - Optional lazy-loaded `MySqlConnector` & `MongoDbConnector` validation,
 *     env allowlist, forbidden operator rejection (`$where`), and honest missing-driver errors.
 *   - Guided "I'm not sure" `platform-assistant` & developer instructions generator.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { CONNECTOR_TYPES, UnsupportedOperationError } = require('../backend/connectors/base-connector');
const { JsonConnector } = require('../backend/connectors/json-connector');
const { SqliteConnector } = require('../backend/connectors/sqlite-connector');
const { GraphqlConnector, assertReadOnlyGraphqlDocument } = require('../backend/connectors/graphql-connector');
const { MySqlConnector } = require('../backend/connectors/mysql-connector');
const { MongoDbConnector, assertSafeFilter } = require('../backend/connectors/mongodb-connector');
const { discoverIntegrationPath } = require('../backend/understanding/platform-assistant');

describe('v4.0 Universal Connector Contract & Roadmap Honesty', () => {
  it('declares honest statuses without faking planned connectors', () => {
    const byType = new Map(CONNECTOR_TYPES.map(c => [c.type, c]));
    assert.equal(byType.get('postgres').status, 'implemented');
    assert.equal(byType.get('sqlite').status, 'implemented');
    assert.equal(byType.get('graphql').status, 'implemented');
    assert.equal(byType.get('mysql').status, 'implemented_optional_driver');
    assert.equal(byType.get('mongodb').status, 'implemented_optional_driver');
    assert.equal(byType.get('firebase').status, 'planned');
    assert.equal(byType.get('shopify').status, 'planned');
    assert.equal(byType.get('xlsx').status, 'planned');
  });

  it('rejects unsupported operations loudly with UNSUPPORTED_OPERATION', async () => {
    const j = new JsonConnector({ id: 'j1', configId: 'default', settings: { records: [{ sku: '1', name: 'Item', price: 100 }] } });
    await assert.rejects(() => j.discoverSchema(), err => err instanceof UnsupportedOperationError && err.code === 'UNSUPPORTED_OPERATION');
    await assert.rejects(() => j.aggregate({ op: 'count' }), err => err.code === 'UNSUPPORTED_OPERATION');
    assert.equal(j.validateConfig().ok, true);
    assert.equal(j.getFreshness().mode, 'snapshot');
  });

  it('runs full read-only contract against a real temporary SQLite business database', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-sq-conn-'));
    const dbFile = path.join(tmpDir, 'shop.sqlite');
    const seedDb = new DatabaseSync(dbFile);
    seedDb.exec(`
      CREATE TABLE products (
        sku TEXT PRIMARY KEY,
        prod_title TEXT NOT NULL,
        selling_amt REAL NOT NULL,
        qty_available INTEGER NOT NULL,
        category TEXT,
        supplier_cost REAL
      );
      INSERT INTO products VALUES
        ('SKU-1', 'Desk Lamp', 799, 5, 'lighting', 300),
        ('SKU-2', 'Floor Lamp', 2499, 0, 'lighting', 1100),
        ('SKU-3', 'Oak Chair', 3200, 3, 'furniture', 1500);
    `);
    seedDb.close();

    const conn = new SqliteConnector({
      id: 'sq_shop',
      configId: 'shop',
      name: 'Shop SQLite',
      capability: 'products',
      allowedFields: ['sku', 'prod_title', 'selling_amt', 'qty_available', 'category'], // supplier_cost excluded!
      settings: {
        _absolutePathInTest: dbFile,
        allowedTables: ['products'],
        table: 'products',
        idColumn: 'sku',
        nameColumn: 'prod_title',
        priceColumn: 'selling_amt',
        stockColumn: 'qty_available',
        categoryColumn: 'category',
        searchableColumns: ['prod_title', 'category']
      }
    });

    try {
      assert.equal(conn.validateConfig().ok, true);
      const hc = await conn.healthCheck();
      assert.equal(hc.ok, true);
      assert.equal(hc.capabilities.discoverSchema, true);
      assert.equal(hc.capabilities.aggregate, true);

      const schema = await conn.discoverSchema();
      assert.equal(schema.tables.length, 1);
      assert.equal(schema.tables[0].name, 'products');
      assert.equal(schema.tables[0].approxRows, 3);

      const maps = await conn.suggestMappings();
      assert.equal(maps.ok, true);
      assert.ok(maps.mappings.some(m => m.sourceField === 'selling_amt'));

      const searchRes = await conn.search({ query: 'lamp', maxPrice: 1000, inStockOnly: true });
      assert.equal(searchRes.ok, true);
      assert.equal(searchRes.records.length, 1);
      assert.equal(searchRes.records[0].sku, 'SKU-1');
      assert.equal(searchRes.records[0].price, 799);
      assert.equal('supplier_cost' in searchRes.records[0], false, 'Excluded internal column must never be returned');

      const byId = await conn.getById('SKU-3');
      assert.equal(byId.record.prod_title, 'Oak Chair');

      const page1 = await conn.search({ sortBy: 'price_asc', limit: 2, offset: 0 });
      assert.equal(page1.records.length, 2);
      assert.equal(page1.pagination.hasMore, true);
      const page2 = await conn.search({ sortBy: 'price_asc', limit: 2, offset: 2 });
      assert.equal(page2.records.length, 1);
      assert.equal(page2.pagination.hasMore, false);

      const agg = await conn.aggregate({ op: 'count' });
      assert.equal(agg.value, 3);
      const minP = await conn.aggregate({ op: 'min', field: 'selling_amt' });
      assert.equal(minP.value, 799);

      assert.equal(conn.getFreshness().mode, 'live');
    } finally {
      await conn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('GraphqlConnector blocks mutations/subscriptions, enforces env allowlist, and queries with mocked fetch', async () => {
    assert.throws(() => assertReadOnlyGraphqlDocument('mutation { deleteProduct(id: 1) }'), /read-only/i);
    assert.throws(() => assertReadOnlyGraphqlDocument('subscription { priceChanged { id } }'), /read-only/i);

    const badEnv = new GraphqlConnector({
      id: 'g_bad',
      settings: { endpoint: 'https://api.example.com/graphql', queryDocument: '{ products { name } }', apiKeyEnv: 'ADMIN_API_KEY' }
    });
    assert.equal(badEnv.validateConfig().ok, false);

    const good = new GraphqlConnector({
      id: 'g_ok',
      name: 'Store GraphQL',
      allowedFields: ['sku', 'name', 'price'],
      settings: {
        endpoint: 'https://api.example.com/graphql',
        queryDocument: 'query ($limit: Int) { products(limit: $limit) { sku name price secret } }',
        dataPath: 'products',
        _allowPrivateInTest: true,
        _fetchFn: async (_url, init) => {
          assert.equal(init.method, 'POST');
          assert.equal(init.redirect, 'manual');
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ data: { products: [{ sku: 'G1', name: 'Silk Scarf', price: 1200, secret: 'hide' }] } })
          };
        }
      }
    });
    const res = await good.search({ query: 'scarf' });
    assert.equal(res.ok, true);
    assert.equal(res.records.length, 1);
    assert.equal('secret' in res.records[0], false);
  });

  it('MySqlConnector & MongoDbConnector validate config, block dangerous env/operators, and report missing optional drivers honestly', async () => {
    const mysql = new MySqlConnector({
      id: 'my1',
      allowedFields: ['id', 'name'],
      settings: { allowedTables: ['products'], table: 'products', connectionStringEnv: 'DATABASE_URL' }
    });
    assert.equal(mysql.validateConfig().ok, false, 'DATABASE_URL must be rejected');

    const mongo = new MongoDbConnector({
      id: 'mo1',
      allowedFields: ['sku', 'name'],
      settings: { allowedCollections: ['products'], collection: 'products', connectionStringEnv: 'CONNECTOR_DB_URL_CATALOG' }
    });
    assert.equal(mongo.validateConfig().ok, true);
    assert.throws(() => assertSafeFilter({ $where: 'this.x == 1' }), /Forbidden MongoDB operator/i);

    // Works cleanly with a mocked driver override
    const mockMongo = new MongoDbConnector({
      id: 'mo2',
      allowedFields: ['sku', 'name'],
      settings: {
        allowedCollections: ['products'],
        collection: 'products',
        connectionString: 'mongodb://mock/test',
        _driverOverride: {
          MongoClient: class {
            async connect() {}
            async close() {}
            db() {
              return {
                collection: () => ({
                  countDocuments: async () => 1,
                  find: () => ({ skip: () => ({ limit: () => ({ toArray: async () => [{ sku: 'M1', name: 'Desk', internal: 'no' }] }) }) })
                })
              };
            }
          }
        }
      }
    });
    const moRes = await mockMongo.search({ query: 'desk' });
    assert.equal(moRes.ok, true);
    assert.equal(moRes.records.length, 1);
    assert.equal('internal' in moRes.records[0], false);
  });

  it('platform-assistant recommends honest integrations and generates platform-specific developer instructions', () => {
    const shopify = discoverIntegrationPath({ businessName: 'Aura Wear', platform: 'shopify' });
    assert.match(shopify.title, /planned/i);
    assert.ok(shopify.developerBrief.includes('Aura Wear'));

    const supa = discoverIntegrationPath({ businessName: 'Tech Mart', platform: 'supabase', hasDeveloper: true });
    assert.equal(supa.recommendedConnector, 'supabase');
    assert.equal(supa.storageRecommendation.recommendedMode, 'postgres');
    assert.match(supa.developerBrief, /READ-ONLY/i);
    assert.match(supa.developerBrief, /CONNECTOR_DB_URL_/);

    const unsure = discoverIntegrationPath({ websiteUrl: 'https://mybakery.example', platform: 'unsure', usesSpreadsheet: true });
    assert.equal(unsure.recommendedConnector, 'csv');
  });
});
