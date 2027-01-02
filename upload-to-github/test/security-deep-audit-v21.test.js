'use strict';

/**
 * Permanent v21 deep security regression suite covering real exploits found in live audit:
 *   1. SSRF bypass via `_allowPrivateInTest` stripped from HTTP & ConnectorRegistry.
 *   2. Secret exfiltration via `apiKeyEnv` (ADMIN_API_KEY, DATABASE_URL, etc.) & unsafe `authHeader` blocked.
 *   3. Platform DB hijack via `connectionStringEnv: "DATABASE_URL"` blocked on connectors & schema discovery.
 *   4. Cross-tenant `data/store/` file read & symlink escape blocked in `resolveSafeLocalPath()`,
 *      and `filePath` / raw `connectionString` restricted to superadmin over HTTP.
 *   5. Host header injection, `Vary: Host`, invalid `configId` on `/embed.js` & `/embed-frame`,
 *      and `X-Frame-Options: SAMEORIGIN` (removed only on `/embed-frame`).
 *   6. Brute-force lockout (`429`) after repeated failed `X-Admin-Key` attempts (reset on valid login).
 *   7. Webhook/email SSRF blocking in `notifications.js`.
 *   8. Strict 2-part HMAC token check in `customer-auth.js`.
 *   9. `privacyPolicyUrl` sanitized against `javascript:` XSS in `widget/embeddable-chatbot.js`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { resolveSafeLocalPath, ALLOWED_DATA_ROOT } = require('../backend/connectors/json-connector');
const { RestApiConnector } = require('../backend/connectors/rest-api-connector');
const { PostgresConnector } = require('../backend/connectors/postgres-connector');
const { ConnectorRegistry } = require('../backend/connectors/registry');
const { notifyLeadWebhook, notifyLeadEmail } = require('../backend/notifications');
const { signCustomerToken, verifyCustomerToken } = require('../backend/agent/customer-auth');

async function startTempServer(port, storeDir, extraEnv = {}) {
  const serverPath = path.join(__dirname, '..', 'backend', 'server.js');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      STORE_DIR: storeDir,
      ADMIN_API_KEY: 'v21-super-secret',
      BUSINESS_API_KEYS: JSON.stringify({ biz_a: 'v21-biz-a-key' }),
      CUSTOMER_TOKEN_SECRET: 'v21-cust-secret',
      ...extraEnv
    },
    stdio: 'pipe'
  });
  let stderrBuf = '';
  child.stderr.on('data', d => { stderrBuf += d.toString(); });
  const base = `http://127.0.0.1:${port}`;
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Server timeout${stderrBuf ? `: ${stderrBuf}` : ''}`)), 12000);
    const poll = async () => {
      try { if ((await fetch(`${base}/api/health`)).ok) { clearTimeout(t); resolve(); return; } } catch {}
      setTimeout(poll, 100);
    };
    child.once('exit', code => {
      clearTimeout(t);
      reject(new Error(`Server exited early (${code})${stderrBuf ? `: ${stderrBuf}` : ''}`));
    });
    poll();
  });
  return { child, base };
}

describe('v21 Deep Security Audit Fixes', () => {
  it('blocks data/store/ reads and strips internal _allowPrivateInTest hooks in ConnectorRegistry', () => {
    assert.throws(() => resolveSafeLocalPath('store/leads.json'), /internal platform store/i);
    assert.throws(() => resolveSafeLocalPath('store/connectors.json'), /internal platform store/i);
    assert.ok(resolveSafeLocalPath('demo-datasets/noir-vogue-products.json').startsWith(ALLOWED_DATA_ROOT));

    const reg = new ConnectorRegistry({ connectorsFile: path.join(os.tmpdir(), `ec-reg-${Date.now()}.json`) });
    const def = reg.buildCleanConnectorDef({
      id: 'c1',
      configId: 'biz_a',
      type: 'rest-api',
      settings: {
        endpoint: 'https://api.example.com/items',
        _allowPrivateInTest: true,
        _fetchFn: () => {},
        nested: { _secret: true, ok: 1 }
      }
    });
    assert.equal('_allowPrivateInTest' in def.settings, false);
    assert.equal('_fetchFn' in def.settings, false);
    assert.equal('_secret' in def.settings.nested, false);
    assert.equal(def.settings.nested.ok, 1);
  });

  it('blocks disallowed env vars in RestApiConnector & PostgresConnector, unsafe headers, webhook SSRF, and malformed customer tokens', async () => {
    const prevAdmin = process.env.ADMIN_API_KEY;
    const prevExt = process.env.CONNECTOR_API_KEY_DEMO;
    process.env.ADMIN_API_KEY = 'do-not-leak';
    process.env.CONNECTOR_API_KEY_DEMO = 'allowed-demo-key';
    try {
      const badRest = new RestApiConnector({
        id: 'r1', configId: 'biz_a',
        settings: { endpoint: 'https://api.example.com', apiKeyEnv: 'ADMIN_API_KEY' }
      });
      assert.throws(() => badRest.buildHeaders(), /Disallowed apiKeyEnv/i);

      const badHdr = new RestApiConnector({
        id: 'r2', configId: 'biz_a',
        settings: { endpoint: 'https://api.example.com', apiKeyEnv: 'CONNECTOR_API_KEY_DEMO', authHeader: 'Host' }
      });
      assert.throws(() => badHdr.buildHeaders(), /forbidden authHeader/i);

      const goodRest = new RestApiConnector({
        id: 'r3', configId: 'biz_a',
        settings: { endpoint: 'https://api.example.com', apiKeyEnv: 'CONNECTOR_API_KEY_DEMO' }
      });
      assert.equal(goodRest.buildHeaders().Authorization, 'Bearer allowed-demo-key');

      const badPg = new PostgresConnector({
        id: 'p1', configId: 'biz_a',
        settings: { connectionStringEnv: 'DATABASE_URL' }
      });
      assert.throws(() => badPg.getConnectionString(), /Disallowed connectionStringEnv/i);
    } finally {
      if (prevAdmin === undefined) delete process.env.ADMIN_API_KEY; else process.env.ADMIN_API_KEY = prevAdmin;
      if (prevExt === undefined) delete process.env.CONNECTOR_API_KEY_DEMO; else process.env.CONNECTOR_API_KEY_DEMO = prevExt;
    }

    // Webhook & email SSRF blocking against localhost/metadata
    const whRes = await notifyLeadWebhook(
      { id: 'l1', configId: 'default', name: 'A', email: 'a@example.com' },
      { webhookUrl: 'http://127.0.0.1:1/hook', enforceSsrf: true, noDelay: true }
    );
    assert.equal(whRes.sent, false);
    assert.equal(whRes.reason, 'blocked_host');

    const emRes = await notifyLeadEmail(
      { id: 'l1', configId: 'default', name: 'A', email: 'a@example.com' },
      { emailApiKey: 'k', from: 'a@example.com', to: 'b@example.com', emailEndpoint: 'http://169.254.169.254/latest', enforceSsrf: true, noDelay: true }
    );
    assert.equal(emRes.sent, false);
    assert.equal(emRes.reason, 'blocked_host');

    // Strict 2-part HMAC token check
    const tok = signCustomerToken({ configId: 'biz_a', customerId: 'cust_1' }, 'sec');
    assert.equal(verifyCustomerToken(tok, 'biz_a', 'sec').customerId, 'cust_1');
    assert.equal(verifyCustomerToken(`${tok}.extra`, 'biz_a', 'sec'), null);

    // Widget sanitizes privacyPolicyUrl against javascript: XSS
    const widgetSrc = fs.readFileSync(path.join(__dirname, '..', 'widget', 'embeddable-chatbot.js'), 'utf8');
    assert.match(widgetSrc, /cfg\.privacyPolicyUrl\s*&&\s*sanitizeUrl\(cfg\.privacyPolicyUrl\)/);
  });

  it('enforces all HTTP security guards end-to-end (SSRF hooks, env exfil, filePath, DB hijack, embed Host header, X-Frame-Options, auth lockout)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v21-'));
    const port = 48500 + Math.floor(Math.random() * 600);
    const { child, base } = await startTempServer(port, tmpDir, { ALLOWED_PUBLIC_HOSTS: `127.0.0.1:${port},localhost:${port}` });
    const bizH = { 'Content-Type': 'application/json', 'X-Admin-Key': 'v21-biz-a-key' };

    try {
      // 1. _allowPrivateInTest stripped on POST -> testing localhost URL MUST fail (SSRF blocked!)
      const c1 = await (await fetch(`${base}/api/admin/connectors`, {
        method: 'POST', headers: bizH,
        body: JSON.stringify({ configId: 'biz_a', name: 'SsrfTry', type: 'rest-api', capability: 'products', settings: { endpoint: `${base}/api/health`, _allowPrivateInTest: true } })
      })).json();
      assert.equal(c1.success, true);
      const t1 = await (await fetch(`${base}/api/admin/connectors/${c1.connector.id}/test`, { method: 'POST', headers: bizH })).json();
      assert.equal(t1.ok, false, 'SSRF via _allowPrivateInTest must be blocked');

      // 2. apiKeyEnv=ADMIN_API_KEY rejected with 400
      const c2 = await fetch(`${base}/api/admin/connectors`, {
        method: 'POST', headers: bizH,
        body: JSON.stringify({ configId: 'biz_a', name: 'Leak', type: 'rest-api', capability: 'products', settings: { endpoint: 'https://api.example.com', apiKeyEnv: 'ADMIN_API_KEY' } })
      });
      assert.equal(c2.status, 400);

      // 3. Disallowed authHeader=Cookie rejected with 400
      const cHdr = await fetch(`${base}/api/admin/connectors`, {
        method: 'POST', headers: bizH,
        body: JSON.stringify({ configId: 'biz_a', name: 'BadHdr', type: 'rest-api', capability: 'products', settings: { endpoint: 'https://api.example.com', authHeader: 'Cookie' } })
      });
      assert.equal(cHdr.status, 400);

      // 4. Scoped business key cannot supply filePath or raw connectionString
      const c3 = await fetch(`${base}/api/admin/connectors`, {
        method: 'POST', headers: bizH,
        body: JSON.stringify({ configId: 'biz_a', name: 'StoreRead', type: 'json', capability: 'products', settings: { filePath: 'store/leads.json' } })
      });
      assert.equal(c3.status, 403);

      const c4 = await fetch(`${base}/api/admin/connectors`, {
        method: 'POST', headers: bizH,
        body: JSON.stringify({ configId: 'biz_a', name: 'DbHijack', type: 'postgres', capability: 'products', allowedFields: ['id'], settings: { allowedTables: ['ec_leads'], table: 'ec_leads', connectionStringEnv: 'DATABASE_URL' } })
      });
      assert.equal(c4.status, 400);

      const disc = await fetch(`${base}/api/understanding/schema/discover`, {
        method: 'POST', headers: bizH,
        body: JSON.stringify({ configId: 'biz_a', connectionStringEnv: 'DATABASE_URL' })
      });
      assert.equal(disc.status, 400);

      // 5. Host header injection blocked & invalid configId rejected on /embed.js & /embed-frame
      const evilEmbed = await new Promise(resolve => {
        http.get({ hostname: '127.0.0.1', port, path: '/embed.js?config=default', headers: { Host: 'evil.example' } }, r => {
          let d = ''; r.on('data', c => d += c); r.on('end', () => resolve({ status: r.statusCode, hasEvil: d.includes('evil.example') }));
        });
      });
      assert.equal(evilEmbed.status, 400);
      assert.equal(evilEmbed.hasEvil, false);

      assert.equal((await fetch(`${base}/embed.js?config=../../etc`)).status, 400);
      assert.equal((await fetch(`${base}/embed-frame?config=../../etc`)).status, 400);

      const goodEmbed = await fetch(`${base}/embed.js?config=default`);
      assert.equal(goodEmbed.status, 200);
      assert.match(goodEmbed.headers.get('vary') || '', /Host/i);

      // 6. X-Frame-Options SAMEORIGIN on /dashboard, removed on /embed-frame
      const dashRes = await fetch(`${base}/dashboard`);
      assert.equal(dashRes.headers.get('x-frame-options'), 'SAMEORIGIN');
      const frameRes = await fetch(`${base}/embed-frame?config=default`);
      assert.equal(frameRes.status, 200);
      assert.equal(frameRes.headers.get('x-frame-options'), null);

      // 7. Brute-force admin auth lockout (429 after 20 failures)
      let status21 = 0;
      for (let i = 0; i < 21; i += 1) {
        status21 = (await fetch(`${base}/api/admin/configs`, { headers: { 'X-Admin-Key': `wrong-key-${i}` } })).status;
      }
      assert.equal(status21, 429);
    } finally {
      child.kill();
      await new Promise(r => child.once('exit', r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
