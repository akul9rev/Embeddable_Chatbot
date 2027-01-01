# Migration Guide (v2.x → v3.0)

## Backwards Compatibility Preserved
- Single-script embeds (`/embed.js`), URL query overrides, `/embed-frame`, and `window.EMBEDDABLE_CHATBOT_CONFIG` continue to work.
- `PUT /api/widget/config/:id`, `GET /api/leads`, and `DELETE /api/leads/:leadId` remain available as aliases.

## What Changed
1. Local fallback responses no longer mention `GEMINI_API_KEY`, `local demo mode`, or `default.json`.
2. `default.json` now represents the fictional **CloudDesk** SaaS demo preset (`isDemo: true`). Create your own business config via `/dashboard#onboarding` or `POST /api/admin/configs` so zero placeholder values appear.
3. Widget `localStorage` keys moved from `ec_v2_*` to `ec_v3_*` to avoid loading stale message shapes.
4. Set `DATABASE_URL` and `REQUIRE_PERSISTENT_DB=true` for live production deployments; existing `upload-to-github/data/leads.json` is read automatically if present in local mode.
5. Run `npm install` inside `upload-to-github` after pulling v3.0 to ensure updated dependencies are installed.
