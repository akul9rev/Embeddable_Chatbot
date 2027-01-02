'use strict';

const express = require('express');
const cors = require('cors');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const {
  sanitizeConfigId,
  isValidConfigId,
  createBlankConfig,
  normalizeConfig,
  getConfigWarnings,
  isPlaceholderEmail,
  toPublicWidgetConfig,
  buildSystemInstruction
} = require('./config-store');
const { getStructuredFallbackResponse } = require('./fallback-engine');
const { fetchWebsiteConfig, extractWebsiteOnboarding } = require('./url-inspector');
const { importStructuredKnowledge } = require('./knowledge-importer');
const { StorageAdapter } = require('./storage');
const { dispatchLeadNotifications } = require('./notifications');
const { authenticateAdmin, canAccessConfig, requireConfigScope, safeEqual } = require('./auth');
const { ConnectorRegistry } = require('./connectors/registry');
const { verifyCustomerToken, signCustomerToken } = require('./agent/customer-auth');
const { ProviderRegistry } = require('./ai/provider-registry');
const { UsageTracker } = require('./ai/usage-tracker');
const { AiOrchestrator } = require('./ai/ai-orchestrator');
const { EmbeddingService } = require('./intelligence/embedding-service');
const { HybridRetriever } = require('./intelligence/hybrid-retriever');
const { BusinessProfileStore } = require('./understanding/business-profile');
const { parseNaturalLanguageRule } = require('./understanding/field-mapper');
const { validateFieldMappings } = require('./understanding/mapping-validator');
const { discoverPostgresSchema } = require('./understanding/schema-discovery');
const { detectSchemaChanges } = require('./understanding/schema-monitor');
const { BUSINESS_TEMPLATES } = require('./understanding/entity-detector');
const { compileKnowledgeProfile } = require('./understanding/knowledge-compiler');
const { analyzeSpreadsheetCsv, normalizeSpreadsheetRecords, applyBusinessRulesToRecords, buildHumanDiscoverySummary } = require('./understanding/business-discovery');
const { discoverIntegrationPath } = require('./understanding/platform-assistant');
const { recommendStorage } = require('./storage/storage-recommender');
const { migrateJsonDirToAdapter } = require('./storage/migration-tool');
const {
  DATA_CLASSIFICATION,
  classifyMessageSensitivity,
  sanitizePageContext,
  sanitizeLeadPageUrl,
  isAllowedConnectorApiKeyEnv,
  isAllowedConnectorDbEnv,
  isSafeHttpHeaderName,
  stripInternalKeys
} = require('./security/privacy-policy');

const PACKAGE_JSON = require(path.join(__dirname, '..', 'package.json'));

const app = express();
const PORT = process.env.PORT === '0' ? 0 : Number(process.env.PORT) || 3000;
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = Number(process.env.RATE_LIMIT_MAX_REQUESTS) || 120;
const CHAT_RATE_LIMIT_MAX = Number(process.env.CHAT_RATE_LIMIT_MAX) || 30;
const DAILY_AI_REQUEST_CAP = Math.max(0, Number(process.env.DAILY_AI_REQUEST_CAP) || 0);
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS) || 60 * 60 * 1000;
const STORE_CONVERSATIONS = String(process.env.STORE_CONVERSATIONS || 'false').toLowerCase() === 'true';
const CONVERSATION_RETENTION_DAYS = Math.min(365, Math.max(1, Number(process.env.CONVERSATION_RETENTION_DAYS) || 30));
const MAX_MESSAGE_LENGTH = 4000;
const MAX_HISTORY_TURNS = 20;
const MAX_SESSIONS = 2000;

const storage = new StorageAdapter();
const connectorRegistry = new ConnectorRegistry({ storage });
const profileStore = new BusinessProfileStore({ storage });
const providerRegistry = new ProviderRegistry();
const usageTracker = new UsageTracker({ dailyGlobalCap: DAILY_AI_REQUEST_CAP });
const embeddingService = new EmbeddingService();
const hybridRetriever = new HybridRetriever(embeddingService);
const orchestrator = new AiOrchestrator({
  registry: providerRegistry,
  usageTracker,
  embeddingService,
  hybridRetriever
});

// Security headers
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

app.use(express.json({ limit: '3mb' }));
app.use(express.urlencoded({ extended: false }));

// Scoped CORS honoring ALLOWED_ORIGINS / WIDGET_ORIGINS.
// Only anonymous widget endpoints allow cross-origin embedding by default;
// conversation history and admin endpoints stay same-origin unless allowlisted.
const rawOrigins = (process.env.ALLOWED_ORIGINS || process.env.WIDGET_ORIGINS || '').trim();
const allowedOriginsList = rawOrigins && rawOrigins !== '*'
  ? rawOrigins.split(',').map(o => o.trim()).filter(Boolean)
  : null;

const widgetCors = cors({
  origin(origin, callback) {
    if (!origin || !allowedOriginsList) return callback(null, true);
    if (allowedOriginsList.includes(origin)) return callback(null, true);
    return callback(new Error(`Origin ${origin} is not allowed by CORS`));
  },
  credentials: false,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Admin-Key', 'X-Session-Token', 'X-Customer-Token']
});

app.use('/api/widget', widgetCors);
app.use('/api/chat', (req, res, next) => {
  if (req.path.startsWith('/history/') && !allowedOriginsList) {
    return next();
  }
  return widgetCors(req, res, next);
});
app.use('/api/leads', widgetCors);
app.use('/api/feedback', widgetCors);
app.use('/api/health', widgetCors);

app.use((err, req, res, next) => {
  if (err && err.message && err.message.includes('not allowed by CORS')) {
    return res.status(403).json({ success: false, error: 'Origin not allowed' });
  }
  return next(err);
});

// Static assets resolved from __dirname
const WIDGET_DIR = path.join(__dirname, '..', 'widget');
const DEMO_DIR = path.join(__dirname, '..', 'demo');
const DIST_DIR = path.join(__dirname, '..', 'dist');

app.use('/widget', express.static(WIDGET_DIR, { maxAge: '1h' }));
app.use('/demo', express.static(DEMO_DIR));
if (fs.existsSync(DIST_DIR)) {
  app.use('/dist', express.static(DIST_DIR, { maxAge: '1h' }));
}

app.get('/favicon.ico', (req, res) => res.status(204).end());

app.get('/', (req, res) => {
  const indexHtml = path.join(DEMO_DIR, 'index.html');
  if (fs.existsSync(indexHtml)) return res.sendFile(indexHtml);
  return res.json({ name: 'Embeddable Chatbot API', version: PACKAGE_JSON.version });
});

app.get(['/dashboard', '/dashboard/*', '/onboarding'], (req, res) => {
  const dashHtml = path.join(DEMO_DIR, 'dashboard.html');
  if (fs.existsSync(dashHtml)) return res.sendFile(dashHtml);
  return res.status(404).json({ success: false, error: 'Dashboard page not found.' });
});

// In-memory bounded session & rate-limit stores
const chatSessions = new Map();
const rateLimitMap = new Map();
const chatRateLimitMap = new Map();

function cleanupMemoryStores() {
  const now = Date.now();
  for (const [k, v] of rateLimitMap.entries()) {
    if (now > v.resetTime) rateLimitMap.delete(k);
  }
  for (const [k, v] of chatRateLimitMap.entries()) {
    if (now > v.resetTime) chatRateLimitMap.delete(k);
  }
  for (const [id, session] of chatSessions.entries()) {
    if (now - session.lastActivityMs > SESSION_TTL_MS) chatSessions.delete(id);
  }
}

const cleanupTimer = setInterval(cleanupMemoryStores, 5 * 60 * 1000);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

function createRateLimiter(store, maxRequests, message) {
  return (req, res, next) => {
    const clientId = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const existing = store.get(clientId);

    if (!existing || now > existing.resetTime) {
      store.set(clientId, { count: 1, resetTime: now + RATE_LIMIT_WINDOW_MS });
      return next();
    }

    if (existing.count >= maxRequests) {
      const retryAfter = Math.max(1, Math.ceil((existing.resetTime - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ success: false, error: message, retryAfter });
    }

    existing.count += 1;
    return next();
  };
}

const rateLimit = createRateLimiter(rateLimitMap, RATE_LIMIT_MAX_REQUESTS, 'Too many requests. Please wait a moment and try again.');
const chatRateLimit = createRateLimiter(chatRateLimitMap, CHAT_RATE_LIMIT_MAX, 'Too many messages right now. Please wait a moment and try again.');

function sanitizeSessionId(rawId) {
  if (typeof rawId === 'string') {
    const trimmed = rawId.trim();
    if (/^[a-zA-Z0-9_-]{6,128}$/.test(trimmed)) return trimmed;
  }
  return 'session_' + crypto.randomBytes(16).toString('hex');
}

// Namespace in-memory sessions by configId so different businesses never leak state!
function sessionMapKey(configId, sessionId) {
  return `${sanitizeConfigId(configId)}::${sessionId}`;
}

function getOrCreateSession(sessionId, configId) {
  const key = sessionMapKey(configId, sessionId);
  let session = chatSessions.get(key);
  if (!session) {
    if (chatSessions.size >= MAX_SESSIONS) {
      const oldestKey = chatSessions.keys().next().value;
      if (oldestKey) chatSessions.delete(oldestKey);
    }
    const nowIso = new Date().toISOString();
    session = {
      id: sessionId,
      sessionToken: crypto.randomBytes(24).toString('base64url'),
      configId: sanitizeConfigId(configId),
      messages: [],
      createdAt: nowIso,
      lastActivity: nowIso,
      lastActivityMs: Date.now()
    };
    chatSessions.set(key, session);
  }
  return session;
}

function validateChatPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Invalid request body. Expected a JSON object.' };
  }
  const rawMessage = body.message;
  if (typeof rawMessage !== 'string') {
    return { error: 'Please enter a message.' };
  }
  const message = rawMessage.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u200b-\u200f\ufeff]/g, '').trim();
  if (!message) {
    return { error: 'Please enter a message.' };
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return { error: `Message is too long (maximum ${MAX_MESSAGE_LENGTH} characters).` };
  }
  const rawConfigId = body.configId === undefined || body.configId === null || body.configId === '' ? 'default' : String(body.configId).trim();
  if (!isValidConfigId(rawConfigId)) {
    return { error: 'Invalid configId.' };
  }
  const configId = sanitizeConfigId(rawConfigId);
  const sessionId = sanitizeSessionId(body.sessionId);
  const pageContext = body.pageContext && typeof body.pageContext === 'object' && !Array.isArray(body.pageContext) ? body.pageContext : null;
  const includeDraft = Boolean(body.previewDraft);
  return { message, configId, sessionId, pageContext, includeDraft };
}

function sanitizeHexParam(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/^#/, '');
  if (/^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(cleaned)) {
    return '#' + cleaned.toLowerCase();
  }
  return null;
}

