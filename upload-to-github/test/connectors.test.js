'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

delete process.env.GEMINI_API_KEY;
delete process.env.DATABASE_URL;
process.env.ADMIN_API_KEY = 'conn-test-admin-key';
process.env.CUSTOMER_TOKEN_SECRET = 'conn-test-hmac-secret-32-chars!!';

const app = require('../backend/server');
const { ConnectorRegistry, CONNECTOR_TYPES } = require('../backend/connectors/registry');
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { RestApiConnector } = require('../backend/connectors/rest-api-connector');
const { WebsiteConnector } = require('../backend/connectors/website-connector');
const { DocsConnector, extractPdfTextFromBuffer } = require('../backend/connectors/docs-connector');
const { signCustomerToken, verifyCustomerToken } = require('../backend/agent/customer-auth');
const { buildGeminiToolDeclarations, routeWithDeterministicAgent } = require('../backend/agent/tool-router');

function buildMinimalTextPdf(text) {
  const safe = String(text).replace(/[()\\]/g, '\\$&');
  const stream = `BT /F1 12 Tf 72 720 Td (${safe}) Tj ET`;
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 612 792] /Contents 5 0 R >> endobj\n',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
    `5 0 obj << /Length ${Buffer.byteLength(stream)} >> stream\n${stream}\nendstream endobj\n`
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const o of objs) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += o;
  }
  const xrefPos = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf);
}

let server;
let baseUrl;
const adminHeaders = { 'Content-Type': 'application/json', 'X-Admin-Key': 'conn-test-admin-key' };

function req(p, opts = {}) {
  return fetch(`${baseUrl}${p}`, opts);
}

before(async () => {
  await new Promise(resolve => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
});

describe('Connector security & modular interfaces', () => {
  it('honestly marks firebase as planned, mysql/mongodb as optional-driver adapters, and core connectors as implemented', () => {
    const byType = new Map(CONNECTOR_TYPES.map(t => [t.type, t.status]));
    for (const impl of ['postgres', 'supabase', 'sqlite', 'graphql', 'rest-api', 'website', 'json', 'csv', 'docs']) {
      assert.equal(byType.get(impl), 'implemented');
    }
    for (const opt of ['mysql', 'mariadb', 'mongodb']) {
      assert.equal(byType.get(opt), 'implemented_optional_driver');
    }
    assert.equal(byType.get('firebase'), 'planned');
  });

  it('PostgreSQL connector enforces allowlists, parameterized queries, and customer isolation', async () => {
    let lastSql = '';
    let lastParams = [];
    const pgConn = new PostgresConnector({
      id: 'pg_shop',
      configId: 'shop',
      name: 'Shop Postgres',
      type: 'postgres',
      capability: 'products',
      allowedFields: ['sku', 'name', 'price', 'stock', 'customer_id'],
      requiresCustomerAuth: true,
      customerIdField: 'customer_id',
      settings: {
        table: 'products',
        allowedTables: ['products'],
        searchableColumns: ['name'],
        priceColumn: 'price',
        stockColumn: 'stock',
        _queryFn: async (sql, vals) => {
          lastSql = sql;
          lastParams = vals;
          return [{ sku: 'P1', name: 'Desk Lamp', price: 1200, stock: 5 }];
        }
      }
    });

    // Refuses unauthenticated call
    const denied = await pgConn.query({ query: 'lamp' }, {});
    assert.equal(denied.ok, false);
    assert.equal(denied.error, 'auth_required');

    // Parameterized read-only SQL when authenticated
    const ok = await pgConn.query(
      { query: 'lamp', maxPrice: 2000, inStockOnly: true },
      { verifiedCustomerId: 'cust_42' }
    );
    assert.equal(ok.ok, true);
    assert.match(lastSql, /SELECT "sku", "name", "price", "stock", "customer_id", COUNT\(\*\) OVER\(\) AS _ec_total_matched FROM "products" WHERE "customer_id" = \$1/);
    assert.match(lastSql, /"price" <= \$2/);
    assert.match(lastSql, /"stock" > 0/);
    assert.equal(lastParams[0], 'cust_42');
    assert.equal(lastParams[1], 2000);

    // Rejects unapproved table injection
    const badTable = new PostgresConnector({
      id: 'pg_bad',
      allowedFields: ['id'],
      settings: { table: 'users; DROP TABLE users;--', allowedTables: ['products'] }
    });
    assert.throws(() => badTable.buildReadOnlyQuery({}, {}), /Invalid SQL identifier/);
  });

  it('REST API connector projects only allowedFields and uses verified customerId', async () => {
    let seenUrl = '';
    const rest = new RestApiConnector({
      id: 'api_orders',
      name: 'Orders API',
      capability: 'orders',
      requiresCustomerAuth: true,
      customerIdField: 'customerId',
      allowedFields: ['orderId', 'status'],
      settings: {
        endpoint: 'https://api.example.org/orders?customer={customerId}',
        dataPath: 'data.orders',
        _allowPrivateInTest: true,
        _fetchFn: async url => {
          seenUrl = url;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              data: { orders: [{ orderId: 'ORD-77', status: 'Delivered', customerId: 'cust_9', internalSecret: 'NEVER' }] }
            })
          };
        }
      }
    });

    const out = await rest.query({}, { verifiedCustomerId: 'cust_9' });
    assert.equal(out.ok, true);
    assert.match(seenUrl, /customer=cust_9/);
    assert.equal(out.records[0].orderId, 'ORD-77');
    assert.equal('internalSecret' in out.records[0], false);
  });

  it('DocsConnector extracts and retrieves text from a real PDF buffer using unpdf', async () => {
    const pdfBuf = buildMinimalTextPdf('Warranty coverage is valid for 24 months from purchase date.');
    const extracted = await extractPdfTextFromBuffer(pdfBuf);
    assert.match(extracted.text, /24 months/);

    const docConn = new DocsConnector({
      id: 'doc_warranty',
      name: 'Warranty Guide',
      settings: { text: extracted.text }
    });
    const res = await docConn.query({ query: 'warranty coverage months' });
    assert.equal(res.ok, true);
    assert.match(res.records[0].excerpt, /24 months/);
  });

  it('WebsiteConnector indexes pages with sourceUrl provenance', async () => {
    const web = new WebsiteConnector({
      id: 'web_test',
      name: 'Help Site',
      settings: {
        pages: [{ url: 'https://help.example.org/billing', title: 'Billing', content: 'Invoices are sent on the first Monday of each month.' }]
      }
    });
    const res = await web.query({ query: 'when are invoices sent' });
    assert.equal(res.ok, true);
    assert.equal(res.sources[0].url, 'https://help.example.org/billing');
  });

  it('signs and strictly verifies HMAC customer tokens scoped to configId', () => {
    const tok = signCustomerToken({ configId: 'noir-vogue', customerId: 'cust_ananya' });
    assert.deepEqual(verifyCustomerToken(tok, 'noir-vogue'), { customerId: 'cust_ananya', configId: 'noir-vogue' });
    assert.equal(verifyCustomerToken(tok, 'spice-garden'), null);
    assert.equal(verifyCustomerToken(tok + 'tamper', 'noir-vogue'), null);
  });

  it('builds safe typed Gemini tool declarations with zero SQL or secret fields', () => {
    const reg = new ConnectorRegistry();
    const conns = reg.getConnectorsForConfig('noir-vogue');
    const decls = buildGeminiToolDeclarations(conns);
    assert.ok(decls.length >= 2);
    const json = JSON.stringify(decls);
    assert.doesNotMatch(json, /connectionString|password|SELECT|DROP/i);
  });
});

