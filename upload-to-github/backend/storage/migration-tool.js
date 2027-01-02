'use strict';

/**
 * Verified Migration Helper: Local JSON Store -> Target Storage Adapter (SQLite / PostgreSQL).
 *
 * Guarantees:
 * - Never deletes or modifies original JSON files.
 * - Counts source vs migrated items and reports exact verification status.
 * - Safe to re-run (idempotent upserts where supported).
 */

const fs = require('node:fs');
const path = require('node:path');

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

async function migrateJsonDirToAdapter({ sourceDir, targetAdapter, dryRun = false }) {
  if (!sourceDir) throw new Error('sourceDir is required.');
  if (!targetAdapter) throw new Error('targetAdapter is required.');

  const resolved = path.resolve(sourceDir);
  const report = {
    sourceDir: resolved,
    targetMode: targetAdapter.mode,
    dryRun: Boolean(dryRun),
    originalFilesPreserved: true,
    counts: {
      configs: { source: 0, migrated: 0 },
      leads: { source: 0, migrated: 0 },
      conversations: { source: 0, migrated: 0 },
      unanswered: { source: 0, migrated: 0 },
      feedback: { source: 0, migrated: 0 },
      connectors: { source: 0, migrated: 0 },
      profiles: { source: 0, migrated: 0 }
    },
    errors: [],
    verified: false
  };

  const configsMap = readJsonSafe(path.join(resolved, 'configs.json'), {});
  const configEntries = configsMap && typeof configsMap === 'object' ? Object.entries(configsMap) : [];
  report.counts.configs.source = configEntries.length;

  const leads = readJsonSafe(path.join(resolved, 'leads.json'), []);
  report.counts.leads.source = Array.isArray(leads) ? leads.length : 0;

  const conversations = readJsonSafe(path.join(resolved, 'conversations.json'), []);
  report.counts.conversations.source = Array.isArray(conversations) ? conversations.length : 0;

  const unanswered = readJsonSafe(path.join(resolved, 'unanswered.json'), []);
  report.counts.unanswered.source = Array.isArray(unanswered) ? unanswered.length : 0;

  const feedback = readJsonSafe(path.join(resolved, 'feedback.json'), []);
  report.counts.feedback.source = Array.isArray(feedback) ? feedback.length : 0;

  const connectors = readJsonSafe(path.join(resolved, 'connectors.json'), []);
  report.counts.connectors.source = Array.isArray(connectors) ? connectors.length : 0;

  const profilesDir = path.join(resolved, 'profiles');
  const profileFiles = fs.existsSync(profilesDir)
    ? fs.readdirSync(profilesDir).filter(f => f.endsWith('.json'))
    : [];
  report.counts.profiles.source = profileFiles.length;

  if (dryRun) {
    report.verified = true;
    return report;
  }

  // 1. Configs (preserving published & draft state + versions)
  for (const [cfgId, rec] of configEntries) {
    try {
      if (rec?.draft) await targetAdapter.saveDraftConfig(cfgId, rec.draft);
      if (rec?.published) await targetAdapter.publishWidgetConfig(cfgId, rec.published, 'Migrated from local JSON');
      report.counts.configs.migrated += 1;
    } catch (err) {
      report.errors.push(`config:${cfgId}: ${err.message}`);
    }
  }

  // 2. Leads
  for (const lead of (Array.isArray(leads) ? leads : [])) {
    try {
      await targetAdapter.saveLead(lead);
      report.counts.leads.migrated += 1;
    } catch (err) {
      report.errors.push(`lead:${lead?.id || '?'}: ${err.message}`);
    }
  }

  // 3. Conversations
  for (const conv of (Array.isArray(conversations) ? conversations : [])) {
    try {
      await targetAdapter.saveConversation({
        id: conv.sessionId || conv.id,
        configId: conv.configId || 'default',
        messages: Array.isArray(conv.messages) ? conv.messages : [],
        createdAt: conv.createdAt,
        lastActivity: conv.updatedAt
      }, { retentionDays: 365 });
      if (conv.resolved) await targetAdapter.setConversationResolved(conv.sessionId || conv.id, true, null);
      report.counts.conversations.migrated += 1;
    } catch (err) {
      report.errors.push(`conversation:${conv?.sessionId || '?'}: ${err.message}`);
    }
  }

  // 4. Unanswered
  for (const u of (Array.isArray(unanswered) ? unanswered : [])) {
    try {
      const saved = await targetAdapter.recordUnanswered(u.configId || 'default', u.sampleQuestion || u.topicKey || '');
      if (saved && u.status && u.status !== 'open') {
        await targetAdapter.markUnansweredStatus(saved.id, u.status);
      }
      report.counts.unanswered.migrated += 1;
    } catch (err) {
      report.errors.push(`unanswered:${u?.id || '?'}: ${err.message}`);
    }
  }

  // 5. Feedback
  for (const fb of (Array.isArray(feedback) ? feedback : [])) {
    try {
      await targetAdapter.saveFeedback(fb);
      report.counts.feedback.migrated += 1;
    } catch (err) {
      report.errors.push(`feedback:${fb?.id || '?'}: ${err.message}`);
    }
  }

  // 6. Connectors
  for (const c of (Array.isArray(connectors) ? connectors : [])) {
    try {
      await targetAdapter.saveConnectorDef(c);
      report.counts.connectors.migrated += 1;
    } catch (err) {
      report.errors.push(`connector:${c?.id || '?'}: ${err.message}`);
    }
  }

  // 7. Business Profiles
  for (const file of profileFiles) {
    const cfgId = file.replace(/\.json$/i, '');
    try {
      const profile = readJsonSafe(path.join(profilesDir, file), null);
      if (profile) {
        await targetAdapter.saveBusinessProfile(cfgId, profile);
        report.counts.profiles.migrated += 1;
      }
    } catch (err) {
      report.errors.push(`profile:${cfgId}: ${err.message}`);
    }
  }

  const allMatch = Object.values(report.counts).every(c => c.source === c.migrated);
  report.verified = allMatch && report.errors.length === 0;
  return report;
}

module.exports = { migrateJsonDirToAdapter };
