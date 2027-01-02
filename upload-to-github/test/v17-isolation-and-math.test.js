'use strict';

/**
 * Permanent regression suite for v17 (from commit 9a5452d reinspection):
 *   P0-1. Independent spreadsheets never inherit another connector's business rules
 *         (Fans in paise: ₹799; Lights in rupees: ₹900 — NEVER ₹9!)
 *   P0-2. Explicit clearRules:true persists permanently across subsequent refreshes
 *   P0-3. Unicode/non-ASCII spreadsheet names (`फैन` vs `लाइट`) & long-prefix names
 *         get distinct stable connector IDs and NEVER overwrite each other
 *   P1-1. Partial quantity removal ("Remove 1 Desk Fan" from 2 -> 1 Desk Fan ₹799)
 *   P1-2. Complete quotation clearing ("Remove all items." -> cleared state on recap)
 *   P2.   Multiple simultaneous corrections ("Actually make it 3 Desk Fans and 2 Table Fans." -> ₹2,895)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { JsonConnector } = require('../backend/connectors/json-connector');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');
const { applyStateUpdate } = require('../backend/intelligence/conversation-state');

async function startTempServer(port, storeDir) {
  const serverPath = path.join(__dirname, '..', 'backend', 'server.js');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, PORT: String(port), STORE_DIR: storeDir, ADMIN_API_KEY: 'test-v17-admin-key', CUSTOMER_TOKEN_SECRET: 'test-v17-cust-secret' },
    stdio: 'pipe'
  });
  let stderrBuf = '';
  child.stderr.on('data', chunk => { stderrBuf += chunk.toString(); });
  const base = `http://127.0.0.1:${port}`;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server start timeout on port ${port}${stderrBuf ? `: ${stderrBuf}` : ''}`)), 12000);
    const poll = async () => {
      try { const r = await fetch(`${base}/api/health`); if (r.ok) { clearTimeout(timer); resolve(); return; } } catch {}
      setTimeout(poll, 120);
    };
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (code ${code})${stderrBuf ? `: ${stderrBuf}` : ''}`));
    });
    poll();
  });
  return { child, base, getStderr: () => stderrBuf };
}

describe('v17 P0-1, P0-2, P0-3: Independent spreadsheet rule isolation, persistent clearRules & Unicode IDs', () => {
  it('isolates paise rules per connector, persists clearRules permanently, and keeps `फैन` and `लाइट` distinct', async () => {
    const cfgId = `v17-iso-${Date.now().toString(36)}`;
    const adminHeaders = { 'Content-Type': 'application/json', 'X-Admin-Key': 'test-v17-admin-key' };
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v17-'));
    const port = 45000 + Math.floor(Math.random() * 2000);
    const { child, base } = await startTempServer(port, tmpDir);
    const createdIds = [];

    try {
      await fetch(`${base}/api/admin/configs/${cfgId}/publish`, {
        method: 'POST', headers: adminHeaders,
        body: JSON.stringify({ config: { id: cfgId, businessName: 'V17 Multi Sheet', isDemo: true, status: 'published' } })
      });

      const paiseRule = (await (await fetch(`${base}/api/understanding/parse-rule`, {
        method: 'POST', headers: adminHeaders, body: JSON.stringify({ instruction: 'Our prices are stored in paise' })
      })).json()).rule;

      // P0-1: Import Fans in paise (79900 -> ₹799)
      const fansRes = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminHeaders,
        body: JSON.stringify({
          configId: cfgId, sourceName: 'Fans', saveAsConnector: true, mode: 'replace',
          csvText: 'sku,name,price,stock\nFN-1,Desk Fan,79900,5\n',
          rules: [paiseRule]
        })
      })).json();
      assert.equal(fansRes.success, true);
      createdIds.push(fansRes.savedConnector.id);

      // Import independent Lights in rupees (900 -> MUST stay ₹900, NEVER ₹9!)
      const lightsRes = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminHeaders,
        body: JSON.stringify({
          configId: cfgId, sourceName: 'Lights', saveAsConnector: true, mode: 'replace',
          csvText: 'sku,name,price,stock\nLT-1,Orbit Lamp,900,5\n'
        })
      })).json();
      assert.equal(lightsRes.success, true);
      createdIds.push(lightsRes.savedConnector.id);
      assert.notEqual(fansRes.savedConnector.id, lightsRes.savedConnector.id);

      const qFans = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'iso1', message: 'How much is Desk Fan?' })
      })).json();
      assert.ok(qFans.response.includes('₹799'), `Fans must be ₹799:\n${qFans.response}`);

      const qLights = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'iso2', message: 'How much is Orbit Lamp?' })
      })).json();
      assert.ok(qLights.response.includes('₹900'), `Lights must stay ₹900 (NOT ₹9!):\n${qLights.response}`);

      // P0-2: Clear rules on Fans (`clearRules: true`) -> MUST stay cleared after subsequent refresh!
      const clr = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminHeaders,
        body: JSON.stringify({
          configId: cfgId, sourceName: 'Fans', saveAsConnector: true, mode: 'replace', clearRules: true,
          csvText: 'sku,name,price,stock\nFN-1,Desk Fan,799,5\n'
        })
      })).json();
      assert.equal(clr.success, true);

      const refreshAfterClear = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminHeaders,
        body: JSON.stringify({
          configId: cfgId, sourceName: 'Fans', saveAsConnector: true, mode: 'replace',
          csvText: 'sku,name,price,stock\nFN-1,Desk Fan,850,5\n'
        })
      })).json();
      assert.equal(refreshAfterClear.preservedExistingRules, false);

      const qFansAfter = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'iso3', message: 'How much is Desk Fan?' })
      })).json();
      assert.ok(qFansAfter.response.includes('₹850'), `Cleared rule must NOT resurrect (expected ₹850):\n${qFansAfter.response}`);

      // P0-3: Non-ASCII Unicode spreadsheet names (`फैन` vs `लाइट`) MUST stay distinct!
      const hindi1 = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminHeaders,
        body: JSON.stringify({
          configId: cfgId, sourceName: 'फैन', saveAsConnector: true, mode: 'replace',
          csvText: 'sku,name,price,stock\nHF-1,Tower Fan,1200,3\n'
        })
      })).json();
      const hindi2 = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminHeaders,
        body: JSON.stringify({
          configId: cfgId, sourceName: 'लाइट', saveAsConnector: true, mode: 'replace',
          csvText: 'sku,name,price,stock\nHL-1,Wall Sconce,650,4\n'
        })
      })).json();
      createdIds.push(hindi1.savedConnector.id, hindi2.savedConnector.id);
      assert.notEqual(hindi1.savedConnector.id, hindi2.savedConnector.id, 'Unicode names `फैन` and `लाइट` must have distinct IDs');

      const qTower = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'iso4', message: 'How much is Tower Fan?' })
      })).json();
      assert.ok(qTower.response.includes('₹1,200'), `First Unicode sheet must remain queryable:\n${qTower.response}`);

      const qSconce = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'iso5', message: 'How much is Wall Sconce?' })
      })).json();
      assert.ok(qSconce.response.includes('₹650'), `Second Unicode sheet must remain queryable:\n${qSconce.response}`);

      // Clean up
      for (const id of createdIds) {
        await fetch(`${base}/api/admin/connectors/${id}`, { method: 'DELETE', headers: { 'X-Admin-Key': 'test-v17-admin-key' } });
      }
      await fetch(`${base}/api/admin/configs/${cfgId}`, { method: 'DELETE', headers: { 'X-Admin-Key': 'test-v17-admin-key' } });
    } finally {
      child.kill();
      await new Promise(r => child.once('exit', r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v17 P1-1, P1-2, P2: Partial quantity removal, clear all items & multi-item simultaneous corrections', () => {
  const store = new JsonConnector({
    id: 'v17_fans',
    name: 'Fan Store',
    capability: 'products',
    settings: {
      records: [
        { sku: 'F-01', name: 'Desk Fan', category: 'fans', price: 799, stock: 5, currency: 'INR' },
        { sku: 'F-02', name: 'Table Fan', category: 'fans', price: 249, stock: 3, currency: 'INR' },
        { sku: 'F-03', name: 'Ceiling Fan', category: 'fans', price: 1200, stock: 2, currency: 'INR' }
      ]
    }
  });

  it('subtracts 1 unit cleanly: 2 Desk Fans -> Remove 1 Desk Fan -> 1 Desk Fan ₹799', async () => {
    const s = { id: 'sub1' };
    const r1 = await routeWithDeterministicAgent('How much for 2 Desk Fans?', [store], {});
    assert.ok(r1.answer.includes('₹1,598'));
    applyStateUpdate(s, r1.nextQueryState, 'default', null);

    const r2 = await routeWithDeterministicAgent('Remove 1 Desk Fan.', [store], { conversationState: s.conversationState });
    assert.ok(r2.answer.includes('**1 × Desk Fan**'), `Expected 1 Desk Fan left:\n${r2.answer}`);
    assert.ok(r2.answer.includes('₹799'), `Expected ₹799 remaining:\n${r2.answer}`);
    assert.ok(!/quotation is now empty/i.test(r2.answer));
  });

  it('clears the entire quotation on "Remove all items." and reflects cleared state on recap', async () => {
    const s = { id: 'clr1' };
    const r1 = await routeWithDeterministicAgent('How much for 2 Desk Fans?', [store], {});
    applyStateUpdate(s, r1.nextQueryState, 'default', null);

    const r2 = await routeWithDeterministicAgent('Remove all items.', [store], { conversationState: s.conversationState });
    assert.match(r2.answer, /cleared your estimated quotation/i);
    applyStateUpdate(s, r2.nextQueryState, 'default', null);
    assert.equal(s.conversationState.quotationState, null);

    const r3 = await routeWithDeterministicAgent('What is the total now?', [store], { conversationState: s.conversationState });
    assert.ok(r3 === null || !r3.answer.includes('₹1,598'), `Cleared quote must not return old total:\n${r3?.answer}`);
  });

  it('applies multiple simultaneous quantity corrections atomically: "Actually make it 3 Desk Fans and 2 Table Fans." -> ₹2,895', async () => {
    const s = { id: 'multi_corr' };
    const r1 = await routeWithDeterministicAgent('How much for 2 Desk Fans and 1 Table Fan?', [store], {});
    assert.ok(r1.answer.includes('₹1,847'));
    applyStateUpdate(s, r1.nextQueryState, 'default', null);

    const r2 = await routeWithDeterministicAgent('Actually make it 3 Desk Fans and 2 Table Fans.', [store], { conversationState: s.conversationState });
    // 3*799 + 2*249 = 2397 + 498 = 2895
    assert.ok(r2.answer.includes('3 × Desk Fan'), r2.answer);
    assert.ok(r2.answer.includes('2 × Table Fan'), r2.answer);
    assert.ok(r2.answer.includes('₹2,895'), `Expected ₹2,895:\n${r2.answer}`);
  });

  it('matches an independent Map arithmetic oracle across a 25-step randomized operation sequence (incl. empty -> Add)', async () => {
    const catalog = [
      { sku: 'F-01', name: 'Desk Fan', price: 799, stock: 50, currency: 'INR' },
      { sku: 'F-02', name: 'Table Fan', price: 249, stock: 50, currency: 'INR' },
      { sku: 'F-03', name: 'Ceiling Fan', price: 1200, stock: 50, currency: 'INR' }
    ];
    const oraStore = new JsonConnector({ id: 'ora', name: 'Oracle Store', capability: 'products', settings: { records: catalog } });
    const oracle = new Map();
    const priceMap = new Map(catalog.map(c => [c.name, c.price]));
    const session = { id: 'ora_sess' };
    let seed = 42;
    const rnd = () => { seed = (Math.imul(1664525, seed) + 1013904223) >>> 0; return seed / 4294967296; };

    const init = await routeWithDeterministicAgent('How much for 2 Desk Fans and 1 Table Fan?', [oraStore], {});
    applyStateUpdate(session, init.nextQueryState, 'default', null);
    oracle.set('Desk Fan', 2); oracle.set('Table Fan', 1);

    for (let i = 0; i < 25; i += 1) {
      const item = catalog[Math.floor(rnd() * catalog.length)].name;
      const qty = 1 + Math.floor(rnd() * 3);
      const roll = rnd();
      let msg;
      if (oracle.size === 0 || roll < 0.3) {
        msg = `Add ${qty} ${item}${qty > 1 ? 's' : ''}.`;
        oracle.set(item, (oracle.get(item) || 0) + qty);
      } else if (roll < 0.55) {
        msg = `Actually make it ${qty} ${item}${qty > 1 ? 's' : ''}.`;
        oracle.set(item, qty);
      } else if (roll < 0.8 && oracle.has(item)) {
        const cur = oracle.get(item);
        const sub = Math.min(cur, 1 + Math.floor(rnd() * cur));
        msg = `Remove ${sub} ${item}${sub > 1 ? 's' : ''}.`;
        if (cur - sub <= 0) oracle.delete(item);
        else oracle.set(item, cur - sub);
      } else if (oracle.has(item)) {
        msg = `Remove ${item}.`;
        oracle.delete(item);
      } else {
        msg = 'What is the total now?';
      }
      const res = await routeWithDeterministicAgent(msg, [oraStore], { conversationState: session.conversationState });
      assert.ok(res && res.answer, `Step ${i} returned null for: ${msg}`);
      applyStateUpdate(session, res.nextQueryState, 'default', null);
      let expected = 0;
      for (const [k, q] of oracle.entries()) expected += priceMap.get(k) * q;
      if (expected === 0) {
        assert.match(res.answer, /empty/i, `Step ${i} expected empty for "${msg}":\n${res.answer}`);
      } else {
        const fmt = `₹${expected.toLocaleString('en-IN')}`;
        assert.ok(res.answer.includes(fmt), `Step ${i} expected ${fmt} for "${msg}":\n${res.answer}`);
      }
    }
  });
});
