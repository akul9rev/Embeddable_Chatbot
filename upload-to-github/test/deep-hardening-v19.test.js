'use strict';

/**
 * Permanent v19 deep endpoint-wide, auth, CSV sanitization & path-traversal regression suite.
 * Uses isolated fictional data only.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { parseCsvToRecords } = require('../backend/connectors/csv-connector');

async function startTempServer(port, storeDir) {
  const serverPath = path.join(__dirname, '..', 'backend', 'server.js');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      STORE_DIR: storeDir,
      ADMIN_API_KEY: 'v19-super-secret',
      BUSINESS_API_KEYS: JSON.stringify({ biz_a: 'v19-biz-a-key' }),
      CUSTOMER_TOKEN_SECRET: 'v19-cust-secret',
      LEAD_WEBHOOK_URL: 'https://example.invalid/webhook'
    },
    stdio: 'pipe'
  });
  const base = `http://127.0.0.1:${port}`;
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Server start timeout')), 9000);
    const poll = async () => {
      try { if ((await fetch(`${base}/api/health`)).ok) { clearTimeout(t); resolve(); return; } } catch {}
      setTimeout(poll, 120);
    };
    poll();
  });
  return { child, base };
}

describe('v19 Deep Hardening & Tenant Boundary Fixes', () => {
  it('CsvConnector sanitizes negative, non-finite, and formula-prefixed numeric fields while preserving valid prices and text labels', () => {
    const csv = [
      'sku,name,price,sellingPrice,stock,rating,phone,note',
      '001,Neg,-500,-12.5,-3,-4,+91-9876543210,In stock',
      '002,Inf,Infinity,-Infinity,NaN,Infinity,+1-555-0100,Check',
      '003,Formula,=CMD|x,+1+1,@SUM(1),2,0,Out of stock',
      '004,NegCurr,-₹500,₹799,In stock,4.5,0,Ok',
      '005,Good,250,199.5,4,4.8,0,Ready'
    ].join('\n');

    const rows = parseCsvToRecords(csv);
    assert.equal(rows.length, 5);

    // Leading-zero SKUs preserved as strings
    assert.equal(rows[0].sku, '001');
    // Negative numbers rejected to null
    assert.equal(rows[0].price, null);
    assert.equal(rows[0].sellingPrice, null);
    assert.equal(rows[0].stock, null);
    assert.equal(rows[0].rating, null);
    // Phone numbers untouched
    assert.equal(rows[0].phone, '+91-9876543210');

    // Non-finite numbers rejected to null
    assert.equal(rows[1].price, null);
    assert.equal(rows[1].sellingPrice, null);
    assert.equal(rows[1].stock, null);
    assert.equal(rows[1].rating, null);

    // Formula-prefix strings rejected to null
    assert.equal(rows[2].price, null);
    assert.equal(rows[2].sellingPrice, null);
    assert.equal(rows[2].stock, null);

    // Negative currency rejected, valid currency & textual stock label preserved
    assert.equal(rows[3].price, null);
    assert.equal(rows[3].sellingPrice, '₹799');
    assert.equal(rows[3].stock, 'In stock');

    // Valid values preserved accurately
    assert.equal(rows[4].price, 250);
    assert.equal(rows[4].sellingPrice, 199.5);
    assert.equal(rows[4].stock, 4);
    assert.equal(rows[4].rating, 4.8);
  });

  it('rejects path-traversal configIds with 400 across public & session routes, enforces 403 on scoped admin routes, hides global settings from scoped keys, and handles multibyte UTF-8 preview keys', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v19-'));
    const port = 49100 + Math.floor(Math.random() * 800);
    const { child, base } = await startTempServer(port, tmpDir);
    const bizAH = { 'Content-Type': 'application/json', 'X-Admin-Key': 'v19-biz-a-key' };
    const superH = { 'Content-Type': 'application/json', 'X-Admin-Key': 'v19-super-secret' };

    try {
      // Public & session path-traversal configIds must return 400 (not 200 coerced to default)
      const widgetBad = await fetch(`${base}/api/widget/config/..%2F..%2Fetc`);
      assert.equal(widgetBad.status, 400);

      const histGetBad = await fetch(`${base}/api/chat/history/sess1?configId=../../etc`);
      assert.equal(histGetBad.status, 400);

      const histDelBad = await fetch(`${base}/api/chat/history/sess1?configId=../../etc`, { method: 'DELETE' });
      assert.equal(histDelBad.status, 400);

      const leadBad = await fetch(`${base}/api/leads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: '../../etc', email: 'a@example.com', consentGiven: true })
      });
      assert.equal(leadBad.status, 400);

      const fbBad = await fetch(`${base}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: '../../etc', rating: 'up' })
      });
      assert.equal(fbBad.status, 400);

      // Scoped business key must get 403 on other tenant's export CSV, conversations & unanswered
      for (const route of [
        '/api/admin/leads/export.csv?configId=default',
        '/api/admin/conversations?configId=default',
        '/api/admin/unanswered?configId=default'
      ]) {
        const res = await fetch(`${base}${route}`, { headers: bizAH });
        assert.equal(res.status, 403, `Expected 403 for scoped key on ${route}`);
      }

      // Invalid configId on scoped admin export/conversations/unanswered returns 400
      for (const route of [
        '/api/admin/leads/export.csv?configId=../../etc',
        '/api/admin/conversations?configId=../../etc',
        '/api/admin/unanswered?configId=../../etc'
      ]) {
        const res = await fetch(`${base}${route}`, { headers: superH });
        assert.equal(res.status, 400, `Expected 400 for invalid configId on ${route}`);
      }

      // Scoped business key can still export its own CSV
      const ownCsv = await fetch(`${base}/api/admin/leads/export.csv?configId=biz_a`, { headers: bizAH });
      assert.equal(ownCsv.status, 200);
      assert.match(ownCsv.headers.get('content-type') || '', /text\/csv/i);

      // Global server settings (webhookConfigured, allowedOrigins, dailyAiCap) hidden from scoped keys
      const scopedSettings = await (await fetch(`${base}/api/admin/settings`, { headers: bizAH })).json();
      assert.equal(scopedSettings.success, true);
      assert.equal(scopedSettings.settings.role, 'business');
      assert.equal('webhookConfigured' in scopedSettings.settings, false);
      assert.equal('allowedOrigins' in scopedSettings.settings, false);
      assert.equal('dailyAiCap' in scopedSettings.settings, false);

      const superSettings = await (await fetch(`${base}/api/admin/settings`, { headers: superH })).json();
      assert.equal(superSettings.success, true);
      assert.equal(superSettings.settings.webhookConfigured, true);
      assert.ok('allowedOrigins' in superSettings.settings);

      // Multibyte UTF-8 X-Admin-Key on previewDraft path must never throw RangeError / 500
      const utf8KeyRes = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': encodeURIComponent('🔑🔑🔑🔑') },
        body: JSON.stringify({ message: 'Hello', configId: 'default', previewDraft: true })
      });
      assert.equal(utf8KeyRes.status, 200);
      const utf8KeyJson = await utf8KeyRes.json();
      assert.equal(utf8KeyJson.success, true);
    } finally {
      child.kill();
      await new Promise(r => child.once('exit', r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
