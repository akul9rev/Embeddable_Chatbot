'use strict';

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const {
  listConfigs,
  loadConfig,
  saveConfig,
  sanitizeConfigId,
  toPublicWidgetConfig,
  buildSystemInstruction
} = require('./config-store');
const { getFallbackResponse } = require('./fallback-engine');
const { fetchWebsiteConfig } = require('./url-inspector');

const PACKAGE_JSON = require(path.join(__dirname, '..', 'package.json'));

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = Number(process.env.RATE_LIMIT_MAX_REQUESTS) || 100;
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS) || 60 * 60 * 1000;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_HISTORY_TURNS = 20;
const MAX_SESSIONS = 2000;
const LEADS_FILE = path.join(__dirname, '..', 'data', 'leads.json');

const PLACEHOLDER_KEYS = new Set([
  '',
  'your_gemini_api_key_here',
  'your_api_key_here',
  'replace_me'
]);

function resolveGeminiClient() {
  const rawKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!rawKey || PLACEHOLDER_KEYS.has(rawKey.toLowerCase())) {
    return null;
  }
  try {
    return new GoogleGenAI({ apiKey: rawKey });
  } catch (error) {
    console.error('Failed to initialize Google Gen AI client:', error.message);
    return null;
  }
}

const aiClient = resolveGeminiClient();

// Security headers
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.json({ limit: '256kb' }));
app.use(express.urlencoded({ extended: false }));

// CORS configuration honoring ALLOWED_ORIGINS / WIDGET_ORIGINS.
// Only anonymous widget calls are cross-origin by default; history stays same-origin.
const rawOrigins = (process.env.ALLOWED_ORIGINS || process.env.WIDGET_ORIGINS || '').trim();
const allowedOriginsList = rawOrigins && rawOrigins !== '*'
  ? rawOrigins.split(',').map(o => o.trim()).filter(Boolean)
  : null;

const widgetCors = cors({
  origin(origin, callback) {
    // Allow same-origin / server-to-server requests (no Origin header)
    if (!origin || !allowedOriginsList) {
      return callback(null, true);
    }
    if (allowedOriginsList.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error(`Origin ${origin} is not allowed by CORS`));
  },
  credentials: false,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Admin-Key']
});

app.use('/api/widget', widgetCors);
app.use('/api/chat', (req, res, next) => {
  // Keep /api/chat/history/:sessionId same-origin by default unless explicitly allowlisted
  if (req.path.startsWith('/history/') && !allowedOriginsList) {
    return next();
  }
  return widgetCors(req, res, next);
});
app.use('/api/leads', widgetCors);
app.use('/api/health', widgetCors);

// Handle CORS errors cleanly as 403
app.use((err, req, res, next) => {
  if (err && err.message && err.message.includes('not allowed by CORS')) {
    return res.status(403).json({ success: false, error: 'Origin not allowed' });
  }
  return next(err);
});

// Serve static assets using __dirname so cwd never matters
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
  if (fs.existsSync(indexHtml)) {
    return res.sendFile(indexHtml);
  }
  return res.json({
    name: 'Embeddable Chatbot API',
    version: PACKAGE_JSON.version,
    health: '/api/health',
    embed: '/embed.js'
  });
});

// In-memory stores
const chatSessions = new Map();
const rateLimitMap = new Map();

function cleanupMemoryStores() {
  const now = Date.now();
  for (const [key, entry] of rateLimitMap.entries()) {
    if (now > entry.resetTime) rateLimitMap.delete(key);
  }
  for (const [id, session] of chatSessions.entries()) {
    if (now - session.lastActivityMs > SESSION_TTL_MS) chatSessions.delete(id);
  }
}

const cleanupTimer = setInterval(cleanupMemoryStores, 5 * 60 * 1000);
if (typeof cleanupTimer.unref === 'function') {
  cleanupTimer.unref();
}

