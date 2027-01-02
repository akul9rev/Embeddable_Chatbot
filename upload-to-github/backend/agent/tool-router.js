'use strict';

/**
 * Universal AI Agent Tool Router (v3.2).
 *
 * Uses shared `backend/intelligence/` modules so offline intelligence and cloud
 * AI providers share the exact same query planning, hard-constraint filtering,
 * multi-turn state tracking, disambiguation, and natural response composition.
 */

const { extractPriceBounds, extractDietary, extractCategory, extractExcludeCategories, extractSortAndLimit, extractOrderId, extractDateHint, extractQuotationOps } = require('../intelligence/entity-extractor');
const { isFollowUpRefinement } = require('../intelligence/intent-classifier');
const { buildQueryPlan, toConnectorParams } = require('../intelligence/query-planner');
const { formatBoundLabel } = require('../intelligence/constraint-algebra');
const {
  resolveEntitiesAcrossQuestion,
  classifyInterpretation,
  humanOpLabel,
  humanFilterLabel
} = require('../intelligence/scope-resolver');
const { resolveReferencedProduct, MAX_QUOTATION_ITEMS } = require('../intelligence/conversation-state');
const {
  filterRecords,
  matchesPriceBounds,
  matchesExcludedEntityName,
  getRecordAvailabilityStatus,
  getRecordCurrency,
  getDistinctCurrencies,
  getNumericStockOrNull,
  parsePriceValue,
  singularize
} = require('../connectors/json-connector');
const { resolveAuthoritativeSources } = require('../understanding/source-priority');
const { queryRelationalCatalog } = require('../understanding/relationship-resolver');
const {
  formatMoney,
  formatQuantity,
  composeRecordsReply,
  composeCountReply,
  composeAttributeCheckReply,
  composeComparisonReply,
  composeClarificationReply,
  composeAggregationReply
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

/**
 * Primary-key-first identity tracker:
 *  - Distinct verified SKUs (e.g. AA-001 vs AA-002) ALWAYS remain distinct,
 *    even when they share the exact same display name ("Metro Lamp").
 *  - Matching SKU (or orderId) deduplicates unconditionally (higher priority wins).
 *  - SKU-less records fall back to normalized name matching so un-SKU'd stale
 *    duplicates still lose to higher-priority named records.
 */
function createIdentityTracker() {
  return {
    skus: new Set(),
    orderIds: new Set(),
    names: new Set(),
    ids: new Set(),
    has(rec) {
      if (!rec || typeof rec !== 'object') return false;
      const sku = String(rec.sku || '').trim().toLowerCase();
      if (sku) return this.skus.has(sku); // Distinct SKU === distinct product!
      const orderId = String(rec.orderId || '').trim().toLowerCase();
      if (orderId) return this.orderIds.has(orderId);
      const name = String(rec.name || rec.dish || '').trim().toLowerCase();
      if (name) return this.names.has(name);
      const id = rec.id !== undefined && rec.id !== null ? String(rec.id).trim().toLowerCase() : '';
      return id ? this.ids.has(id) : false;
    },
    add(rec) {
      if (!rec || typeof rec !== 'object') return;
      const sku = String(rec.sku || '').trim().toLowerCase();
      if (sku) this.skus.add(sku);
      const orderId = String(rec.orderId || '').trim().toLowerCase();
      if (orderId) this.orderIds.add(orderId);
      const name = String(rec.name || rec.dish || '').trim().toLowerCase();
      if (name) this.names.add(name);
      const id = rec.id !== undefined && rec.id !== null ? String(rec.id).trim().toLowerCase() : '';
      if (id) this.ids.add(id);
    }
  };
}

/**
 * Checks whether a lower-priority record (local OR remote!) exists in ANY
 * higher-priority source (local OR remote!) — using targeted identifier lookups
 * with NO fixed 200-row blind cap and NO 50-row truncation!
 * Returns `{ shadowed: boolean, uncertain: boolean }`.
 */
async function checkShadowedByHigher(rec, higherSources = [], context = {}) {
  if (!higherSources.length) return { shadowed: false, uncertain: false };
  const sku = String(rec.sku || '').trim();
  const name = String(rec.name || rec.dish || '').trim();

  let uncertain = false;
  for (const src of higherSources) {
    if (src.type === 'json' || src.type === 'csv') {
      const catIdx = typeof src.getIndex === 'function' ? src.getIndex() : null;
      if (catIdx && sku && catIdx.bySku.has(sku.toLowerCase())) {
        return { shadowed: true, uncertain: false };
      }
      try {
        const rows = catIdx ? catIdx.records : (typeof src.loadRecords === 'function' ? src.loadRecords() : []);
        const found = rows.some(r => {
          const rSku = String(r.sku || '').trim().toLowerCase();
          const rName = String(r.name || r.dish || '').trim().toLowerCase();
          if (sku && rSku) return rSku === sku.toLowerCase();
          if (!sku && name && rName) return rName === name.toLowerCase();
          return false;
        });
        if (found) return { shadowed: true, uncertain: false };
      } catch {
        uncertain = true;
      }
      continue;
    }

    try {
      if (typeof src.lookupByIds === 'function' && sku) {
        const res = await src.lookupByIds([sku], context);
        if (res && res.ok && Array.isArray(res.records) && res.records.length > 0) {
          return { shadowed: true, uncertain: false };
        }
        if (!res || !res.ok) uncertain = true;
        continue;
      }
      const lookupParams = sku
        ? { sku, limit: 5 }
        : (name ? { query: name, limit: 5 } : null);
      if (!lookupParams) continue;
      const res = await src.query(lookupParams, context);
      if (!res || !res.ok) {
        uncertain = true;
        continue;
      }
      const rows = Array.isArray(res.records) ? res.records : [];
      const found = rows.some(r => {
        const rSku = String(r.sku || '').trim().toLowerCase();
        const rName = String(r.name || r.dish || '').trim().toLowerCase();
        if (sku && rSku) return rSku === sku.toLowerCase();
        if (name && rName) return rName === name.toLowerCase();
        return false;
      });
      if (found) return { shadowed: true, uncertain: false };
    } catch {
      uncertain = true;
    }
  }
  return { shadowed: false, uncertain };
}

/**
 * Reconciles candidate rows from a lower-priority source (local OR remote!)
 * against ALL higher-priority sources in paginated batches (100 for lookupByIds,
 * 10 parallel targeted checks otherwise) — NO 50-row truncation!
 * Fast-skips probes when a higher-priority source is verified EMPTY (total === 0).
 *
 * Classifies records into:
 *   - `kept`: VERIFIED unique (safe to include in confirmed lower-bound count!)
 *   - `unverified`: past MAX_RECONCILE_SAFETY (NEVER added to confirmed lower bound!)
 */
async function reconcileAgainstHigherSources(candidates = [], higherAuthorities = [], emptySourceIds = new Set(), context = {}) {
  const activeHigher = higherAuthorities.filter(h => !emptySourceIds.has(h.id));
  if (!activeHigher.length || !candidates.length) {
    return { kept: candidates, unverified: [], uncertain: false };
  }

  const MAX_RECONCILE_SAFETY = 5000;
  let uncertain = candidates.length > MAX_RECONCILE_SAFETY;
  const toCheck = candidates.slice(0, MAX_RECONCILE_SAFETY);
  const unverified = candidates.slice(MAX_RECONCILE_SAFETY);

  const shadowedSkus = new Set();
  const batchLookupSources = activeHigher.filter(s => typeof s.lookupByIds === 'function');
  const nonBatchSources = activeHigher.filter(s => typeof s.lookupByIds !== 'function');
  const failedBatchSkus = new Set();

  if (batchLookupSources.length > 0) {
    const allSkus = [...new Set(toCheck.map(r => String(r.sku || '').trim()).filter(Boolean))];
    for (let i = 0; i < allSkus.length; i += 100) {
      const chunk = allSkus.slice(i, i + 100);
      for (const rem of batchLookupSources) {
        try {
          const br = await rem.lookupByIds(chunk, context);
          if (br && br.ok && Array.isArray(br.records)) {
            for (const hit of br.records) {
              const k = String(hit.sku || '').trim().toLowerCase();
              if (k) shadowedSkus.add(k);
            }
          } else {
            uncertain = true;
            for (const sku of chunk) failedBatchSkus.add(sku.toLowerCase());
          }
        } catch {
          uncertain = true;
          for (const sku of chunk) failedBatchSkus.add(sku.toLowerCase());
        }
      }
    }
  }

  const kept = [];
  for (let i = 0; i < toCheck.length; i += 10) {
    const slice = toCheck.slice(i, i + 10);
    const results = await Promise.all(slice.map(async rec => {
      const skuLow = String(rec.sku || '').trim().toLowerCase();
      if (skuLow && shadowedSkus.has(skuLow)) return { rec, shadowed: true, uncertain: false };
      // If batched verification against a higher-priority source FAILED for this SKU,
      // classify it as UNVERIFIED rather than treating it as verified unique!
      if (skuLow && failedBatchSkus.has(skuLow)) return { rec, shadowed: false, uncertain: true, failedVerify: true };
      if (!nonBatchSources.length && skuLow) return { rec, shadowed: false, uncertain: false };
      const targets = skuLow ? nonBatchSources : activeHigher;
      if (!targets.length) return { rec, shadowed: false, uncertain: false };
      const out = await checkShadowedByHigher(rec, targets, context);
      return { rec, ...out, failedVerify: Boolean(out.uncertain) };
    }));
    for (const r of results) {
      if (r.uncertain) uncertain = true;
      if (r.shadowed) continue;
      if (r.failedVerify) unverified.push(r.rec);
      else kept.push(r.rec);
    }
  }

  return { kept, unverified, uncertain };
}

function dedupeUnavailableSources(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const src of list) {
      if (!src) continue;
      const key = `${src.label || ''}:${src.type || ''}:${src.error || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(src);
    }
  }
  return out;
}

function getVerifiedPackSize(rec, unit) {
  if (!rec || !unit) return null;
  const u = String(unit).toLowerCase();
  const fieldCandidates = u === 'box'
    ? ['unitsPerBox', 'boxSize', 'packSize', 'unitsPerPack']
    : (u === 'case'
        ? ['unitsPerCase', 'caseSize', 'packSize', 'unitsPerPack']
        : (u === 'carton'
            ? ['unitsPerCarton', 'cartonSize', 'packSize', 'unitsPerPack']
            : (u === 'bundle'
                ? ['unitsPerBundle', 'bundleSize', 'packSize', 'unitsPerPack']
                : ['packSize', 'unitsPerPack', 'itemsPerPack', 'qtyPerPack', 'packageSize'])));
  for (const f of fieldCandidates) {
    const val = Number(rec[f]);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return null;
}

function attachFreshnessNotice(text, capability, unavailableSources = [], uncertain = false) {
  if (!unavailableSources.length && !uncertain) return text;
  if (capability === 'orders' || capability === 'appointments') return text;
  const note = unavailableSources.length > 0
    ? '\n\n*Note: Our primary live data source is temporarily unavailable, so this response uses backup records and prices or availability may have changed.*'
    : '\n\n*Note: I couldn\'t verify every record against all connected sources right now, so please confirm current price and availability.*';
  return `${text}${note}`;
}

const { classifyConnector, isConnectorCloudEligible } = require('../security/privacy-policy');

function tagRecordSource(rec, conn) {
  if (!rec || typeof rec !== 'object') return rec;
  if (rec._ecSourceId) return rec;
  return {
    ...rec,
    _ecSourceId: conn.id,
    _ecSourceLabel: conn.name,
    _ecDataClassification: classifyConnector(conn),
    _ecCloudAiEnabled: isConnectorCloudEligible(conn),
    _ecCloudAllowedFields: Array.isArray(conn.cloudAllowedFields) ? conn.cloudAllowedFields : []
  };
}

function applyPostExcludeNames(rows = [], excludeNames = []) {
  if (!Array.isArray(excludeNames) || !excludeNames.length) return rows;
  return rows.filter(r => !excludeNames.some(ex => matchesExcludedEntityName(r, ex)));
}

/**
 * Unified authoritative multi-source pipeline (strict priority DESC, updatedAt DESC):
 *   Handles ALL combinations identically: Local↔Local, Local↔Remote, Remote↔Remote, 3+ sources!
 */
async function queryMergedConnectors(conns = [], params = {}, context = {}) {
  const ordered = conns.slice().sort((a, b) =>
    ((Number(b.priority) || 0) - (Number(a.priority) || 0)) ||
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  );

  // Fast indexed single-local-connector path (zero full-table iteration on large CSV/JSON/snapshot!)
  if (ordered.length === 1 && (ordered[0].type === 'json' || ordered[0].type === 'csv')) {
    const conn = ordered[0];
    const catIdx = typeof conn.getIndex === 'function' ? conn.getIndex() : null;
    if (catIdx) {
      const narrowed = catIdx.narrowCandidates(params);
      const sourceRows = narrowed !== null ? narrowed : catIdx.records;
      const pseudoConnector = { requiresCustomerAuth: false, allowedFields: [] };
      const filtered = filterRecords(sourceRows, { ...params, unbounded: true }, pseudoConnector, context);
      const finalLimit = Math.min(200, Math.max(1, Number(params.limit) || 6));
      return {
        ok: true,
        records: filtered.records.slice(0, finalLimit).map(r => tagRecordSource(r, conn)),
        totalMatched: filtered.totalMatched,
        countIsExact: true,
        freshnessStatus: 'current',
        sources: [{ label: conn.name, type: conn.type }],
        usedIds: [conn.id],
        primaryId: conn.id,
        unavailableSources: []
      };
    }
  }

  const seen = createIdentityTracker();
  const higherAuthorities = [];
  const emptySourceIds = new Set();
  const merged = []; // VERIFIED unique records ONLY (safe for guaranteed lower-bound count!)
  const unverifiedRecords = []; // Past MAX_RECONCILE_SAFETY — NEVER inflated into guaranteed minimum!
  const sources = [];
  const usedIds = [];
  const unavailableSources = [];
  let maxSingleSourceTotal = 0;
  let sourcesWithOverflow = 0;
  let uncertainOverlap = false;
  let rankingIsGlobal = true;
  let anyOk = false;

  for (let i = 0; i < ordered.length; i++) {
    const conn = ordered[i];
    const isLocal = conn.type === 'json' || conn.type === 'csv';

    if (isLocal) {
      let rawRows;
      let totalSourceSize = 0;
      try {
        const catIdx = typeof conn.getIndex === 'function' ? conn.getIndex() : null;
        if (catIdx) {
          totalSourceSize = catIdx.records.length;
          const narrowed = catIdx.narrowCandidates(params);
          rawRows = narrowed !== null ? narrowed : catIdx.records;
        } else {
          rawRows = typeof conn.loadRecords === 'function' ? conn.loadRecords() : [];
          totalSourceSize = rawRows.length;
        }
      } catch (err) {
        unavailableSources.push({ label: conn.name, type: conn.type, error: err?.message || 'load_failed' });
        uncertainOverlap = true;
        continue;
      }
      anyOk = true;
      usedIds.push(conn.id);
      sources.push({ label: conn.name, type: conn.type });

      const pseudoConnector = { requiresCustomerAuth: false, allowedFields: [] };
      const localFiltered = filterRecords(rawRows, { ...params, unbounded: true }, pseudoConnector, context).records
        .filter(rec => !seen.has(rec));

      const recCheck = higherAuthorities.length > 0
        ? await reconcileAgainstHigherSources(localFiltered, higherAuthorities, emptySourceIds, context)
        : { kept: localFiltered, unverified: [], uncertain: false };
      if (recCheck.uncertain) uncertainOverlap = true;
      if (recCheck.unverified && recCheck.unverified.length > 0) {
        unverifiedRecords.push(...recCheck.unverified.map(r => tagRecordSource(r, conn)));
      }

      for (const rec of recCheck.kept) {
        if (seen.has(rec)) continue;
        seen.add(rec);
        merged.push(tagRecordSource(rec, conn));
      }
      // CRITICAL INVARIANT: A source is ONLY empty when its FULL backing catalog has 0 records!
      // NEVER treat an empty FILTERED/INDEXED slice as an empty database!
      if (totalSourceSize === 0) emptySourceIds.add(conn.id);
      higherAuthorities.push(conn);
      continue;
    }

    // Remote connector (REST API / PostgreSQL / custom live connector)
    const remoteLimit = Math.min(200, Math.max(20, Number(params.limit) || 20));
    let res;
    try {
      res = await conn.query({ ...params, limit: remoteLimit }, context);
    } catch (err) {
      unavailableSources.push({ label: conn.name, type: conn.type, error: err?.message || 'query_failed' });
      uncertainOverlap = true;
      continue;
    }
    if (!res || !res.ok) {
      // Distinguish unsupported filter (connector healthy, lacks e.g. priceColumn/categoryColumn) from actual outage!
      // Still register as a higher authority so lower-priority records are verified via lookupByIds()!
      if (res?.error === 'unsupported_filter') {
        uncertainOverlap = true;
        higherAuthorities.push(conn);
        continue;
      }
      unavailableSources.push({ label: conn.name, type: conn.type, error: res?.error || 'unavailable' });
      uncertainOverlap = true;
      continue;
    }

    anyOk = true;
    usedIds.push(conn.id);
    if (Array.isArray(res.sources) && res.sources.length) sources.push(...res.sources);
    else sources.push({ label: conn.name, type: conn.type });

    const rows = applyPostExcludeNames(Array.isArray(res.records) ? res.records : [], params.excludeNames);
    const reportedTotal = Number(res.totalMatched);
    if (Number.isFinite(reportedTotal) && reportedTotal > maxSingleSourceTotal) {
      maxSingleSourceTotal = reportedTotal;
    }
    if (Number.isFinite(reportedTotal) && reportedTotal > rows.length) {
      sourcesWithOverflow += 1;
    }
    if (res.rankingIsGlobal === false) {
      rankingIsGlobal = false;
    }
    if (rows.length === 0 && (!Number.isFinite(reportedTotal) || reportedTotal === 0) && i + 1 < ordered.length) {
      try {
        const emptyProbe = await conn.query({ limit: 1 }, context);
        if (emptyProbe && emptyProbe.ok && Array.isArray(emptyProbe.records) && emptyProbe.records.length === 0 && (Number(emptyProbe.totalMatched) || 0) === 0) {
          emptySourceIds.add(conn.id);
        }
      } catch {
        // non-fatal
      }
    }

    // Reconcile LOWER-PRIORITY remote records against ALL higher-priority sources too (fixes Remote↔Remote!)
    const unseenRows = rows.filter(rec => !seen.has(rec));
    const recCheck = higherAuthorities.length > 0
      ? await reconcileAgainstHigherSources(unseenRows, higherAuthorities, emptySourceIds, context)
      : { kept: unseenRows, unverified: [], uncertain: false };
    if (recCheck.uncertain) uncertainOverlap = true;
    if (recCheck.unverified && recCheck.unverified.length > 0) {
      unverifiedRecords.push(...recCheck.unverified.map(r => tagRecordSource(r, conn)));
    }

    for (const rec of recCheck.kept) {
      if (seen.has(rec)) continue;
      seen.add(rec);
      merged.push(tagRecordSource(rec, conn));
    }
    higherAuthorities.push(conn);
  }

  if (!anyOk) {
    return {
      ok: false,
      records: [],
      totalMatched: 0,
      countIsExact: false,
      freshnessStatus: 'unavailable',
      sources: [],
      usedIds: [],
      unavailableSources
    };
  }

  // Global sort & limit AFTER authoritative merge!
  // NEVER sort mixed currencies by raw numerical value without conversion!
  const distinctCurrencies = getDistinctCurrencies(merged, context.defaultCurrency || 'INR');
  const mixedCurrencies = distinctCurrencies.length > 1;
  if ((params.sortBy === 'price_asc' || params.sortBy === 'price_desc') && !mixedCurrencies) {
    if (params.sortBy === 'price_asc') {
      merged.sort((a, b) => (parsePriceValue(a.price) ?? Infinity) - (parsePriceValue(b.price) ?? Infinity));
    } else {
      merged.sort((a, b) => (parsePriceValue(b.price) ?? -Infinity) - (parsePriceValue(a.price) ?? -Infinity));
    }
  } else if (params.sortBy === 'rating_desc') {
    merged.sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0));
  } else if (params.sortBy === 'battery_desc') {
    merged.sort((a, b) => (Number(b.batteryHours) || 0) - (Number(a.batteryHours) || 0));
  }

  // NEVER sum unverified overflow counts across multiple overlapping sources,
  // and NEVER count unverified reconciliation rows in the guaranteed lower bound!
  const multiplePartialOverlap = usedIds.length > 1 && sourcesWithOverflow > 0;
  const verifiedTotal = merged.length;
  const finalTotal = sourcesWithOverflow > 0
    ? Math.max(verifiedTotal, maxSingleSourceTotal)
    : verifiedTotal;
  const countIsExact = !uncertainOverlap && !multiplePartialOverlap && unverifiedRecords.length === 0;

  // For mixed-currency superlatives (e.g. cheapest/most expensive across INR + USD + EUR),
  // pick the exact winner per currency across the FULL merged array (no 50-record window cap!).
  const requestedLimit = Math.min(200, Math.max(1, Number(params.limit) || 6));
  let finalRecords;
  if (mixedCurrencies && (params.sortBy === 'price_asc' || params.sortBy === 'price_desc')) {
    const perCurrencyWinners = [];
    for (const cur of distinctCurrencies) {
      const subset = merged
        .filter(r => getRecordCurrency(r, context.defaultCurrency || 'INR') === cur && parsePriceValue(r.price) !== null)
        .sort((a, b) => params.sortBy === 'price_asc'
          ? parsePriceValue(a.price) - parsePriceValue(b.price)
          : parsePriceValue(b.price) - parsePriceValue(a.price));
      if (subset[0]) perCurrencyWinners.push(subset[0]);
    }
    finalRecords = perCurrencyWinners.length > 0 ? perCurrencyWinners : merged.slice(0, requestedLimit);
  } else {
    finalRecords = merged.slice(0, requestedLimit);
  }
  const uniqueSources = [];
  const seenSrc = new Set();
  for (const s of sources) {
    const k = `${s.label}:${s.type}`;
    if (!seenSrc.has(k)) { seenSrc.add(k); uniqueSources.push(s); }
  }

  return {
    ok: true,
    records: finalRecords,
    totalMatched: finalTotal,
    verifiedCount: verifiedTotal,
    unverifiedCount: unverifiedRecords.length,
    countIsExact,
    mixedCurrencies,
    rankingIsGlobal,
    freshnessStatus: unavailableSources.length > 0 ? 'stale_backup' : ((uncertainOverlap || unverifiedRecords.length > 0) ? 'unverified' : 'current'),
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

function extractComparisonTargets(rawMessage) {
  const s = String(rawMessage || '');
  const compMatch = s.match(/(?:is|are)\s+(.+?)\s+(?:more\s+expensive|pricier|costlier|cheaper|less\s+expensive)\s+than\s+([^?.!]+)/i)
    || s.match(/which\s+(?:is|costs)\s+(?:cheaper|less|more|pricier|more\s+expensive)[,:]?\s+(.+?)\s+or\s+([^?.!]+)/i)
    || s.match(/(?:compare\s+)?(.+?)\s+(?:and|vs\.?|versus)\s+([^?.!]+)/i);
  if (!compMatch) return [];
  const isCompareAsk = /compare|more\s+expensive|pricier|costlier|cheaper|less\s+expensive|price\s+difference|\b(?:vs\.?|versus)\b/i.test(s);
  if (!isCompareAsk) return [];
  return [compMatch[1], compMatch[2]]
    .map(p => p.trim().replace(/^(?:compare|price\s+difference\s+between)\s+/i, '').replace(/^(?:the|a|an)\s+/i, '').trim())
    .filter(p => p.length >= 2 && !/^(?:those|these|them|both|all)$/i.test(p));
}

function extractLookupPhrase(plan) {
  if (plan.sku) return plan.sku;
  if (Array.isArray(plan.purchaseItems) && plan.purchaseItems.length === 1 && plan.purchaseItems[0].phrase) {
    return plan.purchaseItems[0].phrase;
  }
  if (plan.query) return plan.query;
  const cleaned = String(plan.normalized || plan.raw || '')
    .replace(/^(?:how\s+much\s+(?:is|for)|what(?:'s|\s+is)\s+the\s+price\s+of|(?:total\s+)?(?:price|cost)\s+(?:of|for)|is|are|tell\s+me\s+about|do\s+you\s+have|show\s+me|find|check)\s+(?:the\s+|a\s+|an\s+)?/i, '')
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

function hasStrictSkuBoundary(textLow, skuLow) {
  const re = new RegExp(`(?:^|[^a-z0-9_])(${escapeRegex(skuLow)})(?:$|[^a-z0-9_])`, 'gi');
  let m;
  while ((m = re.exec(textLow)) !== null) {
    const start = m.index + m[0].indexOf(m[1]);
    if (/^\d+$/.test(skuLow)) {
      if (skuLow.length < 4) continue;
      const before = textLow.slice(Math.max(0, start - 12), start);
      if (/(?:au\$|a\$|ca\$|c\$|us\$|₹|\$|€|£|¥|rs\.?|inr|usd|eur|gbp|aud|cad|aed|dhs\.?|jpy|chf|sgd|under|below|above|over|max|min|budget)\s*$/i.test(before)) {
        continue;
      }
    }
    return { start, end: start + m[1].length };
  }
  return null;
}

function buildFreshRecordIndex(records = []) {
  const bySku = new Map();
  const byName = [];
  for (const rec of records) {
    const sku = String(rec.sku || '').trim();
    if (sku.length >= 2) bySku.set(sku.toLowerCase(), { rec, sku, skuLow: sku.toLowerCase() });
    const name = String(rec.name || rec.dish || '').trim();
    if (name.length >= 3) {
      byName.push({ rec, name, nameLow: name.toLowerCase(), len: name.length });
    }
  }
  byName.sort((a, b) => b.len - a.len);
  return { bySku, byName };
}

async function findMentionedProducts(plan, connectors, context) {
  const candidates = connectors
    .filter(c => c.enabled && (c.capability === 'products' || c.capability === 'menu'))
    .sort((a, b) => ((Number(b.priority) || 0) - (Number(a.priority) || 0)) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const occupied = []; // [[start, end], ...]
  const isOccupied = (s, e) => occupied.some(([os, oe]) => s < oe && e > os);
  const found = [];
  const unavailableSources = [];
  const seen = createIdentityTracker();
  const lookupPhrase = extractLookupPhrase(plan);

  let searchText = plan.normalized;
  if (Array.isArray(plan.excludeSpans) && plan.excludeSpans.length > 0) {
    const chars = searchText.split('');
    for (const [s, e] of plan.excludeSpans) {
      for (let i = Math.max(0, s); i < Math.min(chars.length, e); i++) chars[i] = ' ';
    }
    searchText = chars.join('');
  }
  const lowerText = searchText.toLowerCase();
  const queryTokens = [...new Set((searchText.match(/[a-z0-9][a-z0-9_-]{1,}/gi) || []).map(t => t.toLowerCase()))];

  const allIndexed = [];
  const skuMatches = [];
  for (const conn of candidates) {
    const catIdx = typeof conn.getIndex === 'function' ? conn.getIndex() : null;
    if (catIdx) {
      const skuKeys = plan.sku ? [plan.sku.toLowerCase(), ...queryTokens] : queryTokens;
      for (const key of skuKeys) {
        if (!isSafeCatalogSku(key)) continue;
        const rowIdx = catIdx.bySku.get(key);
        if (rowIdx === undefined) continue;
        catIdx.stats.skuHits += 1;
        const rec = catIdx.records[rowIdx];
        if (!rec || seen.has(rec)) continue;
        const hit = hasStrictSkuBoundary(lowerText, key);
        if (!hit || isOccupied(hit.start, hit.end)) continue;
        seen.add(rec);
        occupied.push([hit.start, hit.end]);
        skuMatches.push({ rec: tagRecordSource(rec, conn), conn, matchLen: 1000 + key.length, start: hit.start });
      }

      const narrowedRows = catIdx.findCandidatesForText(searchText);
      for (const rec of narrowedRows) {
        if (seen.has(rec)) continue;
        const name = String(rec.name || rec.dish || '').trim();
        if (name.length < 3) continue;
        seen.add(rec);
        allIndexed.push({ rec: tagRecordSource(rec, conn), name, nameLow: name.toLowerCase(), len: name.length, conn });
      }
      continue;
    }

    let rawRows = [];
    if (conn.type === 'json' || conn.type === 'csv') {
      try { rawRows = typeof conn.loadRecords === 'function' ? conn.loadRecords() : []; } catch (err) {
        unavailableSources.push({ label: conn.name, type: conn.type, error: err?.message || 'load_failed' });
        continue;
      }
    } else {
      try {
        const compTargets = plan.asksCompare ? extractComparisonTargets(plan.raw) : [];
        if (compTargets.length >= 2) {
          const batchRes = await Promise.all(compTargets.slice(0, 4).map(t => conn.query({ query: t, limit: 5 }, context)));
          const combined = [];
          let anyOk = false;
          for (const br of batchRes) {
            if (br && br.ok && Array.isArray(br.records)) {
              anyOk = true;
              combined.push(...br.records);
            }
          }
          if (anyOk) rawRows = combined;
          else unavailableSources.push({ label: conn.name, type: conn.type, error: batchRes[0]?.error || 'unavailable' });
        } else {
          let res = await conn.query({ query: lookupPhrase, limit: 20 }, context);
          if (res && res.ok && (!res.records || res.records.length === 0)) {
            const singPhrase = String(lookupPhrase || '').trim().replace(/\S+$/, w => singularize(w));
            if (singPhrase && singPhrase.toLowerCase() !== String(lookupPhrase || '').trim().toLowerCase()) {
              const retryRes = await conn.query({ query: singPhrase, limit: 20 }, context);
              if (retryRes && retryRes.ok) res = retryRes;
            }
          }
          if (res && res.ok) rawRows = res.records || [];
          else if (res?.error !== 'unsupported_filter') {
            unavailableSources.push({ label: conn.name, type: conn.type, error: res?.error || 'unavailable' });
          }
        }
      } catch (err) {
        unavailableSources.push({ label: conn.name, type: conn.type, error: err?.message || 'query_failed' });
        continue;
      }
    }
    const idx = buildFreshRecordIndex(rawRows);

    if (plan.sku && idx.bySku.has(plan.sku.toLowerCase())) {
      const entry = idx.bySku.get(plan.sku.toLowerCase());
      if (!seen.has(entry.rec)) {
        const hit = hasStrictSkuBoundary(lowerText, entry.skuLow);
        seen.add(entry.rec);
        if (hit) occupied.push([hit.start, hit.end]);
        skuMatches.push({ rec: tagRecordSource(entry.rec, conn), conn, matchLen: 1000 + entry.skuLow.length, start: hit ? hit.start : 0 });
      }
    }

    for (const entry of idx.bySku.values()) {
      if (!isSafeCatalogSku(entry.sku)) continue;
      const hit = hasStrictSkuBoundary(lowerText, entry.skuLow);
      if (!hit || isOccupied(hit.start, hit.end)) continue;
      if (seen.has(entry.rec)) continue;
      seen.add(entry.rec);
      occupied.push([hit.start, hit.end]);
      skuMatches.push({ rec: tagRecordSource(entry.rec, conn), conn, matchLen: 1000 + entry.skuLow.length, start: hit.start });
    }

    for (const item of idx.byName) {
      if (seen.has(item.rec)) continue;
      seen.add(item.rec);
      allIndexed.push({ ...item, rec: tagRecordSource(item.rec, conn), conn });
    }
  }

  found.push(...skuMatches);

  const groupedByName = new Map();
  for (const item of allIndexed) {
    if (!groupedByName.has(item.nameLow)) groupedByName.set(item.nameLow, []);
    groupedByName.get(item.nameLow).push(item);
  }
  const orderedGroups = [...groupedByName.entries()].sort((a, b) => b[0].length - a[0].length);
  for (const [nameLow, items] of orderedGroups) {
    // Allow optional trailing plural "s" (e.g. "6 Orbit Lamps" matches "Orbit Lamp"!)
    const spans = findNonOverlappingSpans(lowerText, nameLow);
    const pluralSpans = spans.length ? spans : (nameLow.endsWith('s') ? [] : findNonOverlappingSpans(lowerText, `${nameLow}s`));
    for (const [s, e] of pluralSpans) {
      if (isOccupied(s, e)) continue;
      const trailing = searchText.slice(e);
      if (VARIANT_MODIFIER_RE.test(trailing)) continue;
      occupied.push([s, e]);
      for (const item of items) {
        found.push({ rec: item.rec, conn: item.conn, matchLen: item.len, start: s });
      }
      break;
    }
  }

  const sorted = found.sort((a, b) => a.start - b.start);
  sorted.unavailableSources = unavailableSources;
  return sorted;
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

  // Handle explicit "start over" / "remove all items" / "clear quote" reset (clears any active quotation!)
  const isClearQuotePhrase = /^(?:cancel|clear|reset|empty|delete|remove|drop)\s+(?:all\s+(?:the\s+)?(?:items?|products?|things?)|everything|(?:my\s+|the\s+)?(?:quote|quotation|order|cart|list))(?:\s+please)?[.!?\s]*$/i.test(plan.raw);
  if (plan.asksReset || isClearQuotePhrase) {
    return {
      handled: true,
      answer: isClearQuotePhrase
        ? 'Cleared your estimated quotation. Let me know if you want to start a new one.'
        : 'Cleared your previous filters. What would you like to look for?',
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
        quotationState: null,
        quotationCleared: isClearQuotePhrase,
        lastRecords: []
      }
    };
  }

  // Handle contradictory filters BEFORE any database execution
  // (e.g. "Products under INR 300 and over INR 500" -> friendly clarification!)
  if (plan.contradiction && plan.contradiction.contradictory) {
    return {
      handled: true,
      answer: plan.contradiction.message,
      cards: [],
      toolUsed: 'constraint_validator',
      records: [],
      sources: [],
      interpretationState: 'unsupported_constraint',
      scopeStatus: 'clarification',
      contradiction: plan.contradiction,
      matched: true,
      intent: 'clarification'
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
      const source = orderConns[0];
      let res;
      try {
        res = await source.query({ orderId: plan.orderId, query: '', limit: 5 }, context);
      } catch (err) {
        if (!String(err.message).startsWith('UNSUPPORTED_FILTER:')) throw err;
        res = { ok: false, error: 'configuration_required' };
      }
      if (!res.ok && res.error === 'configuration_required') {
        return { handled: true, answer: 'Order lookup is unavailable right now. Please contact the store for help.',
          cards: [], records: [], sources: [], matched: true, intent: 'orders', isSensitive: true };
      }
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
        const rows = res.records.map(row => source.orderIdColumn && row[source.orderIdColumn] != null
          ? { ...row, orderId: row[source.orderIdColumn] } : row);
        const composed = composeRecordsReply(rows, { ...plan, capability: 'orders' });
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

  // 1b. Follow-up remaining-stock question ("How many are left?")
  if (plan.asksRemainingStock && !plan.hasExplicitCategory && prevState?.selectedProduct) {
    const sp = prevState.selectedProduct;
    const prevUnavail = dedupeUnavailableSources(prevState?.unavailableSources);
    const prevUncertain = prevState?.freshnessStatus === 'unverified';
    const isStale = prevUnavail.length > 0 || prevUncertain;
    const stockNum = getNumericStockOrNull(sp);
    const spName = sp.name || sp.dish || 'that item';
    const answer = stockNum !== null
      ? (isStale
          ? `According to backup records, **${spName}** was last listed with **${stockNum}** unit${stockNum === 1 ? '' : 's'} left. Live availability cannot be confirmed right now.`
          : (stockNum > 0
              ? `We currently have **${stockNum}** unit${stockNum === 1 ? '' : 's'} of **${spName}** left in stock.`
              : `**${spName}** is currently **out of stock** (0 units left).`))
      : `I don't have an exact remaining unit count listed for **${spName}**.`;
    return {
      handled: true,
      answer: attachFreshnessNotice(answer, prevState?.capability || 'products', prevUnavail, prevUncertain),
      cards: [],
      toolUsed: prevState.connectorId || 'context',
      records: [sp],
      sources: sp._ecSourceLabel ? [{ label: sp._ecSourceLabel, type: 'catalog' }] : [],
      unavailableSources: prevUnavail,
      freshnessStatus: prevUnavail.length ? 'stale_backup' : (prevUncertain ? 'unverified' : 'current'),
      matched: true,
      intent: 'inventory',
      nextQueryState: prevState
    };
  }

  // 1c. Multi-product purchase, subtotal & multi-turn quotation requests
  // Supports both initial lists ("How much for 2 Desk Fans and 1 Table Fan?")
  // and follow-up edits ("Actually make it 3 Desk Fans.", "Remove Table Fan.").
  // Always refreshes prices & stock from live connectors — never caches stale totals!
  const hasBaseMultiOrPartial = Array.isArray(plan.purchaseItems) && (
    plan.purchaseItems.length >= 2 ||
    (plan.purchaseItems.length >= 1 && Array.isArray(plan.purchaseUnresolved) && plan.purchaseUnresolved.length > 0) ||
    (plan.purchaseItems.length >= 1 && Array.isArray(plan.purchaseOps) && plan.purchaseOps.length > 0)
  );
  const activeQuoteItems = Array.isArray(prevState?.quotationState?.items) ? prevState.quotationState.items : [];
  const QUOTATION_RECAP_RE = /\b(?:what(?:'s|\s+is)\s+(?:my\s+|the\s+)?(?:current\s+)?(?:total|estimate|quote|quotation|cart|list)(?:\s+now)?|how\s+much\s+(?:is\s+(?:the\s+|my\s+)?total(?:\s+now)?|altogether|in\s+total|will\s+(?:everything|it\s+all)\s+cost|now)|show\s+(?:my\s+)?(?:estimate|quote|quotation|cart|total)|current\s+(?:total|estimate|cart))\b/i;
  const isQuotationRecapPhrase = QUOTATION_RECAP_RE.test(plan.raw);
  if (activeQuoteItems.length === 0 && prevState?.quotationCleared === true && isQuotationRecapPhrase) {
    return {
      handled: true,
      answer: 'Your quotation is empty. Add a product to calculate a new total.',
      cards: [],
      toolUsed: 'context',
      records: [],
      sources: [],
      matched: true,
      intent: 'quotation_empty',
      nextQueryState: {
        ...prevState,
        quotationState: null,
        quotationCleared: true,
        lastRecords: []
      }
    };
  }
  const isQuotationRecapAsk = activeQuoteItems.length > 0 && isQuotationRecapPhrase;
  const isBudgetRefinementOnly = !isQuotationRecapAsk && /\b(?:under|below|above|over|between|cheaper|more\s+expensive|budget)\b/i.test(plan.raw);
  const startsWithAddOp = !hasBaseMultiOrPartial && activeQuoteItems.length === 0 && /^(?:also\s+add|add|also\s+include|include)\s+/i.test(plan.raw);
  const standaloneQuote = (!hasBaseMultiOrPartial && !isQuotationRecapAsk && !isBudgetRefinementOnly && (activeQuoteItems.length > 0 || startsWithAddOp))
    ? extractQuotationOps(plan.raw)
    : { ops: [], cancel: false, unresolved: [] };
  const isFollowUpQuoteEdit = !hasBaseMultiOrPartial && (
    (activeQuoteItems.length > 0 && (isQuotationRecapAsk || standaloneQuote.ops.length > 0 || standaloneQuote.unresolved.length > 0)) ||
    (startsWithAddOp && standaloneQuote.ops.some(o => o.op === 'add'))
  );
  const hasMultiOrPartialPurchase = hasBaseMultiOrPartial || isFollowUpQuoteEdit;

  if (hasMultiOrPartialPurchase) {
    const effectiveItems = isFollowUpQuoteEdit
      ? activeQuoteItems.map(it => ({ quantity: it.quantity, phrase: it.sku || it.name, ...(it.unit ? { unit: it.unit } : {}) }))
      : plan.purchaseItems;
    const effectiveOps = isFollowUpQuoteEdit ? standaloneQuote.ops : (Array.isArray(plan.purchaseOps) ? plan.purchaseOps : []);
    const effectiveUnresolved = isFollowUpQuoteEdit ? standaloneQuote.unresolved : (Array.isArray(plan.purchaseUnresolved) ? plan.purchaseUnresolved : []);
    const asksBuy = /\b(?:can\s+i\s+(?:buy|order|purchase|get)|i\s+(?:want|need)\s+to\s+(?:buy|order)|available|stock)\b/i.test(plan.raw);
    const lines = [];
    const matchedRecs = [];
    const usedSrcs = [];
    const seenSrc = new Set();
    let allUnavailable = [];
    const aggregated = new Map(); // stable key -> { rec, qty, name }
    const unresolvedSegments = [...effectiveUnresolved];
    let allAvailable = unresolvedSegments.length === 0;
    let allHaveKnownPrice = unresolvedSegments.length === 0;
    let hasInvalidQty = false;
    let hasUnverifiedUnit = false;
    const currencies = new Set();
    let grandTotal = 0;

    for (const seg of unresolvedSegments) {
      lines.push(`- **"${seg}"** — could not identify product or quantity; please clarify.`);
    }

    for (const item of effectiveItems) {
      if (item.quantity <= 0) {
        hasInvalidQty = true;
        allAvailable = false;
        allHaveKnownPrice = false;
        lines.push(`- **${item.quantity} × ${item.phrase}** — please specify a quantity of at least **1**.`);
        continue;
      }
      const subPlan = { ...plan, normalized: item.phrase, raw: item.phrase, query: item.phrase, sku: null, purchaseItems: [], purchaseUnresolved: [] };
      const hits = await findMentionedProducts(subPlan, connectors, context);
      if (Array.isArray(hits.unavailableSources) && hits.unavailableSources.length) {
        allUnavailable = dedupeUnavailableSources(allUnavailable, hits.unavailableSources);
      }
      if (hits.length === 0) {
        allAvailable = false;
        allHaveKnownPrice = false;
        lines.push(`- **${item.quantity} × ${item.phrase}** — not found in catalog.`);
        continue;
      }
      if (hits.length > 1) {
        allAvailable = false;
        allHaveKnownPrice = false;
        const opts = hits.slice(0, 3).map(h => h.rec.sku ? `SKU \`${h.rec.sku}\`` : h.rec.name).join(', ');
        lines.push(`- **${item.quantity} × ${item.phrase}** — multiple matching items (${opts}); please specify the SKU or separate them clearly.`);
        continue;
      }
      const { rec, conn } = hits[0];
      const sk = `${conn.name}:${conn.type}`;
      if (!seenSrc.has(sk)) { seenSrc.add(sk); usedSrcs.push({ label: conn.name, type: conn.type }); }
      const itemName = rec.name || rec.dish || item.phrase;
      let effectiveQty = item.quantity;
      if (item.unit) {
        const packSize = getVerifiedPackSize(rec, item.unit);
        if (packSize === null) {
          hasUnverifiedUnit = true;
          allAvailable = false;
          allHaveKnownPrice = false;
          lines.push(`- **${item.quantity} ${item.unit}${item.quantity === 1 ? '' : 's'} of ${itemName}** — I don't have verified pack-size information (units per ${item.unit}) for this item, so please clarify the number of individual units.`);
          continue;
        }
        effectiveQty = item.quantity * packSize;
      }
      const skuKey = String(rec.sku || '').trim().toLowerCase();
      const nameKey = String(rec.name || rec.dish || '').trim().toLowerCase();
      const idKey = skuKey ? `sku:${skuKey}` : (nameKey ? `name:${nameKey}` : `id:${String(rec.id || item.phrase).toLowerCase()}`);
      if (aggregated.has(idKey)) {
        aggregated.get(idKey).qty += effectiveQty;
      } else {
        aggregated.set(idKey, { rec, qty: effectiveQty, name: itemName });
        matchedRecs.push(rec);
      }
    }

    // Apply explicit purchase corrections (replace quantity / add / remove) AFTER SKU resolution!
    const purchaseOps = effectiveOps;
    for (const op of purchaseOps) {
      if (op.op === 'replace' || op.op === 'add') {
        if (op.quantity <= 0) {
          hasInvalidQty = true;
          allAvailable = false;
          allHaveKnownPrice = false;
          lines.push(`- **${op.quantity} × ${op.phrase}** — please specify a quantity of at least **1**.`);
          continue;
        }
        const subPlan = { ...plan, normalized: op.phrase, raw: op.phrase, query: op.phrase, sku: null, purchaseItems: [], purchaseOps: [], purchaseUnresolved: [] };
        const hits = await findMentionedProducts(subPlan, connectors, context);
        if (Array.isArray(hits.unavailableSources) && hits.unavailableSources.length) {
          allUnavailable = dedupeUnavailableSources(allUnavailable, hits.unavailableSources);
        }
        if (hits.length !== 1) {
          allAvailable = false;
          allHaveKnownPrice = false;
          lines.push(`- **Correction for "${op.phrase}"** — could not uniquely identify the product; please clarify.`);
          continue;
        }
        const { rec, conn } = hits[0];
        const itemName = rec.name || rec.dish || op.phrase;
        let effectiveQty = op.quantity;
        if (op.unit) {
          const packSize = getVerifiedPackSize(rec, op.unit);
          if (packSize === null) {
            hasUnverifiedUnit = true;
            allAvailable = false;
            allHaveKnownPrice = false;
            lines.push(`- **${op.quantity} ${op.unit}${op.quantity === 1 ? '' : 's'} of ${itemName}** — I don't have verified pack-size information (units per ${op.unit}) for this item, so please clarify the number of individual units.`);
            continue;
          }
          effectiveQty = op.quantity * packSize;
        }
        const skuKey = String(rec.sku || '').trim().toLowerCase();
        const nameKey = String(rec.name || rec.dish || '').trim().toLowerCase();
        const idKey = skuKey ? `sku:${skuKey}` : (nameKey ? `name:${nameKey}` : `id:${String(rec.id || op.phrase).toLowerCase()}`);
        const sk = `${conn.name}:${conn.type}`;
        if (!seenSrc.has(sk)) { seenSrc.add(sk); usedSrcs.push({ label: conn.name, type: conn.type }); }
        if (aggregated.has(idKey)) {
          if (op.op === 'add') aggregated.get(idKey).qty += effectiveQty;
          else aggregated.get(idKey).qty = effectiveQty;
        } else {
          aggregated.set(idKey, { rec, qty: effectiveQty, name: itemName });
          matchedRecs.push(rec);
        }
      } else if (op.op === 'subtract') {
        if (op.quantity <= 0) {
          hasInvalidQty = true;
          allAvailable = false;
          allHaveKnownPrice = false;
          lines.push(`- **Remove ${op.quantity} × ${op.phrase}** — please specify a quantity of at least **1**.`);
          continue;
        }
        const subPlan = { ...plan, normalized: op.phrase, raw: op.phrase, query: op.phrase, sku: null, purchaseItems: [], purchaseOps: [], purchaseUnresolved: [] };
        const hits = await findMentionedProducts(subPlan, connectors, context);
        if (hits.length !== 1) {
          allAvailable = false;
          allHaveKnownPrice = false;
          lines.push(`- **Removal of ${op.quantity} × "${op.phrase}"** — could not uniquely identify the product; please clarify.`);
          continue;
        }
        const { rec } = hits[0];
        const skuKey = String(rec.sku || '').trim().toLowerCase();
        const nameKey = String(rec.name || rec.dish || '').trim().toLowerCase();
        const idKey = skuKey ? `sku:${skuKey}` : (nameKey ? `name:${nameKey}` : `id:${String(rec.id || op.phrase).toLowerCase()}`);
        if (!aggregated.has(idKey)) {
          allAvailable = false;
          allHaveKnownPrice = false;
          lines.push(`- **Removal of ${op.quantity} × "${rec.name || op.phrase}"** — that item wasn't in your quotation; please clarify.`);
          continue;
        }
        const entry = aggregated.get(idKey);
        if (op.quantity > entry.qty) {
          allAvailable = false;
          allHaveKnownPrice = false;
          lines.push(`- **Removal of ${op.quantity} × ${entry.name}** — you only have **${entry.qty}** in your quotation; please clarify.`);
          continue;
        }
        entry.qty -= op.quantity;
        if (entry.qty === 0) {
          aggregated.delete(idKey);
          const rmIdx = matchedRecs.findIndex(r => r === rec);
          if (rmIdx >= 0) matchedRecs.splice(rmIdx, 1);
        }
      } else if (op.op === 'remove') {
        const subPlan = { ...plan, normalized: op.phrase, raw: op.phrase, query: op.phrase, sku: null, purchaseItems: [], purchaseOps: [], purchaseUnresolved: [] };
        const hits = await findMentionedProducts(subPlan, connectors, context);
        if (hits.length !== 1) {
          allAvailable = false;
          allHaveKnownPrice = false;
          lines.push(`- **Removal of "${op.phrase}"** — could not uniquely identify the product; please clarify.`);
          continue;
        }
        const { rec } = hits[0];
        const skuKey = String(rec.sku || '').trim().toLowerCase();
        const nameKey = String(rec.name || rec.dish || '').trim().toLowerCase();
        const idKey = skuKey ? `sku:${skuKey}` : (nameKey ? `name:${nameKey}` : `id:${String(rec.id || op.phrase).toLowerCase()}`);
        if (aggregated.has(idKey)) {
          aggregated.delete(idKey);
          const rmIdx = matchedRecs.findIndex(r => r === rec);
          if (rmIdx >= 0) matchedRecs.splice(rmIdx, 1);
        } else {
          allAvailable = false;
          allHaveKnownPrice = false;
          lines.push(`- **Removal of "${rec.name || op.phrase}"** — that item wasn't in your request; please clarify your order.`);
        }
      }
    }

    const isBackup = allUnavailable.length > 0;
    if (isBackup) allAvailable = false;

    // Check aggregate inventory & calculate totals ONCE per unique resolved SKU/product!
    for (const entry of aggregated.values()) {
      const { rec, qty, name } = entry;
      const stockNum = getNumericStockOrNull(rec);
      const unitPrice = parsePriceValue(rec.price);
      const cur = getRecordCurrency(rec, 'INR');
      if (unitPrice !== null) {
        const sub = unitPrice * qty;
        currencies.add(cur);
        grandTotal += sub;
        if (stockNum === null) {
          allAvailable = false;
          lines.push(`- **${qty} × ${name}** — **${formatMoney(sub, cur)}** (${formatMoney(unitPrice, cur)} each) · quantity availability unconfirmed.`);
        } else if (isBackup) {
          lines.push(`- **${qty} × ${name}** — **${formatMoney(sub, cur)}** (${formatMoney(unitPrice, cur)} each) · backup record shows ${stockNum} in stock; live availability unconfirmed.`);
        } else if (stockNum <= 0) {
          allAvailable = false;
          lines.push(`- **${qty} × ${name}** — currently **out of stock** (0 available; unit price ${formatMoney(unitPrice, cur)}).`);
        } else if (qty > stockNum) {
          allAvailable = false;
          lines.push(`- **${qty} × ${name}** — only **${stockNum}** left in stock (insufficient for ${qty}; unit price ${formatMoney(unitPrice, cur)}).`);
        } else {
          lines.push(`- **${qty} × ${name}** — **${formatMoney(sub, cur)}** (${stockNum} in stock — available).`);
        }
      } else {
        allHaveKnownPrice = false;
        if (stockNum === null) {
          allAvailable = false;
          lines.push(`- **${qty} × ${name}** — price and quantity availability unconfirmed.`);
        } else if (isBackup) {
          lines.push(`- **${qty} × ${name}** — backup record shows ${stockNum} in stock; live availability and price unconfirmed.`);
        } else if (qty > stockNum) {
          allAvailable = false;
          lines.push(`- **${qty} × ${name}** — only **${stockNum}** left in stock (price unconfirmed).`);
        } else {
          lines.push(`- **${qty} × ${name}** — ${stockNum} in stock (price unconfirmed).`);
        }
      }
    }

    if (matchedRecs.length > 0 || unresolvedSegments.length > 0 || hasInvalidQty || hasUnverifiedUnit || lines.length > 0 || isFollowUpQuoteEdit) {
      if (aggregated.size > MAX_QUOTATION_ITEMS) {
        return {
          handled: true,
          answer: `Your quotation includes **${aggregated.size}** distinct items, which exceeds the single-quotation limit of **${MAX_QUOTATION_ITEMS}** items. Please split it into smaller quotations so nothing is left out.`,
          cards: [],
          toolUsed: 'multi_purchase',
          records: [],
          sources: usedSrcs,
          unavailableSources: allUnavailable,
          freshnessStatus: isBackup ? 'stale_backup' : 'current',
          matched: true,
          intent: 'clarification',
          nextQueryState: { ...prevState, lastRecords: [], selectedProduct: null, unavailableSources: allUnavailable, freshnessStatus: isBackup ? 'stale_backup' : 'current' }
        };
      }
      if (aggregated.size === 0 && unresolvedSegments.length === 0 && !hasInvalidQty && !hasUnverifiedUnit) {
        return {
          handled: true,
          answer: 'Your estimated quotation is now empty. Let me know what items you would like to price next.',
          cards: [],
          toolUsed: 'multi_purchase',
          records: [],
          sources: usedSrcs,
          unavailableSources: allUnavailable,
          freshnessStatus: isBackup ? 'stale_backup' : 'current',
          matched: true,
          intent: 'purchase_availability',
          nextQueryState: { ...prevState, lastRecords: [], selectedProduct: null, quotationState: null, quotationCleared: true, unavailableSources: allUnavailable, freshnessStatus: isBackup ? 'stale_backup' : 'current' }
        };
      }
      const nextQuoteState = (aggregated.size > 0 && unresolvedSegments.length === 0 && !hasInvalidQty && !hasUnverifiedUnit)
        ? {
            items: [...aggregated.entries()].map(([key, entry]) => ({
              key,
              sku: entry.rec.sku ? String(entry.rec.sku) : null,
              name: entry.name,
              quantity: entry.qty
            }))
          }
        : (prevState?.quotationState || null);
      let summary = '';
      if (unresolvedSegments.length > 0 || hasInvalidQty || hasUnverifiedUnit || !allHaveKnownPrice) {
        summary = '\n\nI cannot calculate a complete order total or confirm the full order until all requested items, units, and valid quantities are resolved.';
      } else if (currencies.size > 1) {
        summary = `\n\nItems use different currencies (${[...currencies].join(', ')}), so a combined total cannot be calculated without currency conversion.`;
      } else if (currencies.size === 1) {
        const onlyCur = [...currencies][0];
        if (isBackup) {
          summary = `\n\nEstimated total from backup records: **${formatMoney(grandTotal, onlyCur)}** (live prices and inventory cannot be confirmed right now).`;
        } else {
          summary = allAvailable
            ? `\n\nEstimated total for the complete order: **${formatMoney(grandTotal, onlyCur)}** *(estimated quotation only — not a placed order)*.`
            : `\n\nI cannot confirm the complete order right now because one or more items are unavailable, short on stock, or unconfirmed.`;
        }
      } else if (!allAvailable && asksBuy) {
        summary = '\n\nI cannot confirm the complete order right now.';
      }
      if (plan.requestedCurrency && [...currencies].some(c => c !== plan.requestedCurrency)) {
        const shownCurs = [...currencies].join(', ') || 'INR';
        summary += `\n\n*Note: Automatic currency conversion to ${plan.requestedCurrency} isn't configured, so amounts above are shown in ${shownCurs} (unconverted).*`;
      }
      const freshnessStatus = isBackup ? 'stale_backup' : 'current';
      return {
        handled: true,
        answer: attachFreshnessNotice(`Here is the check for your requested items:\n\n${lines.join('\n')}${summary}`, 'products', allUnavailable, false),
        cards: [],
        toolUsed: 'multi_purchase',
        records: matchedRecs,
        sources: usedSrcs,
        unavailableSources: allUnavailable,
        freshnessStatus,
        matched: true,
        intent: 'purchase_availability',
        nextQueryState: { ...prevState, lastRecords: matchedRecs, selectedProduct: null, quotationState: nextQuoteState, unavailableSources: allUnavailable, freshnessStatus }
      };
    }
  }

  // 2. Compare products ("Compare X and Y") & comparative arithmetic ("Is X more expensive than Y?")
  if (plan.asksCompare || plan.asksComparative) {
    const mentioned = await findMentionedProducts(plan, connectors, context);
    const cmpUnavail = dedupeUnavailableSources(mentioned.unavailableSources);
    const cmpFreshness = cmpUnavail.length ? 'stale_backup' : 'current';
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
      if (plan.asksComparative) {
        const a = recs[0];
        const b = recs[1];
        const aName = a.name || a.dish || 'Item A';
        const bName = b.name || b.dish || 'Item B';
        const aCur = getRecordCurrency(a, 'INR');
        const bCur = getRecordCurrency(b, 'INR');
        const aPrice = parsePriceValue(a.price);
        const bPrice = parsePriceValue(b.price);
        let answer;
        if (aPrice === null || bPrice === null) {
          answer = `I don't have confirmed prices for both **${aName}** and **${bName}** to compare them.`;
        } else if (aCur !== bCur) {
          answer = `**${aName}** is **${formatMoney(aPrice, aCur)}** (${aCur}) and **${bName}** is **${formatMoney(bPrice, bCur)}** (${bCur}). Automatic currency conversion isn't configured, so I can't compare them directly.`;
        } else {
          const diff = Math.abs(aPrice - bPrice);
          const asksMore = /\b(?:more\s+expensive|pricier|costlier|more)\b/i.test(plan.raw);
          if (aPrice === bPrice) {
            answer = `Both **${aName}** and **${bName}** cost the same: **${formatMoney(aPrice, aCur)}**.`;
          } else {
            const isAGreater = aPrice > bPrice;
            const yesNo = asksMore ? (isAGreater ? 'Yes.' : 'No.') : (isAGreater ? 'No.' : 'Yes.');
            const rel = isAGreater ? 'more expensive' : 'cheaper';
            answer = `${yesNo} **${aName}** costs **${formatMoney(aPrice, aCur)}**, while **${bName}** costs **${formatMoney(bPrice, bCur)}**. **${aName}** is **${formatMoney(diff, aCur)}** ${rel}.`;
          }
        }
        return {
          handled: true,
          answer: attachFreshnessNotice(answer, mentioned[0].conn.capability, cmpUnavail, false),
          cards: [],
          toolUsed: mentioned[0].conn.id,
          records: recs.slice(0, 2),
          sources: uniqueSources,
          unavailableSources: cmpUnavail,
          freshnessStatus: cmpFreshness,
          matched: true,
          intent: 'compare',
          nextQueryState: {
            ...prevState,
            capability: mentioned[0].conn.capability,
            connectorId: mentioned[0].conn.id,
            lastRecords: recs.slice(0, 2),
            selectedProduct: null,
            unavailableSources: cmpUnavail,
            freshnessStatus: cmpFreshness
          }
        };
      }
      return {
        handled: true,
        answer: attachFreshnessNotice(composeComparisonReply(recs), mentioned[0].conn.capability, cmpUnavail, false),
        cards: [],
        toolUsed: mentioned[0].conn.id,
        records: recs,
        sources: uniqueSources,
        unavailableSources: cmpUnavail,
        freshnessStatus: cmpFreshness,
        matched: true,
        intent: 'compare',
        nextQueryState: {
          ...prevState,
          capability: mentioned[0].conn.capability,
          connectorId: mentioned[0].conn.id,
          lastRecords: recs,
          selectedProduct: null,
          unavailableSources: cmpUnavail,
          freshnessStatus: cmpFreshness
        }
      };
    }
    const missingTarget = extractMissingComparisonTarget(plan.raw, mentioned.map(m => m.rec.name || m.rec.dish));
    if (missingTarget) {
      const foundLabel = mentioned.length === 1 ? ` to compare with **${mentioned[0].rec.name || mentioned[0].rec.dish}**` : '';
      return {
        handled: true,
        answer: attachFreshnessNotice(`I couldn't find **${missingTarget}** in the catalog${foundLabel}. Please double-check the product name or model number.`, 'products', cmpUnavail, false),
        cards: [],
        toolUsed: 'compare_missing',
        records: [],
        sources: mentioned.length === 1 ? [{ label: mentioned[0].conn.name, type: mentioned[0].conn.type }] : [],
        unavailableSources: cmpUnavail,
        freshnessStatus: cmpFreshness,
        matched: true,
        intent: 'product_not_found'
      };
    }
    if (prevState && Array.isArray(prevState.lastRecords) && prevState.lastRecords.length >= 2) {
      const prevUnavail = dedupeUnavailableSources(prevState.unavailableSources);
      const prevUncertain = prevState.freshnessStatus === 'unverified';
      return {
        handled: true,
        answer: attachFreshnessNotice(composeComparisonReply(prevState.lastRecords), prevState.capability || 'products', prevUnavail, prevUncertain),
        cards: [],
        toolUsed: prevState.connectorId,
        records: prevState.lastRecords,
        sources: [],
        unavailableSources: prevUnavail,
        freshnessStatus: prevUnavail.length ? 'stale_backup' : (prevUncertain ? 'unverified' : 'current'),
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
    const attrUnavail = dedupeUnavailableSources(mentioned.unavailableSources, prevState?.unavailableSources);
    const attrUncertain = prevState?.freshnessStatus === 'unverified';
    const attrFreshness = attrUnavail.length ? 'stale_backup' : (attrUncertain ? 'unverified' : 'current');
    const resolved = resolveReferencedProduct(prevState, mentioned);
    if (resolved.status === 'ambiguous') {
      return {
        handled: true,
        answer: attachFreshnessNotice(composeClarificationReply(resolved.candidates, plan.language), 'products', attrUnavail, attrUncertain),
        cards: [],
        toolUsed: 'clarifier',
        records: [],
        sources: [],
        unavailableSources: attrUnavail,
        freshnessStatus: attrFreshness,
        matched: true,
        intent: 'clarification',
        nextQueryState: { ...prevState, pendingClarification: resolved.candidates.map(c => (c.rec || c).name), unavailableSources: attrUnavail, freshnessStatus: attrFreshness }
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
        answer: attachFreshnessNotice(reply, conn?.capability || 'products', attrUnavail, attrUncertain),
        cards: composeRecordsReply([rec], { ...plan, capability: conn?.capability || 'products' }).cards,
        toolUsed: conn?.id || 'context',
        records: [rec],
        sources: conn ? [{ label: conn.name, type: conn.type }] : [],
        unavailableSources: attrUnavail,
        freshnessStatus: attrFreshness,
        matched: true,
        intent: plan.color || plan.size ? 'attribute_check' : 'product_followup',
        nextQueryState: {
          ...prevState,
          connectorId: conn?.id || prevState?.connectorId,
          capability: conn?.capability || prevState?.capability,
          selectedProduct: rec,
          lastRecords: [rec],
          unavailableSources: attrUnavail,
          freshnessStatus: attrFreshness
        }
      };
    }
  }

  // 4. Exact product/dish mention or SKU lookup (always returns exact price/stock honestly!)
  // Aggregation queries (`Total stock of Bolt Pack`, `Minimum price of Bolt Pack`, `Total price of Nut Pack and Washer Pack`)
  // route directly to Section 4b so entity scope is preserved and database-side aggregation executes.
  // Quantity-aware purchase quotes (`Total price of 2 Nut Packs`) have `plan.aggregateOp === null` and stay here.
  const hasExclusionOrPluralList = Boolean(plan.excludeNames?.length || plan.excludeKeywords?.length || plan.excludeCategory?.length);
  const hasActiveRangeOrStatusFilter = Boolean(plan.minPrice !== null || plan.maxPrice !== null || (plan.availabilityStatus && plan.availabilityStatus !== 'any'));
  if (!plan.isFollowUp && !hasExclusionOrPluralList && !plan.aggregateOp) {
    let mentioned = await findMentionedProducts(plan, connectors, context);
    const unavail = mentioned.unavailableSources || [];
    // Apply active price/availability constraints when multiple same-name SKUs match
    // (e.g. "Show Metro Lamp under 700" returns ONLY AA-002 ₹599, not AA-001 ₹999!)
    if (mentioned.length > 1 && hasActiveRangeOrStatusFilter) {
      const constrained = mentioned.filter(m => {
        if (!matchesPriceBounds(m.rec.price, {
          minPrice: plan.minPrice,
          maxPrice: plan.maxPrice,
          minPriceInclusive: plan.minPriceInclusive,
          maxPriceInclusive: plan.maxPriceInclusive
        })) return false;
        if (plan.availabilityStatus && plan.availabilityStatus !== 'any') {
          if (getRecordAvailabilityStatus(m.rec) !== plan.availabilityStatus) return false;
        }
        return true;
      });
      if (constrained.length > 0) mentioned = constrained;
    }
    if (mentioned.length === 0) {
      const explicitNamedAsk = plan.raw.match(/(?:how\s+much\s+is|price\s+of|cost\s+of|is)\s+(?:the\s+)?([a-z][a-z0-9\s-]{2,40}?\s+(?:model\s+)?(?:\d+[a-z]?|pro|plus|max|ultra|mini|lite|air|se|deluxe|premium|classic|edition|standard|basic|elite|super|signature|series|v\d+))\s*(?:\?|$|in\s+stock|available)/i);
      if (explicitNamedAsk && (plan.asksPrice || plan.asksStock)) {
        const missingName = explicitNamedAsk[1].trim();
        return {
          handled: true,
          answer: `I couldn't find **${missingName}** in the catalog. Please double-check the product name or model number.`,
          cards: [],
          toolUsed: 'exact_lookup',
          records: [],
          sources: [],
          unavailableSources: unavail,
          matched: true,
          intent: 'product_not_found'
        };
      }
    }
    if (mentioned.length > 1) {
      const sameNameSet = new Set(mentioned.map(m => String(m.rec.name || m.rec.dish || '').trim().toLowerCase()));
      if (sameNameSet.size === 1) {
        const displayName = mentioned[0].rec.name || mentioned[0].rec.dish || 'item';
        const lines = mentioned.slice(0, 6).map(m => {
          const r = m.rec;
          const skuTag = r.sku ? `SKU \`${r.sku}\`` : 'variant';
          const formatted = formatMoney(r.price, r.currency || plan.currency || 'INR');
          const priceStr = formatted || 'price unconfirmed';
          const status = getRecordAvailabilityStatus(r);
          const stockNum = getNumericStockOrNull(r);
          const stockStr = stockNum !== null
            ? (stockNum > 0 ? `${stockNum} left` : 'out of stock')
            : (status === 'out_of_stock' ? 'out of stock' : (status === 'in_stock' ? 'in stock' : ''));
          return `- **${displayName}** (${skuTag}) — ${priceStr}${stockStr ? ` · ${stockStr}` : ''}`;
        });
        const answer = attachFreshnessNotice(
          `We have **${mentioned.length}** **${displayName}** options:\n\n${lines.join('\n')}\n\nWhich SKU would you like details on?`,
          'products',
          unavail,
          false
        );
        return {
          handled: true,
          answer,
          cards: [],
          toolUsed: mentioned[0].conn.id,
          records: mentioned.map(m => m.rec),
          sources: [...new Map(mentioned.map(m => [`${m.conn.name}:${m.conn.type}`, { label: m.conn.name, type: m.conn.type }])).values()],
          unavailableSources: unavail,
          matched: true,
          intent: 'clarification',
          nextQueryState: {
            ...prevState,
            capability: mentioned[0].conn.capability,
            connectorId: mentioned[0].conn.id,
            lastRecords: mentioned.map(m => m.rec),
            selectedProduct: null
          }
        };
      }
    }
    if (mentioned.length === 1) {
      const { rec, conn } = mentioned[0];
      // Quantity-based purchasing & subtotal arithmetic (handles qty <= 0, unverified packs, and outage freshness!)
      if (plan.purchaseQuantity != null) {
        const parsedItem = Array.isArray(plan.purchaseItems) ? plan.purchaseItems[0] : null;
        const unit = parsedItem?.unit || null;
        const rawQty = plan.purchaseQuantity;
        const rName = rec.name || rec.dish || 'item';
        const isBackup = unavail.length > 0;
        const stockNum = getNumericStockOrNull(rec);
        const unitPrice = parsePriceValue(rec.price);
        const cur = getRecordCurrency(rec, 'INR');
        const asksBuy = /\b(?:can\s+i\s+(?:buy|order|purchase|get)|do\s+you\s+have|available|stock)\b/i.test(plan.raw);
        let qty = rawQty;
        let qtyText;
        let packNote = '';
        if (rawQty <= 0) {
          qtyText = `Please specify a quantity of at least **1** for **${rName}**.`;
        } else if (unit) {
          const packSize = getVerifiedPackSize(rec, unit);
          if (packSize === null) {
            qtyText = `I don't have verified pack-size information (how many individual units are in one ${unit}) for **${rName}**. Please tell me how many individual units you need.`;
          } else {
            qty = rawQty * packSize;
            packNote = ` (${rawQty} ${unit}${rawQty === 1 ? '' : 's'} × ${packSize} units/${unit})`;
          }
        }
        if (!qtyText) {
          if (isBackup) {
            const backupStockNote = stockNum !== null ? `backup stock shows **${stockNum}**` : 'availability unconfirmed';
            qtyText = unitPrice !== null
              ? `According to backup records, **${qty} × ${rName}**${packNote} would be **${formatMoney(unitPrice * qty, cur)}** (${formatMoney(unitPrice, cur)} each; ${backupStockNote}). Live availability and pricing cannot be confirmed right now.`
              : `According to backup records, I cannot confirm the current price or availability of **${qty} × ${rName}**${packNote} right now.`;
          } else if (asksBuy && stockNum !== null && qty > stockNum) {
            qtyText = stockNum <= 0
              ? `Sorry, **${rName}** is currently **out of stock**, so **${qty}** units${packNote} aren't available.`
              : `Sorry, we only have **${stockNum}** unit${stockNum === 1 ? '' : 's'} of **${rName}** in stock right now, so **${qty}**${packNote} aren't available. You can order up to **${stockNum}**.`;
          } else if (stockNum === null) {
            // NEVER confirm availability for a requested quantity when numeric stock is unknown!
            qtyText = unitPrice !== null
              ? `**${qty} × ${rName}**${packNote} would cost **${formatMoney(unitPrice * qty, cur)}** (${formatMoney(unitPrice, cur)} each). I cannot currently confirm whether **${qty}** unit${qty === 1 ? '' : 's'} ${qty === 1 ? 'is' : 'are'} available.`
              : `I cannot currently confirm the price or whether **${qty}** unit${qty === 1 ? '' : 's'} of **${rName}**${packNote} ${qty === 1 ? 'is' : 'are'} available.`;
          } else if (unitPrice !== null) {
            const total = unitPrice * qty;
            const availNote = qty <= stockNum ? ` (${stockNum} in stock)` : ` (only ${stockNum} currently in stock)`;
            qtyText = asksBuy
              ? `Yes, **${qty}** unit${qty === 1 ? '' : 's'} of **${rName}**${packNote} are available${availNote}. Total: **${formatMoney(total, cur)}** (${qty} × ${formatMoney(unitPrice, cur)}).`
              : `**${qty} × ${rName}**${packNote} would be **${formatMoney(total, cur)}** (${formatMoney(unitPrice, cur)} each)${availNote}.`;
          } else {
            qtyText = `I don't have a confirmed unit price for **${rName}** to calculate the total for **${qty}**${packNote}.`;
          }
        }
        if (plan.requestedCurrency && plan.requestedCurrency !== cur) {
          qtyText += ` (Currency conversion from ${cur} to ${plan.requestedCurrency} isn't configured.)`;
        }
        const singleSkuKey = String(rec.sku || '').trim().toLowerCase();
        const singleNameKey = String(rec.name || rec.dish || '').trim().toLowerCase();
        const singleKey = singleSkuKey ? `sku:${singleSkuKey}` : (singleNameKey ? `name:${singleNameKey}` : `id:${String(rec.id || rName).toLowerCase()}`);
        const singleQuoteState = (rawQty >= 1 && (!unit || getVerifiedPackSize(rec, unit) !== null))
          ? { items: [{ key: singleKey, sku: rec.sku ? String(rec.sku) : null, name: rName, quantity: qty }] }
          : (prevState?.quotationState || null);
        return {
          handled: true,
          answer: attachFreshnessNotice(qtyText, conn.capability, unavail, false),
          cards: composeRecordsReply([rec], { ...plan, capability: conn.capability }).cards,
          toolUsed: conn.id,
          records: [rec],
          sources: [{ label: conn.name, type: conn.type }],
          unavailableSources: unavail,
          freshnessStatus: isBackup ? 'stale_backup' : 'current',
          matched: true,
          intent: asksBuy ? 'inventory' : 'product_price',
          nextQueryState: {
            ...prevState,
            capability: conn.capability,
            connectorId: conn.id,
            selectedProduct: rec,
            lastRecords: [rec],
            quotationState: singleQuoteState,
            unavailableSources: unavail,
            freshnessStatus: isBackup ? 'stale_backup' : 'current'
          }
        };
      }
      const hasAttr = Boolean(plan.color || plan.size);
      const baseReply = composeRecordsReply([rec], { ...plan, capability: conn.capability });
      const baseText = hasAttr
        ? (plan.asksPrice
            ? `${baseReply.text} ${composeAttributeCheckReply(rec, plan)}`
            : composeAttributeCheckReply(rec, plan))
        : baseReply.text;
      const text = attachFreshnessNotice(baseText, conn.capability, unavail, false);
      const cards = baseReply.cards;
      return {
        handled: true,
        answer: text,
        cards,
        toolUsed: conn.id,
        records: [rec],
        sources: [{ label: conn.name, type: conn.type }],
        unavailableSources: unavail,
        freshnessStatus: unavail.length ? 'stale_backup' : 'current',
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
          lastRecords: [rec],
          unavailableSources: unavail,
          freshnessStatus: unavail.length ? 'stale_backup' : 'current'
        }
      };
    }
  }

  // 4b. Live database-side aggregation (SUM / AVG / MIN / MAX / SUM_PRODUCT)
  // Architectural guarantee (v4.8):
  //   1. Entity recognition runs FIRST across the FULL normalized question (word-order-independent,
  //      longest-match, bounded indexed lookup — zero full-table loads!).
  //   2. Matched entity spans are MASKED before attribute/constraint extraction so
  //      "Bolt Pack XL" never emits `size: 'XL'` and "Salt and Pepper" is never split on `and`.
  //   3. One of 7 explicit interpretation states is assigned:
  //      explicit_global | resolved_entities | unresolved_entities | ambiguous_entities |
  //      unsupported_constraint | zero_matching_records | incomplete_interpretation.
  //   4. Unresolved or incomplete questions NEVER broaden into database-wide queries!
  //   5. Visitor-facing answers use plain, friendly language (no internal codes/column names/engine names).
  if (plan.aggregateOp) {
    const aggCandidates = connectors.filter(c => c.enabled !== false && typeof c.getCapabilities === 'function' && c.getCapabilities().aggregate === true);
    if (aggCandidates.length > 0) {
      const opWord = humanOpLabel(plan.aggregateOp);
      const pickTargetField = (conn, hintRaw) => {
        const hint = String(hintRaw || '').toLowerCase();
        const allowed = Array.isArray(conn.allowedFields) ? conn.allowedFields : [];
        const exact = allowed.find(f => f.toLowerCase() === hint);
        if (exact) return exact;
        if (hint === 'stock' || hint === 'total_units' || hint === 'units' || hint === 'inventory') {
          if (conn.stockColumn && allowed.includes(conn.stockColumn)) return conn.stockColumn;
          const qMatch = allowed.find(f => /^(?:total_units|stock|qty|quantity|inventory|units|on_hand|on_hand_qty|available_qty)$/i.test(f));
          if (qMatch) return qMatch;
        }
        if (hint === 'cost') {
          const cMatch = allowed.find(f => /cost/i.test(f));
          if (cMatch) return cMatch;
        }
        if (hint === 'rating') {
          if (conn.ratingColumn && allowed.includes(conn.ratingColumn)) return conn.ratingColumn;
          const rMatch = allowed.find(f => /rating/i.test(f));
          if (rMatch) return rMatch;
        }
        if (hint === 'price' && conn.priceColumn && allowed.includes(conn.priceColumn)) {
          return conn.priceColumn;
        }
        return null;
      };

      const isSumProduct = plan.aggregateOp === 'sum_product';
      const sortedAggCandidates = aggCandidates
        .slice()
        .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0));
      const aggConn = sortedAggCandidates.find(c => {
        const t = pickTargetField(c, plan.aggregateTargetHint);
        if (!t) return false;
        if (isSumProduct && !pickTargetField(c, plan.aggregateWeightHint || 'stock')) return false;
        return true;
      });

      if (!aggConn) {
        return {
          handled: true,
          answer: `I can't calculate the requested ${opWord} because this catalog doesn't provide that information.`,
          cards: [],
          toolUsed: sortedAggCandidates[0].id,
          records: [],
          sources: [{ label: sortedAggCandidates[0].name, type: sortedAggCandidates[0].type }],
          interpretationState: 'unsupported_constraint',
          scopeStatus: 'unsupported',
          resolvedEntities: [],
          unresolvedText: '',
          appliedFilters: {},
          aggregation: { ok: false, code: 'UNSUPPORTED_OPERATION', field: plan.aggregateTargetHint },
          matched: true,
          intent: 'aggregation'
        };
      }

      const targetField = pickTargetField(aggConn, plan.aggregateTargetHint);
      const weightField = isSumProduct ? pickTargetField(aggConn, plan.aggregateWeightHint || 'stock') : null;
      const friendlyField = /^total_units|on_hand|qty|quantity|stock$/i.test(targetField) ? 'stock' : targetField;

      // Never bypass customer authorization on private connectors!
      if (aggConn.requiresCustomerAuth && !context.verifiedCustomerId) {
        return {
          handled: true,
          answer: 'To calculate that total for your account, please sign in or verify your identity first.',
          cards: [],
          toolUsed: aggConn.id,
          records: [],
          sources: [{ label: aggConn.name, type: aggConn.type }],
          interpretationState: 'unsupported_constraint',
          scopeStatus: 'unsupported',
          matched: true,
          isSensitive: true,
          intent: 'orders_auth_required'
        };
      }

      // STEP 1: Word-order-independent longest-match entity recognition across the FULL question!
      const entityRes = await resolveEntitiesAcrossQuestion(plan.normalized, aggConn, context);
      if (entityRes.error) {
        return {
          handled: true,
          answer: 'I couldn\'t check the catalog right now to confirm which product you mean. Please try again in a moment.',
          cards: [],
          toolUsed: aggConn.id,
          records: [],
          sources: [{ label: aggConn.name, type: aggConn.type }],
          interpretationState: 'incomplete_interpretation',
          scopeStatus: 'unsupported',
          resolvedEntities: [],
          unresolvedText: '',
          appliedFilters: {},
          technicalError: entityRes.error,
          matched: true,
          intent: 'aggregation'
        };
      }

      const resolvedEntities = entityRes.resolved.map(e => ({ id: e.id, name: e.name, stock: e.stock, matchedBy: e.matchedBy }));
      const ambiguousGroups = entityRes.ambiguousGroups || [];

      // STEP 2: Extract ALL typed attributes & constraints strictly on ENTITY-MASKED text!
      const maskedPlan = buildQueryPlan(entityRes.maskedText, prevState);
      if (maskedPlan.contradiction && maskedPlan.contradiction.contradictory) {
        return {
          handled: true,
          answer: maskedPlan.contradiction.message,
          cards: [],
          toolUsed: aggConn.id,
          records: [],
          sources: [{ label: aggConn.name, type: aggConn.type }],
          interpretationState: 'unsupported_constraint',
          scopeStatus: 'clarification',
          resolvedEntities,
          unresolvedText: '',
          appliedFilters: {},
          contradiction: maskedPlan.contradiction,
          matched: true,
          intent: 'clarification'
        };
      }
      const baseParams = toConnectorParams(maskedPlan);
      delete baseParams.query;
      delete baseParams.sku;
      delete baseParams.limit;
      delete baseParams.sortBy;

      // Detect unsupported constraints (without running any DB query or leaking internal key names!)
      const unsupportedKeys = [];
      const connectorUnsupportedCheckKeys = ['dietary', 'minRating', 'color', 'size', 'filterExpr', 'excludeCategory', 'excludeKeywords', 'excludeNames', 'minRamGb', 'brand', 'date'];
      if (typeof aggConn._assertSupportedFilters === 'function') {
        for (const k of connectorUnsupportedCheckKeys) {
          const v = baseParams[k];
          if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0)) {
            unsupportedKeys.push(k);
          }
        }
        if (baseParams.currency && !aggConn.currencyColumn && !aggConn.priceColumn) unsupportedKeys.push('currency');
        if (baseParams.category && !aggConn.categoryColumn) unsupportedKeys.push('category');
        if ((baseParams.minPrice != null || baseParams.maxPrice != null) && !aggConn.priceColumn) unsupportedKeys.push('price');
        if ((baseParams.minStock != null || baseParams.maxStock != null || (baseParams.availabilityStatus && baseParams.availabilityStatus !== 'any')) && !aggConn.stockColumn) unsupportedKeys.push('stock');
      }

      // Detect exclusion keywords directly preceding a matched entity span (e.g. "excluding Bolt Pack")
      // so entity-masking never hides an unsupported exclusion constraint as an unknown word!
      if (typeof aggConn._assertSupportedFilters === 'function' && Array.isArray(entityRes.matchedSpans)) {
        const hasExcludedMatchedEntity = entityRes.matchedSpans.some(([s]) => {
          const before = plan.normalized.slice(Math.max(0, s - 28), s);
          return /\b(?:exclude|excluding|except|without|not\s+including|other\s+than|apart\s+from|but\s+not|minus)\s+(?:the\s+|a\s+|an\s+)?$/i.test(before);
        });
        if (hasExcludedMatchedEntity && !unsupportedKeys.includes('excludeNames')) {
          unsupportedKeys.push('excludeNames');
        }
      }

      const hasValuationAmbiguity = Boolean(
        isSumProduct && plan.aggregateValuationAmbiguous && (() => {
          const allowed = Array.isArray(aggConn.allowedFields) ? aggConn.allowedFields : [];
          const hasPriceCol = Boolean(aggConn.priceColumn && allowed.includes(aggConn.priceColumn));
          const costCol = allowed.find(f => /cost/i.test(f) && f !== aggConn.priceColumn);
          return hasPriceCol && Boolean(costCol);
        })()
      );

      const hasActiveStructuredFilter = Boolean(
        baseParams.category
        || (baseParams.availabilityStatus && baseParams.availabilityStatus !== 'any')
        || baseParams.inStockOnly
        || baseParams.minPrice != null
        || baseParams.maxPrice != null
        || baseParams.minStock != null
        || baseParams.maxStock != null
        || baseParams.currency
      );

      // STEP 3: Explicit 7-state classification — NEVER silently broaden unresolved or incomplete text!
      const interp = classifyInterpretation({
        maskedText: entityRes.maskedText,
        resolvedEntities,
        ambiguousGroups,
        unsupportedFilters: unsupportedKeys,
        hasValuationAmbiguity,
        hasActiveStructuredFilter,
        hasCategoryFilter: Boolean(baseParams.category),
        categoryValue: baseParams.category
      });

      if (interp.state === 'unsupported_constraint') {
        const friendlyList = unsupportedKeys.map(k => `**${humanFilterLabel(k)}**`).join(', ');
        return {
          handled: true,
          answer: `I can't calculate the ${opWord} for **${friendlyField}** because filtering by ${friendlyList || 'that constraint'} isn't supported for this catalog yet. I won't broaden the calculation to other products.`,
          cards: [],
          toolUsed: aggConn.id,
          records: [],
          sources: [{ label: aggConn.name, type: aggConn.type }],
          interpretationState: 'unsupported_constraint',
          scopeStatus: 'unsupported',
          resolvedEntities,
          unresolvedText: '',
          appliedFilters: {},
          technicalError: `unsupported_filters:${unsupportedKeys.join(',')}`,
          aggregation: { ok: false, code: 'UNSUPPORTED_FILTER', fields: unsupportedKeys },
          matched: true,
          intent: 'aggregation'
        };
      }

      if (interp.state === 'ambiguous_entities') {
        if (hasValuationAmbiguity) {
          return {
            handled: true,
            answer: 'Your catalog includes both **retail price** and **acquisition cost**. Would you like the inventory value calculated using **retail price** or **acquisition cost**?',
            cards: [],
            toolUsed: aggConn.id,
            records: [],
            sources: [{ label: aggConn.name, type: aggConn.type }],
            interpretationState: 'ambiguous_entities',
            scopeStatus: 'clarification',
            resolvedEntities,
            unresolvedText: '',
            appliedFilters: {},
            matched: true,
            intent: 'clarification'
          };
        }
        const grp = ambiguousGroups[0];
        const opts = grp.candidates.slice(0, 5).map(c => c.id ? `${c.name} (${c.id})` : c.name).join(', ');
        return {
          handled: true,
          answer: `There are multiple products matching **${grp.phrase}** (${opts}). Which SKU or exact product would you like me to calculate the ${opWord} for?`,
          cards: [],
          toolUsed: aggConn.id,
          records: [],
          sources: [{ label: aggConn.name, type: aggConn.type }],
          interpretationState: 'ambiguous_entities',
          scopeStatus: 'clarification',
          resolvedEntities,
          unresolvedText: '',
          appliedFilters: {},
          matched: true,
          intent: 'clarification'
        };
      }

      if (interp.state === 'unresolved_entities') {
        const missingDisplay = interp.unresolvedText;
        return {
          handled: true,
          answer: `I couldn't find **${missingDisplay}** in the catalog, so I can't calculate the ${opWord} for **${friendlyField}**. Please double-check the product name or SKU.`,
          cards: [],
          toolUsed: aggConn.id,
          records: [],
          sources: [{ label: aggConn.name, type: aggConn.type }],
          interpretationState: 'unresolved_entities',
          scopeStatus: 'unresolved',
          resolvedEntities,
          unresolvedText: missingDisplay,
          appliedFilters: {},
          aggregation: { ok: false, code: 'UNRESOLVED_ENTITY', missing: [missingDisplay] },
          matched: true,
          intent: 'aggregation'
        };
      }

      if (interp.state === 'incomplete_interpretation') {
        return {
          handled: true,
          answer: `I'm not sure how **"${interp.unresolvedText || plan.raw}"** should narrow the ${opWord} for **${friendlyField}**. Could you clarify which product or filter you mean, or confirm if you want the calculation across all products?`,
          cards: [],
          toolUsed: aggConn.id,
          records: [],
          sources: [{ label: aggConn.name, type: aggConn.type }],
          interpretationState: 'incomplete_interpretation',
          scopeStatus: 'clarification',
          resolvedEntities,
          unresolvedText: interp.unresolvedText,
          appliedFilters: {},
          matched: true,
          intent: 'clarification'
        };
      }

      // STEP 4: Build complete connector params preserving EVERY resolved entity & constraint
      const ids = aggConn.idColumn
        ? [...new Set(resolvedEntities.map(e => e.id).filter(v => v !== null && v !== undefined && String(v).trim() !== '').map(String))]
        : [];
      const exactNames = (!ids.length && aggConn.nameColumn && resolvedEntities.length)
        ? [...new Set(resolvedEntities.map(e => e.name).filter(Boolean))]
        : [];

      if (interp.state === 'resolved_entities' && !ids.length && !exactNames.length) {
        return {
          handled: true,
          answer: `I found matching products but can't apply a product-level filter on this catalog right now. I won't broaden the calculation to all products.`,
          cards: [],
          toolUsed: aggConn.id,
          records: [],
          sources: [{ label: aggConn.name, type: aggConn.type }],
          interpretationState: 'unsupported_constraint',
          scopeStatus: 'unsupported',
          resolvedEntities,
          unresolvedText: '',
          appliedFilters: {},
          matched: true,
          intent: 'aggregation'
        };
      }

      const aggParams = {
        ...baseParams,
        op: plan.aggregateOp,
        field: targetField,
        ...(isSumProduct ? { weightField } : {}),
        ...(ids.length ? { ids } : {}),
        ...(exactNames.length ? { exactNames } : {})
      };

      const appliedFilters = {};
      for (const [k, v] of Object.entries(aggParams)) {
        if (['op', 'field', 'weightField', 'minPriceInclusive', 'maxPriceInclusive', 'minStockInclusive', 'maxStockInclusive', 'minRatingInclusive', 'currencyExplicit'].includes(k)) continue;
        if (v === undefined || v === null || v === '' || v === false || v === 'any') continue;
        if (Array.isArray(v) && v.length === 0) continue;
        appliedFilters[k] = v;
      }

      const buildScopeLabel = () => {
        const parts = [];
        if (resolvedEntities.length) {
          const names = [...new Set(resolvedEntities.map(e => e.name))];
          if (names.length === 1) parts.push(names[0]);
          else if (names.length === 2) parts.push(`${names[0]} and ${names[1]}`);
          else parts.push(`${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
        }
        if (aggParams.availabilityStatus === 'in_stock') parts.push(resolvedEntities.length ? '(in stock)' : 'available products');
        else if (aggParams.availabilityStatus === 'out_of_stock') parts.push(resolvedEntities.length ? '(out of stock)' : 'out-of-stock products');
        if (aggParams.category) parts.push(resolvedEntities.length ? `in ${aggParams.category}` : aggParams.category);
        const curCode = aggParams.currency || maskedPlan.currency || 'INR';
        const ensurePrefix = () => { if (!parts.length) parts.push('products'); };
        if (aggParams.minPrice != null || aggParams.maxPrice != null) {
          ensurePrefix();
          parts.push(formatBoundLabel('price', {
            min: aggParams.minPrice,
            minInclusive: aggParams.minPriceInclusive !== false,
            max: aggParams.maxPrice,
            maxInclusive: aggParams.maxPriceInclusive !== false,
            exact: (aggParams.minPrice != null && aggParams.maxPrice != null && aggParams.minPrice === aggParams.maxPrice && aggParams.minPriceInclusive !== false && aggParams.maxPriceInclusive !== false) ? aggParams.minPrice : null
          }, { formatValue: v => formatMoney(v, curCode) }));
        }
        if (aggParams.minStock != null || aggParams.maxStock != null) {
          ensurePrefix();
          parts.push(formatBoundLabel('stock', {
            min: aggParams.minStock,
            minInclusive: aggParams.minStockInclusive !== false,
            max: aggParams.maxStock,
            maxInclusive: aggParams.maxStockInclusive !== false,
            exact: (aggParams.minStock != null && aggParams.maxStock != null && aggParams.minStock === aggParams.maxStock && aggParams.minStockInclusive !== false && aggParams.maxStockInclusive !== false) ? aggParams.minStock : null
          }, { formatUnit: (v, s) => formatQuantity(v, s) }));
        }
        return parts.join(' ').trim();
      };
      const scopeLabel = buildScopeLabel();

      try {
        const agg = await aggConn.aggregate(aggParams, context);
        if (!agg.ok) {
          return {
            handled: true,
            answer: 'I couldn\'t complete that calculation right now. Please try again in a moment.',
            cards: [],
            toolUsed: aggConn.id,
            records: [],
            sources: [{ label: aggConn.name, type: aggConn.type }],
            interpretationState: 'unsupported_constraint',
            scopeStatus: 'unsupported',
            resolvedEntities,
            unresolvedText: '',
            appliedFilters,
            technicalError: agg.error || 'aggregation_failed',
            aggregation: agg,
            matched: true,
            intent: 'aggregation'
          };
        }
        if (agg.matchedCount === 0) {
          return {
            handled: true,
            answer: `I couldn't find any matching products${scopeLabel ? ` for **${scopeLabel}**` : ''} to calculate the ${opWord} for **${friendlyField}**.`,
            cards: [],
            toolUsed: aggConn.id,
            records: [],
            sources: [{ label: aggConn.name, type: aggConn.type }],
            interpretationState: 'zero_matching_records',
            scopeStatus: 'zero_match',
            resolvedEntities,
            unresolvedText: '',
            appliedFilters,
            aggregation: agg,
            matched: true,
            intent: 'aggregation'
          };
        }
        const isQty = agg.semanticType === 'quantity';
        const notes = [];
        if (agg.currency && interp.state === 'resolved_entities' && aggParams.availabilityStatus !== 'out_of_stock') {
          const oosNames = resolvedEntities.filter(e => e.stock !== null && e.stock <= 0).map(e => e.name);
          if (oosNames.length === 1) {
            notes.push(`**${oosNames[0]}** is currently out of stock.`);
          } else if (oosNames.length > 1) {
            notes.push(`${oosNames.map(n => `**${n}**`).join(', ')} are currently out of stock.`);
          }
        }
        const valuationLabel = isSumProduct
          ? (plan.aggregateTargetHint === 'cost'
              ? 'total inventory value (based on acquisition cost)'
              : 'total inventory value (based on retail price)')
          : undefined;
        const answer = composeAggregationReply(agg, {
          unit: isQty ? 'units' : undefined,
          label: friendlyField,
          scopeLabel: scopeLabel || undefined,
          valuationLabel,
          notes
        });
        return {
          handled: true,
          answer,
          cards: [],
          toolUsed: aggConn.id,
          records: [],
          sources: [{ label: aggConn.name, type: aggConn.type }],
          interpretationState: interp.state,
          scopeStatus: interp.state === 'resolved_entities' ? 'resolved' : 'none',
          resolvedEntities,
          unresolvedText: '',
          appliedFilters,
          aggregation: agg,
          matched: true,
          intent: 'aggregation',
          nextQueryState: {
            capability: aggConn.capability,
            connectorId: aggConn.id,
            lastRecords: [],
            selectedProduct: null
          }
        };
      } catch (err) {
        const msg = String(err?.message || '');
        if (err && (err.code === 'UNSUPPORTED_FILTER' || msg.startsWith('UNSUPPORTED_FILTER:') || err.code === 'UNSUPPORTED_OPERATION' || msg.startsWith('UNSUPPORTED_OPERATION:'))) {
          const keyMatch = msg.match(/"([^"]+)"/);
          const friendlyReason = keyMatch ? humanFilterLabel(keyMatch[1]) : 'that filter';
          return {
            handled: true,
            answer: `I can't calculate the ${opWord} for **${friendlyField}** because filtering by **${friendlyReason}** isn't supported for this catalog yet. I won't broaden the calculation to other products.`,
            cards: [],
            toolUsed: aggConn.id,
            records: [],
            sources: [{ label: aggConn.name, type: aggConn.type }],
            interpretationState: 'unsupported_constraint',
            scopeStatus: 'unsupported',
            resolvedEntities,
            unresolvedText: '',
            appliedFilters,
            technicalError: msg,
            aggregation: { ok: false, code: err.code || 'UNSUPPORTED_FILTER' },
            matched: true,
            intent: 'aggregation'
          };
        }
        if (err && (err.code === 'MIXED_CURRENCY_AGGREGATION' || err.code === 'MIXED_CURRENCY_COMPARISON')) {
          const curList = Array.isArray(err.currencies) && err.currencies.length ? ` (${err.currencies.join(', ')})` : '';
          return {
            handled: true,
            answer: `I can't calculate a single combined ${opWord} for **${friendlyField}** because matching products use different currencies${curList} and automatic currency conversion isn't configured. Please specify a currency (for example, INR or USD).`,
            cards: [],
            toolUsed: aggConn.id,
            records: [],
            sources: [{ label: aggConn.name, type: aggConn.type }],
            interpretationState: 'unsupported_constraint',
            scopeStatus: 'unsupported',
            resolvedEntities,
            unresolvedText: '',
            appliedFilters,
            technicalError: msg,
            aggregation: { ok: false, code: err.code, currencies: err.currencies || [] },
            matched: true,
            intent: 'aggregation'
          };
        }
        throw err;
      }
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
          ? { text: composeCountReply(res.totalMatched ?? res.records.length, plan, { countIsExact: res.countIsExact }), cards: [] }
          : composeRecordsReply(res.records, { ...plan, capability: prevState.capability });
        return {
          handled: true,
          answer: attachFreshnessNotice(composed.text, prevState.capability, res.unavailableSources, res.freshnessStatus === 'unverified'),
          cards: composed.cards,
          toolUsed: res.primaryId,
          records: res.records,
          totalMatched: res.totalMatched,
          countIsExact: res.countIsExact,
          freshnessStatus: res.freshnessStatus,
          unavailableSources: res.unavailableSources,
          sources: res.sources,
          matched: true,
          intent: `${prevState.capability}_followup`,
          nextQueryState: {
            capability: prevState.capability,
            connectorId: res.primaryId,
            ...params,
            selectedProduct: res.records.length === 1 ? res.records[0] : null,
            lastRecords: res.records,
            unavailableSources: res.unavailableSources || [],
            freshnessStatus: res.freshnessStatus || 'current'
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
          ? { text: composeCountReply(res.totalMatched ?? res.records.length, plan, { countIsExact: res.countIsExact }), cards: [] }
          : composeRecordsReply(res.records, { ...plan, capability: 'menu' }, { intentLabel: 'menu items' });
        return {
          handled: true,
          answer: attachFreshnessNotice(composed.text, 'menu', res.unavailableSources, res.freshnessStatus === 'unverified'),
          cards: composed.cards,
          toolUsed: res.primaryId,
          records: res.records,
          totalMatched: res.totalMatched,
          countIsExact: res.countIsExact,
          freshnessStatus: res.freshnessStatus,
          unavailableSources: res.unavailableSources,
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
        ? { text: composeCountReply(res.totalMatched ?? res.records.length, plan, { countIsExact: res.countIsExact }), cards: [] }
        : composeRecordsReply(res.records, { ...plan, capability: 'courses' }, { intentLabel: 'courses' });
      return {
        handled: true,
        answer: attachFreshnessNotice(composed.text, 'courses', res.unavailableSources, res.freshnessStatus === 'unverified'),
        cards: composed.cards,
        toolUsed: res.primaryId,
        records: res.records,
        totalMatched: res.totalMatched,
        countIsExact: res.countIsExact,
        freshnessStatus: res.freshnessStatus,
        unavailableSources: res.unavailableSources,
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
          ? { text: composeCountReply(res.totalMatched ?? res.records.length, plan, { countIsExact: res.countIsExact }), cards: [] }
          : composeRecordsReply(res.records, { ...plan, capability: 'products', rankingIsGlobal: res.rankingIsGlobal !== false }, { intentLabel: 'products' });
        return {
          handled: true,
          answer: attachFreshnessNotice(composed.text, 'products', res.unavailableSources, res.freshnessStatus === 'unverified'),
          cards: composed.cards,
          toolUsed: res.primaryId,
          records: res.records,
          totalMatched: res.totalMatched,
          countIsExact: res.countIsExact,
          freshnessStatus: res.freshnessStatus,
          unavailableSources: res.unavailableSources,
          sources: res.sources,
          matched: true,
          intent: plan.asksCount ? 'count' : plan.asksStock ? 'inventory' : 'products',
          nextQueryState: {
            capability: 'products',
            connectorId: res.primaryId,
            ...params,
            selectedProduct: res.records.length === 1 ? res.records[0] : null,
            lastRecords: res.records,
            unavailableSources: res.unavailableSources || [],
            freshnessStatus: res.freshnessStatus || 'current'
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
          sku: { type: 'STRING', description: 'Exact SKU or product identifier if provided.' },
          brand: { type: 'STRING', description: 'Optional brand filter.' },
          maxPrice: { type: 'NUMBER', description: 'Maximum price budget if requested.' },
          minPrice: { type: 'NUMBER', description: 'Minimum price budget if requested.' },
          currency: { type: 'STRING', description: 'ISO currency code (INR, USD, EUR, GBP) when explicitly specified.' },
          currencyExplicit: { type: 'BOOLEAN', description: 'True when the visitor explicitly named a currency.' },
          minStock: { type: 'NUMBER', description: 'Minimum stock quantity requested (units in stock).' },
          maxStock: { type: 'NUMBER', description: 'Maximum stock quantity requested.' },
          minRating: { type: 'NUMBER', description: 'Minimum star rating filter (1-5).' },
          category: { type: 'STRING', description: 'Optional category to include.' },
          excludeCategory: { type: 'STRING', description: 'Optional category to exclude.' },
          dietary: { type: 'STRING', description: 'Optional dietary filter (vegan, veg, gluten-free).' },
          color: { type: 'STRING', description: 'Optional colour filter.' },
          size: { type: 'STRING', description: 'Optional size filter.' },
          sortBy: { type: 'STRING', description: 'Optional sort: price_asc, price_desc, or rating_desc.' },
          date: { type: 'STRING', description: 'Optional date or day filter (e.g. tomorrow, 2027-01-05).' },
          orderId: { type: 'STRING', description: 'Optional order ID (authenticated order connectors only).' },
          availabilityStatus: { type: 'STRING', description: 'Optional status: in_stock, out_of_stock, preorder, or any.' },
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
