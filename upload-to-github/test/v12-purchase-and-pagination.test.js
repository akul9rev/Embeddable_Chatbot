'use strict';

/**
 * Permanent regression suite for all 6 final reinspection issues (v12):
 *   1. List-comma preservation vs numeric thousands separators in extractPurchaseItems()
 *   2. Aggregate repeated resolved SKUs & name aliases BEFORE checking inventory (3+3 > 4!)
 *   3. Parsing completeness: never calculate a complete order total if ANY item is unresolved
 *   4. Zero-quantity validation ("Can I buy 0 Orbit Lamps?", "How much for 0 Orbit Lamps?")
 *   5. Postgres cursor pagination for rating_desc, battery_desc, and stock_desc (plus fail-closed rejection)
 *   6. Randomized order permutations, separators (commas, Oxford comma, "and", "+"), and stock invariants
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { JsonConnector } = require('../backend/connectors/json-connector');
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');
const { extractPurchaseItems } = require('../backend/intelligence/entity-extractor');

function makePrng(seed = 3902269) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

describe('v12 #1, #2, #3, #4: Purchase list commas, SKU aggregation, completeness & zero quantity', () => {
  const store = new JsonConnector({
    id: 'v12_store',
    name: 'Lamp Store',
    capability: 'products',
    settings: {
      records: [
        { sku: 'B-102', name: 'Orbit Lamp', category: 'lamps', price: 500, stock: 4, currency: 'INR' },
        { sku: 'A-101', name: 'Nova Lamp', category: 'lamps', price: 800, stock: 10, currency: 'INR' },
        { sku: 'C-103', name: 'Pine Lamp', category: 'lamps', price: 100, stock: 12, currency: 'INR' }
      ]
    }
  });

  it('produces identical ₹1,900 total regardless of commas, Oxford comma, or "and"', async () => {
    const phrasings = [
      'How much for 2 Orbit Lamps and 1 Nova Lamp and 1 Pine Lamp?',
      'How much for 2 Orbit Lamps, 1 Nova Lamp and 1 Pine Lamp?',
      'How much for 2 Orbit Lamps, 1 Nova Lamp, and 1 Pine Lamp?',
      'How much for 2 Orbit Lamps, 1 Nova Lamp, 1 Pine Lamp?'
    ];
    for (const q of phrasings) {
      const res = await routeWithDeterministicAgent(q, [store], {});
      assert.equal(res.intent, 'purchase_availability', `Failed intent for: ${q}`);
      assert.ok(res.answer.includes('₹1,000'), `Missing Orbit subtotal for: ${q}\n${res.answer}`);
      assert.ok(res.answer.includes('₹800'), `Missing Nova subtotal for: ${q}\n${res.answer}`);
      assert.ok(res.answer.includes('₹100'), `Missing Pine subtotal for: ${q}\n${res.answer}`);
      assert.ok(res.answer.includes('₹1,900'), `Wrong total for: ${q}\n${res.answer}`);
    }
  });

  it('preserves numeric thousands separators while splitting list commas', () => {
    const parsed = extractPurchaseItems('How much for 1,000 Pine Lamps, 2 Orbit Lamps and 1 Nova Lamp?');
    assert.deepEqual(parsed.items, [
      { quantity: 1000, phrase: 'Pine Lamps' },
      { quantity: 2, phrase: 'Orbit Lamps' },
      { quantity: 1, phrase: 'Nova Lamp' }
    ]);
    assert.deepEqual(parsed.unresolved, []);
  });

  it('aggregates repeated identical products AND SKU/name aliases before checking stock (3 + 3 > 4)', async () => {
    const dupName = await routeWithDeterministicAgent('Can I buy 3 Orbit Lamps and 3 Orbit Lamps?', [store], {});
    assert.ok(dupName.answer.includes('**6 × Orbit Lamp**'));
    assert.ok(/only \*\*4\*\* left/i.test(dupName.answer));
    assert.ok(/cannot confirm the complete order/i.test(dupName.answer));
    assert.ok(!/Estimated total for the complete order/i.test(dupName.answer));

    const skuAndName = await routeWithDeterministicAgent('Can I buy 3 B-102 and 3 Orbit Lamps?', [store], {});
    assert.ok(skuAndName.answer.includes('**6 × Orbit Lamp**'));
    assert.ok(/only \*\*4\*\* left/i.test(skuAndName.answer));
    assert.ok(!/Estimated total for the complete order/i.test(skuAndName.answer));
  });

  it('handles zero-quantity single and multi-product requests explicitly', async () => {
    const singleZero = await routeWithDeterministicAgent('Can I buy 0 Orbit Lamps?', [store], {});
    assert.ok(/at least \*\*1\*\*/i.test(singleZero.answer));

    const multiZero = await routeWithDeterministicAgent('Can I buy 0 Orbit Lamps and 2 Pine Lamps?', [store], {});
    assert.ok(/at least \*\*1\*\*/i.test(multiZero.answer));
    assert.ok(!/Estimated total for the complete order/i.test(multiZero.answer));
  });

  it('never calculates a complete order total when any requested item is unresolved or missing', async () => {
    const unresolved = await routeWithDeterministicAgent('How much for 2 Orbit Lamps, mystery widget and 1 Nova Lamp?', [store], {});
    assert.ok(/mystery widget/i.test(unresolved.answer));
    assert.ok(/cannot calculate a complete order total/i.test(unresolved.answer));
    assert.ok(!/Estimated total for the complete order/i.test(unresolved.answer));

    const missing = await routeWithDeterministicAgent('How much for 2 Orbit Lamps, 1 Ghost Lamp and 1 Pine Lamp?', [store], {});
    assert.ok(/Ghost Lamp.*not found/i.test(missing.answer));
    assert.ok(!/Estimated total for the complete order/i.test(missing.answer));
  });

  it('passes randomized order permutations, separator mixes, and aggregate stock invariants', async () => {
    const rng = makePrng(20270102);
    const items = [
      { qty: 1, label: 'Orbit Lamp', sku: 'B-102', price: 500, stock: 4 },
      { qty: 2, label: 'Nova Lamp', sku: 'A-101', price: 800, stock: 10 },
      { qty: 3, label: 'Pine Lamp', sku: 'C-103', price: 100, stock: 12 }
    ];
    const expectedTotal = 1 * 500 + 2 * 800 + 3 * 100; // ₹2,400
    const seps = [', ', ' and ', ', and ', ' + '];

    for (let t = 0; t < 20; t += 1) {
      const shuffled = items.slice();
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      const query = `How much for ${shuffled.map((it, idx) => `${idx > 0 ? seps[Math.floor(rng() * seps.length)] : ''}${it.qty} ${rng() > 0.5 ? it.sku : it.label}${rng() > 0.5 && it.label ? '' : ''}`).join('')}?`;
      const normalizedQuery = query.replace(/\bLamp(?!s)/g, () => (rng() > 0.5 ? 'Lamps' : 'Lamp'));
      const res = await routeWithDeterministicAgent(normalizedQuery, [store], {});
      assert.ok(res.answer.includes(`₹${expectedTotal.toLocaleString('en-IN')}`), `Permutation ${t} failed: ${normalizedQuery}\n${res.answer}`);
    }
  });
});

