# Embeddable Chatbot v2.1

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/akul9rev/Embeddable_Chatbot)

A customizable, **single-script-tag** AI chat widget powered by **Google Gemini (`@google/genai`)** with **Shadow DOM style isolation**, **real-time SSE streaming**, **Markdown replies**, **quick-reply chips**, **lead capture** (with optional **PostgreSQL/Supabase** + **webhook forwarding**), **iframe embed**, **Paste-URL auto-setup**, and **3 ready-to-try example businesses**.

> **Current scope & honesty note:** This repo is designed for **self-hosted single-tenant sites and live demos**. When `DATABASE_URL` is omitted, leads and runtime config updates fall back to local JSON files (which are ephemeral on redeploying free hosts). For real customer traffic, connect **Supabase PostgreSQL (`DATABASE_URL`)** and/or **`LEAD_WEBHOOK_URL`**, set **`ALLOWED_ORIGINS`** to your domains, and set **`ADMIN_API_KEY`**. Multi-tenant per-business auth is not yet included.

## Features

- **One Script Tag Embed (`/embed.js`)**: Works on static HTML, React, Next.js, Vue, Shopify, WordPress, and Webflow.
- **Shadow DOM Isolation**: Host website CSS never breaks the widget, and widget styles never leak into the host page.
- **Modern Google Gemini SDK (`@google/genai`)**: Multi-turn conversations with grounded `systemInstruction`, company knowledge base, and real-time Server-Sent Events streaming (`/api/chat/stream`).
- **Smart Local Fallback Mode**: Works right out of the box even without a `GEMINI_API_KEY`, answering from your JSON knowledge base (`faqs`, `pricing`, `services`, `hours`, `contactEmail`, `rating`).
- **Built-In Lead Capture**: Visitors can submit their name, email, and question straight inside the widget (`POST /api/leads`). Admin reads are protected by `ADMIN_API_KEY`.
- **Safe Markdown Rendering**: Supports `**bold**`, `*italic*`, inline code, code blocks, lists, and safe links with full XSS escaping.
- **3 Example Business Presets**: Switch live between **Noir Vogue** (fashion store), **Brightleaf Dental** (local clinic), and **Default** (SaaS support) in `upload-to-github/backend/configs/`.
- **Optional PostgreSQL + Webhook Persistence**: Set `DATABASE_URL` (e.g. Supabase) to persist leads and updated configs in Postgres (auto-creates tables), and/or `LEAD_WEBHOOK_URL` to forward new leads immediately to Slack, Discord, Zapier, Make, or n8n.
- **Demo Abuse & Cost Guardrails**: Dedicated per-IP chat rate limit (`CHAT_RATE_LIMIT_MAX`) plus an optional global daily AI cap (`DAILY_AI_REQUEST_CAP`) that gracefully falls back to the local KB engine instead of running up API bills.
- **Interactive Demo & Playground**: Open `http://localhost:3000/` to test presets, switch light/dark themes, paste your site URL to auto-fill branding, and copy your embed snippet (`HTML`, `1-Line URL`, `iframe`, `Next.js`).
- **Deployment Ready**: Includes both **`railway.json`** (recommended — always-on, no cold-start sleep) and **`render.yaml`**.
- **Agent Skill Package**: Open `SKILL.md` package in `skills/embeddable-chatbot/` (note: verify marketplace age/terms requirements before listing on third-party marketplaces).

## Quick Start

```bash
cd upload-to-github
npm install
cp env.example .env      # Optional: add GEMINI_API_KEY for live Gemini AI
npm start
```

Then open **http://localhost:3000/** to see the live demo and widget playground.

## Embed on Any Website

Literally **one single `<script>` tag** — no global config object needed:

```html
<script
  src="https://YOUR-SERVER/embed.js"
  data-config="noir-vogue"
  data-title="Noir Vogue"
  data-color="#18181b"
  data-theme="light"
  data-position="bottom-right"
  async
></script>
```

Or an **ultra-short 1-line URL** (great for Shopify, WordPress, Webflow, Framer):

```html
<script src="https://YOUR-SERVER/embed.js?config=noir-vogue&title=Noir+Vogue&color=18181b&theme=light" async></script>
```

### Embed via `<iframe>` (for platforms that block custom `<script>` tags)

```html
<iframe
  src="https://YOUR-SERVER/embed-frame?config=noir-vogue&title=Noir+Vogue&color=18181b&theme=light"
  title="Noir Vogue"
  style="width:380px;height:560px;border:1px solid #e7e5e4;border-radius:18px;"
  allow="clipboard-write"
></iframe>
```

*(The legacy `window.EMBEDDABLE_CHATBOT_CONFIG` object is still supported if you prefer it.)*

## API Endpoints

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | Public | Server health, AI provider status, model, active sessions |
| `GET` | `/embed.js?config=<id>` | Public | Safe one-line JS embed loader (`data-*` & query overrides) |
| `GET` | `/embed-frame?config=<id>` | Public | Standalone `<iframe>` chat widget (works where scripts are blocked) |
| `GET` | `/api/widget/configs` | Public | List available brand config summaries |
| `GET` | `/api/widget/config/:id` | Public | Public widget config (private prompt/KB stripped) |
| `POST` | `/api/widget/generate-from-url` | Public (rate-limited) | SSRF-safe metadata importer that builds a starter widget config from a website URL |
| `PUT` | `/api/widget/config/:id` | `ADMIN_API_KEY` | Create/update a brand config |
| `POST` | `/api/chat` | Public (rate-limited) | Standard chat completion |
| `POST` | `/api/chat/stream` | Public (rate-limited) | SSE streaming chat completion |
| `GET` | `/api/chat/history/:sessionId` | Public | Fetch session conversation history |
| `DELETE` | `/api/chat/history/:sessionId` | Public | Clear session conversation history |
| `POST` | `/api/leads` | Public (rate-limited) | Submit visitor contact details (+ optional webhook dispatch) |
| `GET` | `/api/leads` | `ADMIN_API_KEY` | Retrieve captured leads (Postgres or local JSON) |
| `DELETE` | `/api/leads/:leadId` | `ADMIN_API_KEY` | Delete a lead by ID (retention / GDPR cleanup) |

## Testing & Build

```bash
cd upload-to-github
npm test         # Run automated API & unit tests
npm run check    # Syntax-check backend & widget JS
npm run build    # Build dist/embeddable-chatbot.js & .min.js
```

## Agensi.io Agent Skill

The `skills/embeddable-chatbot/` folder is ready to package and upload to [Agensi.io](https://www.agensi.io/sell):

- `SKILL.md` — YAML frontmatter + end-to-end instructions for Claude Code, Codex CLI, and Cursor
- `references/config-schema.md` — Full configuration & KB reference
- `references/deployment-guide.md` — Hosting & environment variable guide
- `assets/config-template.json` — Ready-to-customize brand JSON template
- `scripts/scaffold-config.js` — Zero-dependency brand config generator CLI

To zip it for upload (PowerShell):

```powershell
Compress-Archive -Path skills\embeddable-chatbot -DestinationPath embeddable-chatbot-builder-skill.zip -Force
```

## Security Notes

- `GEMINI_API_KEY` and `ADMIN_API_KEY` live strictly in `.env` on the server (never exposed to browser JS).
- `/embed.js` uses `JSON.stringify` serialization (zero JS injection).
- Widget escapes all HTML before Markdown rendering (zero XSS).
- Set `ALLOWED_ORIGINS` and `ADMIN_API_KEY` in production.

## License

MIT