function escapeHtmlAttr(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function csvCell(value) {
  const str = String(value ?? '');
  // Guard against CSV formula injection in spreadsheet tools
  const neutralized = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

function unavailableWidget(res) {
  return res.status(404).json({ success: false, error: 'This chatbot is unavailable or has not been published yet.' });
}

async function resolveEffectiveConfig(configId, body, allowDraft = false) {
  const includeDraft = Boolean(allowDraft && body?.previewDraft);
  const base = await storage.getWidgetConfig(configId, { includeDraft, publishedOnly: !includeDraft });
  if (!base || base.id !== configId) return null;
  if (body?.context && typeof body.context === 'object' && typeof body.context.businessName === 'string') {
    const safeName = body.context.businessName.trim().slice(0, 80);
    if (safeName) return { ...base, businessName: safeName };
  }
  return base;
}

function canPreviewDraft(req, configId) {
  if (!req.body?.previewDraft) return false;
  const authHeader = req.get('Authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const provided = (req.get('X-Admin-Key') || bearer || '').trim();
  if (!provided) return false;
  const globalKey = (process.env.ADMIN_API_KEY || '').trim();
  if (globalKey && safeEqual(globalKey, provided)) return true;
  try {
    const bizKeys = JSON.parse(process.env.BUSINESS_API_KEYS || '{}');
    const expected = bizKeys && typeof bizKeys === 'object' ? bizKeys[String(configId).toLowerCase()] : null;
    if (typeof expected === 'string' && safeEqual(expected, provided)) return true;
  } catch {}
  return false;
}

function invalidateConfigCaches(configId) {
  const cid = sanitizeConfigId(configId);
  hybridRetriever.queryCache.invalidatePrefix(`${cid}::`);
  for (const s of chatSessions.values()) {
    if (s.configId === cid) {
      const prevState = s.conversationState || s.lastQueryState;
      const keptQuote = prevState?.quotationState && prevState.quotationState.configId === cid
        ? prevState.quotationState
        : null;
      // Invalidate stale cached retrieval records while preserving quotation IDs/quantities
      // so the next turn revalidates LIVE prices and stock against the refreshed catalog!
      const refreshedState = keptQuote
        ? {
            configId: cid,
            intent: null,
            capability: prevState.capability || null,
            connectorId: null,
            selectedProduct: null,
            lastRecords: [],
            pendingClarification: null,
            quotationState: keptQuote,
            verifiedCustomerId: prevState.verifiedCustomerId || null,
            updatedAt: Date.now()
          }
        : null;
      s.conversationState = refreshedState;
      s.lastQueryState = refreshedState;
    }
  }
}

/**
 * Builds a collision-free, Unicode-safe sourceKey and connectorId from a display
 * name (preserving ASCII readability when present + SHA-256 digest of NFC name).
 * Ensures distinct non-ASCII names (e.g. `फैन` vs `लाइट`) and names sharing a
 * long ASCII prefix NEVER collide or overwrite each other!
 */
function buildStableSourceIdentity(configId, sourceName) {
  const nfc = String(sourceName || 'Spreadsheet Catalog').trim().normalize('NFC').toLowerCase();
  const digest = crypto.createHash('sha256').update(nfc).digest('hex').slice(0, 10);
  const ascii = nfc.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
  const slug = ascii ? `${ascii}_${digest}` : `src_${digest}`;
  return {
    nfcName: nfc,
    sourceKey: `${configId}:${slug}`,
    connectorId: `sheet_${configId}_${slug}`
  };
}

/**
 * Centralized spreadsheet preparation pipeline used by BOTH spreadsheet replacement
 * and combined dashboard publication.
 *
 * Ownership & Rule preservation invariants:
 *   - Every connector OWNS its own `businessRules` (NEVER inherits another
 *     connector's rules from `profileStore.rules`!).
 *   - `clearRules: true` -> intentional persistent removal (`rulesCleared: true`, `businessRules: []`).
 *   - non-empty `rules` array -> validate and apply explicit connector rules (`rulesCleared: false`).
 *   - omitted `rules` (or empty `[]` without `clearRules: true`) -> preserve ONLY
 *     `existingMatch.businessRules` when refreshing that exact connector!
 */
async function prepareSpreadsheetImport({ configId, sheet = {}, mode = 'replace' }) {
  const analysis = analyzeSpreadsheetCsv(sheet.csvText || sheet.content || '', {
    sourceName: sheet.sourceName || 'Spreadsheet Catalog'
  });
  const userMappings = Array.isArray(sheet.mappings) && sheet.mappings.length ? sheet.mappings : analysis.mappings;
  const val = validateFieldMappings(userMappings);
  if (!val.ok) {
    const err = new Error(val.errors.join(' '));
    err.status = 400;
    err.validation = val;
    throw err;
  }

  const capability = analysis.detectedBusinessType.primary === 'restaurant' ? 'menu'
    : analysis.detectedBusinessType.primary === 'education' ? 'courses'
      : 'products';
  const fullSourceName = String(sheet.sourceName || 'Spreadsheet Catalog').trim();
  if (fullSourceName.length > 2000) {
    const err = new Error('Spreadsheet sourceName is too long (maximum 2,000 characters).');
    err.status = 400;
    throw err;
  }
  const sourceName = fullSourceName.slice(0, 80);
  // Hash FULL un-truncated NFC name BEFORE shortening for display so distinct
  // long names sharing an 80-char prefix never collide or overwrite each other!
  const identity = buildStableSourceIdentity(configId, fullSourceName);
  const sourceKey = identity.sourceKey;
  const existingDefs = connectorRegistry.loadAllDefs(configId);
  const explicitConnectorId = typeof sheet.connectorId === 'string' && sheet.connectorId.trim() ? sheet.connectorId.trim() : null;
  const legacyAsciiSlug = fullSourceName.length <= 80
    ? fullSourceName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 36)
    : '';
  const existingMatch = explicitConnectorId
    ? (existingDefs.find(d => !d.isDemoSeed && d.id === explicitConnectorId) || null)
    : (mode === 'replace'
        ? (existingDefs.find(d => !d.isDemoSeed && (
            d.sourceKey === sourceKey ||
            (!d.sourceKey && (
              String(d.name || '').trim().normalize('NFC').toLowerCase() === identity.nfcName ||
              (legacyAsciiSlug && d.id === `sheet_${configId}_${legacyAsciiSlug}`)
            ))
          )) || null)
        : null);
  const prevProfile = await profileStore.getAsync(configId);

  // Connector-scoped rules ONLY — never bleed another connector's rules via profileStore!
  const priorRules = (existingMatch && !existingMatch.rulesCleared && Array.isArray(existingMatch.businessRules) && existingMatch.businessRules.length > 0)
    ? existingMatch.businessRules
    : [];

  let effectiveRules;
  let preservedExistingRules = false;
  let rulesCleared = false;
  if (sheet.clearRules === true) {
    effectiveRules = [];
    rulesCleared = true;
  } else if (Array.isArray(sheet.rules) && sheet.rules.length > 0) {
    effectiveRules = sheet.rules;
    rulesCleared = false;
  } else if (existingMatch?.rulesCleared === true) {
    effectiveRules = [];
    rulesCleared = true;
  } else {
    effectiveRules = priorRules;
    preservedExistingRules = priorRules.length > 0;
  }

  const baseNorm = normalizeSpreadsheetRecords(analysis.allRecords, userMappings, analysis.currency);
  const ruled = applyBusinessRulesToRecords(
    analysis.allRecords,
    baseNorm.normalizedRows,
    baseNorm.allowedFields,
    effectiveRules
  );

  // Refuse unsafe refresh when preserved rules could not be applied (e.g. required column removed!)
  if (preservedExistingRules && Array.isArray(ruled.warnings) && ruled.warnings.length > 0 && sheet.allowSkippedRules !== true) {
    const err = new Error(`Refused spreadsheet refresh because preserved business rule(s) could not be applied: ${ruled.warnings.join(' | ')}`);
    err.status = 400;
    err.ruleWarnings = ruled.warnings;
    throw err;
  }

  const connectorId = existingMatch
    ? existingMatch.id
    : (mode === 'add' ? `${identity.connectorId}_${crypto.randomBytes(3).toString('hex')}` : identity.connectorId);
  const explicitPriority = Number.isFinite(Number(sheet.priority)) ? Number(sheet.priority) : undefined;
  const excludedCount = Math.max(0, baseNorm.normalizedRows.length - ruled.rows.length);

  return {
    analysis,
    val,
    existingMatch,
    prevProfile,
    connectorId,
    sourceName,
    sourceKey,
    capability,
    priority: existingMatch ? explicitPriority : (explicitPriority ?? 10),
    nextVersion: existingMatch ? (Number(existingMatch.version) || 1) + 1 : 1,
    normalizedRows: ruled.rows,
    allowedFields: ruled.allowedFields,
    appliedRules: ruled.appliedRules,
    ruleWarnings: ruled.warnings,
    preservedExistingRules,
    rulesCleared,
    excludedCount
  };
}

async function recordChatOutcome({ config, session, message, replyText, matched, isAI, source, isSensitive = false, classification = DATA_CLASSIFICATION.PUBLIC }) {
  const nowIso = new Date().toISOString();
  const cloudEligible = !isSensitive && classification === DATA_CLASSIFICATION.PUBLIC;
  // Also ensure the preceding user message carries the final turn sensitivity label
  if (session.messages.length > 0 && session.messages[session.messages.length - 1].role === 'user') {
    const lastUser = session.messages[session.messages.length - 1];
    if (isSensitive) {
      lastUser.isSensitive = true;
      lastUser.cloudEligible = false;
      lastUser.classification = classification;
    }
  }
  session.messages.push({
    role: 'assistant',
    content: replyText,
    timestamp: nowIso,
    classification,
    isSensitive,
    cloudEligible
  });
  // Enforce bounded conversation history (MAX_HISTORY_TURNS user+assistant pairs)
  const maxMsgs = MAX_HISTORY_TURNS * 2;
  if (session.messages.length > maxMsgs) {
    session.messages = session.messages.slice(-maxMsgs);
  }
  session.lastActivity = nowIso;
  session.lastActivityMs = Date.now();

  const shouldStore = (STORE_CONVERSATIONS || config.storeConversations === true) && !config.isDemo;
  if (shouldStore) {
    const retentionDays = Number(config.retentionDays) || CONVERSATION_RETENTION_DAYS;
    storage.saveConversation(session, { retentionDays }).catch(() => {});
  }

  storage.recordEvent(config.id, 'message', session.id, { source }).catch(() => {});
  storage.recordEvent(config.id, isAI ? 'ai_reply' : 'fallback_reply', session.id, { matched }).catch(() => {});

  if (!matched && !isSensitive && !/\b(hi|hello|hey|thanks|bye)\b/i.test(message)) {
    storage.recordUnanswered(config.id, message).catch(() => {});
  }
}

// =====================================================================
// PUBLIC HEALTH & READINESS
// =====================================================================

app.get('/api/health', (req, res) => {
  const aiStatus = providerRegistry.getPublicStatus();
  const usage = usageTracker.getSummary();
  const activeCloud = Boolean(aiStatus.activeCloudProvider);
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    version: PACKAGE_JSON.version,
    aiConfigured: activeCloud,
    aiProvider: aiStatus.primaryProvider,
    activeCloudProvider: aiStatus.activeCloudProvider,
    model: aiStatus.activeModel,
    localProfile: embeddingService.getActiveProfile(),
    storage: storage.mode,
    webhookConfigured: Boolean((process.env.LEAD_WEBHOOK_URL || '').trim()),
    dailyAiCap: usage.dailyCap,
    aiRequestsToday: usage.cloudRequests,
    localCallsAvoided: usage.localCallsAvoided,
    activeSessions: chatSessions.size,
    uptimeSeconds: Math.floor(process.uptime())
  });
});

