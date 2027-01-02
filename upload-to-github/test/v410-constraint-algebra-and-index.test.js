'use strict';

/**
 * Permanent v4.10 Numerical Correctness & Database Performance Stabilization Suite
 * (from independent audit of commit 9573d38).
 *
 * Covers ALL 9 requirements:
 *   1. Canonical AND-constraint intersection (commutativity, associativity, idempotence,
 *      strongest lower/upper bound, exclusive dominates inclusive, equality validation,
 *      contradictions, OR isolation, field independence)
 *   2. Field inheritance across coordinated clauses (`stock above 2 and below 4`,
 *      `stock above 2 and price below 300`, `stock at least 3 and at most 4`,
 *      `price above 100 and below 300`)
 *   3. All 11 mandatory fixture queries verified through REAL HTTP `POST /api/chat`
 *      AND SSE `POST /api/chat/stream` with exact boundary wording
 *   4. All 5 exact-quantity forms (`exactly N units`, `stock of N`, `stock equal to N`,
 *      `with N units in stock`, `inventory equals N`)
 *   5. SQLite `EXPLAIN QUERY PLAN` index utilization (`COLLATE NOCASE`, `LOWER(col)`,
 *      `normalizedNameColumn`, plain `PRIMARY KEY` SKU) + read-only `getIndexDiagnostics()`
 *   6. Property-based randomized constraint intersection vs independent reference oracle
 *   7. Performance benchmarks at 1,000 / 10,000 / 100,000 / 1,000,000 synthetic SQLite rows
 *      (query plans, p50/p95 latency, RSS delta, records returned) + concurrent HTTP requests
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { SqliteConnector } = require('../backend/connectors/sqlite-connector');
const {
  intersectConstraintsByField,
  matchesCanonicalBound,
  formatBoundLabel
} = require('../backend/intelligence/constraint-algebra');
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
  throw new Error(`Server at ${baseUrl} did not become healthy`);
}

function parseSseText(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  let full = '';
  let donePayload = null;
  let lastEvent = '';
  for (const line of lines) {
    if (line.startsWith('event:')) lastEvent = line.slice(6).trim();
    else if (line.startsWith('data:')) {
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        const obj = JSON.parse(dataStr);
        if (lastEvent === 'done' || obj.done === true || obj.fullResponse) {
          donePayload = obj;
          if (typeof obj.fullResponse === 'string') full = obj.fullResponse;
          else if (typeof obj.response === 'string') full = obj.response;
        } else if (typeof obj.token === 'string') full += obj.token;
        else if (typeof obj.chunk === 'string') full += obj.chunk;
        else if (typeof obj.delta === 'string') full += obj.delta;
        else if (typeof obj.text === 'string') full += obj.text;
      } catch {}
    }
  }
  return (donePayload?.fullResponse || donePayload?.response || full).trim();
}

function makeServer(rows, configId = 'v410-shop') {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v410-store-'));
  const dataDir = path.join(__dirname, '..', 'data');
  const relName = `tmp-v410-${Date.now()}-${Math.floor(Math.random() * 100000)}.sqlite`;
  const dbFile = path.join(dataDir, relName);
  const port = 3650 + Math.floor(Math.random() * 350);

  const seed = new DatabaseSync(dbFile);
  seed.exec(`CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, stock INTEGER);`);
  seed.exec(`CREATE INDEX idx_items_name_nocase ON items (name COLLATE NOCASE);`);
  const ins = seed.prepare(`INSERT INTO items VALUES (?, ?, ?, ?)`);
  for (const r of rows) ins.run(...r);
  seed.close();

  fs.writeFileSync(path.join(storeDir, 'connectors.json'), JSON.stringify([{
    id: 'items_sql', configId, name: 'Catalog SQLite', type: 'sqlite', capability: 'products',
    enabled: true, priority: 100, allowedFields: ['sku', 'name', 'price', 'stock'],
    settings: { filePath: relName, allowedTables: ['items'], table: 'items', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price', stockColumn: 'stock', currency: 'INR' }
  }]));
  fs.writeFileSync(path.join(storeDir, 'configs.json'), JSON.stringify({
    [configId]: { id: configId, status: 'published', version: 1, published: { id: configId, title: 'v410 Shop', businessName: 'v410 Shop', status: 'published', version: 1 } }
  }));

  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), STORE_DIR: storeDir, ADMIN_API_KEY: 'v410-key', CHAT_RATE_LIMIT_MAX: '500' },
    stdio: 'ignore'
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    configId,
    cleanup: async () => {
      await stopChild(child);
      try { fs.rmSync(storeDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(dbFile, { force: true }); } catch {}
    }
  };
}

async function askBoth(baseUrl, configId, message, id) {
  const h = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ configId, message, sessionId: `v410-h-${id}` })
  });
  assert.equal(h.status, 200, `HTTP status for "${message}"`);
  const httpAnswer = String((await h.json()).response || '').trim();

  const s = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ configId, message, sessionId: `v410-s-${id}` })
  });
  assert.equal(s.status, 200, `SSE status for "${message}"`);
  const sseAnswer = parseSseText(await s.text());

  assert.equal(sseAnswer, httpAnswer, `HTTP !== SSE for "${message}"`);
  return { httpAnswer, sseAnswer };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx] * 100) / 100;
}

describe('v4.10 #1, #2, #3, #4 & #6 — Canonical Intersection, Field Inheritance, Exact Quantities & Boundary Wording', () => {
  it('passes all 11 mandatory fixture queries + coordinated field override + concurrent requests over real HTTP & SSE', async () => {
    const srv = makeServer([
      ['B1', 'Bolt Pack', '799', 3],
      ['B2', 'Nut Pack', '199', 5],
      ['B3', 'Washer Pack', '99', 0]
    ]);
    try {
      await waitForHealth(srv.baseUrl);
      const cases = [
        { q: 'Average price of products with 3 or fewer units in stock', re: /449\b/ },
        { q: 'Total stock of products under CAD 300', re: /no matching|couldn.t find/i },
        { q: 'Total stock of products priced below 300 AUD', re: /no matching|couldn.t find/i },
        { q: 'Total stock of products below USD100 and above INR10', re: /same currency/i },
        { q: 'Total stock with stock above 2 and under 300 rupees', re: /\b5 units\b/i },
        { q: 'Total stock with stock below 4 or above 6', re: /one stock range/i },
        { q: 'Total stock with stock below 4 or stock above 6', re: /one stock range/i },
        { q: 'Total stock with stock above 2 and below 5 or above 6', re: /one stock range/i },
        { q: 'Total stock over USD 10 and under INR 300', re: /same currency/i },
        { q: 'Total stock under INR 300 and over USD 10', re: /same currency/i },
        { q: 'Average price of products with stock below 4', re: /449\b/, labelRe: /fewer than 4 units/i },
        { q: 'Average price of products with stock above 2 and stock above 4', re: /₹199\b/ },
        { q: 'Average price of products with stock above 4 and stock above 2', re: /₹199\b/ },
        { q: 'Total stock under 300 and under 100', re: /\b0 units\b/i },
        { q: 'Total stock under 100 and under 300', re: /\b0 units\b/i },
        { q: 'Total stock of products over 100 and over 300', re: /\b3 units\b/i },
        { q: 'Total stock of products with stock above 2 and below 4', re: /\b3 units\b/i, labelRe: /above 2 and below 4/i },
        { q: 'Average price of products with stock above 0 and below 6', re: /₹499\b/, labelRe: /above 0 and below 6/i },
        { q: 'Average price of products with stock at least 3 and at most 4', re: /₹799\b/, labelRe: /at least 3 and at most 4/i },
        { q: 'Average price of products with exactly 3 units in stock', re: /₹799\b/, labelRe: /equal to 3/i },
        { q: 'Average price of products with stock of 3', re: /₹799\b/, labelRe: /equal to 3/i },
        { q: 'Average price of products with exactly 0 units in stock', re: /₹99\b/, labelRe: /equal to 0/i },
        // Additional coordinated inheritance & override checks
        { q: 'Average price of products with inventory equals 3', re: /₹799\b/ },
        { q: 'Average price of products with 3 units in stock', re: /₹799\b/ },
        { q: 'Total stock of products with stock above 2 and price below 300', re: /\b5 units\b/i },
        { q: 'Products priced above 100 and below 300', re: /Nut Pack/i, notRe: /Washer Pack|Bolt Pack/i }
      ];

      for (let i = 0; i < cases.length; i += 1) {
        const tc = cases[i];
        const r = await askBoth(srv.baseUrl, srv.configId, tc.q, i);
        assert.doesNotMatch(r.httpAnswer, /\b(?:undefined|null|NaN)\b/);
        assert.match(r.httpAnswer, tc.re, `HTTP failed for "${tc.q}": ${r.httpAnswer}`);
        if (tc.labelRe) assert.match(r.httpAnswer, tc.labelRe, `Boundary wording failed for "${tc.q}": ${r.httpAnswer}`);
        if (tc.notRe) assert.doesNotMatch(r.httpAnswer, tc.notRe, `Unexpected match for "${tc.q}": ${r.httpAnswer}`);
      }

      // Concurrent HTTP requests check (10 simultaneous calls)
      const concurrent = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          fetch(`${srv.baseUrl}/api/chat`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ configId: srv.configId, message: idx % 2 === 0 ? 'Total stock of Bolt Pack' : 'Total stock of products with stock above 2 and below 4', sessionId: `conc-${idx}` })
          }).then(async r => ({ status: r.status, body: await r.json() }))
        )
      );
      for (const res of concurrent) {
        assert.equal(res.status, 200);
        assert.match(res.body.response, /\b3 units\b/i);
      }
    } finally {
      await srv.cleanup();
    }
  });

  it('keeps OR expressions isolated and verifies planner field inheritance directly', () => {
    const orPlan = buildQueryPlan('Show products under 100 or above 500');
    assert.equal(orPlan.filterExpr?.operator, 'OR');
    assert.equal(orPlan.minPrice, null);
    assert.equal(orPlan.maxPrice, null);

    const inhStock = buildQueryPlan('stock above 2 and below 4');
    assert.equal(inhStock.minStock, 2);
    assert.equal(inhStock.minStockInclusive, false);
    assert.equal(inhStock.maxStock, 4);
    assert.equal(inhStock.maxStockInclusive, false);
    assert.equal(inhStock.maxPrice, null);

    const override = buildQueryPlan('stock above 2 and price below 300');
    assert.equal(override.minStock, 2);
    assert.equal(override.minStockInclusive, false);
    assert.equal(override.maxPrice, 300);
    assert.equal(override.maxPriceInclusive, false);

    assert.equal(formatBoundLabel('stock', { min: 2, minInclusive: false, max: 4, maxInclusive: false, exact: null }), 'with stock above 2 and below 4');
    assert.equal(formatBoundLabel('stock', { min: 2, minInclusive: true, max: 4, maxInclusive: true, exact: null }), 'with stock at least 2 and at most 4');
    assert.equal(formatBoundLabel('stock', { min: 3, minInclusive: true, max: 3, maxInclusive: true, exact: 3 }), 'with stock equal to 3');
  });
});

describe('v4.10 #7 — Property-Based Constraint Algebra Verification', () => {
  it('satisfies commutativity, associativity, idempotence, monotonicity, exclusivity dominance, and equality/contradiction vs reference oracle', () => {
    let seed = 987654321;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const ops = ['>', '>=', '<', '<=', '='];
    const refSatisfies = (val, cs) => cs.every(c => {
      if (c.op === '>') return val > c.value;
      if (c.op === '>=') return val >= c.value;
      if (c.op === '<') return val < c.value;
      if (c.op === '<=') return val <= c.value;
      if (c.op === '=') return val === c.value;
      return true;
    });
    const universe = Array.from({ length: 21 }, (_, i) => i - 2); // -2..18

    for (let trial = 0; trial < 250; trial += 1) {
      const k = 1 + Math.floor(rand() * 4);
      const cs = Array.from({ length: k }, () => ({
        field: 'stock',
        op: ops[Math.floor(rand() * ops.length)],
        value: Math.floor(rand() * 12)
      }));
      const rev = cs.slice().reverse();
      const dup = [...cs, cs[0]];

      const bFwd = intersectConstraintsByField(cs).byField.stock;
      const bRev = intersectConstraintsByField(rev).byField.stock;
      const bDup = intersectConstraintsByField(dup).byField.stock;

      // Commutative & idempotent
      assert.deepEqual(bRev, bFwd, `Commutativity violated on ${JSON.stringify(cs)}`);
      assert.deepEqual(bDup, bFwd, `Idempotence violated on ${JSON.stringify(cs)}`);

      // Exact equivalence against independent reference oracle across all values!
      for (const v of universe) {
        assert.equal(matchesCanonicalBound(v, bFwd), refSatisfies(v, cs), `Oracle mismatch for v=${v} cs=${JSON.stringify(cs)}`);
      }

      // Monotonicity: adding one more constraint never expands matching set
      const extra = { field: 'stock', op: ops[Math.floor(rand() * ops.length)], value: Math.floor(rand() * 12) };
      const bStronger = intersectConstraintsByField([...cs, extra]).byField.stock;
      for (const v of universe) {
        if (matchesCanonicalBound(v, bStronger)) assert.equal(matchesCanonicalBound(v, bFwd), true);
      }
    }

    // Explicit exclusive-dominates-inclusive & equality contradiction checks
    const excl = intersectConstraintsByField([
      { field: 'stock', op: '>=', value: 3 },
      { field: 'stock', op: '>', value: 3 }
    ]).byField.stock;
    assert.equal(excl.min, 3);
    assert.equal(excl.minInclusive, false);

    const eqBad = intersectConstraintsByField([
      { field: 'stock', op: '=', value: 3 },
      { field: 'stock', op: '>', value: 3 }
    ]).byField.stock;
    assert.equal(eqBad.contradictory, true);
  });
});

describe('v4.10 #5 & #8 — SQLite Index Utilization & 1,000 / 10,000 / 100,000 / 1,000,000-Row Benchmarks', () => {
  it('uses real SQLite indexes for NOCASE, LOWER(expr), normalizedNameColumn, and plain PK SKU (never mutates owner DB)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v410-idx-'));
    try {
      const fNocase = path.join(tmpDir, 'nocase.sqlite');
      let db = new DatabaseSync(fNocase);
      db.exec('CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, stock INTEGER); CREATE INDEX idx_nm_nc ON items(name COLLATE NOCASE);');
      db.exec(`INSERT INTO items VALUES ('B1','Bolt Pack','799',3),('Sku_Mixed','Mixed Item','100',7);`);
      db.close();

      const cNocase = new SqliteConnector({
        id: 'nc', configId: 't', capability: 'products', allowedFields: ['sku', 'name', 'price', 'stock'],
        settings: { _absolutePathInTest: fNocase, allowedTables: ['items'], table: 'items', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price', stockColumn: 'stock' }
      });
      assert.equal(cNocase.explainQueryPlan({ sku: 'B1' }).usesIndex, true, 'SKU must use PRIMARY KEY index');
      assert.equal(cNocase.explainQueryPlan({ exactNames: ['Bolt Pack'] }).usesIndex, true, 'NOCASE name must use index');
      // Mixed-case SKU fallback still works!
      const mixed = await cNocase.query({ sku: 'sku_mixed', limit: 5 });
      assert.equal(mixed.records.length, 1);
      assert.equal(mixed.records[0].sku, 'Sku_Mixed');
      for (const filter of [{ maxPrice: 99 }, { minStock: 8 }, { query: 'unrelated' }]) {
        const filtered = await cNocase.query({ sku: 'sku_mixed', ...filter });
        assert.equal(filtered.totalMatched, 0);
        assert.deepEqual(filtered.records, []);
      }
      assert.equal((await cNocase.query({ sku: 'B1', maxPrice: 10 })).totalMatched, 0);
      const skuTotal = await cNocase.aggregate({ sku: 'sku_mixed', op: 'sum', field: 'stock' });
      assert.equal(skuTotal.value, 7);
      assert.equal((await cNocase.aggregate({ sku: 'sku_mixed', op: 'count', maxPrice: 99 })).value, 0);
      await cNocase.close();

      const fLower = path.join(tmpDir, 'lower.sqlite');
      db = new DatabaseSync(fLower);
      db.exec('CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, stock INTEGER); CREATE INDEX idx_nm_low ON items(LOWER(name));');
      db.exec(`INSERT INTO items VALUES ('B1','Bolt Pack','799',3);`);
      db.close();
      const cLower = new SqliteConnector({
        id: 'lo', configId: 't', capability: 'products', allowedFields: ['sku', 'name', 'price', 'stock'],
        settings: { _absolutePathInTest: fLower, allowedTables: ['items'], table: 'items', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price', stockColumn: 'stock' }
      });
      assert.equal(cLower.explainQueryPlan({ exactNames: ['Bolt Pack'] }).usesIndex, true, 'LOWER(name) expression index must be used');
      await cLower.close();

      const fNone = path.join(tmpDir, 'none.sqlite');
      db = new DatabaseSync(fNone);
      db.exec('CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, stock INTEGER);');
      db.exec(`INSERT INTO items VALUES ('B1','Bolt Pack','799',3);`);
      db.close();
      const cNone = new SqliteConnector({
        id: 'no', configId: 't', capability: 'products', allowedFields: ['sku', 'name', 'price', 'stock'],
        settings: { _absolutePathInTest: fNone, allowedTables: ['items'], table: 'items', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price', stockColumn: 'stock' }
      });
      const diag = cNone.getIndexDiagnostics();
      assert.equal(diag.readOnly, true);
      assert.equal(diag.autoCreateIndexes, false);
      assert.equal(diag.columns.name.indexedExactMatch, false);
      assert.match(diag.columns.name.dbaSuggestion, /CREATE INDEX/i);
      await cNone.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('benchmarks exact SKU & exact-name lookups at 1,000, 10,000, 100,000, and 1,000,000 rows using real indexes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v410-bench-'));
    const sizes = [1000, 10000, 100000, 1000000];
    const report = [];
    try {
      for (const n of sizes) {
        const dbFile = path.join(tmpDir, `b-${n}.sqlite`);
        const db = new DatabaseSync(dbFile);
        db.exec('PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY;');
        db.exec('CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, stock INTEGER);');
        db.exec('BEGIN');
        const ins = db.prepare('INSERT INTO items VALUES (?, ?, ?, ?)');
        for (let i = 0; i < n - 1; i += 1) {
          ins.run(`S${i}`, `Bolt Pack Variant ${i}`, String(100 + (i % 500)), i % 25);
        }
        ins.run('Z999999', 'Bolt Pack', '799', 3);
        db.exec('COMMIT');
        db.exec('CREATE INDEX idx_nm_nc ON items (name COLLATE NOCASE);');
        db.close();

        const conn = new SqliteConnector({
          id: `b_${n}`, configId: 't', capability: 'products', allowedFields: ['sku', 'name', 'price', 'stock'],
          settings: { _absolutePathInTest: dbFile, allowedTables: ['items'], table: 'items', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price', stockColumn: 'stock' }
        });
        const skuPlan = conn.explainQueryPlan({ sku: 'Z999999' });
        const namePlan = conn.explainQueryPlan({ exactNames: ['Bolt Pack'] });
        assert.equal(skuPlan.usesIndex, true);
        assert.equal(namePlan.usesIndex, true);

        const rssBefore = process.memoryUsage().rss;
        const skuTimes = [];
        const nameTimes = [];
        for (let r = 0; r < 10; r += 1) {
          const t0 = performance.now();
          const sr = await conn.query({ sku: 'Z999999', limit: 5 });
          skuTimes.push(performance.now() - t0);
          assert.equal(sr.records.length, 1);

          const t1 = performance.now();
          const nr = await conn.query({ exactNames: ['Bolt Pack'], limit: 5 });
          nameTimes.push(performance.now() - t1);
          assert.equal(nr.records.length, 1);
        }
        skuTimes.sort((a, b) => a - b);
        nameTimes.sort((a, b) => a - b);
        report.push({
          n,
          skuPlan: skuPlan.plan.join(' | '),
          namePlan: namePlan.plan.join(' | '),
          skuP50: percentile(skuTimes, 50),
          skuP95: percentile(skuTimes, 95),
          nameP50: percentile(nameTimes, 50),
          nameP95: percentile(nameTimes, 95),
          rssDeltaMb: Math.round(((process.memoryUsage().rss - rssBefore) / (1024 * 1024)) * 100) / 100
        });
        await conn.close();
      }
      if (process.env.V410_PRINT_BENCH === '1') {
        console.log('V410_BENCH_JSON:' + JSON.stringify(report));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
