'use strict';

/**
 * Architectural Scope Resolver (v4.8)
 *
 * Core guarantee:
 *   A scoped customer question must NEVER silently become an unscoped
 *   database-wide calculation.
 *
 * Pipeline (decoupled from grammatical position):
 *   1. Detect aggregate operation & target field regardless of word order.
 *   2. Resolve longest valid catalogue entity spans across the FULL normalized
 *      question using bounded, indexed connector lookups (zero full-table loads).
 *   3. Protect/mask matched entity spans BEFORE extracting attributes/constraints
 *      (so "Bolt Pack XL" never emits `size: 'XL'` and "Salt and Pepper" is never
 *      split on `and`).
 *   4. Compute remaining unexplained meaningful text outside matched entities,
 *      recognized ops, recognized constraints, and explicit global indicators.
 *   5. Assign one of the 7 explicit query interpretation states:
 *        - explicit_global
 *        - resolved_entities
 *        - unresolved_entities
 *        - ambiguous_entities
 *        - unsupported_constraint
 *        - zero_matching_records   (assigned post-execution when matchedCount === 0)
 *        - incomplete_interpretation
 */

const { singularize } = require('../connectors/json-connector');

const HUMAN_OP_LABELS = {
  sum: 'total',
  avg: 'average',
  min: 'minimum',
  max: 'maximum',
  sum_product: 'inventory value',
  count: 'count'
};

const HUMAN_FILTER_LABELS = {
  dietary: 'dietary preference',
  color: 'colour',
  size: 'size',
  brand: 'brand',
  excludeNames: 'excluding specific products',
  excludeCategory: 'excluding a category',
  excludeKeywords: 'excluding certain terms',
  filterExpr: 'combined price conditions',
  minRating: 'minimum rating',
  minRamGb: 'RAM specification',
  date: 'date',
  category: 'category',
  currency: 'currency'
};

const OP_WORDS_RE = /\b(?:total|sum|combined|average|avg|mean|minimum|min|maximum|max)\b/i;

const NEUTRAL_GRAMMAR_WORDS = new Set([
  'what', 'whats', 'is', 'are', 'was', 'were', 'be', 'do', 'does', 'did',
  'can', 'could', 'would', 'should', 'will', 'you', 'we', 'our', 'my', 'your',
  'their', 'me', 'us', 'the', 'a', 'an', 'of', 'for', 'in', 'on', 'at', 'to',
  'by', 'from', 'with', 'about', 'into', 'as', 'if', 'it', 'its', 'that', 'this',
  'these', 'those', 'which', 'who', 'where', 'when', 'how', 'many', 'much',
  'give', 'show', 'tell', 'calculate', 'compute', 'find', 'get', 'check', 'list',
  'please', 'kindly', 'thanks', 'thank', 'have', 'has', 'had', 'there', 'here',
  'now', 'today', 'currently', 'current', 'present', 'only', 'just', 'also',
  'and', 'or', 'sku', 'skus', 'id', 'ids', 'code', 'codes', 'no', 'number',
  'priced', 'price', 'cost', 'costing', 'worth', 'value', 'selling', 'retail',
  'acquisition', 'purchase', 'wholesale', 'total', 'sum', 'combined', 'average',
  'avg', 'mean', 'minimum', 'min', 'maximum', 'max', 'stock', 'stocks', 'inventory',
  'qty', 'quantity', 'unit', 'units', 'piece', 'pieces', 'total_units', 'rating',
  'ratings', 'star', 'stars', 'overall', 'across', 'per', 'each', 'item', 'items',
  'product', 'products', 'record', 'records', 'catalog', 'catalogue', 'store',
  'shop', 'goods', 'options', 'all', 'everything', 'entire', 'every', 'any',
  'available', 'availability', 'unavailable', 'sold', 'out', 'left', 'remaining',
  'inr', 'usd', 'eur', 'gbp', 'aud', 'cad', 'aed', 'rs', 'rupee', 'rupees',
  'dollar', 'dollars', 'euro', 'euros', 'pound', 'pounds'
]);

const GLOBAL_EVIDENCE_WORDS = new Set([
  'all', 'everything', 'entire', 'overall', 'catalog', 'catalogue',
  'products', 'items', 'goods', 'records', 'store', 'shop'
]);

// Words that must NEVER be stripped when scanning for unexplained residual text
// unless they belong to a recognized filter span!
const CONDITIONAL_FILTER_WORDS = new Set([
  'under', 'below', 'over', 'above', 'between', 'less', 'more', 'than', 'equal',
  'least', 'most', 'fewer', 'higher', 'lower', 'upto', 'within', 'budget', 'not',
  'starting', 'cheaper', 'pricier', 'costlier', 'available', 'unavailable',
  'sold', 'out', 'left', 'remaining', 'in', 'with', 'at', 'or', 'and',
  'inr', 'usd', 'eur', 'gbp', 'aud', 'cad', 'aed', 'rs', 'rupee', 'rupees',
  'dollar', 'dollars', 'euro', 'euros', 'pound', 'pounds'
]);

