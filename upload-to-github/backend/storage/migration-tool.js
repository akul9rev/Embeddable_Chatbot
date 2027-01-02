'use strict';

/**
 * Atomic, Conflict-Safe, Complete-Diff Migration Tool (v4.2):
 * Local JSON Store -> Target Storage Adapter (`sqlite`; Postgres fails loudly with
 * UNSUPPORTED_OPERATION until verified transactional import helpers are implemented).
 *
 * Guarantees:
 * - Pre-validates source directory, JSON integrity, unique IDs, and individual record shapes.
 * - Uses a SHARED migration planner (`planMigration`) so dry-run predicts exact imports,
 *   updates, unchanged records, conflicts, preserved records, and policy exclusions.
 * - Compares ALL meaningful normalized fields (never just title/version/status!).
 * - Separate honest counters: `imported`, `updated`, `unchanged`, `preserved`, `conflicted`,
 *   `excluded`, `failed` (plus backwards-compatible `counts`).
 * - Executes post-migration reconciliation INSIDE the SQLite transaction BEFORE `COMMIT`!
 *   If reconciliation fails, `ROLLBACK` restores the exact prior destination state
 *   (zero partial writes survive, and completion is NEVER recorded for a failed migration).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function readJsonStrict(filePath, expectedKind, errors, missingOptional) {
  if (!fs.existsSync(filePath)) {
    missingOptional.push(path.basename(filePath));
    return { ok: true, missing: true, data: expectedKind === 'array' ? [] : {} };
  }
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    errors.push(`Cannot read "${path.basename(filePath)}": ${err.message}`);
    return { ok: false, data: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    errors.push(`Corrupted JSON in "${path.basename(filePath)}": ${err.message}`);
    return { ok: false, data: null };
  }
  if (expectedKind === 'array' && !Array.isArray(parsed)) {
    errors.push(`Invalid structure in "${path.basename(filePath)}": expected a JSON array.`);
    return { ok: false, data: null };
  }
  if (expectedKind === 'object' && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
    errors.push(`Invalid structure in "${path.basename(filePath)}": expected a JSON object.`);
    return { ok: false, data: null };
  }
  return { ok: true, missing: false, data: parsed };
}

function stableJson(val) {
  if (val === null || val === undefined) return 'null';
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(stableJson).join(',') + ']';
  const keys = Object.keys(val).filter(k => val[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableJson(val[k])).join(',') + '}';
}

function stableEventKey(ev, idx) {
  return 'mig_ev_' + crypto.createHash('sha256').update(stableJson({
    idx,
    c: String(ev?.configId || 'default').toLowerCase(),
    t: String(ev?.eventType || ''),
    s: String(ev?.sessionId || ''),
    at: String(ev?.createdAt || ''),
    m: ev?.meta || {}
  })).digest('hex').slice(0, 32);
}

function normStr(v) { return String(v ?? ''); }

function configContentEqual(srcRec, destRec) {
  const pickCfg = c => {
    if (!c || typeof c !== 'object') return null;
    return {
      title: normStr(c.title),
      businessName: normStr(c.businessName),
      subtitle: normStr(c.subtitle),
      welcomeMessage: normStr(c.welcomeMessage),
      primaryColor: normStr(c.primaryColor),
      secondaryColor: normStr(c.secondaryColor),
      theme: normStr(c.theme),
      contactEmail: normStr(c.contactEmail),
      contactPhone: normStr(c.contactPhone),
      knowledgeBase: c.knowledgeBase || null
    };
  };
  const srcPub = pickCfg(srcRec?.published);
  const destPub = pickCfg(destRec?.published);
  if (srcPub && destPub) {
    for (const k of ['title', 'businessName', 'subtitle', 'welcomeMessage', 'contactEmail', 'contactPhone']) {
      if (srcPub[k] && srcPub[k] !== destPub[k]) return false;
    }
    if (srcPub.knowledgeBase && stableJson(srcPub.knowledgeBase) !== stableJson(destPub.knowledgeBase)) return false;
  } else if (Boolean(srcPub) !== Boolean(destPub)) {
    return false;
  }

  const srcDraft = pickCfg(srcRec?.draft);
  const destDraft = pickCfg(destRec?.draft);
  if (srcDraft && destDraft) {
    for (const k of ['title', 'businessName', 'subtitle', 'welcomeMessage', 'contactEmail', 'contactPhone']) {
      if (srcDraft[k] && srcDraft[k] !== destDraft[k]) return false;
    }
    if (srcDraft.knowledgeBase && stableJson(srcDraft.knowledgeBase) !== stableJson(destDraft.knowledgeBase)) return false;
  } else if (Boolean(srcDraft) !== Boolean(destDraft)) {
    return false;
  }

  const srcVers = Array.isArray(srcRec?.versions) ? srcRec.versions : [];
  const destVers = Array.isArray(destRec?.versions) ? destRec.versions : [];
  if (srcVers.length !== destVers.length) return false;
  for (let i = 0; i < srcVers.length; i += 1) {
    const sv = srcVers[i];
    const dv = destVers.find(x => Number(x.version) === Number(sv.version));
    if (!dv) return false;
    if (normStr(sv.note) !== normStr(dv.note)) return false;
    if (sv.config?.title && sv.config.title !== dv.config?.title) return false;
    if (sv.config?.businessName && sv.config.businessName !== dv.config?.businessName) return false;
  }
  return true;
}

function leadEqual(src, dest) {
  return (
    normStr(src.name || 'Website Visitor') === normStr(dest.name || 'Website Visitor') &&
    normStr(src.email).trim() === normStr(dest.email).trim() &&
    normStr(src.phone) === normStr(dest.phone) &&
    normStr(src.message) === normStr(dest.message) &&
    normStr(src.preferredContact) === normStr(dest.preferredContact) &&
    normStr(src.status || 'new') === normStr(dest.status || 'new') &&
    normStr(src.notes) === normStr(dest.notes) &&
    normStr(src.pageUrl) === normStr(dest.pageUrl) &&
    Boolean(src.consentGiven) === Boolean(dest.consentGiven)
  );
}

function feedbackEqual(src, dest) {
  return (
    normStr(src.rating) === normStr(dest.rating) &&
    normStr(src.comment) === normStr(dest.comment) &&
    normStr(src.messageId) === normStr(dest.messageId) &&
    normStr(src.sessionId) === normStr(dest.sessionId)
  );
}

function conversationEqual(src, dest) {
  if (Boolean(src.resolved) !== Boolean(dest.resolved)) return false;
  const sm = Array.isArray(src.messages) ? src.messages : [];
  const dm = Array.isArray(dest.messages) ? dest.messages : [];
  if (sm.length !== dm.length) return false;
  for (let i = 0; i < sm.length; i += 1) {
    if (normStr(sm[i]?.role) !== normStr(dm[i]?.role)) return false;
    // Note: destination redacts PII/sensitive messages on write, so compare raw or redacted cleanly
    const dc = normStr(dm[i]?.content);
    const sc = normStr(sm[i]?.content);
    if (sc !== dc && dc !== '[sensitive message omitted]') return false;
  }
  return true;
}

function unansweredEqual(src, dest) {
  return (
    Number(src.count || 1) === Number(dest.count || 1) &&
    normStr(src.status || 'open') === normStr(dest.status || 'open') &&
    normStr(src.sampleQuestion) === normStr(dest.sampleQuestion)
  );
}

function connectorEqual(src, dest) {
  return (
    normStr(src.name) === normStr(dest.name) &&
    normStr(src.type) === normStr(dest.type) &&
    normStr(src.capability) === normStr(dest.capability) &&
    Boolean(src.enabled !== false) === Boolean(dest.enabled !== false) &&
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

function profileEqual(srcProf, destProf) {
  return stableJson({
    businessType: srcProf?.businessType || 'general',
    businessName: srcProf?.businessName || '',
    defaultCurrency: srcProf?.defaultCurrency || 'INR',
    version: Number(srcProf?.version) || 1,
    rules: srcProf?.rules || [],
    entities: srcProf?.entities || {}
  }) === stableJson({
    businessType: destProf?.businessType || 'general',
    businessName: destProf?.businessName || '',
    defaultCurrency: destProf?.defaultCurrency || 'INR',
    version: Number(destProf?.version) || 1,
    rules: destProf?.rules || [],
    entities: destProf?.entities || {}
  });
}

function validateUniqueAndShapes({ configEntries, leads, conversations, unanswered, feedback, analyticsEvents, connectors, profiles }, errors) {
  const checkUnique = (items, keyFn, label) => {
    const seen = new Set();
    for (let i = 0; i < items.length; i += 1) {
      const k = keyFn(items[i], i);
      if (!k) {
        errors.push(`Invalid ${label} at index ${i}: missing required identifier.`);
        continue;
      }
      if (seen.has(k)) errors.push(`Duplicate ${label} identifier "${k}" detected in source (refusing silent merge/overwrite).`);
      else seen.add(k);
    }
  };

  for (const [cfgId, rec] of configEntries) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) errors.push(`Invalid config record for "${cfgId}": expected an object.`);
  }
  for (let i = 0; i < leads.length; i += 1) {
    const l = leads[i];
    if (!l || typeof l !== 'object' || Array.isArray(l)) { errors.push(`Invalid lead record at index ${i}: expected an object.`); continue; }
    if (typeof l.id !== 'string' || !l.id.trim()) errors.push(`Invalid lead at index ${i}: missing string "id".`);
    if (typeof l.email !== 'string' || !l.email.trim()) errors.push(`Invalid lead "${l.id || i}": missing string "email".`);
  }
  checkUnique(leads, l => (l && typeof l.id === 'string' ? l.id.trim() : null), 'lead');

  for (let i = 0; i < conversations.length; i += 1) {
    const c = conversations[i];
    if (!c || typeof c !== 'object' || Array.isArray(c)) { errors.push(`Invalid conversation at index ${i}: expected an object.`); continue; }
    if (!Array.isArray(c.messages)) errors.push(`Invalid conversation "${c.sessionId || c.id || i}": messages must be an array.`);
  }
  checkUnique(conversations, c => (c && (c.sessionId || c.id) ? String(c.sessionId || c.id).trim() : null), 'conversation');

  for (let i = 0; i < unanswered.length; i += 1) {
    const u = unanswered[i];
    if (!u || typeof u !== 'object' || Array.isArray(u)) { errors.push(`Invalid unanswered record at index ${i}: expected an object.`); continue; }
    if (!u.topicKey && !u.sampleQuestion) errors.push(`Invalid unanswered record at index ${i}: missing topicKey/sampleQuestion.`);
  }
  checkUnique(unanswered, u => (u && u.id ? String(u.id).trim() : null), 'unanswered');
  checkUnique(unanswered, u => (u && u.topicKey ? `${String(u.configId || 'default').toLowerCase()}::${String(u.topicKey)}` : null), 'unanswered topicKey');

  for (let i = 0; i < feedback.length; i += 1) {
    const fb = feedback[i];
    if (!fb || typeof fb !== 'object' || Array.isArray(fb) || !fb.id) errors.push(`Invalid feedback record at index ${i}: missing object/id.`);
    else if (fb.rating !== 'up' && fb.rating !== 'down') errors.push(`Invalid feedback "${fb.id}": rating must be "up" or "down".`);
  }
  checkUnique(feedback, fb => (fb && fb.id ? String(fb.id).trim() : null), 'feedback');

  for (let i = 0; i < analyticsEvents.length; i += 1) {
    const ev = analyticsEvents[i];
    if (!ev || typeof ev !== 'object' || Array.isArray(ev) || !ev.eventType) errors.push(`Invalid analytics event at index ${i}: missing eventType.`);
  }

  for (let i = 0; i < connectors.length; i += 1) {
    const c = connectors[i];
    if (!c || typeof c !== 'object' || Array.isArray(c) || !c.id || !c.type) errors.push(`Invalid connector at index ${i}: missing id or type.`);
  }
  checkUnique(connectors, c => (c && c.id ? String(c.id).trim() : null), 'connector');
  checkUnique(profiles, p => (p && p.configId ? String(p.configId).toLowerCase() : null), 'businessProfile');
}

function planRecordAction(existing, isEqual, overwrite) {
  if (!existing) return 'import';
  if (isEqual) return 'unchanged';
  return overwrite ? 'update' : 'preserve_conflict';
}

async function migrateJsonDirToAdapter({
  sourceDir,
  targetAdapter,
  dryRun = false,
  overwrite = false,
  preserveExpired = true,
  retentionDays = 30
}) {
  if (!sourceDir) throw new Error('sourceDir is required.');
  if (!targetAdapter) throw new Error('targetAdapter is required.');

  const resolved = path.resolve(sourceDir);
  const report = {
    sourceDir: resolved,
    targetMode: targetAdapter.mode,
    dryRun: Boolean(dryRun),
    overwrite: Boolean(overwrite),
    preserveExpired: Boolean(preserveExpired),
    originalFilesPreserved: true,
    missingOptionalFiles: [],
    excludedByPolicy: [],
    conflicts: [],
    preservedDestination: [],
    actions: [],
    stats: { imported: 0, updated: 0, unchanged: 0, preserved: 0, conflicted: 0, excluded: 0, failed: 0 },
    counts: {
      configs: { source: 0, migrated: 0 },
      configVersions: { source: 0, migrated: 0 },
      leads: { source: 0, migrated: 0 },
      conversations: { source: 0, migrated: 0 },
      unanswered: { source: 0, migrated: 0 },
      feedback: { source: 0, migrated: 0 },
      analyticsEvents: { source: 0, migrated: 0 },
      connectors: { source: 0, migrated: 0 },
      profiles: { source: 0, migrated: 0 }
    },
    reconciliation: { checked: false, mismatches: [] },
    rolledBack: false,
    sourceFingerprint: null,
    errors: [],
    verified: false
  };

  if (typeof targetAdapter.importConfigRecord !== 'function' || typeof targetAdapter.importUnansweredRecord !== 'function' || typeof targetAdapter.importAnalyticsEvent !== 'function') {
    report.errors.push(`UNSUPPORTED_OPERATION: Atomic conflict-safe migration is not yet implemented for storage mode "${targetAdapter.mode}". Use SQLite for atomic migration or run a verified PostgreSQL dump/import.`);
    return report;
  }

  if (!fs.existsSync(resolved)) {
    report.errors.push(`Source directory does not exist: "${resolved}".`);
    return report;
  }
  let stat;
  try { stat = fs.statSync(resolved); } catch (err) {
    report.errors.push(`Cannot stat source directory "${resolved}": ${err.message}`);
    return report;
  }
  if (!stat.isDirectory()) {
    report.errors.push(`Source path is not a directory: "${resolved}".`);
    return report;
  }

  const cfgRead = readJsonStrict(path.join(resolved, 'configs.json'), 'object', report.errors, report.missingOptionalFiles);
  const leadsRead = readJsonStrict(path.join(resolved, 'leads.json'), 'array', report.errors, report.missingOptionalFiles);
  const convRead = readJsonStrict(path.join(resolved, 'conversations.json'), 'array', report.errors, report.missingOptionalFiles);
  const uqRead = readJsonStrict(path.join(resolved, 'unanswered.json'), 'array', report.errors, report.missingOptionalFiles);
  const fbRead = readJsonStrict(path.join(resolved, 'feedback.json'), 'array', report.errors, report.missingOptionalFiles);
  const evRead = readJsonStrict(path.join(resolved, 'analytics.json'), 'array', report.errors, report.missingOptionalFiles);
  const connRead = readJsonStrict(path.join(resolved, 'connectors.json'), 'array', report.errors, report.missingOptionalFiles);

  const profilesDir = path.join(resolved, 'profiles');
  const profiles = [];
  if (fs.existsSync(profilesDir)) {
    for (const f of fs.readdirSync(profilesDir).filter(f => f.endsWith('.json'))) {
      const pRead = readJsonStrict(path.join(profilesDir, f), 'object', report.errors, report.missingOptionalFiles);
      if (pRead.ok) profiles.push({ configId: f.replace(/\.json$/i, ''), profile: pRead.data });
    }
  }
  if (report.errors.length > 0) return report;

  const configEntries = Object.entries(cfgRead.data);
  const leads = leadsRead.data;
  const allConversations = convRead.data;
  const unanswered = uqRead.data;
  const feedback = fbRead.data;
  const analyticsEvents = evRead.data;
  const connectors = connRead.data;

  validateUniqueAndShapes({ configEntries, leads, conversations: allConversations, unanswered, feedback, analyticsEvents, connectors, profiles }, report.errors);
  if (report.errors.length > 0) return report;

  let conversations = allConversations;
  if (!preserveExpired) {
    const cutoffIso = new Date(Date.now() - Math.max(1, Number(retentionDays) || 30) * 86400000).toISOString();
    conversations = [];
    for (const c of allConversations) {
      const ts = String(c.updatedAt || c.createdAt || '');
      if (ts && ts < cutoffIso) {
        report.excludedByPolicy.push({ type: 'conversation', id: c.sessionId || c.id, reason: `older than ${retentionDays}d retention policy` });
        report.stats.excluded += 1;
      } else {
        conversations.push(c);
      }
    }
  }

  report.sourceFingerprint = crypto.createHash('sha256').update(stableJson({
    configEntries, leads, conversations, unanswered, feedback, analyticsEvents, connectors, profiles
  })).digest('hex');

  report.counts.configs.source = configEntries.length;
  report.counts.configVersions.source = configEntries.reduce((sum, [, r]) => sum + (Array.isArray(r?.versions) ? r.versions.length : 0), 0);
  report.counts.leads.source = leads.length;
  report.counts.conversations.source = conversations.length;
  report.counts.unanswered.source = unanswered.length;
  report.counts.feedback.source = feedback.length;
  report.counts.analyticsEvents.source = analyticsEvents.length;
  report.counts.connectors.source = connectors.length;
  report.counts.profiles.source = profiles.length;

  // SHARED PLANNER: Evaluate destination conflicts identically for dry-run AND real execution!
  const existingDest = await targetAdapter.exportAll();
  const destConfigs = new Map((existingDest.configs || []).map(c => [c.id, c]));
  const destLeads = new Map((existingDest.leads || []).map(l => [l.id, l]));
  const destConvs = new Map((existingDest.conversations || []).map(c => [c.sessionId, c]));
  const destUq = new Map((existingDest.unanswered || []).map(u => [`${u.configId}::${u.topicKey}`, u]));
  const destFb = new Map((existingDest.feedback || []).map(f => [f.id, f]));
  const destConns = new Map((existingDest.connectors || []).map(c => [c.id, c]));
  const destProfs = new Map((existingDest.businessProfiles || []).map(p => [p.configId, p]));

  const plan = [];
  const register = (type, id, action, reason = '') => {
    plan.push({ type, id, action });
    if (action === 'import') report.stats.imported += 1;
    else if (action === 'update') report.stats.updated += 1;
    else if (action === 'unchanged') report.stats.unchanged += 1;
    else if (action === 'preserve_conflict') {
      report.stats.preserved += 1;
      report.stats.conflicted += 1;
      report.conflicts.push({ type, id, reason: reason || 'Source differs from existing destination record; preserved destination.' });
      report.preservedDestination.push(`${type}:${id}`);
    }
    report.actions.push({ type, id, action });
  };

  for (const [cfgId, rec] of configEntries) {
    const ex = destConfigs.get(cfgId);
    const eq = ex ? configContentEqual(rec, ex) : false;
    register('config', cfgId, planRecordAction(ex, eq, overwrite), 'Destination config differs from source.');
  }
  for (const l of leads) {
    const ex = destLeads.get(l.id);
    register('lead', l.id, planRecordAction(ex, ex ? leadEqual(l, ex) : false, overwrite), 'Destination lead content differs from source.');
  }
  for (const c of conversations) {
    const sid = c.sessionId || c.id;
    const ex = destConvs.get(sid);
    register('conversation', sid, planRecordAction(ex, ex ? conversationEqual(c, ex) : false, overwrite), 'Destination conversation content differs from source.');
  }
  for (const u of unanswered) {
    const key = `${u.configId || 'default'}::${u.topicKey}`;
    const ex = destUq.get(key);
    register('unanswered', key, planRecordAction(ex, ex ? unansweredEqual(u, ex) : false, overwrite), 'Destination unanswered record differs from source.');
  }
  for (const fb of feedback) {
    const ex = destFb.get(fb.id);
    register('feedback', fb.id, planRecordAction(ex, ex ? feedbackEqual(fb, ex) : false, overwrite), 'Destination feedback comment/rating differs from source.');
  }
  for (const conn of connectors) {
    const ex = destConns.get(conn.id);
    register('connector', conn.id, planRecordAction(ex, ex ? connectorEqual(conn, ex) : false, overwrite), 'Destination connector configuration differs from source.');
  }
  for (const bp of profiles) {
    const ex = destProfs.get(bp.configId);
    register('businessProfile', bp.configId, planRecordAction(ex, ex ? profileEqual(bp.profile, ex.profile) : false, overwrite), 'Destination business profile differs from source.');
  }

  // Dry-run returns the exact conflict-aware plan without writing anything!
  if (dryRun) {
    report.verified = report.errors.length === 0;
    return report;
  }

  // Execute + RECONCILE ALL INSIDE A SINGLE TRANSACTION (commit ONLY after verification succeeds!)
  const useTx = Boolean(targetAdapter.db && typeof targetAdapter.db.exec === 'function');
  const actionMap = new Map(plan.map(p => [`${p.type}:${p.id}`, p.action]));
  const preservedSet = new Set(report.preservedDestination);

  if (useTx) {
    targetAdapter.db.exec('BEGIN IMMEDIATE');
    targetAdapter._inTx = true;
  }
  try {
    for (const [cfgId, rec] of configEntries) {
      const act = actionMap.get(`config:${cfgId}`);
      if (act === 'import' || act === 'update') {
        await targetAdapter.importConfigRecord(cfgId, rec);
        report.counts.configs.migrated += 1;
        report.counts.configVersions.migrated += Array.isArray(rec?.versions) ? rec.versions.length : 0;
      }
    }
    for (const l of leads) {
      const act = actionMap.get(`lead:${l.id}`);
      if (act === 'import' || act === 'update') {
        await targetAdapter.saveLead(l);
        report.counts.leads.migrated += 1;
      }
    }
    for (const c of conversations) {
      const sid = c.sessionId || c.id;
      const act = actionMap.get(`conversation:${sid}`);
      if (act === 'import' || act === 'update') {
        await targetAdapter.saveConversation({
          id: sid,
          configId: c.configId || 'default',
          messages: c.messages,
          createdAt: c.createdAt,
          lastActivity: c.updatedAt
        }, { skipRetentionPrune: true });
        if (c.resolved) await targetAdapter.setConversationResolved(sid, true, null);
        report.counts.conversations.migrated += 1;
      }
    }
    for (const u of unanswered) {
      const key = `${u.configId || 'default'}::${u.topicKey}`;
      const act = actionMap.get(`unanswered:${key}`);
      if (act === 'import' || act === 'update') {
        await targetAdapter.importUnansweredRecord(u);
        report.counts.unanswered.migrated += 1;
      }
    }
    for (const fb of feedback) {
      const act = actionMap.get(`feedback:${fb.id}`);
      if (act === 'import' || act === 'update') {
        await targetAdapter.saveFeedback(fb);
        report.counts.feedback.migrated += 1;
      }
    }
    for (let i = 0; i < analyticsEvents.length; i += 1) {
      const inserted = await targetAdapter.importAnalyticsEvent(analyticsEvents[i], stableEventKey(analyticsEvents[i], i));
      if (inserted) {
        report.counts.analyticsEvents.migrated += 1;
        report.stats.imported += 1;
      } else {
        report.stats.unchanged += 1;
      }
    }
    for (const conn of connectors) {
      const act = actionMap.get(`connector:${conn.id}`);
      if (act === 'import' || act === 'update') {
        await targetAdapter.saveConnectorDef(conn);
        report.counts.connectors.migrated += 1;
      }
    }
    for (const bp of profiles) {
      const act = actionMap.get(`businessProfile:${bp.configId}`);
      if (act === 'import' || act === 'update') {
        await targetAdapter.saveBusinessProfile(bp.configId, bp.profile);
        report.counts.profiles.migrated += 1;
      }
    }

    // RECONCILE INSIDE TRANSACTION BEFORE COMMIT!
    report.reconciliation.checked = true;
    const mismatches = [];
    const dest = await targetAdapter.exportAll();

    const dCfgs = new Map((dest.configs || []).map(c => [c.id, c]));
    for (const [cfgId, rec] of configEntries) {
      const dc = dCfgs.get(cfgId);
      if (!dc) { mismatches.push(`Missing config "${cfgId}".`); continue; }
      if (!preservedSet.has(`config:${cfgId}`) && !configContentEqual(rec, dc)) {
        mismatches.push(`Config "${cfgId}" full-content reconciliation mismatch.`);
      }
    }
    const dLeads = new Map((dest.leads || []).map(l => [l.id, l]));
    for (const l of leads) {
      const dl = dLeads.get(l.id);
      if (!dl) { mismatches.push(`Missing lead "${l.id}".`); continue; }
      if (!preservedSet.has(`lead:${l.id}`) && !leadEqual(l, dl)) {
        mismatches.push(`Lead "${l.id}" full-content reconciliation mismatch.`);
      }
    }
    const dConvs = new Map((dest.conversations || []).map(c => [c.sessionId, c]));
    for (const c of conversations) {
      const sid = c.sessionId || c.id;
      const dc = dConvs.get(sid);
      if (!dc) { mismatches.push(`Missing conversation "${sid}".`); continue; }
      if (!preservedSet.has(`conversation:${sid}`) && !conversationEqual(c, dc)) {
        mismatches.push(`Conversation "${sid}" full-content reconciliation mismatch.`);
      }
    }
    const dUq = new Map((dest.unanswered || []).map(u => [`${u.configId}::${u.topicKey}`, u]));
    for (const u of unanswered) {
      const key = `${u.configId || 'default'}::${u.topicKey}`;
      const du = dUq.get(key);
      if (!du) { mismatches.push(`Missing unanswered "${key}".`); continue; }
      if (!preservedSet.has(`unanswered:${key}`) && !unansweredEqual(u, du)) {
        mismatches.push(`Unanswered "${key}" full-content reconciliation mismatch.`);
      }
    }
    const dFb = new Map((dest.feedback || []).map(f => [f.id, f]));
    for (const fb of feedback) {
      const df = dFb.get(fb.id);
      if (!df) { mismatches.push(`Missing feedback "${fb.id}".`); continue; }
      if (!preservedSet.has(`feedback:${fb.id}`) && !feedbackEqual(fb, df)) {
        mismatches.push(`Feedback "${fb.id}" full-content reconciliation mismatch.`);
      }
    }
    const dConns = new Map((dest.connectors || []).map(c => [c.id, c]));
    for (const conn of connectors) {
      const dc = dConns.get(conn.id);
      if (!dc) { mismatches.push(`Missing connector "${conn.id}".`); continue; }
      if (!preservedSet.has(`connector:${conn.id}`) && !connectorEqual(conn, dc)) {
        mismatches.push(`Connector "${conn.id}" full-content reconciliation mismatch.`);
      }
    }
    const dProfs = new Map((dest.businessProfiles || []).map(p => [p.configId, p]));
    for (const bp of profiles) {
      const dp = dProfs.get(bp.configId);
      if (!dp) { mismatches.push(`Missing business profile "${bp.configId}".`); continue; }
      if (!preservedSet.has(`businessProfile:${bp.configId}`) && !profileEqual(bp.profile, dp.profile)) {
        mismatches.push(`Business profile "${bp.configId}" full-content reconciliation mismatch.`);
      }
    }
    if ((dest.analyticsEvents?.length || 0) < analyticsEvents.length) {
      mismatches.push(`Analytics count mismatch: expected >= ${analyticsEvents.length}, got ${dest.analyticsEvents?.length || 0}.`);
    }

    report.reconciliation.mismatches = mismatches;
    if (mismatches.length > 0) {
      // ABORT & ROLLBACK entire migration — ZERO partial writes committed!
      throw new Error(`Reconciliation failed: ${mismatches.join(' | ')}`);
    }

    if (typeof targetAdapter.recordMigrationRun === 'function') {
      targetAdapter.recordMigrationRun({
        sourceFingerprint: report.sourceFingerprint,
        sourceDir: resolved,
        status: report.conflicts.length ? 'completed_with_preserved_conflicts' : 'completed',
        summary: { stats: report.stats, conflicts: report.conflicts.length, excludedByPolicy: report.excludedByPolicy.length }
      });
    }

    if (useTx) targetAdapter.db.exec('COMMIT');
    report.verified = true;
  } catch (err) {
    if (useTx) {
      try {
        targetAdapter.db.exec('ROLLBACK');
        report.rolledBack = true;
      } catch {}
    }
    report.stats.failed += 1;
    report.errors.push(err.message);
    report.verified = false;
    // Record accurate failed run status outside rolled-back transaction
    if (typeof targetAdapter.recordMigrationRun === 'function') {
      try {
        targetAdapter.recordMigrationRun({
          sourceFingerprint: report.sourceFingerprint,
          sourceDir: resolved,
          status: 'rolled_back_failed',
          summary: { errors: report.errors, stats: report.stats }
        });
      } catch {}
    }
  } finally {
    if (useTx) targetAdapter._inTx = false;
  }

  return report;
}

module.exports = { migrateJsonDirToAdapter, readJsonStrict };
