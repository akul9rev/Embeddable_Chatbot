# Embeddable Chatbot v3.0 — Progress Log

Branch: `feat/v3.0-platform` (branched from `main` @ `9ff44bf`, v2.1 baseline snapshot @ `4ee53b1`).

## Phases

- [x] **Phase 1 — Baseline & Correctness**: Removed customer-visible placeholders (`GEMINI_API_KEY`, `default.json`, `local demo mode`, unverified `24/7` claims, placeholder emails on non-demo configs), fixed mixed-intent matching (`"Thanks, what are your opening hours?"`), fixed Noir Vogue `"Style an outfit"`, built v3.0 deterministic fallback engine (English/Hindi/Hinglish, conservative typo tolerance, follow-ups, honest refusals), added 6 complete demo business configs, passed **108/108 (100.0%)** eval dataset.
- [x] **Phase 2 — Data & Reliability**: Added `backend/migrations/001_init.sql`, upgraded `backend/storage.js` (PostgreSQL/Supabase + atomic local JSON dev mode, `REQUIRE_PERSISTENT_DB=true` guard, draft/published versions, rollback, leads with status/notes/dedupe/CSV export/delete, optional conversations, unanswered topics, feedback, real analytics), `backend/notifications.js` (webhook + email HTTP with idempotency & retry), `backend/auth.js` (`ADMIN_API_KEY` + per-business `BUSINESS_API_KEYS`).
- [x] **Phase 3 — Intelligent Onboarding**: Upgraded `backend/url-inspector.js` (bounded `robots.txt`-respecting up to 6-page extractor, JSON-LD `FAQPage`/`Organization`/`LocalBusiness`, provenance, SSRF protections), added `backend/knowledge-importer.js` (CSV/Markdown/JSON/text), separate draft vs published workflow.
- [x] **Phase 4 — Product Experience (Owner Dashboard)**: Built `demo/dashboard.html` (`/dashboard` & `/onboarding`) with auth gate, Overview, 5-step Onboarding Wizard, Knowledge editor + CSV/MD/JSON import + Export + Version rollback, Appearance, Unanswered Questions (PII-redacted + approve-to-FAQ), Leads (search, filter, status, notes, CSV export, delete), Conversations, Installation snippets + verifier, and Settings diagnostics.
- [x] **Phase 5 — Widget & Landing Page**: Upgraded Shadow DOM widget (`system` theme, stop/retry, feedback thumbs, expand/collapse, configured contact pills, source links, unread badge, offline recovery, safe-area mobile layout, consent checkbox, JS API & events) and redesigned `demo/index.html` with 6 interactive business demos and platform install tabs.
- [x] **Phase 6 — Integrations & Documentation**: Added `Dockerfile`, `docker-compose.yml`, `CHANGELOG.md`, `SECURITY.md`, `CONTRIBUTING.md`, updated `README.md`, `env.example`, and `docs/*.md` (`INSTALLATION`, `CONFIGURATION`, `DEPLOYMENT`, `API`, `PRIVACY`, `MIGRATION`, `TROUBLESHOOTING`).
- [x] **Phase 7 — Final Quality Validation**: `npm run check` passed, `npm run build` measured (65.0 KB raw / 54.3 KB min / 14.5 KB gzip / 12.4 KB brotli), `npm test` passed **21/21**, `npm run eval` passed **108/108 (100.0%)**, live Chrome QA check next.

## Verified Metrics

- Automated tests: `21/21` passing (`node --test test/server.test.js`)
- Fallback evaluation: `108/108` (`100.0%`) across 21 categories (`scripts/eval-fallback.js`)
- Widget bundle: `66,593 B` original / `55,627 B` minified / `14,832 B` gzip / `12,666 B` brotli
- Remaining unverified: live Google Gemini API calls (no key in test env), live PostgreSQL/Supabase connection (code + migration + parameterized read-only SQL builder verified, no live DB server attached), multi-browser Playwright matrix (Chromium live check executed).

## Universal Connector & Agent Pivot (P0)

- [x] **Modular Connector Layer (`backend/connectors/`)**: `BaseConnector`, `ConnectorRegistry`, `PostgresConnector` (PostgreSQL + Supabase, `BEGIN READ ONLY`, allowlists, zero AI-generated SQL), `RestApiConnector` (SSRF-guarded GET, response field projection), `WebsiteConnector`, `JsonConnector`, `CsvConnector`, `DocsConnector` (Markdown, plain text, real text-based PDFs via zero-dep `unpdf`). Planned stubs honestly labeled: `mysql`, `mongodb`, `firebase`.
- [x] **AI Agent Tool Router (`backend/agent/`)**: `customer-auth.js` (HMAC-SHA256 signed visitor tokens scoped to `configId`), `tool-router.js` (native Gemini Function Calling + deterministic zero-API-key tool routing for budget, inventory, menu/dietary, appointments, docs RAG, and customer-scoped order lookup).
- [x] **Controlled Fictional Live Datasets (`data/demo-datasets/`)**: Noir Vogue catalog + protected orders, Spice Garden CSV menu, CloudDesk docs, Brightleaf appointment slots.
- [x] **Dashboard Connections Tab & Landing Demo Updates**: Live connector testing, read-only/auth badges, honest support matrix, and live scenario prompts.
- [x] **Verified**: `35/35` tests passing (`npm test`), `108/108 (100.0%)` fallback eval, `19/19` syntax checks, Brotli widget size `12.5 KB`.

