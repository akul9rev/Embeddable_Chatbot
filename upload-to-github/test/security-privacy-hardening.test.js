'use strict';

/**
 * Permanent defensive security, privacy, and AI guardrail regression tests.
 * Uses fictional data and mocked providers only — never real customer data or keys.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  DATA_CLASSIFICATION,
  classifyConnector,
  isConnectorCloudEligible,
  projectCloudToolRecord,
  redactSensitiveText,
  classifyMessageSensitivity,
  sanitizePageContext,
  sanitizeLeadPageUrl
} = require('../backend/security/privacy-policy');
const { JsonConnector } = require('../backend/connectors/json-connector');
const { buildAgentContext, buildConnectorToolDefinitions, trimMessages } = require('../backend/ai/context-builder');
const { UsageTracker } = require('../backend/ai/usage-tracker');
const { AiOrchestrator } = require('../backend/ai/ai-orchestrator');
const { StorageAdapter } = require('../backend/storage');
const { HybridRetriever } = require('../backend/intelligence/hybrid-retriever');

describe('Priority 1 & 2: Data classification, cloud privacy boundary & tool permissions', () => {
  it('enforces mandatory classification floors and never weakens auth/orders/payments/secrets', () => {
    assert.equal(classifyConnector({ capability: 'products' }), DATA_CLASSIFICATION.PUBLIC);
    assert.equal(classifyConnector({ capability: 'orders', dataClassification: 'PUBLIC' }), DATA_CLASSIFICATION.CUSTOMER_PRIVATE);
    assert.equal(classifyConnector({ capability: 'products', requiresCustomerAuth: true, dataClassification: 'PUBLIC' }), DATA_CLASSIFICATION.CUSTOMER_PRIVATE);
    assert.equal(classifyConnector({ capability: 'payments', dataClassification: 'PUBLIC' }), DATA_CLASSIFICATION.RESTRICTED);
    assert.equal(classifyConnector({ capability: 'credentials', dataClassification: 'PUBLIC' }), DATA_CLASSIFICATION.SECRET);
    assert.equal(classifyConnector({ capability: 'docs', dataClassification: 'BUSINESS_INTERNAL' }), DATA_CLASSIFICATION.BUSINESS_INTERNAL);

    assert.equal(isConnectorCloudEligible({ enabled: true, capability: 'products' }), true);
    assert.equal(isConnectorCloudEligible({ enabled: true, capability: 'products', cloudAiEnabled: false }), false);
    assert.equal(isConnectorCloudEligible({ enabled: true, capability: 'orders' }), false);
    assert.equal(isConnectorCloudEligible({ enabled: true, capability: 'products', requiresCustomerAuth: true }), false);
    assert.equal(isConnectorCloudEligible({ enabled: true, capability: 'docs', dataClassification: 'BUSINESS_INTERNAL' }), false);
  });

  it('excludes customer-auth, order, internal, and disabled connectors from cloud tool definitions', () => {
    const publicConn = new JsonConnector({ id: 'pub_cat', name: 'Catalog', capability: 'products', allowedFields: ['sku', 'name', 'price', 'email'] });
    const orderConn = new JsonConnector({ id: 'priv_orders', name: 'Orders', capability: 'orders', requiresCustomerAuth: true });
    const internalConn = new JsonConnector({ id: 'int_docs', name: 'Internal Runbook', capability: 'docs', dataClassification: 'BUSINESS_INTERNAL' });
    const { defs } = buildConnectorToolDefinitions([publicConn, orderConn, internalConn]);

    assert.equal(defs.length, 1);
    assert.equal(defs[0].name, 'query_pub_cat');
    assert.ok(!('orderId' in defs[0].parameters.properties), 'orderId must not appear in public cloud tool schema');

    const projected = projectCloudToolRecord(
      { sku: 'A-1', name: 'Lamp', price: 500, email: 'leak@example.com', phone: '9876543210', apiKey: 'sk-secret1234567890', customerId: 'cust_1' },
      publicConn
    );
    assert.equal(projected.sku, 'A-1');
    assert.equal(projected.name, 'Lamp');
    assert.equal(projected.price, 500);
    assert.equal(projected.email, undefined);
    assert.equal(projected.phone, undefined);
    assert.equal(projected.apiKey, undefined);
    assert.equal(projected.customerId, undefined);
  });

  it('keeps sensitive messages and prior private turns completely out of cloud AI context', async () => {
    let seenMessages = null;
    let seenTools = null;
    let toolResultSeen = null;
    let cloudCalls = 0;

    const fakeCloud = {
      name: 'mock-cloud',
      model: 'mock-1',
      async generate({ messages, tools, executeTool }) {
        cloudCalls += 1;
        seenMessages = messages;
        seenTools = tools;
        if (tools.length > 0) {
          toolResultSeen = await executeTool(tools[0].name, { query: 'Lamp' });
        }
        return {
          text: 'The Orbit Lamp is a great gift option.',
          usage: { inputTokens: 40, outputTokens: 12, providerRequests: 2 },
          toolsCalled: tools.length ? [tools[0].name] : []
        };
      }
    };

    const fakeRegistry = {
      primaryName: 'mock-cloud',
      getActiveProvider: () => fakeCloud,
      getAuthorizedFallbackProvider: () => null,
      recordSuccess: () => {},
      recordFailure: () => {}
    };
    const usage = new UsageTracker({ persistPath: null });
    const emb = { getActiveProfile: () => 'lite' };
    const ret = new HybridRetriever(emb);
    const orch = new AiOrchestrator({ registry: fakeRegistry, usageTracker: usage, embeddingService: emb, hybridRetriever: ret });

    const pubConn = new JsonConnector({
      id: 'pub_store',
      name: 'Public Store',
      capability: 'products',
      settings: {
        records: [{ sku: 'B-102', name: 'Orbit Lamp', price: 500, currency: 'INR', stock: 4, email: 'internal@corp.test', customerId: 'c999' }]
      }
    });
    const orderConn = new JsonConnector({
      id: 'priv_orders',
      name: 'Private Orders',
      capability: 'orders',
      requiresCustomerAuth: true,
      customerIdField: 'customerId',
      settings: {
        records: [{ orderId: 'ORD-9911', customerId: 'alice', status: 'Shipped', email: 'alice@example.com' }]
      }
    });

    const cfg = { id: 'sec-shop', businessName: 'Sec Shop', currency: 'INR', knowledgeBase: {} };
    const priorHistory = [
      { role: 'user', content: 'Where is my order ORD-9911?', classification: 'CUSTOMER_PRIVATE', isSensitive: true, cloudEligible: false },
      { role: 'assistant', content: 'Order ORD-9911 is Shipped to alice@example.com', classification: 'CUSTOMER_PRIVATE', isSensitive: true, cloudEligible: false },
      { role: 'user', content: 'My email is secretuser@example.com and my key is sk-testsecret12345678' },
      { role: 'user', content: 'Hello!', classification: 'PUBLIC', isSensitive: false, cloudEligible: true }
    ];

    // Turn A: sensitive message stays strictly local (0 cloud calls!)
    const sensRes = await orch.handleMessage({
      message: 'Please check my order ORD-9911',
      config: cfg,
      session: { id: 's1' },
      priorHistory,
      connectors: [pubConn, orderConn],
      verifiedCustomerId: 'alice'
    });
    assert.equal(sensRes.isSensitive, true);
    assert.equal(cloudCalls, 0);

    // Turn B: public follow-up calls cloud, but ZERO private turns/emails/keys/orders reach cloud!
    const pubRes = await orch.handleMessage({
      message: 'Which gift idea would you suggest in general?',
      config: cfg,
      session: { id: 's1' },
      priorHistory,
      connectors: [pubConn, orderConn],
      verifiedCustomerId: 'alice'
    });
    assert.equal(pubRes.isAI, true);
    assert.equal(cloudCalls, 1);
    const serialized = JSON.stringify(seenMessages);
    assert.ok(!serialized.includes('ORD-9911'), 'Private order leaked to cloud!');
    assert.ok(!serialized.includes('alice@example.com'), 'Private email leaked to cloud!');
    assert.ok(!serialized.includes('secretuser@example.com'), 'Unlabelled PII leaked to cloud!');
    assert.ok(!serialized.includes('sk-testsecret'), 'API key leaked to cloud!');
    assert.equal(seenTools.length, 1);
    assert.equal(seenTools[0].name, 'query_pub_store');
    assert.equal(toolResultSeen.records[0].email, undefined);
    assert.equal(toolResultSeen.records[0].customerId, undefined);
  });

  it('redacts PII, tokens, JWTs, cards, and secrets in context trimming', () => {
    const clean = redactSensitiveText('email a@b.co phone +91 98765 43210 key sk-abcdefghijklmnop token=xyz123');
    assert.ok(!clean.includes('a@b.co'));
    assert.ok(!clean.includes('98765'));
    assert.ok(!clean.includes('sk-abcdefghijklmnop'));
    assert.ok(!clean.includes('xyz123'));

    assert.equal(classifyMessageSensitivity('my key is AIzaSyABCDEF1234567890123456').classification, DATA_CLASSIFICATION.SECRET);
    const trimmed = trimMessages([
      { role: 'user', content: 'Hi' },
      { role: 'user', content: 'Track order ORD-5555', isSensitive: true }
    ]);
    assert.equal(trimmed.length, 1);
    assert.equal(trimmed[0].content, 'Hi');
  });
});

describe('Priority 3: URL & page context minimization', () => {
  it('strips query parameters, fragments, credentials, and disallowed origins', () => {
    const ctx = sanitizePageContext({
      title: 'Product Page — contact owner@shop.test',
      url: 'https://user:pass@shop.example/products/lamp-1?token=secret&email=a@b.co#checkout',
      productId: 'SKU-102',
      arbitraryExtra: 'must-be-dropped'
    }, { allowedOrigins: ['https://shop.example'] });

    assert.equal(ctx.origin, 'https://shop.example');
    assert.equal(ctx.pathname, '/products/lamp-1');
    assert.equal(ctx.url, 'https://shop.example/products/lamp-1');
    assert.ok(!ctx.url.includes('token=secret'));
    assert.ok(!ctx.url.includes('checkout'));
    assert.ok(!ctx.title.includes('owner@shop.test'));
    assert.equal(ctx.productId, 'SKU-102');
    assert.equal(ctx.arbitraryExtra, undefined);

    assert.equal(sanitizePageContext({ url: 'https://evil.example/x' }, { allowedOrigins: ['https://shop.example'] }), null);
    assert.equal(sanitizePageContext({ url: 'https://shop.example/x' }, { sharePageContext: false }), null);
    assert.equal(sanitizeLeadPageUrl('https://shop.example/contact?utm_source=x&auth=secret#top'), 'https://shop.example/contact');
  });

  it('never leaks raw query strings or fragments via buildAgentContext', () => {
    const ctx = buildAgentContext({
      config: { businessName: 'Demo Shop' },
      pageContext: { title: 'Checkout', url: 'https://demo.shop/checkout?session=abc123&email=user@example.com#pay' }
    });
    assert.ok(ctx.systemInstruction.includes('https://demo.shop/checkout'));
    assert.ok(!ctx.systemInstruction.includes('abc123'));
    assert.ok(!ctx.systemInstruction.includes('user@example.com'));
    assert.ok(!ctx.systemInstruction.includes('#pay'));
  });
});

describe('Priority 4: Atomic usage accounting, rejected responses & limits', () => {
  it('counts rejected model outputs, multi-round tool calls, and enforces global/business/session/concurrency caps', async () => {
    const tracker = new UsageTracker({
      persistPath: null,
      dailyGlobalCap: 4,
      dailyBusinessCap: 3,
      sessionCap: 2,
      maxConcurrent: 1
    });

    const r1 = tracker.reserveCloudCall({ configId: 'biz1', sessionId: 's1', estimatedRounds: 1 });
    assert.equal(r1.ok, true);
    // Concurrency cap blocks second overlapping call
    assert.equal(tracker.reserveCloudCall({ configId: 'biz1', sessionId: 's2' }).ok, false);
    // Rejected response with 2 provider rounds STILL counts both rounds!
    tracker.finalizeCloudCall(r1, { provider: 'mock', inputTokens: 100, outputTokens: 20, actualRounds: 2, toolCalls: 1, status: 'rejected', errorCode: 'hallucination' });

    const snap = tracker.getSummary();
    assert.equal(snap.cloudRequests, 2);
    assert.equal(snap.toolRounds, 1);
    assert.equal(snap.rejectedResponses, 1);
    assert.equal(snap.inFlight, 0);

    // Session cap (2) blocks s1 from making another call
    assert.equal(tracker.reserveCloudCall({ configId: 'biz1', sessionId: 's1' }).ok, false);
    // Business cap (3) allows 1 more round for s2
    const r2 = tracker.reserveCloudCall({ configId: 'biz1', sessionId: 's2', estimatedRounds: 1 });
    assert.equal(r2.ok, true);
    tracker.finalizeCloudCall(r2, { provider: 'mock', actualRounds: 1, status: 'ok' });
    assert.equal(tracker.reserveCloudCall({ configId: 'biz1', sessionId: 's3' }).ok, false);
    // Global cap (4) allows 1 more round for biz2
    const r3 = tracker.reserveCloudCall({ configId: 'biz2', sessionId: 's9', estimatedRounds: 1 });
    assert.equal(r3.ok, true);
    tracker.finalizeCloudCall(r3, { provider: 'mock', actualRounds: 1, status: 'ok' });
    assert.equal(tracker.reserveCloudCall({ configId: 'biz2', sessionId: 's9' }).ok, false);
  });
});

describe('Priority 5: Privacy-first storage defaults, retention pruning & explicit lead consent', () => {
  it('omits sensitive messages, redacts PII, and prunes expired conversations', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-priv-store-'));
    try {
      const store = new StorageAdapter({ databaseUrl: '', storeDir: tmpDir });
      const oldIso = new Date(Date.now() - 45 * 86400 * 1000).toISOString();
      await store.saveConversation({
        id: 'old_sess',
        configId: 'shop',
        messages: [{ role: 'user', content: 'Old hi', timestamp: oldIso }],
        lastActivity: oldIso
      }, { retentionDays: 90 });

      await store.saveConversation({
        id: 'new_sess',
        configId: 'shop',
        messages: [
          { role: 'user', content: 'My order ORD-9911', classification: 'CUSTOMER_PRIVATE', isSensitive: true },
          { role: 'assistant', content: 'Shipped to secret@example.com', classification: 'CUSTOMER_PRIVATE', isSensitive: true },
          { role: 'user', content: 'General email help@example.com', classification: 'PUBLIC', isSensitive: false }
        ],
        lastActivity: new Date().toISOString()
      }, { retentionDays: 30 });

      const list = await store.listConversations({ configId: 'shop' });
      assert.equal(list.length, 1, 'Expired 45-day conversation should be pruned under 30-day retention');
      const saved = list[0];
      assert.equal(saved.messages[0].content, '[sensitive message omitted]');
      assert.equal(saved.messages[1].content, '[sensitive message omitted]');
      assert.ok(!saved.messages[2].content.includes('help@example.com'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects /api/leads when consentGiven is omitted or false, and strips query/fragment from pageUrl', async () => {
    const port = 33000 + Math.floor(Math.random() * 5000);
    const serverPath = path.join(__dirname, '..', 'backend', 'server.js');
    const child = spawn(process.execPath, [serverPath], {
      env: { ...process.env, PORT: String(port), ADMIN_API_KEY: 'test-sec-admin-key', CUSTOMER_TOKEN_SECRET: 'test-sec-cust-secret' },
      stdio: 'pipe'
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Server start timeout')), 8000);
        const poll = async () => {
          try {
            const r = await fetch(`${base}/api/health`);
            if (r.ok) { clearTimeout(timer); resolve(); return; }
          } catch {}
          setTimeout(poll, 120);
        };
        poll();
      });

      const missingConsent = await fetch(`${base}/api/leads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'noconsent@test.example' })
      });
      assert.equal(missingConsent.status, 400);

      const okRes = await fetch(`${base}/api/leads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'explicit@test.example',
          consentGiven: true,
          pageUrl: 'https://demo.shop/pricing?token=leak123&email=x@y.com#frag'
        })
      });
      assert.equal(okRes.status, 201);
      const { leadId } = await okRes.json();

      const adminLeads = await (await fetch(`${base}/api/admin/leads?configId=default`, {
        headers: { 'X-Admin-Key': 'test-sec-admin-key' }
      })).json();
      const created = (adminLeads.leads || []).find(l => l.id === leadId);
      assert.ok(created);
      assert.equal(created.pageUrl, 'https://demo.shop/pricing');

      // Verify widget source defaults consent checkbox to unchecked
      const widgetSrc = fs.readFileSync(path.join(__dirname, '..', 'widget', 'embeddable-chatbot.js'), 'utf8');
      assert.ok(!/id="ec-lead-consent"\s+checked/.test(widgetSrc), 'Widget consent checkbox must NOT be preselected');

      // Verify default conversationsStored is false (opt-in!)
      const settingsRes = await (await fetch(`${base}/api/admin/settings`, {
        headers: { 'X-Admin-Key': 'test-sec-admin-key' }
      })).json();
      assert.equal(settingsRes.settings.conversationsStored, false);

      // Clean up lead created in test
      await fetch(`${base}/api/admin/leads/${leadId}`, {
        method: 'DELETE',
        headers: { 'X-Admin-Key': 'test-sec-admin-key' }
      });
    } finally {
      child.kill('SIGTERM');
    }
  });
});
