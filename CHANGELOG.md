# Changelog

## v3.0.0 — Complete Platform Upgrade

### Fixed
- Removed all developer-facing placeholders (`GEMINI_API_KEY`, `local demo mode`, `default.json`, unverified `24/7` claims) from visitor-facing responses.
- Fixed mixed-intent matching so `"Thanks, what are your opening hours?"` answers opening hours instead of gratitude.
- Fixed broken quick replies (e.g., Noir Vogue `"Style an outfit"` now returns concrete grounded pairings).
- Separated fictional demo configs (`isDemo: true`) from owner-created configs and blocked publishing placeholder `example.com` emails on non-demo configs.

### Added
- **Guided Website Onboarding (`robots.txt`-respecting bounded extraction)**: Reads homepage + up to 5 permitted public pages, extracts JSON-LD (`FAQPage`, `Organization`, `LocalBusiness`), meta, brand color, logo, contacts, social/booking links, and policy snippets with provenance (`sourceUrl`, `extractedAt`, `verified: false`, `approved: false`).
- **Owner Dashboard (`/dashboard`, `/onboarding`)**: Overview metrics, 6-step onboarding wizard, editable Knowledge Base (with CSV/Markdown/JSON import, export, versioning, and 1-click rollback), Appearance, Unanswered Questions (grouped + PII-redacted + approve-to-FAQ), Leads (status workflow, notes, CSV export, delete), Conversations, Installation snippets, and Settings diagnostics.
- **Persistent PostgreSQL/Supabase Storage (`backend/storage.js`, `migrations/001_init.sql`)**: Full schema for configs, versions, leads, conversations, unanswered topics, feedback, and analytics events, plus `REQUIRE_PERSISTENT_DB=true` guard.
- **Modular Notification Adapter (`backend/notifications.js`)**: Webhook + Resend-compatible email API with idempotency keys and bounded retries.
- **Business-Scoped Auth (`backend/auth.js`)**: Supports global `ADMIN_API_KEY` and per-business `BUSINESS_API_KEYS`.
- **Upgraded Deterministic Fallback Engine (`backend/fallback-engine.js`)**: Typo tolerance, English/Hindi/Hinglish support, follow-up context awareness, confidence thresholds, and 100+ question evaluation dataset.
- **Upgraded Shadow DOM Widget**: System theme, stop generating, retry failed message, feedback thumbs, expand/collapse, source links, configured contact pills (Email/Call/WhatsApp/Booking), unread badge, offline recovery, safe-area mobile layout, JS API, and DOM events.
- **Redesigned Landing Page**: 6 complete fictional business demos (Fashion, Restaurant, SaaS, Education, Portfolio, Clinic), platform install snippets, privacy overview, and FAQ.
- **Docker & Self-Hosting**: `Dockerfile`, `docker-compose.yml`, `railway.json`, `render.yaml`, and full `docs/` set.

## v2.1.0
- Added optional `pg` storage adapter, `LEAD_WEBHOOK_URL`, `DAILY_AI_REQUEST_CAP`, `CHAT_RATE_LIMIT_MAX`, `brightleaf-clinic` preset, and `railway.json`.

## v2.0.0
- Migrated to `@google/genai`, added SSE streaming, Shadow DOM isolation, single-script `data-*` embed, URL query overrides, `/embed-frame` iframe embed, bookmarklet, SSRF-safe URL metadata import, and Agensi-compatible `SKILL.md`.