describe('v12 #5: Postgres direction-aware cursor pagination for rating, battery, and stock rankings', () => {
  const pg = new PostgresConnector({
    id: 'pg_rank_cur',
    name: 'PG Ranked',
    capability: 'products',
    allowedFields: ['id', 'name', 'price', 'stock', 'rating', 'battery_hrs'],
    settings: {
      table: 'products',
      allowedTables: ['products'],
      cursorColumn: 'id',
      nameColumn: 'name',
      priceColumn: 'price',
      stockColumn: 'stock',
      ratingColumn: 'rating',
      batteryColumn: 'battery_hrs'
    }
  });

  it('generates tuple keyset predicates for rating_desc, battery_desc, and stock_desc', () => {
    for (const [sortBy, col, val] of [
      ['rating_desc', 'rating', 4.7],
      ['battery_desc', 'battery_hrs', 18],
      ['stock_desc', 'stock', 12]
    ]) {
      const built = pg.buildReadOnlyQuery({ sortBy, afterCursor: { value: val, tieBreaker: 42 }, limit: 10 }, {});
      assert.ok(built.sql.includes(`(("${col}", "id") < ($1, $2) OR "${col}" IS NULL)`), `Missing null-safe tuple predicate for ${sortBy}: ${built.sql}`);
      assert.ok(built.sql.includes(`ORDER BY "${col}" DESC NULLS LAST, "id" DESC`), `Missing deterministic NULLS LAST tie-break order for ${sortBy}: ${built.sql}`);
      assert.deepEqual(built.values, [val, 42, 10]);
    }
  });

  it('explicitly rejects scalar cursors on ranked sorts and cursors when ranking column is missing', () => {
    assert.throws(
      () => pg.buildReadOnlyQuery({ sortBy: 'rating_desc', afterCursor: 4.5 }, {}),
      /UNSUPPORTED_FILTER.*tieBreaker/
    );

    const pgNoRating = new PostgresConnector({
      id: 'pg_norate',
      name: 'PG NoRate',
      capability: 'products',
      allowedFields: ['id', 'name', 'price'],
      settings: { table: 'products', allowedTables: ['products'], cursorColumn: 'id', nameColumn: 'name', priceColumn: 'price' }
    });
    assert.throws(
      () => pgNoRating.buildReadOnlyQuery({ sortBy: 'rating_desc', afterCursor: { value: 4.5, tieBreaker: 1 } }, {}),
      /UNSUPPORTED_FILTER.*ratingColumn/
    );
  });
});