function rateLimit(req, res, next) {
  const clientId = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const existing = rateLimitMap.get(clientId);

  if (!existing || now > existing.resetTime) {
    rateLimitMap.set(clientId, { count: 1, resetTime: now + RATE_LIMIT_WINDOW_MS });
    return next();
  }

  if (existing.count >= RATE_LIMIT_MAX_REQUESTS) {
    const retryAfter = Math.max(1, Math.ceil((existing.resetTime - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({
      success: false,
      error: 'Too many requests. Please wait a moment and try again.',
      retryAfter
    });
  }

  existing.count += 1;
  return next();
}

function sanitizeSessionId(rawId) {
  if (typeof rawId === 'string') {
    const trimmed = rawId.trim();
    if (/^[a-zA-Z0-9_-]{6,128}$/.test(trimmed)) {
      return trimmed;
    }
  }
  return 'sess_' + crypto.randomBytes(12).toString('hex');
}

function getOrCreateSession(sessionId, configId) {
  let session = chatSessions.get(sessionId);
  if (!session) {
    if (chatSessions.size >= MAX_SESSIONS) {
      const oldestKey = chatSessions.keys().next().value;
      if (oldestKey) chatSessions.delete(oldestKey);
    }
    const nowIso = new Date().toISOString();
    session = {
      id: sessionId,
      configId,
      messages: [],
      createdAt: nowIso,
      lastActivity: nowIso,
      lastActivityMs: Date.now()
    };
    chatSessions.set(sessionId, session);
  }
  return session;
}

function buildGeminiContents(messages) {
  return messages.slice(-MAX_HISTORY_TURNS).map(msg => ({
    role: msg.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: msg.content }]
  }));
}

function requireAdminKey(req, res, next) {
  const expectedKey = (process.env.ADMIN_API_KEY || '').trim();
  if (!expectedKey) {
    return res.status(403).json({
      success: false,
      error: 'ADMIN_API_KEY is not configured on the server.'
    });
  }
  const authHeader = req.get('Authorization') || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const providedKey = req.get('X-Admin-Key') || bearerToken;

  const expectedBuf = Buffer.from(expectedKey);
  const providedBuf = Buffer.from(String(providedKey || ''));
  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  return next();
}

function readLeads() {
  if (!fs.existsSync(LEADS_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(LEADS_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveLead(lead) {
  const dir = path.dirname(LEADS_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const leads = readLeads();
  leads.push(lead);
  fs.writeFileSync(LEADS_FILE, JSON.stringify(leads, null, 2) + '\n', 'utf8');
  return lead;
}

function classifyAIError(error) {
  const msg = String(error?.message || '').toLowerCase();
  const status = Number(error?.status || error?.statusCode || 0);
  if (status === 401 || status === 403 || msg.includes('api_key') || msg.includes('api key')) {
    return { status: 502, message: 'AI service authentication failed. Verify GEMINI_API_KEY.' };
  }
  if (status === 429 || msg.includes('quota') || msg.includes('resource_exhausted') || msg.includes('rate')) {
    return { status: 429, message: 'AI service is temporarily busy. Please try again shortly.' };
  }
  return { status: 502, message: 'Unable to reach AI service right now. Showing local assistant reply.' };
}

function validateChatPayload(body) {
  const rawMessage = body?.message;
  if (typeof rawMessage !== 'string' || !rawMessage.trim()) {
    return { error: 'Message is required.' };
  }
  const message = rawMessage.trim();
  if (message.length > MAX_MESSAGE_LENGTH) {
    return { error: `Message is too long (max ${MAX_MESSAGE_LENGTH} characters).` };
  }
  const configId = sanitizeConfigId(body?.configId || 'default');
  const sessionId = sanitizeSessionId(body?.sessionId);
  const pageContext = body?.pageContext && typeof body.pageContext === 'object' ? body.pageContext : null;
  return { message, configId, sessionId, pageContext };
}

function resolveEffectiveConfig(configId, body) {
  const base = loadConfig(configId);
  // Allow safe lightweight context override from demo/playground only for non-empty string
  if (body?.context && typeof body.context === 'object' && typeof body.context.businessName === 'string') {
    const safeName = body.context.businessName.trim().slice(0, 80);
    if (safeName) {
      return { ...base, businessName: safeName };
    }
  }
  return base;
}

// ---------- Routes ----------

app.get('/api/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    version: PACKAGE_JSON.version,
    aiConfigured: Boolean(aiClient),
    model: aiClient ? GEMINI_MODEL : 'local-fallback',
    activeSessions: chatSessions.size,
    uptimeSeconds: Math.floor(process.uptime())
  });
});

app.get('/api/widget/configs', (req, res) => {
  res.json({ success: true, configs: listConfigs() });
});

app.get('/api/widget/config/:configId?', (req, res) => {
  const configId = sanitizeConfigId(req.params.configId || 'default');
  const config = loadConfig(configId);
  res.json({
    success: true,
    configId: config.id,
    config: toPublicWidgetConfig(config)
  });
});

app.post('/api/widget/generate-from-url', rateLimit, async (req, res) => {
  const rawUrl = req.body?.url;
  try {
    const generated = await fetchWebsiteConfig(rawUrl);
    return res.json({
      success: true,
      config: generated
    });
  } catch (error) {
    const msg = error?.message || 'Could not inspect URL.';
    const isClientError = /invalid|valid website|only http|embedded credentials|private or local|blocked ip|domain name|html page/i.test(msg);
    return res.status(isClientError ? 400 : 502).json({
      success: false,
      error: msg
    });
  }
});

app.put('/api/widget/config/:configId', requireAdminKey, (req, res) => {
  try {
    const payload = req.body;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return res.status(400).json({ success: false, error: 'Invalid config body.' });
    }
    const saved = saveConfig(req.params.configId, payload);
    return res.json({
      success: true,
      configId: saved.id,
      config: toPublicWidgetConfig(saved)
    });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

app.post('/api/chat', rateLimit, async (req, res) => {
  const validated = validateChatPayload(req.body);
  if (validated.error) {
    return res.status(400).json({ success: false, error: validated.error });
  }

  const { message, configId, sessionId, pageContext } = validated;
  const config = resolveEffectiveConfig(configId, req.body);
  const session = getOrCreateSession(sessionId, config.id);

  session.messages.push({
    role: 'user',
    content: message,
    timestamp: new Date().toISOString()
  });

  if (!aiClient) {
    const fallbackResponse = getFallbackResponse(message, config);
    session.messages.push({
      role: 'assistant',
      content: fallbackResponse,
      timestamp: new Date().toISOString()
    });
    session.lastActivity = new Date().toISOString();
    session.lastActivityMs = Date.now();

    return res.json({
      success: true,
      response: fallbackResponse,
      sessionId,
      isAI: false,
      source: 'fallback',
      timestamp: session.lastActivity
    });
  }

  try {
    const systemInstruction = buildSystemInstruction(config, pageContext);
    const result = await aiClient.models.generateContent({
      model: GEMINI_MODEL,
      contents: buildGeminiContents(session.messages),
      config: {
        systemInstruction,
        temperature: 0.6,
        maxOutputTokens: 1024
      }
    });

    const aiResponse =
      (result && typeof result.text === 'string' && result.text.trim()) ||
      getFallbackResponse(message, config);

    session.messages.push({
      role: 'assistant',
      content: aiResponse,
      timestamp: new Date().toISOString()
    });
    session.lastActivity = new Date().toISOString();
    session.lastActivityMs = Date.now();

    return res.json({
      success: true,
      response: aiResponse,
      sessionId,
      isAI: true,
      source: 'gemini',
      model: GEMINI_MODEL,
      timestamp: session.lastActivity
    });
  } catch (error) {
    console.error('Gemini chat error:', error.message);
    const classified = classifyAIError(error);
    const fallbackResponse = getFallbackResponse(message, config);

    session.messages.push({
      role: 'assistant',
      content: fallbackResponse,
      timestamp: new Date().toISOString()
    });
    session.lastActivity = new Date().toISOString();
    session.lastActivityMs = Date.now();

    return res.status(classified.status).json({
      success: false,
      error: classified.message,
      fallback: fallbackResponse,
      sessionId
    });
  }
});

// Server-Sent Events streaming chat endpoint
app.post('/api/chat/stream', rateLimit, async (req, res) => {
  const validated = validateChatPayload(req.body);
  if (validated.error) {
    return res.status(400).json({ success: false, error: validated.error });
  }

  const { message, configId, sessionId, pageContext } = validated;
  const config = resolveEffectiveConfig(configId, req.body);
  const session = getOrCreateSession(sessionId, config.id);

  session.messages.push({
    role: 'user',
    content: message,
    timestamp: new Date().toISOString()
  });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const sendEvent = (event, payload) => {
    if (!res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    }
  };

  sendEvent('meta', { sessionId, isAI: Boolean(aiClient), model: aiClient ? GEMINI_MODEL : 'local-fallback' });

  let clientClosed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
    }
  });

  if (!aiClient) {
    const fallbackText = getFallbackResponse(message, config);
    const words = fallbackText.split(/(\s+)/);
    for (const chunk of words) {
      if (clientClosed) break;
      sendEvent('chunk', { text: chunk });
      await new Promise(resolve => setTimeout(resolve, 18));
    }
    session.messages.push({
      role: 'assistant',
      content: fallbackText,
      timestamp: new Date().toISOString()
    });
    session.lastActivity = new Date().toISOString();
    session.lastActivityMs = Date.now();
    sendEvent('done', { sessionId, isAI: false, source: 'fallback', response: fallbackText });
    return res.end();
  }

  try {
    const systemInstruction = buildSystemInstruction(config, pageContext);
    const stream = await aiClient.models.generateContentStream({
      model: GEMINI_MODEL,
      contents: buildGeminiContents(session.messages),
      config: {
        systemInstruction,
        temperature: 0.6,
        maxOutputTokens: 1024
      }
    });

    let fullText = '';
    for await (const chunk of stream) {
      if (clientClosed) break;
      const text = typeof chunk?.text === 'string' ? chunk.text : '';
      if (text) {
        fullText += text;
        sendEvent('chunk', { text });
      }
    }

    const finalResponse = fullText.trim() || getFallbackResponse(message, config);
    session.messages.push({
      role: 'assistant',
      content: finalResponse,
      timestamp: new Date().toISOString()
    });
    session.lastActivity = new Date().toISOString();
    session.lastActivityMs = Date.now();
    sendEvent('done', { sessionId, isAI: true, source: 'gemini', model: GEMINI_MODEL, response: finalResponse });
    return res.end();
  } catch (error) {
    console.error('Gemini stream error:', error.message);
    const classified = classifyAIError(error);
    const fallbackText = getFallbackResponse(message, config);
    sendEvent('error', { error: classified.message, fallback: fallbackText });
    session.messages.push({
      role: 'assistant',
      content: fallbackText,
      timestamp: new Date().toISOString()
    });
    session.lastActivity = new Date().toISOString();
    session.lastActivityMs = Date.now();
    sendEvent('done', { sessionId, isAI: false, source: 'fallback', response: fallbackText });
    return res.end();
  }
});

app.get('/api/chat/history/:sessionId', (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const session = chatSessions.get(sessionId);

  if (!session) {
    return res.json({
      success: true,
      messages: [],
      sessionId
    });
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
  const existed = chatSessions.delete(sessionId);
  return res.json({ success: true, cleared: existed, sessionId });
});

// Lead capture endpoint
app.post('/api/leads', rateLimit, (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 120) : '';
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().slice(0, 200) : '';
  const message = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 2000) : '';
  const sessionId = sanitizeSessionId(req.body?.sessionId);
  const configId = sanitizeConfigId(req.body?.configId || 'default');
  const pageUrl = typeof req.body?.pageUrl === 'string' ? req.body.pageUrl.trim().slice(0, 300) : '';

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
  }

  const lead = saveLead({
    id: 'lead_' + crypto.randomBytes(8).toString('hex'),
    name: name || 'Website Visitor',
    email,
    message,
    configId,
    sessionId,
    pageUrl,
    createdAt: new Date().toISOString()
  });

  return res.status(201).json({
    success: true,
    message: 'Thanks! We received your details and will follow up shortly.',
    leadId: lead.id
  });
});

