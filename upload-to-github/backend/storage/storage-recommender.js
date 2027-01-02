'use strict';

/**
 * Guided Storage Recommendation Engine (v4.0).
 *
 * Recommends owner-controlled application storage honestly based on the
 * owner's existing environment without claiming unimplemented adapters exist
 * or assuming ephemeral hosting persists local files.
 */

const { STORAGE_CAPABILITIES } = require('./storage-adapter');

function recommendStorage(input = {}) {
  const hosting = String(input.hosting || 'unknown').toLowerCase().trim();
  const existingDb = String(input.existingDb || 'none').toLowerCase().trim();
  const expectedScale = String(input.expectedScale || 'small').toLowerCase().trim();
  const hasPersistentVolume = Boolean(input.hasPersistentVolume);

  const isServerlessOrEphemeral = ['serverless', 'render-free', 'vercel', 'netlify', 'cloudflare', 'ephemeral', 'heroku'].includes(hosting);
  const isMultiInstance = expectedScale === 'large' || expectedScale === 'enterprise' || Boolean(input.multiInstance);

  // 1. Existing compatible PostgreSQL / Supabase / Neon
  if (['postgres', 'postgresql', 'supabase', 'neon'].includes(existingDb)) {
    const label = existingDb === 'supabase' ? 'Supabase (PostgreSQL)'
      : existingDb === 'neon' ? 'Neon (PostgreSQL)'
        : 'PostgreSQL';
    return {
      recommendedMode: 'postgres',
      implemented: STORAGE_CAPABILITIES.postgres.implemented,
      title: `Use your existing ${label} database (separate chatbot schema/tables)`,
      reason: 'Keeps chatbot configurations, leads, and profiles inside your own durable database while leaving your original business tables untouched.',
      persistence: 'Durable across restarts and deployments',
      schemaIsolationNote: 'Use a dedicated schema (e.g. `chatbot`) or the prefixed `ec_*` tables with limited runtime credentials.',
      requiredEnv: ['DATABASE_URL', 'STORAGE_MODE=postgres', 'REQUIRE_PERSISTENT_DB=true'],
      alternatives: isServerlessOrEphemeral ? [] : ['sqlite (only on a single-instance server with a confirmed persistent disk)']
    };
  }

  // 2. Serverless / ephemeral hosting MUST use external persistent DB
  if (isServerlessOrEphemeral || isMultiInstance) {
    return {
      recommendedMode: 'postgres',
      implemented: STORAGE_CAPABILITIES.postgres.implemented,
      title: isMultiInstance ? 'Connect managed PostgreSQL for multi-instance scale' : 'Connect an external PostgreSQL database (Supabase, Neon, or managed Postgres)',
      reason: isMultiInstance
        ? 'Multiple server instances cannot safely share a single local SQLite file.'
        : 'Ephemeral/serverless filesystems can reset on redeploy or sleep, risking loss of leads and settings. SQLite is NOT safe without a confirmed persistent volume.',
      persistence: 'Durable across restarts, sleeps, and redeployments',
      schemaIsolationNote: 'Keep chatbot application tables separate from your live product/order tables.',
      requiredEnv: ['DATABASE_URL', 'STORAGE_MODE=postgres', 'REQUIRE_PERSISTENT_DB=true'],
      alternatives: ['Move to a persistent VPS with a mounted volume if you prefer SQLite']
    };
  }

  // 3. Existing MySQL / MariaDB / MongoDB — be honest that app-storage adapter is planned
  if (['mysql', 'mariadb', 'mongodb', 'mongo', 'firebase', 'firestore'].includes(existingDb)) {
    return {
      recommendedMode: 'postgres',
      implemented: STORAGE_CAPABILITIES.postgres.implemented,
      title: 'Use dedicated PostgreSQL (or SQLite on a persistent VPS) for chatbot settings',
      reason: `Application-storage adapter for ${existingDb} is currently planned, not yet implemented. Your existing ${existingDb} business data can still remain where it is while chatbot settings/leads are stored durably in PostgreSQL or SQLite.`,
      persistence: 'Durable once connected to PostgreSQL or a confirmed persistent SQLite volume',
      schemaIsolationNote: 'Your existing business database is never modified.',
      requiredEnv: hasPersistentVolume
        ? ['STORAGE_MODE=sqlite', 'SQLITE_PATH=/var/data/chatbot.sqlite', 'SQLITE_PERSISTENT_CONFIRMED=true']
        : ['DATABASE_URL', 'STORAGE_MODE=postgres', 'REQUIRE_PERSISTENT_DB=true'],
      alternatives: ['Wait for native MySQL/MongoDB app-storage adapters (planned)']
    };
  }

  // 4. Single-instance persistent VPS / self-hosted server with confirmed volume
  if (hasPersistentVolume || ['vps', 'vm', 'docker-volume', 'self-hosted'].includes(hosting)) {
    return {
      recommendedMode: 'sqlite',
      implemented: STORAGE_CAPABILITIES.sqlite.implemented,
      title: 'Built-in SQLite on your server’s persistent volume',
      reason: 'Zero extra database account needed. Uses Node’s built-in transactional SQLite engine with WAL mode, versioned migrations, and real backup support.',
      persistence: hasPersistentVolume
        ? 'Owner-confirmed persistent volume (verify your host preserves this path across redeploys)'
        : 'Confirm your hosting volume survives restarts before enabling in production',
      schemaIsolationNote: 'Stored in a single owner-controlled `.sqlite` file.',
      requiredEnv: ['STORAGE_MODE=sqlite', 'SQLITE_PATH=/var/data/chatbot.sqlite', 'SQLITE_PERSISTENT_CONFIRMED=true'],
      alternatives: ['PostgreSQL (recommended if you later add multiple server instances)']
    };
  }

  // 5. Unknown environment — recommend confirming persistence or connecting managed PostgreSQL
  return {
    recommendedMode: 'postgres',
    implemented: STORAGE_CAPABILITIES.postgres.implemented,
    title: 'Connect managed PostgreSQL — or confirm a persistent disk for SQLite',
    reason: 'Without confirming that your server keeps files across restarts, an external PostgreSQL database (such as Supabase or Neon) is the safest choice against silent data loss.',
    persistence: 'Unconfirmed until you connect PostgreSQL or confirm a persistent volume',
    schemaIsolationNote: 'Never use browser localStorage or temporary JSON files for real customer leads.',
    requiredEnv: ['DATABASE_URL', 'STORAGE_MODE=postgres', 'REQUIRE_PERSISTENT_DB=true'],
    alternatives: ['SQLite (if your server has a persistent mounted volume)']
  };
}

module.exports = { recommendStorage };
