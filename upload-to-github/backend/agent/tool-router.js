'use strict';

/**
 * Universal AI Agent Tool Router (v3.1).
 *
 * Upgrades over v3.0:
 * - True multi-turn query-state memory (`lastQueryState`) scoped per business session:
 *     "Show jackets under ₹3,500" -> "What about under ₹3,000?" -> no jackets below ₹3,000!
 *     "Show vegan dishes under ₹450" -> "Only mains please" -> only vegan mains under ₹450!
 * - First-class reasoning: cheapest, most expensive, highest rated, sort by price,
 *   between two prices, exclude category, in-stock only, exact product pricing, and compare!
 * - True Gemini streaming on the final synthesis round (`runGeminiAgentWithToolsStream`).
 * - Strict zero-hallucination empty results (never returns T-shirts when asked for shoes!).
 */

const { detectLanguage } = require('../fallback-engine');
const { KNOWN_CATEGORY_ALIASES, extractProductTypeTokens, parsePriceValue } = require('../connectors/json-connector');

const CATEGORY_PATTERNS = [
  ['jacket', /\b(jackets?|utility\s+jacket)\b/i],
  ['outerwear', /\b(coats?|wool\s+coats?|outerwear|blazers?)\b/i],
  ['essentials', /\b(tees?|t-?shirts?|shirts?|essentials?)\b/i],
  ['trousers', /\b(trousers?|pants?)\b/i],
  ['knitwear', /\b(knits?|knitwear|sweaters?|merino)\b/i],
  ['accessories', /\b(bags?|totes?|accessories?|jewelry|jewellery)\b/i],
  ['shoes', /\b(shoes?|sneakers?|boots?|sandals?|footwear)\b/i],
  ['mains', /\b(mains?|main\s+courses?|entrees?)\b/i],
  ['starters', /\b(starters?|appetizers?|kulchas?)\b/i],
  ['drinks', /\b(drinks?|beverages?|coffees?|cold\s+brew|chai|tea)\b/i],
  ['desserts', /\b(desserts?|sweets?|cakes?)\b/i]
];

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

  const under = s.match(/(?:under|below|less\s+than|max|upto|up\s+to|within|cheaper\s+than|budget\s+of)\s*(?:₹|rs\.?|\$|usd|inr)?\s*(\d+(?:\.\d+)?)/i);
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

function extractCategory(text) {
  // Remove "no X" / "without X" / "exclude X" spans before matching included category
  const cleaned = String(text || '').replace(/\b(?:exclude|excluding|without|except|no)\s+[a-z]+/gi, ' ');
  for (const [cat, re] of CATEGORY_PATTERNS) {
    if (re.test(cleaned)) return cat;
  }
  return null;
}

function extractExcludeCategories(text) {
  const out = [];
  const regex = /\b(?:exclude|excluding|without|except|no)\s+([a-z]+)/gi;
  let m;
  while ((m = regex.exec(String(text || ''))) !== null) {
    const word = m[1].toLowerCase();
    const mapped = KNOWN_CATEGORY_ALIASES[word] || word;
    if (!['credit', 'card', 'delivery', 'extra', 'hidden'].includes(word) && !out.includes(mapped)) {
      out.push(mapped);
    }
  }
  return out;
}