function escapeRegex(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function humanOpLabel(op) {
  return HUMAN_OP_LABELS[String(op || '').toLowerCase()] || 'calculation';
}

function humanFilterLabel(key) {
  return HUMAN_FILTER_LABELS[key] || String(key || 'filter').replace(/([A-Z])/g, ' $1').toLowerCase().trim();
}

function maskSpans(text, spans = []) {
  const chars = String(text || '').split('');
  for (const [s, e] of spans) {
    for (let i = Math.max(0, s); i < Math.min(chars.length, e); i += 1) {
      chars[i] = ' ';
    }
  }
  return chars.join('');
}

function isSafeSkuCandidate(tok) {
  const s = String(tok || '').trim();
  if (s.length < 2 || s.length > 24) return false;
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(s)) return false;
  // Require at least one digit or separator (- / _) so plain English words aren't queried as SKUs
  if (/\d/.test(s) || /[-_]/.test(s)) {
    // Reject pure small integers (e.g. "300", "500", "2", "4") unless length >= 4
    if (/^\d+$/.test(s) && s.length < 4) return false;
    return true;
  }
  return false;
}

/**
 * Word-order-independent aggregate operation detector.
 * Supports operation-first ("Total stock of Bolt Pack"), entity-first
 * ("Bolt Pack total stock"), question-wrapped ("What is the total stock: Bolt Pack?"),
 * and inventory-value queries without hijacking quantity quotes ("Total price of 2 Nut Packs").
 */
function extractAggregateOperation(rawText, entities = {}) {
  const empty = {
    aggregateOp: null,
    aggregateTargetHint: null,
    aggregateWeightHint: null,
    aggregateValuationAmbiguous: false
  };
  if (!rawText || entities.purchaseQuantity != null || (Array.isArray(entities.purchaseItems) && entities.purchaseItems.length > 0)) {
    return empty;
  }
  const s = String(rawText || '').trim();
  const sLow = s.toLowerCase();

  // Weighted Inventory Value: SUM(price * stock) or SUM(cost * stock)
  const invMatch = sLow.match(/\b(?:(?:total|combined|sum(?:\s+of)?)\s+)?(?:(retail|selling|sales|acquisition|purchase|wholesale|cost)\s+)?inventory\s+value\b/i);
  if (invMatch) {
    const qualifier = (invMatch[1] || '').toLowerCase();
    const isCost = /^(?:acquisition|purchase|wholesale|cost)$/.test(qualifier);
    return {
      aggregateOp: 'sum_product',
      aggregateTargetHint: isCost ? 'cost' : 'price',
      aggregateWeightHint: 'stock',
      aggregateValuationAmbiguous: !qualifier
    };
  }

  // Operation + optional single adjective modifier + target field ANYWHERE in sentence
  // Also supports "How many units of Bolt Pack in total" (field & "in total" separated by entity!)
  const opFieldRe = /\b(?:(total|sum|combined|average|avg|mean|minimum|min|maximum|max)\s+(?:of\s+)?(?:(?:selling|product|item|unit|available|in[- ]stock|out[- ]of[- ]stock|unavailable|current)\s+)?(total_units|prices?|costs?|inventory|stocks?|qty|quantity|units?|pieces?|ratings?|stars?)|(how\s+many)\s+(units?|total_units|pieces?|stock)(?:\s+(?:of|for)\s+[^?.!]+?)?\s+in\s+total)\b/i;
  const m = s.match(opFieldRe);
  if (!m) return empty;

  const isHowMany = Boolean(m[3]);
  const rawOp = (isHowMany ? 'sum' : m[1]).toLowerCase();
  const op = (rawOp === 'total' || rawOp === 'sum' || rawOp === 'combined')
    ? 'sum'
    : ((rawOp === 'average' || rawOp === 'avg' || rawOp === 'mean') ? 'avg' : ((rawOp === 'minimum' || rawOp === 'min') ? 'min' : 'max'));

  const rawField = (isHowMany ? m[4] : m[2]).toLowerCase().trim();
  let fieldHint = rawField;
  if (/^prices?$/.test(rawField)) fieldHint = 'price';
  else if (/^costs?$/.test(rawField)) fieldHint = 'cost';
  else if (/^total_units$/.test(rawField)) fieldHint = 'total_units';
  else if (/^(?:inventory|stocks?|qty|quantity|units?|pieces?)$/.test(rawField)) fieldHint = 'stock';
  else if (/^(?:ratings?|stars?)$/.test(rawField)) fieldHint = 'rating';

  return {
    aggregateOp: op,
    aggregateTargetHint: fieldHint,
    aggregateWeightHint: null,
    aggregateValuationAmbiguous: false
  };
}

/**
 * Generates bounded candidate phrases from the normalized question WITHOUT
 * splitting internal conjunctions (`Salt and Pepper`) or dropping attribute
 * suffixes (`Bolt Pack XL`), decoupled from `of`/`for` grammar.
 */
