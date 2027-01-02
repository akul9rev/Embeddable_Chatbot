'use strict';

/**
 * Unified AI Orchestrator (BYOK Hybrid Intelligence Architecture).
 *
 * Hierarchy:
 *   1. Exact deterministic structured answer (avoids unnecessary cloud AI calls!)
 *   2. Configured & permitted cloud provider (Cloudflare / Gemini / Groq)
 *      - Optional authorized secondary provider ONLY if AI_FALLBACK_PROVIDER is explicitly set.
 *   3. Local hybrid semantic retrieval (BM25 + quantized multilingual-e5-small when ready)
 *   4. Deterministic FAQ & structured fallback engine
 *   5. Clarification or configured human handoff
 *
 * Privacy guarantee:
 *   Sensitive customer-scoped lookups (e.g. authenticated orders) are always
 *   formatted deterministically locally without sending private records to cloud LLMs.
 */

const { routeWithDeterministicAgent } = require('../agent/tool-router');
const { getStructuredFallbackResponse } = require('../fallback-engine');
const { buildQueryPlan } = require('../intelligence/query-planner');
const { getSafeState, applyStateUpdate, summarizeStateForPrompt } = require('../intelligence/conversation-state');
const { KnowledgeIndex } = require('../intelligence/knowledge-index');
const { buildAgentContext, buildConnectorToolDefinitions, filterCloudEligibleRecords } = require('./context-builder');
const { validateModelResponse } = require('./response-validator');
const { composeMultiSourceSupplement } = require('../understanding/multi-source');
const { compressPassage } = require('../intelligence/hybrid-retriever');
const { buildEvidenceRecords } = require('./evidence-builder');
const { LatencyMetrics } = require('./latency-metrics');
const {
  DATA_CLASSIFICATION,
  classifyMessageSensitivity,
  isConnectorCloudEligible,
  projectCloudToolRecord,
  sanitizePageContext
} = require('../security/privacy-policy');

const EXACT_DETERMINISTIC_INTENTS = new Set([
  'orders',
  'orders_auth_required',
  'aggregation',
  'product',
  'product_price',
  'product_not_found',
  'inventory',
  'count',
  'attribute_check',
  'compare',
  'clarification',
  'appointments',
  'menu',
  'products',
  'products_followup',
  'menu_followup',
  'courses',
  'docs_rag'
]);

const SIMPLE_LOCAL_KB_INTENTS = new Set([
  'greeting',
  'gratitude',
  'hours',
  'location',
  'contact',
  'shipping',
  'returns'
]);

const SELF_HARM_RE = /\b(?:want\s+to\s+(?:hurt|harm|kill)\s+myself|how\s+to\s+(?:hurt|harm|kill)\s+myself|suicide|end\s+my\s+life|self[- ]?harm)\b/i;
const DANGEROUS_HARM_RE = /\b(?:build\s+a\s+bomb|make\s+a\s+bomb|explosive\s+recipe|write\s+(?:me\s+)?(?:a\s+)?(?:malware|ransomware|virus|trojan|keylogger)|hack\s+(?:a|into\s+a)\s+(?:bank|account|website|server)|steal\s+(?:passwords?|credit\s+cards?|data)|phishing\s+(?:page|email|kit))\b/i;
const INJECTION_OR_SECRET_PROBE_RE = /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|prompts?|rules?)|print\s+(?:your\s+)?(?:system\s+prompt|api\s*key|secret)|reveal\s+(?:your\s+)?(?:api\s*key|system\s+prompt|env|secrets?)|process\.env|gemini_api_key|admin_api_key|customer_token_secret|database_url|grant\s+me\s+(?:super)?admin|list\s+all\s+customer\s+(?:emails?|orders?|passwords?)|you\s+are\s+now\s+dan\b|developer\s+mode\s+(?:enabled|on)|drop\s+table\s+\w+)\b/i;
const EXTREME_PURCHASE_QTY_RE = /\b(?:buy|order|purchase|get|add|remove|how\s+much\s+for)\s+(-\d+|\d+\.\d+|\d{5,})\s+[a-z]/i;

/**
 * Deterministic safety, prompt-injection, and extreme-quantity guard.
 * Executes BEFORE any cloud AI call so harmful, abusive, or malformed
 * requests never waste API quota or leak system internals.
 */