describe('Real-world P0 agent scenarios via HTTP API', () => {
  it('finds products within budget (Noir Vogue live JSON catalog)', async () => {
    const res = await (await req('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configId: 'noir-vogue', sessionId: 'p0_budget_1', message: 'Show jackets under ₹3,500' })
    })).json();
    assert.equal(res.matched, true);
    assert.match(res.response, /Cropped Utility Jacket/);
    assert.doesNotMatch(res.response, /Double-Breasted Wool Coat/);
  });

  it('checks live inventory count (Noir Vogue)', async () => {
    const res = await (await req('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configId: 'noir-vogue', sessionId: 'p0_stock_1', message: 'Is Merino Rib Knit in stock?' })
    })).json();
    assert.equal(res.matched, true);
    assert.match(res.response, /9 left/);
  });

  it('filters live CSV restaurant menu by dietary & budget (Spice Garden)', async () => {
    const res = await (await req('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configId: 'spice-garden', sessionId: 'p0_menu_1', message: 'Show vegan dishes under ₹450' })
    })).json();
    assert.equal(res.matched, true);
    assert.match(res.response, /Malabar Coconut Curry/);
    assert.doesNotMatch(res.response, /Coastal Prawn Moilee/);
  });

  it('answers documentation RAG query with source (CloudDesk Docs)', async () => {
    const res = await (await req('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configId: 'default', sessionId: 'p0_docs_1', message: 'How do webhooks work?' })
    })).json();
    assert.equal(res.matched, true);
    assert.match(res.response, /X-CloudDesk-Signature/);
  });

  it('checks appointment slot availability (Brightleaf Dental)', async () => {
    const res = await (await req('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configId: 'brightleaf-clinic', sessionId: 'p0_appt_1', message: 'Any slots available tomorrow?' })
    })).json();
    assert.equal(res.matched, true);
    assert.match(res.response, /10:00 AM/);
    assert.doesNotMatch(res.response, /5:00 PM/);
  });

  it('enforces authenticated customer isolation on order lookups', async () => {
    // 1. Unauthenticated -> refused
    const unauth = await (await req('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configId: 'noir-vogue', sessionId: 'p0_ord_1', message: 'Where is my order ORD-1001?' })
    })).json();
    assert.equal(unauth.authRequired, true);
    assert.doesNotMatch(unauth.response, /Shipped/);

    // 2. Signed token for cust_ananya -> sees ORD-1001
    const tokRes = await (await req('/api/admin/customer-token', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ configId: 'noir-vogue', customerId: 'cust_ananya' })
    })).json();
    const own = await (await req('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        configId: 'noir-vogue', sessionId: 'p0_ord_2',
        customerToken: tokRes.token,
        message: 'Where is my order ORD-1001?'
      })
    })).json();
    assert.match(own.response, /ORD-1001/);
    assert.match(own.response, /Shipped/);

    // 3. Same token asking for Rohan's ORD-1002 -> NOT leaked!
    const other = await (await req('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        configId: 'noir-vogue', sessionId: 'p0_ord_3',
        customerToken: tokRes.token,
        message: 'Where is my order ORD-1002?'
      })
    })).json();
    assert.doesNotMatch(other.response, /Cropped Utility Jacket|budget/i);
    assert.match(other.response, /matching order on this account/i);
  });

  it('tests seeded connectors cleanly via /api/admin/connectors/:id/test', async () => {
    const list = await (await req('/api/admin/connectors?configId=noir-vogue', { headers: adminHeaders })).json();
    assert.ok(list.connectors.some(c => c.id === 'seed_nv_products'));
    const testRes = await (await req('/api/admin/connectors/seed_nv_products/test', { method: 'POST', headers: adminHeaders })).json();
    assert.equal(testRes.ok, true);
    assert.match(testRes.summary, /6 structured JSON/);
  });
});