app.get('/api/leads', requireAdminKey, (req, res) => {
  const leads = readLeads();
  res.json({ success: true, count: leads.length, leads });
});

function sanitizeHexParam(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/^#/, '');
  if (/^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(cleaned)) {
    return '#' + cleaned.toLowerCase();
  }
  return null;
}

// Dynamic one-line embed loader (safe JSON serialization, zero XSS)
// Supports:
//   1) Query params: /embed.js?config=noir-vogue&title=My+Store&color=0f766e&theme=light&position=bottom-left
//   2) Script data-* attrs: <script src=".../embed.js" data-config="noir-vogue" data-title="My Store" data-color="#0f766e" data-theme="light" async></script>
//   3) Legacy global: window.EMBEDDABLE_CHATBOT_CONFIG
app.get('/embed.js', (req, res) => {
  const configId = sanitizeConfigId(req.query.config || 'default');
  const forwardedProto = (req.get('x-forwarded-proto') || '').split(',')[0].trim();
  const protocol = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : req.protocol;
  const serverUrl = `${protocol}://${req.get('host')}`;
  const publicConfig = toPublicWidgetConfig(loadConfig(configId));

  // Optional clean query overrides for ultra-short single-line URLs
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
  if (req.query.theme === 'light' || req.query.theme === 'dark') {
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
    if (d.theme === 'light' || d.theme === 'dark') out.theme = d.theme;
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
    console.error('[EmbeddableChatbot] Failed to load widget script from ' + script.src);
  };
  document.head.appendChild(script);
})();
`;

  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.send(embedScript);
});

function escapeHtmlAttr(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Standalone iframe embed endpoint for platforms that block custom <script> tags
app.get('/embed-frame', (req, res) => {
  const configId = sanitizeConfigId(req.query.config || 'default');
  const forwardedProto = (req.get('x-forwarded-proto') || '').split(',')[0].trim();
  const protocol = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : req.protocol;
  const serverUrl = `${protocol}://${req.get('host')}`;
  const publicConfig = toPublicWidgetConfig(loadConfig(configId));

  if (typeof req.query.title === 'string' && req.query.title.trim()) {
    publicConfig.title = req.query.title.trim().slice(0, 80);
  }
  const queryColor = sanitizeHexParam(req.query.color);
  if (queryColor) {
    publicConfig.primaryColor = queryColor;
    publicConfig.secondaryColor = sanitizeHexParam(req.query.secondary) || queryColor;
  } else {
    const querySecondary = sanitizeHexParam(req.query.secondary);
    if (querySecondary) publicConfig.secondaryColor = querySecondary;
  }
  if (req.query.theme === 'light' || req.query.theme === 'dark') {
    publicConfig.theme = req.query.theme;
  }

  publicConfig.configId = configId;
  publicConfig.apiUrl = `${serverUrl}/api`;
  publicConfig.autoExpand = true;
  publicConfig.position = 'bottom-right';
  publicConfig.showSettingsButton = false;

  const isLight = publicConfig.theme === 'light';
  const bg = isLight ? '#ffffff' : '#111113';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtmlAttr(publicConfig.title)}</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: ${bg};
    }
  </style>
