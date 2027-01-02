'use strict';

/**
 * Shared Canonical Record Identity, Config Diffing & Order-Independent Event Key Module (v4.3)
 *
 * Used identically by:
 *   - `backend/storage/migration-tool.js` (dry-run, real run, conflict detection, reconciliation)
 *   - `backend/storage/sqlite-storage.js` (exact restore, merge restore, analytics deduplication)
 *
 * Guarantees:
 * - Complete canonical comparison across EVERY persisted field produced by `normalizeConfig()`.
 * - Explicitly distinguishes: missing_in_source, cleared, added_in_source, changed, unchanged.
 * - Order-independent analytics event identities (`eventUid`) preserving legitimate duplicates.
 */

const crypto = require('node:crypto');
const { normalizeConfig, sanitizeConfigId } = require('../config-store');

function stableJson(val) {
  if (val === null || val === undefined) return 'null';
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(stableJson).join(',') + ']';
  const keys = Object.keys(val).filter(k => val[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableJson(val[k])).join(',') + '}';
}

function normStr(v) {
  return String(v ?? '');
}

function isEmptyVal(v) {
  return v === '' || v === null || v === undefined || (Array.isArray(v) && v.length === 0);
}

/**
 * Produces a complete canonical representation of a widget config object,
 * covering ALL persisted fields produced by `normalizeConfig()` while stripping
 * volatile timestamps (`updatedAt`, per-FAQ `updatedAt`).
 */
function canonicalizeConfigObj(raw, id) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const norm = normalizeConfig({ ...raw, id: id || raw.id || 'default' }, id || raw.id || 'default');
  const out = {};
  for (const key of Object.keys(norm)) {
    if (key === 'updatedAt') continue;
    if (key === 'knowledgeBase' && norm.knowledgeBase && typeof norm.knowledgeBase === 'object') {
      const kb = { ...norm.knowledgeBase };
      if (Array.isArray(kb.faqs)) {
        kb.faqs = kb.faqs.map(f => {
          const copy = { ...f };
          delete copy.updatedAt;
          return copy;
        });
      }
      out.knowledgeBase = kb;
    } else {
      out[key] = norm[key];
    }
  }
  return out;
}

/**
 * Compares two config objects across EVERY persisted field and returns structured diffs.
 * Distinguishes:
 *   - 'cleared':           source explicitly provides empty/null/[] while dest has non-empty value
 *   - 'missing_in_source': source omits the key while dest differs from normalized default
 *   - 'added_in_source':   dest is empty while source provides a non-empty value
 *   - 'changed':           both differ with meaningful values
 */
