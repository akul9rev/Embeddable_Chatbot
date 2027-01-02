'use strict';

/**
 * Atomic, Conflict-Safe, Complete-Diff Migration Tool (v4.3):
 * Local JSON Store -> Target Storage Adapter (`sqlite`; Postgres fails loudly with
 * UNSUPPORTED_OPERATION until verified transactional import helpers are implemented).
 *
 * Guarantees:
 * - Pre-validates source directory, JSON integrity, unique IDs, and individual record shapes.
 * - Uses shared canonical comparators & order-independent analytics event identities
 *   from `./record-identity.js`.
 * - Uses a single SHARED migration planner so dry-run predicts exact imports, updates,
 *   unchanged records, conflicts, preserved records, policy exclusions, AND analytics events.
 * - Compares ALL meaningful normalized fields (including cleared vs missing vs changed).
 * - Executes post-migration reconciliation INSIDE the SQLite transaction BEFORE `COMMIT`.
 *   Any mismatch triggers `ROLLBACK` (zero partial writes).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  stableJson,
  diffConfigRecords,
  leadEqual,
  feedbackEqual,
  conversationEqual,
  unansweredEqual,
  connectorEqual,
  profileEqual,
  assignAnalyticsEventKeys
} = require('./record-identity');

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

  const seenEventUids = new Set();
  for (let i = 0; i < analyticsEvents.length; i += 1) {
    const ev = analyticsEvents[i];
    if (!ev || typeof ev !== 'object' || Array.isArray(ev) || !ev.eventType) {
      errors.push(`Invalid analytics event at index ${i}: missing eventType.`);
      continue;
    }
    if (typeof ev.eventUid === 'string' && ev.eventUid.trim()) {
      const uid = ev.eventUid.trim();
      if (seenEventUids.has(uid)) {
        errors.push(`Duplicate analytics eventUid "${uid}" detected in source.`);
      } else {
        seenEventUids.add(uid);
      }
    }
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

  const configEntries = Object.entries(cfgRead.data).map(([cfgId, rec]) => {
    // Normalize legacy configs that carry `published` without an explicit `versions` array
    // so planner, executor, and reconciliation share the exact same canonical version history!
    if (rec && typeof rec === 'object' && rec.published && !Array.isArray(rec.versions)) {
      const ver = Math.max(1, Number(rec.published.version) || Number(rec.version) || 1);
      return [cfgId, {
        ...rec,
        versions: [{
          version: ver,
          config: rec.published,
          note: 'Migrated published version',
          publishedAt: rec.publishedAt || rec.updatedAt || null
        }]
      }];
    }
    return [cfgId, rec];
  });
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
  for (const c of conversations) {
    if (Array.isArray(c.messages) && c.messages.length > 60) {
      report.excludedByPolicy.push({
        type: 'conversation_messages',
        id: c.sessionId || c.id,
        reason: `retained latest 60 of ${c.messages.length} messages per bounded history policy`
      });
    }
  }

  // Order-independent event identities computed ONCE and reused by planner, executor & reconciler!
  const eventEntries = assignAnalyticsEventKeys(analyticsEvents);

  report.sourceFingerprint = crypto.createHash('sha256').update(stableJson({
    configEntries,
    leads,
    conversations,
    unanswered,
    feedback,
    analyticsEventUids: eventEntries.map(e => e.eventUid).sort(),
    connectors,
    profiles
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

  // SHARED COMPLETE PLANNER: Evaluates ALL record types INCLUDING analytics identically for dry-run AND real execution!
  const existingDest = await targetAdapter.exportAll();
  const destConfigs = new Map((existingDest.configs || []).map(c => [c.id, c]));
  const destLeads = new Map((existingDest.leads || []).map(l => [l.id, l]));
  const destConvs = new Map((existingDest.conversations || []).map(c => [c.sessionId, c]));
  const destUq = new Map((existingDest.unanswered || []).map(u => [`${u.configId}::${u.topicKey}`, u]));
  const destFb = new Map((existingDest.feedback || []).map(f => [f.id, f]));
  const destConns = new Map((existingDest.connectors || []).map(c => [c.id, c]));
  const destProfs = new Map((existingDest.businessProfiles || []).map(p => [p.configId, p]));
  const destEventUids = new Set((existingDest.analyticsEvents || []).map(e => e.eventUid).filter(Boolean));

  const plan = [];
  const register = (type, id, action, reason = '', diffs = null) => {
    plan.push({ type, id, action });
    if (action === 'import') report.stats.imported += 1;
    else if (action === 'update') report.stats.updated += 1;
    else if (action === 'unchanged') report.stats.unchanged += 1;
    else if (action === 'preserve_conflict') {
      report.stats.preserved += 1;
      report.stats.conflicted += 1;
      const entry = { type, id, reason: reason || 'Source differs from existing destination record; preserved destination.' };
      if (Array.isArray(diffs) && diffs.length > 0) entry.diffs = diffs;
      report.conflicts.push(entry);
      report.preservedDestination.push(`${type}:${id}`);
    }
    report.actions.push({ type, id, action });
  };

  for (const [cfgId, rec] of configEntries) {
    const ex = destConfigs.get(cfgId);
    const diff = ex ? diffConfigRecords(rec, ex) : { equal: false, diffs: [] };
    register('config', cfgId, planRecordAction(ex, diff.equal, overwrite), 'Destination config differs from source.', diff.diffs);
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
  for (const ee of eventEntries) {
    const act = destEventUids.has(ee.eventUid) ? 'unchanged' : 'import';
    register('analyticsEvent', ee.eventUid, act, '');
  }
  for (const conn of connectors) {
    const ex = destConns.get(conn.id);
    register('connector', conn.id, planRecordAction(ex, ex ? connectorEqual(conn, ex) : false, overwrite), 'Destination connector configuration differs from source.');
  }
  for (const bp of profiles) {
    const ex = destProfs.get(bp.configId);
    register('businessProfile', bp.configId, planRecordAction(ex, ex ? profileEqual(bp.profile, ex.profile) : false, overwrite), 'Destination business profile differs from source.');
  }

  // Dry-run returns the exact conflict-aware plan (INCLUDING analytics!) without writing anything!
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
        await targetAdapter.setConversationResolved(sid, Boolean(c.resolved), null);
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
    for (const ee of eventEntries) {
      const act = actionMap.get(`analyticsEvent:${ee.eventUid}`);
      if (act === 'import') {
        const inserted = await targetAdapter.importAnalyticsEvent(ee.event, ee.eventUid);
        if (inserted) report.counts.analyticsEvents.migrated += 1;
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
      if (!preservedSet.has(`config:${cfgId}`)) {
        const diff = diffConfigRecords(rec, dc);
        if (!diff.equal) {
          mismatches.push(`Config "${cfgId}" full-content reconciliation mismatch (${diff.diffs.map(d => d.field).join(', ')}).`);
        }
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
    const destEvCountByUid = new Map();
    for (const e of (dest.analyticsEvents || [])) {
      if (e.eventUid) destEvCountByUid.set(e.eventUid, (destEvCountByUid.get(e.eventUid) || 0) + 1);
    }
    for (const ee of eventEntries) {
      const cnt = destEvCountByUid.get(ee.eventUid) || 0;
      if (cnt !== 1) {
        mismatches.push(`Analytics event "${ee.eventUid}" reconciliation mismatch: expected 1, got ${cnt}.`);
      }
    }

    report.reconciliation.mismatches = mismatches;
    if (mismatches.length > 0) {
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
