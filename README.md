# Embeddable Chatbot v3.0

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/akul9rev/Embeddable_Chatbot)

**Turn your website into an intelligent customer support and lead generation assistant in minutes.**

An open-source, self-hostable AI chat widget powered by **Google Gemini (`@google/genai`)** with a strong **zero-API-key fallback engine**, **Shadow DOM isolation**, **guided website onboarding**, **Owner Dashboard**, **PostgreSQL/Supabase persistence**, **unanswered-question improvement loop**, and **one-line embedding**.

> **Honest Scope Note:** Designed for self-hosted businesses, agencies, and developers. In local development (no `DATABASE_URL`), data writes to `upload-to-github/data/store/`. For real customer websites, configure `DATABASE_URL` (PostgreSQL / Supabase), `REQUIRE_PERSISTENT_DB=true`, `ADMIN_API_KEY`, and `ALLOWED_ORIGINS`.

---

## Core Capabilities

- **Universal Read-Only Data Connectors** ([docs/CONNECTORS.md](docs/CONNECTORS.md)): Connect existing **PostgreSQL / Supabase**, **REST APIs**, **Website content**, **JSON**, **CSV**, and **Markdown / Text / PDFs** (`unpdf`) with strict allowlists, read-only SQL transactions, zero AI-generated SQL, and HMAC-signed customer-level isolation. *(MySQL, MongoDB, and Firebase interfaces are reserved / planned — not yet implemented.)*
- **Tool-Calling AI Agent**: Native Gemini Function Calling (`@google/genai`) when `GEMINI_API_KEY` is configured, plus a deterministic zero-API-key tool router handling budget queries, live inventory, dietary menu filters, appointment slots, docs RAG, and protected customer order lookups.
- **One-line embed** (`<script src=".../embed.js" data-config="..." async></script>`), URL overrides, `<iframe>` embed, React/Next.js/Vue, and Google Tag Manager.
- **No-API-key fallback engine** supporting English, Hindi, Hinglish, typo tolerance, mixed intents (`"Thanks, what are your opening hours?"`), follow-ups, and honest refusal on missing facts.
- **Guided Website Onboarding** (`/dashboard#onboarding`): checks `robots.txt`, extracts up to 6 public pages (About, Pricing, FAQ, Contact, Policies + JSON-LD), shows provenance, requires owner approval before publishing.
- **Owner Dashboard** (`/dashboard`): Overview (real metrics), Knowledge Base (CSV/Markdown/JSON import, export, versioning & rollback), Appearance, Unanswered Questions (PII-redacted + approve-to-FAQ), Leads (status workflow, notes, CSV export, delete), Conversations, Installation, and Settings.
- **Shadow DOM Widget**: Light / Dark / System themes, SSE streaming, stop generating, retry, feedback thumbs, expand/collapse, configured contact links (Email / Call / WhatsApp / Booking), unread badge, offline recovery, safe-area mobile layout, and clean JS API/events.
- **Persistent Storage & Notifications**: PostgreSQL/Supabase migration (`backend/migrations/001_init.sql`), atomic local JSON dev mode, webhook + Resend-compatible email adapter with retries & idempotency keys.
- **6 Fictional Demo Businesses**: Fashion (`noir-vogue`), Restaurant (`spice-garden`), SaaS (`default` / CloudDesk), Education (`apex-academy`), Portfolio (`maya-studio`), and Healthcare (`brightleaf-clinic`).

---

## Quick Start

```bash
cd upload-to-github
npm install
cp env.example .env      # Optional: set GEMINI_API_KEY and ADMIN_API_KEY
npm start
```

- **Landing page & 6 live demos:** `http://localhost:3000/`
- **Owner Dashboard & Onboarding:** `http://localhost:3000/dashboard`
- **Health check:** `http://localhost:3000/api/health`

## One-Line Embed

```html
<script
  src="https://YOUR-SERVER/embed.js"
  data-config="noir-vogue"
  async
></script>
```

See [docs/INSTALLATION.md](docs/INSTALLATION.md) for React, Next.js, Vue, Shopify, WordPress, Webflow, Squarespace, Wix, GTM, and `<iframe>` guides.

## Documentation

- [Universal Business Understanding](docs/UNDERSTANDING.md) — Auto field mapping, variant atomicity, messy CSV wizard, schema discovery & 100k benchmarks
- [AI Providers (BYOK)](docs/AI-PROVIDERS.md) — Cloudflare Workers AI, Google Gemini, Groq, circuit breakers & cost avoidance
- [Offline / Local Intelligence](docs/OFFLINE-INTELLIGENCE.md) — Lite vs Smart profiles, BM25, E5 embeddings & limitations
- [AI Evaluation & Benchmarks](docs/AI-EVALUATION.md) — 214-case HTTP eval results, latency, memory & bundle metrics
- [Installation Guide](docs/INSTALLATION.md)
- [Configuration Reference](docs/CONFIGURATION.md)
- [Deployment Guide](docs/DEPLOYMENT.md) (Railway, Render, Docker, VPS, Supabase)
- [API Reference](docs/API.md)
- [Privacy & Data Handling](docs/PRIVACY.md)
- [Migration from v2.x](docs/MIGRATION.md)
- [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Security Policy](SECURITY.md)
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)

## Commands

```bash
cd upload-to-github
npm run check                  # Syntax checks across backend & widget
npm run build                  # Build widget + raw/min/gzip/brotli sizes
npm test                       # 47 unit, connector, provider (mocked) & HTTP tests
npm run eval                   # 108 fallback questions across 21 categories
npm run eval:agent             # 24 HTTP connector & multi-turn agent E2E cases
npm run eval:full              # 214 HTTP JSON & SSE intelligence cases
npm run benchmark              # Reproducible latency, memory & bundle benchmark
npm run preload:model          # Optional: download Xenova/multilingual-e5-small (q8)
```

## License

MIT — see existing repository ownership.
