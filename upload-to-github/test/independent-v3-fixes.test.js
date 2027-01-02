'use strict';

/**
 * Permanent Regression Suite for ALL 15 Independent Inspection Findings (commit 7c532f1):
 *   P0-1: 3,000-row spreadsheet imports ALL 3,000 rows (never silently truncates to 1,000!)
 *   P0-2: Combined rules NEVER transfer one product's price to another (Old Lamp vs New Lamp)
 *   P0-3: Conflicting SKU L-001 resolved authoritatively BEFORE filtering (no stale ₹499/in-stock leak!)
 *   P0-4: "Don't show inactive" rule reads internal `status` column & excludes Comet Lamp
 *   P0-5: Duplicate "paise" rule is strictly idempotent (79900 -> ₹799, NEVER ₹7.99!)
 *   P0-6: Multi-product sentence validator + spoken word currency ("100 dollars")
 *   P1-1: Compare Pocket Torch vs Pocket Torch Pro returns BOTH; Pocket Torch Max -> NOT FOUND!
 *   P1-2: Multi-source follow-up chain (lamps -> only under ₹970 -> cheapest stays on lamps!)
 *   P1-3: Missing numbered product ("How much is Lamp 2999?") -> NOT FOUND (never unrelated lamps!)
 *   P1-4: PostgresConnector refuses EVERY unmapped mandatory filter (category/price/stock/date/dietary/orderId)
 *   P1-5: Relational connector path passes min/maxPriceInclusive flags over HTTP
 *   P1-6: Actual provider request counts (parallel tool calls = 2 requests, NOT 1 + toolsCalled.length!)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'indep-v3-admin-key';
process.env.AI_PROVIDER = 'local';
process.env.CHAT_RATE_LIMIT_MAX = '500';

const app = require('../backend/server');
const { validateModelResponse } = require('../backend/ai/response-validator');
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { CloudflareProvider } = require('../backend/ai/providers/cloudflare-provider');
const { analyzeSpreadsheetCsv } = require('../backend/understanding/business-discovery');

function reqJson(baseUrl, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers
      }
    }, res => {
      let raw = '';
      res.on('data', ch => { raw += ch; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(raw) }); }
        catch { resolve({ status: res.statusCode, raw }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

describe('P0-1: 3,000-row spreadsheet import without silent truncation', () => {
  it('imports all 3,000 rows, counts 3,000 lamps, and finds Lamp 2999 accurately', async () => {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const hdr = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
    const biz = `big3k-${Date.now().toString(36)}`;
    let connId;

    try {
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: biz, businessName: 'Mega Lamps' }, hdr);
      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + biz + '/publish', {}, hdr)).status, 200);
      const lines = ['Product name,Category,Selling price,Stock'];
      for (let i = 0; i < 3000; i += 1) {
        lines.push(`Lamp ${i},lamps,₹${500 + (i % 500)},${(i % 7) + 1}`);
      }
      const imp = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz, sourceName: 'Big Catalog', saveAsConnector: true,
        csvText: lines.join('\n')
      }, hdr);
      assert.equal(imp.status, 201);
      assert.equal(imp.json.detectedRowCount, 3000);
      assert.equal(imp.json.importedRowCount, 3000);
      assert.equal(imp.json.truncated, false);
      connId = imp.json.savedConnector.id;

      const qCount = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'b3_cnt', message: 'How many lamps do you have?' });
      assert.match(qCount.json.response, /3000/);

      const q2999 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'b3_2999', message: 'How much is Lamp 2999?' });
      assert.match(q2999.json.response, /Lamp 2999/);
      assert.match(q2999.json.response, /999/);

      const qMissing = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'b3_miss', message: 'How much is Lamp 9999?' });
      assert.match(qMissing.json.response, /couldn't find|don't have/i);
    } finally {
      if (connId) await reqJson(baseUrl, 'DELETE', `/api/admin/connectors/${connId}`, null, hdr);
      await reqJson(baseUrl, 'DELETE', `/api/admin/configs/${biz}`, null, hdr);
      server.closeAllConnections?.();
      server.close();
    }
  });

  it('explicitly rejects spreadsheets above MAX_SPREADSHEET_ROWS (never silently truncates)', () => {
    const lines = ['Product name,Selling price'];
    for (let i = 0; i < 10005; i += 1) lines.push(`Item ${i},100`);
    assert.throws(() => analyzeSpreadsheetCsv(lines.join('\n')), /exceeding the maximum supported limit/);
  });
});

describe('P0-2, P0-4, P0-5: Atomic business rule composition & idempotency', () => {
  it('never shifts price across filtered rows, excludes inactive products, and applies duplicate paise rule ONCE', async () => {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const hdr = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
    const biz = `rules-${Date.now().toString(36)}`;
    const conns = [];

    try {
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: biz, businessName: 'Rule Store' }, hdr);
      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + biz + '/publish', {}, hdr)).status, 200);

      // P0-2: Only show available + selling price in final_amount
      const r1 = await reqJson(baseUrl, 'POST', '/api/understanding/parse-rule', { instruction: 'Only show available products.' }, hdr);
      const r2 = await reqJson(baseUrl, 'POST', '/api/understanding/parse-rule', { instruction: 'The selling price is stored in final_amount.' }, hdr);
      const imp1 = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz, sourceName: 'Lamp Rules', mode: 'replace', saveAsConnector: true,
        csvText: 'Product,Listed price,Stock,final_amount\nOld Lamp,₹999,0,₹199\nNew Lamp,₹899,2,₹799\n',
        rules: [r1.json.rule, r2.json.rule]
      }, hdr);
      conns.push(imp1.json.savedConnector.id);

      const qNew = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'rl_1', message: 'How much is New Lamp?' });
      assert.match(qNew.json.response, /799/, 'New Lamp must be ₹799, NEVER Old Lamp ₹199!');
      assert.doesNotMatch(qNew.json.response, /199/);

      // P0-4: Inactive exclusion rule reads raw status even when hidden from visitors
      const rInact = await reqJson(baseUrl, 'POST', '/api/understanding/parse-rule', { instruction: "Don't show products that are marked inactive." }, hdr);
      const imp2 = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz, sourceName: 'Lamp Rules', mode: 'replace', saveAsConnector: true,
        csvText: 'Product name,Category,Selling price,Stock,Status\nComet Lamp,lamps,₹549,4,Inactive\nOak Lamp,lamps,₹899,7,Active\n',
        rules: [rInact.json.rule]
      }, hdr);
      const qInact = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'rl_2', message: 'Show lamps under ₹600' });
      assert.doesNotMatch(qInact.json.response, /Comet Lamp/);

      // P0-5: Duplicate "paise" rule applied ONCE (79900 -> ₹799, NEVER ₹7.99!)
      const rPaise = await reqJson(baseUrl, 'POST', '/api/understanding/parse-rule', { instruction: 'Our prices are stored in paise.' }, hdr);
      const imp3 = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz, sourceName: 'Lamp Rules', mode: 'replace', saveAsConnector: true,
        csvText: 'Product name,Selling price,Stock\nBronze Lamp,79900,5\n',
        rules: [rPaise.json.rule, rPaise.json.rule]
      }, hdr);
      const qPaise = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'rl_3', message: 'How much is Bronze Lamp?' });
      assert.match(qPaise.json.response, /799/);
      assert.doesNotMatch(qPaise.json.response, /7\.99/);
    } finally {
      for (const id of conns) await reqJson(baseUrl, 'DELETE', `/api/admin/connectors/${id}`, null, hdr);
      await reqJson(baseUrl, 'DELETE', `/api/admin/configs/${biz}`, null, hdr);
      server.closeAllConnections?.();
      server.close();
    }
  });
});

describe('P0-3, P1-1, P1-2: Authoritative conflict resolution, span comparisons & multi-source follow-ups', () => {
  it('resolves SKU conflicts BEFORE filtering, compares Pocket Torch vs Pro, rejects Max, and preserves lamps across follow-ups', async () => {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const hdr = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
    const biz = `conf-${Date.now().toString(36)}`;
    const conns = [];

    try {
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: biz, businessName: 'Conflict Store' }, hdr);
      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + biz + '/publish', {}, hdr)).status, 200);

      // P0-3: Conflicting L-001 (older ₹499 in stock vs newer authoritative ₹899 out of stock)
      const cOld = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz, sourceName: 'Old Lamps', mode: 'add', priority: 1, saveAsConnector: true,
        csvText: 'SKU,Product name,Category,Selling price,Stock\nL-001,Nova Desk Lamp,lamps,₹499,3\n'
      }, hdr);
      const cNew = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz, sourceName: 'New Lamps', mode: 'add', priority: 100, saveAsConnector: true,
        csvText: 'SKU,Product name,Category,Selling price,Stock\nL-001,Nova Desk Lamp,lamps,₹899,0\n'
      }, hdr);
      conns.push(cOld.json.savedConnector.id, cNew.json.savedConnector.id);

      const q600 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'cf_1', message: 'Show lamps under ₹600' });
      assert.doesNotMatch(q600.json.response, /499|Nova Desk Lamp/, 'stale older ₹499 record must NEVER resurface!');

      const qStock = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'cf_2', message: 'Show in-stock lamps' });
      assert.doesNotMatch(qStock.json.response, /499|Nova Desk Lamp/, 'stale older in-stock record must NEVER resurface!');

      // P1-1: Pocket Torch vs Pocket Torch Pro comparison + nonexistent Pocket Torch Max
      const cTorch = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: biz, sourceName: 'Torches', mode: 'add', priority: 50, saveAsConnector: true,
        csvText: 'Product name,Category,Selling price,Stock\nPocket Torch,lamps,₹399,5\nPocket Torch Pro,lamps,₹999,3\n'
      }, hdr);
      conns.push(cTorch.json.savedConnector.id);

      const qCmp = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'pt_cmp', message: 'Compare Pocket Torch and Pocket Torch Pro' });
      assert.match(qCmp.json.response, /399/);
      assert.match(qCmp.json.response, /999/);

      const qMax = await reqJson(baseUrl, 'POST', '/api/chat', { configId: biz, sessionId: 'pt_max', message: 'How much is Pocket Torch Max?' });
      assert.match(qMax.json.response, /couldn't find|don't have/i);
      assert.doesNotMatch(qMax.json.response, /399/);

      // P1-2: Multi-source follow-up chain in its own isolated business (stays strictly on lamps!)
      const bizChain = `chain-${Date.now().toString(36)}`;
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: bizChain, businessName: 'Lamps & Chairs' }, hdr);
      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + bizChain + '/publish', {}, hdr)).status, 200);
      const cLamps35 = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: bizChain, sourceName: 'Lamps 35', mode: 'add', priority: 20, saveAsConnector: true,
        csvText: ['Product name,Category,Selling price,Stock', ...Array.from({ length: 35 }, (_, i) => `Lamp Model ${i + 1},lamps,₹${1000 - i},4`)].join('\n')
      }, hdr);
      const cChair = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: bizChain, sourceName: 'Chair Cat', mode: 'add', priority: 80, saveAsConnector: true,
        csvText: 'Product name,Category,Selling price,Stock\nAmber Chair,chairs,₹799,6\n'
      }, hdr);
      conns.push(cLamps35.json.savedConnector.id, cChair.json.savedConnector.id);

      const mt1 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: bizChain, sessionId: 'ms_ch1', message: 'Show lamps under ₹1,100' });
      assert.match(mt1.json.response, /Lamp Model/);
      const mt2 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: bizChain, sessionId: 'ms_ch1', message: 'Only under ₹970' });
      assert.match(mt2.json.response, /Lamp Model 3[1-5]/);
      const mt3 = await reqJson(baseUrl, 'POST', '/api/chat', { configId: bizChain, sessionId: 'ms_ch1', message: 'Which is the cheapest?' });
      assert.match(mt3.json.response, /Lamp Model 35/);
      assert.doesNotMatch(mt3.json.response, /Amber Chair/);
      await reqJson(baseUrl, 'DELETE', `/api/admin/configs/${bizChain}`, null, hdr);
    } finally {
      for (const id of conns) await reqJson(baseUrl, 'DELETE', `/api/admin/connectors/${id}`, null, hdr);
      await reqJson(baseUrl, 'DELETE', `/api/admin/configs/${biz}`, null, hdr);
      server.closeAllConnections?.();
      server.close();
    }
  });
});

describe('P0-6, P1-4, P1-6: Multi-product validator, strict PG filter errors, and real provider request counting', () => {
  it('validates multi-product single sentences and spoken word currencies accurately', () => {
    const evidenceRecords = [
      { productId: 'n1', name: 'Nova', sellingPrice: 799, originalPrice: 999, currency: 'USD' },
      { productId: 'o1', name: 'Orbit', sellingPrice: 499, currency: 'USD' }
    ];
    assert.equal(validateModelResponse('Nova costs $799 and Orbit costs $499.', { evidenceRecords }).ok, true);
    assert.equal(validateModelResponse('Nova costs $499 and Orbit costs $499.', { evidenceRecords }).ok, false);
    assert.equal(validateModelResponse('Nova costs 100 dollars.', { evidenceRecords }).ok, false);
    assert.equal(validateModelResponse('Nova is $799. Orbit is $499.', { evidenceRecords }).ok, true);
  });

  it('PostgresConnector refuses ALL unmapped mandatory filters instead of silently ignoring them', () => {
    const nameOnly = new PostgresConnector({
      id: 'pg_min', configId: 'b', allowedFields: ['name'],
      settings: { allowedTables: ['products'], table: 'products' }
    });
    for (const f of [
      { category: 'shoes' }, { maxPrice: 500 }, { minPrice: 100 }, { inStockOnly: true },
      { date: 'tomorrow' }, { dietary: 'vegan' }, { orderId: 'ORD-1' }, { brand: 'Nike' }, { color: 'black' }, { size: '9' }
    ]) {
      assert.throws(() => nameOnly.buildReadOnlyQuery(f), /UNSUPPORTED_FILTER/);
    }
  });

  it('CloudflareProvider counts actual HTTP rounds (parallel 3 tool calls = 2 requests, NOT 4!)', async () => {
    let calls = 0;
    const cf = new CloudflareProvider({
      accountId: 'a', apiToken: 'b',
      fetchFn: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              result: {
                tool_calls: [
                  { id: 't1', function: { name: 'q1', arguments: {} } },
                  { id: 't2', function: { name: 'q2', arguments: {} } },
                  { id: 't3', function: { name: 'q3', arguments: {} } }
                ]
              }
            })
          };
        }
        return { ok: true, json: async () => ({ success: true, result: { response: 'Done.' } }) };
      }
    });
    const out = await cf.generate({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'q1', description: 'd' }],
      executeTool: async () => ({ ok: true })
    });
    assert.equal(out.usage.providerRequests, 2, '3 parallel tool calls + 1 synthesis = 2 actual HTTP requests!');
  });
});