function diffConfigObj(rawSrc, rawDest, id, prefix = '') {
  const srcCanon = canonicalizeConfigObj(rawSrc, id);
  const destCanon = canonicalizeConfigObj(rawDest, id);
  if (!srcCanon && !destCanon) return [];
  if (!srcCanon || !destCanon) {
    return [{
      field: prefix || 'config',
      kind: !srcCanon ? 'missing_in_source' : 'added_in_source',
      sourceValue: srcCanon,
      destinationValue: destCanon
    }];
  }

  const diffs = [];
  const allKeys = new Set([...Object.keys(srcCanon), ...Object.keys(destCanon)]);
  for (const key of [...allKeys].sort()) {
    // Compare knowledgeBase and leadFields at sub-field granularity for crystal-clear diagnostics
    if ((key === 'knowledgeBase' || key === 'leadFields') && srcCanon[key] && destCanon[key] && typeof srcCanon[key] === 'object' && typeof destCanon[key] === 'object') {
      const rawSrcSub = (rawSrc && typeof rawSrc[key] === 'object') ? rawSrc[key] : {};
      const subKeys = new Set([...Object.keys(srcCanon[key]), ...Object.keys(destCanon[key])]);
      for (const sk of [...subKeys].sort()) {
        const sv = srcCanon[key][sk];
        const dv = destCanon[key][sk];
        if (stableJson(sv) === stableJson(dv)) continue;
        const hasSrcKey = Object.prototype.hasOwnProperty.call(rawSrcSub, sk) && rawSrcSub[sk] !== undefined;
        let kind = 'changed';
        if (isEmptyVal(sv) && !isEmptyVal(dv)) {
          kind = hasSrcKey ? 'cleared' : 'missing_in_source';
        } else if (!isEmptyVal(sv) && isEmptyVal(dv)) {
          kind = 'added_in_source';
        }
        diffs.push({
          field: `${prefix}${key}.${sk}`,
          kind,
          sourceValue: sv,
          destinationValue: dv
        });
      }
      continue;
    }

    const sv = srcCanon[key];
    const dv = destCanon[key];
    if (stableJson(sv) === stableJson(dv)) continue;

    const hasSrcKey = rawSrc && Object.prototype.hasOwnProperty.call(rawSrc, key) && rawSrc[key] !== undefined;
    let kind = 'changed';
    if (isEmptyVal(sv) && !isEmptyVal(dv)) {
      kind = hasSrcKey ? 'cleared' : 'missing_in_source';
    } else if (!isEmptyVal(sv) && isEmptyVal(dv)) {
      kind = 'added_in_source';
    }
    diffs.push({
      field: `${prefix}${key}`,
      kind,
      sourceValue: sv,
      destinationValue: dv
    });
  }
  return diffs;
}

/**
 * Compares full config records (published, draft, metadata, and complete version history).
 * Returns { equal: boolean, diffs: Array<{ field, kind, sourceValue, destinationValue }> }.
 */
function diffConfigRecords(srcRec, destRec) {
  const id = srcRec?.id || destRec?.id || 'default';
  const diffs = [];

  if (Boolean(srcRec?.isDemo) !== Boolean(destRec?.isDemo)) {
    diffs.push({ field: 'isDemo', kind: 'changed', sourceValue: Boolean(srcRec?.isDemo), destinationValue: Boolean(destRec?.isDemo) });
  }
  if (normStr(srcRec?.status || (srcRec?.published ? 'published' : 'draft')) !== normStr(destRec?.status || (destRec?.published ? 'published' : 'draft'))) {
    diffs.push({ field: 'status', kind: 'changed', sourceValue: srcRec?.status, destinationValue: destRec?.status });
  }
  if (Number(srcRec?.version || 1) !== Number(destRec?.version || 1)) {
    diffs.push({ field: 'version', kind: 'changed', sourceValue: Number(srcRec?.version || 1), destinationValue: Number(destRec?.version || 1) });
  }

  diffs.push(...diffConfigObj(srcRec?.published || null, destRec?.published || null, id, 'published.'));
  diffs.push(...diffConfigObj(srcRec?.draft || null, destRec?.draft || null, id, 'draft.'));

  const srcVers = Array.isArray(srcRec?.versions) ? [...srcRec.versions].sort((a, b) => Number(a.version) - Number(b.version)) : [];
  const destVers = Array.isArray(destRec?.versions) ? [...destRec.versions].sort((a, b) => Number(a.version) - Number(b.version)) : [];
  if (srcVers.length !== destVers.length) {
    diffs.push({ field: 'versions.length', kind: 'changed', sourceValue: srcVers.length, destinationValue: destVers.length });
  }
  const destByVer = new Map(destVers.map(v => [Number(v.version), v]));
  for (const sv of srcVers) {
    const vNum = Number(sv.version);
    const dv = destByVer.get(vNum);
    if (!dv) {
      diffs.push({ field: `versions[${vNum}]`, kind: 'added_in_source', sourceValue: vNum, destinationValue: null });
      continue;
    }
    if (normStr(sv.note) !== normStr(dv.note)) {
      diffs.push({ field: `versions[${vNum}].note`, kind: 'changed', sourceValue: normStr(sv.note), destinationValue: normStr(dv.note) });
    }
    if (sv.config && dv.config) {
      diffs.push(...diffConfigObj(sv.config, dv.config, id, `versions[${vNum}].config.`));
    } else if (Boolean(sv.config) !== Boolean(dv.config)) {
      diffs.push({ field: `versions[${vNum}].config`, kind: 'changed', sourceValue: Boolean(sv.config), destinationValue: Boolean(dv.config) });
    }
  }
  const srcByVer = new Set(srcVers.map(v => Number(v.version)));
  for (const dv of destVers) {
    const vNum = Number(dv.version);
    if (!srcByVer.has(vNum)) {
      diffs.push({ field: `versions[${vNum}]`, kind: 'missing_in_source', sourceValue: null, destinationValue: vNum });
    }
  }

  return { equal: diffs.length === 0, diffs };
}

