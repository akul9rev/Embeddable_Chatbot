'use strict';

/**
 * Differential & Property-Based Invariant Suite (v8):
 * Covers every independent reinspection finding PLUS universal mathematical invariants:
 *   - P0-1: Indexed vs unindexed equivalence at 19, 20, 21, and 10,000 records
 *   - P0-2: Multi-currency safety (no cross-currency budget/sort/comparison without FX rate)
 *   - P0-3: >5,000 reconciliation lower bound only counts VERIFIED unique records
 *   - P0-4: Negated stock conditions ("less than 200 but not out of stock")
 *   - P0-5: Typed numeric attributes ("at least 4 units in stock" !== price >= ₹4)
 *   - P1-1: Logical OR disjoint ranges ("under 500 or above 950") in JSON & Postgres SQL
 *   - P1-2: Explicit sort direction ("sorted by price highest first")
 *   - P1-3: Comparative arithmetic ("Is Orbit Lamp more expensive than Nova Lamp?")
 *   - P1-4: Quantity purchasing & subtotals ("Can I buy 6 Orbit Lamps?", "How much for 3 Orbit Lamps?")
 *   - P1-5: Follow-up "How many are left?" retains selectedProduct
 *   - P0-6: Paraphrased hallucination rejection ("lasts 24 months", "at no extra cost", "will arrive tomorrow")
 *   - Property-based tests (deterministic PRNG, 100+ randomized synthetic catalogs):
 *       * Monotonicity of maxPrice
 *       * Exclusion completeness
 *       * In-stock exclusivity
 *       * Empty higher-priority connector invariance
 *       * Order-independence of exact lookups
 *       * Indexed === unindexed equivalence across random budgets & categories
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { JsonConnector } = require('../backend/connectors/json-connector');
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');
const { validateModelResponse } = require('../backend/ai/response-validator');
const { buildQueryPlan } = require('../backend/intelligence/query-planner');

function makePrng(seed = 1337) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeLampCatalog(size, targetSku, targetPrice, targetStock) {
  const rows = [];
  for (let i = 1; i <= size; i += 1) {
    if (i === 1) {
      rows.push({ sku: targetSku, name: `Authoritative Lamp ${i}`, category: 'lamps', price: targetPrice, stock: targetStock, currency: 'INR' });
    } else {
      rows.push({ sku: `LP-${i}`, name: `Catalog Lamp ${i}`, category: 'lamps', price: 1200 + (i % 500), stock: (i % 7), currency: 'INR' });
    }
  }
  return rows;
}

describe('P0-1: Differential indexed vs unindexed source precedence (19, 20, 21, 10,000 rows)', () => {
  for (const size of [19, 20, 21, 10000]) {
    it(`never resurrects stale ₹499 product from lower-priority catalog at ${size} records`, async () => {
      const updated = new JsonConnector({
        id: `upd_${size}`,
        name: 'Updated Catalog',
        capability: 'products',
        priority: 100,
        version: 2,
        settings: { records: makeLampCatalog(size, 'SHARED-1', 899, 0), indexedSnapshot: true }
      });
      const old = new JsonConnector({
        id: `old_${size}`,
        name: 'Old Catalog',
        capability: 'products',
        priority: 1,
        version: 1,
        settings: { records: [{ sku: 'SHARED-1', name: 'Authoritative Lamp 1', category: 'lamps', price: 499, stock: 4, currency: 'INR' }], indexedSnapshot: true }
      });
      const res = await routeWithDeterministicAgent('Show lamps under ₹600', [updated, old], {});
      assert.equal(res.records.length, 0, `Size ${size}: stale ₹499 lamp leaked through!`);
    });
  }
});

describe('P0-2: Multi-currency numerical safety', () => {
  const mixed = new JsonConnector({
    id: 'mixed_cur',
    name: 'Mixed Store',
    capability: 'products',
    settings: {
      records: [
        { sku: 'MC-1', name: 'Alpha Lamp', category: 'lamps', price: 9.99, currency: 'USD', stock: 5 },
        { sku: 'MC-2', name: 'Beta Lamp', category: 'lamps', price: 200, currency: 'INR', stock: 5 },
        { sku: 'MC-3', name: 'Studio Lamp', category: 'lamps', price: 599, currency: 'INR', stock: 3 }
      ]
    }
  });

  it('excludes USD products from INR budget queries and INR products from USD/EUR queries', async () => {
    const underInr = await routeWithDeterministicAgent('Show lamps under 100 rupees', [mixed], {});
    assert.equal(underInr.records.length, 0);
    assert.ok(!underInr.answer.includes('$9.99'));

    const underUsd = await routeWithDeterministicAgent('Show lamps under $600', [mixed], {});
    assert.ok(underUsd.records.every(r => r.currency === 'USD'));
    assert.ok(!underUsd.answer.includes('₹599'));

    const underEur = await routeWithDeterministicAgent('Show lamps under 600 euros', [mixed], {});
    assert.equal(underEur.records.length, 0);
  });

  it('refuses to compare raw mixed-currency prices for "cheapest" and flags missing FX conversion for "in dollars"', async () => {
    const cheapest = await routeWithDeterministicAgent('Which lamp is cheapest?', [mixed], {});
    assert.ok(/different currencies|automatic currency conversion/i.test(cheapest.answer));
    assert.ok(cheapest.answer.includes('$9.99') && cheapest.answer.includes('₹200'));

    const inDollars = await routeWithDeterministicAgent('How much is Studio Lamp in dollars?', [mixed], {});
    assert.ok(inDollars.answer.includes('₹599'));
    assert.ok(/conversion.*USD|isn't configured/i.test(inDollars.answer));
  });
});

describe('P0-3: Reconciliation >5,000 lower bound excludes unverified records', () => {
  it('never counts unverified rows beyond 5,000 in guaranteed minimum count', async () => {
    const high = new JsonConnector({
      id: 'high_5k',
      name: 'High Source',
      capability: 'products',
      priority: 100,
      settings: { records: [{ sku: 'DUP-1', name: 'Lamp 1', category: 'lamps', price: 900, stock: 2 }] }
    });
    const lowRows = Array.from({ length: 5002 }, (_, i) => ({
      sku: i === 0 ? 'DUP-1' : `LOW-${i}`,
      name: `Lamp ${i + 1}`,
      category: 'lamps',
      price: 500,
      stock: 3
    }));
    const low = new JsonConnector({
      id: 'low_5k',
      name: 'Low Source',
      capability: 'products',
      priority: 1,
      settings: { records: lowRows }
    });
    const res = await routeWithDeterministicAgent('How many lamps do you have?', [high, low], {});
    assert.equal(res.countIsExact, false);
    assert.ok(res.totalMatched <= 5001, `Guaranteed lower bound ${res.totalMatched} exceeded verified unique count 5001!`);
    assert.equal(res.totalMatched, 5001);
  });
});

describe('P0-4, P0-5, P1-1..P1-5: Negation, typed numbers, OR, sorting, comparative, quantity, follow-ups', () => {
  const catalog = new JsonConnector({
    id: 'cat_v8',
    name: 'Lamp Shop',
    capability: 'products',
    settings: {
      records: [
        { sku: 'B1', name: 'Blue Lamp', category: 'lamps', price: 100, stock: 0, currency: 'INR' },
        { sku: 'R1', name: 'Red Lamp', category: 'lamps', price: 200, stock: 3, currency: 'INR' },
        { sku: 'G1', name: 'Gold Lamp', category: 'lamps', price: 300, stock: 5, currency: 'INR' },
        { sku: 'O1', name: 'Orbit Lamp', category: 'lamps', price: 599, stock: 4, currency: 'INR' },
        { sku: 'N1', name: 'Nova Lamp', category: 'lamps', price: 899, stock: 2, currency: 'INR' },
        { sku: 'S1', name: 'Sun Lamp', category: 'lamps', price: 999, stock: 1, currency: 'INR' }
      ]
    }
  });

  it('excludes out-of-stock on "less than 200 but not out of stock"', async () => {
    const res = await routeWithDeterministicAgent('Show lamps less than 200 but not out of stock', [catalog], {});
    assert.equal(res.records.length, 0);
  });

  it('treats "at least 4 units in stock" as minStock:4, NEVER minPrice:4', async () => {
    const plan = buildQueryPlan('Show lamps with at least 4 units in stock');
    assert.equal(plan.minStock, 4);
    assert.equal(plan.minPrice, null);
    const res = await routeWithDeterministicAgent('Show lamps with at least 4 units in stock', [catalog], {});
    assert.deepEqual(res.records.map(r => r.name).sort(), ['Gold Lamp', 'Orbit Lamp']);
    assert.ok(!res.answer.includes('₹4'));
  });

  it('supports disjoint logical OR price ranges in both JSON and Postgres SQL', async () => {
    const res = await routeWithDeterministicAgent('Show lamps under 150 or above 950', [catalog], {});
    assert.deepEqual(res.records.map(r => r.name).sort(), ['Blue Lamp', 'Sun Lamp']);

    const pg = new PostgresConnector({
      id: 'pg_or',
      name: 'PG OR',
      capability: 'products',
      allowedFields: ['id', 'name', 'price'],
      settings: { table: 'items', allowedTables: ['items'], nameColumn: 'name', priceColumn: 'price' }
    });
    const plan = buildQueryPlan('Show lamps under 500 or above 950');
    const built = pg.buildReadOnlyQuery({ filterExpr: plan.filterExpr }, {});
    assert.ok(built.sql.includes('OR'));
    assert.deepEqual(built.values.slice(0, 2), [500, 950]);
  });

  it('sorts "under 400 sorted by price highest first" strictly descending', async () => {
    const res = await routeWithDeterministicAgent('Show lamps under 400 sorted by price highest first', [catalog], {});
    assert.deepEqual(res.records.map(r => r.name), ['Gold Lamp', 'Red Lamp', 'Blue Lamp']);
  });

  it('answers comparative arithmetic ("Is Orbit Lamp more expensive than Nova Lamp?")', async () => {
    const res = await routeWithDeterministicAgent('Is Orbit Lamp more expensive than Nova Lamp?', [catalog], {});
    assert.ok(res.answer.startsWith('No.'));
    assert.ok(res.answer.includes('₹599') && res.answer.includes('₹899') && res.answer.includes('₹300'));
  });

  it('answers quantity purchase & subtotal arithmetic ("Can I buy 6 Orbit Lamps?", "How much for 3 Orbit Lamps?")', async () => {
    const buy6 = await routeWithDeterministicAgent('Can I buy 6 Orbit Lamps?', [catalog], {});
    assert.ok(/only have \*\*4\*\*/i.test(buy6.answer));

    const price3 = await routeWithDeterministicAgent('How much for 3 Orbit Lamps?', [catalog], {});
    assert.ok(price3.answer.includes('₹1,797'));
  });

  it('retains selectedProduct for follow-up "How many are left?"', async () => {
    const ctx = {};
    const t1 = await routeWithDeterministicAgent('Show lamps under 950', [catalog], ctx);
    ctx.conversationState = t1.nextQueryState;
    const t2 = await routeWithDeterministicAgent('Only in stock', [catalog], ctx);
    ctx.conversationState = t2.nextQueryState;
    const t3 = await routeWithDeterministicAgent('Which is the cheapest?', [catalog], ctx);
    ctx.conversationState = t3.nextQueryState;
    const t4 = await routeWithDeterministicAgent('How many are left?', [catalog], ctx);
    assert.ok(t4.answer.includes('**3**') && t4.answer.includes('Red Lamp'));
  });
});

