'use strict';

/**
 * v11 Connector Parity & Reinspection Fixes Suite:
 *   1. Unknown stock (missing / null / boolean-only) NEVER confirms requested quantity as available
 *   2. PostgresConnector supports ratingColumn, batteryColumn, minRating pushdown, and DB-side ranking
 *   3. Non-global ranking is qualified honestly when DB lacks the ranking column
 *   4. "fewer than 5 units left" excludes stock === 5
 *   5. Written number words ("two", "half a dozen", "a dozen", "a pair") compute exact subtotals
 *   6. Multi-product purchase requests ("Can I buy 4 Orbit Lamps and 2 Nova Lamps?") resolve independently
 *   7. Conversational refinements ("Actually make it under 1000", "Only the ones above 900") never search for "make"/"ones"
 *   8. Failed batched lookup marks affected records as UNVERIFIED (excluded from verifiedCount / guaranteed minimum)
 *   9. Mixed-currency superlatives compute winners across ALL records (no 50-row cap)
 *  10. RestApiConnector cancels oversized streamed responses BEFORE buffering into memory
 *  11. PostgresConnector strict fail-closed logical expression compiler rejects unsupported branches
 *  12. Cross-connector parity: JSON === CSV === mocked Postgres === mocked REST API
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { JsonConnector } = require('../backend/connectors/json-connector');
const { CsvConnector } = require('../backend/connectors/csv-connector');
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { RestApiConnector } = require('../backend/connectors/rest-api-connector');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');

describe('v11 Findings #1, #4, #5, #6, #7: Quantity, unknown stock, written words, multi-buy & refinements', () => {
  const lamps = new JsonConnector({
    id: 'v11_lamps',
    name: 'Lamps',
    capability: 'products',
    settings: {
      records: [
        { sku: 'A-101', name: 'Nova Lamp', category: 'lamps', price: 899, stock: 0, rating: 4.1, currency: 'INR' },
        { sku: 'B-102', name: 'Orbit Lamp', category: 'lamps', price: 599, stock: 4, rating: 4.7, currency: 'INR' },
        { sku: 'C-103', name: 'Orbit Lamp Pro', category: 'lamps', price: 999, stock: 5, rating: 4.9, currency: 'INR' },
        { sku: 'H-201', name: 'Wireless Headphones', category: 'audio', price: 1999, available: true, currency: 'INR' }
      ]
    }
  });

  it('never confirms availability when numeric stock is unknown (missing / boolean-only)', async () => {
    const res = await routeWithDeterministicAgent('Can I buy 10 Wireless Headphones?', [lamps], {});
    assert.ok(res.answer.includes('19,990'));
    assert.ok(/cannot currently confirm/i.test(res.answer));
    assert.ok(!/^Yes,/i.test(res.answer));
  });

  it('filters "fewer than 5 units left" strictly (< 5)', async () => {
    const res = await routeWithDeterministicAgent('Show lamps with fewer than 5 units left', [lamps], {});
    assert.deepEqual(res.records.map(r => r.name).sort(), ['Nova Lamp', 'Orbit Lamp']);
    assert.ok(!res.records.some(r => r.name === 'Orbit Lamp Pro'));
  });

  it('computes subtotals for written numbers, half a dozen, a dozen, and a pair', async () => {
    const two = await routeWithDeterministicAgent('How much for two Orbit Lamps?', [lamps], {});
    assert.ok(two.answer.includes('₹1,198'));

    const pair = await routeWithDeterministicAgent('How much for a pair of Orbit Lamps?', [lamps], {});
    assert.ok(pair.answer.includes('₹1,198'));

    const halfDozen = await routeWithDeterministicAgent('Can I buy half a dozen Orbit Lamps?', [lamps], {});
    assert.ok(/only have \*\*4\*\*/i.test(halfDozen.answer));
  });

  it('resolves multi-product purchase requests independently', async () => {
    const res = await routeWithDeterministicAgent('Can I buy 4 Orbit Lamps and 2 Nova Lamps?', [lamps], {});
    assert.equal(res.intent, 'purchase_availability');
    assert.ok(res.answer.includes('2,396'));
    assert.ok(/Nova Lamp.*out of stock/i.test(res.answer));
    assert.ok(/cannot confirm the complete order/i.test(res.answer));
  });

  it('preserves conversation context on "Actually make it under 1000" and "Only the ones above 900"', async () => {
    const ctx = {};
    const t1 = await routeWithDeterministicAgent('Show lamps under 700', [lamps], ctx);
    ctx.conversationState = t1.nextQueryState;
    assert.deepEqual(t1.records.map(r => r.name), ['Orbit Lamp']);

    const t2 = await routeWithDeterministicAgent('Actually make it under 1000', [lamps], ctx);
    ctx.conversationState = t2.nextQueryState;
    assert.ok(!/\bmake\b/i.test(t2.answer));
    assert.equal(t2.records.length, 3);

    const t3 = await routeWithDeterministicAgent('Only the ones above 900', [lamps], ctx);
    assert.ok(!/\bones\b/i.test(t3.answer));
    assert.deepEqual(t3.records.map(r => r.name), ['Orbit Lamp Pro']);
  });
});

