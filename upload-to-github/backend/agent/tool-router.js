'use strict';

/**
 * Universal AI Agent Tool Router (v3.0).
 *
 * Automatically exposes a business's enabled read-only connectors as typed tools.
 * Supports:
 *   1. Native Gemini Function Calling (when GEMINI_API_KEY is configured)
 *   2. Deterministic intent & parameter extraction (zero API key / offline recovery)
 *
 * Security:
 * - Never executes AI-generated SQL.
 * - Customer-scoped tools (`requiresCustomerAuth: true`) NEVER run without a
 *   cryptographically verified `verifiedCustomerId`.
 */

const { detectLanguage } = require('../fallback-engine');

function extractPriceBounds(text) {
  const s = String(text || '').replace(/,/g, '');
  let minPrice = null;
  let maxPrice = null;

  const between = s.match(/\bbetween\s*(?:₹|rs\.?|\$|usd|inr)?\s*(\d+(?:\.\d+)?)\s*(?:and|to|-|–)\s*(?:₹|rs\.?|\$|usd|inr)?\s*(\d+(?:\.\d+)?)/i);
  if (between) {
    minPrice = Number(between[1]);
    maxPrice = Number(between[2]);
    return { minPrice, maxPrice };
  }

  const under = s.match(/(?:under|below|less\s+than|max|upto|up\s+to|within|cheaper\s+than)\s*(?:₹|rs\.?|\$|usd|inr)?\s*(\d+(?:\.\d+)?)/i);
  if (under) maxPrice = Number(under[1]);

  const hindiUnder = s.match(/(?:₹|rs\.?|\$|inr)?\s*(\d+(?:\.\d+)?)\s*(?:ke\s+andar|se\s+kam|tak)/i);
  if (hindiUnder && maxPrice === null) maxPrice = Number(hindiUnder[1]);

  const above = s.match(/(?:above|over|more\s+than|min|starting\s+from|greater\s+than)\s*(?:₹|rs\.?|\$|usd|inr)?\s*(\d+(?:\.\d+)?)/i);
  if (above) minPrice = Number(above[1]);

  return { minPrice, maxPrice };
}

function extractDietary(text) {
  const s = String(text || '').toLowerCase();
  if (/\bvegan\b/.test(s)) return 'vegan';
  if (/\bgluten[- ]?free\b/.test(s)) return 'gluten-free';
  if (/\bnon[- ]?veg\b/.test(s)) return 'non-veg';
  if (/\b(veg|vegetarian|shakahari)\b/.test(s)) return 'veg';
  return null;
}

