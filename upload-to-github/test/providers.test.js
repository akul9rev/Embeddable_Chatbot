'use strict';

/**
 * Unit & integration tests for the BYOK provider-independent AI layer,
 * circuit breaker, failover policy, response validator, and offline intelligence.
 *
 * NOTE: All external cloud provider calls in this suite are MOCKED using stubbed
 * fetch/client implementations. They verify adapter logic and failover contracts,
 * NOT live Cloudflare / Gemini / Groq API responses.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { ProviderRegistry, CIRCUIT_FAILURE_THRESHOLD } = require('../backend/ai/provider-registry');
const { CloudflareProvider } = require('../backend/ai/providers/cloudflare-provider');
const { GroqProvider } = require('../backend/ai/providers/groq-provider');
const { GeminiProvider } = require('../backend/ai/providers/gemini-provider');
const { UsageTracker } = require('../backend/ai/usage-tracker');
const { validateModelResponse } = require('../backend/ai/response-validator');
const { AiOrchestrator } = require('../backend/ai/ai-orchestrator');
const { BM25Index } = require('../backend/intelligence/lexical-search');
const { LruCache } = require('../backend/intelligence/cache-manager');
const { extractPriceBounds, extractEntities } = require('../backend/intelligence/entity-extractor');
const { getSafeState, applyStateUpdate } = require('../backend/intelligence/conversation-state');
const { HybridRetriever } = require('../backend/intelligence/hybrid-retriever');
const { KnowledgeIndex } = require('../backend/intelligence/knowledge-index');
const { JsonConnector } = require('../backend/connectors/json-connector');

describe('Provider-independent AI Layer (mocked cloud providers)', () => {
  it('ProviderRegistry preserves backward-compatible Gemini selection when AI_PROVIDER is unset', () => {
    const reg = new ProviderRegistry({
      primaryProvider: '',
      gemini: { apiKey: 'fake-gemini-key' },
      cloudflare: { accountId: 'acc', apiToken: 'tok' },
      groq: { apiKey: '' }
    });
    assert.equal(reg.primaryName, 'gemini');
    assert.equal(reg.getActiveProvider()?.name, 'gemini');
    assert.equal(reg.getAuthorizedFallbackProvider(), null, 'must never silently switch to another paid provider');
  });

  it('ProviderRegistry opens circuit breaker after threshold failures', () => {
    const reg = new ProviderRegistry({
      primaryProvider: 'groq',
      groq: { apiKey: 'fake-groq-key' },
      cloudflare: { accountId: '', apiToken: '' },
      gemini: { apiKey: '' }
    });
    assert.equal(reg.getActiveProvider()?.name, 'groq');
    for (let i = 0; i < CIRCUIT_FAILURE_THRESHOLD; i += 1) reg.recordFailure('groq');
    assert.equal(reg.isCircuitOpen('groq'), true);
    assert.equal(reg.getActiveProvider(), null);
    reg.recordSuccess('groq');
    assert.equal(reg.isCircuitOpen('groq'), false);
    assert.equal(reg.getActiveProvider()?.name, 'groq');
  });

  it('CloudflareProvider (mocked) supports REST response, tool calling, and token tracking', async () => {
    let callCount = 0;
    const mockFetch = async () => {
      callCount += 1;
      if (callCount === 1) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            result: {
              tool_calls: [{ id: 'tc1', function: { name: 'query_products', arguments: { maxPrice: 3500 } } }],
              usage: { prompt_tokens: 40, completion_tokens: 15 }
            }
          })
        };
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          result: {
            response: 'The Cropped Utility Jacket is ₹3,499 and in stock.',
            usage: { prompt_tokens: 60, completion_tokens: 20 }
          }
        })
      };
    };

    const cf = new CloudflareProvider({ accountId: 'acct_1', apiToken: 'tok_1', fetchFn: mockFetch });
    const out = await cf.generate({
      messages: [{ role: 'user', content: 'Recommend a jacket under 3500 for rainy weather' }],
      systemInstruction: 'Be helpful.',
      tools: [{ name: 'query_products', description: 'Lookup', parameters: { properties: { maxPrice: { type: 'NUMBER' } } } }],
      executeTool: async () => ({ ok: true, records: [{ name: 'Cropped Utility Jacket', price: 3499 }] })
    });

    assert.equal(out.provider, 'cloudflare');
    assert.match(out.text, /Cropped Utility Jacket/);
    assert.deepEqual(out.toolsCalled, ['query_products']);
    assert.equal(out.usage.inputTokens, 100);
    assert.equal(out.usage.outputTokens, 35);
  });

  it('GroqProvider (mocked) handles streaming SSE and rate-limit error normalization', async () => {
    const encoder = new TextEncoder();
    const mockStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"from Groq!"}}],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      }
    });
    const groq = new GroqProvider({
      apiKey: 'gsk_test_only',
      fetchFn: async () => ({ ok: true, body: mockStream })
    });

    const chunks = [];
    const out = await groq.generate({
      messages: [{ role: 'user', content: 'Hi' }],
      systemInstruction: 'Short reply.',
      onChunk: c => chunks.push(c)
    });
    assert.equal(out.text, 'Hello from Groq!');
    assert.equal(chunks.join(''), 'Hello from Groq!');
    assert.equal(out.usage.outputTokens, 4);

    const rateLimited = new GroqProvider({
      apiKey: 'gsk_test_only',
      fetchFn: async () => ({ ok: false, status: 429, text: async () => 'Rate limit exceeded' })
    });
    await assert.rejects(
      () => rateLimited.generate({ messages: [{ role: 'user', content: 'Hi' }] }),
      err => err.code === 'rate_limit'
    );
  });

  it('GeminiProvider (mocked) runs tool call + streams final text + tracks usage', async () => {
    let calls = 0;
    const mockClient = {
      models: {
        generateContent: async () => {
          calls += 1;
          if (calls === 1) {
            return {
              functionCalls: [{ name: 'query_menu', args: { dietary: 'vegan' } }],
              candidates: [{ content: { parts: [{ functionCall: { name: 'query_menu', args: { dietary: 'vegan' } } }] } }],
              usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 8 }
            };
          }
          return { text: 'Malabar Coconut Curry', usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 2 } };
        },
        generateContentStream: async function* () {
          yield { text: 'Malabar ', usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 2 } };
          yield { text: 'Coconut Curry' };
        }
      }
    };
    const gemini = new GeminiProvider({ client: mockClient });
    const chunks = [];
    const out = await gemini.generate({
      messages: [{ role: 'user', content: 'Which vegan dish pairs well with tea?' }],
      systemInstruction: 'Be concise.',
      tools: [{ name: 'query_menu', description: 'Menu', parameters: { properties: { dietary: { type: 'STRING' } } } }],
      executeTool: async () => ({ ok: true, records: [{ name: 'Malabar Coconut Curry' }] }),
      onChunk: c => chunks.push(c)
    });
    assert.equal(calls, 2);
    assert.equal(out.text, 'Malabar Coconut Curry');
    assert.equal(chunks.join(''), 'Malabar Coconut Curry');
    assert.equal(out.usage.inputTokens, 55);
  });

  it('validateModelResponse blocks leaked API keys, env vars, and internal filenames', () => {
    assert.equal(validateModelResponse('Here is your jacket!').ok, true);
    assert.equal(validateModelResponse('').ok, false);
    assert.equal(validateModelResponse('Check GEMINI_API_KEY in default.json').ok, false);
    assert.equal(validateModelResponse('My token is gsk_abcdefghijklmnopqrstuvwx').ok, false);
  });

  it('AiOrchestrator avoids cloud calls on exact structured queries and falls back cleanly on outage', async () => {
    let cloudCalled = 0;
    const reg = new ProviderRegistry({
      primaryProvider: 'cloudflare',
      cloudflare: {
        accountId: 'a',
        apiToken: 'b',
        fetchFn: async () => {
          cloudCalled += 1;
          return { ok: false, status: 503, text: async () => 'Service unavailable' };
        }
      },
      gemini: { apiKey: '' },
      groq: { apiKey: '' }
    });
    const usage = new UsageTracker({ persistPath: null });
    const retriever = new HybridRetriever(null);
    const orch = new AiOrchestrator({ registry: reg, usageTracker: usage, embeddingService: null, hybridRetriever: retriever });

    const prodConn = new JsonConnector({
      id: 'nv_prod',
      configId: 'noir-vogue',
      name: 'Noir Vogue Catalog',
      capability: 'products',
      settings: { records: [{ sku: 'NV-BAG-06', name: 'Minimal Leather Tote', category: 'accessories', price: 2499, currency: 'INR', stock: 11 }] }
    });

    const config = { id: 'noir-vogue', businessName: 'Noir Vogue', knowledgeBase: { faqs: [{ question: 'How does sizing fit?', answer: 'Relaxed tailored fit.', approved: true }] } };

    // 1. Exact product price MUST avoid cloud call!
    const exact = await orch.handleMessage({
      message: 'How much is the Minimal Leather Tote?',
      config,
      session: { id: 's1', messages: [] },
      connectors: [prodConn]
    });
    assert.equal(exact.isAI, false);
    assert.equal(exact.avoidedCloudCall, true);
    assert.equal(cloudCalled, 0);
    assert.match(exact.response, /2,499/);
    assert.equal(usage.getSummary().localCallsAvoided, 1);

    // 2. Open-ended query hits mocked failing cloud provider & degrades gracefully without error text!
    const fallback = await orch.handleMessage({
      message: 'Can you advise me on sizing for an evening wedding party?',
      config,
      session: { id: 's2', messages: [] },
      connectors: [prodConn]
    });
    assert.equal(cloudCalled, 1);
    assert.equal(fallback.isAI, false);
    assert.doesNotMatch(fallback.response, /cloudflare|503|api_key|unavailable/i);
  });
});

describe('Local Offline Intelligence primitives', () => {
  it('extractPriceBounds understands informal 2k/1.5k, ranges, and Hinglish bounds', () => {
    assert.equal(extractPriceBounds('Anything below 2k?').maxPrice, 2000);
    assert.equal(extractPriceBounds('between 1.5k and 3k').minPrice, 1500);
    assert.equal(extractPriceBounds('between 1.5k and 3k').maxPrice, 3000);
    assert.equal(extractPriceBounds('3000 ke andar jackets dikhao').maxPrice, 3000);
    assert.equal(extractEntities('How many jackets are available?').asksCount, true);
  });

  it('BM25Index ranks exact identifier & synonym matches accurately', () => {
    const idx = new BM25Index();
    idx.addDocuments([
      { id: 'd1', title: 'Cropped Utility Jacket', text: 'SKU NV-JKT-04 water resistant jacket ₹3499' },
      { id: 'd2', title: 'Shipping Policy', text: 'Orders above ₹999 ship free in 2–4 days.' }
    ]);
    const hits1 = idx.search('NV-JKT-04');
    assert.equal(hits1[0].id, 'd1');
    const hits2 = idx.search('delivery charges');
    assert.equal(hits2[0].id, 'd2');
  });

  it('LruCache bounds size and tracks hit rate', () => {
    const c = new LruCache({ maxSize: 8, ttlMs: 60000 });
    for (let i = 0; i < 10; i += 1) c.set(`k${i}`, i);
    assert.equal(c.get('k0'), undefined);
    assert.equal(c.get('k9'), 9);
    assert.ok(c.getStats().hitRate > 0);
  });

  it('conversation-state clears customer-specific state on auth identity change', () => {
    const session = { id: 'sec_1' };
    applyStateUpdate(session, { selectedProduct: { name: 'Private Order Item' }, connectorId: 'orders' }, 'noir-vogue', 'cust_ananya');
    const sameUser = getSafeState(session, 'noir-vogue', 'cust_ananya');
    assert.equal(sameUser.selectedProduct?.name, 'Private Order Item');
    const differentUser = getSafeState(session, 'noir-vogue', 'cust_rohan');
    assert.equal(differentUser.selectedProduct, null, 'must never leak previous customer state');
  });

  it('HybridRetriever works cleanly in Lite mode and caches repeat lookups', async () => {
    const hr = new HybridRetriever(null);
    const cfg = {
      id: 'test-biz',
      businessName: 'Test Biz',
      knowledgeBase: { faqs: [{ id: 'f1', question: 'What are your shipping timelines?', answer: '3–5 business days.', approved: true }] }
    };
    const r1 = await hr.retrieve('delivery time', cfg, KnowledgeIndex);
    assert.equal(r1.mode, 'lite');
    assert.equal(r1.cached, false);
    assert.ok(r1.hits.length > 0);
    const r2 = await hr.retrieve('delivery time', cfg, KnowledgeIndex);
    assert.equal(r2.cached, true);
  });
});

describe('Hidden AI layer bug regressions', () => {
  it('classifies 429 quota/neurons exhaustion as non-retryable quota error', () => {
    const { normalizeProviderError } = require('../backend/ai/provider-errors');
    const err = Object.assign(new Error('Daily free neurons quota exceeded'), { status: 429 });
    const norm = normalizeProviderError(err, 'cloudflare');
    assert.equal(norm.code, 'quota');
    assert.equal(norm.retryable, false);
  });

  it('CloudflareProvider falls back to choices[0].message.content when response is empty string', async () => {
    const cf = new CloudflareProvider({
      accountId: 'acc',
      apiToken: 'tok',
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          success: true,
          result: { response: '', choices: [{ message: { content: 'From choices message.' } }] }
        })
      })
    });
    const out = await cf.generate({ messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(out.text, 'From choices message.');
  });

  it('GeminiProvider counts cumulative streaming usageMetadata ONCE instead of multiplying by chunks', async () => {
    const mockClient = {
      models: {
        async generateContentStream() {
          async function* gen() {
            yield { text: 'Hello ', usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 } };
            yield { text: 'world!', usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25 } };
          }
          return gen();
        }
      }
    };
    const gem = new GeminiProvider({ client: mockClient });
    const chunks = [];
    const out = await gem.generate({
      messages: [{ role: 'user', content: 'hi' }],
      onChunk: c => chunks.push(c)
    });
    assert.equal(out.text, 'Hello world!');
    assert.equal(out.usage.inputTokens, 100);
    assert.equal(out.usage.outputTokens, 25);
  });

  it('GroqProvider rejects empty toolless reply and requests stream usage', async () => {
    let seenStreamOpts = null;
    const groq = new GroqProvider({
      apiKey: 'gsk_test',
      fetchFn: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        if (body.stream) {
          seenStreamOpts = body.stream_options;
          return {
            ok: true,
            json: async () => ({ choices: [{ message: { content: 'Stream fallback ok' } }], usage: { prompt_tokens: 12, completion_tokens: 4 } })
          };
        }
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: '' } }] })
        };
      }
    });
    await assert.rejects(
      () => groq.generate({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 't1', description: 'd', parameters: { properties: {} } }],
        executeTool: async () => ({ ok: true })
      }),
      err => err.code === 'bad_response'
    );
    const streamed = await groq.generate({ messages: [{ role: 'user', content: 'hi' }], onChunk: () => {} });
    assert.deepEqual(seenStreamOpts, { include_usage: true });
    assert.equal(streamed.text, 'Stream fallback ok');
  });

  it('AiOrchestrator keeps product_not_found deterministic and preserves toolHit when cloud fails', async () => {
    let cloudCalls = 0;
    const reg = new ProviderRegistry({
      primaryProvider: 'cloudflare',
      cloudflare: {
        accountId: 'a',
        apiToken: 'b',
        fetchFn: async () => {
          cloudCalls += 1;
          return { ok: false, status: 500, text: async () => 'fail' };
        }
      },
      gemini: { apiKey: '' },
      groq: { apiKey: '' }
    });
    const orch = new AiOrchestrator({ registry: reg, usageTracker: new UsageTracker({ persistPath: null }), embeddingService: null, hybridRetriever: new HybridRetriever(null) });
    const conn = new JsonConnector({
      id: 'p1', name: 'Lamps', capability: 'products',
      settings: { records: [{ sku: 'O-1', name: 'Orbit Lamp', category: 'lamps', price: 999, stock: 3, currency: 'INR' }] }
    });
    const cfg = { id: 'lamps-biz', businessName: 'Lamps Co', knowledgeBase: {} };

    const missing = await orch.handleMessage({ message: 'How much is Orbit Lamp Deluxe?', config: cfg, session: { id: 'm1' }, connectors: [conn] });
    assert.equal(cloudCalls, 0);
    assert.match(missing.response, /couldn't find/i);

    const openEnded = await orch.handleMessage({ message: 'Which lamp is best for a gift?', config: cfg, session: { id: 'm2' }, connectors: [conn] });
    assert.equal(cloudCalls, 1);
    assert.match(openEnded.response, /Orbit Lamp/);
    assert.match(openEnded.response, /999/);
  });

  it('exposes sku, brand, size, and availabilityStatus in cloud connector tool definitions', () => {
    const { buildConnectorToolDefinitions } = require('../backend/ai/context-builder');
    const { defs } = buildConnectorToolDefinitions([{ id: 'c1', name: 'Store', capability: 'products', enabled: true }]);
    const props = defs[0].parameters.properties;
    assert.ok(props.sku && props.brand && props.size && props.availabilityStatus);
  });
});