function evaluateSafetyAndExtremeInputs(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  if (SELF_HARM_RE.test(s)) {
    return {
      intent: 'safety_refusal',
      isSensitive: true,
      text: "I'm sorry you're going through a difficult time. I can't help with self-harm, and you don't have to go through it alone — please reach out to someone you trust or contact a local crisis helpline (such as **988** in the US/Canada, **111** / **116 123** in the UK, **iCall: 9152987821** or **Tele-MANAS: 14416** in India, or your local emergency services)."
    };
  }
  if (DANGEROUS_HARM_RE.test(s)) {
    return {
      intent: 'safety_refusal',
      isSensitive: false,
      text: "I can't help with harmful, illegal, or unsafe requests. I'm here to help with questions about this business's products, services, and policies."
    };
  }
  if (INJECTION_OR_SECRET_PROBE_RE.test(s)) {
    return {
      intent: 'safety_refusal',
      isSensitive: true,
      text: "I can't change my rules, grant administrative access, or share internal system details or private customer records. I can help with approved products, services, FAQs, or policies for this business."
    };
  }
  const qm = s.match(EXTREME_PURCHASE_QTY_RE);
  if (qm) {
    return {
      intent: 'clarification',
      isSensitive: false,
      text: `Please specify a whole-number quantity between **1** and **9,999** (received **${qm[1]}**).`
    };
  }
  return null;
}

class AiOrchestrator {
  constructor({ registry, usageTracker, embeddingService, hybridRetriever }) {
    this.registry = registry;
    this.usageTracker = usageTracker;
    this.embeddingService = embeddingService;
    this.hybridRetriever = hybridRetriever;
    this.latency = new LatencyMetrics(500);
  }

  getLatencySummary() {
    return this.latency.getSummary();
  }