function extractOrderId(text) {
  const m = String(text || '').match(/\b(ORD[-_#]?\d{3,10})\b/i);
  return m ? m[1].replace('#', '').toUpperCase() : null;
}

function extractDateHint(text) {
  const s = String(text || '');
  const iso = s.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];
  if (/\b(tomorrow|kal)\b/i.test(s)) return 'tomorrow';
  if (/\b(today|aaj)\b/i.test(s)) return 'today';
  const day = s.match(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i);
  return day ? day[1].toLowerCase() : null;
}

function formatRecordsReply(result, intentLabel, lang = 'en') {
  const records = result.records || [];
  if (!records.length) {
    return lang === 'hinglish' || lang === 'hi'
      ? `Is filter ke saath koi matching record nahi mila. Kya aap budget ya keyword badal kar dekhna chahenge?`
      : `I didn't find any matching ${intentLabel} for that query. Try adjusting your filter or asking for a broader option.`;
  }

  const lines = records.slice(0, 6).map(r => {
    if (r.excerpt) {
      return `**${r.heading || result.connectorName}**\n${r.excerpt}`;
    }
    const name = r.name || r.dish || r.service || r.orderId || r.id || 'Item';
    const bits = [];
    if (r.price != null && r.price !== '') bits.push(`${r.currency === 'USD' ? '$' : '₹'}${r.price}`);
    if (r.dietary) bits.push(r.dietary);
    if (r.status) bits.push(`Status: **${r.status}**`);
    if (typeof r.stock === 'number') bits.push(r.stock > 0 ? `In stock (${r.stock} left)` : '**Out of stock**');
    else if (r.available === true) bits.push('Available');
    else if (r.available === false) bits.push('Unavailable');
    if (r.date && r.time) bits.push(`${r.date} at ${r.time}`);
    if (r.eta) bits.push(`ETA: ${r.eta}`);
    if (r.category) bits.push(r.category);
    if (r.description) bits.push(r.description);
    return `- **${name}**${bits.length ? ` — ${bits.join(' · ')}` : ''}`;
  });

  const header = lang === 'hinglish' || lang === 'hi'
    ? `Live data (${result.connectorName}) se mile results:`
    : `Here's what I found from **${result.connectorName}**:`;
  return `${header}\n\n${lines.join('\n')}`;
}

/**
 * Deterministic connector selection & typed parameter extraction.
 * Works with ZERO external API keys!
 */
async function routeWithDeterministicAgent(message, connectors = [], context = {}) {
  if (!connectors.length) return null;
  const raw = String(message || '').trim();
  const lower = raw.toLowerCase();
  const lang = detectLanguage(raw);
  const { minPrice, maxPrice } = extractPriceBounds(raw);
  const dietary = extractDietary(raw);
  const orderId = extractOrderId(raw);
  const dateHint = extractDateHint(raw);
  const wantsStock = /\b(stock|inventory|in\s+stock|available|left|out\s+of\s+stock|stock\s+mein)\b/i.test(lower);
  const wantsProducts = /\b(product|products|jacket|jackets|coat|coats|tee|tees|trouser|trousers|knit|bag|bags|jewelry|shirt|buy|shop|show|find|recommend)\b/i.test(lower) || maxPrice !== null || minPrice !== null;
  const wantsMenu = /\b(menu|dish|dishes|eat|food|vegan|vegetarian|gluten|curry|coffee|chai|starter|main|dessert|kulcha|khana)\b/i.test(lower) || Boolean(dietary);
  const wantsAppointments = /\b(appointment|slot|slots|booking|schedule|available\s+tomorrow|dentist\s+slot|checkup\s+slot)\b/i.test(lower) || (Boolean(dateHint) && /\b(slot|available|book|appointment|kal)\b/i.test(lower));
  const wantsOrder = Boolean(orderId) || /\b(my\s+order|mera\s+order|order\s+status|where\s+is\s+my\s+order|track\s+order)\b/i.test(lower);
  const wantsDocs = /\b(doc|docs|documentation|guide|manual|webhook|webhooks|api|sdk|rate\s+limit|configure|setup|install|how\s+do\s+i|how\s+to|pdf)\b/i.test(lower);

  const byCap = cap => connectors.filter(c => c.capability === cap && c.enabled);

  // 1. Authenticated customer-scoped order lookup
  if (wantsOrder) {
    const orderConns = byCap('orders');
    if (orderConns.length) {
      const res = await orderConns[0].query({ orderId, query: raw, limit: 5 }, context);
      if (!res.ok && res.error === 'auth_required') {
        return {
          handled: true,
          answer: res.message,
          toolUsed: `${orderConns[0].id}`,
          sources: [],
          authRequired: true,
          matched: true,
          intent: 'orders_auth_required'
        };
      }
      if (res.ok) {
        return {
          handled: true,
          answer: formatRecordsReply(res, 'orders', lang),
          toolUsed: orderConns[0].id,
          records: res.records,
          sources: res.sources,
          matched: true,
          intent: 'orders'
        };
      }
    }
  }

  // 2. Restaurant menu / dietary / price lookup
  if (wantsMenu) {
    const menuConns = byCap('menu');
    if (menuConns.length) {
      const res = await menuConns[0].query({ query: raw, dietary, maxPrice, minPrice, inStockOnly: true, limit: 6 }, context);
      if (res.ok && (res.records.length > 0 || dietary || maxPrice !== null)) {
        return {
          handled: true,
          answer: formatRecordsReply(res, 'menu items', lang),
          toolUsed: menuConns[0].id,
          records: res.records,
          sources: res.sources,
          matched: true,
          intent: 'menu'
        };
      }
    }
  }

  // 3. Appointments / live slot availability
  if (wantsAppointments) {
    const apptConns = byCap('appointments');
    if (apptConns.length) {
      const res = await apptConns[0].query({ query: raw, date: dateHint, inStockOnly: true, limit: 6 }, context);
      if (res.ok) {
        return {
          handled: true,
          answer: formatRecordsReply(res, 'available slots', lang),
          toolUsed: apptConns[0].id,
          records: res.records,
          sources: res.sources,
          matched: true,
          intent: 'appointments'
        };
      }
    }
  }

  // 4. Products by budget OR live inventory check
  if (wantsProducts || wantsStock) {
    const prodConns = byCap('products');
    if (prodConns.length) {
      // Avoid intercepting generic shipping/return/hours questions
      if (!/\b(shipping|deliver|delivery|return|refund|hours|close|open|contact|email)\b/i.test(lower)) {
        const res = await prodConns[0].query(
          { query: raw, maxPrice, minPrice, inStockOnly: wantsStock && !/\bout\s+of\s+stock\b/i.test(lower) ? false : false, limit: 6 },
          context
        );
        if (res.ok && (res.records.length > 0 || maxPrice !== null || minPrice !== null || wantsStock)) {
          return {
            handled: true,
            answer: formatRecordsReply(res, 'products', lang),
            toolUsed: prodConns[0].id,
            records: res.records,
            sources: res.sources,
            matched: true,
            intent: wantsStock ? 'inventory' : 'products'
          };
        }
      }
    }
  }

  // 5. Documentation / PDF / Website RAG search
  if (wantsDocs) {
    const docConns = [...byCap('docs'), ...byCap('website')];
    for (const c of docConns) {
      const res = await c.query({ query: raw, limit: 2 }, context);
      if (res.ok && res.records.length > 0) {
        const reply = formatRecordsReply(res, 'documentation', lang);
        return {
          handled: true,
          answer: reply,
          toolUsed: c.id,
          records: res.records,
          sources: res.sources,
          matched: true,
          intent: 'docs_rag'
        };
      }
    }
  }

  return null;
}

/**
 * Generates typed Gemini function declarations from enabled connectors.
 * NEVER exposes raw SQL or database credentials to the model.
 */
function buildGeminiToolDeclarations(connectors = []) {
  const declarations = [];
  for (const conn of connectors) {
    if (!conn.enabled) continue;
    const safeName = `query_${conn.id}`.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 60);
    declarations.push({
      name: safeName,
      description: `Read-only lookup on "${conn.name}" (${conn.capability}). ${conn.description || 'Returns approved structured business records.'}${conn.requiresCustomerAuth ? ' Requires authenticated visitor token.' : ''}`,
      parameters: {
        type: 'OBJECT',
        properties: {
          query: { type: 'STRING', description: 'Short search phrase or product/dish/topic name.' },
          maxPrice: { type: 'NUMBER', description: 'Maximum price budget if requested.' },
          minPrice: { type: 'NUMBER', description: 'Minimum price budget if requested.' },
          category: { type: 'STRING', description: 'Optional category filter.' },
          dietary: { type: 'STRING', description: 'Optional dietary filter (vegan, veg, gluten-free).' },
          date: { type: 'STRING', description: 'Optional date or day filter (e.g. tomorrow, 2027-01-02).' },
          orderId: { type: 'STRING', description: 'Optional order ID (only for authenticated order connectors).' },
          inStockOnly: { type: 'BOOLEAN', description: 'If true, only return available/in-stock items.' }
        }
      }
    });
  }
  return declarations;
}

/**
 * Executes a Gemini multi-step conversation with live tool calling against approved connectors.
 */
async function runGeminiAgentWithTools({ aiClient, model, contents, systemInstruction, connectors, context }) {
  const declarations = buildGeminiToolDeclarations(connectors);
  if (!declarations.length) {
    const res = await aiClient.models.generateContent({
      model,
      contents,
      config: { systemInstruction, temperature: 0.4, maxOutputTokens: 1024 }
    });
    return { text: (res?.text || '').trim(), toolsCalled: [], sources: [] };
  }

  const nameToConn = new Map();
  for (const conn of connectors) {
    if (!conn.enabled) continue;
    nameToConn.set(`query_${conn.id}`.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 60), conn);
  }

  const workingContents = [...contents];
  const toolsCalled = [];
  const collectedSources = [];

  for (let round = 0; round < 2; round += 1) {
    const res = await aiClient.models.generateContent({
      model,
      contents: workingContents,
      config: {
        systemInstruction,
        temperature: 0.4,
        maxOutputTokens: 1024,
        tools: [{ functionDeclarations: declarations }]
      }
    });

    const calls = res?.functionCalls || [];
    if (!calls.length) {
      return { text: (res?.text || '').trim(), toolsCalled, sources: collectedSources };
    }

    const modelParts = res?.candidates?.[0]?.content?.parts || [];
    if (modelParts.length) workingContents.push({ role: 'model', parts: modelParts });

    const responseParts = [];
    for (const call of calls.slice(0, 4)) {
      const conn = nameToConn.get(call.name);
      if (!conn) continue;
      toolsCalled.push(conn.id);
      let output;
      try {
        output = await conn.query(call.args || {}, context);
        if (output?.sources) collectedSources.push(...output.sources);
      } catch {
        output = { ok: false, error: 'connector_unavailable' };
      }
      responseParts.push({
        functionResponse: {
          name: call.name,
          response: output
        }
      });
    }
    workingContents.push({ role: 'user', parts: responseParts });
  }

  const finalRes = await aiClient.models.generateContent({
    model,
    contents: workingContents,
    config: { systemInstruction, temperature: 0.4, maxOutputTokens: 1024 }
  });
  return { text: (finalRes?.text || '').trim(), toolsCalled, sources: collectedSources };
}

module.exports = {
  extractPriceBounds,
  extractDietary,
  extractOrderId,
  extractDateHint,
  formatRecordsReply,
  routeWithDeterministicAgent,
  buildGeminiToolDeclarations,
  runGeminiAgentWithTools
};
