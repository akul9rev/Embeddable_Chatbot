'use strict';

/**
 * Permanent regression suite for v13 release blockers (from commit 1aae5c5 reinspection):
 *   1. Purchase parsing completeness ("plus", multi-sentence "Also include", unrecognized connectors)
 *   2. Inventory correctness ("Can I buy 2 Desk Fans and 1 Table Fan plus 2 Ceiling Fans?")
 *   3. Consistent source freshness propagation across multi-item, single-item, compare,
 *      attribute check, remaining-stock follow-up, and catalog listings during outage
 *   4. Unverified pack units ("2 packs of Orbit Lamps") & requested currency disclosure
 *   5. Postgres nullable ranking pagination (NULLS LAST across all pages + full traversal simulation)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { JsonConnector } = require('../backend/connectors/json-connector');
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');

describe('v13 #1 & #2: Purchase parsing completeness & inventory correctness (Fan Store)', () => {
  const fanStore = new JsonConnector({
    id: 'fan_store',
    name: 'Fan Store',
    capability: 'products',
    settings: {
      records: [
        { sku: 'F-01', name: 'Desk Fan', category: 'fans', price: 799, stock: 5, currency: 'INR' },
        { sku: 'F-02', name: 'Table Fan', category: 'fans', price: 249, stock: 2, currency: 'INR' },
        { sku: 'F-03', name: 'Ceiling Fan', category: 'fans', price: 1200, stock: 1, currency: 'INR' }
      ]
    }
  });

  it('produces identical ₹3,047 complete total across comma, "plus", multi-sentence, and connector phrasings', async () => {
    const phrasings = [
      'How much for 2 Desk Fans, 1 Table Fan and 1 Ceiling Fan?',
      'How much for 2 Desk Fans and 1 Table Fan plus 1 Ceiling Fan?',
      'How much for 2 Desk Fans and 1 Table Fan. Also include 1 Ceiling Fan.',
      'How much for 2 Desk Fans along with 1 Table Fan as well as 1 Ceiling Fan?'
    ];
    for (const q of phrasings) {
      const res = await routeWithDeterministicAgent(q, [fanStore], {});
      assert.equal(res.intent, 'purchase_availability', `Wrong intent for: ${q}`);
      assert.ok(res.answer.includes('2 × Desk Fan'), `Missing Desk Fan in: ${q}\n${res.answer}`);
      assert.ok(res.answer.includes('1 × Table Fan'), `Missing Table Fan in: ${q}\n${res.answer}`);
      assert.ok(res.answer.includes('1 × Ceiling Fan'), `Missing Ceiling Fan in: ${q}\n${res.answer}`);
      assert.ok(res.answer.includes('₹3,047'), `Expected ₹3,047 for: ${q}\n${res.answer}`);
    }
  });

  it('never drops products or emits a complete total when an unrecognized connector bundles two quantities', async () => {
    const res = await routeWithDeterministicAgent(
      'How much for 2 Desk Fans and 1 Table Fan alongside 1 Ceiling Fan?',
      [fanStore],
      {}
    );
    assert.ok(res.handled);
    assert.ok(!/Estimated total for the complete order/i.test(res.answer), `Must not emit complete total:\n${res.answer}`);
    assert.ok(/cannot calculate a complete order total|clarify/i.test(res.answer), `Must ask for clarification:\n${res.answer}`);
  });

  it('ignores unrelated trailing question sentences cleanly', async () => {
    const res = await routeWithDeterministicAgent(
      'How much for 2 Desk Fans and 1 Table Fan? Do you deliver tomorrow?',
      [fanStore],
      {}
    );
    assert.ok(res.answer.includes('₹1,847'), `Expected ₹1,847:\n${res.answer}`);
  });

  it('never drops Table Fan, never rewrites 2 Ceiling Fans to 1, and refuses unavailable order', async () => {
    const res = await routeWithDeterministicAgent(
      'Can I buy 2 Desk Fans and 1 Table Fan plus 2 Ceiling Fans?',
      [fanStore],
      {}
    );
    assert.ok(res.answer.includes('2 × Desk Fan'), `Missing 2 × Desk Fan:\n${res.answer}`);
    assert.ok(res.answer.includes('1 × Table Fan'), `Missing 1 × Table Fan:\n${res.answer}`);
    assert.ok(res.answer.includes('2 × Ceiling Fan'), `Must keep 2 × Ceiling Fan:\n${res.answer}`);
    assert.ok(/only \*\*1\*\* left/i.test(res.answer), `Must report stock=1:\n${res.answer}`);
    assert.ok(/cannot confirm the complete order/i.test(res.answer), `Must refuse complete order:\n${res.answer}`);
    assert.ok(!/Estimated total for the complete order/i.test(res.answer), `Must not emit complete total:\n${res.answer}`);
  });
});

describe('v13 #3: Consistent source freshness propagation during primary live outage', () => {
  const downPrimary = {
    id: 'live_primary',
    name: 'Primary Live DB',
    type: 'postgres',
    capability: 'products',
    priority: 100,
    enabled: true,
    updatedAt: '2027-01-02T00:00:00Z',
    async query() {
      return { ok: false, error: 'timeout', message: 'Primary DB unreachable' };
    }
  };
  const backup = new JsonConnector({
    id: 'backup_json',
    name: 'Backup Catalog',
    capability: 'products',
    priority: 1,
    settings: {
      records: [
        { sku: 'B-102', name: 'Orbit Lamp', category: 'lamps', price: 500, stock: 4, currency: 'INR', colors: ['black'] },
        { sku: 'A-101', name: 'Nova Lamp', category: 'lamps', price: 800, stock: 10, currency: 'INR', colors: ['white'] }
      ]
    }
  });
  const conns = [downPrimary, backup];

  it('propagates outage warning & avoids confirming live availability on multi-product purchase', async () => {
    const res = await routeWithDeterministicAgent('Can I buy 2 Orbit Lamps and 1 Nova Lamp?', conns, {});
    assert.equal(res.freshnessStatus, 'stale_backup');
    assert.ok(res.unavailableSources.length >= 1);
    assert.match(res.answer, /primary live data source is temporarily unavailable/i);
    assert.ok(!/in stock — available/i.test(res.answer), `Must not confirm live availability:\n${res.answer}`);
    assert.ok(!/Estimated total for the complete order/i.test(res.answer), `Must qualify backup total:\n${res.answer}`);
  });

  it('propagates outage warning & avoids guaranteeing inventory on single-product purchase and follow-up', async () => {
    const single = await routeWithDeterministicAgent('Can I buy 2 Orbit Lamps?', conns, {});
    assert.equal(single.freshnessStatus, 'stale_backup');
    assert.match(single.answer, /primary live data source is temporarily unavailable/i);
    assert.ok(!/^Yes, \*\*2\*\* units? of \*\*Orbit Lamp\*\* are available/i.test(single.answer), `Must not guarantee live stock:\n${single.answer}`);

    const follow = await routeWithDeterministicAgent('How many are left?', conns, { conversationState: single.nextQueryState });
    assert.equal(follow.freshnessStatus, 'stale_backup');
    assert.match(follow.answer, /primary live data source is temporarily unavailable/i);
    assert.ok(!/We currently have/i.test(follow.answer), `Follow-up must not claim live stock:\n${follow.answer}`);
  });

  it('propagates outage warning on comparisons, comparative questions, attribute checks, and listings', async () => {
    const cmp = await routeWithDeterministicAgent('Compare Orbit Lamp and Nova Lamp', conns, {});
    assert.equal(cmp.freshnessStatus, 'stale_backup');
    assert.match(cmp.answer, /primary live data source is temporarily unavailable/i);

    const compArith = await routeWithDeterministicAgent('Is Nova Lamp more expensive than Orbit Lamp?', conns, {});
    assert.equal(compArith.freshnessStatus, 'stale_backup');
    assert.match(compArith.answer, /primary live data source is temporarily unavailable/i);

    const listing = await routeWithDeterministicAgent('Show lamps', conns, {});
    assert.equal(listing.freshnessStatus, 'stale_backup');
    assert.match(listing.answer, /primary live data source is temporarily unavailable/i);

    const attr = await routeWithDeterministicAgent('Do you have Orbit Lamp in black?', conns, {});
    assert.equal(attr.freshnessStatus, 'stale_backup');
    assert.match(attr.answer, /primary live data source is temporarily unavailable/i);
  });
});

describe('v13 #4: Pack unit verification & requested currency disclosure', () => {
  const store = new JsonConnector({
    id: 'pack_store',
    name: 'Pack Store',
    capability: 'products',
    settings: {
      records: [
        { sku: 'B-102', name: 'Orbit Lamp', category: 'lamps', price: 500, stock: 10, currency: 'INR' },
        { sku: 'A-101', name: 'Nova Lamp', category: 'lamps', price: 800, stock: 10, currency: 'INR' },
        { sku: 'P-200', name: 'LED Bulb', category: 'bulbs', price: 50, stock: 20, currency: 'INR', packSize: 4 }
      ]
    }
  });

  it('does not treat 2 packs as 2 individual units when pack size is unverified', async () => {
    const single = await routeWithDeterministicAgent('Can I buy 2 packs of Orbit Lamps?', [store], {});
    assert.match(single.answer, /pack-size/i);
    assert.ok(!/Total: \*\*₹1,000\*\*/i.test(single.answer), `Must not price 2 packs as 2 units:\n${single.answer}`);

    const multi = await routeWithDeterministicAgent('Can I buy 2 packs of Orbit Lamps and 1 Nova Lamp?', [store], {});
    assert.match(multi.answer, /pack-size/i);
    assert.ok(!/Estimated total for the complete order/i.test(multi.answer), `Must not emit complete total:\n${multi.answer}`);
  });

  it('uses verified packSize when present', async () => {
    const res = await routeWithDeterministicAgent('Can I buy 2 packs of LED Bulb?', [store], {});
    assert.ok(res.answer.includes('**8** unit'), `Expected 2 × 4 = 8 units:\n${res.answer}`);
    assert.ok(res.answer.includes('₹400'), `Expected 8 × ₹50 = ₹400:\n${res.answer}`);
  });

  it('discloses when requested display currency conversion is unavailable in combined purchases', async () => {
    const res = await routeWithDeterministicAgent('How much for 2 Orbit Lamps and 1 Nova Lamp in dollars?', [store], {});
    assert.ok(res.answer.includes('₹1,800'), `Expected INR total:\n${res.answer}`);
    assert.match(res.answer, /currency conversion to USD isn't configured/i);
  });
});