function extractSortAndLimit(text) {
  const s = String(text || '').toLowerCase();
  if (/\b(cheapest|lowest\s+price|least\s+expensive|most\s+affordable|sabse\s+sasta)\b/.test(s)) {
    return { sortBy: 'price_asc', single: true, superlative: 'cheapest' };
  }
  if (/\b(most\s+expensive|priciest|highest\s+price|costliest|sabse\s+mehenga)\b/.test(s)) {
    return { sortBy: 'price_desc', single: true, superlative: 'most expensive' };
  }
  if (/\b(highest\s+rated|best\s+rated|top\s+rated)\b/.test(s)) {
    return { sortBy: 'rating_desc', single: true, superlative: 'highest rated' };
  }
  if (/\b(sort|order)\s+by\s+price\s*(?:desc|high|expensive)|high\s+to\s+low/i.test(s)) {
    return { sortBy: 'price_desc', single: false, superlative: null };
  }
  if (/\b(sort|order)\s+by\s+price|low\s+to\s+high|cheapest\s+first/i.test(s)) {
    return { sortBy: 'price_asc', single: false, superlative: null };
  }
  return { sortBy: null, single: false, superlative: null };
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

function formatPrice(r) {
  if (r.price == null || r.price === '') return '';
  return `${r.currency === 'USD' ? '$' : '₹'}${Number(r.price).toLocaleString('en-IN')}`;
}

function describeRecord(r) {
  if (r.excerpt) {
    return `**${r.heading || 'Documentation'}**\n${r.excerpt}`;
  }
  const name = r.name || r.dish || r.service || r.orderId || r.id || 'Item';
  const bits = [];
  const priceStr = formatPrice(r);
  if (priceStr) bits.push(priceStr);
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
}

function formatEmptyFilterReply(params, intentLabel, lang = 'en') {
  const parts = [];
  if (params.dietary) parts.push(params.dietary);
  if (params.category) parts.push(params.category);
  else if (params.query) {
    const toks = extractProductTypeTokens(params.query);
    if (toks.length) parts.push(toks.join(' '));
  }
  const subject = parts.length ? parts.join(' ') : intentLabel;
  const budgetBits = [];
  if (params.maxPrice != null && params.minPrice != null) budgetBits.push(`between ₹${params.minPrice} and ₹${params.maxPrice}`);
  else if (params.maxPrice != null) budgetBits.push(`under ₹${params.maxPrice}`);
  else if (params.minPrice != null) budgetBits.push(`above ₹${params.minPrice}`);
  if (params.inStockOnly) budgetBits.push('currently in stock');
  const constraint = budgetBits.length ? ` ${budgetBits.join(' ')}` : '';

  if (lang === 'hinglish' || lang === 'hi') {
    return `Abhi **${subject}**${constraint} available nahi mila. Kya aap budget ya filter change karke dekhna chahenge?`;
  }
  return `I couldn't find any **${subject}**${constraint}. Would you like to broaden your budget or explore other available options?`;
}

function formatRecordsReply(result, params, intentLabel, options = {}) {
  const lang = options.lang || 'en';
  const superlative = options.superlative || null;
  const records = result.records || [];

  if (!records.length) {
    return formatEmptyFilterReply(params, intentLabel, lang);
  }

  // Direct superlative answer ("The cheapest vegan dish is **Cardamom Cold Brew** — ₹220.")
  if (superlative && records.length >= 1) {
    const top = records[0];
    const name = top.name || top.dish || 'Item';
    const price = formatPrice(top);
    const qual = [params.dietary, params.category].filter(Boolean).join(' ');
    const label = qual ? `${superlative} ${qual} option` : `${superlative} option`;
    return `The ${label} in **${result.connectorName}** is **${name}**${price ? ` (${price})` : ''}${top.description ? ` — ${top.description}` : ''}.`;
  }

  // Direct single exact product price answer
  if (options.exactPriceAsk && records.length === 1) {
    const top = records[0];
    const name = top.name || top.dish || 'Item';
    const price = formatPrice(top);
    const stock = typeof top.stock === 'number'
      ? (top.stock > 0 ? ` · In stock (${top.stock} left)` : ' · **Out of stock**')
      : '';
    return `**${name}** is **${price || 'price unavailable'}**${stock}${top.description ? ` — ${top.description}` : ''}.`;
  }

  const lines = records.slice(0, 6).map(describeRecord);
  const header = lang === 'hinglish' || lang === 'hi'
    ? `**${result.connectorName}** se mile results:`
    : `Here's what I found from **${result.connectorName}**:`;
  return `${header}\n\n${lines.join('\n')}`;
}

function formatComparisonReply(records) {
  if (!records || records.length < 2) {
    return 'Share at least two product names so I can compare them side by side.';
  }
  const rows = records.slice(0, 3).map(r => {
    const stock = typeof r.stock === 'number' ? (r.stock > 0 ? `${r.stock} in stock` : 'Out of stock') : (r.available === false ? 'Unavailable' : 'Available');
    return `| **${r.name || r.dish}** | ${formatPrice(r) || '—'} | ${r.category || '—'} | ${stock} |`;
  });
  return `Here is a quick comparison:\n\n| Item | Price | Category | Availability |\n| :--- | :--- | :--- | :--- |\n${rows.join('\n')}`;
}

function isFollowUpRefinement(text) {
  const s = String(text || '').trim().toLowerCase();
  return /^(?:what\s+about|how\s+about|and\s+(?:under|below|above|over|only|in|without|excluding|sort)|only\s+|just\s+|in\s+stock\s+only|available\s+only|exclude\s+|excluding\s+|without\s+|sort\s+by|cheapest\s+first|compare\s+(?:them|those|these))/i.test(s);
}

/**
 * Finds exact product/dish names mentioned inside the user's message across connectors.
 */
async function findMentionedProducts(lowerText, connectors, context) {
  const candidates = connectors.filter(c => c.enabled && (c.capability === 'products' || c.capability === 'menu'));
  const found = [];
  for (const conn of candidates) {
    const res = await conn.query({ limit: 20 }, context);
    if (!res.ok) continue;
    for (const rec of res.records || []) {
      const name = String(rec.name || rec.dish || '').toLowerCase();
      if (name.length >= 4 && lowerText.includes(name)) {
        found.push({ rec, conn });
      }
    }
  }
  return found;
}

/**
 * Deterministic connector selection, reasoning & multi-turn state tracking.
 * Returns `{ handled, answer, toolUsed, sources, matched, intent, nextQueryState? }`.
 */
async function routeWithDeterministicAgent(message, connectors = [], context = {}) {
  if (!connectors.length) return null;
  const raw = String(message || '').trim();
  const lower = raw.toLowerCase();
  const lang = detectLanguage(raw);
  const prevState = context.lastQueryState || null;

  const { minPrice, maxPrice } = extractPriceBounds(raw);
  const dietary = extractDietary(raw);
  const category = extractCategory(raw);
  const excludeCategory = extractExcludeCategories(raw);
  const { sortBy, single, superlative } = extractSortAndLimit(raw);
  const orderId = extractOrderId(raw);
  const dateHint = extractDateHint(raw);
  const wantsStock = /\b(in\s+stock|stock|inventory|available|out\s+of\s+stock|stock\s+mein)\b/i.test(lower);
  const wantsInStockOnly = /\b(in\s+stock\s+only|only\s+in\s+stock|only\s+available|available\s+only)\b/i.test(lower);
  const wantsCompare = /\bcompare\b/i.test(lower);
  const asksPrice = /\b(how\s+much|price|cost|kitn[aei]|daam)\b/i.test(lower);
  const wantsOrder = Boolean(orderId) || /\b(my\s+order|mera\s+order|order\s+status|where\s+is\s+my\s+order|track\s+order)\b/i.test(lower);
  const wantsMenu = /\b(menu|dish|dishes|eat|food|vegan|vegetarian|gluten|curry|coffee|chai|starter|starters|main|mains|dessert|kulcha|khana)\b/i.test(lower) || Boolean(dietary);
  const wantsAppointments = /\b(appointment|slot|slots|checkup\s+slot|dentist\s+slot)\b/i.test(lower) || (Boolean(dateHint) && /\b(slot|available|appointment|kal)\b/i.test(lower));
  const wantsDocs = /\b(doc|docs|documentation|guide|manual|webhook|webhooks|api|sdk|rate\s+limit|configure|setup|install|pdf)\b/i.test(lower);
  const wantsProducts = /\b(product|products|jacket|jackets|coat|coats|tee|tees|trouser|trousers|knit|bag|bags|tote|jewelry|shirt|shoes|sneakers|boots|buy|shop|show|find|recommend)\b/i.test(lower) || maxPrice !== null || minPrice !== null || Boolean(sortBy);

  const byCap = cap => connectors.filter(c => c.capability === cap && c.enabled);

  // 1. Authenticated customer-scoped order lookup
  if (wantsOrder) {
    const orderConns = byCap('orders');
    if (orderConns.length) {
      const res = await orderConns[0].query({ orderId, query: '', limit: 5 }, context);
      if (!res.ok && res.error === 'auth_required') {
        return { handled: true, answer: res.message, toolUsed: orderConns[0].id, sources: [], authRequired: true, matched: true, intent: 'orders_auth_required' };
      }
      if (res.ok) {
        return {
          handled: true,
          answer: formatRecordsReply(res, { orderId }, 'orders', { lang }),
          toolUsed: orderConns[0].id, records: res.records, sources: res.sources, matched: true, intent: 'orders'
        };
      }
    }
  }

  // 2. Compare products ("Compare X and Y" or "Compare those")
  if (wantsCompare) {
    const mentioned = await findMentionedProducts(lower, connectors, context);
    if (mentioned.length >= 2) {
      return {
        handled: true,
        answer: formatComparisonReply(mentioned.map(m => m.rec)),
        toolUsed: mentioned[0].conn.id,
        records: mentioned.map(m => m.rec),
        sources: [{ label: mentioned[0].conn.name, type: mentioned[0].conn.type }],
        matched: true,
        intent: 'compare'
      };
    }
    if (prevState && Array.isArray(prevState.lastRecords) && prevState.lastRecords.length >= 2) {
      return {
        handled: true,
        answer: formatComparisonReply(prevState.lastRecords),
        toolUsed: prevState.connectorId,
        records: prevState.lastRecords,
        sources: [],
        matched: true,
        intent: 'compare'
      };
    }
  }

  // 3. Exact product/dish mention lookup (fixes "How much is the Minimal Leather Tote?" -> ₹2,499!)
  if (!wantsOrder && !wantsAppointments && !isFollowUpRefinement(raw)) {
    const mentioned = await findMentionedProducts(lower, connectors, context);
    if (mentioned.length === 1) {
      const { rec, conn } = mentioned[0];
      const fakeRes = { ok: true, connectorName: conn.name, records: [rec] };
      const reply = formatRecordsReply(fakeRes, {}, conn.capability, {
        lang,
        exactPriceAsk: asksPrice || wantsStock || /^how\s+much|^is\s+the/i.test(raw)
      });
      return {
        handled: true,
        answer: reply,
        toolUsed: conn.id,
        records: [rec],
        sources: [{ label: conn.name, type: conn.type }],
        matched: true,
        intent: wantsStock ? 'inventory' : asksPrice ? 'product_price' : 'product',
        nextQueryState: {
          capability: conn.capability,
          connectorId: conn.id,
          category: rec.category || null,
          dietary: rec.dietary || null,
          minPrice: null,
          maxPrice: null,
          inStockOnly: false,
          excludeCategory: [],
          lastRecords: [rec]
        }
      };
    }
  }

  // 4. Multi-turn refinement ("What about under ₹3,000?", "Only mains please", "Exclude drinks")
  if (prevState && isFollowUpRefinement(raw) && !/\b(shipping|deliver|return|refund|hours|close|open|contact|email)\b/i.test(lower)) {
    const targetConn = connectors.find(c => c.id === prevState.connectorId && c.enabled);
    if (targetConn) {
      const residual = category ? '' : extractProductTypeTokens(raw).join(' ');
      const mergedParams = {
        query: residual || '',
        category: category || prevState.category || null,
        excludeCategory: excludeCategory.length ? [...(prevState.excludeCategory || []), ...excludeCategory] : (prevState.excludeCategory || []),
        dietary: dietary || prevState.dietary || null,
        minPrice: minPrice !== null ? minPrice : prevState.minPrice,
        maxPrice: maxPrice !== null ? maxPrice : prevState.maxPrice,
        inStockOnly: wantsInStockOnly ? true : prevState.inStockOnly,
        sortBy: sortBy || prevState.sortBy || null,
        limit: single ? 1 : 6
      };
      const res = await targetConn.query(mergedParams, context);
      if (res.ok) {
        return {
          handled: true,
          answer: formatRecordsReply(res, mergedParams, targetConn.capability === 'menu' ? 'menu items' : 'products', { lang, superlative }),
          toolUsed: targetConn.id,
          records: res.records,
          sources: res.sources,
          matched: true,
          intent: `${targetConn.capability}_followup`,
          nextQueryState: {
            capability: targetConn.capability,
            connectorId: targetConn.id,
            ...mergedParams,
            lastRecords: res.records
          }
        };
      }
    }
  }

  // 5. Restaurant menu / dietary / dish superlatives
  if (wantsMenu) {
    const menuConns = byCap('menu');
    if (menuConns.length) {
      const queryOnly = category ? '' : (extractProductTypeTokens(raw).join(' '));
      const params = {
        query: queryOnly,
        category,
        excludeCategory,
        dietary,
        minPrice,
        maxPrice,
        inStockOnly: !/\bout\s+of\s+stock|sold\s+out|unavailable\b/i.test(lower),
        sortBy,
        limit: single ? 1 : 6
      };
      const res = await menuConns[0].query(params, context);
      if (res.ok) {
        return {
          handled: true,
          answer: formatRecordsReply(res, params, 'menu items', { lang, superlative }),
          toolUsed: menuConns[0].id,
          records: res.records,
          sources: res.sources,
          matched: true,
          intent: 'menu',
          nextQueryState: { capability: 'menu', connectorId: menuConns[0].id, ...params, lastRecords: res.records }
        };
      }
    }
  }

  // 6. Appointment slot availability
  if (wantsAppointments) {
    const apptConns = byCap('appointments');
    if (apptConns.length) {
      const params = { query: '', date: dateHint, inStockOnly: true, limit: 6 };
      const res = await apptConns[0].query(params, context);
      if (res.ok) {
        return {
          handled: true,
          answer: formatRecordsReply(res, params, 'available slots', { lang }),
          toolUsed: apptConns[0].id,
          records: res.records,
          sources: res.sources,
          matched: true,
          intent: 'appointments'
        };
      }
    }
  }

  // 7. Products: budget, category, sorting, cheapest/most expensive, inventory
  if ((wantsProducts || wantsStock) && !/\b(shipping|deliver|delivery|return|refund|hours|close|open|contact|email|international|discount|coupon)\b/i.test(lower)) {
    const prodConns = byCap('products');
    if (prodConns.length) {
      const residualQuery = category ? '' : extractProductTypeTokens(raw).join(' ');
      const params = {
        query: single || (maxPrice !== null || minPrice !== null) && !category ? residualQuery : residualQuery,
        category,
        excludeCategory,
        minPrice,
        maxPrice,
        inStockOnly: wantsInStockOnly,
        sortBy,
        limit: single ? 1 : 6
      };
      const res = await prodConns[0].query(params, context);
      if (res.ok) {
        return {
          handled: true,
          answer: formatRecordsReply(res, params, 'products', { lang, superlative }),
          toolUsed: prodConns[0].id,
          records: res.records,
          sources: res.sources,
          matched: true,
          intent: wantsStock ? 'inventory' : 'products',
          nextQueryState: { capability: 'products', connectorId: prodConns[0].id, ...params, lastRecords: res.records }
        };
      }
    }
  }

  // 8. Docs / PDF / Website RAG search
  if (wantsDocs) {
    const docConns = [...byCap('docs'), ...byCap('website')];
    for (const c of docConns) {
      const res = await c.query({ query: raw, limit: 2 }, context);
      if (res.ok && res.records.length > 0) {
        return {
          handled: true,
          answer: formatRecordsReply(res, { query: raw }, 'documentation', { lang }),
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
          category: { type: 'STRING', description: 'Optional category to include.' },
          excludeCategory: { type: 'STRING', description: 'Optional category to exclude.' },
          dietary: { type: 'STRING', description: 'Optional dietary filter (vegan, veg, gluten-free).' },
          sortBy: { type: 'STRING', description: 'Optional sort: price_asc, price_desc, or rating_desc.' },
          date: { type: 'STRING', description: 'Optional date or day filter (e.g. tomorrow, 2027-01-05).' },
          orderId: { type: 'STRING', description: 'Optional order ID (authenticated order connectors only).' },
          inStockOnly: { type: 'BOOLEAN', description: 'If true, only return available/in-stock items.' },
          limit: { type: 'NUMBER', description: 'Max records to return (1-10).' }
        }
      }
    });
  }
  return declarations;
}

