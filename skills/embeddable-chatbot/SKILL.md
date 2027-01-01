---
name: embeddable-chatbot-builder
description: Builds, configures, enriches, and embeds a production-ready AI website chat widget powered by Google Gemini with one script tag. Supports Shadow DOM style isolation, SSE streaming, Markdown replies, quick replies, and lead capture. Optionally uses Agensi enrichment tools (company info, verified contact emails, Trustpilot/Google reviews) to auto-generate a grounded knowledge base. Use when adding an AI chatbot, live support widget, or lead-capture assistant to any website.
license: MIT
compatibility: Requires Node.js 18+ for the Express backend and automated checks. Optional GEMINI_API_KEY enables live Google Gemini responses (falls back to grounded local KB answers without a key). Works in Claude Code, Codex CLI, Cursor, and Agensi-compatible agents.
metadata:
  author: akul9rev
  version: "2.0.0"
---

# Embeddable Chatbot Builder Skill

Deploy a complete, brand-matched AI customer support and lead-capture chatbot onto any website in minutes — from company enrichment to live `<script>` embed.

## When to Use This Skill

- A user wants to add an AI chat widget to an HTML, React, Next.js, Vue, Shopify, or WordPress site.
- A user wants a chatbot grounded in their company's real services, pricing, FAQs, contact email, and customer reviews.
- A user wants to turn a business domain or prospect into a ready-to-demo embedded chatbot with lead capture.

## End-to-End Workflow

### Step 1: Gather & Enrich Company Context

Collect the following facts for the target website/business (ask the user only for anything missing):

- `businessName`, `configId` (slug: lowercase letters, digits, hyphens)
- Brand colors (`primaryColor`, `secondaryColor`), preferred `theme` (`dark` or `light`), and `position`
- Core offerings/services, pricing summary, business hours, and 3–6 common FAQs
- Public support/contact email (`contactEmail`)
- Social proof (`rating`, e.g. Trustpilot or Google reviews summary)

**Optional Agensi Tool Enrichment (when available in your agent environment):**
1. Call a **company enrichment** tool on the target domain to pull description, services, industry, and brand summary.
2. Call an **email finder / verifier** tool to retrieve a verified public support or sales email address.
3. Call a **Trustpilot or Google Reviews** tool to extract the overall rating and the top 3 recurring customer praise points or FAQs.
4. Never fabricate prices, emails, or ratings — omit any field you could not verify.

### Step 2: Generate the Widget Configuration

Use `assets/config-template.json` and `references/config-schema.md`, or run the bundled generator script:

```bash
node scripts/scaffold-config.js \
  --id acme-corp \
  --name "Acme Corp" \
  --email support@acme.com \
  --primary "#6366f1" \
  --secondary "#06b6d4" \
  --theme dark \
  --rating "4.8/5 on Trustpilot" \
  --out backend/configs/acme-corp.json
```

Then enrich the generated JSON's `knowledgeBase` (`description`, `services`, `pricing`, `hours`, `faqs`) and `quickReplies` with the verified facts from Step 1.

### Step 3: Start & Verify the Backend

1. Ensure dependencies are installed inside the backend folder (`npm install`).
2. Copy `env.example` to `.env`:
   - Set `GEMINI_API_KEY` from Google AI Studio for live Gemini AI streaming (`@google/genai`).
   - Optionally pin `GEMINI_MODEL` (defaults to `gemini-flash-latest`).
   - Set `ALLOWED_ORIGINS` to your production site domain(s) (or `*` for unrestricted embedding).
   - Set `ADMIN_API_KEY` to protect `GET /api/leads` and `PUT /api/widget/config/:configId`.
3. Run `npm test` to verify health, config isolation, fallback engine, lead validation, and `/embed.js` safety.
4. Run `npm start` and verify `GET http://localhost:3000/api/health` returns `"status": "healthy"`.

### Step 4: Embed on the Target Website

Insert **one single `<script>` tag** right before `</body>` (no global JS object needed):

```html
<script
  src="https://YOUR-CHATBOT-SERVER/embed.js"
  data-config="acme-corp"
  data-title="Acme Corp"
  data-color="#18181b"
  data-theme="light"
  data-position="bottom-right"
  async
></script>
```

Or an ultra-short URL form for no-code builders:

```html
<script src="https://YOUR-CHATBOT-SERVER/embed.js?config=acme-corp&theme=light" async></script>
```

Framework notes:
- **Next.js (App Router)**: Use `<Script src="https://YOUR-CHATBOT-SERVER/embed.js" data-config="acme-corp" data-theme="light" strategy="afterInteractive" />` in `app/layout.tsx`.
- **React / Vite**: Paste the single `<script>` tag inside `index.html` before `</body>`.
- **WordPress / Shopify / Webflow / Framer**: Paste the 1-line `<script>` tag into your site's footer custom code box.

### Step 5: Verify Delivery

Confirm all of the following before finishing:
- [ ] Chat bubble renders cleanly without affecting host website styles (Shadow DOM isolation).
- [ ] Opening the chat shows the custom title, welcome message, and quick-reply chips.
- [ ] Sending a question streams a grounded reply (either live Gemini AI or local KB fallback).
- [ ] Submitting the lead capture form (envelope icon) returns HTTP 201 and records the lead.
- [ ] `GET /api/widget/config/<id>` does **not** leak `systemPrompt` or internal `knowledgeBase` fields.
- [ ] Refer the user to `references/deployment-guide.md` when they are ready to deploy publicly.

## Security Rules

- Never commit `.env` or hardcode `GEMINI_API_KEY` or `ADMIN_API_KEY` in frontend code or widget configs.
- Never place unescaped user input in inline scripts or HTML.
- Always configure `ALLOWED_ORIGINS` and `ADMIN_API_KEY` before exposing the backend publicly.