function buildCandidateQueries(normalizedText) {
  const s = String(normalizedText || '').replace(/\u20B9/g, '₹');
  // Split only on strong punctuation (`:`, `?`, `!`, `.`, `;`, `,`) and obvious numeric filter boundaries
  const rawSegments = s
    .split(/[:?!.;,]+/)
    .map(p => p.trim())
    .filter(Boolean);

  const filterLeadRe = /\b(?:under|below|less\s+than|at\s+or\s+below|at\s+or\s+above|at\s+most|at\s+least|over|above|more\s+than|greater\s+than|priced\s+between|between|in\s+stock|out\s+of\s+stock|unavailable|available\s+products?|in\s+(?:inr|usd|eur|gbp|aud|cad|aed))\b/i;

  const isPureStopPhrase = phrase => {
    const words = phrase.toLowerCase().split(/\s+/).filter(Boolean);
    return words.length === 0 || words.every(w => NEUTRAL_GRAMMAR_WORDS.has(w) || /^\d+(?:\.\d+)?$/.test(w));
  };

  const phrases = [];
  const seen = new Set();
  const pushPhrase = raw => {
    let p = String(raw || '').trim().replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '').trim();
    if (!p || p.length < 2) return;
    if (isPureStopPhrase(p)) return;
    const key = p.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    phrases.push(p);
  };

  // Strip obvious leading/trailing question/op wrappers from a segment while KEEPING internal `and`/`XL`/etc.
  const trimWrappers = seg => {
    let t = String(seg || '').trim();
    let prev = '';
    while (t !== prev) {
      prev = t;
      t = t.replace(/^(?:what(?:'s|\s+is|\s+are)|calculate|compute|show(?:\s+me)?|give(?:\s+me)?|tell(?:\s+me)?|find|get|check|do\s+you\s+have|the|a|an|total|sum|combined|average|avg|mean|minimum|min|maximum|max|selling|product|retail|acquisition|inventory|value|stock|stocks|price|prices|cost|costs|rating|ratings|units?|qty|quantity|of|for|in|by|on|at|sku|id|code)\s+/i, '').trim();
      t = t.replace(/\s+(?:total|sum|combined|average|avg|mean|minimum|min|maximum|max|selling|product|retail|acquisition|inventory|value|stock|stocks|price|prices|cost|costs|rating|ratings|units?|qty|quantity|of|for|in|by|on|at|please|right\s+now|all|products?|items?)$/i, '').trim();
    }
    return t;
  };

  // Collect SKU-like tokens from entire text
  const skuTokens = [];
  const allWords = s.match(/[a-z0-9][a-z0-9_-]*/gi) || [];
  for (const w of allWords) {
    if (isSafeSkuCandidate(w) && !skuTokens.includes(w)) skuTokens.push(w);
  }

  for (const seg of rawSegments) {
    // Also preserve the leading-stripped-only phrase so literal product names ending in
    // words like "Item", "Product", "Unit", or "Stock" (e.g. "One Unit Item") match EXACTLY!
    const leadStripped = seg.replace(/^(?:what(?:'s|\s+is|\s+are)|calculate|compute|show(?:\s+me)?|give(?:\s+me)?|tell(?:\s+me)?|find|get|check|do\s+you\s+have|the|a|an|total|sum|combined|average|avg|mean|minimum|min|maximum|max|selling|product|retail|acquisition|inventory|value|stock|stocks|price|prices|cost|costs|rating|ratings|units?|qty|quantity|of|for|in|by|on|at|sku|id|code)\s+/i, '').trim();
    if (leadStripped && leadStripped !== seg) {
      let ls = seg;
      let prevLs = '';
      while (ls !== prevLs) {
        prevLs = ls;
        ls = ls.replace(/^(?:what(?:'s|\s+is|\s+are)|calculate|compute|show(?:\s+me)?|give(?:\s+me)?|tell(?:\s+me)?|find|get|check|do\s+you\s+have|the|a|an|total|sum|combined|average|avg|mean|minimum|min|maximum|max|selling|product|retail|acquisition|inventory|value|stock|stocks|price|prices|cost|costs|rating|ratings|units?|qty|quantity|of|for|in|by|on|at|sku|id|code)\s+/i, '').trim();
      }
      if (ls) pushPhrase(ls);
    }
    const trimmed = trimWrappers(seg);
    // 1) Intact phrase FIRST (preserves "Salt and Pepper", "Bolt Pack XL", "Steel Bolt Pack")
    if (trimmed) {
      pushPhrase(trimmed);
      // 2) If segment contains a numeric/filter boundary, also add the sub-segments around it!
      if (filterLeadRe.test(trimmed)) {
        const subParts = trimmed
          .split(/\s+(?:under|below|less\s+than|at\s+or\s+below|at\s+or\s+above|at\s+most|at\s+least|over|above|more\s+than|greater\s+than|priced\s+between|between|in\s+stock|out\s+of\s+stock|unavailable|available)\s+(?:₹|rs\.?|\$|€|£|inr|usd|eur|gbp|aud|cad|aed)?\s*\d+(?:\.\d+)?(?:\s*(?:and|to|-)\s*(?:₹|rs\.?|\$|€|£|inr|usd|eur|gbp|aud|cad|aed)?\s*\d+(?:\.\d+)?)?(?:\s+(?:units?|items?|pcs|pieces?)(?:\s+(?:in\s+stock|left|remaining))?)?\s*/i)
          .map(trimWrappers)
          .filter(Boolean);
        for (const sp of subParts) pushPhrase(sp);
      }
      // 3) Split around `and` / `&` / `plus` to support multi-entity queries ("Nut Pack and Washer Pack")
      if (/\s+(?:and|plus)\s+|\s*&\s*/i.test(trimmed)) {
        const parts = trimmed.split(/\s+(?:and|plus)\s+|\s*&\s*/i).map(trimWrappers).filter(Boolean);
        for (const part of parts) {
          pushPhrase(part);
          if (filterLeadRe.test(part)) {
            const sub2 = part.replace(/\s+(?:under|below|over|above|between|at\s+or\s+below|at\s+or\s+above|at\s+least|at\s+most|in\s+stock|out\s+of\s+stock|unavailable|available)\b[\s\S]*$/i, '').trim();
            pushPhrase(trimWrappers(sub2));
          }
        }
      }
      // 4) Bounded sliding n-grams (length 3 -> 1) from cleaned words for arbitrary phrasing
      const cleanWords = trimmed
        .split(/\s+/)
        .map(w => w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, ''))
        .filter(Boolean);
      const maxN = Math.min(4, cleanWords.length);
      for (let len = maxN; len >= 2; len -= 1) {
        for (let i = 0; i <= cleanWords.length - len; i += 1) {
          const slice = cleanWords.slice(i, i + len).join(' ');
          pushPhrase(slice);
        }
      }
      for (const w of cleanWords) {
        if (!NEUTRAL_GRAMMAR_WORDS.has(w.toLowerCase()) && w.length >= 3 && !/^\d+$/.test(w)) {
          pushPhrase(w);
        }
      }
    }
  }

  return { phrases: phrases.slice(0, 14), skuTokens: skuTokens.slice(0, 6) };
}

function findExactSpans(textLow, candidateLow) {
  const spans = [];
  if (!candidateLow || candidateLow.length < 2) return spans;
  const re = new RegExp(`(?:^|[^a-z0-9_])(${escapeRegex(candidateLow)})(?:$|[^a-z0-9_])`, 'gi');
  let m;
  while ((m = re.exec(textLow)) !== null) {
    const start = m.index + m[0].indexOf(m[1]);
    spans.push([start, start + m[1].length]);
  }
  return spans;
}

/**
 * Resolves catalogue entities using a strict scalability-safe hierarchy (v4.9):
 *   1. Exact authorized SKU lookup (`LOWER(idCol) = LOWER(?)`)
 *   2. Exact normalized full-name lookup (`LOWER(nameCol) IN (...)`) — complete
 *      authorized dataset, independent of approximate LIKE pagination!
 *   3. Exact duplicate-name detection (per-name exact check when needed so
 *      `totalMatched >= 2` can NEVER be hidden by `LIMIT 25` truncation!)
 *   4. Optional alias lookup (when `conn.aliasColumn` is configured)
 *   5. Bounded approximate search ONLY as fallback when no exact match succeeded
 *   6. Clarification / honest refusal when unresolved or ambiguous
 */
async function resolveEntitiesAcrossQuestion(normalizedText, conn, context = {}) {
  const text = String(normalizedText || '');
  const textLow = text.toLowerCase();
  const getName = r => String((conn.nameColumn && r[conn.nameColumn] !== undefined ? r[conn.nameColumn] : (r.name ?? r.dish ?? r.title ?? '')) || '').trim();
  const getId = r => (conn.idColumn && r[conn.idColumn] !== undefined ? r[conn.idColumn] : (r.sku ?? r.id ?? null));
  const getStock = r => {
    const raw = conn.stockColumn && r[conn.stockColumn] !== undefined ? r[conn.stockColumn] : undefined;
    if (raw !== undefined && raw !== null && raw !== '') {
      const n = Number(String(raw).trim());
      if (Number.isFinite(n)) return n;
    }
    if (typeof r.stock === 'number' && Number.isFinite(r.stock)) return r.stock;
    if (typeof r.stock === 'string' && /^-?\d+(?:\.\d+)?$/.test(r.stock.trim())) return Number(r.stock.trim());
    return null;
  };

  const candidateRows = [];
  const seenRowKeys = new Set();
  const exactTotalByName = new Map();
  const addRow = row => {
    if (!row || typeof row !== 'object') return;
    const idVal = getId(row);
    const nameVal = getName(row);
    const key = idVal !== null && idVal !== undefined ? `id:${String(idVal).toLowerCase()}` : `name:${nameVal.toLowerCase()}`;
    if (seenRowKeys.has(key)) return;
    seenRowKeys.add(key);
    candidateRows.push(row);
  };

  const { phrases, skuTokens } = buildCandidateQueries(text);

  // Fast path: indexed local connector
  const catIdx = typeof conn.getIndex === 'function' ? conn.getIndex() : null;
  if (catIdx) {
    for (const sk of skuTokens) {
      const idx = catIdx.bySku.get(sk.toLowerCase());
      if (idx !== undefined && catIdx.records[idx]) addRow(catIdx.records[idx]);
    }
    for (const r of catIdx.findCandidatesForText(text)) addRow(r);
  } else {
    // STAGE 1: Exact authorized SKU lookup across FULL dataset
    for (const sk of skuTokens) {
      if (!conn.idColumn) break;
      try {
        const res = await conn.query({ sku: sk, limit: 5 }, context);
        if (res && !res.ok) return { error: res.error || 'lookup_failed' };
        for (const r of res?.records || []) addRow(r);
      } catch (err) {
        if (!err || (err.code !== 'UNSUPPORTED_FILTER' && !String(err.message || '').startsWith('UNSUPPORTED_FILTER:'))) {
          return { error: err?.message || 'lookup_failed' };
        }
      }
    }

    // STAGE 2: Exact normalized FULL-NAME lookup (batch `WHERE LOWER(name) IN (...)` — ZERO LIKE truncation!)
    const exactNameCandidates = [];
    const exactSeen = new Set();
    for (const p of phrases) {
      for (const variant of [p, p.replace(/\S+$/, w => singularize(w))]) {
        const vClean = String(variant || '').trim();
        const vLow = vClean.toLowerCase();
        if (vClean.length >= 2 && !exactSeen.has(vLow)) {
          exactSeen.add(vLow);
          exactNameCandidates.push(vClean);
        }
      }
    }

    let exactNameMatchedAny = false;
    let exactLookupSupported = Boolean(conn.nameColumn);
    if (exactLookupSupported && exactNameCandidates.length > 0) {
      try {
        const batchRes = await conn.query({ exactNames: exactNameCandidates.slice(0, 24), limit: 25 }, context);
        if (batchRes && !batchRes.ok) return { error: batchRes.error || 'lookup_failed' };
        const matchedNameSet = new Set();
        for (const r of batchRes?.records || []) {
          addRow(r);
          const nm = getName(r);
          if (nm) matchedNameSet.add(nm.toLowerCase());
        }
        exactNameMatchedAny = matchedNameSet.size > 0;

        // STAGE 3: Truncation-proof duplicate-name detection!
        // Always confirm exact totalMatched per matched name when the batch could be truncated
        // OR when multiple candidates share the same exact batch query!
        if (exactNameMatchedAny && (batchRes.totalMatched > (batchRes.records?.length || 0) || matchedNameSet.size > 1)) {
          for (const nLow of matchedNameSet) {
            const perNameRes = await conn.query({ exactNames: [nLow], limit: 5 }, context);
            if (perNameRes && perNameRes.ok) {
              for (const r of perNameRes.records || []) addRow(r);
              exactTotalByName.set(nLow, Number(perNameRes.totalMatched ?? perNameRes.records?.length ?? 0));
            }
          }
        } else if (exactNameMatchedAny && matchedNameSet.size === 1) {
          const onlyName = [...matchedNameSet][0];
          exactTotalByName.set(onlyName, Number(batchRes.totalMatched ?? batchRes.records?.length ?? 0));
        }
      } catch (err) {
        if (err && (err.code === 'UNSUPPORTED_FILTER' || String(err.message || '').startsWith('UNSUPPORTED_FILTER:'))) {
          exactLookupSupported = false;
        } else {
          return { error: err?.message || 'lookup_failed' };
        }
      }
    }

    // STAGE 4: Optional exact alias lookup (when configured on the connector)
    if (conn.aliasColumn && exactNameCandidates.length > 0) {
      try {
        const aliasRes = await conn.query({ exactAliases: exactNameCandidates.slice(0, 24), limit: 10 }, context);
        if (aliasRes && aliasRes.ok) {
          for (const r of aliasRes.records || []) addRow(r);
        }
      } catch (err) {
        if (!err || (err.code !== 'UNSUPPORTED_FILTER' && !String(err.message || '').startsWith('UNSUPPORTED_FILTER:'))) {
          return { error: err?.message || 'lookup_failed' };
        }
      }
    }

    // STAGE 5: Bounded approximate candidate search ONLY when exact SKU/name lookups
    // found NO exact match (avoids wasteful LIKE scans on 100k-row tables and NEVER
    // shadows exact matches!)
    const hasExactSkuMatch = candidateRows.some(r => {
      const idVal = getId(r);
      return idVal !== null && idVal !== undefined && skuTokens.some(s => s.toLowerCase() === String(idVal).trim().toLowerCase());
    });
    if (!exactNameMatchedAny && !hasExactSkuMatch && !exactLookupSupported) {
      const queried = new Set();
      for (const phrase of phrases) {
        const pLow = phrase.toLowerCase();
        if (queried.has(pLow)) continue;
        queried.add(pLow);
        try {
          let res = await conn.query({ query: phrase, limit: 25 }, context);
          if (res && !res.ok) return { error: res.error || 'lookup_failed' };
          if (!res?.records || res.records.length === 0) {
            const sing = phrase.replace(/\S+$/, w => singularize(w));
            if (sing && sing.toLowerCase() !== pLow && !queried.has(sing.toLowerCase())) {
              queried.add(sing.toLowerCase());
              const retry = await conn.query({ query: sing, limit: 25 }, context);
              if (retry && retry.ok) res = retry;
            }
          }
          for (const r of res?.records || []) addRow(r);
        } catch (err) {
          return { error: err?.message || 'lookup_failed' };
        }
      }
    }
  }

  // Group candidate rows by exact SKU and exact lowercase name (preserving duplicates for ambiguity!)
  const skuEntries = [];
  const nameGroups = new Map();
  for (const r of candidateRows) {
    const idVal = getId(r);
    if (idVal !== null && idVal !== undefined) {
      const idStr = String(idVal).trim();
      if (isSafeSkuCandidate(idStr)) {
        skuEntries.push({ matchLow: idStr.toLowerCase(), kind: 'sku', row: r, len: 1000 + idStr.length });
      }
    }
    const nameVal = getName(r);
    if (nameVal.length >= 2) {
      const nLow = nameVal.toLowerCase();
      if (!nameGroups.has(nLow)) nameGroups.set(nLow, []);
      nameGroups.get(nLow).push(r);
    }
  }

  const occupied = [];
  const isOccupied = (s, e) => occupied.some(([os, oe]) => s < oe && e > os);
  const resolved = [];
  const ambiguousGroups = [];
  const matchedSpans = [];
  const resolvedKeys = new Set();

  const recordResolved = (row, span, matchedBy) => {
    const idVal = getId(row);
    const nameVal = getName(row) || String(idVal || '');
    const key = idVal !== null && idVal !== undefined ? `id:${String(idVal).toLowerCase()}` : `name:${nameVal.toLowerCase()}`;
    matchedSpans.push(span);
    occupied.push(span);
    if (!resolvedKeys.has(key)) {
      resolvedKeys.add(key);
      resolved.push({
        id: idVal !== null && idVal !== undefined ? String(idVal) : null,
        name: nameVal,
        stock: getStock(row),
        matchedBy,
        record: row
      });
    }
  };

  // 1) Exact SKU matches first (longest SKU first)
  skuEntries.sort((a, b) => b.len - a.len);
  for (const entry of skuEntries) {
    const spans = findExactSpans(textLow, entry.matchLow);
    for (const [s, e] of spans) {
      if (isOccupied(s, e)) continue;
      if (/^\d+$/.test(entry.matchLow)) {
        const before = textLow.slice(Math.max(0, s - 16), s);
        if (/(?:₹|\$|€|£|inr|usd|eur|gbp|under|below|above|over|between|at\s+least|at\s+most|more\s+than|less\s+than)\s*$/i.test(before)) continue;
      }
      recordResolved(entry.row, [s, e], 'sku');
    }
  }

  // 2) Longest valid catalogue NAME matches (protects "Bolt Pack XL" over "Bolt Pack", and "Salt and Pepper" intact!)
  const orderedNames = [...nameGroups.entries()].sort((a, b) => b[0].length - a[0].length);
  for (const [nLow, rowsForName] of orderedNames) {
    let spans = findExactSpans(textLow, nLow);
    if (!spans.length && !nLow.endsWith('s')) {
      spans = findExactSpans(textLow, `${nLow}s`);
    }
    if (!spans.length) {
      const nSing = nLow.replace(/\S+$/, w => singularize(w));
      if (nSing !== nLow) spans = findExactSpans(textLow, nSing);
    }
    const exactTotal = exactTotalByName.has(nLow) ? exactTotalByName.get(nLow) : rowsForName.length;
    for (const [s, e] of spans) {
      if (isOccupied(s, e)) continue;
      if (rowsForName.length > 1 || exactTotal > 1) {
        matchedSpans.push([s, e]);
        occupied.push([s, e]);
        ambiguousGroups.push({
          phrase: text.slice(s, e).trim(),
          totalMatches: Math.max(rowsForName.length, exactTotal),
          candidates: rowsForName.map(r => ({
            id: getId(r) !== null && getId(r) !== undefined ? String(getId(r)) : null,
            name: getName(r),
            stock: getStock(r)
          }))
        });
      } else {
        recordResolved(rowsForName[0], [s, e], 'name');
      }
    }
  }

  return {
    resolved,
    ambiguousGroups,
    matchedSpans,
    maskedText: maskSpans(text, matchedSpans)
  };
}

/**
 * Strips ONLY recognized structured constraint spans from `maskedText` so any
 * unexplained word (unknown product like "Zebra Pack", typo, or unmodeled
 * modifier like "damaged") remains visible in `unresolvedTokens`!
 */
function stripRecognizedFilterSpans(maskedText) {
  let out = String(maskedText || '');
  // Field-first stock/inventory/qty ranges, exact quantities, and coordinated `and <op> <num>` clauses!
  // Never swallow aggregate-head "Total stock under 300" (that's a price filter!).
  out = out.replace(/\b(?:with\s+)?(?:(?<!\b(?:total|sum|combined|average|avg|mean|minimum|min|maximum|max)\s+)(?:stock(?:\s+(?:level|count|quantity|qty))?|inventory(?:\s+(?:level|count|quantity|qty))?|qty|quantity|units?(?:\s+in\s+stock)?))\s+(?:is\s+)?between\s+(?!\s*(?:inr|usd|eur|gbp|aud|cad|aed|rs\.?|₹|\$|€|£)\b)\d+(?:,\d{3})*(?:\.\d+)?\s+(?:and|to|-|–)\s+\d+(?:,\d{3})*(?:\.\d+)?\b/gi, ' ');
  out = out.replace(/\b(?:with\s+)?(?:(?<!\b(?:total|sum|combined|average|avg|mean|minimum|min|maximum|max)\s+)(?:stock(?:\s+(?:level|count|quantity|qty))?|inventory(?:\s+(?:level|count|quantity|qty))?|qty|quantity|units?(?:\s+in\s+stock)?))\s+(?:is\s+|of\s+)?(?:equal\s+to|equals|==|=|exactly|greater\s+than\s+or\s+equal\s+to|more\s+than\s+or\s+equal\s+to|less\s+than\s+or\s+equal\s+to|at\s+or\s+above|at\s+or\s+over|at\s+or\s+below|at\s+or\s+under|at\s+least|at\s+most|no\s+more\s+than|no\s+less\s+than|greater\s+than|more\s+than|less\s+than|fewer\s+than|above|over|below|under|>=|<=|>|<)\s*(?!\s*(?:inr|usd|eur|gbp|aud|cad|aed|rs\.?|₹|\$|€|£)\b)\d+(?:,\d{3})*(?:\.\d+)?(?:\s+(?:and|&|,)\s+(?:is\s+)?(?:equal\s+to|equals|==|=|exactly|greater\s+than\s+or\s+equal\s+to|more\s+than\s+or\s+equal\s+to|less\s+than\s+or\s+equal\s+to|at\s+or\s+above|at\s+or\s+over|at\s+or\s+below|at\s+or\s+under|at\s+least|at\s+most|no\s+more\s+than|no\s+less\s+than|greater\s+than|more\s+than|less\s+than|fewer\s+than|above|over|below|under|>=|<=|>|<)\s*\d+(?:,\d{3})*(?:\.\d+)?)*\b/gi, ' ');
  out = out.replace(/\b(?:with\s+)?(?:(?<!\b(?:total|sum|combined|average|avg|mean|minimum|min|maximum|max)\s+)(?:stock(?:\s+(?:level|count|quantity|qty))?|inventory(?:\s+(?:level|count|quantity|qty))?))\s+(?:is\s+|of\s+)\d+(?:,\d{3})*\b/gi, ' ');
  out = out.replace(/\b(?:with\s+)?(?:exactly\s+\d+(?:,\d{3})*\s+(?:units?|items?|pcs|pieces?)(?:\s+in\s+stock)?|(?:with|having)\s+\d+(?:,\d{3})*\s+(?:units?|items?|pcs|pieces?)\s+in\s+stock)\b/gi, ' ');
  out = out.replace(/\b(?:with\s+)?(?:no|zero)\s+stock\b/gi, ' ');
  // Operator-first stock range ("between 1 and 4 units in stock")
  out = out.replace(/\b(?:with\s+)?between\s+\d+(?:,\d{3})*(?:\.\d+)?\s+(?:and|to|-|–)\s+\d+(?:,\d{3})*(?:\.\d+)?\s+(?:units?|items?|pcs|pieces?)\s+(?:in\s+stock|left|remaining|available)\b/gi, ' ');
  // Price between / range spans
  out = out.replace(/\b(?:priced?\s+)?between\s+(?:₹|rs\.?|\$|€|£|inr|usd|eur|gbp|aud|cad|aed)?\s*\d+(?:,\d{3})*(?:\.\d+)?k?\s+(?:and|to|-|–)\s+(?:₹|rs\.?|\$|€|£|inr|usd|eur|gbp|aud|cad|aed)?\s*\d+(?:,\d{3})*(?:\.\d+)?k?\b/gi, ' ');
  // Stock quantity constraints
  out = out.replace(/\b(?:with\s+)?(?:at\s+or\s+below|at\s+or\s+under|at\s+or\s+above|at\s+or\s+over|less\s+than\s+or\s+equal\s+to|more\s+than\s+or\s+equal\s+to|greater\s+than\s+or\s+equal\s+to|no\s+more\s+than|no\s+less\s+than|at\s+least|at\s+most|fewer\s+than|less\s+than|more\s+than|greater\s+than|under|below|above|over|<=|>=|<|>)\s*\d+(?:,\d{3})*\s+(?:units?|items?|pcs|pieces?)(?:\s+(?:in\s+stock|left|remaining|available))?\b/gi, ' ');
  out = out.replace(/\b\d+(?:,\d{3})*\s+or\s+(?:more|fewer|less|higher|lower|above|below|over|under)\s+(?:units?|items?|pcs|pieces?)(?:\s+(?:in\s+stock|left|remaining|available))?\b/gi, ' ');
  // Price comparator spans
  out = out.replace(/\b(?:at\s+or\s+below|at\s+or\s+under|at\s+or\s+above|at\s+or\s+over|less\s+than\s+or\s+equal\s+to|more\s+than\s+or\s+equal\s+to|greater\s+than\s+or\s+equal\s+to|no\s+more\s+than|not\s+more\s+than|no\s+less\s+than|not\s+less\s+than|not\s+over|not\s+above|not\s+under|not\s+below|under|below|less\s+than|cheaper\s+than|over|above|more\s+than|greater\s+than|at\s+least|at\s+most|up\s+to|upto|within|starting\s+from|budget\s+(?:of|is)|min(?:imum)?|max(?:imum)?|<=|>=|<|>)\s*(?:₹|rs\.?|\$|€|£|inr|usd|eur|gbp|aud|cad|aed)?\s*\d+(?:,\d{3})*(?:\.\d+)?k?\b/gi, ' ');
  out = out.replace(/\b(?:₹|rs\.?|\$|€|£|inr|usd|eur|gbp|aud|cad|aed)?\s*\d+(?:,\d{3})*(?:\.\d+)?k?\s+or\s+(?:less|lower|below|cheaper|under|more|higher|above|over)\b/gi, ' ');
  // Explicit currency clause ("in INR", "in USD")
  out = out.replace(/\bin\s+(?:inr|usd|eur|gbp|aud|cad|aed|rupees?|dollars?|euros?|pounds?)\b/gi, ' ');
  // Availability phrases
  out = out.replace(/\b(?:currently\s+)?(?:in\s+stock(?:\s+only)?|out\s+of\s+stock|sold\s+out|not\s+in\s+stock|not\s+available|available(?:\s+only)?|unavailable|zero\s+stock|ready\s+to\s+ship|pre[- ]?order(?:able|s)?)\b/gi, ' ');
  // Trailing/leading explicit inventory-value modifiers
  out = out.replace(/\b(?:retail|selling|acquisition|purchase|wholesale|cost)\s+inventory\s+value\b/gi, ' ');
  out = out.replace(/\binventory\s+value\b/gi, ' ');
  return out;
}

/**
 * Computes unexplained meaningful residual tokens and classifies the exact
 * query interpretation state (never silently defaulting to global!).
 */
function classifyInterpretation({
  maskedText,
  resolvedEntities = [],
  ambiguousGroups = [],
  unsupportedFilters = [],
  hasValuationAmbiguity = false,
  hasActiveStructuredFilter = false,
  hasCategoryFilter = false,
  categoryValue = null
}) {
  // 1. Check unsupported constraints FIRST (e.g. dietary, colour, size, excludeNames)
  if (unsupportedFilters.length > 0) {
    return {
      state: 'unsupported_constraint',
      unresolvedTokens: [],
      unresolvedText: '',
      hasExplicitGlobal: false
    };
  }

  // 2. Check genuine entity/valuation ambiguity
  if (ambiguousGroups.length > 0 || hasValuationAmbiguity) {
    return {
      state: 'ambiguous_entities',
      unresolvedTokens: [],
      unresolvedText: '',
      hasExplicitGlobal: false
    };
  }

  // 3. Extract unexplained meaningful residual text from entity-masked + filter-stripped text
  const stripped = stripRecognizedFilterSpans(maskedText);
  const rawTokens = stripped
    .replace(/[^a-z0-9\s_-]/gi, ' ')
    .split(/\s+/)
    .map(t => t.trim())
    .filter(Boolean);

  const catLow = categoryValue ? String(categoryValue).toLowerCase() : null;
  let hasExplicitGlobal = false;
  const unresolvedTokens = [];
  for (const tok of rawTokens) {
    const low = tok.toLowerCase();
    if (GLOBAL_EVIDENCE_WORDS.has(low)) {
      hasExplicitGlobal = true;
      continue;
    }
    if (hasCategoryFilter && catLow && (low === catLow || singularize(low) === singularize(catLow))) {
      continue;
    }
    if (NEUTRAL_GRAMMAR_WORDS.has(low)) continue;
    // Any remaining word or number that wasn't part of a matched entity OR recognized filter is unexplained!
    unresolvedTokens.push(tok);
  }
  const unresolvedText = unresolvedTokens.join(' ').trim();

  // 4. Unresolved residual tokens alongside resolved OR zero entities -> NEVER broaden!
  if (unresolvedTokens.length > 0) {
    // Heuristic: presence of `of`/`for`/`:`/`in`/`sku`, capitalized/alphanumeric tokens,
    // or resolving alongside another product signals a missing/unknown entity.
    const looksLikeEntity = resolvedEntities.length > 0
      || /\b(?:of|for|in|sku|id|code)\b|:/i.test(maskedText)
      || unresolvedTokens.some(t => /^[A-Z]/.test(t) || /\d/.test(t));
    return {
      state: looksLikeEntity ? 'unresolved_entities' : 'incomplete_interpretation',
      unresolvedTokens,
      unresolvedText,
      hasExplicitGlobal
    };
  }

  // 5. All meaningful text accounted for with 1+ uniquely resolved entities
  if (resolvedEntities.length > 0) {
    return {
      state: 'resolved_entities',
      unresolvedTokens: [],
      unresolvedText: '',
      hasExplicitGlobal
    };
  }

  // 6. Zero entities, zero unexplained text: allow global ONLY with clear evidence
  // (explicit global noun OR active filter OR pure bare metric ask)
  if (hasExplicitGlobal || hasActiveStructuredFilter || rawTokens.some(t => OP_WORDS_RE.test(t))) {
    return {
      state: 'explicit_global',
      unresolvedTokens: [],
      unresolvedText: '',
      hasExplicitGlobal
    };
  }

  return {
    state: 'incomplete_interpretation',
    unresolvedTokens: [],
    unresolvedText: '',
    hasExplicitGlobal: false
  };
}

module.exports = {
  HUMAN_OP_LABELS,
  HUMAN_FILTER_LABELS,
  humanOpLabel,
  humanFilterLabel,
  maskSpans,
  extractAggregateOperation,
  buildCandidateQueries,
  resolveEntitiesAcrossQuestion,
  stripRecognizedFilterSpans,
  classifyInterpretation
};