/**
 * Gemini multi-step tool calling with optional live token streaming (`onChunk`)
 * and progress callbacks (`onStatus`) so connector calls feel immediate!
 */
async function runGeminiAgentWithTools({ aiClient, model, contents, systemInstruction, connectors, context, onStatus, onChunk }) {
  const declarations = buildGeminiToolDeclarations(connectors);
  if (!declarations.length) {
    if (typeof onChunk === 'function') {
      const stream = await aiClient.models.generateContentStream({
        model, contents, config: { systemInstruction, temperature: 0.4, maxOutputTokens: 1024 }
      });
      let text = '';
      for await (const ch of stream) {
        if (ch?.text) { text += ch.text; onChunk(ch.text); }
      }
      return { text: text.trim(), toolsCalled: [], sources: [] };
    }
    const res = await aiClient.models.generateContent({
      model, contents, config: { systemInstruction, temperature: 0.4, maxOutputTokens: 1024 }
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
      const text = (res?.text || '').trim();
      if (text && typeof onChunk === 'function') onChunk(text);
      return { text, toolsCalled, sources: collectedSources };
    }

    const modelParts = res?.candidates?.[0]?.content?.parts || [];
    if (modelParts.length) workingContents.push({ role: 'model', parts: modelParts });

    const responseParts = [];
    for (const call of calls.slice(0, 4)) {
      const conn = nameToConn.get(call.name);
      if (!conn) continue;
      if (typeof onStatus === 'function') onStatus(`Checking ${conn.name}…`);
      toolsCalled.push(conn.id);
      let output;
      try {
        output = await conn.query(call.args || {}, context);
        if (output?.sources) collectedSources.push(...output.sources);
      } catch {
        output = { ok: false, error: 'connector_unavailable' };
      }
      responseParts.push({ functionResponse: { name: call.name, response: output } });
    }
    workingContents.push({ role: 'user', parts: responseParts });
  }

  // Final answer round — stream tokens live if caller supplied onChunk!
  if (typeof onChunk === 'function') {
    const stream = await aiClient.models.generateContentStream({
      model, contents: workingContents, config: { systemInstruction, temperature: 0.4, maxOutputTokens: 1024 }
    });
    let text = '';
    for await (const ch of stream) {
      if (ch?.text) { text += ch.text; onChunk(ch.text); }
    }
    return { text: text.trim(), toolsCalled, sources: collectedSources };
  }

  const finalRes = await aiClient.models.generateContent({
    model, contents: workingContents, config: { systemInstruction, temperature: 0.4, maxOutputTokens: 1024 }
  });
  return { text: (finalRes?.text || '').trim(), toolsCalled, sources: collectedSources };
}

module.exports = {
  extractPriceBounds,
  extractDietary,
  extractCategory,
  extractExcludeCategories,
  extractSortAndLimit,
  extractOrderId,
  extractDateHint,
  isFollowUpRefinement,
  formatRecordsReply,
  formatComparisonReply,
  routeWithDeterministicAgent,
  buildGeminiToolDeclarations,
  runGeminiAgentWithTools
};
