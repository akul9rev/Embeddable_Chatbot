'use strict';

/**
 * Permanent end-to-end regression suite for v16 release-candidate fixes (commit 2c82ae6):
 *   P0-1. Paise price-conversion rule preserved across spreadsheet replacement & dashboard publish
 *   P0-2. Inactive-product exclusion rule preserved across spreadsheet replacement & dashboard publish
 *         (plus refusing unsafe refresh when a preserved rule's required column vanishes!)
 *   P0-3. Quotation completeness for 19, 20, 21, and >20 distinct items (zero silent truncation!)
 *   P1-1. Single-product quotation continuity ("2 Desk Fans" -> "Add 1 Table Fan" -> "What is the total?")
 *   P1-2. Explicit quotation recap questions ("How much is the total now?", "What's my total?")
 *   P1-3. Catalogue refresh preserves active quotation IDs/quantities & revalidates updated prices!
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { JsonConnector } = require('../backend/connectors/json-connector');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');
const { applyStateUpdate, MAX_QUOTATION_ITEMS } = require('../backend/intelligence/conversation-state');

async function startTempServer(port, storeDir) {
  const serverPath = path.join(__dirname, '..', 'backend', 'server.js');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      STORE_DIR: storeDir,
      ADMIN_API_KEY: 'test-v16-admin-key',
      CUSTOMER_TOKEN_SECRET: 'test-v16-cust-secret'
    },
    stdio: 'pipe'
  });
  let stderrBuf = '';
  child.stderr.on('data', d => { stderrBuf += d.toString(); });
  const base = `http://127.0.0.1:${port}`;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server start timeout${stderrBuf ? `: ${stderrBuf}` : ''}`)), 12000);
    const poll = async () => {
      try {
        const r = await fetch(`${base}/api/health`);
        if (r.ok) { clearTimeout(timer); resolve(); return; }
      } catch {}
      setTimeout(poll, 120);
    };
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited early (${code})${stderrBuf ? `: ${stderrBuf}` : ''}`)); });
    poll();
  });
  return { child, base };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill();
  await exited;
}

describe('v16 P0-1 & P0-2: Business-rule preservation across spreadsheet replace & dashboard publish', () => {
  it('preserves paise price conversion and inactive-product exclusion across refreshes without resubmitting rules', async () => {
    const cfgId = `v16-rules-${Date.now().toString(36)}`;
    const sourceName = 'V16 Rules Sheet';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v16-rules-'));
    const adminHeaders = { 'Content-Type': 'application/json', 'X-Admin-Key': 'test-v16-admin-key' };
    const port = 41000 + Math.floor(Math.random() * 2000);
    const { child, base } = await startTempServer(port, tmpDir);
    let connId = null;

    try {
      await fetch(`${base}/api/admin/configs/${cfgId}/publish`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ config: { id: cfgId, businessName: 'V16 Rule Biz', isDemo: true, status: 'published' } })
      });

      const csv = 'sku,name,price,stock,status\nF-01,Desk Fan,79900,5,inactive\nF-02,Table Fan,24900,2,active\n';
      const paiseRule = (await (await fetch(`${base}/api/understanding/parse-rule`, {
        method: 'POST', headers: adminHeaders, body: JSON.stringify({ instruction: 'Our prices are stored in paise' })
      })).json()).rule;
      const hideRule = (await (await fetch(`${base}/api/understanding/parse-rule`, {
        method: 'POST', headers: adminHeaders, body: JSON.stringify({ instruction: "Don't show products that are marked inactive" })
      })).json()).rule;
      assert.ok(paiseRule && hideRule);

      // 1. Initial import WITH rules
      const imp1 = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          configId: cfgId, sourceName, csvText: csv, saveAsConnector: true, mode: 'replace',
          rules: [paiseRule, hideRule]
        })
      })).json();
      assert.equal(imp1.success, true);
      assert.equal(imp1.importedRowCount, 1);
      assert.equal(imp1.excludedCount, 1);
      connId = imp1.savedConnector.id;

      const q1 = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 's1', message: 'Show fans' })
      })).json();
      assert.ok(q1.response.includes('Table Fan'));
      assert.ok(q1.response.includes('₹249'), `Expected ₹249 initially:\n${q1.response}`);
      assert.ok(!q1.response.includes('Desk Fan'), `Inactive Desk Fan must be hidden:\n${q1.response}`);
      assert.ok(!q1.response.includes('24,900'), `Paise must be converted:\n${q1.response}`);

      // 2. Replace spreadsheet WITHOUT resubmitting rules — MUST keep ₹249 and hide Desk Fan!
      const imp2 = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ configId: cfgId, sourceName, csvText: csv, saveAsConnector: true, mode: 'replace' })
      })).json();
      assert.equal(imp2.success, true);
      assert.equal(imp2.preservedExistingRules, true);
      assert.equal(imp2.importedRowCount, 1);
      assert.equal(imp2.excludedCount, 1);

      const q2 = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 's2', message: 'Show fans' })
      })).json();
      assert.ok(q2.response.includes('₹249'), `Expected ₹249 after replace (NOT ₹24,900!):\n${q2.response}`);
      assert.ok(!q2.response.includes('Desk Fan'), `Inactive Desk Fan leaked after replace:\n${q2.response}`);

      // 3. Dashboard republication passing `rules: []` (without clearRules: true) — MUST STILL preserve rules!
      const pub = await (await fetch(`${base}/api/admin/configs/${cfgId}/publish`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          config: { id: cfgId, businessName: 'V16 Rule Biz', isDemo: true, status: 'published' },
          spreadsheet: { sourceName, csvText: csv, mode: 'replace', rules: [] }
        })
      })).json();
      assert.equal(pub.success, true);
      assert.equal(pub.preservedExistingRules, true);
      assert.equal(pub.excludedCount, 1);

      const q3 = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 's3', message: 'Show fans' })
      })).json();
      assert.ok(q3.response.includes('₹249'), `Expected ₹249 after publish:\n${q3.response}`);
      assert.ok(!q3.response.includes('Desk Fan'), `Inactive Desk Fan leaked after publish:\n${q3.response}`);

      // 4. Replacing with a spreadsheet missing the `status` column required by preserved rule -> REFUSED (400)!
      const badCsv = 'sku,name,price,stock\nF-01,Desk Fan,79900,5\nF-02,Table Fan,24900,2\n';
      const refused = await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ configId: cfgId, sourceName, csvText: badCsv, saveAsConnector: true, mode: 'replace' })
      });
      assert.equal(refused.status, 400, 'Must refuse unsafe refresh when preserved rule column is missing');

      // Clean up
      if (connId) await fetch(`${base}/api/admin/connectors/${connId}`, { method: 'DELETE', headers: { 'X-Admin-Key': 'test-v16-admin-key' } });
      await fetch(`${base}/api/admin/configs/${cfgId}`, { method: 'DELETE', headers: { 'X-Admin-Key': 'test-v16-admin-key' } });
    } finally {
      await stopChild(child);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v16 P0-3: Quotation completeness for 19, 20, 21+ items (zero silent truncation)', () => {
  const records = Array.from({ length: 25 }, (_, i) => ({
    sku: `IT-${String(i + 1).padStart(2, '0')}`,
    name: `Item ${i + 1}`,
    category: 'items',
    price: 100,
    stock: 10,
    currency: 'INR'
  }));
  const store = new JsonConnector({ id: 'q25', name: 'Q25 Store', capability: 'products', settings: { records } });

  it('retains all 19, 20, and 21 items accurately across removals without truncating at 20', async () => {
    for (const count of [19, 20, 21]) {
      const msg = `How much for ${Array.from({ length: count }, (_, i) => `1 IT-${String(i + 1).padStart(2, '0')}`).join(', ')}?`;
      const res1 = await routeWithDeterministicAgent(msg, [store], {});
      assert.ok(res1.answer.includes(`₹${(count * 100).toLocaleString('en-IN')}`), `Initial ${count}-item total wrong:\n${res1.answer}`);
      assert.equal(res1.nextQueryState.quotationState.items.length, count, `Expected all ${count} items retained in state`);

      const session = { id: `q_${count}` };
      applyStateUpdate(session, res1.nextQueryState, 'default', null);
      const res2 = await routeWithDeterministicAgent(`Remove IT-01.`, [store], { conversationState: session.conversationState });
      const expectedAfter = (count - 1) * 100;
      assert.ok(res2.answer.includes(`₹${expectedAfter.toLocaleString('en-IN')}`), `After removal on ${count} items expected ₹${expectedAfter}:\n${res2.answer}`);
    }
    assert.ok(MAX_QUOTATION_ITEMS >= 50);
  });
});

describe('v16 P1-1, P1-2, P1-3: Unified single-item state, recap questions & catalogue-refresh persistence', () => {
  it('supports single-item start -> add -> recap AND preserves quotation across live price update over HTTP', async () => {
    const cfgId = `v16-qt-${Date.now().toString(36)}`;
    const sourceName = 'Fan Sheet V16';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v16-qt-'));
    const adminHeaders = { 'Content-Type': 'application/json', 'X-Admin-Key': 'test-v16-admin-key' };
    const port = 43000 + Math.floor(Math.random() * 2000);
    const { child, base } = await startTempServer(port, tmpDir);
    let connId = null;

    try {
      await fetch(`${base}/api/admin/configs/${cfgId}/publish`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ config: { id: cfgId, businessName: 'V16 Fans', isDemo: true, status: 'published' } })
      });
      const csv1 = 'sku,name,price,stock\nF-01,Desk Fan,799,5\nF-02,Table Fan,249,2\n';
      const imp1 = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminHeaders,
        body: JSON.stringify({ configId: cfgId, sourceName, csvText: csv1, saveAsConnector: true, mode: 'replace' })
      })).json();
      connId = imp1.savedConnector.id;

      // P1-1: Single-product -> add -> recap!
      const s1 = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'qt_single', message: 'How much for 2 Desk Fans?' })
      })).json();
      assert.ok(s1.response.includes('₹1,598'), s1.response);

      const s2 = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'qt_single', message: 'Add 1 Table Fan.' })
      })).json();
      assert.ok(s2.response.includes('₹1,847'), `Expected ₹1,847 after adding Table Fan:\n${s2.response}`);

      // P1-2: Explicit recap questions!
      const s3 = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'qt_single', message: 'What is the total now?' })
      })).json();
      assert.ok(s3.response.includes('₹1,847'), `Expected ₹1,847 recap:\n${s3.response}`);

      // P1-3: Catalogue price update (Desk Fan ₹799 -> ₹999) preserves active quotation & revalidates!
      const csv2 = 'sku,name,price,stock\nF-01,Desk Fan,999,5\nF-02,Table Fan,249,2\n';
      await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminHeaders,
        body: JSON.stringify({ configId: cfgId, sourceName, csvText: csv2, saveAsConnector: true, mode: 'replace' })
      });

      const s4 = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'qt_single', message: 'Actually make it 3 Desk Fans.' })
      })).json();
      // 3*999 + 1*249 = 2997 + 249 = 3246
      assert.ok(s4.response.includes('₹3,246'), `Expected live-revalidated ₹3,246 after catalog refresh:\n${s4.response}`);

      // Clean up
      if (connId) await fetch(`${base}/api/admin/connectors/${connId}`, { method: 'DELETE', headers: { 'X-Admin-Key': 'test-v16-admin-key' } });
      await fetch(`${base}/api/admin/configs/${cfgId}`, { method: 'DELETE', headers: { 'X-Admin-Key': 'test-v16-admin-key' } });
    } finally {
      await stopChild(child);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