function configContentEqual(srcRec, destRec) {
  return diffConfigRecords(srcRec, destRec).equal;
}

function redactPiiForCompare(text) {
  return String(text || '')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[email]')
    .replace(/\+?\d[\d\s\-()]{7,}\d/g, '[phone]')
    .trim()
    .slice(0, 300);
}

function leadEqual(src, dest) {
  return (
    sanitizeConfigId(src.configId || 'default') === sanitizeConfigId(dest.configId || 'default') &&
    normStr(src.name || 'Website Visitor') === normStr(dest.name || 'Website Visitor') &&
    normStr(src.email).trim() === normStr(dest.email).trim() &&
    normStr(src.phone) === normStr(dest.phone) &&
    normStr(src.message) === normStr(dest.message) &&
    normStr(src.preferredContact) === normStr(dest.preferredContact) &&
    normStr(src.status || 'new') === normStr(dest.status || 'new') &&
    normStr(src.notes) === normStr(dest.notes) &&
    normStr(src.sessionId) === normStr(dest.sessionId) &&
    normStr(src.pageUrl) === normStr(dest.pageUrl) &&
    normStr(src.notificationStatus || 'pending') === normStr(dest.notificationStatus || 'pending') &&
    Boolean(src.consentGiven) === Boolean(dest.consentGiven)
  );
}

function feedbackEqual(src, dest) {
  return (
    sanitizeConfigId(src.configId || 'default') === sanitizeConfigId(dest.configId || 'default') &&
    normStr(src.rating) === normStr(dest.rating) &&
    normStr(src.comment) === normStr(dest.comment) &&
    normStr(src.messageId) === normStr(dest.messageId) &&
    normStr(src.sessionId) === normStr(dest.sessionId)
  );
}

function conversationEqual(src, dest) {
  if (sanitizeConfigId(src.configId || 'default') !== sanitizeConfigId(dest.configId || 'default')) return false;
  if (Boolean(src.resolved) !== Boolean(dest.resolved)) return false;
  // Normalize with the exact same bounded (last 60) & PII-redaction storage policy
  const normalizeMsgs = arr => (Array.isArray(arr) ? arr : [])
    .slice(-60)
    .filter(m => m && (m.role === 'user' || m.role === 'assistant'));
  const sm = normalizeMsgs(src.messages);
  const dm = normalizeMsgs(dest.messages);
  if (sm.length !== dm.length) return false;
  for (let i = 0; i < sm.length; i += 1) {
    if (normStr(sm[i]?.role) !== normStr(dm[i]?.role)) return false;
    const sc = normStr(sm[i]?.content);
    const dc = normStr(dm[i]?.content);
    const scRedacted = redactPiiForCompare(sc);
    if (sc !== dc && scRedacted !== dc && dc !== '[sensitive message omitted]') return false;
  }
  return true;
}

