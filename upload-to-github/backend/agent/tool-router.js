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

function getRecordIdentityKeys(rec) {
  if (!rec || typeof rec !== 'object') return [];
  const keys = [];
  const sku = String(rec.sku || '').trim().toLowerCase();
  if (sku) keys.push(`sku:${sku}`);
  const orderId = String(rec.orderId || '').trim().toLowerCase();
  if (orderId) keys.push(`order:${orderId}`);
  const name = String(rec.name || rec.dish || '').trim().toLowerCase();
  if (name) keys.push(`name:${name}`);
  if (!keys.length && rec.id !== undefined && rec.id !== null && String(rec.id).trim() !== '') {
    keys.push(`id:${String(rec.id).trim().toLowerCase()}`);
  }
  return keys;
}

function hasAnyIdentityKey(rec, seenKeys) {
  return getRecordIdentityKeys(rec).some(k => seenKeys.has(k));
}

function markIdentityKeys(rec, seenKeys) {
  for (const k of getRecordIdentityKeys(rec)) seenKeys.add(k);
}

function hasStrictSkuBoundary(textLow, skuLow) {
  const re = new RegExp(`(?:^|[^a-z0-9_])(${escapeRegex(skuLow)})(?:$|[^a-z0-9_])`, 'gi');
  let m;
  while ((m = re.exec(textLow)) !== null) {
    const start = m.index + m[0].indexOf(m[1]);
    // Avoid confusing bare numeric prices ("under 1234", "₹1234") with numeric SKUs
    if (/^\d+$/.test(skuLow)) {
      if (skuLow.length < 4) continue;
      const before = textLow.slice(Math.max(0, start - 12), start);
      if (/(?:₹|\$|€|£|rs\.?|inr|usd|eur|gbp|under|below|above|over|max|min|budget)\s*$/i.test(before)) {
        continue;
      }
    }
    return { start, end: start + m[1].length };
  }
  return null;
}

/**
 * Always builds fresh lookup views directly from live records — never caches
 * dynamic record values (prices/stock) across requests by connector metadata.
 */
function buildFreshRecordIndex(records = []) {
  const bySku = new Map();
  const byName = [];
  for (const rec of records) {
    const sku = String(rec.sku || '').trim();
    if (sku.length >= 2) bySku.set(sku.toUpperCase(), { rec, sku, skuLow: sku.toLowerCase() });
    const name = String(rec.name || rec.dish || '').trim();
    if (name.length >= 3) {
      byName.push({ rec, name, nameLow: name.toLowerCase(), len: name.length });
    }
  }
  byName.sort((a, b) => b.len - a.len);
  return { bySku, byName };
}

/**
 * Unified authoritative multi-source pipeline (strict priority DESC, updatedAt DESC):
 *   1. Iterate ALL enabled connectors in priority order (NO local-before-remote split!).
 *   2. Higher-priority remote OR local sources claim product identities FIRST by
 *      stable SKU / orderId / name keys — lower-priority duplicates are dropped.
 *   3. When a higher-priority remote source runs before lower-priority local sources
 *      under price/stock filters, probe its unfiltered keys so stale lower-priority
 *      rows cannot reappear after the authoritative record fails a filter.
 *   4. Apply customer filters to local candidates, merge globally, deduplicate counts,
 *      sort, and slice. Unavailable remote connectors are surfaced explicitly.
 */
