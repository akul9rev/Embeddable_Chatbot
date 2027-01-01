'use strict';

/**
 * Universal AI Agent Tool Router (v3.2).
 *
 * Uses shared `backend/intelligence/` modules so offline intelligence and cloud
 * AI providers share the exact same query planning, hard-constraint filtering,
 * multi-turn state tracking, disambiguation, and natural response composition.
 */

const { extractPriceBounds, extractDietary, extractCategory, extractExcludeCategories, extractSortAndLimit, extractOrderId, extractDateHint } = require('../intelligence/entity-extractor');
const { isFollowUpRefinement } = require('../intelligence/intent-classifier');
const { buildQueryPlan, toConnectorParams } = require('../intelligence/query-planner');
const { resolveReferencedProduct } = require('../intelligence/conversation-state');
const { filterRecords, matchesPriceBounds } = require('../connectors/json-connector');
const { resolveAuthoritativeSources } = require('../understanding/source-priority');
const { queryRelationalCatalog } = require('../understanding/relationship-resolver');
const {
  composeRecordsReply,
  composeCountReply,
  composeAttributeCheckReply,
  composeComparisonReply,
  composeClarificationReply
} = require('../intelligence/response-composer');

/**
 * Selects authoritative connector(s) for a capability ordered by explicit
 * priority DESC and newest updatedAt DESC (replaces brittle `conns[0]`).
 */