function unansweredEqual(src, dest) {
  const sq = normStr(src.sampleQuestion);
  const dq = normStr(dest.sampleQuestion);
  const sqRed = redactPiiForCompare(sq);
  const qMatch = sq === dq || sqRed === dq;
  return (
    sanitizeConfigId(src.configId || 'default') === sanitizeConfigId(dest.configId || 'default') &&
    Number(src.count || 1) === Number(dest.count || 1) &&
    normStr(src.status || 'open') === normStr(dest.status || 'open') &&
    qMatch
  );
}

function connectorEqual(src, dest) {
  return (
    sanitizeConfigId(src.configId || 'default') === sanitizeConfigId(dest.configId || 'default') &&
    normStr(src.sourceKey) === normStr(dest.sourceKey) &&
    normStr(src.name) === normStr(dest.name) &&
    normStr(src.type) === normStr(dest.type) &&
    normStr(src.capability) === normStr(dest.capability) &&
    Boolean(src.enabled !== false) === Boolean(dest.enabled !== false) &&
    Boolean(src.requiresCustomerAuth) === Boolean(dest.requiresCustomerAuth) &&
    normStr(src.customerIdField) === normStr(dest.customerIdField) &&
    Number(src.priority || 0) === Number(dest.priority || 0) &&
    Number(src.version || 1) === Number(dest.version || 1) &&
    normStr(src.dataClassification || 'PUBLIC') === normStr(dest.dataClassification || 'PUBLIC') &&
    Boolean(src.cloudAiEnabled) === Boolean(dest.cloudAiEnabled) &&
    stableJson(src.cloudAllowedFields || []) === stableJson(dest.cloudAllowedFields || []) &&
    stableJson(src.allowedFields || []) === stableJson(dest.allowedFields || []) &&
    stableJson(src.businessRules || []) === stableJson(dest.businessRules || []) &&
    stableJson(src.settings || {}) === stableJson(dest.settings || {})
  );
}

function canonicalizeProfile(p) {
  if (!p || typeof p !== 'object') return {};
  const copy = { ...p };
  delete copy.updatedAt;
  return copy;
}

function profileEqual(srcProf, destProf) {
  return stableJson(canonicalizeProfile(srcProf)) === stableJson(canonicalizeProfile(destProf));
}

function analyticsContentSignature(ev) {
  return crypto.createHash('sha256').update(stableJson({
    c: sanitizeConfigId(ev?.configId || 'default'),
    t: String(ev?.eventType || ''),
    s: String(ev?.sessionId || ''),
    at: String(ev?.createdAt || ''),
    m: ev?.meta || {}
  })).digest('hex');
}

/**
 * Assigns order-independent deterministic eventUid values for analytics events.
 *
 * Strategy:
 * - Events that already carry a permanent `eventUid` keep that exact identity.
 * - Legacy events without `eventUid` receive `ev_leg_<sha256(contentSignature + '#' + occurrence)>`,
 *   where `occurrence` counts duplicates *within the identical-content group* (NEVER array position!).
 *   Reordering the array leaves every identity 100% unchanged while preserving legitimate duplicates.
 */
function assignAnalyticsEventKeys(events = []) {
  const sigCounts = new Map();
  return events.map(ev => {
    const existingUid = typeof ev?.eventUid === 'string' && ev.eventUid.trim() ? ev.eventUid.trim() : null;
    if (existingUid) {
      return { event: ev, eventUid: existingUid, legacy: false };
    }
    const sig = analyticsContentSignature(ev);
    const occ = sigCounts.get(sig) || 0;
    sigCounts.set(sig, occ + 1);
    const eventUid = 'ev_leg_' + crypto.createHash('sha256').update(`${sig}#${occ}`).digest('hex').slice(0, 32);
    return { event: ev, eventUid, legacy: true };
  });
}

module.exports = {
  stableJson,
  canonicalizeConfigObj,
  diffConfigObj,
  diffConfigRecords,
  configContentEqual,
  leadEqual,
  feedbackEqual,
  conversationEqual,
  unansweredEqual,
  connectorEqual,
  profileEqual,
  analyticsContentSignature,
  assignAnalyticsEventKeys
};
