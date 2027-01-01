-- Embeddable Chatbot v3.0 — PostgreSQL / Supabase Migration
-- Safe to run repeatedly (idempotent).

CREATE TABLE IF NOT EXISTS ec_configs (
  id TEXT PRIMARY KEY,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  draft_json JSONB,
  published_json JSONB,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS ec_config_versions (
  id BIGSERIAL PRIMARY KEY,
  config_id TEXT NOT NULL REFERENCES ec_configs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  config_json JSONB NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (config_id, version)
);

CREATE INDEX IF NOT EXISTS idx_ec_config_versions_lookup
  ON ec_config_versions (config_id, version DESC);

CREATE TABLE IF NOT EXISTS ec_leads (
  id TEXT PRIMARY KEY,
  config_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  preferred_contact TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'qualified', 'resolved', 'closed')),
  notes TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  page_url TEXT NOT NULL DEFAULT '',
  consent_given BOOLEAN NOT NULL DEFAULT TRUE,
  notification_status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ec_leads_config_created
  ON ec_leads (config_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ec_leads_dedupe
  ON ec_leads (config_id, LOWER(email), created_at DESC);

CREATE TABLE IF NOT EXISTS ec_conversations (
  session_id TEXT PRIMARY KEY,
  config_id TEXT NOT NULL,
  messages_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  resolved BOOLEAN NOT NULL DEFAULT FALSE,
  message_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ec_conversations_config_updated
  ON ec_conversations (config_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS ec_unanswered (
  id TEXT PRIMARY KEY,
  config_id TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  sample_question TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'dismissed')),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (config_id, topic_key)
);

CREATE INDEX IF NOT EXISTS idx_ec_unanswered_config_count
  ON ec_unanswered (config_id, status, count DESC);

CREATE TABLE IF NOT EXISTS ec_feedback (
  id TEXT PRIMARY KEY,
  config_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  rating TEXT NOT NULL CHECK (rating IN ('up', 'down')),
  comment TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ec_feedback_config_created
  ON ec_feedback (config_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ec_analytics_events (
  id BIGSERIAL PRIMARY KEY,
  config_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ec_analytics_config_created
  ON ec_analytics_events (config_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ec_connectors (
  id TEXT PRIMARY KEY,
  config_id TEXT NOT NULL,
  source_key TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 0,
  definition_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ec_connectors_config
  ON ec_connectors (config_id, priority DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS ec_business_profiles (
  config_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  profile_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