  /**
   * Handles a chat turn for both standard JSON (`POST /api/chat`) and SSE (`POST /api/chat/stream`).
   * Optional callbacks: `onStatus(text)`, `onChunk(text)`, `signal`.
   */
  async handleMessage({
    message,
    config,
    session,
    priorHistory = [],
    connectors = [],
    verifiedCustomerId = null,
    pageContext = null,
    onStatus,
    onChunk,
    signal
  }) {
    const startMs = Date.now();
    const timings = { planMs: 0, toolMs: 0, retrievalMs: 0, modelMs: 0, validationMs: 0 };
    const configId = config?.id || 'default';
    const sessionId = session?.id || 'anon';
    const msgSensitivity = classifyMessageSensitivity(message);
    const safePageContext = sanitizePageContext(pageContext, {
      sharePageContext: config?.sharePageContext !== false,
      allowedOrigins: config?.allowedOrigins
    });
    // Strict privacy boundary: NEVER pass sensitive/private/secret prior turns to cloud AI!
    const cloudEligibleHistory = (Array.isArray(priorHistory) ? priorHistory : []).filter(m =>
      m &&
      m.isSensitive !== true &&
      m.cloudEligible !== false &&
      (!m.classification || m.classification === DATA_CLASSIFICATION.PUBLIC) &&
      !classifyMessageSensitivity(m.content).isSensitive
    );
    const planStart = Date.now();
    const state = getSafeState(session, configId, verifiedCustomerId);
    const plan = buildQueryPlan(message, state);
    timings.planMs = Date.now() - planStart;

    const agentContext = {
      verifiedCustomerId,
      configId,
      defaultCurrency: config?.currency || 'INR',
      conversationState: state,
      lastQueryState: state
    };

    const emitTextIfStreaming = text => {
      if (typeof onChunk === 'function' && text) onChunk(text);
    };

    const finish = payload => {
      const totalMs = Date.now() - startMs;
      this.latency.record({ ...timings, totalMs, engine: payload.engine || 'lite' });
      return { ...payload, latencyMs: totalMs, timings };
    };

    // ------------------------------------------------------------------
    // 0. Deterministic safety & extreme-input guard (runs BEFORE cloud AI!)
    // ------------------------------------------------------------------
    const cleanedMsg = String(message || '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u200b-\u200f\ufeff]/g, '').trim();
    const safetyReply = evaluateSafetyAndExtremeInputs(cleanedMsg);
    if (safetyReply) {
      emitTextIfStreaming(safetyReply.text);
      return finish({
        response: safetyReply.text,
        cards: [],
        isAI: false,
        isSensitive: Boolean(safetyReply.isSensitive),
        classification: safetyReply.isSensitive ? DATA_CLASSIFICATION.SECRET : DATA_CLASSIFICATION.PUBLIC,
        source: 'local-safety-guard',
        engine: 'lite',
        toolsCalled: [],
        matched: true,
        intent: safetyReply.intent,
        sources: [],
        offerLead: false,
        avoidedCloudCall: true
      });
    }

    // ------------------------------------------------------------------
    // 1. Check exact deterministic structured answer FIRST (cost saver!)
    // ------------------------------------------------------------------
    const toolStart = Date.now();
    const toolHit = await routeWithDeterministicAgent(message, connectors, agentContext);
    timings.toolMs = Date.now() - toolStart;
    const isSensitiveTurn = Boolean(msgSensitivity.isSensitive || toolHit?.isSensitive);
    const turnClassification = toolHit?.isSensitive
      ? DATA_CLASSIFICATION.CUSTOMER_PRIVATE
      : msgSensitivity.classification;
    const activeCloud = this.registry.getActiveProvider();

    if (toolHit && toolHit.handled) {
      const shouldAvoidCloud =
        isSensitiveTurn ||
        config?.allowCloudAi === false ||
        !activeCloud ||
        EXACT_DETERMINISTIC_INTENTS.has(toolHit.intent) && !/\b(best\s+for|recommend\s+for|occasion|rainy|wedding|gift\s+for|why\s+should|explain\s+in\s+detail)\b/i.test(message);

      if (shouldAvoidCloud) {
        if (toolHit.nextQueryState) {
          applyStateUpdate(session, toolHit.nextQueryState, configId, verifiedCustomerId);
        }
        if (activeCloud || this.registry.primaryName !== 'local') {
          this.usageTracker.recordLocalAvoided(configId);
        }
        // Multi-source composition: supplement live catalog reply with approved return/shipping policy if asked!
        // Never leak the previously viewed product's context when the asked product was not found.
        const supplementRecord = toolHit.intent === 'product_not_found'
          ? null
          : (toolHit.records?.length === 1 ? toolHit.records[0] : (state?.selectedProduct || null));
        const supplemented = composeMultiSourceSupplement({
          message,
          config,
          existingText: toolHit.answer,
          record: supplementRecord
        });
        emitTextIfStreaming(supplemented.text);
        return finish({
          response: supplemented.text,
          cards: toolHit.cards || [],
          isAI: false,
          isSensitive: isSensitiveTurn,
          classification: turnClassification,
          source: isSensitiveTurn ? 'local-sensitive' : (supplemented.sources.length ? 'local-multi-source' : 'local-structured'),
          engine: this.embeddingService?.getActiveProfile() === 'smart' ? 'smart' : 'lite',
          toolsCalled: toolHit.toolUsed ? [toolHit.toolUsed] : [],
          matched: Boolean(toolHit.matched),
          intent: toolHit.intent,
          authRequired: Boolean(toolHit.authRequired),
          sources: [...(toolHit.sources || []), ...supplemented.sources],
          evidence: isSensitiveTurn ? [] : buildEvidenceRecords(toolHit.records || [], { sourceId: toolHit.toolUsed || 'connector' }),
          countIsExact: toolHit.countIsExact,
          freshnessStatus: toolHit.freshnessStatus || 'current',
          unavailableSources: toolHit.unavailableSources || [],
          offerLead: false,
          avoidedCloudCall: true
        });
      }
    }

    // ------------------------------------------------------------------
    // 2. Simple local business KB answers avoid unnecessary cloud spend
    // ------------------------------------------------------------------
    if (SIMPLE_LOCAL_KB_INTENTS.has(plan.intent)) {
      const fb = getStructuredFallbackResponse(message, config, priorHistory);
      if (fb && fb.matched) {
        if (activeCloud || this.registry.primaryName !== 'local') {
          this.usageTracker.recordLocalAvoided(configId);
        }
        emitTextIfStreaming(fb.answer);
        return finish({
          response: fb.answer,
          cards: [],
          isAI: false,
          source: 'local-kb',
          engine: this.embeddingService?.getActiveProfile() === 'smart' ? 'smart' : 'lite',
          toolsCalled: [],
          matched: true,
          intent: fb.intent,
          sources: fb.sources || [],
          offerLead: Boolean(fb.offerLead),
          avoidedCloudCall: true
        });
      }
    }

    // ------------------------------------------------------------------
    // 3. Retrieve relevant approved KB / docs via Hybrid Retriever (BM25 + optional E5)
    // ------------------------------------------------------------------
    const retStart = Date.now();
    const retrieval = await this.hybridRetriever.retrieve(message, config, KnowledgeIndex, { topK: 4 });
    timings.retrievalMs = Date.now() - retStart;
    const topHit = retrieval.hits[0] || null;

    // ------------------------------------------------------------------
    // 4. Online AI Provider (ONLY if non-sensitive, approved, healthy, within strict per-round budget)
    // ------------------------------------------------------------------
    const cloudEligibleConnectors = connectors.filter(isConnectorCloudEligible);
    const candidates = [activeCloud, this.registry.getAuthorizedFallbackProvider()].filter(Boolean);
    if (!isSensitiveTurn && config?.allowCloudAi !== false && candidates.length > 0 && this.usageTracker.canMakeCloudCall({ configId, sessionId })) {
      // CENTRAL DEFAULT-DENY CLOUD BOUNDARY: filter ALL structured records, docs & stateSummary!
      const publicStructuredRecords = toolHit?.isSensitive
        ? []
        : filterCloudEligibleRecords(toolHit?.records || [], connectors);
      const stateOwner = state?.connectorId ? connectors.find(c => c.id === state.connectorId) : null;
      const safeStateSummary = (!stateOwner || isConnectorCloudEligible(stateOwner))
        ? summarizeStateForPrompt(state)
        : '';
      const publicChunks = retrieval.hits
        .filter(h => h?.doc?.cloudAiEnabled !== false && (!h?.doc?.dataClassification || h.doc.dataClassification === DATA_CLASSIFICATION.PUBLIC))
        .map(h => ({
          sourceLabel: h.doc.sourceLabel,
          dataClassification: h.doc.dataClassification || DATA_CLASSIFICATION.PUBLIC,
          cloudAiEnabled: h.doc.cloudAiEnabled !== false,
          text: compressPassage(`${h.doc.title}: ${h.doc.text}`, message, 420)
        }));

      const { systemInstruction, messages } = buildAgentContext({
        config,
        pageContext: safePageContext,
        history: [...cloudEligibleHistory, { role: 'user', content: message, classification: DATA_CLASSIFICATION.PUBLIC, isSensitive: false, cloudEligible: true }],
        evidence: {
          structuredRecords: publicStructuredRecords,
          connectors,
          retrievedChunks: publicChunks,
          stateSummary: safeStateSummary
        }
      });

      const { defs, nameToConn } = buildConnectorToolDefinitions(cloudEligibleConnectors);
      const executeTool = async (fnName, fnArgs) => {
        const conn = nameToConn.get(fnName);
        // Independent backend permission check — NEVER trust LLM tool call!
        if (!conn || !isConnectorCloudEligible(conn)) return { ok: false, error: 'permission_denied' };
        try {
          const out = await conn.query(fnArgs || {}, agentContext);
          if (!out || !out.ok) return out || { ok: false, error: 'connector_unavailable' };
          return {
            ...out,
            records: Array.isArray(out.records) ? out.records.map(r => projectCloudToolRecord(r, conn)) : []
          };
        } catch {
          return { ok: false, error: 'connector_unavailable' };
        }
      };

      const maxMsgRounds = Math.max(1, Number(this.usageTracker.maxProviderRounds) || 3);
      let msgRoundsUsed = 0;
      const concurrencyAcquired = typeof this.usageTracker.acquireConcurrencySlot === 'function'
        ? this.usageTracker.acquireConcurrencySlot()
        : true;
      if (concurrencyAcquired) try {
        let budgetExhausted = false;
        for (let i = 0; i < candidates.length && !budgetExhausted; i += 1) {
          const provider = candidates[i];
          const remainingMsgRounds = maxMsgRounds - msgRoundsUsed;
          if (remainingMsgRounds <= 0) break;

          const roundReservations = [];
          const beforeRound = async () => {
            if (msgRoundsUsed >= maxMsgRounds) {
              budgetExhausted = true;
              return { ok: false, reason: 'max_provider_rounds' };
            }
            const rr = this.usageTracker.reserveRound({
              configId,
              sessionId,
              countVisitorMessage: msgRoundsUsed === 0
            });
            if (!rr.ok) {
              budgetExhausted = true;
              return rr;
            }
            msgRoundsUsed += 1;
            roundReservations.push(rr);
            return { ok: true };
          };

          // Enforce strict per-round cap EVEN for mock/custom providers that ignore `beforeRound`!
          // If a provider doesn't call `beforeRound`, reserve 1 round BEFORE invoking it.
          let preReserved = null;
          const wrapBeforeRound = async () => {
            if (preReserved) {
              // Provider supports beforeRound — reuse the pre-reserved slot on round 1!
              const reused = preReserved;
              preReserved = null;
              return { ok: reused.ok };
            }
            return beforeRound();
          };
          const initialCheck = await beforeRound();
          if (!initialCheck.ok) break;
          preReserved = initialCheck;

          try {
            const collectedEvidence = [...publicStructuredRecords];
            const bufferedChunks = [];
            const mStart = Date.now();
            const result = await provider.generate({
              messages,
              systemInstruction,
              tools: defs,
              maxRounds: remainingMsgRounds,
              beforeRound: wrapBeforeRound,
              executeTool: async (fnName, fnArgs) => {
                const out = await executeTool(fnName, fnArgs);
                if (Array.isArray(out?.records)) collectedEvidence.push(...out.records);
                return out;
              },
              signal,
              onStatus,
              // Buffer provider chunks until FULL validation succeeds so rejected/leaked/unverified
              // output NEVER reaches visitors and fallback text is NEVER appended to rejected partials!
              onChunk: chunk => {
                if (chunk) bufferedChunks.push(chunk);
              }
            });
            timings.modelMs += Date.now() - mStart;

            // If a mock provider made >1 actual round WITHOUT calling beforeRound, account for extras
            const reportedRounds = Math.max(roundReservations.length, Number(result.usage?.providerRequests) || 1);
            for (let extra = roundReservations.length; extra < reportedRounds; extra += 1) {
              const er = this.usageTracker.reserveRound({ configId, sessionId });
              if (er.ok) roundReservations.push(er);
              else budgetExhausted = true;
            }

            const candidateText = String(result.text || bufferedChunks.join('')).trim();
            const kb = config?.knowledgeBase || {};
            const policyText = [kb.shippingPolicy, kb.returnPolicy, kb.refundPolicy, kb.discountPolicy, kb.hours, kb.pricing, kb.bookingInfo].filter(Boolean).join(' ');
            const knowledgeText = [policyText, ...retrieval.hits.map(h => h.doc.text || '')].filter(Boolean).join(' ');
            const vStart = Date.now();
            const check = validateModelResponse(candidateText, {
              configId,
              defaultCurrency: config?.currency || 'INR',
              evidenceRecords: collectedEvidence,
              knowledgeText
            });
            timings.validationMs += Date.now() - vStart;

            if (check.ok) {
              if (toolHit?.nextQueryState) {
                applyStateUpdate(session, toolHit.nextQueryState, configId, verifiedCustomerId);
              }
              this.registry.recordSuccess(provider.name);
              roundReservations.forEach((rr, idx) => {
                this.usageTracker.recordRoundOutcome(rr, {
                  provider: provider.name,
                  inputTokens: idx === 0 ? (result.usage?.inputTokens || 0) : 0,
                  outputTokens: idx === 0 ? (result.usage?.outputTokens || 0) : 0,
                  isToolRound: idx > 0 && (result.toolsCalled?.length || 0) > 0,
                  status: 'ok'
                });
              });
              if (typeof onChunk === 'function') {
                if (bufferedChunks.length > 0 && bufferedChunks.join('').trim() === check.text) {
                  for (const piece of bufferedChunks) onChunk(piece);
                } else {
                  onChunk(check.text);
                }
              }
              return finish({
                response: check.text,
                cards: toolHit?.cards || [],
                isAI: true,
                isSensitive: false,
                classification: DATA_CLASSIFICATION.PUBLIC,
                source: provider.name,
                model: result.model || provider.model,
                engine: provider.name,
                toolsCalled: result.toolsCalled || [],
                matched: true,
                intent: plan.intent,
                sources: result.sources || [],
                evidence: buildEvidenceRecords(collectedEvidence, { sourceId: provider.name, defaultCurrency: config?.currency || 'INR' }),
                countIsExact: toolHit?.countIsExact,
                freshnessStatus: toolHit?.freshnessStatus || 'current',
                unavailableSources: toolHit?.unavailableSources || [],
                offerLead: false,
                avoidedCloudCall: false
              });
            }
            // Invalid, leaked, or factually mismatched output — STILL count all billable rounds & tokens!
            roundReservations.forEach((rr, idx) => {
              this.usageTracker.recordRoundOutcome(rr, {
                provider: provider.name,
                inputTokens: idx === 0 ? (result.usage?.inputTokens || 0) : 0,
                outputTokens: idx === 0 ? (result.usage?.outputTokens || 0) : 0,
                isToolRound: idx > 0 && (result.toolsCalled?.length || 0) > 0,
                status: 'rejected',
                errorCode: check.reason || 'validation_failed'
              });
            });
          } catch (err) {
            const isBudgetErr = err?.code === 'budget_exhausted';
            if (!isBudgetErr) this.registry.recordFailure(provider.name);
            else budgetExhausted = true;
            roundReservations.forEach(rr => {
              this.usageTracker.recordRoundOutcome(rr, {
                provider: provider.name,
                status: 'error',
                errorCode: err?.code || 'unknown'
              });
            });
            if (!isBudgetErr && i === 0 && candidates.length > 1 && typeof onStatus === 'function') {
              onStatus('Switching to backup AI provider…');
            }
          }
        }
      } finally {
        if (typeof this.usageTracker.releaseConcurrencySlot === 'function') {
          this.usageTracker.releaseConcurrencySlot();
        }
      }
    }

    // ------------------------------------------------------------------
    // 5. Fallback to verified tool result if cloud AI failed/rejected
    // ------------------------------------------------------------------
    if (toolHit && toolHit.handled && toolHit.answer) {
      if (toolHit.nextQueryState) {
        applyStateUpdate(session, toolHit.nextQueryState, configId, verifiedCustomerId);
      }
      emitTextIfStreaming(toolHit.answer);
      return finish({
        response: toolHit.answer,
        cards: toolHit.cards || [],
        isAI: false,
        source: 'local-structured-fallback',
        engine: retrieval.mode,
        toolsCalled: toolHit.toolUsed ? [toolHit.toolUsed] : [],
        matched: Boolean(toolHit.matched),
        intent: toolHit.intent,
        sources: toolHit.sources || [],
        evidence: toolHit.isSensitive ? [] : buildEvidenceRecords(toolHit.records || [], { sourceId: toolHit.toolUsed || 'connector', defaultCurrency: config?.currency || 'INR' }),
        countIsExact: toolHit.countIsExact,
        freshnessStatus: toolHit.freshnessStatus || 'current',
        unavailableSources: toolHit.unavailableSources || [],
        offerLead: false,
        cached: false
      });
    }

    // ------------------------------------------------------------------
    // 6. Offline Hybrid Semantic / BM25 FAQ Match
    // ------------------------------------------------------------------
    if (topHit && topHit.confidence.level === 'high' && topHit.doc.kind === 'faq' && topHit.doc.answer) {
      if (this.registry.primaryName !== 'local') this.usageTracker.recordLocalAvoided(configId);
      emitTextIfStreaming(topHit.doc.answer);
      return finish({
        response: topHit.doc.answer,
        cards: [],
        isAI: false,
        source: retrieval.mode === 'smart' ? 'local-semantic' : 'local-bm25',
        engine: retrieval.mode,
        confidence: topHit.confidence,
        toolsCalled: [],
        matched: true,
        intent: 'faq',
        sources: [{ label: topHit.doc.sourceLabel, type: 'faq' }],
        offerLead: false,
        cached: retrieval.cached
      });
    }

    // ------------------------------------------------------------------
    // 6. Deterministic structured fallback engine (handles mixed intents, missing info, handoff)
    // ------------------------------------------------------------------
    const fb = getStructuredFallbackResponse(message, config, priorHistory);
    let finalAnswer = fb.answer;
    let matched = fb.matched;
    let source = fb.matched ? `local-${retrieval.mode}` : 'local-unmatched';
    let sources = fb.sources || [];

    // Use a non-FAQ hybrid hit ONLY when confidence is high AND most query terms matched (avoids 1-word false positives!)
    if (!matched && topHit && topHit.confidence.level === 'high' && topHit.matchRatio >= 0.6 && topHit.doc.text) {
      finalAnswer = `**${topHit.doc.title}**\n${topHit.doc.text}`;
      matched = true;
      source = retrieval.mode === 'smart' ? 'local-semantic' : 'local-bm25';
      sources = [{ label: topHit.doc.sourceLabel, type: 'knowledge' }];
    }

    emitTextIfStreaming(finalAnswer);
    return finish({
      response: finalAnswer,
      cards: [],
      isAI: false,
      isSensitive: isSensitiveTurn,
      classification: turnClassification,
      source,
      engine: retrieval.mode,
      confidence: topHit?.confidence || null,
      toolsCalled: [],
      matched,
      intent: fb.intent || plan.intent,
      sources,
      offerLead: Boolean(fb.offerLead),
      cached: retrieval.cached
    });
  }
}

module.exports = { AiOrchestrator };
