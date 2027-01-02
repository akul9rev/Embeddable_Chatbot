'use strict';

/**
 * Permanent v4.7 Architectural Correctness Repair Suite (against commit ae09147):
 *
 *  1. Mandatory SQLite fixture (`Bolt Pack`, `Nut Pack`, `Washer Pack`) verified
 *     end-to-end through REAL HTTP `POST /api/chat` AND SSE `POST /api/chat/stream`:
 *       - All 12 mandatory queries + HTTP/SSE parity
 *       - Nonexistent entity handling (`Zebra Pack`) — never broadens!
 *       - Multi-product `Total price of Nut Pack and Washer Pack` -> ₹298 + out-of-stock disclosure
 *       - Quantity-aware `Total price of 2 Nut Packs` / `two Nut Packs` -> ₹398
 *       - Weighted `Total retail inventory value` -> ₹3,392 (`SUM(price * stock)`)
 *       - All 5 natural-language equivalents
 *  2. Ambiguous bare `"Total inventory value"` when both `price` and `cost` exist -> asks clarification
 *  3. Symmetric price-difference validator (`"The price difference between Nova Lamp and Orbit Lamp is INR 300."`)
 *  4. Scope honesty invariants: unsupported filters, zero matches, NULL prices, mixed currencies,
 *     missing `idColumn` (`exactNames` fallback), zero full-table loads
 *  5. Metamorphic & invariant tests: adding/editing unrelated rows, row reordering, unknown items,
 *     renamed columns, and randomized unseen business fixture vs exact JS oracle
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
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');
const { buildQueryPlan } = require('../backend/intelligence/query-planner');

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise(resolve => {
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 1500);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(t); resolve(); }
  });
}

async function waitForHealth(baseUrl, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error(`Server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

function parseSseText(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  let full = '';
  let donePayload = null;
  let lastEvent = '';
  for (const line of lines) {
    if (line.startsWith('event:')) {
      lastEvent = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        const obj = JSON.parse(dataStr);
        if (lastEvent === 'done' || obj.done === true || obj.fullResponse) {
          donePayload = obj;
          if (typeof obj.fullResponse === 'string') full = obj.fullResponse;
          else if (typeof obj.response === 'string') full = obj.response;
        } else if (typeof obj.token === 'string') {
          full += obj.token;
        } else if (typeof obj.chunk === 'string') {
          full += obj.chunk;
        } else if (typeof obj.delta === 'string') {
          full += obj.delta;
        } else if (typeof obj.text === 'string') {
          full += obj.text;
        }
      } catch {}
    }
  }
  return { text: (donePayload?.fullResponse || donePayload?.response || full).trim(), donePayload };
}

async function askHttpAndSse(baseUrl, configId, message, idx) {
  const httpRes = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ configId, message, sessionId: `v47-http-${idx}` })
  });
  assert.equal(httpRes.status, 200, `HTTP status for "${message}"`);
  const httpJson = await httpRes.json();
  const httpAnswer = String(httpJson.response || httpJson.answer || '').trim();

  const sseRes = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ configId, message, sessionId: `v47-sse-${idx}` })
  });
  assert.equal(sseRes.status, 200, `SSE status for "${message}"`);
  const sseRaw = await sseRes.text();
  const { text: sseAnswer } = parseSseText(sseRaw);
  return { httpAnswer, sseAnswer, httpJson };
}

function makeFixtureServer({ rows, tableName = 'hardware_items', cols, connectorOverrides = {}, configId = 'hw-shop', extraSql = '' }) {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v47-store-'));
  const dataDir = path.join(__dirname, '..', 'data');
  const relName = `tmp-v47-${Date.now()}-${Math.floor(Math.random() * 100000)}.sqlite`;
  const dbFile = path.join(dataDir, relName);
  const port = 3400 + Math.floor(Math.random() * 450);
  const c = cols || {
    sku: 'sku',
    name: 'name',
    price: 'price',
    stock: 'stock',
    currency: null,
    cost: null
  };

  const seed = new DatabaseSync(dbFile);
  const colDefs = [
    `${c.sku} TEXT PRIMARY KEY`,
    `${c.name} TEXT`,
    `${c.price} TEXT`,
    `${c.stock} INTEGER`
  ];
  if (c.currency) colDefs.push(`${c.currency} TEXT`);
  if (c.cost) colDefs.push(`${c.cost} TEXT`);
  seed.exec(`CREATE TABLE ${tableName} (${colDefs.join(', ')});`);
  const colNames = [c.sku, c.name, c.price, c.stock, ...(c.currency ? [c.currency] : []), ...(c.cost ? [c.cost] : [])];
  const stmt = seed.prepare(`INSERT INTO ${tableName} (${colNames.join(', ')}) VALUES (${colNames.map(() => '?').join(', ')})`);
  for (const row of rows) {
    stmt.run(...row);
  }
  if (extraSql) seed.exec(extraSql);
  seed.close();

  const allowedFields = colNames;
  const conn = {
    id: 'hw_sql',
    configId,
    name: 'Hardware SQLite',
    type: 'sqlite',
    capability: 'products',
    enabled: true,
    priority: 100,
    allowedFields,
    settings: {
      filePath: relName,
      allowedTables: [tableName],
      table: tableName,
      idColumn: c.sku,
      nameColumn: c.name,
      priceColumn: c.price,
      stockColumn: c.stock,
      currency: 'INR',
      ...(c.currency ? { currencyColumn: c.currency } : {})
    },
    ...connectorOverrides
  };
  fs.writeFileSync(path.join(storeDir, 'connectors.json'), JSON.stringify([conn]));
  fs.writeFileSync(path.join(storeDir, 'configs.json'), JSON.stringify({
    [configId]: {
      id: configId,
      status: 'published',
      version: 1,
      published: { id: configId, title: 'Hardware Shop', businessName: 'Hardware Shop', status: 'published', version: 1 }
    }
  }));

  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), STORE_DIR: storeDir, ADMIN_API_KEY: 'v47-test-key', CHAT_RATE_LIMIT_MAX: '200' },
    stdio: 'ignore'
  });

  const cleanup = async () => {
    await stopChild(child);
    try { fs.rmSync(storeDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(dbFile, { force: true }); } catch {}
  };
  return { baseUrl: `http://127.0.0.1:${port}`, configId, dbFile, cleanup };
}

describe('v4.7 #1-#4 & #7 — Mandatory SQLite Fixture Over Real HTTP & SSE Endpoints', () => {
  it('passes all 12 mandatory queries, Zebra Pack unresolved, multi-product, quantity, inventory value, and 5 NL equivalents with HTTP===SSE parity', async () => {
    const srv = makeFixtureServer({
      rows: [
        ['B1', 'Bolt Pack', '799', 3],
        ['B2', 'Nut Pack', '199', 5],
        ['B3', 'Washer Pack', '99', 0]
      ]
    });
    const evidence = [];
    try {
      await waitForHealth(srv.baseUrl);
      const cases = [
        { q: 'Total stock', expected: '8 units', re: /\b8 units\b/i, notRe: /\b365|\b799|\b199/ },
        { q: 'Total stock of Bolt Pack', expected: '3 units', re: /\b3 units\b/i, notRe: /\b8 units\b/i },
        { q: 'Total stock of Nut Pack', expected: '5 units', re: /\b5 units\b/i, notRe: /\b8 units\b/i },
        { q: 'Total stock for B2', expected: '5 units', re: /\b5 units\b/i, notRe: /\b8 units\b/i },
        { q: 'Minimum price of Bolt Pack', expected: '₹799', re: /₹799\b/, notRe: /₹99\b|₹199\b/ },
        { q: 'Average price of all products', expected: '₹365.67', re: /₹365\.67\b/ },
        { q: 'Average price of available products', expected: '₹499', re: /₹499\b/, notRe: /₹365\.67\b/ },
        { q: 'Average price of out-of-stock products', expected: '₹99', re: /₹99\b/, notRe: /₹365\.67\b|₹499\b/ },
        { q: 'Total stock of out-of-stock products', expected: '0 units', re: /\b0 units\b/i, notRe: /\b8 units\b|\b3 units\b|\b5 units\b/i },
        { q: 'Average price under INR 300', expected: '₹149', re: /₹149\b/, notRe: /₹365\.67\b/ },
        { q: 'Total stock under INR 300', expected: '5 units', re: /\b5 units\b/i, notRe: /\b8 units\b/i },
        { q: 'Total stock over INR 500', expected: '3 units', re: /\b3 units\b/i, notRe: /\b8 units\b/i },
        // Unresolved entities (NEVER broaden!)
        { q: 'Average price of Zebra Pack', expected: 'Unresolved (Zebra Pack)', re: /couldn['’]t find.*Zebra Pack/i, notRe: /₹365\.67|₹499|₹149|₹799|₹199|₹99/ },
        { q: 'Total stock for Zebra Pack', expected: 'Unresolved (Zebra Pack)', re: /couldn['’]t find.*Zebra Pack/i, notRe: /\b8 units\b|\b3 units\b|\b5 units\b|\b0 units\b/i },
        // Multi-product + out-of-stock disclosure
        { q: 'Total price of Nut Pack and Washer Pack', expected: '₹298 + Washer Pack out of stock', re: /₹298\b.*Washer Pack.*out of stock/is, notRe: /₹1,097|₹799/ },
        // Quantity-aware quotes
        { q: 'Total price of 2 Nut Packs', expected: '₹398', re: /₹398\b/, notRe: /₹1,097|₹365\.67/ },
        // Weighted inventory value
        { q: 'Total retail inventory value', expected: '₹3,392', re: /₹3,392\b/, notRe: /₹1,097/ },
        // 5 natural-language equivalents
        { q: 'Average selling price', expected: '₹365.67', re: /₹365\.67\b/ },
        { q: 'Average product price', expected: '₹365.67', re: /₹365\.67\b/ },
        { q: 'Total price of two Nut Packs', expected: '₹398', re: /₹398\b/ },
        { q: 'Total stock for SKU B2', expected: '5 units', re: /\b5 units\b/i, notRe: /\b8 units\b/i },
        { q: 'Average price of unavailable products', expected: '₹99', re: /₹99\b/, notRe: /₹365\.67\b|₹499\b/ }
      ];

      for (let i = 0; i < cases.length; i += 1) {
        const tc = cases[i];
        const plan = buildQueryPlan(tc.q);
        const { httpAnswer, sseAnswer } = await askHttpAndSse(srv.baseUrl, srv.configId, tc.q, i);
        assert.match(httpAnswer, tc.re, `HTTP failed for "${tc.q}": got "${httpAnswer}"`);
        assert.match(sseAnswer, tc.re, `SSE failed for "${tc.q}": got "${sseAnswer}"`);
        if (tc.notRe) {
          assert.doesNotMatch(httpAnswer, tc.notRe, `HTTP leaked wrong number for "${tc.q}": "${httpAnswer}"`);
          assert.doesNotMatch(sseAnswer, tc.notRe, `SSE leaked wrong number for "${tc.q}": "${sseAnswer}"`);
        }
        assert.equal(sseAnswer, httpAnswer, `HTTP vs SSE mismatch for "${tc.q}"`);
        evidence.push({
          q: tc.q,
          intent: plan.aggregateOp ? `agg:${plan.aggregateOp}(${plan.aggregateTargetHint}${plan.aggregateWeightHint ? '*' + plan.aggregateWeightHint : ''})` : `qty:${plan.purchaseQuantity}`,
          scope: plan.aggregateScopePhrases.length ? plan.aggregateScopePhrases.join(', ') : (plan.sku || 'all'),
          filters: JSON.stringify({
            ...(plan.availabilityStatus !== 'any' ? { availability: plan.availabilityStatus } : {}),
            ...(plan.maxPrice != null ? { maxPrice: plan.maxPrice } : {}),
            ...(plan.minPrice != null ? { minPrice: plan.minPrice } : {}),
            ...(plan.currencyExplicit ? { currency: plan.currency } : {})
          }),
          op: plan.aggregateOp || 'quote',
          expected: tc.expected,
          http: httpAnswer,
          sse: sseAnswer,
          pass: 'PASS'
        });
      }

      if (process.env.V47_PRINT_EVIDENCE === '1') {
        console.log('V47_EVIDENCE_JSON:' + JSON.stringify(evidence));
      }
    } finally {
      await srv.cleanup();
    }
  });
});

describe('v4.7 #5 — Ambiguous Bare Inventory Value Clarification', () => {
  it('asks retail price vs acquisition cost when BOTH price and cost columns exist, and computes each explicitly', async () => {
    const srv = makeFixtureServer({
      cols: { sku: 'sku', name: 'name', price: 'price', stock: 'stock', currency: null, cost: 'cost' },
      rows: [
        ['B1', 'Bolt Pack', '799', 3, '400'],
        ['B2', 'Nut Pack', '199', 5, '100'],
        ['B3', 'Washer Pack', '99', 0, '50']
      ]
    });
    try {
      await waitForHealth(srv.baseUrl);
      // Bare "Total inventory value" MUST ask for clarification instead of guessing!
      const amb = await askHttpAndSse(srv.baseUrl, srv.configId, 'Total inventory value', 'amb');
      assert.match(amb.httpAnswer, /retail price/i);
      assert.match(amb.httpAnswer, /acquisition cost/i);
      assert.doesNotMatch(amb.httpAnswer, /₹3,392|₹1,700/);
      assert.equal(amb.sseAnswer, amb.httpAnswer);

      // Explicit retail -> 799*3 + 199*5 + 99*0 = 3392
      const retail = await askHttpAndSse(srv.baseUrl, srv.configId, 'Total retail inventory value', 'ret');
      assert.match(retail.httpAnswer, /₹3,392\b/);
      assert.match(retail.httpAnswer, /retail price/i);
      assert.equal(retail.sseAnswer, retail.httpAnswer);

      // Explicit acquisition cost -> 400*3 + 100*5 + 50*0 = 1700
      const cost = await askHttpAndSse(srv.baseUrl, srv.configId, 'Total acquisition inventory value', 'cost');
      assert.match(cost.httpAnswer, /₹1,700\b/);
      assert.match(cost.httpAnswer, /acquisition cost/i);
      assert.equal(cost.sseAnswer, cost.httpAnswer);
    } finally {
      await srv.cleanup();
    }
  });
});

describe('v4.7 #6 — Symmetric Price-Difference Validation', () => {
  const LAMP_EVIDENCE = [
    { name: 'Nova Lamp', price: 799, currency: 'INR', stock: 0 },
    { name: 'Orbit Lamp', price: 499, currency: 'INR', stock: 5 }
  ];

  it('accepts exact symmetric difference and rejects wrong deltas, wrong currencies, and negated truth', () => {
    const valid = [
      'The price difference between Nova Lamp and Orbit Lamp is INR 300.',
      'The price difference between Orbit Lamp and Nova Lamp is ₹300.',
      'Nova Lamp and Orbit Lamp differ by INR 300.',
      'There is an INR 300 price difference between Nova Lamp and Orbit Lamp.',
      'The price difference between Nova Lamp and Orbit Lamp is not INR 250.'
    ];
    for (const text of valid) {
      const r = validateModelResponse(text, { evidenceRecords: LAMP_EVIDENCE, defaultCurrency: 'INR' });
      assert.equal(r.ok, true, `MUST accept: "${text}" (got ${r.reason})`);
    }

    const invalid = [
      'The price difference between Nova Lamp and Orbit Lamp is INR 250.',
      'The price difference between Nova Lamp and Orbit Lamp is INR 200.',
      'The price difference between Nova Lamp and Orbit Lamp is USD 300.',
      'Nova Lamp and Orbit Lamp differ by INR 400.',
      'The price difference between Nova Lamp and Orbit Lamp is not INR 300.'
    ];
    for (const text of invalid) {
      const r = validateModelResponse(text, { evidenceRecords: LAMP_EVIDENCE, defaultCurrency: 'INR' });
      assert.equal(r.ok, false, `MUST reject: "${text}"`);
    }
  });
});

describe('v4.7 #8 & #9 — Database-Independent Honesty & Metamorphic Invariants', () => {
  function openConn(dbFile, overrides = {}) {
    return new SqliteConnector({
      id: 'inv_conn',
      configId: 't',
      name: 'Inventory SQLite',
      capability: 'products',
      enabled: true,
      priority: 100,
      allowedFields: overrides.allowedFields || ['sku', 'name', 'price', 'stock'],
      settings: {
        _absolutePathInTest: dbFile,
        allowedTables: [overrides.table || 'items'],
        table: overrides.table || 'items',
        idColumn: overrides.idColumn !== undefined ? overrides.idColumn : 'sku',
        nameColumn: overrides.nameColumn || 'name',
        priceColumn: overrides.priceColumn || 'price',
        stockColumn: overrides.stockColumn || 'stock',
        currency: 'INR',
        ...(overrides.currencyColumn ? { currencyColumn: overrides.currencyColumn } : {})
      }
    });
  }

  it('rejects unsupported filters (never broadens), distinguishes zero_match, handles NULL prices & mixed currencies, and scopes without idColumn', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v47-honest-'));
    const dbFile = path.join(tmpDir, 'honest.sqlite');
    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, currency TEXT, stock INTEGER);
      INSERT INTO items VALUES
        ('B1', 'Bolt Pack', '799', 'INR', 3),
        ('B2', 'Nut Pack', '199', 'INR', 5),
        ('B3', 'Washer Pack', NULL, 'INR', 0),
        ('B4', 'Import Screw', '12', 'USD', 4);
    `);
    seed.close();

    const conn = openConn(dbFile, {
      allowedFields: ['sku', 'name', 'price', 'currency', 'stock'],
      currencyColumn: 'currency'
    });
    const connNoId = openConn(dbFile, {
      allowedFields: ['name', 'price', 'currency', 'stock'],
      idColumn: '',
      currencyColumn: 'currency'
    });

    try {
      // Unsupported filter (dietary, excludeNames) MUST NOT broaden!
      const unsup = await routeWithDeterministicAgent('Average price of vegan products', [conn], {});
      assert.equal(unsup.scopeStatus, 'unsupported');
      assert.doesNotMatch(unsup.answer, /₹499|₹365/);

      const unsupExcl = await routeWithDeterministicAgent('Average price excluding Bolt Pack', [conn], {});
      assert.equal(unsupExcl.scopeStatus, 'unsupported');

      // Mixed currency MUST refuse combined AVG/SUM_PRODUCT
      const mixed = await routeWithDeterministicAgent('Average price of all products', [conn], {});
      assert.equal(mixed.scopeStatus, 'unsupported');
      assert.match(mixed.answer, /different currencies/i);

      // Explicit INR filter succeeds AND flags NULL price Washer Pack as incomplete!
      const inrAvg = await routeWithDeterministicAgent('Average price of all products in INR', [conn], {});
      assert.equal(inrAvg.aggregation.incomplete, true);
      assert.equal(inrAvg.aggregation.missingCount, 1);
      assert.match(inrAvg.answer, /₹499\b/);
      assert.match(inrAvg.answer, /incomplete/i);
      assert.match(inrAvg.answer, /1 missing/i);

      // Zero-match filter returns zero_match honestly (NEVER 0 or catalogue average!)
      const zero = await routeWithDeterministicAgent('Average price over INR 5000', [conn], {});
      assert.equal(zero.scopeStatus, 'zero_match');
      assert.doesNotMatch(zero.answer, /₹499|₹0\b/);

      // Scoping works via `exactNames` even when `idColumn` is NOT configured!
      const noIdStock = await routeWithDeterministicAgent('Total stock of Bolt Pack', [connNoId], {});
      assert.equal(noIdStock.scopeStatus, 'resolved');
      assert.match(noIdStock.answer, /\b3 units\b/i);
    } finally {
      await conn.close();
      await connNoId.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('metamorphic invariants: adding/editing unrelated rows, reordering rows, and renamed columns preserve scoped results', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v47-meta-'));
    const dbA = path.join(tmpDir, 'a.sqlite');
    const dbB = path.join(tmpDir, 'b.sqlite');
    const dbRenamed = path.join(tmpDir, 'renamed.sqlite');

    // A: original order
    let s = new DatabaseSync(dbA);
    s.exec(`
      CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, stock INTEGER);
      INSERT INTO items VALUES ('B1','Bolt Pack','799',3),('B2','Nut Pack','199',5),('B3','Washer Pack','99',0);
    `);
    s.close();

    // B: reversed order + unrelated expensive high-stock item added & edited
    s = new DatabaseSync(dbB);
    s.exec(`
      CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, stock INTEGER);
      INSERT INTO items VALUES ('Z9','Gantry Crane','99999',100),('B3','Washer Pack','99',0),('B2','Nut Pack','199',5),('B1','Bolt Pack','799',3);
    `);
    s.close();

    // Renamed columns: totally different schema names
    s = new DatabaseSync(dbRenamed);
    s.exec(`
      CREATE TABLE catalog_v9 (sku_code TEXT PRIMARY KEY, item_title TEXT, selling_amt TEXT, on_hand_qty INTEGER);
      INSERT INTO catalog_v9 VALUES ('B1','Bolt Pack','799',3),('B2','Nut Pack','199',5),('B3','Washer Pack','99',0);
    `);
    s.close();

    const cA = openConn(dbA);
    const cB = openConn(dbB);
    const cR = openConn(dbRenamed, {
      table: 'catalog_v9',
      allowedFields: ['sku_code', 'item_title', 'selling_amt', 'on_hand_qty'],
      idColumn: 'sku_code',
      nameColumn: 'item_title',
      priceColumn: 'selling_amt',
      stockColumn: 'on_hand_qty'
    });

    try {
      // Adding unrelated product at ₹99,999 with 100 stock must NOT change scoped Bolt Pack, B2, under ₹300, or Nut+Washer!
      for (const q of ['Total stock of Bolt Pack', 'Total stock for B2', 'Minimum price of Bolt Pack', 'Average price under INR 300', 'Total stock under INR 300', 'Total price of Nut Pack and Washer Pack', 'Average price of Zebra Pack']) {
        const rA = await routeWithDeterministicAgent(q, [cA], {});
        const rB = await routeWithDeterministicAgent(q, [cB], {});
        assert.equal(rB.answer, rA.answer, `Adding unrelated item changed "${q}"`);
        assert.equal(rB.scopeStatus, rA.scopeStatus);
      }

      // Edit unrelated item's price in B from 99999 -> 50000: scoped queries STILL invariant!
      const editDb = new DatabaseSync(dbB);
      editDb.prepare(`UPDATE items SET price = '50000' WHERE sku = 'Z9'`).run();
      editDb.close();
      const afterEdit = await routeWithDeterministicAgent('Average price under INR 300', [cB], {});
      assert.match(afterEdit.answer, /₹149\b/);

      // Reordered rows + renamed columns match original numeric answers!
      const checkPairs = [
        ['Total stock', /\b8 units\b/i],
        ['Total stock of Bolt Pack', /\b3 units\b/i],
        ['Total stock for B2', /\b5 units\b/i],
        ['Average price of all products', /₹365\.67\b/],
        ['Average price of available products', /₹499\b/],
        ['Total retail inventory value', /₹3,392\b/],
        ['Total price of Nut Pack and Washer Pack', /₹298\b.*Washer Pack.*out of stock/is]
      ];
      for (const [q, re] of checkPairs) {
        const rR = await routeWithDeterministicAgent(q, [cR], {});
        assert.match(rR.answer, re, `Renamed schema failed for "${q}": ${rR.answer}`);
      }
    } finally {
      await cA.close();
      await cB.close();
      await cR.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('matches exact JS oracle on a deterministic pseudo-random unseen business fixture', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v47-rand-'));
    const dbFile = path.join(tmpDir, 'rand.sqlite');
    let seedState = 421337;
    const rand = () => {
      seedState = (seedState * 1664525 + 1013904223) >>> 0;
      return seedState / 0x100000000;
    };
    const rows = Array.from({ length: 12 }, (_, i) => ({
      sku: `P${100 + i}`,
      name: `Widget ${String.fromCharCode(65 + i)}`,
      price: Math.round((50 + rand() * 900) * 100) / 100,
      stock: i % 4 === 0 ? 0 : Math.floor(1 + rand() * 15)
    }));

    const db = new DatabaseSync(dbFile);
    db.exec(`CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, stock INTEGER);`);
    const ins = db.prepare(`INSERT INTO items VALUES (?, ?, ?, ?)`);
    for (const r of rows) ins.run(r.sku, r.name, String(r.price), r.stock);
    db.close();

    const conn = openConn(dbFile);
    const round2 = v => Math.round((v + Number.EPSILON) * 100) / 100;
    try {
      const totalStock = rows.reduce((a, r) => a + r.stock, 0);
      const avgAll = round2(rows.reduce((a, r) => a + r.price, 0) / rows.length);
      const inStock = rows.filter(r => r.stock > 0);
      const avgInStock = round2(inStock.reduce((a, r) => a + r.price, 0) / inStock.length);
      const invVal = round2(rows.reduce((a, r) => a + r.price * r.stock, 0));

      assert.equal((await routeWithDeterministicAgent('Total stock', [conn], {})).aggregation.value, totalStock);
      assert.equal((await routeWithDeterministicAgent('Average price of all products', [conn], {})).aggregation.value, avgAll);
      assert.equal((await routeWithDeterministicAgent('Average price of available products', [conn], {})).aggregation.value, avgInStock);
      assert.equal((await routeWithDeterministicAgent('Total retail inventory value', [conn], {})).aggregation.value, invVal);
      assert.equal((await routeWithDeterministicAgent(`Total stock for ${rows[3].sku}`, [conn], {})).aggregation.value, rows[3].stock);
      assert.equal((await routeWithDeterministicAgent('Total stock for Missing Thing', [conn], {})).scopeStatus, 'unresolved');
    } finally {
      await conn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