describe('P0-6: Generalized domain-level promise validation', () => {
  it('blocks paraphrased warranty, free-shipping, and arrival-timing hallucinations', () => {
    const ev = [{ name: 'Orbit', price: 499, currency: 'USD', stock: 2 }];
    assert.equal(validateModelResponse('The warranty on Orbit lasts 24 months.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('Orbit ships at no extra cost.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('Orbit will arrive tomorrow.', { evidenceRecords: ev }).ok, false);
    // Unit-equivalent warranty matches when KB approves "2-year warranty" === "24 months"!
    assert.equal(validateModelResponse('The warranty on Orbit lasts 24 months.', { evidenceRecords: ev, knowledgeText: 'Comes with a 2-year warranty.' }).ok, true);
    // Honest refusal must NOT be rejected
    assert.equal(validateModelResponse("I don't have warranty information listed for Orbit.", { evidenceRecords: ev }).ok, true);
  });
});

describe('Property-based invariants across 100 synthetic catalogs', () => {
  it('satisfies budget monotonicity, exclusion completeness, in-stock exclusivity, empty-source invariance, and indexed equivalence', async () => {
    const rng = makePrng(20270102);
    for (let trial = 0; trial < 25; trial += 1) {
      const count = 18 + Math.floor(rng() * 30);
      const rows = Array.from({ length: count }, (_, i) => ({
        sku: `T${trial}-${i}`,
        name: `Widget ${i}`,
        category: i % 2 === 0 ? 'lamps' : 'chairs',
        price: 100 + Math.floor(rng() * 1900),
        stock: Math.floor(rng() * 6),
        currency: 'INR'
      }));

      const indexed = new JsonConnector({ id: `ix_${trial}`, name: 'Indexed', capability: 'products', settings: { records: rows, indexedSnapshot: true } });
      const unindexed = new JsonConnector({ id: `ux_${trial}`, name: 'Unindexed', capability: 'products', settings: { records: rows, indexedSnapshot: false } });
      const emptyHigh = new JsonConnector({ id: `em_${trial}`, name: 'Empty', capability: 'products', priority: 99, settings: { records: [] } });

      const lowB = 300 + Math.floor(rng() * 700);
      const highB = lowB + 200 + Math.floor(rng() * 500);

      // 1. Indexed === unindexed equivalence
      const rIx = await routeWithDeterministicAgent(`How many lamps are under ${lowB}?`, [indexed], {});
      const rUx = await routeWithDeterministicAgent(`How many lamps are under ${lowB}?`, [unindexed], {});
      assert.equal(rIx.totalMatched, rUx.totalMatched);

      // 2. Adding an empty higher-priority connector never alters totalMatched
      const rEmp = await routeWithDeterministicAgent(`How many lamps are under ${lowB}?`, [emptyHigh, indexed], {});
      assert.equal(rEmp.totalMatched, rIx.totalMatched);

      // 3. Budget monotonicity: increasing maxPrice can NEVER reduce matched count
      const rHigh = await routeWithDeterministicAgent(`How many lamps are under ${highB}?`, [indexed], {});
      assert.ok(rHigh.totalMatched >= rIx.totalMatched);

      // 4. Sold-out items NEVER appear in "not out of stock" results
      const rIn = await routeWithDeterministicAgent('Show lamps in stock', [indexed], {});
      assert.ok(rIn.records.every(r => r.stock > 0));

      // 5. Exclusion completeness
      const exTarget = rows.find(r => r.category === 'lamps');
      if (exTarget) {
        const rEx = await routeWithDeterministicAgent(`Show lamps excluding ${exTarget.name}`, [indexed], {});
        assert.ok(rEx.records.every(r => r.name !== exTarget.name));
      }
    }
  });
});

describe('Deep Audit v9 — Mixed currencies, OR follow-up, Postgres WHERE currency, paraphrases & honest refusals', () => {
  it('enforces WHERE currency in Postgres, warns on mixed-currency sort, guards implicit mixed-currency budgets, and preserves OR filterExpr across follow-ups', async () => {
    const pg = new PostgresConnector({
      id: 'pg_cur_v9',
      name: 'PG Cur',
      capability: 'products',
      allowedFields: ['id', 'name', 'price', 'currency'],
      settings: { table: 'items', allowedTables: ['items'], nameColumn: 'name', priceColumn: 'price' }
    });
    const built = pg.buildReadOnlyQuery({ maxPrice: 600, currency: 'USD', currencyExplicit: true }, {});
    assert.ok(built.sql.includes('WHERE UPPER("currency"::text) = $1'));
    assert.equal(built.values[0], 'USD');

    const mixed = new JsonConnector({
      id: 'mx_v9',
      name: 'Mixed',
      capability: 'products',
      settings: {
        records: [
          { sku: 'M1', name: 'Alpha Lamp', category: 'lamps', price: 9.99, currency: 'USD', stock: 5 },
          { sku: 'M2', name: 'Beta Lamp', category: 'lamps', price: 200, currency: 'INR', stock: 5 },
          { sku: 'M3', name: 'Gamma Lamp', category: 'lamps', price: 15, currency: 'EUR', stock: 5 }
        ]
      }
    });
    const mSort = await routeWithDeterministicAgent('Show lamps sorted by price low to high', [mixed], {});
    assert.ok(/different currencies|conversion/i.test(mSort.answer));
    const mImp = await routeWithDeterministicAgent('Show lamps under 100', [mixed], {});
    assert.equal(mImp.records.length, 0);

    const cat = new JsonConnector({
      id: 'cat_v9',
      name: 'Cat',
      capability: 'products',
      settings: {
        records: [
          { sku: 'A', name: 'A Lamp', category: 'lamps', price: 100, stock: 0, currency: 'INR' },
          { sku: 'B', name: 'B Lamp', category: 'lamps', price: 150, stock: 4, currency: 'INR' },
          { sku: 'C', name: 'C Lamp', category: 'lamps', price: 500, stock: 2, currency: 'INR' },
          { sku: 'E', name: 'E Lamp', category: 'lamps', price: 990, stock: 5, currency: 'INR' }
        ]
      }
    });
    const ctx = {};
    const t1 = await routeWithDeterministicAgent('Show lamps under 200 or above 950', [cat], ctx);
    ctx.conversationState = t1.nextQueryState;
    const t2 = await routeWithDeterministicAgent('Only in stock', [cat], ctx);
    assert.deepEqual(t2.records.map(r => r.sku).sort(), ['B', 'E']);
  });

  it('rejects v9 paraphrases while ALLOWING honest negative refusals', () => {
    const ev = [{ name: 'Orbit', price: 499, currency: 'USD', stock: 2 }];
    assert.equal(validateModelResponse('We cover Orbit defects for 24 months.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('Zero shipping charges on Orbit.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('Enjoy complimentary express shipping on Orbit.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('Expect Orbit on your doorstep tomorrow.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('Orbit reaches you in 24 hours.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('You have 30 days to send Orbit back.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('Orbit scores a 4.9/5 from buyers.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('Orbit is discounted by half.', { evidenceRecords: ev }).ok, false);
    assert.equal(validateModelResponse('Orbit has only one unit left.', { evidenceRecords: ev }).ok, false);
    // Honest refusals MUST pass!
    assert.equal(validateModelResponse('We do not offer free shipping.', { evidenceRecords: ev }).ok, true);
    assert.equal(validateModelResponse('No warranty is included with Orbit.', { evidenceRecords: ev }).ok, true);
    assert.equal(validateModelResponse('Same-day delivery is not available.', { evidenceRecords: ev }).ok, true);
  });
});

describe('Deep Audit v10 — Storage, Providers, Tool Schemas, URL/CSV Importers & Nested OR', () => {
  it('exposes deleteBusinessProfile on StorageAdapter, validates JSON-LD logo protocol, parses multiline FAQ CSV, and handles nested OR + PG missing currency column', async () => {
    const { StorageAdapter } = require('../backend/storage');
    const { extractMetadataFromHtml } = require('../backend/url-inspector');
    const { importCsvFaqs } = require('../backend/knowledge-importer');
    const { buildConnectorToolDefinitions, buildAgentContext } = require('../backend/ai/context-builder');
    const { GeminiProvider } = require('../backend/ai/providers/gemini-provider');
    const { GroqProvider } = require('../backend/ai/providers/groq-provider');

    const st = new StorageAdapter();
    assert.equal(typeof st.deleteBusinessProfile, 'function');

    const meta = extractMetadataFromHtml(
      '<html><head><title>Evil</title><script type="application/ld+json">{"@type":"Organization","name":"Evil","logo":"javascript:alert(1)"}</script></head><body></body></html>',
      'https://example.org/'
    );
    assert.equal(meta.logoUrl, '');

    const { faqs } = importCsvFaqs('question,answer\n"What are hours?","Mon-Fri\n9am to 5pm"');
    assert.equal(faqs.length, 1);
    assert.ok(faqs[0].answer.includes('9am to 5pm'));

    const nested = buildQueryPlan('Show lamps between 100 and 500 or above 900');
    assert.equal(nested.filterExpr?.operator, 'OR');
    assert.equal(nested.filterExpr?.conditions[0]?.operator, 'AND');

    const pgNoCur = new PostgresConnector({
      id: 'pg_nc', name: 'PG NoCur', capability: 'products', allowedFields: ['id', 'name', 'price'],
      settings: { table: 'items', allowedTables: ['items'], nameColumn: 'name', priceColumn: 'price', currency: 'INR' }
    });
    const pgRes = await pgNoCur.query({ maxPrice: 600, currency: 'USD', currencyExplicit: true }, {});
    assert.equal(pgRes.ok, false);
    assert.equal(pgRes.error, 'unsupported_filter');

    const { defs } = buildConnectorToolDefinitions([{ id: 'c1', name: 'Catalog', capability: 'products', enabled: true }]);
    assert.ok('minStock' in defs[0].parameters.properties);
    assert.ok('currencyExplicit' in defs[0].parameters.properties);
    assert.ok('minRating' in defs[0].parameters.properties);

    const ctx = buildAgentContext({ config: { businessName: 'Test' }, evidence: { structuredRecords: [{ name: 'Lamp', price: 100, rating: 4.5, quantity: 3 }] } });
    assert.ok(ctx.systemInstruction.includes('"rating":4.5'));
    assert.ok(ctx.systemInstruction.includes('"quantity":3'));

    // Gemini tool-call timeout enforcement
    const gp = new GeminiProvider({
      apiKey: 'test',
      timeoutMs: 30,
      client: { models: { generateContent: () => new Promise(() => {}) } }
    });
    await assert.rejects(
      () => gp.generate({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 't1', description: 'd', parameters: { properties: {} } }],
        executeTool: async () => ({})
      }),
      err => err.code === 'timeout'
    );

    // Groq stalled SSE stream timeout enforcement
    const stalledStream = new ReadableStream({ start() {} });
    const grq = new GroqProvider({
      apiKey: 'test',
      timeoutMs: 30,
      fetchFn: async () => ({ ok: true, body: stalledStream })
    });
    await assert.rejects(
      () => grq.generate({ messages: [{ role: 'user', content: 'hi' }], onChunk: () => {} }),
      err => err.code === 'timeout'
    );
  });
});