## Product Alignment, Correctness & Integration Phase (`feat/v3.0-platform`)

- [x] **`a9c06d4`** — BYOK provider-independent AI orchestration (`CloudflareProvider`, `GeminiProvider`, `GroqProvider`, circuit breakers, `UsageTracker`), Lite/Smart offline intelligence (`BM25`, optional `Xenova/multilingual-e5-small` q8 wrapper), structured product cards, AI Intelligence dashboard tab, 214-case HTTP eval, and benchmarks.
- [x] **`5da2fdd`** — Universal Business Understanding Engine (`business-profile`, `field-mapper`, `mapping-validator`, `schema-discovery`, `relationship-resolver`, `schema-monitor`, `knowledge-compiler`, `business-discovery`, `multi-source`), Simple Onboarding Wizard in Chrome (with `cost_price` dropdown fix re-verified live), and 100–100k synthetic scale benchmark.
- [x] **`2b61afd`** — Safe dead-code cleanup (removed unused legacy server helpers, obsolete `chat-widget.css`, duplicate README/build artifacts, one-off eval generator).
- [x] **`44165d4`** — Independent-review P0/P1/P2 fixes: preserved distinct `sellingPrice` / `originalPrice` / `discountedPrice` / `taxInclusivePrice`, atomic spreadsheet re-import replacement (`sourceKey`, `version`, cache + session invalidation), pre-stream buffered AI validation + factual price consistency check, Postgres `ec_connectors` / `ec_business_profiles` tables & storage methods, consistent `<` / `<=` / `>` / `>=` price bounds (incl. Postgres SQL), hyphenated `in-stock` handling, missing-price wording, food-vs-beverage distinction, `.dockerignore` + non-root writable dirs, and runtime wiring of `source-priority.js` + `relationship-resolver.js`.
- [x] **Final alignment & invariant pass** — Required explicit active flag before applying `discountedPrice` (never overrides `sellingPrice` with unconfirmed/expired discount), added `PATCH /api/admin/connectors/:id` (disable/enable/priority + cache invalidation), added `EUR`/`GBP` formatting & `taxExclusivePrice` precedence, added 6 unfamiliar business HTTP invariant tests (`test/independent-invariants.test.js`), and verified fresh-filesystem persistence for both connectors and business profiles via mocked Postgres storage.

### Honest Verification Status

- **Implemented & locally verified:** Express API, Shadow DOM widget (`15.3 KB gzip / 13.1 KB brotli`), Lite offline intelligence, strict price/stock/variant/food-vs-drink filtering, spreadsheet price precedence & re-import replacement, pre-stream validation buffering, Simple Onboarding Wizard (Chrome QA passed), `69/69` tests (`npm test`), `214/214` HTTP eval, `108/108` fallback eval, `24/24` HTTP agent E2E eval.
- **Implemented & unit-tested with mocked providers/DB (unverified live — credentials/daemon absent):** Google Gemini, Cloudflare Workers AI, Groq, PostgreSQL/Supabase live connection & relational tables, Docker Desktop build (CLI present, daemon not running).
- **Installed optionally, weights not preloaded:** `@huggingface/transformers` (`Xenova/multilingual-e5-small`, `q8`); run `npm run preload:model` locally to benchmark Smart semantic retrieval.
- **Deferred / Planned:** Direct Google Sheets OAuth, Shopify OAuth, WooCommerce REST sync, binary `.xlsx` parsing, OCR for scanned PDFs, MySQL/MongoDB/Firebase connectors.

## Architecture, Scalability & Grounding Hardening (`feat/v3.0-platform`)

