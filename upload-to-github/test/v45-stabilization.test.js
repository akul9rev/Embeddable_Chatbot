'use strict';

/**
 * Permanent v4.5 Stabilization Regression Suite (from independent audit of commit 3950949):
 *   1. Evidence-backed response validation: availability, ordering promises, negative quantifiers,
 *      binary & superlative price comparisons — with unseen wording variations AND positive controls.
 *   2. Strict money.js numeric grouping: rejects "INR 10 20" & "10.99 20", supports "1 234.50",
 *      and verifies parity across JSON, CSV, and SQLite connectors.
 *   3. SQLite aggregation completeness: NULL/blank prices mark `incomplete: true` with separate
 *      `missingCount`, `invalidCount`, and `excludedCount`; customer-facing reply communicates incompleteness.
 *   4. Non-monetary aggregations: SUM(stock) across mixed-currency products succeeds (returns 8)
 *      with NO monetary currency metadata attached.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { validateModelResponse } = require('../backend/ai/response-validator');
const { parseMoney } = require('../backend/intelligence/money');
const { composeAggregationReply } = require('../backend/intelligence/response-composer');
const { JsonConnector, parsePriceValue } = require('../backend/connectors/json-connector');
const { CsvConnector } = require('../backend/connectors/csv-connector');
const { SqliteConnector } = require('../backend/connectors/sqlite-connector');

const LAMP_EVIDENCE = [
  { name: 'Nova Lamp', price: 799, currency: 'INR', stock: 0 },
  { name: 'Orbit Lamp', price: 499, currency: 'INR', stock: 5 }
];

describe('v4.5 Stabilization #1 — Evidence-Backed Comparison & Availability Validation', () => {
  it('blocks every reproduced false statement and unseen wording variations', () => {
    const falseClaims = [
      // Exact reproduced findings
      'We have both lamps on hand.',
      'Neither lamp is in stock.',
      'Nova Lamp is cheaper than Orbit Lamp.',
      'Nova Lamp can be ordered today.',
      // Unseen availability & ordering wording variations
      'Both Nova Lamp and Orbit Lamp are on hand.',
      'Neither Nova Lamp nor Orbit Lamp is available.',
      'None of the lamps are available for purchase.',
      'Nova Lamp is available to order right now.',
      'You can buy Nova Lamp today.',
      'Nova Lamp is ready to ship.',
      'Nova Lamp ships today.',
      'Neither lamp can be ordered today.',
      'Orbit Lamp is sold out.',
      'Orbit Lamp is not on hand.',
      'Orbit Lamp cannot be ordered today.',
      // Unseen binary & superlative price comparisons
      'Nova Lamp costs less than Orbit Lamp.',
      'Nova Lamp is more affordable than Orbit Lamp.',
      'Nova Lamp is priced lower than Orbit Lamp.',
      'Orbit Lamp is more expensive than Nova Lamp.',
      'Orbit Lamp is pricier than Nova Lamp.',
      'Nova Lamp is the same price as Orbit Lamp.',
      'Nova Lamp is the cheapest option.',
      'Orbit Lamp is the most expensive lamp.'
    ];
    for (const claim of falseClaims) {
      const res = validateModelResponse(claim, { evidenceRecords: LAMP_EVIDENCE, defaultCurrency: 'INR' });
      assert.equal(res.ok, false, `Validator MUST reject false claim: "${claim}"`);
    }
  });

  it('preserves valid responses (positive controls) to prevent over-rejection', () => {
    const validClaims = [
      'Orbit Lamp is ₹499 and currently in stock (5 left).',
      'Nova Lamp is ₹799 and currently out of stock.',
      'We have Orbit Lamp on hand, while Nova Lamp is out of stock.',
      'Nova Lamp cannot be ordered today because it is out of stock.',
      'Orbit Lamp can be ordered today.',
      'Orbit Lamp is cheaper than Nova Lamp.',
      'Nova Lamp is not cheaper than Orbit Lamp.',
      'Nova Lamp is more expensive than Orbit Lamp.',
      'Orbit Lamp is less expensive than Nova Lamp.',
      'Orbit Lamp is the cheapest option.',
      'Nova Lamp is the most expensive lamp.',
      'Orbit Lamp is ₹499 (5 left) and Nova Lamp is ₹799 (out of stock).',
      'I cannot confirm whether Nova Lamp will be restocked; please contact us to order.'
    ];
    for (const claim of validClaims) {
      const res = validateModelResponse(claim, { evidenceRecords: LAMP_EVIDENCE, defaultCurrency: 'INR' });
      assert.equal(res.ok, true, `Validator MUST accept valid claim: "${claim}" (rejected: ${res.reason})`);
    }

    // Positive control when BOTH genuinely match set quantifier
    const bothInStock = [
      { name: 'Nova Lamp', price: 799, currency: 'INR', stock: 3 },
      { name: 'Orbit Lamp', price: 499, currency: 'INR', stock: 5 }
    ];
    assert.equal(
      validateModelResponse('We have both lamps on hand.', { evidenceRecords: bothInStock, defaultCurrency: 'INR' }).ok,
      true
    );

    const bothOutOfStock = [
      { name: 'Nova Lamp', price: 799, currency: 'INR', stock: 0 },
      { name: 'Orbit Lamp', price: 499, currency: 'INR', stock: 0 }
    ];
    assert.equal(
      validateModelResponse('Neither lamp is in stock.', { evidenceRecords: bothOutOfStock, defaultCurrency: 'INR' }).ok,
      true
    );
  });

  it('rejects cross-currency price comparisons deterministically', () => {
    const mixed = [
      { name: 'Nova Lamp', price: 799, currency: 'INR', stock: 2 },
      { name: 'Orbit Lamp', price: 19, currency: 'USD', stock: 5 }
    ];
    assert.equal(validateModelResponse('Orbit Lamp is cheaper than Nova Lamp.', { evidenceRecords: mixed }).ok, false);
    assert.equal(validateModelResponse('Nova Lamp is the most expensive lamp.', { evidenceRecords: mixed }).ok, false);
  });
});

describe('v4.5 Stabilization #2 — Strict Money Grouping Across JSON, CSV & SQLite', () => {
  it('rejects malformed space-separated numbers and accepts legitimate grouped amounts', async () => {
    const bad = ['INR 10 20', '10.99 20', '1 23', '10 20 30', '1 2 345', '1,234 567', 'USD 5 50', '1.5 2'];
    for (const raw of bad) {
      const m = parseMoney(raw);
      assert.equal(m.ok, false, `parseMoney MUST reject "${raw}", got ${JSON.stringify(m)}`);
      assert.equal(m.reason, 'ambiguous_format', `Expected ambiguous_format for "${raw}", got ${m.reason}`);
      assert.equal(parsePriceValue(raw), null, `JSON parsePriceValue MUST reject "${raw}"`);
    }

    const good = [
      ['1 234.50', 1234.5, 'INR'],
      ['INR 1 234.50', 1234.5, 'INR'],
      ['1 234', 1234, 'INR'],
      ['USD 12 345.99', 12345.99, 'USD'],
      ['1\u00A0234.50', 1234.5, 'INR'],
      ['1\u202F234 567.00', 1234567, 'INR'],
      ['12,34,567', 1234567, 'INR']
    ];
    for (const [raw, amt, cur] of good) {
      const m = parseMoney(raw);
      assert.equal(m.ok, true, `parseMoney MUST accept "${raw}", got ${JSON.stringify(m)}`);
      assert.equal(m.amount, amt);
      assert.equal(m.currency, cur);
      assert.equal(parsePriceValue(raw), amt);
    }

    // Verify CSV & SQLite parity on malformed vs valid space-grouped prices
    const csvConn = new CsvConnector({
      id: 'csv_grp', configId: 't', capability: 'products',
      allowedFields: ['sku', 'name', 'price'],
      settings: {
        csvText: 'sku,name,price\n1,BadA,"INR 10 20"\n2,BadB,"10.99 20"\n3,Good,"INR 1 234.50"'
      }
    });
    const csvRes = await csvConn.search({ maxPrice: 2000 });
    assert.equal(csvRes.totalMatched, 1);
    assert.equal(csvRes.records[0].name, 'Good');

    const jsonConn = new JsonConnector({
      id: 'json_grp', configId: 't', capability: 'products',
      allowedFields: ['sku', 'name', 'price'],
      settings: {
        records: [
          { sku: '1', name: 'BadA', price: 'INR 10 20' },
          { sku: '2', name: 'BadB', price: '10.99 20' },
          { sku: '3', name: 'Good', price: 'INR 1 234.50' }
        ]
      }
    });
    const jsonRes = await jsonConn.search({ maxPrice: 2000 });
    assert.equal(jsonRes.totalMatched, 1);
    assert.equal(jsonRes.records[0].name, 'Good');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v45-grp-'));
    const dbFile = path.join(tmpDir, 'grp.sqlite');
    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT);
      INSERT INTO items VALUES ('1', 'BadA', 'INR 10 20'), ('2', 'BadB', '10.99 20'), ('3', 'Good', 'INR 1 234.50');
    `);
    seed.close();
    const sqConn = new SqliteConnector({
      id: 'sq_grp', configId: 't', capability: 'products',
      allowedFields: ['sku', 'name', 'price'],
      settings: { _absolutePathInTest: dbFile, allowedTables: ['items'], table: 'items', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price' }
    });
    try {
      const sqRes = await sqConn.search({ maxPrice: 2000 });
      assert.equal(sqRes.totalMatched, 1);
      assert.equal(sqRes.records[0].name, 'Good');
      const sqSum = await sqConn.aggregate({ op: 'sum', field: 'price' });
      assert.equal(sqSum.value, 1234.5);
      assert.equal(sqSum.incomplete, true);
      assert.equal(sqSum.invalidCount, 2);
      assert.equal(sqSum.missingCount, 0);
      assert.equal(sqSum.excludedCount, 2);
    } finally {
      await sqConn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v4.5 Stabilization #3 & #4 — SQLite Completeness & Non-Monetary Aggregations', () => {
  it('tracks missing, invalid, and excluded counts separately and communicates partial totals honestly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v45-agg-'));
    const dbFile = path.join(tmpDir, 'agg.sqlite');
    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE p_missing (sku TEXT PRIMARY KEY, name TEXT, price TEXT);
      INSERT INTO p_missing VALUES ('1', 'A', 'INR 799'), ('2', 'B', NULL);
      CREATE TABLE p_blank (sku TEXT PRIMARY KEY, name TEXT, price TEXT);
      INSERT INTO p_blank VALUES ('1', 'A', 'INR 799'), ('2', 'B', '   ');
      CREATE TABLE p_both (sku TEXT PRIMARY KEY, name TEXT, price TEXT);
      INSERT INTO p_both VALUES ('1', 'A', 'INR 799'), ('2', 'B', NULL), ('3', 'C', 'INR 10 20');
    `);
    seed.close();

    const makeConn = tbl => new SqliteConnector({
      id: tbl, configId: 't', capability: 'products',
      allowedFields: ['sku', 'name', 'price'],
      settings: { _absolutePathInTest: dbFile, allowedTables: [tbl], table: tbl, idColumn: 'sku', nameColumn: 'name', priceColumn: 'price' }
    });
    const cMiss = makeConn('p_missing');
    const cBlank = makeConn('p_blank');
    const cBoth = makeConn('p_both');
    try {
      const rMiss = await cMiss.aggregate({ op: 'sum', field: 'price' });
      assert.equal(rMiss.value, 799);
      assert.equal(rMiss.incomplete, true);
      assert.equal(rMiss.missingCount, 1);
      assert.equal(rMiss.invalidCount, 0);
      assert.equal(rMiss.excludedCount, 1);
      assert.match(composeAggregationReply(rMiss), /incomplete/i);
      assert.match(composeAggregationReply(rMiss), /1 missing/i);
      assert.match(composeAggregationReply(rMiss), /not a complete total/i);

      const rBlank = await cBlank.aggregate({ op: 'sum', field: 'price' });
      assert.equal(rBlank.value, 799);
      assert.equal(rBlank.incomplete, true);
      assert.equal(rBlank.missingCount, 1);
      assert.equal(rBlank.invalidCount, 0);

      const rBoth = await cBoth.aggregate({ op: 'sum', field: 'price' });
      assert.equal(rBoth.value, 799);
      assert.equal(rBoth.incomplete, true);
      assert.equal(rBoth.missingCount, 1);
      assert.equal(rBoth.invalidCount, 1);
      assert.equal(rBoth.excludedCount, 2);
      const reply = composeAggregationReply(rBoth);
      assert.match(reply, /1 missing/i);
      assert.match(reply, /1 invalid/i);
    } finally {
      await cMiss.close();
      await cBlank.close();
      await cBoth.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('SUM(stock) succeeds across mixed-currency products with NO monetary currency metadata', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v45-inv-'));
    const dbFile = path.join(tmpDir, 'inv.sqlite');
    const seed = new DatabaseSync(dbFile);
    seed.exec(`
      CREATE TABLE items (sku TEXT PRIMARY KEY, name TEXT, price TEXT, currency TEXT, stock INTEGER);
      INSERT INTO items VALUES ('1', 'Desk Lamp', '799', 'INR', 3), ('2', 'Wall Lamp', '19', 'USD', 5);
    `);
    seed.close();

    const conn = new SqliteConnector({
      id: 'inv', configId: 't', capability: 'products',
      allowedFields: ['sku', 'name', 'price', 'currency', 'stock'],
      settings: { _absolutePathInTest: dbFile, allowedTables: ['items'], table: 'items', idColumn: 'sku', nameColumn: 'name', priceColumn: 'price', currencyColumn: 'currency', stockColumn: 'stock' }
    });
    try {
      // Non-monetary SUM(stock) MUST succeed across mixed currencies!
      const stockSum = await conn.aggregate({ op: 'sum', field: 'stock' });
      assert.equal(stockSum.ok, true);
      assert.equal(stockSum.value, 8);
      assert.equal(stockSum.incomplete, false);
      assert.equal(stockSum.missingCount, 0);
      assert.equal(stockSum.invalidCount, 0);
      assert.equal(stockSum.excludedCount, 0);
      assert.equal('currency' in stockSum, false, 'Non-monetary aggregation MUST NOT attach currency metadata');

      const reply = composeAggregationReply(stockSum, { unit: 'units' });
      assert.match(reply, /8 units/);
      assert.doesNotMatch(reply, /₹|\$|INR|USD/);

      // Monetary SUM(price) MUST STILL reject mixed currencies!
      await assert.rejects(() => conn.aggregate({ op: 'sum', field: 'price' }), /MIXED_CURRENCY_AGGREGATION/);
    } finally {
      await conn.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('sibling fixes: string stock validation, non-monetary *_rate fields, negative CAD/AED blocking, space-grouped prose, and spreadsheet currency preservation', async () => {
    const { buildEvidenceRecords } = require('../backend/ai/evidence-builder');
    const { analyzeSpreadsheetCsv } = require('../backend/understanding/business-discovery');

    // 1. String stock ("0", "5") MUST still trigger availability validation!
    const strStockEv = [{ name: 'Nova Lamp', price: 'INR 799', stock: '0' }, { name: 'Orbit Lamp', price: 'INR 499', stock: '5' }];
    assert.equal(validateModelResponse('Nova Lamp can be ordered today.', { evidenceRecords: strStockEv }).ok, false);
    assert.equal(validateModelResponse('Orbit Lamp is sold out.', { evidenceRecords: strStockEv }).ok, false);
    assert.equal(validateModelResponse('Nova Lamp is cheaper than Orbit Lamp.', { evidenceRecords: strStockEv }).ok, false);
    assert.equal(validateModelResponse('Nova Lamp costs INR 1 234.50.', { evidenceRecords: [{ name: 'Nova Lamp', price: 'INR 1 234.50', stock: '2' }] }).ok, true);

    // 2. Negative prices in CAD/AUD/AED/A$/C$/JPY MUST be blocked!
    for (const neg of ['CAD -50', 'AED -100', 'AUD -10', 'A$-10', 'C$-20', 'JPY -500']) {
      assert.equal(validateModelResponse(`Item costs ${neg}.`, { evidenceRecords: LAMP_EVIDENCE }).ok, false, `Must block "${neg}"`);
    }

    // 3. evidence-builder parses formatted prices & string stock cleanly
    const built = buildEvidenceRecords([{ sku: '1', name: 'Desk Lamp', price: 'USD 1 234.50', stock: '0' }]);
    assert.equal(built[0].price, 1234.5);
    assert.equal(built[0].currency, 'USD');
    assert.equal(built[0].stock, 0);
    assert.equal(built[0].available, false);

    // 4. business-discovery parses valid grouped/currency cells via money.js and rejects malformed "CAD 10 20"
    const analyzed = analyzeSpreadsheetCsv('sku,name,price,stock\n1,Lamp A,"CAD 1 234.50",5\n2,Lamp B,"CAD 10 20",3\n3,Lamp C,"1,499",2');
    assert.equal(analyzed.currency, 'CAD');
    assert.equal(analyzed.previewRows[0].price, 1234.5);
    assert.equal(analyzed.previewRows[1].price, 'CAD 10 20');
    assert.equal(analyzed.previewRows[2].price, 1499);

    // 5. SqliteConnector.isMonetaryField excludes tax_rate/exchange_rate/frame_rate/rating/discount_pct
    const sqConn = new SqliteConnector({
      id: 'mchk', configId: 't', capability: 'products',
      allowedFields: ['sku', 'price', 'stock', 'tax_rate', 'rating', 'discount_pct'],
      settings: { _absolutePathInTest: 'x.sqlite', allowedTables: ['t'], table: 't', priceColumn: 'price', stockColumn: 'stock' }
    });
    assert.equal(sqConn.isMonetaryField('price'), true);
    assert.equal(sqConn.isMonetaryField('stock'), false);
    assert.equal(sqConn.isMonetaryField('tax_rate'), false);
    assert.equal(sqConn.isMonetaryField('exchange_rate'), false);
    assert.equal(sqConn.isMonetaryField('frame_rate'), false);
    assert.equal(sqConn.isMonetaryField('rating'), false);
    assert.equal(sqConn.isMonetaryField('discount_pct'), false);
  });
});