app.get('/api/ready', async (req, res) => {
  try {
    const status = await storage.ping();
    res.json({ ready: true, storage: status.mode, aiConfigured: Boolean(providerRegistry.getActiveProvider()) });
  } catch {
    res.status(503).json({ ready: false, error: 'Storage unavailable.' });
  }
});

// =====================================================================
// PUBLIC WIDGET CONFIGS & CHAT
// =====================================================================

app.get('/api/widget/configs', async (req, res, next) => {
  try {
    const configs = await storage.listWidgetConfigs({ publishedOnly: true });
    res.json({ success: true, configs });
  } catch (error) {
    next(error);
  }
});

app.get('/api/widget/config/:configId?', async (req, res, next) => {
  try {
    const rawConfigId = req.params.configId === undefined || req.params.configId === '' ? 'default' : String(req.params.configId).trim();
    if (!isValidConfigId(rawConfigId)) {
      return res.status(400).json({ success: false, error: 'Invalid configId.' });
    }
    const configId = sanitizeConfigId(rawConfigId);
    const config = await storage.getWidgetConfig(configId, { includeDraft: false, publishedOnly: true });
    if (!config || config.id !== configId) return unavailableWidget(res);
    res.json({
      success: true,
      configId: config.id,
      config: toPublicWidgetConfig(config)
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/widget/generate-from-url', rateLimit, async (req, res) => {
  try {
    const generated = await fetchWebsiteConfig(req.body?.url);
    return res.json({ success: true, config: generated });
  } catch (error) {
    const msg = error?.message || 'Could not read that website.';
    const isClientError = /invalid|valid website|only http|embedded credentials|private or local|blocked ip|domain name|html page/i.test(msg);
    return res.status(isClientError ? 400 : 502).json({ success: false, error: msg });
  }
});

app.post('/api/chat', chatRateLimit, async (req, res) => {
  const validated = validateChatPayload(req.body);
  if (validated.error) {
    return res.status(400).json({ success: false, error: validated.error });
  }

  const { message, configId, sessionId, pageContext } = validated;
  const allowDraft = canPreviewDraft(req, configId);
  const config = await resolveEffectiveConfig(configId, req.body, allowDraft);
  if (!config) return unavailableWidget(res);
  const session = getOrCreateSession(sessionId, config.id);
  const priorHistory = [...session.messages];
  const connectors = connectorRegistry.getConnectorsForConfig(config.id, { enabledOnly: true });
  const rawCustomerToken = req.body?.customerToken || req.get('X-Customer-Token') || '';
  const verifiedCustomer = verifyCustomerToken(rawCustomerToken, config.id);

  const safePageContext = sanitizePageContext(pageContext, {
    sharePageContext: config.sharePageContext !== false,
    allowedOrigins: config.allowedOrigins
  });
  const msgSens = classifyMessageSensitivity(message);
  session.messages.push({
    role: 'user',
    content: message,
    timestamp: new Date().toISOString(),
    classification: msgSens.classification,
    isSensitive: msgSens.isSensitive,
    cloudEligible: msgSens.cloudEligible
  });

  const result = await orchestrator.handleMessage({
    message,
    config,
    session,
    priorHistory,
    connectors,
    verifiedCustomerId: verifiedCustomer ? verifiedCustomer.customerId : null,
    pageContext: safePageContext
  });

  await recordChatOutcome({
    config,
    session,
    message,
    replyText: result.response,
    matched: result.matched,
    isAI: result.isAI,
    source: result.source,
    isSensitive: Boolean(result.isSensitive || msgSens.isSensitive),
    classification: result.classification || msgSens.classification
  });

  return res.json({
    success: true,
    response: result.response,
    cards: result.cards || [],
    sessionId,
    sessionToken: session.sessionToken,
    isAI: result.isAI,
    source: result.source,
    engine: result.engine,
    model: result.model || null,
    toolsCalled: result.toolsCalled || [],
    matched: result.matched,
    intent: result.intent,
    authRequired: Boolean(result.authRequired),
    confidence: result.confidence || null,
    avoidedCloudCall: Boolean(result.avoidedCloudCall),
    cached: Boolean(result.cached),
    countIsExact: result.countIsExact,
    freshnessStatus: result.freshnessStatus || 'current',
    unavailableSources: result.unavailableSources || [],
    latencyMs: result.latencyMs,
    sources: result.sources || [],
    offerLead: Boolean(result.offerLead),
    timestamp: session.lastActivity
  });
});

app.post('/api/chat/stream', chatRateLimit, async (req, res) => {
  const validated = validateChatPayload(req.body);
  if (validated.error) {
    return res.status(400).json({ success: false, error: validated.error });
  }

  const { message, configId, sessionId, pageContext } = validated;
  const allowDraft = canPreviewDraft(req, configId);
  const config = await resolveEffectiveConfig(configId, req.body, allowDraft);
  if (!config) return unavailableWidget(res);
  const session = getOrCreateSession(sessionId, config.id);
  const priorHistory = [...session.messages];
  const connectors = connectorRegistry.getConnectorsForConfig(config.id, { enabledOnly: true });
  const rawCustomerToken = req.body?.customerToken || req.get('X-Customer-Token') || '';
  const verifiedCustomer = verifyCustomerToken(rawCustomerToken, config.id);

  const safePageContext = sanitizePageContext(pageContext, {
    sharePageContext: config.sharePageContext !== false,
    allowedOrigins: config.allowedOrigins
  });
  const msgSens = classifyMessageSensitivity(message);
  session.messages.push({
    role: 'user',
    content: message,
    timestamp: new Date().toISOString(),
    classification: msgSens.classification,
    isSensitive: msgSens.isSensitive,
    cloudEligible: msgSens.cloudEligible
  });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const sendEvent = (event, payload) => {
    if (!res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    }
  };

  let clientClosed = false;
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
      controller.abort();
    }
  });

  const activeCloud = providerRegistry.getActiveProvider();
  sendEvent('meta', { sessionId, sessionToken: session.sessionToken, isAI: Boolean(activeCloud), localProfile: embeddingService.getActiveProfile() });

  let emittedAnyChunk = false;
  const result = await orchestrator.handleMessage({
    message,
    config,
    session,
    priorHistory,
    connectors,
    verifiedCustomerId: verifiedCustomer ? verifiedCustomer.customerId : null,
    pageContext: safePageContext,
    signal: controller.signal,
    onStatus: statusText => sendEvent('status', { text: statusText }),
    onChunk: chunkText => {
      if (!clientClosed && chunkText) {
        emittedAnyChunk = true;
        if (chunkText.length > 24 && chunkText.includes(' ')) {
          for (const piece of chunkText.split(/(\s+)/)) {
            if (clientClosed) break;
            sendEvent('chunk', { text: piece });
          }
        } else {
          sendEvent('chunk', { text: chunkText });
        }
      }
    }
  });

  // For local single-shot responses, emit smooth word chunks so SSE clients stream progressively
  if (!result.isAI && !clientClosed && result.response && !emittedAnyChunk) {
    const words = result.response.split(/(\s+)/);
    for (const piece of words) {
      if (clientClosed) break;
      sendEvent('chunk', { text: piece });
      await new Promise(resolve => setTimeout(resolve, 4));
    }
  }

  await recordChatOutcome({
    config,
    session,
    message,
    replyText: result.response,
    matched: result.matched,
    isAI: result.isAI,
    source: result.source,
    isSensitive: Boolean(result.isSensitive || msgSens.isSensitive),
    classification: result.classification || msgSens.classification
  });

  sendEvent('done', {
    sessionId,
    isAI: result.isAI,
    source: result.source,
    engine: result.engine,
    model: result.model || null,
    toolsCalled: result.toolsCalled || [],
    matched: result.matched,
    intent: result.intent,
    cards: result.cards || [],
    sources: result.sources || [],
    offerLead: Boolean(result.offerLead),
    avoidedCloudCall: Boolean(result.avoidedCloudCall),
    countIsExact: result.countIsExact,
    freshnessStatus: result.freshnessStatus || 'current',
    unavailableSources: result.unavailableSources || [],
    latencyMs: result.latencyMs,
    response: result.response
  });
  return res.end();
});

function verifySessionHistoryAuth(req, configId, session) {
  // 1. Scoped admin key / superadmin access
  const adminKey = (req.get('X-Admin-Key') || '').trim();
  if (adminKey) {
    const globalKey = (process.env.ADMIN_API_KEY || '').trim();
    if (globalKey && safeEqual(globalKey, adminKey)) return true;
    try {
      const bizKeys = JSON.parse(process.env.BUSINESS_API_KEYS || '{}');
      const expected = bizKeys && typeof bizKeys === 'object' ? bizKeys[String(configId).toLowerCase()] : null;
      if (typeof expected === 'string' && safeEqual(expected, adminKey)) return true;
    } catch {}
  }
  // 2. Server-issued session ownership token
  const authHeader = req.get('Authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const provided = (req.get('X-Session-Token') || bearer || '').trim();
  if (!provided || !session?.sessionToken) return false;
  return safeEqual(session.sessionToken, provided);
}

app.get('/api/chat/history/:sessionId', (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const rawConfigId = req.query.configId === undefined || req.query.configId === '' ? 'default' : String(req.query.configId).trim();
  if (!isValidConfigId(rawConfigId)) {
    return res.status(400).json({ success: false, error: 'Invalid configId.' });
  }
  const configId = sanitizeConfigId(rawConfigId);
  const session = chatSessions.get(sessionMapKey(configId, sessionId));
  if (!session) {
    const provided = (req.get('X-Session-Token') || req.get('X-Admin-Key') || '').trim();
    if (!provided) return res.status(401).json({ success: false, error: 'Session token required.' });
    return res.json({ success: true, messages: [], sessionId, configId });
  }
  if (!verifySessionHistoryAuth(req, configId, session)) {
    return res.status(401).json({ success: false, error: 'Valid session ownership token required.' });
  }
  return res.json({
    success: true,
    messages: session.messages,
    sessionId,
    configId: session.configId,
    createdAt: session.createdAt,
    lastActivity: session.lastActivity
  });
});

app.delete('/api/chat/history/:sessionId', (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const rawConfigId = req.query.configId === undefined || req.query.configId === '' ? 'default' : String(req.query.configId).trim();
  if (!isValidConfigId(rawConfigId)) {
    return res.status(400).json({ success: false, error: 'Invalid configId.' });
  }
  const configId = sanitizeConfigId(rawConfigId);
  const key = sessionMapKey(configId, sessionId);
  const session = chatSessions.get(key);
  if (!session) {
    const provided = (req.get('X-Session-Token') || req.get('X-Admin-Key') || '').trim();
    if (!provided) return res.status(401).json({ success: false, error: 'Session token required.' });
    return res.json({ success: true, cleared: false, sessionId, configId });
  }
  if (!verifySessionHistoryAuth(req, configId, session)) {
    return res.status(401).json({ success: false, error: 'Valid session ownership token required.' });
  }
  const cleared = chatSessions.delete(key);
  return res.json({ success: true, cleared, sessionId, configId });
});

app.post('/api/leads', rateLimit, async (req, res, next) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 120) : '';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().slice(0, 200) : '';
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim().slice(0, 40) : '';
    const message = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 2000) : '';
    const preferredContact = typeof req.body?.preferredContact === 'string' ? req.body.preferredContact.trim().slice(0, 40) : '';
    const sessionId = sanitizeSessionId(req.body?.sessionId);
    const rawConfigId = req.body?.configId === undefined || req.body?.configId === null || req.body?.configId === '' ? 'default' : String(req.body.configId).trim();
    if (!isValidConfigId(rawConfigId)) {
      return res.status(400).json({ success: false, error: 'Invalid configId.' });
    }
    const configId = sanitizeConfigId(rawConfigId);
    const leadCfg = await storage.getWidgetConfig(configId, { includeDraft: false }).catch(() => null);
    const pageUrl = sanitizeLeadPageUrl(req.body?.pageUrl, {
      allowedOrigins: leadCfg?.allowedOrigins
    });
    // Privacy-first explicit affirmative consent: missing or false consent is REJECTED!
    const consentGiven = req.body?.consentGiven === true;

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
    }
    if (!consentGiven) {
      return res.status(400).json({ success: false, error: 'Please confirm consent so we can reply to your enquiry.' });
    }

    // Duplicate submission protection within 10 minutes
    const duplicate = await storage.findDuplicateLead(configId, email, 10 * 60 * 1000);
    if (duplicate) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        leadId: duplicate.id,
        message: 'We already received your enquiry moments ago — our team will follow up shortly.'
      });
    }

    const lead = await storage.saveLead({
      id: 'lead_' + crypto.randomBytes(8).toString('hex'),
      configId,
      name: name || 'Website Visitor',
      email,
      phone,
      message,
      preferredContact,
      sessionId,
      pageUrl,
      consentGiven: true,
      notificationStatus: 'pending',
      createdAt: new Date().toISOString()
    });

    storage.recordEvent(configId, 'handoff', sessionId, { leadId: lead.id }).catch(() => {});

    // Dispatch configured webhook/email notifications asynchronously with retry
    dispatchLeadNotifications(lead)
      .then(result => storage.updateLead(lead.id, { notificationStatus: result.status }))
      .catch(() => {});

    return res.status(201).json({
      success: true,
      message: 'Thanks! We received your details and will follow up shortly.',
      leadId: lead.id
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/feedback', rateLimit, async (req, res, next) => {
  try {
    const rating = req.body?.rating === 'down' ? 'down' : req.body?.rating === 'up' ? 'up' : null;
    if (!rating) {
      return res.status(400).json({ success: false, error: 'Rating must be "up" or "down".' });
    }
    const rawConfigId = req.body?.configId === undefined || req.body?.configId === null || req.body?.configId === '' ? 'default' : String(req.body.configId).trim();
    if (!isValidConfigId(rawConfigId)) {
      return res.status(400).json({ success: false, error: 'Invalid configId.' });
    }
    const saved = await storage.saveFeedback({
      configId: sanitizeConfigId(rawConfigId),
      sessionId: sanitizeSessionId(req.body?.sessionId),
      messageId: String(req.body?.messageId || '').slice(0, 64),
      rating,
      comment: String(req.body?.comment || '').slice(0, 500)
    });
    return res.status(201).json({ success: true, id: saved.id });
  } catch (error) {
    return next(error);
  }
});