describe('v13 #5: Postgres nullable ranking pagination (NULLS LAST across all pages)', () => {
  const rows = [
    { id: 10, name: 'A', rating: 4.8 },
    { id: 9, name: 'B', rating: 4.5 },
    { id: 8, name: 'C', rating: 4.5 },
    { id: 7, name: 'D', rating: null },
    { id: 6, name: 'E', rating: null },
    { id: 5, name: 'F', rating: null }
  ];

  // Minimal SQL semantics emulator verifying generated NULLS LAST tuple SQL produces zero drops & zero duplicates!
  function emulateNullsLastDesc(sql, values) {
    let filtered = rows.slice();
    if (sql.includes('(("rating", "id") < ($1, $2) OR "rating" IS NULL)')) {
      const [curVal, curId] = values;
      filtered = filtered.filter(r =>
        r.rating === null ||
        r.rating < curVal ||
        (r.rating === curVal && r.id < curId)
      );
    } else if (sql.includes('("rating" IS NULL AND "id" < $1)')) {
      const [curId] = values;
      filtered = filtered.filter(r => r.rating === null && r.id < curId);
    }
    assert.ok(sql.includes('ORDER BY "rating" DESC NULLS LAST, "id" DESC'), `Every page must use NULLS LAST: ${sql}`);
    filtered.sort((a, b) => {
      if (a.rating === null && b.rating !== null) return 1;
      if (a.rating !== null && b.rating === null) return -1;
      if (a.rating !== b.rating) return b.rating - a.rating;
      return b.id - a.id;
    });
    const limit = values[values.length - 1];
    return filtered.slice(0, limit);
  }

  const pg = new PostgresConnector({
    id: 'pg_null_page',
    name: 'PG Nullable',
    capability: 'products',
    allowedFields: ['id', 'name', 'rating'],
    settings: {
      table: 'products',
      allowedTables: ['products'],
      cursorColumn: 'id',
      nameColumn: 'name',
      ratingColumn: 'rating',
      _queryFn: async (sql, vals) => emulateNullsLastDesc(sql, vals)
    }
  });

  it('traverses ALL non-null and NULL-ranked rows cleanly with zero drops and zero duplicates', async () => {
    const visited = [];
    let cursor = undefined;
    for (let page = 0; page < 4; page += 1) {
      const res = await pg.query({ sortBy: 'rating_desc', limit: 2, afterCursor: cursor }, {});
      assert.equal(res.ok, true);
      if (!res.records.length) break;
      visited.push(...res.records.map(r => r.id));
      const last = res.records[res.records.length - 1];
      cursor = { value: last.rating, tieBreaker: last.id };
    }
    assert.deepEqual(visited, [10, 9, 8, 7, 6, 5]);
  });

  it('generates ASC NULLS LAST predicates and rejects null/missing tieBreaker cursors', () => {
    const pgPrice = new PostgresConnector({
      id: 'pg_null_asc',
      name: 'PG Asc',
      capability: 'products',
      allowedFields: ['id', 'name', 'price'],
      settings: { table: 'products', allowedTables: ['products'], cursorColumn: 'id', nameColumn: 'name', priceColumn: 'price' }
    });
    const nullAsc = pgPrice.buildReadOnlyQuery({ sortBy: 'price_asc', afterCursor: { value: null, tieBreaker: 7 }, limit: 5 }, {});
    assert.ok(nullAsc.sql.includes('("price" IS NULL AND "id" > $1)'));
    assert.ok(nullAsc.sql.includes('ORDER BY "price" ASC NULLS LAST, "id" ASC'));

    assert.throws(
      () => pg.buildReadOnlyQuery({ sortBy: 'rating_desc', afterCursor: { value: 4.5, tieBreaker: null } }, {}),
      /UNSUPPORTED_FILTER/
    );
    assert.throws(
      () => pg.buildReadOnlyQuery({ sortBy: 'rating_desc', afterCursor: { value: undefined, tieBreaker: 5 } }, {}),
      /UNSUPPORTED_FILTER/
    );
  });
});