describe('v11 Findings #2, #3, #8, #9, #10, #12: Postgres parity, reconciliation, mixed currencies & REST stream cap', () => {
  it('PostgresConnector pushes down minRating, rating_desc, battery_desc, and fails closed on invalid filterExpr', async () => {
    const pg = new PostgresConnector({
      id: 'pg_v11',
      name: 'PG v11',
      capability: 'products',
      allowedFields: ['id', 'name', 'price', 'stock', 'rating', 'battery_hrs'],
      settings: {
        table: 'products',
        allowedTables: ['products'],
        nameColumn: 'name',
        priceColumn: 'price',
        stockColumn: 'stock',
        ratingColumn: 'rating',
        batteryColumn: 'battery_hrs'
      }
    });

    const qRating = pg.buildReadOnlyQuery({ minRating: 4.5, minRatingInclusive: false, sortBy: 'rating_desc' }, {});
    assert.ok(qRating.sql.includes('"rating" > $1'));
    assert.ok(qRating.sql.includes('ORDER BY "rating" DESC NULLS LAST'));
    assert.equal(qRating.rankingIsGlobal, true);

    const qBat = pg.buildReadOnlyQuery({ sortBy: 'battery_desc' }, {});
    assert.ok(qBat.sql.includes('ORDER BY "battery_hrs" DESC NULLS LAST'));
    assert.equal(qBat.rankingIsGlobal, true);

    // Fail-closed logical expression compiler rejects partial/unsupported branches!
    const badExpr = await pg.query({
      filterExpr: {
        operator: 'AND',
        conditions: [
          { field: 'price', operator: '<', value: 500 },
          { field: 'unknown_col', operator: '=', value: 'x' }
        ]
      }
    }, {});
    assert.equal(badExpr.ok, false);
    assert.equal(badExpr.error, 'unsupported_filter');

    // Missing ranking column marks rankingIsGlobal: false
    const pgNoRank = new PostgresConnector({
      id: 'pg_nr',
      name: 'PG NoRank',
      capability: 'products',
      allowedFields: ['id', 'name', 'price'],
      settings: { table: 'products', allowedTables: ['products'], nameColumn: 'name', priceColumn: 'price', _queryFn: async () => [{ id: 1, name: 'Basic', price: 500 }] }
    });
    const nrRes = await pgNoRank.query({ sortBy: 'rating_desc' }, {});
    assert.equal(nrRes.rankingIsGlobal, false);
    const routed = await routeWithDeterministicAgent('Show the highest rated product', [pgNoRank], {});
    assert.ok(/subset|does not support global ranking/i.test(routed.answer));
  });

  it('keeps failed batched lookup records UNVERIFIED (never inflating verifiedCount)', async () => {
    const failingRemote = new PostgresConnector({
      id: 'pg_fail',
      name: 'Failing PG',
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
        _queryFn: async sql => {
          if (sql.includes('ANY($1::text[])')) throw new Error('batch timeout');
          if (sql.includes('LIMIT $1') && !sql.includes('WHERE')) {
            return [{ id: 1, sku: 'OTHER', name: 'Other', price: 100, stock: 1 }];
          }
          return [];
        }
      }
    });
    const local = new JsonConnector({
      id: 'loc_v11',
      name: 'Local',
      capability: 'products',
      priority: 1,
      settings: { records: [{ sku: 'X-1', name: 'Lamp X', category: 'lamps', price: 500, stock: 2 }] }
    });
    const res = await routeWithDeterministicAgent('How many lamps do you have?', [failingRemote, local], {});
    assert.equal(res.countIsExact, false);
    assert.equal(res.totalMatched, 0);
  });

  it('computes mixed-currency cheapest winners across ALL 300 records (no 50-row cap)', async () => {
    const rows = [
      ...Array.from({ length: 100 }, (_, i) => ({ sku: `IN-${i}`, name: `IN Lamp ${i}`, category: 'lamps', price: 1000 + i, currency: 'INR', stock: 2 })),
      ...Array.from({ length: 100 }, (_, i) => ({ sku: `US-${i}`, name: `US Lamp ${i}`, category: 'lamps', price: 100 + i, currency: 'USD', stock: 2 })),
      ...Array.from({ length: 100 }, (_, i) => ({ sku: `EU-${i}`, name: `EU Lamp ${i}`, category: 'lamps', price: 80 + i, currency: 'EUR', stock: 2 }))
    ];
    const big = new JsonConnector({ id: 'big_fx', name: 'Big FX', capability: 'products', settings: { records: rows } });
    const res = await routeWithDeterministicAgent('Which lamp is cheapest?', [big], {});
    assert.ok(res.answer.includes('INR') && res.answer.includes('USD') && res.answer.includes('EUR'));
    assert.ok(res.answer.includes('₹1,000') && res.answer.includes('$100') && res.answer.includes('€80'));
  });

  it('RestApiConnector cancels oversized streamed responses before buffering full payload', async () => {
    let cancelled = false;
    let reads = 0;
    const hugeStream = new ReadableStream({
      pull(controller) {
        reads += 1;
        controller.enqueue(new Uint8Array(128 * 1024));
      },
      cancel() { cancelled = true; }
    });
    const api = new RestApiConnector({
      id: 'rest_big',
      name: 'Huge API',
      capability: 'products',
      settings: {
        endpoint: 'https://example.org/items',
        _allowPrivateInTest: true,
        _fetchFn: async () => ({ ok: true, headers: { get: () => null }, body: hugeStream })
      }
    });
    await assert.rejects(() => api.fetchJson({}, {}), /exceeds maximum allowed size/i);
    assert.equal(cancelled, true);
    assert.ok(reads <= 4);
  });

  it('achieves parity across JSON, CSV, mocked Postgres, and mocked REST API on rating filter', async () => {
    const records = [
      { sku: 'P1', name: 'Nova Lamp', category: 'lamps', price: 400, stock: 3, rating: 4.2, currency: 'INR' },
      { sku: 'P2', name: 'Orbit Lamp', category: 'lamps', price: 500, stock: 4, rating: 4.8, currency: 'INR' }
    ];
    const jsonC = new JsonConnector({ id: 'j', name: 'J', capability: 'products', settings: { records } });
    const csvC = new CsvConnector({
      id: 'c', name: 'C', capability: 'products',
      settings: { csvText: 'sku,name,category,price,stock,rating,currency\nP1,Nova Lamp,lamps,400,3,4.2,INR\nP2,Orbit Lamp,lamps,500,4,4.8,INR' }
    });
    const pgC = new PostgresConnector({
      id: 'p', name: 'P', capability: 'products',
      allowedFields: ['sku', 'name', 'category', 'price', 'stock', 'rating', 'currency'],
      settings: {
        table: 'items', allowedTables: ['items'], skuColumn: 'sku', nameColumn: 'name', categoryColumn: 'category',
        priceColumn: 'price', stockColumn: 'stock', ratingColumn: 'rating',
        _queryFn: async (sql, vals) => {
          // Verify actual generated SQL and bound parameter value instead of ignoring them!
          const ratingMatch = sql.match(/"rating"\s*(>=|>)\s*\$(\d+)/);
          if (!ratingMatch) throw new Error(`Expected SQL rating predicate, got: ${sql}`);
          const threshold = Number(vals[Number(ratingMatch[2]) - 1]);
          if (!Number.isFinite(threshold)) throw new Error(`Expected numeric rating param, got: ${JSON.stringify(vals)}`);
          const op = ratingMatch[1];
          let out = records.filter(r => op === '>' ? r.rating > threshold : r.rating >= threshold);
          const catMatch = sql.match(/"category"\s+ILIKE\s+\$(\d+)/);
          if (catMatch) {
            const pat = String(vals[Number(catMatch[1]) - 1]).replace(/%/g, '').toLowerCase();
            out = out.filter(r => String(r.category || '').toLowerCase().includes(pat));
          }
          return out;
        }
      }
    });
    const restC = new RestApiConnector({
      id: 'r', name: 'R', capability: 'products',
      settings: {
        endpoint: 'https://example.org/items',
        _allowPrivateInTest: true,
        _fetchFn: async () => ({ ok: true, headers: { get: () => null }, text: async () => JSON.stringify(records) })
      }
    });

    for (const conn of [jsonC, csvC, pgC, restC]) {
      const res = await routeWithDeterministicAgent('Show lamps rated above 4.5 stars', [conn], {});
      assert.deepEqual(res.records.map(r => r.sku), ['P2'], `Parity mismatch on ${conn.type}`);
    }
  });
});
