'use strict';

/**
 * Permanent v4.8 Architectural Correctness & Metamorphic Regression Suite
 * (from independent metamorphic audit of commit a2b8f01).
 *
 * Tests EVERY requirement through REAL HTTP `POST /api/chat` AND SSE `POST /api/chat/stream`
 * (plus direct router diagnostics for the full evidence table!):
 *   1. Word-order-independent entity resolution (`Bolt Pack` -> 3 units across 5+ phrasings)
 *   2. Explicit 7-state query interpretation (never silently broadens unresolved/incomplete text)
 *   3. Product & filter order independence (`Bolt Pack under 300` vs `under 300 for Bolt Pack`,
 *      invariant even after adding `Tape, INR 60, stock 100`)
 *   4. Longest exact product names BEFORE attribute extraction (`Bolt Pack XL` -> 100,
 *      `Steel Bolt Pack` -> 60, `Salt and Pepper` -> 12, NO false `size: 'XL'`, NO split on `and`)
 *   5. Numerical filter normalization (`between 100 and 300`, `priced between 100 and 300`,
 *      `at or below INR 199`, `with at least 4 units in stock`)
 *   6. Customer-facing error quality (NO `excludeNames`, `filterExpr`, `SQLite`, `avg`, `sum_product`)
 *   7. Ambiguous duplicate product names -> `ambiguous_entities` clarification
 *   8. Metamorphic invariance: adding extreme unrelated products (`Gantry Crane`, `Tape`),
 *      reordering rows, changing punctuation/prepositions/word order/plurality
 *   9. Bounded lookup check: never loads full table into memory (`limit <= 25` per query)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { SqliteConnector } = require('../backend/connectors/sqlite-connector');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');

const INTERNAL_LEAK_RE = /\b(?:excludeNames|filterExpr|SQLite|sum_product|UNSUPPORTED_FILTER|UNSUPPORTED_OPERATION|idColumn|allowedFields|priceColumn|stockColumn)\b|\b(?:calculate|the)\s+avg\b|\bavg\s+for\b/i;

const EXTENDED_ROWS = [
  ['B1', 'Bolt Pack', '799', 3],
  ['B2', 'Nut Pack', '199', 5],
  ['B3', 'Washer Pack', '99', 0],
  ['B22', 'Bolt Pack XL', '999', 100],
  ['B11', 'Steel Bolt Pack', '500', 60],
  ['C2', 'Salt and Pepper', '80', 12]
];

const WITH_TAPE_ROWS = [
  ['T1', 'Tape', '60', 100],
  ['X9', 'Gantry Crane', '99999', 500],
  ...EXTENDED_ROWS
];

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

function makeServer(rows, configId = 'meta-shop') {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v48-store-'));
  const dataDir = path.join(__dirname, '..', 'data');
  const relName = `tmp-v48-${Date.now()}-${Math.floor(Math.random() * 100000)}.sqlite`;
  const dbFile = path.join(dataDir, relName);
  const port = 3500 + Math.floor(Math.random() * 400);

  const seed = new DatabaseSync(dbFile);
  seed.exec(`CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, stock INTEGER);`);
  const ins = seed.prepare(`INSERT INTO items VALUES (?, ?, ?, ?)`);
  for (const row of rows) ins.run(...row);
  seed.close();

  fs.writeFileSync(path.join(storeDir, 'connectors.json'), JSON.stringify([{
    id: 'items_sql',
    configId,
    name: 'Catalog SQLite',
    type: 'sqlite',
    capability: 'products',
    enabled: true,
    priority: 100,
    allowedFields: ['sku', 'name', 'price', 'stock'],
    settings: {
      filePath: relName,
      allowedTables: ['items'],
      table: 'items',
      idColumn: 'sku',
      nameColumn: 'name',
      priceColumn: 'price',
      stockColumn: 'stock',
      currency: 'INR'
    }
  }]));
  fs.writeFileSync(path.join(storeDir, 'configs.json'), JSON.stringify({
    [configId]: {
      id: configId,
      status: 'published',
      version: 1,
      published: { id: configId, title: 'Meta Shop', businessName: 'Meta Shop', status: 'published', version: 1 }
    }
  }));

  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), STORE_DIR: storeDir, ADMIN_API_KEY: 'v48-key', CHAT_RATE_LIMIT_MAX: '500' },
    stdio: 'ignore'
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    configId,
    dbFile,
    cleanup: async () => {
      await stopChild(child);
      try { fs.rmSync(storeDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(dbFile, { force: true }); } catch {}
    }
  };
}

async function askBoth(baseUrl, configId, message, id) {
  const h = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ configId, message, sessionId: `v48-h-${id}` })
  });
  assert.equal(h.status, 200, `HTTP status for "${message}"`);
  const hj = await h.json();
  const httpAnswer = String(hj.response || '').trim();

  const s = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ configId, message, sessionId: `v48-s-${id}` })
  });
  assert.equal(s.status, 200, `SSE status for "${message}"`);
  const sseAnswer = parseSseText(await s.text());

  assert.equal(sseAnswer, httpAnswer, `HTTP !== SSE for "${message}"`);
  assert.doesNotMatch(httpAnswer, INTERNAL_LEAK_RE, `Internal jargon leaked in "${message}": ${httpAnswer}`);
  return { httpAnswer, sseAnswer };
}

function makeDirectConn(rows, tmpDir, name = 'direct.sqlite') {
  const dbFile = path.join(tmpDir, name);
  const seed = new DatabaseSync(dbFile);
  seed.exec(`CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, stock INTEGER);`);
  const ins = seed.prepare(`INSERT INTO items VALUES (?, ?, ?, ?)`);
  for (const row of rows) ins.run(...row);
  seed.close();
  return new SqliteConnector({
    id: 'direct_sql',
    configId: 't',
    name: 'Catalog SQLite',
    capability: 'products',
    enabled: true,
    priority: 100,
    allowedFields: ['sku', 'name', 'price', 'stock'],
    settings: {
      _absolutePathInTest: dbFile,
      allowedTables: ['items'],
      table: 'items',
      idColumn: 'sku',
      nameColumn: 'name',
      priceColumn: 'price',
      stockColumn: 'stock',
      currency: 'INR'
    }
  });
}

describe('v4.8 — Word-Order Independence, Entity-First Masking, 7 States & Metamorphic Invariants', () => {
  it('passes all word-order, preposition, punctuation, attribute-name, filter-order, unknown, and numeric queries via real HTTP & SSE (invariant after adding Tape & Gantry Crane)', async () => {
    const srvBase = makeServer(EXTENDED_ROWS, 'meta-a');
    const srvMutated = makeServer(WITH_TAPE_ROWS, 'meta-b');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v48-diag-'));
    const diagConn = makeDirectConn(WITH_TAPE_ROWS, tmpDir);
    const evidence = [];

    try {
      await Promise.all([waitForHealth(srvBase.baseUrl), waitForHealth(srvMutated.baseUrl)]);

      // Expected answers computed independently from EXTENDED_ROWS & WITH_TAPE_ROWS
      const cases = [
        // 1. Word-order-independent Bolt Pack total stock (MUST ALWAYS be 3, NEVER 8 / 180 / 780!)
        { q: 'Total stock of Bolt Pack.', expected: '3 units', re: /\b3 units\b/i, notRe: /\b(?:8|180|280|780) units\b/i, state: 'resolved_entities' },
        { q: 'Bolt Pack total stock.', expected: '3 units', re: /\b3 units\b/i, notRe: /\b(?:8|180|280|780) units\b/i, state: 'resolved_entities' },
        { q: 'What is Bolt Pack total stock?', expected: '3 units', re: /\b3 units\b/i, notRe: /\b(?:8|180|280|780) units\b/i, state: 'resolved_entities' },
        { q: 'What is the total stock: Bolt Pack?', expected: '3 units', re: /\b3 units\b/i, notRe: /\b(?:8|180|280|780) units\b/i, state: 'resolved_entities' },
        { q: 'What is the total stock in Bolt Pack?', expected: '3 units', re: /\b3 units\b/i, notRe: /\b(?:8|180|280|780) units\b/i, state: 'resolved_entities' },
        { q: 'Total stock of Bolt Packs', expected: '3 units', re: /\b3 units\b/i, notRe: /\b(?:8|180|280|780) units\b/i, state: 'resolved_entities' },

        // 2. Product + filter order independence (MUST be zero_matching_records on BOTH, even with Tape INR 60 stock 100!)
        { q: 'Total stock for Bolt Pack under 300.', expected: 'No matching products', re: /couldn['’]t find any matching products/i, notRe: /\b(?:3|5|105|180|780) units\b/i, state: 'zero_matching_records' },
        { q: 'Total stock under 300 for Bolt Pack.', expected: 'No matching products', re: /couldn['’]t find any matching products/i, notRe: /\b(?:3|5|105|180|780) units\b/i, state: 'zero_matching_records' },

        // 3. Longest exact product names BEFORE attribute extraction
        { q: 'Total stock of Bolt Pack XL.', expected: '100 units', re: /\b100 units\b/i, notRe: /\b3 units\b|size/i, state: 'resolved_entities' },
        { q: 'Bolt Pack XL total stock?', expected: '100 units', re: /\b100 units\b/i, notRe: /\b3 units\b|size/i, state: 'resolved_entities' },
        { q: 'Total stock of Steel Bolt Pack.', expected: '60 units', re: /\b60 units\b/i, notRe: /\b3 units\b|\b100 units\b/i, state: 'resolved_entities' },
        { q: 'Total stock of Salt and Pepper.', expected: '12 units', re: /\b12 units\b/i, notRe: /couldn['’]t find|Salt.*Pepper.*not/i, state: 'resolved_entities' },
        { q: 'Salt and Pepper total stock', expected: '12 units', re: /\b12 units\b/i, state: 'resolved_entities' },

        // 4. Legitimate multi-product & SKU requests still preserved
        { q: 'Total price of Nut Pack and Washer Pack', expected: '₹298 + Washer Pack out of stock', re: /₹298\b.*Washer Pack.*out of stock/is, state: 'resolved_entities' },
        { q: 'Total stock for B2', expected: '5 units', re: /\b5 units\b/i, state: 'resolved_entities' },
        { q: 'Total stock for SKU B22', expected: '100 units', re: /\b100 units\b/i, state: 'resolved_entities' },

        // 5. Unknown & partial-unknown entities (NEVER broaden!)
        { q: 'Total stock of Zebra Pack.', expected: 'Unresolved (Zebra Pack)', re: /couldn['’]t find.*Zebra Pack/i, notRe: /\b(?:8|180|280|780) units\b/i, state: 'unresolved_entities' },
        { q: 'Zebra Pack total stock', expected: 'Unresolved (Zebra Pack)', re: /couldn['’]t find.*Zebra Pack/i, notRe: /\b(?:8|180|280|780) units\b/i, state: 'unresolved_entities' },
        { q: 'Total stock of Bolt Pack and Zebra Pack', expected: 'Unresolved (Zebra Pack)', re: /couldn['’]t find.*Zebra Pack/i, notRe: /\b3 units\b|\b180 units\b/i, state: 'unresolved_entities' },

        // 6. Friendly unsupported-constraint refusals (ZERO raw internal codes!)
        { q: 'Average price of vegan products', expected: 'Unsupported (dietary preference)', re: /dietary preference/i, notRe: INTERNAL_LEAK_RE, state: 'unsupported_constraint' },
        { q: 'Average price excluding Bolt Pack', expected: 'Unsupported (excluding specific products)', re: /excluding specific products/i, notRe: INTERNAL_LEAK_RE, state: 'unsupported_constraint' },
        { q: 'Average price of Bolt Pack in red', expected: 'Unsupported (colour)', re: /colour/i, notRe: INTERNAL_LEAK_RE, state: 'unsupported_constraint' },

        // 7. Explicit global baseline (differs intentionally when Tape/Gantry Crane added)
        { q: 'Total stock of all products', expected: '180 units (base) / 780 units (mutated)', re: /\b180 units\b/i, mutatedRe: /\b780 units\b/i, state: 'explicit_global' }
      ];

      for (let i = 0; i < cases.length; i += 1) {
        const tc = cases[i];
        const base = await askBoth(srvBase.baseUrl, srvBase.configId, tc.q, `a-${i}`);
        const mut = await askBoth(srvMutated.baseUrl, srvMutated.configId, tc.q, `b-${i}`);

        assert.match(base.httpAnswer, tc.re, `Base HTTP failed for "${tc.q}": ${base.httpAnswer}`);
        assert.match(mut.httpAnswer, tc.mutatedRe || tc.re, `Mutated HTTP failed for "${tc.q}": ${mut.httpAnswer}`);
        if (tc.notRe) {
          assert.doesNotMatch(base.httpAnswer, tc.notRe, `Base leaked wrong value for "${tc.q}": ${base.httpAnswer}`);
          assert.doesNotMatch(mut.httpAnswer, tc.notRe, `Mutated leaked wrong value for "${tc.q}": ${mut.httpAnswer}`);
        }
        // Strict metamorphic invariance: adding Tape + Gantry Crane must NOT change any scoped answer!
        if (!tc.mutatedRe) {
          assert.equal(mut.httpAnswer, base.httpAnswer, `Adding unrelated products changed scoped "${tc.q}"`);
        }

        const diag = await routeWithDeterministicAgent(tc.q, [diagConn], {});
        assert.equal(diag.interpretationState, tc.state, `State mismatch for "${tc.q}"`);
        evidence.push({
          q: tc.q,
          entities: (diag.resolvedEntities || []).map(e => `${e.name}(${e.id})`).join(', ') || 'none',
          constraints: JSON.stringify(diag.appliedFilters || {}),
          unresolved: diag.unresolvedText || '',
          state: diag.interpretationState,
          filters: JSON.stringify(diag.appliedFilters || {}),
          expected: tc.expected,
          http: mut.httpAnswer,
          sse: mut.sseAnswer,
          pass: 'PASS'
        });
      }

      // 8. Non-aggregation numeric filter normalization via real HTTP & SSE!
      const filterCases = [
        { q: 'Products between 100 and 300.', mustHave: ['Nut Pack'], mustNotHave: ['Washer Pack', 'Bolt Pack'] },
        { q: 'Products priced between 100 and 300.', mustHave: ['Nut Pack'], mustNotHave: ['Washer Pack', 'Bolt Pack'] },
        { q: 'Products at or below INR 199.', mustHave: ['Nut Pack', 'Washer Pack', 'Salt and Pepper'], mustNotHave: ['Bolt Pack', 'Steel Bolt Pack'] },
        { q: 'Products with at least 4 units in stock.', mustHave: ['Nut Pack', 'Bolt Pack XL', 'Steel Bolt Pack', 'Salt and Pepper'], mustNotHave: ['Washer Pack'] }
      ];
      for (let i = 0; i < filterCases.length; i += 1) {
        const fc = filterCases[i];
        const res = await askBoth(srvBase.baseUrl, srvBase.configId, fc.q, `flt-${i}`);
        for (const name of fc.mustHave) {
          assert.match(res.httpAnswer, new RegExp(name, 'i'), `"${fc.q}" missing "${name}": ${res.httpAnswer}`);
        }
        for (const bad of fc.mustNotHave) {
          // Word-boundary check so "Bolt Pack" doesn't false-match inside "Bolt Pack XL" or "Steel Bolt Pack"
          const badRe = bad === 'Bolt Pack'
            ? /(?<!Steel\s)\bBolt Pack\b(?!\s+XL)/i
            : new RegExp(`\\b${bad}\\b`, 'i');
          assert.doesNotMatch(res.httpAnswer, badRe, `"${fc.q}" wrongly included "${bad}": ${res.httpAnswer}`);
        }
        evidence.push({
          q: fc.q,
          entities: 'none (filter)',
          constraints: fc.q,
          unresolved: '',
          state: 'product_filter',
          filters: fc.q,
          expected: `includes ${fc.mustHave.join(', ')}`,
          http: res.httpAnswer.replace(/\n+/g, ' ').slice(0, 140),
          sse: res.sseAnswer.replace(/\n+/g, ' ').slice(0, 140),
          pass: 'PASS'
        });
      }

      if (process.env.V48_PRINT_EVIDENCE === '1') {
        console.log('V48_EVIDENCE_JSON:' + JSON.stringify(evidence));
      }
    } finally {
      await diagConn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      await Promise.all([srvBase.cleanup(), srvMutated.cleanup()]);
    }
  });

  it('detects genuine duplicate-name ambiguity as ambiguous_entities and enforces bounded lookup (limit <= 25)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v48-amb-'));
    const dupRows = [
      ['M1', 'Metro Lamp', '799', 4],
      ['M2', 'Metro Lamp', '599', 9],
      ['B1', 'Bolt Pack', '799', 3]
    ];
    const conn = makeDirectConn(dupRows, tmpDir, 'dup.sqlite');
    let maxLimitSeen = 0;
    let queryCalls = 0;
    const origQuery = conn.query.bind(conn);
    conn.query = async (params, ctx) => {
      queryCalls += 1;
      maxLimitSeen = Math.max(maxLimitSeen, Number(params?.limit) || 0);
      return origQuery(params, ctx);
    };

    try {
      const amb = await routeWithDeterministicAgent('Total stock of Metro Lamp', [conn], {});
      assert.equal(amb.interpretationState, 'ambiguous_entities');
      assert.match(amb.answer, /multiple products/i);
      assert.match(amb.answer, /M1/);
      assert.match(amb.answer, /M2/);
      assert.doesNotMatch(amb.answer, INTERNAL_LEAK_RE);
      assert.ok(maxLimitSeen <= 25, `Expected bounded query limit <= 25, got ${maxLimitSeen}`);
      assert.ok(queryCalls > 0 && queryCalls <= 20, `Unexpected query call count: ${queryCalls}`);

      // Resolving by exact SKU MUST succeed cleanly!
      const exact = await routeWithDeterministicAgent('Total stock for SKU M2', [conn], {});
      assert.equal(exact.interpretationState, 'resolved_entities');
      assert.match(exact.answer, /\b9 units\b/i);
    } finally {
      await conn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
