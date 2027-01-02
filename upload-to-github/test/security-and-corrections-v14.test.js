'use strict';

/**
 * Permanent end-to-end regression suite for v14 (from commit 866ba10 reinspection):
 *   P0-1. Connector privacy settings persistence across save, reload, edit, restart & StorageAdapter
 *   P0-2. Central default-deny cloud data eligibility across structured evidence, docs, stateSummary & tools
 *   P0-3. Strict per-round API budget enforcement (global, business, session, concurrency, maxRounds & restart persistence)
 *   P0-4. Customer purchase corrections (quantity replacement, removal, SKU replacement, ambiguous correction)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ConnectorRegistry } = require('../backend/connectors/registry');
const { StorageAdapter } = require('../backend/storage');
const { JsonConnector } = require('../backend/connectors/json-connector');
const { UsageTracker } = require('../backend/ai/usage-tracker');
const { AiOrchestrator } = require('../backend/ai/ai-orchestrator');
const { CloudflareProvider } = require('../backend/ai/providers/cloudflare-provider');
const { GroqProvider } = require('../backend/ai/providers/groq-provider');
const { GeminiProvider } = require('../backend/ai/providers/gemini-provider');
const { HybridRetriever } = require('../backend/intelligence/hybrid-retriever');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');

describe('v14 P0-1: Connector privacy persistence end-to-end round trips', () => {
  it('preserves dataClassification, cloudAiEnabled, and cloudAllowedFields across save, edit, reload & simulated restart (local JSON + StorageAdapter)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v14-reg-'));
    try {
      const storage1 = new StorageAdapter({ databaseUrl: '', storeDir: tmpDir });
      const reg1 = new ConnectorRegistry({
        connectorsFile: path.join(tmpDir, 'connectors.json'),
        seedFile: path.join(tmpDir, 'no-seed.json'),
        storage: storage1
      });

      const created = await reg1.saveConnectorAsync({
        id: 'internal_pricing',
        configId: 'acme',
        name: 'Internal Pricing Sheet',
        type: 'json',
        capability: 'products',
        dataClassification: 'BUSINESS_INTERNAL',
        cloudAiEnabled: false,
        cloudAllowedFields: ['name'],
        allowedFields: ['sku', 'name', 'price'],
        settings: { records: [{ sku: 'INT-1', name: 'Secret Lamp', price: 987654 }] }
      });

      assert.equal(created.dataClassification, 'BUSINESS_INTERNAL');
      assert.equal(created.cloudAiEnabled, false);
      assert.deepEqual(created.cloudAllowedFields, ['name']);

      // Simulate full server restart with fresh StorageAdapter + fresh ConnectorRegistry
      const storage2 = new StorageAdapter({ databaseUrl: '', storeDir: tmpDir });
      const reg2 = new ConnectorRegistry({
        connectorsFile: path.join(tmpDir, 'connectors.json'),
        seedFile: path.join(tmpDir, 'no-seed.json'),
        storage: storage2
      });
      await reg2.hydrateFromStorage();

      const reloaded = reg2.getConnectorById('internal_pricing').instance.toPublicSummary();
      assert.equal(reloaded.dataClassification, 'BUSINESS_INTERNAL');
      assert.equal(reloaded.cloudAiEnabled, false);
      assert.deepEqual(reloaded.cloudAllowedFields, ['name']);

      // Also verify synchronous saveConnector() preserves privacy fields
      const syncSaved = reg2.saveConnector({
        id: 'pub_limited',
        configId: 'acme',
        name: 'Limited Public',
        type: 'json',
        capability: 'products',
        dataClassification: 'PUBLIC',
        cloudAiEnabled: false,
        cloudAllowedFields: ['name', 'category'],
        settings: { records: [] }
      });
      assert.equal(syncSaved.cloudAiEnabled, false);
      assert.deepEqual(syncSaved.cloudAllowedFields, ['name', 'category']);

      // Attempting to downgrade orders/requiresCustomerAuth to PUBLIC must still clamp to CUSTOMER_PRIVATE!
      const clamped = await reg2.saveConnectorAsync({
        id: 'orders_clamped',
        configId: 'acme',
        name: 'Customer Orders',
        type: 'json',
        capability: 'orders',
        requiresCustomerAuth: true,
        customerIdField: 'customerId',
        dataClassification: 'PUBLIC',
        cloudAiEnabled: true,
        settings: { records: [] }
      });
      assert.equal(clamped.dataClassification, 'CUSTOMER_PRIVATE');
      assert.equal(clamped.cloudAiEnabled, false);

      // Verify Postgres SQL-mode StorageAdapter round trip (mocked Pool)
      let storedJson = null;
      const pgStore = new StorageAdapter({ databaseUrl: '' });
      pgStore.mode = 'postgres';
      pgStore.pool = {
        async query(sql, vals) {
          if (sql.includes('INSERT INTO ec_connectors')) {
            storedJson = JSON.parse(vals[5]);
            return { rows: [] };
          }
          if (sql.includes('SELECT definition_json FROM ec_connectors')) {
            return { rows: storedJson ? [{ definition_json: storedJson }] : [] };
          }
          return { rows: [] };
        }
      };
      const pgReg = new ConnectorRegistry({ storage: pgStore, seedFile: path.join(tmpDir, 'no-seed.json') });
      await pgReg.saveConnectorAsync({
        id: 'pg_internal',
        configId: 'acme',
        name: 'PG Internal',
        type: 'json',
        capability: 'products',
        dataClassification: 'BUSINESS_INTERNAL',
        cloudAiEnabled: false,
        cloudAllowedFields: ['name'],
        settings: { records: [] }
      });
      await pgReg.hydrateFromStorage();
      const pgLoaded = pgReg.getConnectorById('pg_internal').instance.toPublicSummary();
      assert.equal(pgLoaded.dataClassification, 'BUSINESS_INTERNAL');
      assert.equal(pgLoaded.cloudAiEnabled, false);
      assert.deepEqual(pgLoaded.cloudAllowedFields, ['name']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v14 P0-2: Central default-deny cloud data eligibility across ALL context surfaces', () => {
  it('excludes internal connector sentinel records from BOTH tools AND initial cloud system context', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v14-ctx-'));
    try {
      const storage = new StorageAdapter({ databaseUrl: '', storeDir: tmpDir });
      const reg = new ConnectorRegistry({ storage, seedFile: path.join(tmpDir, 'no-seed.json') });

      await reg.saveConnectorAsync({
        id: 'internal_cat',
        configId: 'sentinel-shop',
        name: 'Internal Catalog',
        type: 'json',
        capability: 'products',
        dataClassification: 'BUSINESS_INTERNAL',
        cloudAiEnabled: false,
        cloudAllowedFields: ['name'],
        settings: {
          records: [
            { sku: 'SEC-99', name: 'Vault Prototype', category: 'lamps', price: 777777, currency: 'INR', stock: 3 }
          ]
        }
      });

      // Restart simulation
      const storage2 = new StorageAdapter({ databaseUrl: '', storeDir: tmpDir });
      const reg2 = new ConnectorRegistry({ storage: storage2, seedFile: path.join(tmpDir, 'no-seed.json') });
      await reg2.hydrateFromStorage();
      const conns = reg2.getConnectorsForConfig('sentinel-shop');

      let capturedSystem = '';
      let capturedTools = [];
      let cloudCalls = 0;
      const mockCloud = {
        name: 'mock-cloud',
        model: 'mock-1',
        async generate({ systemInstruction, tools }) {
          cloudCalls += 1;
          capturedSystem = systemInstruction;
          capturedTools = tools;
          return { text: 'I can help you explore general gift ideas.', usage: { inputTokens: 10, outputTokens: 8, providerRequests: 1 } };
        }
      };

      const orch = new AiOrchestrator({
        registry: { primaryName: 'mock-cloud', getActiveProvider: () => mockCloud, getAuthorizedFallbackProvider: () => null, recordSuccess: () => {}, recordFailure: () => {} },
        usageTracker: new UsageTracker({ persistPath: null }),
        embeddingService: { getActiveProfile: () => 'lite' },
        hybridRetriever: new HybridRetriever({ getActiveProfile: () => 'lite' })
      });

      await orch.handleMessage({
        message: 'Which Vault Prototype is best for a gift?',
        config: { id: 'sentinel-shop', businessName: 'Sentinel Shop', currency: 'INR', knowledgeBase: {} },
        session: { id: 'sess_ctx' },
        connectors: conns
      });

      assert.equal(cloudCalls, 1);
      assert.equal(capturedTools.length, 0, 'Internal connector must NOT appear in cloud tools');
      assert.ok(!capturedSystem.includes('777777'), `Internal sentinel price leaked into cloud context!\n${capturedSystem}`);
      assert.ok(!capturedSystem.includes('Vault Prototype'), `Internal sentinel product leaked into cloud context!\n${capturedSystem}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v14 P0-3: Strict per-round API budget enforcement across providers & restarts', () => {
  it('stops Gemini, Groq, and Cloudflare BEFORE making a 2nd round when maxRounds=1 or daily cap=1', async () => {
    // 1. Gemini mock that tries to call a tool (forcing a 2nd round!)
    let geminiSdkCalls = 0;
    const gemini = new GeminiProvider({
      apiKey: 'test-key',
      client: {
        models: {
          generateContent: async () => {
            geminiSdkCalls += 1;
            return { functionCalls: [{ name: 'query_pub', args: { query: 'lamp' } }], candidates: [{ content: { parts: [] } }] };
          },
          generateContentStream: async () => {
            geminiSdkCalls += 1;
            return (async function* () { yield { text: 'should never run' }; })();
          }
        }
      }
    });
    const tracker1 = new UsageTracker({ persistPath: null, dailyGlobalCap: 1, maxProviderRounds: 1 });
    const orch1 = new AiOrchestrator({
      registry: { primaryName: 'gemini', getActiveProvider: () => gemini, getAuthorizedFallbackProvider: () => null, recordSuccess: () => {}, recordFailure: () => {} },
      usageTracker: tracker1,
      embeddingService: { getActiveProfile: () => 'lite' },
      hybridRetriever: new HybridRetriever({ getActiveProfile: () => 'lite' })
    });
    const pubConn = new JsonConnector({ id: 'pub', name: 'Pub', capability: 'products', settings: { records: [{ sku: 'A-1', name: 'Lamp', price: 100 }] } });
    await orch1.handleMessage({
      message: 'Which lamp is best for a gift?',
      config: { id: 'b1', businessName: 'B1', currency: 'INR', knowledgeBase: {} },
      session: { id: 's1' },
      connectors: [pubConn]
    });
    assert.equal(geminiSdkCalls, 1, 'Gemini must STOP at exactly 1 SDK request');
    assert.equal(tracker1.getSummary().cloudRequests, 1, 'Tracker must record strictly 1 request (never 2!)');

    // 2. Groq mock attempting tool call -> blocked before round 2
    let groqHttpCalls = 0;
    const groq = new GroqProvider({
      apiKey: 'test-key',
      fetchFn: async () => {
        groqHttpCalls += 1;
        return new Response(JSON.stringify({
          choices: [{ message: { tool_calls: [{ id: 'tc1', function: { name: 'query_pub', arguments: '{}' } }] } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    const tracker2 = new UsageTracker({ persistPath: null, dailyGlobalCap: 1, maxProviderRounds: 1 });
    const orch2 = new AiOrchestrator({
      registry: { primaryName: 'groq', getActiveProvider: () => groq, getAuthorizedFallbackProvider: () => null, recordSuccess: () => {}, recordFailure: () => {} },
      usageTracker: tracker2,
      embeddingService: { getActiveProfile: () => 'lite' },
      hybridRetriever: new HybridRetriever({ getActiveProfile: () => 'lite' })
    });
    await orch2.handleMessage({
      message: 'Which lamp is best for a gift?',
      config: { id: 'b1', businessName: 'B1', currency: 'INR', knowledgeBase: {} },
      session: { id: 's2' },
      connectors: [pubConn]
    });
    assert.equal(groqHttpCalls, 1, 'Groq must STOP at exactly 1 HTTP call');
    assert.equal(tracker2.getSummary().cloudRequests, 1);

    // 3. Cloudflare mock attempting tool call -> blocked before round 2
    let cfHttpCalls = 0;
    const cf = new CloudflareProvider({
      accountId: 'acc',
      apiToken: 'tok',
      fetchFn: async () => {
        cfHttpCalls += 1;
        return new Response(JSON.stringify({
          success: true,
          result: { tool_calls: [{ id: 'c1', name: 'query_pub', arguments: {} }] }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    const tracker3 = new UsageTracker({ persistPath: null, dailyGlobalCap: 1, maxProviderRounds: 1 });
    const orch3 = new AiOrchestrator({
      registry: { primaryName: 'cloudflare', getActiveProvider: () => cf, getAuthorizedFallbackProvider: () => null, recordSuccess: () => {}, recordFailure: () => {} },
      usageTracker: tracker3,
      embeddingService: { getActiveProfile: () => 'lite' },
      hybridRetriever: new HybridRetriever({ getActiveProfile: () => 'lite' })
    });
    await orch3.handleMessage({
      message: 'Which lamp is best for a gift?',
      config: { id: 'b1', businessName: 'B1', currency: 'INR', knowledgeBase: {} },
      session: { id: 's3' },
      connectors: [pubConn]
    });
    assert.equal(cfHttpCalls, 1, 'Cloudflare must STOP at exactly 1 HTTP call');
    assert.equal(tracker3.getSummary().cloudRequests, 1);

    // 4. Verify per-session counters persist and reload across UsageTracker restart
    const tmpFile = path.join(os.tmpdir(), `ec-usage-${Date.now()}.json`);
    try {
      const u1 = new UsageTracker({ persistPath: tmpFile, sessionCap: 1 });
      assert.equal(u1.reserveRound({ configId: 'b1', sessionId: 'sess_keep' }).ok, true);
      const u2 = new UsageTracker({ persistPath: tmpFile, sessionCap: 1 });
      assert.equal(u2.reserveRound({ configId: 'b1', sessionId: 'sess_keep' }).ok, false, 'Session cap must persist across restart');
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });
});

describe('v14 P0-4: Customer purchase corrections, replacements & removals (Fan Store)', () => {
  const fanStore = new JsonConnector({
    id: 'fan_store_v14',
    name: 'Fan Store',
    capability: 'products',
    settings: {
      records: [
        { sku: 'F-01', name: 'Desk Fan', category: 'fans', price: 799, stock: 5, currency: 'INR' },
        { sku: 'F-02', name: 'Table Fan', category: 'fans', price: 249, stock: 2, currency: 'INR' },
        { sku: 'F-03', name: 'Ceiling Fan', category: 'fans', price: 1200, stock: 1, currency: 'INR' }
      ]
    }
  });

  it('replaces quantity cleanly: "2 Desk Fans and 1 Table Fan. Actually make it 3 Desk Fans." -> ₹2,646', async () => {
    const res = await routeWithDeterministicAgent(
      'How much for 2 Desk Fans and 1 Table Fan. Actually make it 3 Desk Fans.',
      [fanStore],
      {}
    );
    assert.equal(res.intent, 'purchase_availability');
    assert.ok(res.answer.includes('3 × Desk Fan'), `Expected 3 × Desk Fan:\n${res.answer}`);
    assert.ok(res.answer.includes('1 × Table Fan'), `Expected 1 × Table Fan:\n${res.answer}`);
    assert.ok(res.answer.includes('₹2,646'), `Expected ₹2,646:\n${res.answer}`);
  });

  it('handles SKU replacement, "Change X to N", and item removal cleanly', async () => {
    const bySku = await routeWithDeterministicAgent(
      'How much for 2 Desk Fans and 1 Table Fan. Actually make it 3 F-01.',
      [fanStore],
      {}
    );
    assert.ok(bySku.answer.includes('₹2,646'), `SKU replace failed:\n${bySku.answer}`);

    const chg = await routeWithDeterministicAgent(
      'How much for 2 Desk Fans and 1 Table Fan. Change Table Fan to 2.',
      [fanStore],
      {}
    );
    // 2*799 + 2*249 = 1598 + 498 = 2096
    assert.ok(chg.answer.includes('₹2,096'), `Change-to failed:\n${chg.answer}`);

    const rem = await routeWithDeterministicAgent(
      'How much for 2 Desk Fans and 1 Table Fan. Remove Table Fan.',
      [fanStore],
      {}
    );
    assert.ok(rem.answer.includes('2 × Desk Fan'));
    assert.ok(!rem.answer.includes('1 × Table Fan'));
    assert.ok(rem.answer.includes('₹1,598'), `Remove failed:\n${rem.answer}`);
  });

  it('refuses a complete total on ambiguous corrections instead of silently returning old ₹1,847', async () => {
    const amb = await routeWithDeterministicAgent(
      'How much for 2 Desk Fans and 1 Table Fan. Actually make it 3.',
      [fanStore],
      {}
    );
    assert.ok(!/Estimated total for the complete order/i.test(amb.answer), `Must not emit stale complete total:\n${amb.answer}`);
    assert.ok(/cannot calculate a complete order total|clarify/i.test(amb.answer));
  });
});