- [x] **`c46076b` (10 P0/P1 findings from `56254c1` inspection):** Removed stale `_entityIndexCache` record caching; unified `queryMergedConnectors()` priority ordering (`priority DESC, updatedAt DESC`) across local + remote sources with SKU/name deduplication and remote filter probing; hardened `response-validator.js` against collective (`both cost $499`), bare-price (`priced at 499`), and pronoun stock lies (`It is in stock.`); fixed availability count (`How many lamps are in stock/available?`); expanded nonexistent variant guards & missing-model comparisons; added catalog-driven SKU matching (`A-101`, `123456`, `lamp_black_01`, `PROD12345`); added dashboard rule reset/remove UI & publish-before-connector-save ordering; fixed multi-connector comparison source attribution.
- [x] **Inverted Catalog Index & DB Pushdown (`backend/connectors/catalog-index.js`, `json-connector.js`, `postgres-connector.js`, `schema-discovery.js`):** O(1) SKU, O(log n) sorted-price binary search range narrowing, brand/token postings (invalidated by file `mtimeMs+size`, never caches mutable arrays); Postgres `SET LOCAL statement_timeout`, optional keyset cursor pagination (`afterCursor`/`cursorColumn`), opt-out `includeTotalCount: false` (skips `COUNT(*) OVER()`), and read-only `suggestRecommendedIndexes()`.
- [x] **Hybrid RAG Upgrades (`docs-connector.js`, `knowledge-index.js`, `hybrid-retriever.js`):** Parent-child contextual chunking with version metadata & chunk hash deduplication; incremental per-document vector caching; contextual sentence compression for cloud prompts; bounded 1-pass corrective retrieval; concurrent in-flight request deduplication.
- [x] **Grounded Evidence, Injection Defense & Observability (`evidence-builder.js`, `context-builder.js`, `latency-metrics.js`, `ai-orchestrator.js`, `/api/admin/ai/status`):** Provenance-tagged evidence records, `<untrusted_data>` prompt-injection delimiter sanitization, and bounded ring-buffer p50/p95/p99 stage-level latency metrics (`planMs`, `toolMs`, `retrievalMs`, `modelMs`, `validationMs`, `totalMs`).
- [x] **Independent Held-Out Eval & Updated Docs (`scripts/eval-heldout.js`, `skills/embeddable-chatbot/SKILL.md`):** Fresh unseen businesses (travel, books, hardware, SaaS docs) + `CatalogIndex` scaling benchmark (`100` to `100,000` rows); `SKILL.md` updated from v2.0 Gemini-only to v3.0 BYOK multi-provider architecture.

### Deliberately Deferred Techniques (Justified)
- **HNSW / pgvector / dedicated vector DB:** Unnecessary at current single-business KB/doc sizes (BM25 + linear cosine over q8 vectors is sub-millisecond). Revisit only above ~50k–100k document chunks.
- **Change Data Capture (CDC):** Adds operational complexity (WAL/Debezium); reading fresh rows on demand + `mtimeMs`/version invalidation avoids stale prices cleanly today.
- **Multi-agent frameworks, GraphRAG, fine-tuning, compulsory Ollama/local LLMs:** Out of scope for lightweight BYOK embeddable product vision and would hurt setup simplicity and hosting cost.
- **Cross-encoder reranking:** Optional future step; RRF + BM25 phrase/title boosts + contextual compression already achieve 4/4 Recall@2 & 4/4 Precision@1 on held-out SaaS docs.
- **Shared multi-replica UsageTracker / rate-limiter storage:** Still local JSON/in-memory; recommended before multi-instance horizontal deployment.

### Latest Verified Metrics (Node v26.9.0, 8 CPUs, 16.9 GB RAM)
- `npm run check`: **54/54** JS files passed
- `npm test` (10 suites, 34 describe blocks): **99/99 passed** (`0` failed)
- `npm run eval:heldout`: Structured **14/14 (100.0%)**, refusals **3/3**, Recall@2 **4/4**, Precision@1 **4/4**, latency `p50=0.4ms / p95=21.02ms`
- `CatalogIndex` synthetic scaling (SKU + brand/price range):
  - `100` rows: build `0.77ms`, p50 `0ms`, p95 `0.01ms`, RSS `57.3 MB`
  - `1,000` rows: build `3.69ms`, p50 `0.01ms`, p95 `0.03ms`, RSS `59.9 MB`
  - `10,000` rows: build `33.19ms`, p50 `0.07ms`, p95 `0.18ms`, RSS `81.4 MB`
  - `100,000` rows: build `302.2ms`, p50 `0.55ms`, p95 `0.72ms`, RSS `215.7 MB`
- `npm run eval:full`: **214/214 (100.0%)**
- `npm run eval`: **108/108 (100.0%)**
- `npm run eval:agent`: **24/24 (100.0%)**
- Widget bundle: untouched (`15.3 KB gzip / 13.1 KB brotli`)
- **Still unverified live (external credentials/runtime absent):** Live Cloudflare/Gemini/Groq API calls, live PostgreSQL/Supabase server (including 1M–10M row DB pushdown benchmarks), Docker container build/run (daemon stopped), optional Smart ONNX embedding weights download (`npm run preload:model`).
