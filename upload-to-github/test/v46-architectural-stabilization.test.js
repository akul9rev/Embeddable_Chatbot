'use strict';

/**
 * Permanent v4.6 Architectural Stabilization Suite (from independent audit of commit d4d9424):
 *   1. Full production integration path via REAL HTTP `POST /api/chat` AND `POST /api/chat/stream`
 *      with real SQLite fixtures, verifying `connector.aggregate()` is ACTUALLY invoked and returns
 *      exact totals, incomplete-data warnings, mixed-currency refusals, and mocked-cloud bypass.
 *   2. Field-specific currency resolution (`SUM(cost)` on mixed USD/INR `cost` with INR-only `price`),
 *      plus per-field `currencyColumns` mappings.
 *   3. Structured mathematical validation: ratios (`twice`, `half`), differences (`INR 300 less than`),
 *      and disjunctive `"either"` availability promises — with positive & negative controls.
 *   4. Multi-entity contrastive availability validation (`but`, `however`, `whereas`) in BOTH orders.
 *   5. Database filter order: `query`, `category`, `inStockOnly`, and `customerId` apply BEFORE
 *      currency compatibility evaluation (without weakening tenant/customer isolation).
 *   6. Semantic field classification (`field-types.js`): `total_units`, `amount_in_stock`, bare
 *      `total` / `amount` are NEVER treated as `money`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { SqliteConnector } = require('../backend/connectors/sqlite-connector');
const { validateModelResponse } = require('../backend/ai/response-validator');
const { classifyField } = require('../backend/understanding/field-types');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');
const { AiOrchestrator } = require('../backend/ai/ai-orchestrator');

const LAMP_EVIDENCE = [
  { name: 'Nova Lamp', price: 799, currency: 'INR', stock: 0 },
  { name: 'Orbit Lamp', price: 499, currency: 'INR', stock: 5 }
];

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise(resolve => {
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 1500);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(t); resolve(); }
  });
}

describe('v4.6 #2, #5 & #6 — Field-Specific Currency, Filter Order & Semantic Field Types', () => {
  it('#2: resolves currency from the actual aggregated field (SUM(cost) rejects USD 12 + INR 100 even when price is INR-only)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v46-cost-'));
    const dbFile = path.join(tmpDir, 'costs.sqlite');
    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE goods (sku TEXT PRIMARY KEY, name TEXT, price TEXT, price_cur TEXT, cost TEXT, wholesale TEXT, wholesale_cur TEXT);
      INSERT INTO goods VALUES
        ('A', 'Product A', '799', 'INR', 'USD 12', '10', 'USD'),
        ('B', 'Product B', '499', 'INR', 'INR 100', '80', 'INR');
    `);
    seed.close();

    const conn = new SqliteConnector({
      id: 'goods', configId: 't', capability: 'products',
      allowedFields: ['sku', 'name', 'price', 'price_cur', 'cost', 'wholesale', 'wholesale_cur'],
      settings: {
        _absolutePathInTest: dbFile,
        allowedTables: ['goods'],
        table: 'goods',
        idColumn: 'sku',
        nameColumn: 'name',
        priceColumn: 'price',
        currencyColumn: 'price_cur',
        currencyColumns: { wholesale: 'wholesale_cur' }
      }
    });
    try {
      // Primary price IS all INR -> SUM(price) succeeds = 1298 INR
      const priceSum = await conn.aggregate({ op: 'sum', field: 'price' });
      assert.equal(priceSum.value, 1298);
      assert.equal(priceSum.currency, 'INR');

      // Secondary monetary field `cost` mixes USD 12 + INR 100 -> MUST reject!
      await assert.rejects(() => conn.aggregate({ op: 'sum', field: 'cost' }), /MIXED_CURRENCY_AGGREGATION/);

      // Filtering `cost` by USD MUST use cost's currency (returns 12 USD), NOT price's currency!
      const costUsd = await conn.aggregate({ op: 'sum', field: 'cost', currency: 'USD' });
      assert.equal(costUsd.value, 12);
      assert.equal(costUsd.currency, 'USD');

      // Per-field currencyColumns mapping on `wholesale` -> MUST reject mixed wholesale_cur (USD vs INR)!
      await assert.rejects(() => conn.aggregate({ op: 'sum', field: 'wholesale' }), /MIXED_CURRENCY_AGGREGATION/);
      const wsInr = await conn.aggregate({ op: 'sum', field: 'wholesale', currency: 'INR' });
      assert.equal(wsInr.value, 80);
      assert.equal(wsInr.currency, 'INR');
    } finally {
      await conn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#5: applies query, category, inStockOnly, and customerId filters BEFORE checking currency compatibility', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v46-flt-'));
    const dbFile = path.join(tmpDir, 'flt.sqlite');
    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE catalog (sku TEXT PRIMARY KEY, name TEXT, category TEXT, price TEXT, stock INTEGER, tenant TEXT);
      INSERT INTO catalog VALUES
        ('1', 'Office Lamp', 'desk', 'INR 799', 5, 'acct_a'),
        ('2', 'Office Mini Lamp', 'desk', 'INR 499', 3, 'acct_a'),
        ('3', 'Reading Lamp', 'bedroom', 'USD 19', 0, 'acct_b');
    `);
    seed.close();

    const conn = new SqliteConnector({
      id: 'cat', configId: 't', capability: 'products',
      allowedFields: ['sku', 'name', 'category', 'price', 'stock', 'tenant'],
      settings: {
        _absolutePathInTest: dbFile,
        allowedTables: ['catalog'],
        table: 'catalog',
        idColumn: 'sku',
        nameColumn: 'name',
        categoryColumn: 'category',
        priceColumn: 'price',
        stockColumn: 'stock'
      }
    });
    const authConn = new SqliteConnector({
      id: 'cat_auth', configId: 't', capability: 'orders',
      requiresCustomerAuth: true, customerIdField: 'tenant',
      allowedFields: ['sku', 'name', 'category', 'price', 'stock', 'tenant'],
      settings: {
        _absolutePathInTest: dbFile,
        allowedTables: ['catalog'],
        table: 'catalog',
        idColumn: 'sku',
        nameColumn: 'name',
        categoryColumn: 'category',
        priceColumn: 'price',
        stockColumn: 'stock'
      }
    });
    try {
      // Unfiltered price sort still rejects mixed currencies
      await assert.rejects(() => conn.search({ sortBy: 'price_asc' }), /MIXED_CURRENCY_COMPARISON/);

      // Office-only text filter leaves INR-only subset -> MUST allow sorting!
      const office = await conn.search({ query: 'Office', sortBy: 'price_asc' });
      assert.equal(office.records.length, 2);
      assert.equal(office.records[0].name, 'Office Mini Lamp');

      // In-stock-only excludes out-of-stock USD Reading Lamp -> MUST allow sorting!
      const inStock = await conn.search({ inStockOnly: true, sortBy: 'price_asc' });
      assert.equal(inStock.records.length, 2);
      assert.equal(inStock.records[0].name, 'Office Mini Lamp');

      // Category filter excludes bedroom USD item -> MUST allow sorting!
      const desk = await conn.search({ category: 'desk', sortBy: 'price_desc' });
      assert.equal(desk.records[0].name, 'Office Lamp');

      // Customer authorization isolates acct_a (INR-only) -> MUST allow sorting without leaking acct_b!
      const acctA = await authConn.search({ sortBy: 'price_asc' }, { verifiedCustomerId: 'acct_a' });
      assert.equal(acctA.records.length, 2);
      assert.ok(acctA.records.every(r => r.tenant === 'acct_a'));
    } finally {
      await conn.close();
      await authConn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#6: explicit semantic field classification keeps total_units / ambiguous names non-monetary', async () => {
    assert.equal(classifyField('total_units'), 'quantity');
    assert.equal(classifyField('amount_in_stock'), 'quantity');
    assert.equal(classifyField('total'), 'unknown');
    assert.equal(classifyField('amount'), 'unknown');
    assert.equal(classifyField('price'), 'money');
    assert.equal(classifyField('unit_cost'), 'money');
    assert.equal(classifyField('discount_pct'), 'percentage');
    assert.equal(classifyField('created_at'), 'date');
    assert.equal(classifyField('is_active'), 'boolean');
    assert.equal(classifyField('weight_kg'), 'measurement');
    assert.equal(classifyField('order_id'), 'identifier');
    assert.equal(classifyField('rating'), 'rating');
    // Explicit configured mapping overrides inference
    assert.equal(classifyField('amount', { fieldTypes: { amount: 'money' } }), 'money');
    assert.equal(classifyField('total_units', { fieldTypes: { total_units: 'quantity' } }), 'quantity');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v46-sem-'));
    const dbFile = path.join(tmpDir, 'sem.sqlite');
    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE crates (sku TEXT PRIMARY KEY, name TEXT, price TEXT, total_units INTEGER);
      INSERT INTO crates VALUES ('1', 'Crate A', 'INR 500', 12), ('2', 'Crate B', 'USD 20', 8);
    `);
    seed.close();

    const conn = new SqliteConnector({
      id: 'cr', configId: 't', capability: 'products',
      allowedFields: ['sku', 'name', 'price', 'total_units'],
      settings: { _absolutePathInTest: dbFile, allowedTables: ['crates'], table: 'crates', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price' }
    });
    try {
      const unitsSum = await conn.aggregate({ op: 'sum', field: 'total_units' });
      assert.equal(unitsSum.ok, true);
      assert.equal(unitsSum.value, 20);
      assert.equal(unitsSum.semanticType, 'quantity');
      assert.equal('currency' in unitsSum, false, 'total_units MUST NOT carry monetary currency metadata');
    } finally {
      await conn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v4.6 #3 & #4 — Structured Math & Multi-Entity Contrastive Availability Validation', () => {
  it('#3: rejects false ratios and disjunctive promises while accepting exact price differences', () => {
    const falseClaims = [
      'Nova Lamp costs twice as much as Orbit Lamp.',
      'Nova Lamp is the better deal at half the price of Orbit Lamp.',
      'You can get either lamp today.',
      'Either lamp is available today.',
      'Orbit Lamp is half the price of Nova Lamp.',
      'Orbit Lamp costs INR 200 less than Nova Lamp.',
      'Nova Lamp costs INR 300 less than Orbit Lamp.'
    ];
    for (const c of falseClaims) {
      const r = validateModelResponse(c, { evidenceRecords: LAMP_EVIDENCE, defaultCurrency: 'INR' });
      assert.equal(r.ok, false, `MUST reject: "${c}"`);
    }

    const validClaims = [
      'Orbit Lamp costs INR 300 less than Nova Lamp.',
      'Nova Lamp costs INR 300 more than Orbit Lamp.',
      'Orbit Lamp is INR 300 cheaper than Nova Lamp.',
      'Nova Lamp is not twice as much as Orbit Lamp.'
    ];
    for (const c of validClaims) {
      const r = validateModelResponse(c, { evidenceRecords: LAMP_EVIDENCE, defaultCurrency: 'INR' });
      assert.equal(r.ok, true, `MUST accept: "${c}" (got ${r.reason})`);
    }

    // Ratio positive controls on exact 2:1 records
    const twoToOne = [
      { name: 'Pro Drill', price: 1000, currency: 'INR', stock: 4 },
      { name: 'Mini Drill', price: 500, currency: 'INR', stock: 6 }
    ];
    assert.equal(validateModelResponse('Pro Drill costs twice as much as Mini Drill.', { evidenceRecords: twoToOne }).ok, true);
    assert.equal(validateModelResponse('Mini Drill is half the price of Pro Drill.', { evidenceRecords: twoToOne }).ok, true);
    assert.equal(validateModelResponse('You can get either drill today.', { evidenceRecords: twoToOne }).ok, true);
  });

  it('#4: preserves entity-to-claim bindings across contrastive conjunctions in BOTH entity orders', () => {
    const validContrast = [
      'Orbit Lamp is available but Nova Lamp is sold out.',
      'Nova Lamp is sold out but Orbit Lamp is available.',
      'Orbit Lamp is in stock, however Nova Lamp is out of stock.',
      'Nova Lamp is unavailable, whereas Orbit Lamp can be ordered today.',
      'Orbit Lamp is ready to ship; Nova Lamp is out of stock.'
    ];
    for (const c of validContrast) {
      const r = validateModelResponse(c, { evidenceRecords: LAMP_EVIDENCE, defaultCurrency: 'INR' });
      assert.equal(r.ok, true, `MUST accept valid contrast: "${c}" (got ${r.reason})`);
    }

    const invalidContrast = [
      'Nova Lamp is available but Orbit Lamp is sold out.',
      'Orbit Lamp is sold out but Nova Lamp is available.',
      'Nova Lamp is in stock, however Orbit Lamp is out of stock.'
    ];
    for (const c of invalidContrast) {
      const r = validateModelResponse(c, { evidenceRecords: LAMP_EVIDENCE, defaultCurrency: 'INR' });
      assert.equal(r.ok, false, `MUST reject inverted contrast: "${c}"`);
    }
  });
});

describe('v4.6 #1 — Live Production Aggregation Integration (Router, Mocked Cloud AI, HTTP & SSE)', () => {
  it('invokes connector.aggregate() through AiOrchestrator even when a cloud provider is active (bypassing LLM rewrite)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v46-orch-'));
    const dbFile = path.join(tmpDir, 'orch.sqlite');
    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE warehouse (sku TEXT PRIMARY KEY, name TEXT, price TEXT, stock INTEGER, total_units INTEGER);
      INSERT INTO warehouse VALUES ('W1', 'Valve A', 'INR 799', 3, 10), ('W2', 'Valve B', NULL, 5, 25);
    `);
    seed.close();

    const conn = new SqliteConnector({
      id: 'wh_sql', configId: 'orchbiz', capability: 'products',
      allowedFields: ['sku', 'name', 'price', 'stock', 'total_units'],
      settings: { _absolutePathInTest: dbFile, allowedTables: ['warehouse'], table: 'warehouse', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price', stockColumn: 'stock' }
    });
    let aggregateCalls = 0;
    const origAgg = conn.aggregate.bind(conn);
    conn.aggregate = async (...args) => { aggregateCalls += 1; return origAgg(...args); };

    let cloudCalls = 0;
    const fakeRegistry = {
      primaryName: 'mock-cloud',
      getActiveProvider: () => ({ name: 'mock-cloud', isConfigured: () => true, generate: async () => { cloudCalls += 1; return { text: 'hallucinated 99999' }; } }),
      getPublicStatus: () => ({ activeProvider: 'mock-cloud' })
    };
    let localAvoided = 0;
    const orch = new AiOrchestrator({
      registry: fakeRegistry,
      usageTracker: { recordLocalAvoided: () => { localAvoided += 1; } },
      hybridRetriever: { retrieve: async () => ({ chunks: [] }) }
    });

    try {
      const rStock = await orch.handleMessage({
        message: 'What is the total stock?',
        config: { id: 'orchbiz', businessName: 'Warehouse', title: 'WH', allowCloudAi: true },
        session: { id: 's1', messages: [] },
        connectors: [conn],
        configId: 'orchbiz'
      });
      assert.equal(aggregateCalls, 1, 'connector.aggregate() MUST have been invoked');
      assert.equal(cloudCalls, 0, 'Exact deterministic aggregation MUST bypass cloud AI rewrite');
      assert.equal(localAvoided, 1);
      assert.equal(rStock.intent, 'aggregation');
      assert.equal(rStock.avoidedCloudCall, true);
      assert.match(rStock.response, /8 units/);

      const rPrice = await orch.handleMessage({
        message: 'What is the total price?',
        config: { id: 'orchbiz', businessName: 'Warehouse', title: 'WH', allowCloudAi: true },
        session: { id: 's2', messages: [] },
        connectors: [conn],
        configId: 'orchbiz'
      });
      assert.equal(aggregateCalls, 2);
      assert.equal(cloudCalls, 0);
      assert.match(rPrice.response, /₹799/);
      assert.match(rPrice.response, /incomplete/i);
      assert.match(rPrice.response, /1 missing/i);
    } finally {
      await conn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes SQLite aggregation end-to-end over real HTTP POST /api/chat AND POST /api/chat/stream', async () => {
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v46-http-store-'));
    const dataDir = path.join(__dirname, '..', 'data');
    const relName = `tmp-v46-http-${Date.now()}.sqlite`;
    const dbFile = path.join(dataDir, relName);
    const port = 3300 + Math.floor(Math.random() * 400);

    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE inventory_items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, currency TEXT, stock INTEGER, total_units INTEGER);
      INSERT INTO inventory_items VALUES
        ('B1', 'Bolt Pack', 'INR 799', 'INR', 3, 30),
        ('B2', 'Nut Pack', 'USD 19', 'USD', 5, 50),
        ('B3', 'Washer Pack', NULL, 'INR', 2, 20);
    `);
    seed.close();

    fs.writeFileSync(path.join(storeDir, 'connectors.json'), JSON.stringify([{
      id: 'inv_sql',
      configId: 'bolt-shop',
      name: 'Bolt Warehouse SQLite',
      type: 'sqlite',
      capability: 'products',
      enabled: true,
      priority: 100,
      allowedFields: ['sku', 'name', 'price', 'currency', 'stock', 'total_units'],
      settings: {
        filePath: relName,
        allowedTables: ['inventory_items'],
        table: 'inventory_items',
        idColumn: 'sku',
        nameColumn: 'name',
        priceColumn: 'price',
        currencyColumn: 'currency',
        stockColumn: 'stock'
      }
    }]));
    fs.writeFileSync(path.join(storeDir, 'configs.json'), JSON.stringify({
      'bolt-shop': {
        id: 'bolt-shop', status: 'published', version: 1,
        published: { id: 'bolt-shop', title: 'Bolt Shop', businessName: 'Bolt Shop', status: 'published', version: 1 }
      }
    }));

    const child = spawn(process.execPath, ['backend/server.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, PORT: String(port), STORE_DIR: storeDir, ADMIN_API_KEY: 'v46-test-key' },
      stdio: 'ignore'
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      for (let i = 0; i < 40; i += 1) {
        try { const h = await fetch(`${base}/api/health`); if (h.ok) break; } catch {}
        await new Promise(r => setTimeout(r, 100));
      }

      // 1) Standard HTTP POST /api/chat — non-monetary SUM(stock) across mixed currencies = 10 units
      const rStd = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: 'bolt-shop', message: 'What is the total stock?' })
      });
      assert.equal(rStd.status, 200);
      const jStd = await rStd.json();
      assert.match(jStd.response, /10 units/);
      assert.doesNotMatch(jStd.response, /₹|\$|INR|USD/);

      // 2) Streaming HTTP POST /api/chat/stream — mixed-currency SUM(price) refuses cleanly
      const rStr = await fetch(`${base}/api/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: 'bolt-shop', message: 'What is the total price?' })
      });
      assert.equal(rStr.status, 200);
      const sseText = await rStr.text();
      assert.match(sseText, /different currencies/i);

      // 3) Standard HTTP POST /api/chat — INR-only filtered SUM(price) flags missing B3 price as incomplete!
      const rInr = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: 'bolt-shop', message: 'What is the total price in INR?' })
      });
      assert.equal(rInr.status, 200);
      const jInr = await rInr.json();
      assert.match(jInr.response, /₹799/);
      assert.match(jInr.response, /incomplete/i);
      assert.match(jInr.response, /1 missing/i);
    } finally {
      await stopChild(child);
      fs.rmSync(storeDir, { recursive: true, force: true });
      if (fs.existsSync(dbFile)) fs.unlinkSync(dbFile);
    }
  });
});