function pickByPriority(connectors, topic, fallbackCap) {
  const ranked = resolveAuthoritativeSources(topic, connectors).sources;
  const filtered = fallbackCap ? ranked.filter(c => c.capability === fallbackCap) : ranked;
  return filtered.sort((a, b) => {
    const pDiff = (Number(b.priority) || 0) - (Number(a.priority) || 0);
    if (pDiff !== 0) return pDiff;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
}

function escapeRegex(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasStrictEntityBoundary(textLow, entityNameLow) {
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(entityNameLow)}(?:$|[^a-z0-9])`, 'i');
  return re.test(textLow);
}

// Lightweight entity index cache keyed by connector (id + version + updatedAt)
const _entityIndexCache = new Map();

function getIndexedRecords(conn, records = []) {
  const cacheKey = `${conn.id}::${conn.version || 1}::${conn.updatedAt || ''}`;
  const cached = _entityIndexCache.get(cacheKey);
  if (cached && cached.count === records.length) return cached;

  const bySku = new Map();
  const byName = [];
  for (const rec of records) {
    const sku = String(rec.sku || '').trim().toUpperCase();
    if (sku) bySku.set(sku, rec);
    const name = String(rec.name || rec.dish || '').trim();
    if (name.length >= 3) {
      byName.push({ rec, name, nameLow: name.toLowerCase(), len: name.length });
    }
  }
  byName.sort((a, b) => b.len - a.len);
  const entry = { count: records.length, bySku, byName };
  if (_entityIndexCache.size > 64) _entityIndexCache.clear();
  _entityIndexCache.set(cacheKey, entry);
  return entry;
}

/**
 * Authoritative multi-source pipeline (matches P0-3 architecture):
 *   1. Fetch UNFILTERED records from enabled complementary local sources (priority DESC, updatedAt DESC).
 *   2. Deduplicate by `(sku || normalized name)` FIRST — authoritative record WINS unconditionally!
 *      (So an updated L-001 at ₹899/stock:0 completely replaces an older L-001 at ₹499/stock:3!)
 *   3. THEN apply customer filters (`filterRecords`) on the single authoritative catalog.
 *   4. THEN sort & limit!
 *
 * Remote connectors (postgres/rest-api) run parameterized queries directly with `params`.
 */
async function queryMergedConnectors(conns = [], params = {}, context = {}) {
  const ordered = conns.slice().sort((a, b) =>
    ((Number(b.priority) || 0) - (Number(a.priority) || 0)) ||
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  );

  const localConns = ordered.filter(c => c.type === 'json' || c.type === 'csv');
  const remoteConns = ordered.filter(c => c.type !== 'json' && c.type !== 'csv');

  const authoritative = [];
  const seenKeys = new Set();
  const sources = [];
  const usedIds = [];
  let anyOk = false;

  // Step 1 & 2: Resolve authoritative local records BEFORE filtering!
  for (const conn of localConns) {
    let rawRows;
    try {
      rawRows = typeof conn.loadRecords === 'function' ? conn.loadRecords() : [];
    } catch {
      continue;
    }
    anyOk = true;
    usedIds.push(conn.id);
    sources.push({ label: conn.name, type: conn.type });
    for (const rec of rawRows) {
      const key = String(rec.sku || rec.orderId || rec.name || rec.dish || rec.id || '').trim().toLowerCase();
      if (key && seenKeys.has(key)) continue; // Higher-priority/newer authoritative source WINS!
      if (key) seenKeys.add(key);
      authoritative.push({ ...rec, _ecConn: conn });
    }
  }

  // Step 3: Apply ALL customer filters on the resolved authoritative catalog!
  let merged = [];
  let totalMatched = 0;
  if (authoritative.length > 0) {
    const pseudoConnector = {
      requiresCustomerAuth: false,
      allowedFields: []
    };
    const filtered = filterRecords(
      authoritative,
      { ...params, unbounded: true },
      pseudoConnector,
      context
    );
    merged = filtered.records.map(r => {
      const { _ecConn, ...clean } = r;
      return clean;
    });
    totalMatched = filtered.totalMatched;
  }

  // Merge remote connectors (parameterized SQL / REST) respecting same authoritative key precedence
  let remoteTotal = 0;
  for (const conn of remoteConns) {
    const res = await conn.query(params, context);
    if (!res.ok) continue;
    anyOk = true;
    usedIds.push(conn.id);
    if (Array.isArray(res.sources)) sources.push(...res.sources);
    for (const rec of res.records || []) {
      const key = String(rec.sku || rec.orderId || rec.name || rec.dish || rec.id || '').trim().toLowerCase();
      if (key && seenKeys.has(key)) continue;
      if (key) seenKeys.add(key);
      merged.push(rec);
    }
    remoteTotal += Number(res.totalMatched) || (res.records || []).length;
  }

  if (!anyOk) return { ok: false, records: [], totalMatched: 0, sources: [], usedIds: [] };

  // Step 4: Global sort & limit AFTER merging!
  if (params.sortBy === 'price_asc') {
    merged.sort((a, b) => (Number(a.price ?? Infinity)) - (Number(b.price ?? Infinity)));
  } else if (params.sortBy === 'price_desc') {
    merged.sort((a, b) => (Number(b.price ?? -Infinity)) - (Number(a.price ?? -Infinity)));
  } else if (params.sortBy === 'rating_desc') {
    merged.sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0));
  } else if (params.sortBy === 'battery_desc') {
    merged.sort((a, b) => (Number(b.batteryHours) || 0) - (Number(a.batteryHours) || 0));
  }

  const finalTotal = remoteConns.length > 0 ? Math.max(merged.length, totalMatched + remoteTotal) : merged.length;
  const finalLimit = Math.min(200, Math.max(1, Number(params.limit) || 6));
  const uniqueSources = [];
  const seenSrc = new Set();
  for (const s of sources) {
    const k = `${s.label}:${s.type}`;
    if (!seenSrc.has(k)) { seenSrc.add(k); uniqueSources.push(s); }
  }

  return {
    ok: true,
    records: merged.slice(0, finalLimit),
    totalMatched: finalTotal,
    sources: uniqueSources,
    usedIds,
    primaryId: usedIds[0] || ordered[0]?.id
  };
}

/**
 * Finds exact product/dish names (or SKU) using non-overlapping character spans!
 *   - "How much is Lamp Model 34?" -> ONLY Lamp Model 34 (never Lamp Model 3!)
 *   - "Compare Pocket Torch and Pocket Torch Pro" -> BOTH distinct spans!
 *   - "How much is Pocket Torch Max?" -> REJECTED as nonexistent variant!
 * Uses cached SKU/name index per connector to avoid rescanning unindexed regexes.
 */
const VARIANT_MODIFIER_RE = /^\s+(?:pro|plus|max|ultra|mini|lite|air|se|neo|prime|turbo|xl|202\d|\d+)\b/i;

function findNonOverlappingSpans(textLow, nameLow) {
  const spans = [];
  const re = new RegExp(`(?:^|[^a-z0-9])(${escapeRegex(nameLow)})(?:$|[^a-z0-9])`, 'gi');
  let m;
  while ((m = re.exec(textLow)) !== null) {
    const idx = m.index + m[0].indexOf(m[1]);
    spans.push([idx, idx + m[1].length]);
  }
  return spans;
}

async function findMentionedProducts(plan, connectors, context) {
  const candidates = connectors
    .filter(c => c.enabled && (c.capability === 'products' || c.capability === 'menu'))
    .sort((a, b) => ((Number(b.priority) || 0) - (Number(a.priority) || 0)) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const lowerText = plan.normalized.toLowerCase();
  const occupied = []; // [[start, end], ...]
  const isOccupied = (s, e) => occupied.some(([os, oe]) => s < oe && e > os);
  const found = [];
  const seenKeys = new Set();

  // Gather authoritative records indexed by connector (longest names first globally!)
  const allIndexed = [];
  for (const conn of candidates) {
    let rawRows = [];
    if (conn.type === 'json' || conn.type === 'csv') {
      try { rawRows = typeof conn.loadRecords === 'function' ? conn.loadRecords() : []; } catch { continue; }
    } else {
      const res = await conn.query({ query: plan.sku || plan.query || plan.raw, limit: 20 }, context);
      if (res.ok) rawRows = res.records || [];
    }
    const idx = getIndexedRecords(conn, rawRows);

    // O(1) SKU lookup first!
    if (plan.sku && idx.bySku.has(plan.sku)) {
      const rec = idx.bySku.get(plan.sku);
      const k = String(rec.sku || rec.name || '').toLowerCase();
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        found.push({ rec, conn, matchLen: 1000, start: 0 });
      }
      continue;
    }

    for (const item of idx.byName) {
      const key = String(item.rec.sku || item.nameLow).toLowerCase();
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      allIndexed.push({ ...item, conn });
    }
  }

  // Match longest names first, claiming non-overlapping character spans!
  allIndexed.sort((a, b) => b.len - a.len);
  for (const item of allIndexed) {
    const spans = findNonOverlappingSpans(lowerText, item.nameLow);
    for (const [s, e] of spans) {
      if (isOccupied(s, e)) continue;
      // Reject regular base product when user explicitly asked for a nonexistent variant modifier (e.g. "Pocket Torch Max")!
      const trailing = plan.normalized.slice(e);
      if (!plan.asksCompare && VARIANT_MODIFIER_RE.test(trailing)) {
        continue;
      }
      occupied.push([s, e]);
      found.push({ rec: item.rec, conn: item.conn, matchLen: item.len, start: s });
      break;
    }
  }

  return found.sort((a, b) => a.start - b.start);
}

/**
 * Checks whether a single product/record exists across ALL records even if out of stock.
 */
async function routeWithDeterministicAgent(message, connectors = [], context = {}) {
  if (!connectors.length) return null;
  const prevState = context.conversationState || context.lastQueryState || null;
  const plan = buildQueryPlan(message, prevState);
  const byCap = cap => {
    const topicMap = { products: 'prices', menu: 'prices', orders: 'orders', appointments: 'appointments', docs: 'docs', variants: 'inventory' };
    const authList = pickByPriority(connectors, topicMap[cap] || cap, cap);
    if (authList.length) return authList;
    return connectors
      .filter(c => c.capability === cap && c.enabled)
      .sort((a, b) => ((Number(b.priority) || 0) - (Number(a.priority) || 0)) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  };

  // Handle explicit "start over" filter reset
  if (plan.asksReset) {
    return {
      handled: true,
      answer: 'Cleared your previous filters. What would you like to look for?',
      cards: [],
      toolUsed: 'context',
      records: [],
      sources: [],
      matched: true,
      intent: 'reset',
      nextQueryState: {
        capability: prevState?.capability || null,
        connectorId: prevState?.connectorId || null,
        category: null,
        brand: null,
        minRamGb: null,
        dietary: null,
        minPrice: null,
        maxPrice: null,
        inStockOnly: false,
        excludeCategory: [],
        excludeKeywords: [],
        sortBy: null,
        selectedProduct: null,
        lastRecords: []
      }
    };
  }

  // Ordinal reference ("the cheaper one", "the second one", "the first one")
  if (plan.ordinalRef !== null && prevState?.lastRecords?.length > 0) {
    const recs = prevState.lastRecords;
    const chosen = plan.ordinalRef === 'cheaper'
      ? recs.slice().filter(r => Number.isFinite(Number(r.price))).sort((a, b) => Number(a.price) - Number(b.price))[0]
      : recs[plan.ordinalRef];
    if (chosen) {
      const composed = composeRecordsReply([chosen], { ...plan, superlative: null, capability: prevState.capability || 'products' });
      return {
        handled: true,
        answer: composed.text,
        cards: composed.cards,
        toolUsed: prevState.connectorId || 'context',
        records: [chosen],
        sources: [],
        matched: true,
        intent: plan.asksStock ? 'inventory' : 'product_followup',
        nextQueryState: {
          ...prevState,
          selectedProduct: chosen,
          lastRecords: [chosen]
        }
      };
    }
  }

  // Never hijack pure policy/contact/shipping/hours/handoff questions!
  // EXCEPTION: combined multi-source questions like "How much does the jacket cost, is it available in medium and can I return it?"
  const hasCombinedProductQuestion = Boolean(plan.category || plan.sku || plan.asksPrice || plan.asksStock || (plan.isFollowUp && prevState?.selectedProduct));
  if (['hours', 'location', 'contact', 'handoff', 'greeting', 'gratitude'].includes(plan.intent)) {
    return null;
  }
  if (['shipping', 'returns'].includes(plan.intent) && !hasCombinedProductQuestion) {
    return null;
  }

  // 1. Authenticated customer-scoped order lookup
  if (plan.intent === 'orders') {
    const orderConns = byCap('orders');
    if (orderConns.length) {
      const res = await orderConns[0].query({ orderId: plan.orderId, query: '', limit: 5 }, context);
      if (!res.ok && res.error === 'auth_required') {
        return {
          handled: true,
          answer: res.message,
          cards: [],
          toolUsed: orderConns[0].id,
          sources: [],
          authRequired: true,
          matched: true,
          intent: 'orders_auth_required',
          isSensitive: true
        };
      }
      if (res.ok) {
        const composed = composeRecordsReply(res.records, { ...plan, capability: 'orders' });
        return {
          handled: true,
          answer: composed.text,
          cards: [],
          toolUsed: orderConns[0].id,
          records: res.records,
          sources: res.sources,
          matched: true,
          intent: 'orders',
          isSensitive: true
        };
      }
    }
    return null;
  }

  // 2. Compare products ("Compare X and Y" or "Compare those")
  if (plan.asksCompare) {
    const mentioned = await findMentionedProducts(plan, connectors, context);
    if (mentioned.length >= 2) {
      const recs = mentioned.map(m => m.rec);
      return {
        handled: true,
        answer: composeComparisonReply(recs),
        cards: [],
        toolUsed: mentioned[0].conn.id,
        records: recs,
        sources: [{ label: mentioned[0].conn.name, type: mentioned[0].conn.type }],
        matched: true,
        intent: 'compare',
        nextQueryState: {
          ...prevState,
          capability: mentioned[0].conn.capability,
          connectorId: mentioned[0].conn.id,
          lastRecords: recs,
          selectedProduct: null
        }
      };
    }
    if (prevState && Array.isArray(prevState.lastRecords) && prevState.lastRecords.length >= 2) {
      return {
        handled: true,
        answer: composeComparisonReply(prevState.lastRecords),
        cards: [],
        toolUsed: prevState.connectorId,
        records: prevState.lastRecords,
        sources: [],
        matched: true,
        intent: 'compare'
      };
    }
  }

  // 3. Attribute check or ambiguous reference on active context ("What about this one?", "Do you have it in black?")
  const hasExplicitNewFilter = Boolean(
    /\b(jackets?|coats?|tees?|t-?shirts?|trousers?|knits?|bags?|shoes?|mains?|starters?|drinks?|desserts?|vegan|veg|under|below|above|between)\b|जैकेट|कोट/i.test(plan.raw)
  );
  if ((plan.intent === 'attribute_check' || plan.isAmbiguousRef) && !hasExplicitNewFilter) {
    const mentioned = await findMentionedProducts(plan, connectors, context);
    const resolved = resolveReferencedProduct(prevState, mentioned);
    if (resolved.status === 'ambiguous') {
      return {
        handled: true,
        answer: composeClarificationReply(resolved.candidates, plan.language),
        cards: [],
        toolUsed: 'clarifier',
        records: [],
        sources: [],
        matched: true,
        intent: 'clarification',
        nextQueryState: { ...prevState, pendingClarification: resolved.candidates.map(c => (c.rec || c).name) }
      };
    }
    if (resolved.status === 'single' && resolved.item?.rec) {
      const rec = resolved.item.rec;
      const conn = resolved.item.conn || connectors.find(c => c.id === resolved.item.connectorId);
      const reply = (plan.color || plan.size)
        ? composeAttributeCheckReply(rec, plan)
        : composeRecordsReply([rec], { ...plan, capability: conn?.capability || 'products' }).text;
      return {
        handled: true,
        answer: reply,
        cards: composeRecordsReply([rec], { ...plan, capability: conn?.capability || 'products' }).cards,
        toolUsed: conn?.id || 'context',
        records: [rec],
        sources: conn ? [{ label: conn.name, type: conn.type }] : [],
        matched: true,
        intent: plan.color || plan.size ? 'attribute_check' : 'product_followup',
        nextQueryState: {
          ...prevState,
          connectorId: conn?.id || prevState?.connectorId,
          capability: conn?.capability || prevState?.capability,
          selectedProduct: rec,
          lastRecords: [rec]
        }
      };
    }
  }

  // 4. Exact product/dish mention or SKU lookup (always returns exact price/stock honestly!)
  if (!plan.isFollowUp) {
    const mentioned = await findMentionedProducts(plan, connectors, context);
    if (mentioned.length === 0) {
      const explicitNamedAsk = plan.raw.match(/(?:how\s+much\s+is|price\s+of|cost\s+of|is)\s+(?:the\s+)?([a-z][a-z0-9\s-]{2,40}?\s+(?:model\s+)?(?:\d+[a-z]?|pro|plus|max|ultra|mini|lite|air|se))\s*(?:\?|$|in\s+stock)/i);
      if (explicitNamedAsk && (plan.asksPrice || plan.asksStock)) {
        const missingName = explicitNamedAsk[1].trim();
        return {
          handled: true,
          answer: `I couldn't find **${missingName}** in the catalog. Please double-check the product name or model number.`,
          cards: [],
          toolUsed: 'exact_lookup',
          records: [],
          sources: [],
          matched: true,
          intent: 'product_not_found'
        };
      }
    }
    if (mentioned.length === 1) {
      const { rec, conn } = mentioned[0];
      const text = (plan.color || plan.size)
        ? composeAttributeCheckReply(rec, plan)
        : composeRecordsReply([rec], { ...plan, capability: conn.capability }).text;
      const cards = composeRecordsReply([rec], { ...plan, capability: conn.capability }).cards;
      return {
        handled: true,
        answer: text,
        cards,
        toolUsed: conn.id,
        records: [rec],
        sources: [{ label: conn.name, type: conn.type }],
        matched: true,
        intent: plan.asksStock ? 'inventory' : plan.asksPrice ? 'product_price' : 'product',
        nextQueryState: {
          capability: conn.capability,
          connectorId: conn.id,
          category: rec.category || null,
          dietary: rec.dietary || null,
          minPrice: null,
          maxPrice: null,
          inStockOnly: false,
          excludeCategory: [],
          excludeKeywords: [],
          selectedProduct: rec,
          lastRecords: [rec]
        }
      };
    }
  }

  // 5. Multi-turn refinement ("What about under ₹3,000?", "Only under ₹970", "Which is the cheapest?")
  // Routes across ALL complementary connectors for the active capability (NOT just single connectorId!)
  if (plan.isFollowUp && prevState?.capability) {
    const capConns = byCap(prevState.capability);
    if (capConns.length) {
      const params = toConnectorParams(plan);
      const res = await queryMergedConnectors(capConns, params, context);
      if (res.ok) {
        const composed = plan.asksCount
          ? { text: composeCountReply(res.totalMatched ?? res.records.length, plan), cards: [] }
          : composeRecordsReply(res.records, { ...plan, capability: prevState.capability });
        return {
          handled: true,
          answer: composed.text,
          cards: composed.cards,
          toolUsed: res.primaryId,
          records: res.records,
          totalMatched: res.totalMatched,
          sources: res.sources,
          matched: true,
          intent: `${prevState.capability}_followup`,
          nextQueryState: {
            capability: prevState.capability,
            connectorId: res.primaryId,
            ...params,
            selectedProduct: res.records.length === 1 ? res.records[0] : null,
            lastRecords: res.records
          }
        };
      }
    }
  }

  // 6. Restaurant menu / dietary / dish superlatives / exclusions
  if (plan.intent === 'menu' || plan.capability === 'menu') {
    const menuConns = byCap('menu');
    if (menuConns.length) {
      const params = toConnectorParams(plan);
      const res = await menuConns[0].query(params, context);
      if (res.ok) {
        const composed = plan.asksCount
          ? { text: composeCountReply(res.totalMatched ?? res.records.length, plan), cards: [] }
          : composeRecordsReply(res.records, { ...plan, capability: 'menu' }, { intentLabel: 'menu items' });
        return {
          handled: true,
          answer: composed.text,
          cards: composed.cards,
          toolUsed: menuConns[0].id,
          records: res.records,
          totalMatched: res.totalMatched,
          sources: res.sources,
          matched: true,
          intent: 'menu',
          nextQueryState: {
            capability: 'menu',
            connectorId: menuConns[0].id,
            ...params,
            selectedProduct: res.records.length === 1 ? res.records[0] : null,
            lastRecords: res.records
          }
        };
      }
    }
  }

  // 7. Appointment slot availability
  if (plan.intent === 'appointments') {
    const apptConns = byCap('appointments');
    if (apptConns.length) {
      const params = { query: '', date: plan.date || undefined, inStockOnly: true, limit: 6 };
      const res = await apptConns[0].query(params, context);
      if (res.ok) {
        const composed = composeRecordsReply(res.records, { ...plan, capability: 'appointments' }, { intentLabel: 'available appointment slots', includeCards: false });
        return {
          handled: true,
          answer: composed.text,
          cards: [],
          toolUsed: apptConns[0].id,
          records: res.records,
          sources: res.sources,
          matched: true,
          intent: 'appointments'
        };
      }
    }
  }

  // 7b. Courses / Education catalog
  if (plan.capability === 'courses' && byCap('courses').length) {
    const params = toConnectorParams(plan);
    const res = await byCap('courses')[0].query(params, context);
    if (res.ok) {
      const composed = composeRecordsReply(res.records, { ...plan, capability: 'courses' }, { intentLabel: 'courses' });
      return {
        handled: true,
        answer: composed.text,
        cards: composed.cards,
        toolUsed: byCap('courses')[0].id,
        records: res.records,
        sources: res.sources,
        matched: true,
        intent: 'courses',
        nextQueryState: { capability: 'courses', connectorId: byCap('courses')[0].id, ...params, lastRecords: res.records }
      };
    }
  }

  // 8. Relational Variant Connectors (strict variant-level atomicity via relationship-resolver!)
  const variantConns = byCap('variants');
  if (variantConns.length && (plan.color || plan.size || plan.brand) && ['product_search', 'inventory', 'attribute_check'].includes(plan.intent)) {
    const vc = variantConns[0];
    const dataset = vc.settings?.dataset || (typeof vc.loadRecords === 'function' ? vc.settings?.records : null);
    if (dataset && Array.isArray(dataset.products) && Array.isArray(dataset.variants)) {
      const matched = queryRelationalCatalog(dataset, {
        category: plan.category,
        brand: plan.brand,
        color: plan.color,
        size: plan.size,
        minPrice: plan.minPrice,
        maxPrice: plan.maxPrice,
        minPriceInclusive: plan.minPriceInclusive,
        maxPriceInclusive: plan.maxPriceInclusive,
        inStockOnly: plan.inStockOnly
      });
      const composed = composeRecordsReply(matched, { ...plan, capability: 'products' }, { intentLabel: 'matching variants' });
      return {
        handled: true,
        answer: composed.text,
        cards: composed.cards,
        toolUsed: vc.id,
        records: matched,
        sources: [{ label: vc.name, type: vc.type }],
        matched: true,
        intent: 'products_relational'
      };
    }
  }

  // 9. Products: merge across ALL complementary enabled product connectors!
  if (['product_search', 'product_price', 'inventory', 'count'].includes(plan.intent) || (plan.asksStock && byCap('products').length)) {
    const prodConns = byCap('products');
    if (prodConns.length) {
      const params = toConnectorParams({ ...plan, limit: plan.asksCount ? 200 : plan.limit });
      const res = await queryMergedConnectors(prodConns, params, context);
      if (res.ok) {
        // Avoid swallowing general KB/FAQ questions (like "FW26 New Arrivals") as empty product searches
        const hasStructuredFilter = Boolean(plan.category || plan.maxPrice !== null || plan.minPrice !== null || plan.sortBy || plan.sku || plan.color || plan.size || plan.inStockOnly || plan.asksCount || plan.asksStock);
        if (!res.records.length && !hasStructuredFilter && !/\b(shoes?|sneakers?|boots?|laptops?|phones?|jackets?|coats?|lamps?|chairs?|model\s+\d+)\b/i.test(plan.raw)) {
          return null;
        }
        const composed = plan.asksCount
          ? { text: composeCountReply(res.totalMatched ?? res.records.length, plan), cards: [] }
          : composeRecordsReply(res.records, { ...plan, capability: 'products' }, { intentLabel: 'products' });
        return {
          handled: true,
          answer: composed.text,
          cards: composed.cards,
          toolUsed: res.primaryId,
          records: res.records,
          totalMatched: res.totalMatched,
          sources: res.sources,
          matched: true,
          intent: plan.asksCount ? 'count' : plan.asksStock ? 'inventory' : 'products',
          nextQueryState: {
            capability: 'products',
            connectorId: res.primaryId,
            ...params,
            selectedProduct: res.records.length === 1 ? res.records[0] : null,
            lastRecords: res.records
          }
        };
      }
    }
  }

  // 9. Docs / PDF / Website RAG search
  if (plan.intent === 'docs_rag') {
    const docConns = [...byCap('docs'), ...byCap('website')];
    for (const c of docConns) {
      const res = await c.query({ query: plan.raw, limit: 2 }, context);
      if (res.ok && res.records.length > 0) {
        const composed = composeRecordsReply(res.records, { ...plan, capability: 'docs' }, { includeCards: false });
        return {
          handled: true,
          answer: composed.text,
          cards: [],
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
          color: { type: 'STRING', description: 'Optional colour filter.' },
          size: { type: 'STRING', description: 'Optional size filter.' },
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

module.exports = {
  extractPriceBounds,
  extractDietary,
  extractCategory,
  extractExcludeCategories,
  extractSortAndLimit,
  extractOrderId,
  extractDateHint,
  isFollowUpRefinement,
  formatRecordsReply: (result, params, intentLabel, opts) => composeRecordsReply(result?.records || [], { ...params, superlative: opts?.superlative, language: opts?.lang }, { intentLabel }).text,
  formatComparisonReply: composeComparisonReply,
  routeWithDeterministicAgent,
  buildGeminiToolDeclarations
};
