# API Reference

## Public Endpoints

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Health, AI status, storage mode, daily cap usage, active sessions |
| `GET` | `/api/ready` | Readiness check verifying storage connectivity |
| `GET` | `/api/widget/configs` | Published widget summaries |
| `GET` | `/api/widget/config/:id` | Public widget configuration (private prompt & KB stripped) |
| `POST` | `/api/chat` | Standard chat completion (Gemini or fallback) |
| `POST` | `/api/chat/stream` | SSE streaming chat completion |
| `GET/DELETE` | `/api/chat/history/:sessionId` | Read or clear session history (same-origin by default) |
| `POST` | `/api/leads` | Submit enquiry (validates email + consent, deduplicates within 10 min) |
| `POST` | `/api/feedback` | Submit thumbs up/down feedback |
| `GET` | `/embed.js` | Single-script dynamic widget loader |
| `GET` | `/embed-frame` | Standalone `<iframe>` chat page |

## Admin & Onboarding Endpoints (`X-Admin-Key` or `Authorization: Bearer`)

Supports global `ADMIN_API_KEY` or per-business `BUSINESS_API_KEYS`.

| Method | Path | Description |
| :--- | :--- | :--- |
| `POST` | `/api/onboarding/extract` | Bounded `robots.txt`-respecting multi-page website extraction |
| `POST` | `/api/onboarding/import` | Import CSV, Markdown, text, or JSON FAQs |
| `GET/POST` | `/api/admin/configs` | List allowed configs / create blank draft (superadmin) |
| `GET/PUT/DELETE` | `/api/admin/configs/:id` | Read record / save draft / delete custom config |
| `POST` | `/api/admin/configs/:id/publish` | Validate & publish new version snapshot |
| `POST` | `/api/admin/configs/:id/rollback` | Restore prior published version |
| `GET` | `/api/admin/configs/:id/export` | Export config JSON |
| `GET` | `/api/admin/overview` | Real aggregated metrics (`?configId=&days=30`) |
| `GET` | `/api/admin/leads` | List/filter leads |
| `GET` | `/api/admin/leads/export.csv` | Formula-safe CSV export |
| `PATCH/DELETE` | `/api/admin/leads/:id` | Update status/notes or delete lead |
| `GET/PATCH/DELETE` | `/api/admin/conversations` | View, mark resolved, or delete stored transcripts |
| `GET/DELETE` | `/api/admin/unanswered` | List or delete redacted unanswered question topics |
| `POST` | `/api/admin/unanswered/:id/approve` | Promote question to approved FAQ and republish |
| `GET` | `/api/admin/settings` | Read-only safe diagnostics |
| `GET` | `/api/admin/install-check` | Verify config exists, is published, and check warnings |