async function queryMergedConnectors(conns = [], params = {}, context = {}) {
  const ordered = conns.slice().sort((a, b) =>
    ((Number(b.priority) || 0) - (Number(a.priority) || 0)) ||
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  );

  const hasRestrictiveFilter = Boolean(
    params.maxPrice != null || params.minPrice != null || params.inStockOnly ||
    params.dietary || params.color || params.size || params.brand
  );

  const seenKeys = new Set();
  const shadowedLocalKeys = new Set();
  const localCandidates = [];
  const remoteMatched = [];
  const sources = [];
  const usedIds = [];
  const unavailableSources = [];
  let remoteOverflow = 0;
  let anyOk = false;

  for (let i = 0; i < ordered.length; i++) {
    const conn = ordered[i];
    const isLocal = conn.type === 'json' || conn.type === 'csv';
    const hasLowerLocalAfter = ordered.slice(i + 1).some(c => c.type === 'json' || c.type === 'csv');

    if (isLocal) {
      let rawRows;
      try {
        rawRows = typeof conn.loadRecords === 'function' ? conn.loadRecords() : [];
      } catch (err) {
        unavailableSources.push({ label: conn.name, type: conn.type, error: err?.message || 'load_failed' });
        continue;
      }
      anyOk = true;
      usedIds.push(conn.id);
      sources.push({ label: conn.name, type: conn.type });
      for (const rec of rawRows) {
        if (hasAnyIdentityKey(rec, seenKeys) || hasAnyIdentityKey(rec, shadowedLocalKeys)) continue;
        markIdentityKeys(rec, seenKeys);
        localCandidates.push({ ...rec, _ecConn: conn });
      }
      continue;
    }

    // Remote connector (REST API / PostgreSQL / custom live connector)
    const remoteLimit = Math.min(200, Math.max(20, Number(params.limit) || 20));
    let res;
    try {
      res = await conn.query({ ...params, limit: remoteLimit }, context);
    } catch (err) {
      unavailableSources.push({ label: conn.name, type: conn.type, error: err?.message || 'query_failed' });
      continue;
    }
    if (!res || !res.ok) {
      unavailableSources.push({ label: conn.name, type: conn.type, error: res?.error || 'unavailable' });
      continue;
    }

    anyOk = true;
    usedIds.push(conn.id);
    if (Array.isArray(res.sources) && res.sources.length) sources.push(...res.sources);
    else sources.push({ label: conn.name, type: conn.type });

    const rows = Array.isArray(res.records) ? res.records : [];
    for (const rec of rows) {
      if (hasAnyIdentityKey(rec, seenKeys)) continue;
      markIdentityKeys(rec, seenKeys);
      remoteMatched.push(rec);
    }
    const reportedTotal = Number(res.totalMatched);
    if (Number.isFinite(reportedTotal) && reportedTotal > rows.length) {
      remoteOverflow += (reportedTotal - rows.length);
    }

    // If a lower-priority local connector exists and this query had price/stock filters,
    // claim unfiltered identities from this authoritative remote connector so stale local
    // records (e.g. old ₹499 CSV vs live ₹899 REST API) cannot sneak back in.
    if (hasLowerLocalAfter && hasRestrictiveFilter) {
      try {
        const probe = typeof conn.loadRecords === 'function'
          ? { ok: true, records: conn.loadRecords() }
          : await conn.query({ query: params.query || '', category: params.category || undefined, limit: 200 }, context);
        if (probe && probe.ok && Array.isArray(probe.records)) {
          for (const rec of probe.records) {
            markIdentityKeys(rec, shadowedLocalKeys);
          }
        }
      } catch {
        // Probe is best-effort; main query result is already recorded.
      }
    }
  }

  let merged = [...remoteMatched];
  if (localCandidates.length > 0) {
    const pseudoConnector = { requiresCustomerAuth: false, allowedFields: [] };
    const filtered = filterRecords(
      localCandidates,
      { ...params, unbounded: true },
      pseudoConnector,
      context
    );
    for (const r of filtered.records) {
      const { _ecConn, ...clean } = r;
      merged.push(clean);
    }
  }

  if (!anyOk) {
    return {
      ok: false,
      records: [],
      totalMatched: 0,
      sources: [],
      usedIds: [],
      unavailableSources
    };
  }

  // Global sort & limit AFTER authoritative merge!
  if (params.sortBy === 'price_asc') {
    merged.sort((a, b) => (Number(a.price ?? Infinity)) - (Number(b.price ?? Infinity)));
  } else if (params.sortBy === 'price_desc') {
    merged.sort((a, b) => (Number(b.price ?? -Infinity)) - (Number(a.price ?? -Infinity)));
  } else if (params.sortBy === 'rating_desc') {
    merged.sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0));
  } else if (params.sortBy === 'battery_desc') {
    merged.sort((a, b) => (Number(b.batteryHours) || 0) - (Number(a.batteryHours) || 0));
  }

  const finalTotal = merged.length + remoteOverflow;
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
    primaryId: usedIds[0] || ordered[0]?.id,
    unavailableSources
  };
}

/**
 * Finds exact product/dish names OR catalog-defined SKUs using non-overlapping spans!
 *   - "How much is Lamp Model 34?" -> ONLY Lamp Model 34 (never Lamp Model 3!)
 *   - "Compare Pocket Torch and Pocket Torch Pro" -> BOTH distinct spans!
 *   - "How much is Orbit Lamp Deluxe?" -> REJECTED as nonexistent variant!
 *   - "Compare Orbit Lamp and Orbit Lamp Max" -> ONLY Orbit Lamp (Max rejected!)
 *   - Catalog SKU lookup supports arbitrary formats: A-101, 123456, lamp_black_01, PROD12345.
 */
const VARIANT_MODIFIER_RE = /^\s+(?:pro|plus|max|ultra|mini|lite|air|se|neo|prime|turbo|xl|deluxe|premium|classic|edition|standard|basic|elite|super|signature|series|v\d+|202\d|\d+)\b/i;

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

