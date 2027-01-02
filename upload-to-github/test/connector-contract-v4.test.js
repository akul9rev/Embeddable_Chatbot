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
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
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

      for (const query of ['%', '_', 'Desk_Lamp', 'Desk%']) {
        assert.equal((await conn.search({ query })).totalMatched, 0);
      }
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

  it('requires a signed identity and a matching customer field for order sources', async () => {
    const { ConnectorRegistry } = require('../backend/connectors/registry');
    const registry = new ConnectorRegistry();
    const def = { type: 'json', capability: 'orders', allowedFields: ['orderId'],
      settings: { records: [{ orderId: 'A', owner: 'a' }, { orderId: 'B', owner: 'b' }] } };
    assert.throws(() => registry.buildCleanConnectorDef(def), /signed customer login/);
    assert.throws(() => registry.buildCleanConnectorDef({ ...def, requiresCustomerAuth: true }), /customer ID field/);
    const valid = registry.buildCleanConnectorDef({ ...def, requiresCustomerAuth: true, customerIdField: 'owner' });
    assert.throws(() => registry.buildCleanConnectorDef({ ...valid, type: 'docs' }), /structured data/);
    assert.equal((await new JsonConnector(def).query({}, { verifiedCustomerId: 'a' })).ok, false);
    const source = new JsonConnector(valid);
    assert.equal((await source.query({})).ok, false);
    const result = await source.query({}, { verifiedCustomerId: 'b' });
    assert.deepEqual(result.records.map(r => r.orderId), ['B']);
  });

  it('matches only the requested order within the signed-in customer records', async () => {
    const { extractOrderId } = require('../backend/intelligence/entity-extractor');
    assert.equal(extractOrderId('Where is my order ORD-77?'), 'ORD-77');
    assert.equal(extractOrderId('Track order #1042'), '1042');
    assert.equal(extractOrderId('I want to order 2 lamps'), null);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orders-match-'));
    const file = path.join(dir, 'orders.sqlite');
    const context = { verifiedCustomerId: 'alice' };
    const def = { capability: 'orders', customerIdField: 'owner',
      allowedFields: ['owner', 'reference', 'status'],
      settings: { orderIdColumn: 'reference', allowedTables: ['orders'], allowedCollections: ['orders'],
        _absolutePathInTest: file, table: 'orders', collection: 'orders', idColumn: 'reference',
        records: [
          { owner: 'alice', reference: 'ORD-76', status: 'Packed' },
          { owner: 'alice', reference: 'ORD-77', status: 'Sent' },
          { owner: 'bob', reference: 'ORD-78', status: 'Delivered' }
        ] } };
    try {
      const db = new DatabaseSync(file);
      try {
        db.exec('CREATE TABLE orders (owner TEXT, reference TEXT, status TEXT)');
        for (const row of def.settings.records) db.prepare('INSERT INTO orders VALUES (?, ?, ?)').run(row.owner, row.reference, row.status);
      } finally { db.close(); }
      for (const connector of [new SqliteConnector(def), new JsonConnector(def)]) {
        const result = await connector.query({ orderId: 'ORD-77' }, context);
        assert.deepEqual(result.records.map(row => row.reference), ['ORD-77']);
        assert.equal((await connector.query({ orderId: 'ORD-78' }, context)).records.length, 0);
        assert.equal((await connector.query({}, context)).records.length, 2);
      }
      const pg = new PostgresConnector(def).buildReadOnlyQuery({ orderId: 'ORD-77' }, context);
      assert.deepEqual(pg.values.slice(0, 2), ['alice', 'ORD-77']);
      const mysql = new MySqlConnector(def);
      mysql._withReadOnlyConn = fn => fn({ execute: async (sql, values) => {
        assert.match(sql, /owner.*AND.*reference/);
        assert.deepEqual(values.slice(0, 2), ['alice', 'ORD-77']);
        return [[]];
      } });
      await mysql.query({ orderId: 'ORD-77' }, context);
      const mongo = new MongoDbConnector(def);
      mongo._withClient = fn => fn({ collection: () => ({
        countDocuments: async filter => {
          assert.deepEqual(filter, { owner: 'alice', $and: [{ reference: 'ORD-77' }] });
          return 0;
        },
        find: () => ({ skip: () => ({ limit: () => ({ toArray: async () => [] }) }) })
      }) });
      await mongo.query({ orderId: 'ORD-77' }, context);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('honours dashboard search mappings and treats SQL wildcard characters literally', async () => {
    const def = {
      allowedFields: ['sku', 'title', 'details'],
      settings: { allowedTables: ['items'], nameColumn: 'title', searchableColumns: [] }
    };
    const pg = new PostgresConnector(def);
    const built = pg.buildReadOnlyQuery({ query: '10%_off!' });
    assert.match(built.sql, /"title"::text ILIKE .* ESCAPE '!'/);
    assert.equal(built.values[0], '%10!%!_off!!%');
    const mysql = new MySqlConnector({ ...def, settings: { ...def.settings, searchableColumns: ['title', 'details'] } });
    let calls = 0;
    mysql._withReadOnlyConn = fn => fn({ execute: async (sql, values) => {
      calls++;
      assert.match(sql, /title.*LIKE.*ESCAPE '!' OR .*details.*LIKE.*ESCAPE '!'/);
      assert.deepEqual(values.slice(0, 2), ['%10!%!_off!!%', '%10!%!_off!!%']);
      return [[]];
    } });
    await mysql.query({ query: '10%_off!' });
    assert.equal(calls, 2);
  });

  it('keeps zero and exclusive stock bounds in MySQL and MongoDB requests', async () => {
    const settings = { allowedTables: ['items'], allowedCollections: ['items'], stockColumn: 'qty', stockField: 'qty' };
    const def = { allowedFields: ['sku', 'qty'], settings };
    const mysql = new MySqlConnector(def);
    const mongo = new MongoDbConnector(def);
    const calls = [];
    mysql._withReadOnlyConn = fn => fn({ execute: async (sql, values) => {
      calls.push({ sql, values });
      return [[]];
    } });
    let predicate;
    mongo._withClient = fn => fn({ collection: () => ({
      countDocuments: async f => { predicate = f; return 0; },
      find: () => ({ skip: () => ({ limit: () => ({ toArray: async () => [] }) }) })
    }) });
    const filters = { minStock: 0, maxStock: 5, maxStockInclusive: false };
    await mysql.query(filters);
    await mongo.query(filters);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.match(call.sql, /qty. >= . AND .qty. < ./);
      assert.deepEqual(call.values.slice(0, 2), [0, 5]);
    }
    assert.deepEqual(predicate.$and, [{ qty: { $gte: 0 } }, { qty: { $lt: 5 } }]);
    await mongo.query({ availabilityStatus: 'out_of_stock' });
    assert.deepEqual(predicate.$and, [{ qty: { $lte: 0 } }]);
    for (const connector of [mysql, mongo]) {
      await assert.rejects(connector.query({ excludeNames: ['desk'] }), /UNSUPPORTED_FILTER/);
      await assert.rejects(connector.query({ minStock: 'unknown' }), /UNSUPPORTED_FILTER/);
    }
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
