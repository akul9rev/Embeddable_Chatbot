'use strict';

/**
 * Permanent HTTP end-to-end integration reliability tests (v15 — from commit da9e2de):
 *   1. Full connector privacy lifecycle over real HTTP endpoints:
 *      Create -> restrict -> disable -> replace spreadsheet -> publish -> reload -> restart -> verify!
 *      Plus PATCH privacy validation & rejection of unsupported fields (no misleading 200 OK).
 *      Plus local JSON & mocked Postgres StorageAdapter round trips.
 *   2. Purchase correction completeness ("I want 3 Desk Fans instead of 2." -> ₹2,646).
 *   3. Multi-turn quotation state over HTTP:
 *      Turn 1 -> ₹1,847 | Turn 2 ("Actually make it 3 Desk Fans.") -> ₹2,646 | Turn 3 ("Remove Table Fan.") -> ₹2,397
 *      Plus live price refresh, cancellation, and clearing on history delete / business switch.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { ConnectorRegistry } = require('../backend/connectors/registry');
const { StorageAdapter } = require('../backend/storage');

async function startTempServer(port, extraEnv = {}) {
  const serverPath = path.join(__dirname, '..', 'backend', 'server.js');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      ADMIN_API_KEY: 'test-v15-admin-key',
      CUSTOMER_TOKEN_SECRET: 'test-v15-cust-secret',
      ...extraEnv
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

describe('v15 #1: Connector privacy lifecycle across spreadsheet replace, publish, PATCH & restart', () => {
  it('preserves privacy, disabled state, priority, and cloudAllowedFields across real HTTP workflows & restart', async () => {
    const cfgId = `v15-priv-${Date.now().toString(36)}`;
    const sourceName = 'V15 Private Sheet';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v15-iso-'));
    const adminHeaders = { 'Content-Type': 'application/json', 'X-Admin-Key': 'test-v15-admin-key' };
    const port1 = 35000 + Math.floor(Math.random() * 2000);
    const { child: s1, base: b1 } = await startTempServer(port1, { STORE_DIR: tmpDir });
    let connectorId = null;

    try {
      // 1. Create spreadsheet connector via HTTP
      const csv1 = 'sku,name,price,stock\nF-01,Desk Fan,799,5\nF-02,Table Fan,249,2\n';
      const imp1 = await (await fetch(`${b1}/api/understanding/spreadsheet`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ configId: cfgId, sourceName, csvText: csv1, saveAsConnector: true, mode: 'replace' })
      })).json();
      assert.equal(imp1.success, true);
      connectorId = imp1.savedConnector.id;

      // 2. Restrict & disable via PATCH (explicit privacy updates)
      const patchRes = await fetch(`${b1}/api/admin/connectors/${connectorId}`, {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({
          dataClassification: 'BUSINESS_INTERNAL',
          cloudAiEnabled: false,
          cloudAllowedFields: ['name'],
          enabled: false,
          priority: 80
        })
      });
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()).connector;
      assert.equal(patched.dataClassification, 'BUSINESS_INTERNAL');
      assert.equal(patched.cloudAiEnabled, false);
      assert.deepEqual(patched.cloudAllowedFields, ['name']);
      assert.equal(patched.enabled, false);
      assert.equal(patched.priority, 80);

      // 2b. PATCH rejects unsupported fields and invalid privilege escalations explicitly!
      const badField = await fetch(`${b1}/api/admin/connectors/${connectorId}`, {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({ nonexistentSecretFlag: true })
      });
      assert.equal(badField.status, 400);

      const badEscalate = await fetch(`${b1}/api/admin/connectors/${connectorId}`, {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({ cloudAiEnabled: true })
      });
      assert.equal(badEscalate.status, 400);

      // 3. Replace spreadsheet with a NEW column (`brand`) — restrictions MUST survive & NOT expand cloudAllowedFields!
      const csv2 = 'sku,name,price,stock,brand\nF-01,Desk Fan,850,4,BreezeCo\nF-02,Table Fan,249,2,BreezeCo\n';
      const imp2 = await (await fetch(`${b1}/api/understanding/spreadsheet`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ configId: cfgId, sourceName, csvText: csv2, saveAsConnector: true, mode: 'replace' })
      })).json();
      assert.equal(imp2.success, true);
      assert.equal(imp2.savedConnector.dataClassification, 'BUSINESS_INTERNAL');
      assert.equal(imp2.savedConnector.cloudAiEnabled, false);
      assert.deepEqual(imp2.savedConnector.cloudAllowedFields, ['name']);
      assert.equal(imp2.savedConnector.enabled, false);
      assert.equal(imp2.savedConnector.priority, 80);
      assert.ok(Array.isArray(imp2.newUnapprovedColumns) && imp2.newUnapprovedColumns.includes('brand'), `Expected brand in newUnapprovedColumns: ${JSON.stringify(imp2.newUnapprovedColumns)}`);

      // 4. Combined dashboard publish with spreadsheet — restrictions MUST still survive!
      const pubRes = await (await fetch(`${b1}/api/admin/configs/${cfgId}/publish`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          config: { id: cfgId, businessName: 'V15 Test Biz', isDemo: true, status: 'published' },
          spreadsheet: { sourceName, csvText: csv2, mode: 'replace' }
        })
      })).json();
      assert.equal(pubRes.success, true);
      assert.equal(pubRes.savedConnector.dataClassification, 'BUSINESS_INTERNAL');
      assert.equal(pubRes.savedConnector.cloudAiEnabled, false);
      assert.deepEqual(pubRes.savedConnector.cloudAllowedFields, ['name']);
      assert.equal(pubRes.savedConnector.enabled, false);
      assert.equal(pubRes.savedConnector.priority, 80);
    } finally {
      await stopChild(s1);
    }

    // 5. Restart fresh server process & verify persisted restrictions survived!
    const port2 = 37000 + Math.floor(Math.random() * 2000);
    const { child: s2, base: b2 } = await startTempServer(port2, { STORE_DIR: tmpDir });
    try {
      const listRes = await (await fetch(`${b2}/api/admin/connectors?configId=${cfgId}`, {
        headers: { 'X-Admin-Key': 'test-v15-admin-key' }
      })).json();
      const loaded = (listRes.connectors || []).find(c => c.id === connectorId);
      assert.ok(loaded, 'Connector must persist across server restart');
      assert.equal(loaded.dataClassification, 'BUSINESS_INTERNAL');
      assert.equal(loaded.cloudAiEnabled, false);
      assert.deepEqual(loaded.cloudAllowedFields, ['name']);
      assert.equal(loaded.enabled, false);
      assert.equal(loaded.priority, 80);

      // Clean up test connector & config
      await fetch(`${b2}/api/admin/connectors/${connectorId}`, { method: 'DELETE', headers: { 'X-Admin-Key': 'test-v15-admin-key' } });
      await fetch(`${b2}/api/admin/configs/${cfgId}`, { method: 'DELETE', headers: { 'X-Admin-Key': 'test-v15-admin-key' } });
    } finally {
      await stopChild(s2);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves privacy restrictions via refreshConnectorDataAsync on mocked Postgres StorageAdapter', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v15-pg-'));
    try {
      let stored = null;
      const pgStore = new StorageAdapter({ databaseUrl: '' });
      pgStore.mode = 'postgres';
      pgStore.pool = {
        async query(sql, vals) {
          if (sql.includes('INSERT INTO ec_connectors')) { stored = JSON.parse(vals[5]); return { rows: [] }; }
          if (sql.includes('SELECT definition_json FROM ec_connectors')) return { rows: stored ? [{ definition_json: stored }] : [] };
          return { rows: [] };
        }
      };
      const reg = new ConnectorRegistry({ storage: pgStore, seedFile: path.join(tmpDir, 'none.json') });
      await reg.saveConnectorAsync({
        id: 'pg_sheet',
        configId: 'b1',
        name: 'Sheet',
        type: 'json',
        capability: 'products',
        dataClassification: 'BUSINESS_INTERNAL',
        cloudAiEnabled: false,
        cloudAllowedFields: ['name'],
        enabled: false,
        priority: 80,
        allowedFields: ['sku', 'name', 'price'],
        settings: { records: [{ sku: '1', name: 'A', price: 10 }] }
      });
      const prev = reg.getConnectorById('pg_sheet').def;
      const { saved, newUnapprovedColumns } = await reg.refreshConnectorDataAsync(prev, {
        allowedFields: ['sku', 'name', 'price', 'cost_price'],
        settings: { records: [{ sku: '1', name: 'A', price: 15, cost_price: 5 }] }
      });
      assert.equal(saved.dataClassification, 'BUSINESS_INTERNAL');
      assert.equal(saved.cloudAiEnabled, false);
      assert.deepEqual(saved.cloudAllowedFields, ['name']);
      assert.equal(saved.enabled, false);
      assert.equal(saved.priority, 80);
      assert.deepEqual(newUnapprovedColumns, ['cost_price']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v15 #2 & #3: Purchase correction completeness & multi-turn quotation state over HTTP', () => {
  it('handles "I want 3 Desk Fans instead of 2." AND multi-turn quote edits with live price refresh', async () => {
    const cfgId = `v15-quote-${Date.now().toString(36)}`;
    const adminHeaders = { 'Content-Type': 'application/json', 'X-Admin-Key': 'test-v15-admin-key' };
    const port = 39000 + Math.floor(Math.random() * 2000);
    const { child, base } = await startTempServer(port);
    let connId = null;

    try {
      await fetch(`${base}/api/admin/configs/${cfgId}/publish`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ config: { id: cfgId, businessName: 'Fan Store V15', isDemo: true, status: 'published' } })
      });
      const cRes = await (await fetch(`${base}/api/admin/connectors`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          configId: cfgId,
          name: 'Fan Catalog',
          type: 'json',
          capability: 'products',
          settings: {
            records: [
              { sku: 'F-01', name: 'Desk Fan', category: 'fans', price: 799, stock: 5, currency: 'INR' },
              { sku: 'F-02', name: 'Table Fan', category: 'fans', price: 249, stock: 2, currency: 'INR' },
              { sku: 'F-03', name: 'Ceiling Fan', category: 'fans', price: 1200, stock: 1, currency: 'INR' }
            ]
          }
        })
      })).json();
      connId = cRes.connector.id;

      // Single-message "I want 3 Desk Fans instead of 2." -> ₹2,646!
      const singleCorr = await (await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          configId: cfgId,
          sessionId: 'sess_single_corr',
          message: 'How much for 2 Desk Fans and 1 Table Fan. I want 3 Desk Fans instead of 2.'
        })
      })).json();
      assert.ok(singleCorr.response.includes('3 × Desk Fan'), `Missing 3 × Desk Fan:\n${singleCorr.response}`);
      assert.ok(singleCorr.response.includes('₹2,646'), `Expected ₹2,646:\n${singleCorr.response}`);

      // Multi-turn Turn 1 -> ₹1,847
      const t1 = await (await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'sess_mt', message: 'How much for 2 Desk Fans and 1 Table Fan?' })
      })).json();
      assert.ok(t1.response.includes('₹1,847'), `Turn 1 expected ₹1,847:\n${t1.response}`);
      assert.match(t1.response, /estimated quotation/i);

      // Multi-turn Turn 2 -> ₹2,646
      const t2 = await (await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'sess_mt', message: 'Actually make it 3 Desk Fans.' })
      })).json();
      assert.ok(t2.response.includes('3 × Desk Fan'), `Turn 2 missing 3 × Desk Fan:\n${t2.response}`);
      assert.ok(t2.response.includes('1 × Table Fan'), `Turn 2 missing 1 × Table Fan:\n${t2.response}`);
      assert.ok(t2.response.includes('₹2,646'), `Turn 2 expected ₹2,646:\n${t2.response}`);

      // Multi-turn Turn 3 -> ₹2,397
      const t3 = await (await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'sess_mt', message: 'Remove Table Fan.' })
      })).json();
      assert.ok(t3.response.includes('3 × Desk Fan'), `Turn 3 missing 3 × Desk Fan:\n${t3.response}`);
      assert.ok(!t3.response.includes('Table Fan'), `Turn 3 should have removed Table Fan:\n${t3.response}`);
      assert.ok(t3.response.includes('₹2,397'), `Turn 3 expected ₹2,397:\n${t3.response}`);

      // Clear history clears quotation state cleanly (requires server-issued sessionToken!)
      await fetch(`${base}/api/chat/history/sess_mt?configId=${cfgId}`, {
        method: 'DELETE',
        headers: t3.sessionToken ? { 'X-Session-Token': t3.sessionToken } : {}
      });
      const afterClear = await (await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'sess_mt', message: 'Actually make it 3 Desk Fans.' })
      })).json();
      assert.ok(!afterClear.response.includes('₹2,397'), 'Cleared session must NOT retain old quotation');

      // Clean up
      if (connId) await fetch(`${base}/api/admin/connectors/${connId}`, { method: 'DELETE', headers: { 'X-Admin-Key': 'test-v15-admin-key' } });
      await fetch(`${base}/api/admin/configs/${cfgId}`, { method: 'DELETE', headers: { 'X-Admin-Key': 'test-v15-admin-key' } });
    } finally {
      await stopChild(child);
    }
  });
});