function isSafeCatalogSku(skuRaw) {
  const s = String(skuRaw || '').trim();
  if (s.length < 2) return false;
  // Require a digit, separator (- or _), or length >= 4 so 2-3 letter English words
  // (e.g. "IN", "IS", "OR", "ON", "NO") can never hijack normal visitor questions.
  if (/\d/.test(s) || /[-_]/.test(s)) return true;
  if (s.length < 4) return false;
  return !/^(?:from|with|that|this|have|your|what|when|will|been|very|some|them|then|than|into|only|also|just|over|such|more|most|like|does|good|show|find|give|tell|cost|much|many|left|size|open|free|sale|sold|item|back|both|each|none|null|true)$/i.test(s);
}

function extractLookupPhrase(plan) {
  if (plan.sku) return plan.sku;
  if (plan.query) return plan.query;
  const cleaned = String(plan.normalized || plan.raw || '')
    .replace(/^(?:how\s+much\s+is|what(?:'s|\s+is)\s+the\s+price\s+of|price\s+of|cost\s+of|is|are|tell\s+me\s+about|do\s+you\s+have|show\s+me|find|check)\s+(?:the\s+|a\s+|an\s+)?/i, '')
    .replace(/\s+(?:in\s+stock|available|price|cost|please|right\s+now)\s*[?.!]*$/i, '')
    .replace(/[?.!]+$/g, '')
    .trim();
  return cleaned || plan.raw;
}

function extractMissingComparisonTarget(rawMessage, matchedNames = []) {
  const m = String(rawMessage || '').match(/(?:compare\s+)?(.+?)\s+(?:and|vs\.?|versus|with|to)\s+([^?.!]+)/i);
  if (!m || (!/compare/i.test(rawMessage) && !/\b(?:vs\.?|versus)\b/i.test(rawMessage))) return null;
  const left = m[1].trim().replace(/^compare\s+/i, '').replace(/^the\s+/i, '');
  const right = m[2].trim().replace(/^the\s+/i, '');
  const matchedLow = matchedNames.map(n => String(n || '').toLowerCase());
  for (const part of [left, right]) {
    const pLow = part.toLowerCase();
    if (/^(?:those|these|them|both|all)$/i.test(pLow)) continue;
    if (!matchedLow.some(mn => mn === pLow)) return part;
  }
  return null;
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
  const lookupPhrase = extractLookupPhrase(plan);

  // Gather fresh records ordered by connector priority (NO stale price/stock cache!)
  const allIndexed = [];
  const skuMatches = [];
  for (const conn of candidates) {
    let rawRows = [];
    if (conn.type === 'json' || conn.type === 'csv') {
      try { rawRows = typeof conn.loadRecords === 'function' ? conn.loadRecords() : []; } catch { continue; }
    } else {
      try {
        const res = await conn.query({ query: lookupPhrase, limit: 20 }, context);
        if (res && res.ok) rawRows = res.records || [];
      } catch {
        continue;
      }
    }
    const idx = buildFreshRecordIndex(rawRows);

    // 1. O(1) extracted SKU lookup (do NOT skip remaining records so "Compare SKU and Name" works!)
    if (plan.sku && idx.bySku.has(plan.sku)) {
      const entry = idx.bySku.get(plan.sku);
      if (!hasAnyIdentityKey(entry.rec, seenKeys)) {
        const hit = hasStrictSkuBoundary(lowerText, entry.skuLow);
        markIdentityKeys(entry.rec, seenKeys);
        if (hit) occupied.push([hit.start, hit.end]);
        skuMatches.push({ rec: entry.rec, conn, matchLen: 1000 + entry.skuLow.length, start: hit ? hit.start : 0 });
      }
    }

    // 2. Catalog-driven SKU scan — matches A-101, 123456, lamp_black_01, PROD12345, etc.
    for (const entry of idx.bySku.values()) {
      if (!isSafeCatalogSku(entry.sku)) continue;
      const hit = hasStrictSkuBoundary(lowerText, entry.skuLow);
      if (!hit || isOccupied(hit.start, hit.end)) continue;
      if (hasAnyIdentityKey(entry.rec, seenKeys)) continue;
      markIdentityKeys(entry.rec, seenKeys);
      occupied.push([hit.start, hit.end]);
      skuMatches.push({ rec: entry.rec, conn, matchLen: 1000 + entry.skuLow.length, start: hit.start });
    }

    for (const item of idx.byName) {
      if (hasAnyIdentityKey(item.rec, seenKeys)) continue;
      markIdentityKeys(item.rec, seenKeys);
      allIndexed.push({ ...item, conn });
    }
  }

  // Merge SKU matches with non-overlapping name matches (supports "Compare A-101 and Orbit Lamp"!)
  found.push(...skuMatches);

  // Match longest names first, claiming non-overlapping character spans!
  allIndexed.sort((a, b) => b.len - a.len);
  for (const item of allIndexed) {
    const spans = findNonOverlappingSpans(lowerText, item.nameLow);
    for (const [s, e] of spans) {
      if (isOccupied(s, e)) continue;
      const trailing = plan.normalized.slice(e);
      if (VARIANT_MODIFIER_RE.test(trailing)) {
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
      const uniqueSources = [];
      const seenSrc = new Set();
      for (const m of mentioned) {
        const k = `${m.conn.name}:${m.conn.type}`;
        if (!seenSrc.has(k)) {
          seenSrc.add(k);
          uniqueSources.push({ label: m.conn.name, type: m.conn.type });
        }
      }
      return {
        handled: true,
        answer: composeComparisonReply(recs),
        cards: [],
        toolUsed: mentioned[0].conn.id,
        records: recs,
        sources: uniqueSources,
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
    const missingTarget = extractMissingComparisonTarget(plan.raw, mentioned.map(m => m.rec.name || m.rec.dish));
    if (missingTarget) {
      const foundLabel = mentioned.length === 1 ? ` to compare with **${mentioned[0].rec.name || mentioned[0].rec.dish}**` : '';
      return {
        handled: true,
        answer: `I couldn't find **${missingTarget}** in the catalog${foundLabel}. Please double-check the product name or model number.`,
        cards: [],
        toolUsed: 'compare_missing',
        records: [],
        sources: mentioned.length === 1 ? [{ label: mentioned[0].conn.name, type: mentioned[0].conn.type }] : [],
        matched: true,
        intent: 'product_not_found'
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
      const explicitNamedAsk = plan.raw.match(/(?:how\s+much\s+is|price\s+of|cost\s+of|is)\s+(?:the\s+)?([a-z][a-z0-9\s-]{2,40}?\s+(?:model\s+)?(?:\d+[a-z]?|pro|plus|max|ultra|mini|lite|air|se|deluxe|premium|classic|edition|standard|basic|elite|super|signature|series|v\d+))\s*(?:\?|$|in\s+stock)/i);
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

  // 6. Restaurant menu / dietary / dish superlatives / exclusions (merged by priority!)
  if (plan.intent === 'menu' || plan.capability === 'menu') {
    const menuConns = byCap('menu');
    if (menuConns.length) {
      const params = toConnectorParams({ ...plan, limit: plan.asksCount ? 200 : plan.limit });
      const res = await queryMergedConnectors(menuConns, params, context);
      if (res.ok) {
        const composed = plan.asksCount
          ? { text: composeCountReply(res.totalMatched ?? res.records.length, plan), cards: [] }
          : composeRecordsReply(res.records, { ...plan, capability: 'menu' }, { intentLabel: 'menu items' });
        return {
          handled: true,
          answer: composed.text,
          cards: composed.cards,
          toolUsed: res.primaryId,
          records: res.records,
          totalMatched: res.totalMatched,
          sources: res.sources,
          matched: true,
          intent: 'menu',
          nextQueryState: {
            capability: 'menu',
            connectorId: res.primaryId,
            ...params,
            selectedProduct: res.records.length === 1 ? res.records[0] : null,
            lastRecords: res.records
          }
        };
      }
    }
  }

  // 7. Appointment slot availability (merged by priority!)
  if (plan.intent === 'appointments') {
    const apptConns = byCap('appointments');
    if (apptConns.length) {
      const params = { query: '', date: plan.date || undefined, inStockOnly: true, limit: 6 };
      const res = await queryMergedConnectors(apptConns, params, context);
      if (res.ok) {
        const composed = composeRecordsReply(res.records, { ...plan, capability: 'appointments' }, { intentLabel: 'available appointment slots', includeCards: false });
        return {
          handled: true,
          answer: composed.text,
          cards: [],
          toolUsed: res.primaryId,
          records: res.records,
          sources: res.sources,
          matched: true,
          intent: 'appointments'
        };
      }
    }
  }

  // 7b. Courses / Education catalog (merged by priority!)
  if (plan.capability === 'courses' && byCap('courses').length) {
    const params = toConnectorParams({ ...plan, limit: plan.asksCount ? 200 : plan.limit });
    const res = await queryMergedConnectors(byCap('courses'), params, context);
    if (res.ok) {
      const composed = plan.asksCount
        ? { text: composeCountReply(res.totalMatched ?? res.records.length, plan), cards: [] }
        : composeRecordsReply(res.records, { ...plan, capability: 'courses' }, { intentLabel: 'courses' });
      return {
        handled: true,
        answer: composed.text,
        cards: composed.cards,
        toolUsed: res.primaryId,
        records: res.records,
        totalMatched: res.totalMatched,
        sources: res.sources,
        matched: true,
        intent: 'courses',
        nextQueryState: { capability: 'courses', connectorId: res.primaryId, ...params, lastRecords: res.records }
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