// =====================================================================
// ONBOARDING & ADMIN API (Protected by ADMIN_API_KEY / BUSINESS_API_KEYS)
// =====================================================================

app.post('/api/onboarding/extract', authenticateAdmin, rateLimit, async (req, res) => {
  try {
    const result = await extractWebsiteOnboarding(req.body?.url);
    return res.json({ success: true, ...result });
  } catch (error) {
    const msg = error?.message || 'Could not extract information from that website.';
    const isClientError = /invalid|valid website|only http|embedded credentials|private or local|blocked ip|domain name|html page/i.test(msg);
    return res.status(isClientError ? 400 : 502).json({ success: false, error: msg });
  }
});

app.post('/api/onboarding/import', authenticateAdmin, rateLimit, (req, res) => {
  try {
    const imported = importStructuredKnowledge({
      format: req.body?.format,
      content: req.body?.content
    });
    return res.json({ success: true, ...imported });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

app.get('/api/admin/configs', authenticateAdmin, async (req, res, next) => {
  try {
    const configs = await storage.listWidgetConfigs({
      allowedConfigIds: req.auth.allowedConfigIds
    });
    res.json({ success: true, storage: storage.mode, configs });
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/configs', authenticateAdmin, async (req, res) => {
  try {
    if (req.auth.role !== 'superadmin') {
      return res.status(403).json({ success: false, error: 'Only superadmin can create new business workspaces.' });
    }
    const rawId = String(req.body?.id || '').trim().toLowerCase();
    if (!isValidConfigId(rawId)) {
      return res.status(400).json({ success: false, error: 'Choose a valid slug (lowercase letters, numbers, hyphens).' });
    }
    const blank = createBlankConfig(rawId, req.body || {});
    const saved = await storage.saveDraftConfig(rawId, blank);
    return res.status(201).json({
      success: true,
      configId: saved.id,
      draft: saved,
      warnings: getConfigWarnings(saved)
    });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

app.get('/api/admin/configs/:configId', authenticateAdmin, requireConfigScope(req => req.params.configId), async (req, res, next) => {
  try {
    const record = await storage.getConfigRecord(req.params.configId);
    if (!record) return res.status(404).json({ success: false, error: 'Configuration not found.' });
    const active = record.draft || record.published;
    res.json({
      success: true,
      ...record,
      warnings: active ? getConfigWarnings(active) : []
    });
  } catch (error) {
    next(error);
  }
});

app.put('/api/admin/configs/:configId', authenticateAdmin, requireConfigScope(req => req.params.configId), async (req, res) => {
  try {
    const saved = await storage.saveDraftConfig(req.params.configId, req.body || {});
    res.json({
      success: true,
      configId: saved.id,
      draft: saved,
      warnings: getConfigWarnings(saved)
    });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.post('/api/admin/configs/:configId/publish', authenticateAdmin, requireConfigScope(req => req.params.configId), async (req, res) => {
  try {
    const configId = sanitizeConfigId(req.params.configId);
    const candidate = req.body?.config || null;
    if (candidate) {
      const normalized = normalizeConfig({ ...candidate, id: configId }, configId);
      if (!normalized.isDemo && isPlaceholderEmail(normalized.contactEmail)) {
        return res.status(400).json({
          success: false,
          error: `Cannot publish with placeholder email (${normalized.contactEmail}). Replace or clear it first.`
        });
      }
    }

    // Optional atomic spreadsheet bundle: validate & normalize BEFORE touching config or connectors!
    const sheet = req.body?.spreadsheet && typeof req.body.spreadsheet === 'object' ? req.body.spreadsheet : null;
    let preparedSheet = null;
    if (sheet && (sheet.csvText || sheet.content)) {
      try {
        preparedSheet = await prepareSpreadsheetImport({
          configId,
          sheet,
          mode: String(sheet.mode || 'replace').toLowerCase()
        });
      } catch (prepErr) {
        return res.status(prepErr.status || 400).json({
          success: false,
          error: prepErr.message,
          ...(prepErr.validation ? { validation: prepErr.validation } : {}),
          ...(prepErr.ruleWarnings ? { ruleWarnings: prepErr.ruleWarnings } : {})
        });
      }
    }

    const prevRecord = await storage.getConfigRecord(configId);
    const prevProfile = preparedSheet ? await profileStore.getAsync(configId) : null;
    const prevConnector = preparedSheet?.connectorId ? connectorRegistry.loadAllDefs(configId).find(d => d.id === preparedSheet.connectorId) : null;
    const published = await storage.publishWidgetConfig(configId, candidate, req.body?.note || 'Published from dashboard');

    let savedConnector = null;
    let newUnapprovedColumns = [];
    if (preparedSheet) {
      try {
        if (sheet?.applyBusinessWide === true && preparedSheet.appliedRules.length > 0) {
          const existingProf = prevProfile || profileStore.createDefaultProfile(configId);
          await profileStore.saveAsync(configId, { ...existingProf, rules: preparedSheet.appliedRules }, 'Saved business-wide rules');
        }
        const refreshed = await connectorRegistry.refreshConnectorDataAsync(prevConnector, {
          id: preparedSheet.connectorId,
          configId,
          name: preparedSheet.sourceName,
          sourceKey: preparedSheet.sourceKey,
          type: 'json',
          capability: preparedSheet.capability,
          priority: Number.isFinite(Number(sheet?.priority)) ? Number(sheet.priority) : (prevConnector ? undefined : 10),
          version: preparedSheet.nextVersion,
          description: `Imported spreadsheet v${preparedSheet.nextVersion} (${preparedSheet.normalizedRows.length} rows, approved public columns only).`,
          allowedFields: preparedSheet.allowedFields,
          businessRules: preparedSheet.appliedRules,
          rulesCleared: preparedSheet.rulesCleared,
          settings: { records: preparedSheet.normalizedRows, indexedSnapshot: true }
        });
        savedConnector = refreshed.saved;
        newUnapprovedColumns = refreshed.newUnapprovedColumns;
        invalidateConfigCaches(configId);
      } catch (connErr) {
        const rollbackErrors = [];
        try {
          if (prevRecord?.published) {
            await storage.rollbackWidgetConfig(configId, prevRecord.version);
          } else if (prevRecord?.draft) {
            await storage.deleteWidgetConfig(configId);
            await storage.saveDraftConfig(configId, prevRecord.draft);
          } else {
            await storage.deleteWidgetConfig(configId);
          }
        } catch (rbErr) { rollbackErrors.push(`config rollback: ${rbErr.message}`); }
        if (preparedSheet.appliedRules.length > 0) {
          try {
            if (prevProfile) await profileStore.saveAsync(configId, prevProfile, 'Rollback after failed publish');
            else await profileStore.deleteAsync(configId);
          } catch (rbErr) { rollbackErrors.push(`profile rollback: ${rbErr.message}`); }
        }
        if (prevConnector) {
          try { await connectorRegistry.saveConnectorAsync(prevConnector); }
          catch (rbErr) { rollbackErrors.push(`connector rollback: ${rbErr.message}`); }
        } else if (savedConnector && preparedSheet?.connectorId) {
          // Clean up a newly created connector if a subsequent step failed after saving it
          try { await connectorRegistry.deleteConnectorAsync(preparedSheet.connectorId); }
          catch (rbErr) { rollbackErrors.push(`connector cleanup: ${rbErr.message}`); }
        }
        const statusMsg = rollbackErrors.length
          ? `Publish failed (${connErr.message}) and rollback encountered errors: ${rollbackErrors.join('; ')}`
          : `Publish rolled back cleanly because data import failed: ${connErr.message}`;
        return res.status(500).json({ success: false, rollbackComplete: rollbackErrors.length === 0, error: statusMsg });
      }
    }

    invalidateConfigCaches(configId);

    res.json({
      success: true,
      configId: published.id,
      version: published.version,
      published,
      savedConnector,
      appliedRules: preparedSheet?.appliedRules || [],
      ruleWarnings: preparedSheet?.ruleWarnings || [],
      excludedCount: preparedSheet?.excludedCount || 0,
      preservedExistingRules: Boolean(preparedSheet?.preservedExistingRules),
      ...(newUnapprovedColumns.length ? { newUnapprovedColumns } : {}),
      warnings: getConfigWarnings(published)
    });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.post('/api/admin/configs/:configId/rollback', authenticateAdmin, requireConfigScope(req => req.params.configId), async (req, res) => {
  try {
    const rolled = await storage.rollbackWidgetConfig(req.params.configId, req.body?.version);
    invalidateConfigCaches(req.params.configId);
    res.json({ success: true, version: rolled.version, published: rolled });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.get('/api/admin/configs/:configId/export', authenticateAdmin, requireConfigScope(req => req.params.configId), async (req, res, next) => {
  try {
    const config = await storage.getWidgetConfig(req.params.configId, { includeDraft: true });
    res.setHeader('Content-Disposition', `attachment; filename="${sanitizeConfigId(req.params.configId)}.json"`);
    res.setHeader('Content-Type', 'application/json');
    res.send(JSON.stringify(config, null, 2) + '\n');
  } catch (error) {
    next(error);
  }
});

app.delete('/api/admin/configs/:configId', authenticateAdmin, requireConfigScope(req => req.params.configId), async (req, res, next) => {
  try {
    const deleted = await storage.deleteWidgetConfig(req.params.configId);
    if (!deleted) return res.status(404).json({ success: false, error: 'Custom configuration not found (built-in demo presets cannot be deleted).' });
    invalidateConfigCaches(req.params.configId);
    res.json({ success: true, deleted: true });
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/overview', authenticateAdmin, async (req, res, next) => {
  try {
    const requestedId = req.query.configId ? sanitizeConfigId(req.query.configId) : null;
    if (requestedId && !canAccessConfig(req.auth, requestedId)) {
      return res.status(403).json({ success: false, error: 'Forbidden business scope.' });
    }
    const metrics = await storage.getOverviewMetrics({
      configId: requestedId,
      allowedConfigIds: req.auth.allowedConfigIds,
      days: Number(req.query.days) || 30
    });
    res.json({ success: true, metrics });
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/leads', authenticateAdmin, async (req, res, next) => {
  try {
    const configId = req.query.configId ? sanitizeConfigId(req.query.configId) : null;
    if (configId && !canAccessConfig(req.auth, configId)) {
      return res.status(403).json({ success: false, error: 'Forbidden business scope.' });
    }
    const leads = await storage.listLeads({
      configId,
      allowedConfigIds: req.auth.allowedConfigIds,
      status: req.query.status ? String(req.query.status) : null,
      q: req.query.q ? String(req.query.q) : null
    });
    res.json({ success: true, storage: storage.mode, count: leads.length, leads });
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/leads/export.csv', authenticateAdmin, async (req, res, next) => {
  try {
    const rawConfigId = req.query.configId ? String(req.query.configId).trim() : '';
    if (rawConfigId && !isValidConfigId(rawConfigId)) {
      return res.status(400).json({ success: false, error: 'Invalid configId.' });
    }
    const configId = rawConfigId ? sanitizeConfigId(rawConfigId) : null;
    if (configId && !canAccessConfig(req.auth, configId)) {
      return res.status(403).json({ success: false, error: 'Forbidden business scope.' });
    }
    const leads = await storage.listLeads({
      configId,
      allowedConfigIds: req.auth.allowedConfigIds
    });
    const header = ['ID', 'Business', 'Name', 'Email', 'Phone', 'Status', 'Message', 'Notes', 'Page URL', 'Created At'].map(csvCell).join(',');
    const rows = leads.map(l =>
      [l.id, l.configId, l.name, l.email, l.phone, l.status, l.message, l.notes, l.pageUrl, l.createdAt]
        .map(csvCell)
        .join(',')
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="chatbot-leads.csv"');
    res.send([header, ...rows].join('\n') + '\n');
  } catch (error) {
    next(error);
  }
});

app.patch('/api/admin/leads/:leadId', authenticateAdmin, async (req, res, next) => {
  try {
    const leads = await storage.listLeads({ allowedConfigIds: req.auth.allowedConfigIds });
    if (!leads.some(l => l.id === req.params.leadId)) {
      return res.status(404).json({ success: false, error: 'Lead not found.' });
    }
    const updated = await storage.updateLead(req.params.leadId, {
      status: req.body?.status,
      notes: req.body?.notes
    });
    res.json({ success: true, lead: updated });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/admin/leads/:leadId', authenticateAdmin, async (req, res, next) => {
  try {
    const deleted = await storage.deleteLead(req.params.leadId, req.auth.allowedConfigIds);
    if (!deleted) return res.status(404).json({ success: false, error: 'Lead not found.' });
    res.json({ success: true, deleted: true, leadId: req.params.leadId });
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/conversations', authenticateAdmin, async (req, res, next) => {
  try {
    const rawConfigId = req.query.configId ? String(req.query.configId).trim() : '';
    if (rawConfigId && !isValidConfigId(rawConfigId)) {
      return res.status(400).json({ success: false, error: 'Invalid configId.' });
    }
    const configId = rawConfigId ? sanitizeConfigId(rawConfigId) : null;
    if (configId && !canAccessConfig(req.auth, configId)) {
      return res.status(403).json({ success: false, error: 'Forbidden business scope.' });
    }
    const conversations = await storage.listConversations({
      configId,
      allowedConfigIds: req.auth.allowedConfigIds,
      q: req.query.q ? String(req.query.q) : null
    });
    res.json({ success: true, count: conversations.length, conversations });
  } catch (error) {
    next(error);
  }
});

app.patch('/api/admin/conversations/:sessionId', authenticateAdmin, async (req, res, next) => {
  try {
    const updated = await storage.setConversationResolved(req.params.sessionId, Boolean(req.body?.resolved), req.auth.allowedConfigIds);
    if (!updated) return res.status(404).json({ success: false, error: 'Conversation not found.' });
    res.json({ success: true, ...updated });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/admin/conversations/:sessionId', authenticateAdmin, async (req, res, next) => {
  try {
    const deleted = await storage.deleteConversation(req.params.sessionId, req.auth.allowedConfigIds);
    if (!deleted) return res.status(404).json({ success: false, error: 'Conversation not found.' });
    res.json({ success: true, deleted: true });
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/unanswered', authenticateAdmin, async (req, res, next) => {
  try {
    const rawConfigId = req.query.configId ? String(req.query.configId).trim() : '';
    if (rawConfigId && !isValidConfigId(rawConfigId)) {
      return res.status(400).json({ success: false, error: 'Invalid configId.' });
    }
    const configId = rawConfigId ? sanitizeConfigId(rawConfigId) : null;
    if (configId && !canAccessConfig(req.auth, configId)) {
      return res.status(403).json({ success: false, error: 'Forbidden business scope.' });
    }
    const items = await storage.listUnanswered({
      configId,
      allowedConfigIds: req.auth.allowedConfigIds,
      status: req.query.status ? String(req.query.status) : null
    });
    res.json({ success: true, count: items.length, items });
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/unanswered/:id/approve', authenticateAdmin, async (req, res, next) => {
  try {
    const item = await storage.getUnansweredById(req.params.id);
    if (!item || !canAccessConfig(req.auth, item.configId)) {
      return res.status(404).json({ success: false, error: 'Unanswered question not found.' });
    }
    const question = String(req.body?.question || item.sampleQuestion).trim().slice(0, 300);
    const answer = String(req.body?.answer || '').trim().slice(0, 2000);
    if (!question || !answer) {
      return res.status(400).json({ success: false, error: 'Both question and approved answer are required.' });
    }

    const current = await storage.getWidgetConfig(item.configId, { includeDraft: true });
    const nextFaqs = [
      ...(current.knowledgeBase?.faqs || []),
      {
        id: `faq_${Date.now().toString(36)}`,
        question,
        answer,
        sourceUrl: '',
        verified: true,
        approved: true,
        updatedAt: new Date().toISOString()
      }
    ];
    const published = await storage.publishWidgetConfig(
      item.configId,
      { ...current, knowledgeBase: { ...current.knowledgeBase, faqs: nextFaqs } },
      `Added approved FAQ: ${question.slice(0, 60)}`
    );
    invalidateConfigCaches(item.configId);
    await storage.markUnansweredStatus(item.id, 'answered');

    res.json({ success: true, version: published.version, faqAdded: { question, answer } });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/admin/unanswered/:id', authenticateAdmin, async (req, res, next) => {
  try {
    const item = await storage.getUnansweredById(req.params.id);
    if (!item || !canAccessConfig(req.auth, item.configId)) {
      return res.status(404).json({ success: false, error: 'Not found.' });
    }
    await storage.deleteUnanswered(item.id);
    res.json({ success: true, deleted: true });
  } catch (error) {
    next(error);
  }
});

// =====================================================================
// UNIVERSAL DATA CONNECTORS (Read-only, allowlisted, server-side only)
// =====================================================================

app.get('/api/admin/connectors/types', authenticateAdmin, (req, res) => {
  res.json({ success: true, types: connectorRegistry.listSupportedTypes() });
});

app.get('/api/admin/connectors', authenticateAdmin, (req, res) => {
  const configId = req.query.configId ? sanitizeConfigId(req.query.configId) : null;
  if (configId && !canAccessConfig(req.auth, configId)) {
    return res.status(403).json({ success: false, error: 'Forbidden business scope.' });
  }
  const connectors = connectorRegistry.listPublicSummaries(configId, req.auth.allowedConfigIds);
  res.json({ success: true, count: connectors.length, connectors });
});

app.post('/api/admin/connectors', authenticateAdmin, async (req, res) => {
  try {
    const rawCfg = req.body?.configId === undefined || req.body?.configId === null || req.body?.configId === '' ? 'default' : String(req.body.configId).trim();
    if (!isValidConfigId(rawCfg)) {
      return res.status(400).json({ success: false, error: 'Invalid configId.' });
    }
    const configId = sanitizeConfigId(rawCfg);
    if (!canAccessConfig(req.auth, configId)) {
      return res.status(403).json({ success: false, error: 'Forbidden business scope.' });
    }
    const cleanSettings = stripInternalKeys(req.body?.settings && typeof req.body.settings === 'object' ? req.body.settings : {});
    if (cleanSettings.apiKeyEnv !== undefined && !isAllowedConnectorApiKeyEnv(cleanSettings.apiKeyEnv)) {
      return res.status(400).json({
        success: false,
        error: `Disallowed apiKeyEnv "${cleanSettings.apiKeyEnv}". Use CONNECTOR_API_KEY_* or configure ALLOWED_CONNECTOR_ENV_VARS.`
      });
    }
    if (cleanSettings.authHeader !== undefined && cleanSettings.authHeader !== '' && !isSafeHttpHeaderName(cleanSettings.authHeader)) {
      return res.status(400).json({
        success: false,
        error: `Invalid or forbidden authHeader "${cleanSettings.authHeader}".`
      });
    }
    if (cleanSettings.connectionStringEnv !== undefined && !isAllowedConnectorDbEnv(cleanSettings.connectionStringEnv)) {
      return res.status(400).json({
        success: false,
        error: `Disallowed connectionStringEnv "${cleanSettings.connectionStringEnv}". Use CONNECTOR_DB_URL_* or configure ALLOWED_CONNECTOR_DB_ENV_VARS.`
      });
    }
    if (req.auth.role !== 'superadmin' && cleanSettings.filePath) {
      return res.status(403).json({
        success: false,
        error: 'Only superadmin can attach server-local filePath connectors.'
      });
    }
    if (req.auth.role !== 'superadmin' && cleanSettings.connectionString) {
      return res.status(403).json({
        success: false,
        error: 'Only superadmin can supply a direct database connectionString. Use an approved connectionStringEnv.'
      });
    }
    const saved = await connectorRegistry.saveConnectorAsync({ ...req.body, configId, settings: cleanSettings });
    hybridRetriever.queryCache.invalidatePrefix(`${configId}::`);
    res.status(201).json({ success: true, connector: saved });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.post('/api/admin/connectors/:id/test', authenticateAdmin, async (req, res) => {
  const found = connectorRegistry.getConnectorById(req.params.id);
  if (!found || !canAccessConfig(req.auth, found.def.configId)) {
    return res.status(404).json({ success: false, error: 'Connector not found.' });
  }
  const result = await found.instance.testConnection();
  res.status(result.ok ? 200 : 502).json({ success: result.ok, ...result });
});

app.patch('/api/admin/connectors/:id', authenticateAdmin, async (req, res) => {
  const found = connectorRegistry.getConnectorById(req.params.id);
  if (!found || !canAccessConfig(req.auth, found.def.configId)) {
    return res.status(404).json({ success: false, error: 'Connector not found.' });
  }
  if (found.def.isDemoSeed) {
    return res.status(400).json({ success: false, error: 'Built-in demo seed connectors cannot be modified.' });
  }
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const ALLOWED_PATCH_FIELDS = new Set([
      'enabled', 'priority', 'name', 'description',
      'dataClassification', 'cloudAiEnabled', 'cloudAllowedFields',
      'requiresCustomerAuth', 'customerIdField'
    ]);
    const unsupported = Object.keys(body).filter(k => !ALLOWED_PATCH_FIELDS.has(k));
    if (unsupported.length > 0) {
      return res.status(400).json({
        success: false,
        error: `Unsupported connector patch field(s): ${unsupported.join(', ')}`
      });
    }

    if (body.dataClassification !== undefined) {
      const upper = String(body.dataClassification || '').trim().toUpperCase();
      if (!Object.prototype.hasOwnProperty.call(DATA_CLASSIFICATION, upper)) {
        return res.status(400).json({
          success: false,
          error: `Invalid dataClassification "${body.dataClassification}". Allowed: ${Object.keys(DATA_CLASSIFICATION).join(', ')}`
        });
      }
      const cap = String(found.def.capability || '').toLowerCase();
      const willRequireAuth = body.requiresCustomerAuth !== undefined ? Boolean(body.requiresCustomerAuth) : Boolean(found.def.requiresCustomerAuth);
      if ((willRequireAuth || ['orders', 'customers', 'payments', 'billing', 'admin', 'credentials'].includes(cap)) && upper === DATA_CLASSIFICATION.PUBLIC) {
        return res.status(400).json({
          success: false,
          error: `Cannot weaken mandatory data classification for capability "${cap}" or authenticated connector to PUBLIC.`
        });
      }
    }

    if (body.cloudAllowedFields !== undefined && !Array.isArray(body.cloudAllowedFields)) {
      return res.status(400).json({ success: false, error: 'cloudAllowedFields must be an array of field names.' });
    }
    if (body.cloudAiEnabled === true) {
      const targetClass = body.dataClassification !== undefined
        ? String(body.dataClassification).trim().toUpperCase()
        : (found.def.dataClassification || DATA_CLASSIFICATION.PUBLIC);
      const willRequireAuth = body.requiresCustomerAuth !== undefined ? Boolean(body.requiresCustomerAuth) : Boolean(found.def.requiresCustomerAuth);
      if (willRequireAuth || targetClass !== DATA_CLASSIFICATION.PUBLIC) {
        return res.status(400).json({
          success: false,
          error: `Cannot enable cloud AI for a ${targetClass} or customer-authenticated connector.`
        });
      }
    }

    const next = {
      ...found.def,
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : found.def.enabled,
      priority: body.priority !== undefined && Number.isFinite(Number(body.priority)) ? Number(body.priority) : found.def.priority,
      name: typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : found.def.name,
      description: body.description !== undefined ? String(body.description || '').slice(0, 240) : found.def.description,
      requiresCustomerAuth: body.requiresCustomerAuth !== undefined ? Boolean(body.requiresCustomerAuth) : found.def.requiresCustomerAuth,
      customerIdField: body.customerIdField !== undefined ? String(body.customerIdField || '').trim() : found.def.customerIdField,
      dataClassification: body.dataClassification !== undefined ? String(body.dataClassification).trim().toUpperCase() : found.def.dataClassification,
      cloudAiEnabled: body.cloudAiEnabled !== undefined ? Boolean(body.cloudAiEnabled) : found.def.cloudAiEnabled,
      cloudAllowedFields: body.cloudAllowedFields !== undefined ? body.cloudAllowedFields.map(String).filter(Boolean) : found.def.cloudAllowedFields,
      version: (Number(found.def.version) || 1) + 1
    };
    const saved = await connectorRegistry.saveConnectorAsync(next);
    hybridRetriever.queryCache.invalidatePrefix(`${found.def.configId}::`);
    for (const s of chatSessions.values()) {
      if (s.configId === found.def.configId) {
        s.conversationState = null;
        s.lastQueryState = null;
      }
    }
    res.json({ success: true, connector: saved });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.delete('/api/admin/connectors/:id', authenticateAdmin, async (req, res) => {
  const found = connectorRegistry.getConnectorById(req.params.id);
  if (!found || !canAccessConfig(req.auth, found.def.configId)) {
    return res.status(404).json({ success: false, error: 'Connector not found.' });
  }
  const deleted = await connectorRegistry.deleteConnectorAsync(req.params.id);
  if (!deleted) {
    return res.status(400).json({ success: false, error: 'Built-in demo seed connectors cannot be deleted.' });
  }
  hybridRetriever.queryCache.invalidatePrefix(`${found.def.configId}::`);
  res.json({ success: true, deleted: true });
});

app.post('/api/admin/customer-token', authenticateAdmin, (req, res) => {
  try {
    const configId = sanitizeConfigId(req.body?.configId || 'default');
    if (!canAccessConfig(req.auth, configId)) {
      return res.status(403).json({ success: false, error: 'Forbidden business scope.' });
    }
    const customerId = String(req.body?.customerId || '').trim();
    if (!customerId) return res.status(400).json({ success: false, error: 'customerId is required.' });
    const token = signCustomerToken({ configId, customerId, ttlSeconds: req.body?.ttlSeconds || 3600 });
    res.json({ success: true, configId, customerId, token });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

// =====================================================================
// UNIVERSAL BUSINESS UNDERSTANDING & SIMPLE ONBOARDING API
// =====================================================================

app.get('/api/understanding/templates', authenticateAdmin, (req, res) => {
  res.json({ success: true, templates: BUSINESS_TEMPLATES });
});

app.post('/api/understanding/spreadsheet', authenticateAdmin, rateLimit, async (req, res) => {
  try {
    // Optionally save immediately as a read-only JSON connector when owner confirms
    if (req.body?.saveAsConnector && req.body?.configId) {
      const rawCfg = String(req.body.configId).trim();
      if (!isValidConfigId(rawCfg)) {
        return res.status(400).json({ success: false, error: 'Invalid configId.' });
      }
      const configId = sanitizeConfigId(rawCfg);
      if (!canAccessConfig(req.auth, configId)) {
        return res.status(403).json({ success: false, error: 'Forbidden business scope.' });
      }
      const mode = String(req.body?.mode || 'replace').toLowerCase();
      let prepared;
      try {
        prepared = await prepareSpreadsheetImport({ configId, sheet: req.body, mode });
      } catch (prepErr) {
        return res.status(prepErr.status || 400).json({
          success: false,
          error: prepErr.message,
          ...(prepErr.validation ? { validation: prepErr.validation } : {}),
          ...(prepErr.ruleWarnings ? { ruleWarnings: prepErr.ruleWarnings } : {})
        });
      }
      const { allRecords, ...publicAnalysis } = prepared.analysis;

      if (req.body?.applyBusinessWide === true && (prepared.appliedRules.length > 0 || req.body?.clearRules === true)) {
        const existingProf = prepared.prevProfile || profileStore.createDefaultProfile(configId);
        await profileStore.saveAsync(configId, { ...existingProf, rules: prepared.appliedRules }, 'Saved business-wide rules');
      }

      const { saved, newUnapprovedColumns } = await connectorRegistry.refreshConnectorDataAsync(prepared.existingMatch, {
        id: prepared.connectorId,
        configId,
        name: prepared.sourceName,
        sourceKey: prepared.sourceKey,
        type: 'json',
        capability: prepared.capability,
        priority: prepared.priority,
        version: prepared.nextVersion,
        description: `Imported spreadsheet v${prepared.nextVersion} (${prepared.normalizedRows.length} rows, approved public columns only).`,
        allowedFields: prepared.allowedFields,
        businessRules: prepared.appliedRules,
        rulesCleared: prepared.rulesCleared,
        settings: { records: prepared.normalizedRows, indexedSnapshot: true }
      });

      // Invalidate cached retrieval records while preserving active quotation IDs/quantities!
      invalidateConfigCaches(configId);

      return res.status(prepared.existingMatch ? 200 : 201).json({
        success: true,
        ...publicAnalysis,
        validation: prepared.val,
        importedRowCount: prepared.normalizedRows.length,
        excludedCount: prepared.excludedCount,
        preservedExistingRules: prepared.preservedExistingRules,
        appliedRules: prepared.appliedRules,
        ruleWarnings: prepared.ruleWarnings,
        ...(newUnapprovedColumns.length ? { newUnapprovedColumns } : {}),
        replacedExisting: Boolean(prepared.existingMatch),
        version: prepared.nextVersion,
        savedConnector: saved
      });
    }
    const analysis = analyzeSpreadsheetCsv(req.body?.csvText || req.body?.content || '', {
      sourceName: req.body?.sourceName || 'Uploaded Spreadsheet'
    });
    const { allRecords, ...publicAnalysis } = analysis;
    return res.json({ success: true, ...publicAnalysis });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

app.post('/api/understanding/parse-rule', authenticateAdmin, (req, res) => {
  const result = parseNaturalLanguageRule(req.body?.instruction || '');
  return res.status(result.ok ? 200 : 400).json({ success: result.ok, ...result });
});

app.post('/api/understanding/schema/discover', authenticateAdmin, async (req, res) => {
  try {
    const rawCfg = req.body?.configId === undefined || req.body?.configId === null || req.body?.configId === '' ? 'default' : String(req.body.configId).trim();
    if (!isValidConfigId(rawCfg)) {
      return res.status(400).json({ success: false, error: 'Invalid configId.' });
    }
    const configId = sanitizeConfigId(rawCfg);
    if (!canAccessConfig(req.auth, configId)) {
      return res.status(403).json({ success: false, error: 'Forbidden business scope.' });
    }
    if (req.body?.connectionStringEnv !== undefined && !isAllowedConnectorDbEnv(req.body.connectionStringEnv)) {
      return res.status(400).json({
        success: false,
        error: `Disallowed connectionStringEnv "${req.body.connectionStringEnv}". Use CONNECTOR_DB_URL_* or configure ALLOWED_CONNECTOR_DB_ENV_VARS.`
      });
    }
    const discovered = await discoverPostgresSchema({
      connectionStringEnv: req.body?.connectionStringEnv,
      schemas: req.body?.schemas || ['public'],
      approvedTables: req.body?.approvedTables || null,
      allowSamples: false
    });
    const prevProfile = await profileStore.getAsync(configId);
    const changes = prevProfile?.schemaSnapshots?.length
      ? detectSchemaChanges(prevProfile.schemaSnapshots[0].tables || [], discovered.tables, prevProfile.mappings || [])
      : { changed: false, issues: [], suggestions: [] };
    return res.json({ success: true, ...discovered, schemaChanges: changes });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

app.get('/api/understanding/profile/:configId', authenticateAdmin, requireConfigScope(req => req.params.configId), async (req, res) => {
  const configId = sanitizeConfigId(req.params.configId);
  const config = await storage.getWidgetConfig(configId, { includeDraft: true });
  const connectors = connectorRegistry.getConnectorsForConfig(configId, { enabledOnly: true });
  const stored = await profileStore.getAsync(configId);
  const summary = buildHumanDiscoverySummary({ config, connectors, profile: stored });
  return res.json({ success: true, profile: stored, summary });
});

app.put('/api/understanding/profile/:configId', authenticateAdmin, requireConfigScope(req => req.params.configId), async (req, res) => {
  try {
    const configId = sanitizeConfigId(req.params.configId);
    const config = await storage.getWidgetConfig(configId, { includeDraft: true });
    const connectors = connectorRegistry.getConnectorsForConfig(configId, { enabledOnly: true });
    const compiled = compileKnowledgeProfile({ config, connectors, profile: req.body || {} });
    const saved = await profileStore.saveAsync(configId, compiled, req.body?.note || 'Saved from dashboard');
    return res.json({ success: true, profile: saved });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

app.post('/api/understanding/summary', authenticateAdmin, async (req, res) => {
  const configId = sanitizeConfigId(req.body?.configId || 'default');
  if (!canAccessConfig(req.auth, configId)) {
    return res.status(403).json({ success: false, error: 'Forbidden business scope.' });
  }
  const config = await storage.getWidgetConfig(configId, { includeDraft: true });
  const connectors = connectorRegistry.getConnectorsForConfig(configId, { enabledOnly: true });
  const profile = await profileStore.getAsync(configId);
  const summary = buildHumanDiscoverySummary({ config, connectors, profile, rowCounts: req.body?.rowCounts || {} });
  return res.json({ success: true, summary });
});

app.post('/api/understanding/discover-path', authenticateAdmin, (req, res) => {
  const result = discoverIntegrationPath(req.body || {});
  return res.json({ success: true, ...result });
});

// =====================================================================
// OWNER-CONTROLLED STORAGE TRANSPARENCY, RECOMMENDATION, BACKUP & EXPORT
// =====================================================================

app.get('/api/admin/storage/summary', authenticateAdmin, async (req, res, next) => {
  try {
    const summary = await storage.getStorageSummary();
    const health = await storage.healthCheck();
    const aiStatus = providerRegistry.getPublicStatus();
    const isSuper = req.auth.role === 'superadmin';
    const visibleConnectors = connectorRegistry.listPublicSummaries(null, req.auth.allowedConfigIds)
      .filter(c => c.enabled !== false);
    const externalConnectorTypes = [...new Set(
      visibleConnectors
        .filter(c => ['rest-api', 'graphql', 'website', 'postgres', 'supabase', 'neon', 'mysql', 'mariadb', 'mongodb'].includes(c.type))
        .map(c => c.type)
    )];
    const webhooksActive = Boolean((process.env.LEAD_WEBHOOK_URL || '').trim());
    const emailAlertsActive = Boolean(process.env.EMAIL_API_KEY && process.env.NOTIFICATION_EMAIL_TO);
    const externalFlows = [];
    if (aiStatus.activeCloudProvider) externalFlows.push(`Cloud AI (${aiStatus.activeCloudProvider}) — PUBLIC approved fields only`);
    if (externalConnectorTypes.length) externalFlows.push(`External connectors (${externalConnectorTypes.join(', ')})`);
    if (webhooksActive) externalFlows.push('Lead notification webhook');
    if (emailAlertsActive) externalFlows.push('Lead email notifications');

    res.json({
      success: true,
      storage: isSuper ? summary : { mode: summary.mode, connected: summary.connected, persistentConfirmed: summary.persistentConfirmed, capabilities: summary.capabilities },
      health: { ok: health.ok, mode: health.mode, latencyMs: health.latencyMs },
      disclosure: {
        businessDataLocation: 'Remains in your connected read-only sources (unless you imported a CSV/JSON snapshot).',
        applicationDataStorage: summary.mode,
        conversationHistoryStored: STORE_CONVERSATIONS,
        externalFlows,
        externalAiProcessing: Boolean(aiStatus.activeCloudProvider)
          ? `Cloud AI enabled only for PUBLIC owner-approved fields via ${aiStatus.activeCloudProvider}.`
          : (externalFlows.length
              ? `Cloud AI is disabled. Outbound network calls may still occur for: ${externalFlows.join('; ')}.`
              : 'Cloud AI is disabled and no outbound webhooks or remote connectors are currently active.')
      }
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/storage/recommend', authenticateAdmin, (req, res) => {
  return res.json({ success: true, recommendation: recommendStorage(req.body || {}) });
});

app.post('/api/admin/storage/backup', authenticateAdmin, async (req, res) => {
  if (req.auth.role !== 'superadmin') {
    return res.status(403).json({ success: false, error: 'Only superadmin can trigger database backups.' });
  }
  try {
    const result = await storage.backup();
    return res.json({ success: true, ...result });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

app.post('/api/admin/storage/migrate', authenticateAdmin, async (req, res) => {
  if (req.auth.role !== 'superadmin') {
    return res.status(403).json({ success: false, error: 'Only superadmin can run storage migrations.' });
  }
  try {
    const defaultLegacyDir = process.env.LEGACY_STORE_DIR
      ? path.resolve(process.env.LEGACY_STORE_DIR)
      : (process.env.STORE_DIR ? path.resolve(process.env.STORE_DIR) : path.join(__dirname, '..', 'data', 'store'));
    let sourceDir = defaultLegacyDir;
    if (req.body?.confirmLegacySource === true && typeof req.body?.sourceDir === 'string' && req.body.sourceDir.trim()) {
      const candidate = path.resolve(req.body.sourceDir.trim());
      const allowedRoots = [defaultLegacyDir, path.join(__dirname, '..', 'data', 'store')];
      if (!allowedRoots.some(root => candidate === root || candidate.startsWith(root + path.sep))) {
        return res.status(400).json({ success: false, error: 'Migration sourceDir must match configured LEGACY_STORE_DIR / STORE_DIR.' });
      }
      sourceDir = candidate;
    }
    const report = await migrateJsonDirToAdapter({
      sourceDir,
      targetAdapter: storage,
      dryRun: req.body?.dryRun === true,
      overwrite: req.body?.overwrite === true,
      preserveExpired: req.body?.preserveExpired !== false
    });
    return res.status(report.verified ? 200 : 400).json({ success: report.verified, report });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

app.get('/api/admin/storage/export', authenticateAdmin, async (req, res, next) => {
  try {
    const data = await storage.exportAll({ allowedConfigIds: req.auth.allowedConfigIds });
    res.setHeader('Content-Disposition', 'attachment; filename="chatbot-export.json"');
    res.json({ success: true, ...data });
  } catch (error) {
    next(error);
  }
});

// =====================================================================
// AI INTELLIGENCE STATUS, PROVIDER SELECTION & USAGE DIAGNOSTICS
// =====================================================================

app.get('/api/admin/ai/status', authenticateAdmin, (req, res) => {
  res.json({
    success: true,
    ...providerRegistry.getPublicStatus(),
    localIntelligence: embeddingService.getStatus(),
    retrieval: hybridRetriever.getStats(),
    usage: usageTracker.getSummary(),
    latency: orchestrator.getLatencySummary()
  });
});

app.post('/api/admin/ai/provider', authenticateAdmin, (req, res) => {
  try {
    if (req.auth.role !== 'superadmin') {
      return res.status(403).json({ success: false, error: 'Only superadmin can change the active AI provider.' });
    }
    const result = providerRegistry.setActiveProviderName(req.body?.provider || 'local');
    res.json({ success: true, ...result, status: providerRegistry.getPublicStatus() });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.post('/api/admin/ai/test', authenticateAdmin, async (req, res) => {
  if (req.auth.role !== 'superadmin') {
    return res.status(403).json({ success: false, error: 'Only superadmin can run provider connection tests.' });
  }
  const target = String(req.body?.provider || providerRegistry.primaryName || 'local').toLowerCase();
  if (target === 'local' || target === 'none') {
    const local = embeddingService.getStatus();
    return res.json({
      success: true,
      provider: 'local',
      latencyMs: 1,
      summary: `Built-in intelligence ready (${local.activeProfile.toUpperCase()} profile — zero API key required).`
    });
  }
  const provider = providerRegistry.getProvider(target);
  if (!provider) {
    return res.status(400).json({ success: false, error: `Unknown provider: ${target}` });
  }
  const result = await provider.testConnection();
  res.status(result.ok ? 200 : 502).json({ success: result.ok, provider: target, ...result });
});

app.get('/api/admin/ai/usage', authenticateAdmin, (req, res) => {
  const summary = usageTracker.getSummary();
  if (req.auth.role !== 'superadmin' && Array.isArray(req.auth.allowedConfigIds)) {
    const allowed = new Set(req.auth.allowedConfigIds);
    const filteredBiz = {};
    for (const [k, v] of Object.entries(summary.byBusiness || {})) {
      if (allowed.has(k)) filteredBiz[k] = v;
    }
    return res.json({
      success: true,
      usage: { ...summary, byBusiness: filteredBiz, bySession: {} },
      retrieval: hybridRetriever.getStats()
    });
  }
  res.json({
    success: true,
    usage: summary,
    retrieval: hybridRetriever.getStats()
  });
});

app.get('/api/admin/settings', authenticateAdmin, (req, res) => {
  const aiStatus = providerRegistry.getPublicStatus();
  const isSuper = req.auth.role === 'superadmin';
  const settings = {
    role: req.auth.role,
    storageMode: storage.mode,
    aiConfigured: Boolean(aiStatus.activeCloudProvider),
    aiProvider: aiStatus.primaryProvider,
    model: aiStatus.activeModel,
    localProfile: embeddingService.getActiveProfile(),
    conversationsStored: STORE_CONVERSATIONS
  };
  if (isSuper) {
    const usage = usageTracker.getSummary();
    settings.dailyAiCap = usage.dailyCap;
    settings.aiRequestsToday = usage.cloudRequests;
    settings.localCallsAvoided = usage.localCallsAvoided;
    settings.allowedOrigins = allowedOriginsList || ['*'];
    settings.webhookConfigured = Boolean((process.env.LEAD_WEBHOOK_URL || '').trim());
    settings.emailNotificationsConfigured = Boolean(process.env.EMAIL_API_KEY && process.env.NOTIFICATION_EMAIL_TO);
  }
  res.json({ success: true, settings });
});

app.get('/api/admin/install-check', authenticateAdmin, async (req, res, next) => {
  try {
    const configId = sanitizeConfigId(req.query.configId || 'default');
    if (!canAccessConfig(req.auth, configId)) {
      return res.status(403).json({ success: false, error: 'Forbidden business scope.' });
    }
    const record = await storage.getConfigRecord(configId);
    const active = record?.published || record?.draft;
    res.json({
      success: true,
      configId,
      exists: Boolean(active),
      published: Boolean(record?.published),
      version: record?.version || 1,
      warnings: active ? getConfigWarnings(active) : ['Configuration does not exist yet.']
    });
  } catch (error) {
    next(error);
  }
});

// Backwards-compatible v2 aliases
app.put('/api/widget/config/:configId', authenticateAdmin, requireConfigScope(req => req.params.configId), async (req, res) => {
  try {
    const saved = await storage.saveWidgetConfig(req.params.configId, req.body || {});
    invalidateConfigCaches(req.params.configId);
    res.json({ success: true, configId: saved.id, storage: storage.mode, config: toPublicWidgetConfig(saved) });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.get('/api/leads', authenticateAdmin, async (req, res, next) => {
  try {
    const leads = await storage.listLeads({ allowedConfigIds: req.auth.allowedConfigIds });
    res.json({ success: true, storage: storage.mode, count: leads.length, leads });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/leads/:leadId', authenticateAdmin, async (req, res, next) => {
  try {
    const deleted = await storage.deleteLead(req.params.leadId, req.auth.allowedConfigIds);
    if (!deleted) return res.status(404).json({ success: false, error: 'Lead not found.' });
    res.json({ success: true, deleted: true, leadId: req.params.leadId });
  } catch (error) {
    next(error);
  }
});

// =====================================================================
// EMBED LOADERS (/embed.js & /embed-frame)
// =====================================================================

function resolveSafePublicBaseUrl(req) {
  const configured = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.origin;
    } catch {}
  }
  const rawHost = String(req.get('host') || '').trim();
  const isValidHost = /^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/.test(rawHost);
  if (!isValidHost) return null;
  const allowHosts = String(process.env.ALLOWED_PUBLIC_HOSTS || '')
    .split(',')
    .map(h => h.trim().toLowerCase())
    .filter(Boolean);
  if (allowHosts.length > 0 && !allowHosts.includes(rawHost.toLowerCase())) {
    return null;
  }
  const forwardedProto = (req.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  const protocol = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : req.protocol;
  return `${protocol}://${rawHost}`;
}

app.get('/embed.js', async (req, res, next) => {
  try {
    const rawConfigId = req.query.config === undefined || req.query.config === '' ? 'default' : String(req.query.config).trim();
    if (!isValidConfigId(rawConfigId)) {
      return res.status(400).type('application/javascript').send('/* Invalid configId */');
    }
    const configId = sanitizeConfigId(rawConfigId);
    const serverUrl = resolveSafePublicBaseUrl(req);
    if (!serverUrl) {
      return res.status(400).type('application/javascript').send('/* Invalid Host header */');
    }
    const publicConfig = toPublicWidgetConfig(await storage.getWidgetConfig(configId));

    if (typeof req.query.title === 'string' && req.query.title.trim()) {
      publicConfig.title = req.query.title.trim().slice(0, 80);
    }
    if (typeof req.query.subtitle === 'string' && req.query.subtitle.trim()) {
      publicConfig.subtitle = req.query.subtitle.trim().slice(0, 80);
    }
    if (typeof req.query.welcome === 'string' && req.query.welcome.trim()) {
      publicConfig.welcomeMessage = req.query.welcome.trim().slice(0, 400);
    }
    const queryColor = sanitizeHexParam(req.query.color);
    if (queryColor) {
      publicConfig.primaryColor = queryColor;
      publicConfig.secondaryColor = sanitizeHexParam(req.query.secondary) || queryColor;
    } else {
      const querySecondary = sanitizeHexParam(req.query.secondary);
      if (querySecondary) publicConfig.secondaryColor = querySecondary;
    }
    if (['light', 'dark', 'system'].includes(req.query.theme)) {
      publicConfig.theme = req.query.theme;
    }
    if (['bottom-right', 'bottom-left', 'top-right', 'top-left'].includes(req.query.position)) {
      publicConfig.position = req.query.position;
    }
    if (req.query.open === 'true' || req.query.open === '1') {
      publicConfig.autoExpand = true;
    }

    const embedScript = `(function () {
  'use strict';
  if (window.__EMBEDDABLE_CHATBOT_LOADED__) return;
  window.__EMBEDDABLE_CHATBOT_LOADED__ = true;

  var CURRENT_SCRIPT = document.currentScript || (function () {
    var scripts = document.getElementsByTagName('script');
    return scripts[scripts.length - 1] || null;
  })();

  var SERVER_URL = ${JSON.stringify(serverUrl)};
  var CONFIG_ID = ${JSON.stringify(configId)};
  var BASE_CONFIG = ${JSON.stringify(publicConfig)};

  function readDataOverrides(el) {
    if (!el || !el.dataset) return {};
    var d = el.dataset;
    var out = {};
    if (d.config) out.configId = d.config;
    if (d.title) out.title = d.title;
    if (d.subtitle) out.subtitle = d.subtitle;
    if (d.welcome) out.welcomeMessage = d.welcome;
    if (d.placeholder) out.placeholder = d.placeholder;
    if (d.color) {
      out.primaryColor = d.color;
      out.secondaryColor = d.secondary || d.color;
    } else if (d.secondary) {
      out.secondaryColor = d.secondary;
    }
    if (d.theme === 'light' || d.theme === 'dark' || d.theme === 'system') out.theme = d.theme;
    if (d.position) out.position = d.position;
    if (d.apiUrl) out.apiUrl = d.apiUrl;
    if (d.open === 'true') out.autoExpand = true;
    if (d.leads === 'false') out.showLeadCapture = false;
    return out;
  }

  var DATA_OVERRIDES = readDataOverrides(CURRENT_SCRIPT);

  function boot() {
    if (!window.EmbeddableChatbot) return;
    var globalOverrides = window.EMBEDDABLE_CHATBOT_CONFIG || {};
    var merged = Object.assign({}, BASE_CONFIG, DATA_OVERRIDES, globalOverrides, {
      configId: globalOverrides.configId || DATA_OVERRIDES.configId || CONFIG_ID,
      apiUrl: globalOverrides.apiUrl || DATA_OVERRIDES.apiUrl || (SERVER_URL + '/api')
    });
    window.chatbot = new window.EmbeddableChatbot(merged);
  }

  if (window.EmbeddableChatbot) {
    boot();
    return;
  }

  var script = document.createElement('script');
  script.src = SERVER_URL + '/widget/embeddable-chatbot.js';
  script.async = true;
  script.onload = boot;
  script.onerror = function () {
    console.error('[EmbeddableChatbot] Failed to load widget script.');
  };
  document.head.appendChild(script);
})();
`;

    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Vary', 'Host');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(embedScript);
  } catch (error) {
    next(error);
  }
});

app.get('/embed-frame', async (req, res, next) => {
  try {
    const rawConfigId = req.query.config === undefined || req.query.config === '' ? 'default' : String(req.query.config).trim();
    if (!isValidConfigId(rawConfigId)) {
      return res.status(400).json({ success: false, error: 'Invalid configId.' });
    }
    const configId = sanitizeConfigId(rawConfigId);
    const serverUrl = resolveSafePublicBaseUrl(req);
    if (!serverUrl) {
      return res.status(400).json({ success: false, error: 'Invalid Host header.' });
    }
    res.removeHeader('X-Frame-Options');
    res.setHeader('Vary', 'Host');
    const publicConfig = toPublicWidgetConfig(await storage.getWidgetConfig(configId));

    if (typeof req.query.title === 'string' && req.query.title.trim()) {
      publicConfig.title = req.query.title.trim().slice(0, 80);
    }
    const queryColor = sanitizeHexParam(req.query.color);
    if (queryColor) {
      publicConfig.primaryColor = queryColor;
      publicConfig.secondaryColor = sanitizeHexParam(req.query.secondary) || queryColor;
    }
    if (['light', 'dark', 'system'].includes(req.query.theme)) {
      publicConfig.theme = req.query.theme;
    }

    publicConfig.configId = configId;
    publicConfig.apiUrl = `${serverUrl}/api`;
    publicConfig.autoExpand = true;
    publicConfig.position = 'bottom-right';
    publicConfig.showSettingsButton = false;

    const bg = publicConfig.theme === 'dark' ? '#111113' : '#ffffff';
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtmlAttr(publicConfig.title)}</title>
  <style>html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: ${bg}; }</style>
</head>
<body>
  <script>window.EMBEDDABLE_CHATBOT_CONFIG = ${JSON.stringify(publicConfig).replace(/</g, '\\u003c')};</script>
  <script src="${escapeHtmlAttr(serverUrl)}/widget/embeddable-chatbot.js"></script>
  <script>
    (function fillFrame() {
      var host = document.getElementById('embeddable-chatbot-host');
      if (!host || !host.shadowRoot) return setTimeout(fillFrame, 25);
      var style = document.createElement('style');
      style.textContent = '.ec-bubble{display:none!important}.ec-window{inset:0!important;width:100vw!important;height:100vh!important;max-width:100vw!important;max-height:100vh!important;border-radius:0!important;border:none!important;box-shadow:none!important;transform:none!important;opacity:1!important;pointer-events:auto!important}#ec-close-btn,#ec-expand-btn{display:none!important}';
      host.shadowRoot.appendChild(style);
      if (window.chatbot) window.chatbot.open();
    })();
  </script>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(html);
  } catch (error) {
    next(error);
  }
});

// Error & 404 handlers
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
    return res.status(400).json({ success: false, error: 'Invalid JSON request body.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, error: 'Request payload is too large.' });
  }
  console.error('Server request failed');
  res.status(500).json({ success: false, error: 'Internal server error', message: 'Something went wrong' });
});

app.use((req, res) => {
  res.status(404).json({ success: false, error: 'Endpoint not found', path: req.path });
});

if (require.main === module) {
  storage
    .init()
    .then(async () => {
      await connectorRegistry.hydrateFromStorage();
      const server = app.listen(PORT, () => {
        const boundPort = server.address().port;
        if (PORT === 0 && process.send) process.send({ port: boundPort });
        const aiStatus = providerRegistry.getPublicStatus();
        console.log(`Embeddable Chatbot Server v${PACKAGE_JSON.version} listening on http://localhost:${boundPort}`);
        console.log(`Demo & Landing: http://localhost:${boundPort}/`);
        console.log(`Owner Dashboard: http://localhost:${boundPort}/dashboard`);
        console.log(`Health check:    http://localhost:${boundPort}/api/health`);
        console.log(`Storage mode:    ${storage.mode}`);
        console.log(`AI provider:     ${aiStatus.activeCloudProvider ? `${aiStatus.activeCloudProvider} (${aiStatus.activeModel})` : `Built-in intelligence (${embeddingService.getActiveProfile()} profile)`}`);
      });
      // Non-blocking warm-up ONLY if local embedding model is already cached on disk
      if (embeddingService.shouldEnableSmart()) {
        embeddingService.ensureLoaded({ allowDownload: false }).catch(() => {});
      }
    })
    .catch(err => {
      console.error('Startup aborted:', err.message);
      process.exit(1);
    });

  process.on('SIGTERM', () => {
    clearInterval(cleanupTimer);
    storage.close().finally(() => process.exit(0));
  });
}

module.exports = app;
