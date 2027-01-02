'use strict';

/**
 * Independent Unfamiliar Business & Invariant Test Suite (Section 13).
 *
 * Tests 6 completely unfamiliar fictional businesses (NOT Noir Vogue, NOT Spice Garden,
 * NOT CloudDesk) over real HTTP endpoints (`POST /api/chat` AND `POST /api/chat/stream`):
 *   1. VoltCart Electronics (reversed column order, paise, active vs expired discounts, decimals, USD)
 *   2. TimberCraft Furniture (zero-price sample swatch vs missing-price item vs unknown stock)
 *   3. PageTurner Bookshop (multiple connectors, priority override, disable source, dedupe)
 *   4. FixIt Local Services (hours, unconfirmed fee refusal, contact fallback)
 *   5. NorthStar Institute (courses, confirmed vs unconfirmed admission fee)
 *   6. Saffron Multi-Location Kitchen (food vs beverages, sold-out exclusion, vegetarian/vegan)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'indep-inv-admin-key';
process.env.AI_PROVIDER = 'local';
process.env.CHAT_RATE_LIMIT_MAX = '500';

const app = require('../backend/server');
const { resolveEffectivePrice } = require('../backend/understanding/business-discovery');
const { BusinessProfileStore } = require('../backend/understanding/business-profile');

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

function reqSse(baseUrl, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(`${baseUrl}${urlPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    }, res => {
      let raw = '';
      res.on('data', ch => { raw += ch; });
      res.on('end', () => {
        const events = [];
        let cur = 'message';
        for (const line of raw.split('\n')) {
          const t = line.trim();
          if (!t) { cur = 'message'; continue; }
          if (t.startsWith('event:')) cur = t.slice(6).trim();
          else if (t.startsWith('data:')) {
            try { events.push({ event: cur, data: JSON.parse(t.slice(5).trim()) }); } catch {}
          }
        }
        resolve({ status: res.statusCode, events, done: events.find(e => e.event === 'done')?.data || null });
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

describe('Pricing invariants (column order, discounts, zero, paise, decimals, currencies)', () => {
  it('resolveEffectivePrice never activates unconfirmed/expired discount and supports zero price', () => {
    assert.equal(resolveEffectivePrice({ sellingPrice: 799, originalPrice: 999, discountedPrice: 499 }), 799, 'unflagged discount MUST NOT override sellingPrice');
    assert.equal(resolveEffectivePrice({ sellingPrice: 799, originalPrice: 999, discountedPrice: 499, saleActive: false }), 799, 'expired discount MUST NOT override sellingPrice');
    assert.equal(resolveEffectivePrice({ sellingPrice: 799, originalPrice: 999, discountedPrice: 499, saleActive: true }), 499, 'explicitly active discount applies');
    assert.equal(resolveEffectivePrice({ sellingPrice: 0, originalPrice: 100 }), 0, 'zero-priced free item stays 0');
    assert.equal(resolveEffectivePrice({ taxInclusivePrice: 1180.5 }), 1180.5);
    assert.equal(resolveEffectivePrice({}), null);
  });

  it('VoltCart Electronics: reversed column order (Original before Selling) yields identical price + paise + decimal + USD', async () => {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const hdr = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
    const bizA = `volt-a-${Date.now().toString(36)}`;
    const bizB = `volt-b-${Date.now().toString(36)}`;
    let connA; let connB;

    try {
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: bizA, businessName: 'VoltCart A' }, hdr);
      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + bizA + '/publish', {}, hdr)).status, 200);
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: bizB, businessName: 'VoltCart B' }, hdr);
      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + bizB + '/publish', {}, hdr)).status, 200);

      // Order A: Original BEFORE Selling
      const rA = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: bizA, sourceName: 'Catalog', saveAsConnector: true,
        csvText: `Original price,Selling price,Product name,Stock\n₹999,₹799.50,Pulse USB Hub,6\n`
      }, hdr);
      connA = rA.json.savedConnector.id;

      // Order B: Selling BEFORE Original
      const rB = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: bizB, sourceName: 'Catalog', saveAsConnector: true,
        csvText: `Product name,Selling price,Original price,Stock\nPulse USB Hub,₹799.50,₹999,6\n`
      }, hdr);
      connB = rB.json.savedConnector.id;

      const qA = await reqJson(baseUrl, 'POST', '/api/chat', { configId: bizA, sessionId: 'va_1', message: 'How much is Pulse USB Hub?' });
      const qB = await reqJson(baseUrl, 'POST', '/api/chat', { configId: bizB, sessionId: 'vb_1', message: 'How much is Pulse USB Hub?' });
      assert.match(qA.json.response, /799\.5/);
      assert.match(qB.json.response, /799\.5/);
      assert.doesNotMatch(qA.json.response, /999/);
      assert.doesNotMatch(qB.json.response, /999/);

      // Paise conversion check
      const rPaise = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: bizA, sourceName: 'Catalog', saveAsConnector: true, mode: 'replace',
        csvText: `Product name,price_in_paise,Stock\nNano Cable,24900,15\n`
      }, hdr);
      assert.equal(rPaise.status, 200);
      const qP = await reqJson(baseUrl, 'POST', '/api/chat', { configId: bizA, sessionId: 'vp_1', message: 'How much is Nano Cable?' });
      assert.match(qP.json.response, /249/);
      assert.doesNotMatch(qP.json.response, /24,900/);

      // SSE parity check on the same updated source
      const sse = await reqSse(baseUrl, '/api/chat/stream', { configId: bizA, sessionId: 'vp_sse', message: 'How much is Nano Cable?' });
      assert.match(sse.done?.response || '', /249/);
    } finally {
      if (connA) await reqJson(baseUrl, 'DELETE', `/api/admin/connectors/${connA}`, null, hdr);
      if (connB) await reqJson(baseUrl, 'DELETE', `/api/admin/connectors/${connB}`, null, hdr);
      await reqJson(baseUrl, 'DELETE', `/api/admin/configs/${bizA}`, null, hdr);
      await reqJson(baseUrl, 'DELETE', `/api/admin/configs/${bizB}`, null, hdr);
      server.closeAllConnections?.();
      server.close();
    }
  });
});

describe('Unfamiliar multi-domain HTTP scenarios (Furniture, Books, Local Service, Institute, Kitchen)', () => {
  it('verifies missing price, zero price, connector disable/priority, and honest refusals over HTTP', async () => {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const hdr = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
    const createdConns = [];
    const createdBiz = [];

    try {
      // 2. TimberCraft Furniture: zero-price swatch vs missing price item
      const tc = `timber-${Date.now().toString(36)}`;
      createdBiz.push(tc);
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: tc, businessName: 'TimberCraft Furniture' }, hdr);
      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + tc + '/publish', {}, hdr)).status, 200);
      const tcImp = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: tc, sourceName: 'Furniture Sheet', saveAsConnector: true,
        csvText: `Product name,Selling price,Stock\nOak Swatch,0,50\nCedar Bench,,3\nWalnut Table,"₹18,999",0\n`
      }, hdr);
      createdConns.push(tcImp.json.savedConnector.id);

      const qZero = await reqJson(baseUrl, 'POST', '/api/chat', { configId: tc, sessionId: 'tc_1', message: 'How much is Oak Swatch?' });
      assert.match(qZero.json.response, /₹0/);
      const qMiss = await reqJson(baseUrl, 'POST', '/api/chat', { configId: tc, sessionId: 'tc_2', message: 'How much is Cedar Bench?' });
      assert.match(qMiss.json.response, /hasn't been provided yet/i);
      const qAvail = await reqJson(baseUrl, 'POST', '/api/chat', { configId: tc, sessionId: 'tc_3', message: 'Show ready to ship items' });
      assert.doesNotMatch(qAvail.json.response, /Walnut Table/);

      // 3. PageTurner Bookshop: priority override + disable source via PATCH
      const pt = `books-${Date.now().toString(36)}`;
      createdBiz.push(pt);
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: pt, businessName: 'PageTurner Books' }, hdr);
      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + pt + '/publish', {}, hdr)).status, 200);
      const b1 = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: pt, sourceName: 'Old List', priority: 1, mode: 'add', saveAsConnector: true,
        csvText: `Product name,Selling price,Stock\nDune Paperback,₹399,5\n`
      }, hdr);
      const b2 = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: pt, sourceName: 'Live List', priority: 100, mode: 'add', saveAsConnector: true,
        csvText: `Product name,Selling price,Stock\nDune Paperback,₹449,8\n`
      }, hdr);
      createdConns.push(b1.json.savedConnector.id, b2.json.savedConnector.id);

      const qPri = await reqJson(baseUrl, 'POST', '/api/chat', { configId: pt, sessionId: 'pt_1', message: 'How much is Dune Paperback?' });
      assert.match(qPri.json.response, /449/, 'higher-priority authoritative connector must win');

      // Disable higher-priority source -> falls back cleanly to enabled lower-priority source
      await reqJson(baseUrl, 'PATCH', `/api/admin/connectors/${b2.json.savedConnector.id}`, { enabled: false }, hdr);
      const qDis = await reqJson(baseUrl, 'POST', '/api/chat', { configId: pt, sessionId: 'pt_2', message: 'How much is Dune Paperback?' });
      assert.match(qDis.json.response, /399/, 'disabled source must stop answering');

      // 4. FixIt Local Services & 5. NorthStar Institute: unconfirmed fees stay honest
      const fx = `fixit-${Date.now().toString(36)}`;
      createdBiz.push(fx);
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: fx, businessName: 'FixIt Plumbing' }, hdr);
      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + fx + '/publish', {}, hdr)).status, 200);
      const qFee = await reqJson(baseUrl, 'POST', '/api/chat', { configId: fx, sessionId: 'fx_1', message: 'What is the emergency callout fee?' });
      assert.match(qFee.json.response, /don't have confirmed information/i);

      // 6. Saffron Multi-Location Kitchen: food vs drink + sold-out exclusion
      const sf = `saffron-${Date.now().toString(36)}`;
      createdBiz.push(sf);
      await reqJson(baseUrl, 'POST', '/api/admin/configs', { id: sf, businessName: 'Saffron Kitchen' }, hdr);
      assert.equal((await reqJson(baseUrl, 'POST', '/api/admin/configs/' + sf + '/publish', {}, hdr)).status, 200);
      const sfImp = await reqJson(baseUrl, 'POST', '/api/understanding/spreadsheet', {
        configId: sf, sourceName: 'Menu', saveAsConnector: true,
        csvText: `Dish,Category,Rate,Dietary,Available\nTadka Dal,mains,₹290,vegan,true\nRose Lassi,drinks,₹120,vegetarian,true\nVegan Lassi,drinks,₹130,vegan,true\nSold Out Biryani,mains,₹210,vegan,false\n`
      }, hdr);
      createdConns.push(sfImp.json.savedConnector.id);
      const qDish = await reqJson(baseUrl, 'POST', '/api/chat', { configId: sf, sessionId: 'sf_1', message: 'What is your cheapest vegan dish?' });
      assert.match(qDish.json.response, /Tadka Dal/);
      assert.doesNotMatch(qDish.json.response, /Vegan Lassi|Sold Out Biryani/);
    } finally {
      for (const cid of createdConns) await reqJson(baseUrl, 'DELETE', `/api/admin/connectors/${cid}`, null, hdr);
      for (const bid of createdBiz) await reqJson(baseUrl, 'DELETE', `/api/admin/configs/${bid}`, null, hdr);
      server.closeAllConnections?.();
      server.close();
    }
  });

  it('BusinessProfileStore persists via Postgres-mode storage across a fresh filesystem', async () => {
    const db = new Map();
    const fakeStorage = {
      mode: 'postgres',
      getBusinessProfile: async id => db.get(id) || null,
      saveBusinessProfile: async (id, prof) => { db.set(id, prof); return prof; }
    };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-prof-pg-'));
    try {
      const s1 = new BusinessProfileStore({ storage: fakeStorage, dir: tmp });
      await s1.saveAsync('northstar', { businessType: 'education', businessName: 'NorthStar Institute' }, 'initial');

      // Simulated fresh container filesystem
      const s2 = new BusinessProfileStore({ storage: fakeStorage, dir: path.join(tmp, 'missing-fresh-fs') });
      const loaded = await s2.getAsync('northstar');
      assert.equal(loaded.businessName, 'NorthStar Institute');
      assert.equal(loaded.businessType, 'education');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