</head>
<body>
  <script>
    window.EMBEDDABLE_CHATBOT_CONFIG = ${JSON.stringify(publicConfig).replace(/</g, '\\u003c')};
  </script>
  <script src="${escapeHtmlAttr(serverUrl)}/widget/embeddable-chatbot.js"></script>
  <script>
    (function fillFrame() {
      var host = document.getElementById('embeddable-chatbot-host');
      if (!host || !host.shadowRoot) {
        return setTimeout(fillFrame, 25);
      }
      var style = document.createElement('style');
      style.textContent = [
        '.ec-bubble { display: none !important; }',
        '.ec-window {',
        '  inset: 0 !important;',
        '  width: 100vw !important;',
        '  height: 100vh !important;',
        '  max-width: 100vw !important;',
        '  max-height: 100vh !important;',
        '  border-radius: 0 !important;',
        '  border: none !important;',
        '  box-shadow: none !important;',
        '  transform: none !important;',
        '  opacity: 1 !important;',
        '  pointer-events: auto !important;',
        '}',
        '#ec-close-btn { display: none !important; }'
      ].join('\\n');
      host.shadowRoot.appendChild(style);
      if (window.chatbot) {
        window.chatbot.open();
      }
    })();
  </script>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.send(html);
});

// Error handler
app.use((err, req, res, next) => {
  console.error('Server request failed');
  res.status(500).json({
    success: false,
    error: 'Internal server error',
    message: 'Something went wrong'
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'Endpoint not found',
    path: req.path
  });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Embeddable Chatbot Server v${PACKAGE_JSON.version} listening on http://localhost:${PORT}`);
    console.log(`Demo page:     http://localhost:${PORT}/`);
    console.log(`Embed script:  http://localhost:${PORT}/embed.js`);
    console.log(`Health check:  http://localhost:${PORT}/api/health`);
    if (aiClient) {
      console.log(`AI provider:   Google Gemini (${GEMINI_MODEL})`);
    } else {
      console.warn('AI provider:   Local fallback mode (set GEMINI_API_KEY in .env to enable live Gemini AI)');
    }
  });

  process.on('SIGTERM', () => {
    clearInterval(cleanupTimer);
    process.exit(0);
  });
}

module.exports = app;
