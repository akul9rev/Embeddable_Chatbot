# Embeddable Chatbot v4.0 — Architecture & Progress

**Branch:** `feat/v4.0-universal` (branched from `feat/v3.0-platform` at `6790ec6`)
**Last Updated:** 2027-01-02

## Architectural Decisions

1. **Owner-Controlled Application Storage Separation**
   - External **business data** (products, inventory, orders, menus, appointments) stays in the owner's authorized source systems and is queried read-only.
   - Chatbot **application data** (configs, versions, connectors, profiles, leads, unanswered questions, feedback, analytics, optional conversations) lives in the owner's chosen storage adapter: `local-json` (dev/source), `sqlite` (built-in `node:sqlite`, WAL, versioned migrations, online backup), or `postgres` (Supabase/Neon/managed PostgreSQL).
   - Zero forced central database, zero payment/billing layer, zero mandatory Ollama/Python/Docker on end-user machines.
   - Fail-closed persistence: `STORAGE_MODE=postgres` or `NODE_ENV=production` with `DATABASE_URL` never silently downgrades to temporary JSON; `STORAGE_MODE=sqlite` with `REQUIRE_PERSISTENT_DB=true` requires explicit `SQLITE_PERSISTENT_CONFIRMED=true`.

2. **Universal Read-Only Connector Contract (v4.0)**
   - Every connector implements explicit capability declarations (`getCapabilities()`), `validateConfig()`, `healthCheck()`, `search()`, `getById()`, `aggregate()`, `discoverSchema()`, `suggestMappings()`, `getFreshness()`, and `close()`.
   - Unsupported operations throw `UnsupportedOperationError` (`UNSUPPORTED_OPERATION`) rather than faking success.
   - Optional heavy drivers (`mysql2`, `mongodb`) are lazy-loaded only when used and report clear installation guidance if missing.

3. **Security & Privacy Enforcement**
   - Preserves all v18–v21 security fixes: `_`-prefixed internal key stripping, `apiKeyEnv` / `connectionStringEnv` allowlists, `authHeader` validation, `data/store/` & symlink blocking in `resolveSafeLocalPath()`, `superadmin`-only `filePath` / direct `connectionString`, Host header validation + `Vary: Host` on `/embed.js` & `/embed-frame`, per-IP failed admin auth lockout (`429`), webhook/email SSRF checks, strict 2-part HMAC token validation, `sanitizeUrl()` on `privacyPolicyUrl`, and `X-Frame-Options: SAMEORIGIN` outside `/embed-frame`.

## v4.10 Canonical Constraint Intersection & Index-Compatible SQLite Lookups (from `9573d38` audit)

- **Canonical AND-constraint algebra (`backend/intelligence/constraint-algebra.js`):** Commutative, associative, idempotent field-independent intersection. Strongest lower/upper bound wins; exclusive dominates inclusive on ties; equality validates against every bound; detects contradictions after intersection; never intersects `OR` expressions. Adds `formatBoundLabel()` preserving exact inclusive vs exclusive wording (`above 2 and below 4`, `at least 3 and at most 4`, `equal to 3`).
- **Coordinated field inheritance & exact quantities (`entity-extractor.js`, `scope-resolver.js`, `tool-router.js`):** Inherits `stock` across coordinated `and <op> <num>` clauses (`"stock above 2 and below 4"` → `stock > 2 AND stock < 4`), allows explicit new fields to override (`"stock above 2 and price below 300"`), intersects ALL price clauses (`"under 300 and under 100"` → `< 100`, `"over 100 and over 300"` → `> 300`), and supports all exact-quantity forms (`exactly N units`, `stock of N`, `stock equal to N`, `with N units in stock`, `inventory equals N`).
- **Read-only index-compatible SQLite exact matching (`sqlite-connector.js`):** Removed `CAST(... AS TEXT)` from exact SKU/name lookups that defeated B-tree indexes. Lazily inspects `PRAGMA table_info`/`index_list`/`index_xinfo` and chooses: `normalized_col` → `COLLATE NOCASE` index → `LOWER(col)` expression index → plain PK probe (`exact/UPPER/LOWER`, with mixed-case fallback). Adds read-only `getIndexDiagnostics()` (with optional DBA `CREATE INDEX` guidance; never modifies the owner's DB) and `explainQueryPlan()`. Verified **0.45–0.50 ms p50** at **1,000,000 rows**.
- **Verification suite:** Added `test/v410-constraint-algebra-and-index.test.js` covering all 11 mandatory fixture queries over HTTP & SSE, 10 concurrent HTTP requests, 250 randomized property-based intersection trials vs independent reference oracle, `EXPLAIN QUERY PLAN` index checks, and 1,000–1,000,000-row benchmarks.

## v4.9 Scalability, Exact-Match Hierarchy & Typed Numeric Constraints (from `dc306a1` audit)

- **Exact-before-approximate resolution hierarchy (`scope-resolver.js`, `sqlite-connector.js`):** Implemented 6-stage resolution: exact authorized SKU lookup → batch exact normalized full-name lookup (`WHERE LOWER(name) IN (...)` across the full authorized dataset, independent of `LIMIT 25` LIKE pagination) → truncation-proof per-name duplicate-name check (`totalMatched`) → optional exact alias lookup (`aliasColumn`) → bounded approximate fallback → clarification/refusal. Preserves literal names ending in `Item`/`Unit`/`Product`/`Stock` (e.g. `"One Unit Item"`). Verified 1 SQL query / 1–2 retrieved rows from **10 to 100,000** SQLite records.
- **Unified typed numerical constraints (`entity-extractor.js`, `query-planner.js`, `scope-resolver.js`):** Added `extractTypedFieldConstraints()` extracting explicit `stock`, `inventory`, `units`, `qty`, `quantity`, `rating`, and `discount` constraints in both field-first and operator-first forms and masking their spans BEFORE generic price parsing (`"stock above 4"`, `"stock greater than 4"`, `"stock below 4"`, `"stock between 1 and 4"`, `"stock equal to 0"`, `"no stock"`, `"How many units of Bolt Pack in total"`).
- **Zero / negative / missing / invalid stock semantics:** Keeps `0` strictly distinct from `NULL`/blank/invalid strings and enforces `stock = 0` strictly when requested (`minStock: 0, maxStock: 0`, excluding negative `-2` rows).
- **Contradictory filter detection (`entity-extractor.js`, `tool-router.js`):** Added `detectContradictoryConstraints()` catching impossible ranges (`"Products under INR 300 and over INR 500"`, `in_stock` + `maxStock: 0`, etc.) before SQL execution with a friendly clarification (never `"between INR 500 and INR 300"`).
- **Centralized singular/plural formatting (`response-composer.js`, `tool-router.js`):** Added `formatQuantity()` (`1 unit`, `2 units`, `0 units`, `1 product`, `2 products`) reused across replies.
- **Verification suite:** Added `test/v49-scalability-and-typed-constraints.test.js` covering 32-variant exact resolution, 24-variant duplicate `B1+Z1` ambiguity, all 8 required numeric cases, contradictions, zero/negative/missing/invalid semantics, singular/plural formatting, metamorphic invariants, and 10–100,000-row SQLite benchmarks.

## v4.8 Architectural Correctness Stabilization (from `a2b8f01` metamorphic audit)

- **Word-order-independent entity-first pipeline (`backend/intelligence/scope-resolver.js`, `tool-router.js`, `query-planner.js`):** Decoupled entity recognition from `of`/`for` grammar. Bounded indexed candidate lookups (`limit <= 25`, zero full-table loads) match longest valid catalogue entities across the full normalized question BEFORE attribute/constraint extraction.
- **Entity span protection:** Matched entity spans are masked prior to extracting `size`, `color`, `brand`, `dietary`, `category`, numeric bounds, and conjunctions (`"Total stock of Bolt Pack XL"` → `100 units` with no false `size` filter; `"Total stock of Salt and Pepper"` → `12 units` without splitting on `and`; `"Total stock of Bolt Pack"` → `3 units` across all 5 word orders/punctuations/prepositions).
- **7 explicit interpretation states:** `explicit_global`, `resolved_entities`, `unresolved_entities`, `ambiguous_entities`, `unsupported_constraint`, `zero_matching_records`, and `incomplete_interpretation`. Unresolved or unexplained meaningful text never broadens silently to a database-wide query.
- **Exclusion-before-masking & numeric filter normalization (`tool-router.js`, `entity-extractor.js`, `query-planner.js`):** Detects exclusion keywords preceding matched entity spans (`"excluding Bolt Pack"` → `unsupported_constraint`), normalizes `at or below`/`at or above`/`less than or equal to`/`N or more/fewer units in stock`, and strips recognized filter spans before computing `plan.query` so `"Products priced between 100 and 300."` and `"Products with at least 4 units in stock."` never leak `"300."`, `"priced"`, or `"stock."` into SQL `LIKE` filters.
- **Friendly visitor-facing errors (`tool-router.js`, `response-composer.js`):** Eliminated raw internal terminology (`excludeNames`, `filterExpr`, `SQLite`, `avg`, `sum_product`, `UNSUPPORTED_FILTER`, column names) from visitor-facing answers while keeping technical diagnostics on the internal return metadata.
- **Metamorphic HTTP/SSE suite:** Added `test/v48-metamorphic-correctness.test.js` covering word-order/preposition/punctuation/plurality/attribute/conjunction/filter-order/unknown/ambiguous queries, invariance after adding extreme unrelated items (`Tape`, `Gantry Crane`), internal-jargon leak checks, and bounded lookup verification.

## v4.7 Architectural Correctness Repair (from `ae09147` audit)

- **Shared full-scope aggregation path (`query-planner.js`, `tool-router.js`, `sqlite-connector.js`, `response-composer.js`):** Replaced the stripped 4-field `aggParams` subset with full `toConnectorParams(plan)` reuse so no constraint (`category`, `availabilityStatus`, `minPrice`/`maxPrice`, inclusivity, `currency`, `minStock`/`maxStock`, entity IDs/names, etc.) is dropped or silently broadened.
- **Explicit 5-state scope handling (`tool-router.js`):** Distinguishes `none`, `resolved`, `unresolved`, `zero_match`, and `unsupported` (plus `clarification`). Targeted SQL lookup resolves single/multi-entity names and SKUs (`Bolt Pack`, `B2`, `SKU B2`, `Nut Pack and Washer Pack`) with zero full-table loads, never broadens missing entities (`Zebra Pack`), and supports `exactNames` scoping even when `idColumn` is absent.
- **Pre-lookup unsupported filter rejection (`tool-router.js`, `sqlite-connector.js`):** Added `'excludeNames'` and `'date'` to `UNSUPPORTED_FILTER_KEYS` and validated filters before entity resolution so unsupported constraints (e.g. `"Average price of vegan products"`, `"Average price excluding Bolt Pack"`) return honest `unsupported` refusals.
- **Weighted inventory value & rounding (`sqlite-connector.js`, `response-composer.js`, `query-planner.js`):** Added `op: 'sum_product'` (`SUM(price × stock)`) rejecting monetary weight fields, rounded monetary outputs to 2dp (`₹365.67`), added out-of-stock disclosures for multi-product monetary totals, and asks retail price vs acquisition cost clarification when bare `"Total inventory value"` is ambiguous on tables containing both `price` and `cost`.
- **Quantity-aware quotes & remote plural lookup (`entity-extractor.js`, `tool-router.js`):** Extended `extractPurchaseItems()` and `extractLookupPhrase()` to handle `"Total price of 2 Nut Packs"` / `"two Nut Packs"` and singularize trailing plurals on SQLite/remote lookups (`"Nut Packs"` → `"Nut Pack"`). Extended `extractSku()` for explicit `SKU <CODE>`.
- **Symmetric price-difference validation (`response-validator.js`):** Added 1A-sym clause check accepting exact symmetric differences (`"The price difference between Nova Lamp and Orbit Lamp is INR 300."`, `"differ by INR 300"`) while rejecting wrong deltas, wrong currencies, and negated truths.
- **Evidence & metamorphic test suite:** Added `test/v47-scope-and-aggregation.test.js` covering all 12 mandatory SQLite fixture queries, `Zebra Pack`, multi-product, quantity quotes, weighted inventory value, ambiguous valuation, 5 NL equivalents, real HTTP + SSE parity, unsupported/zero-match/mixed-currency/NULL-price honesty, schema renaming, row reordering, unrelated-row mutations, and a deterministic pseudo-random unseen fixture.

## v4.6 Architectural Stabilization Pass (from `d4d9424` audit)

- **Production aggregation call path (`query-planner.js`, `tool-router.js`, `ai-orchestrator.js`):** Wired `Visitor question → extractAggregationIntent() → authorized connector.aggregate() → completeness check → composeAggregationReply() → POST /api/chat & POST /api/chat/stream`. Added `'aggregation'` to `EXACT_DETERMINISTIC_INTENTS` so exact totals and incomplete-data warnings are never rewritten by cloud LLMs.
- **Field-specific currency resolution (`sqlite-connector.js`):** Resolved currency from the actual aggregated field (`currencyColumns[field]` or `price`'s `currencyColumn` only for `price`, else embedded currency inside that field). `SUM(cost)` across mixed `USD`/`INR` costs rejects loudly even when `price` is all `INR`.
- **Semantic field classification (`backend/understanding/field-types.js`):** Explicit hierarchy (`fieldTypes`/role mappings → schema hints → conservative inference). Ambiguous names (`total_units`, `amount_in_stock`, bare `total`/`amount`) never default to `money`.
- **Database filter order (`sqlite-connector.js`):** Applies `customerId`, `sku`, `category`, `inStockOnly`, `query`, and `currency` BEFORE checking currency compatibility for price filters/sorts.
- **Structured math & contrastive multi-entity validation (`response-validator.js`):** Validates price ratios (`twice`/`half`/`Nx`), price differences (`INR 300 less than`), disjunctive `"either"` offers, and contrastive clauses (`but`/`however`/`yet`/`whereas`/`while`/`;`) in both entity orders.
- **Integration suite:** Added `test/v46-architectural-stabilization.test.js` covering real SQLite fixtures, mocked cloud provider bypass, and both standard & SSE streaming HTTP endpoints.

## v4.5 Correctness Stabilization Pass (from `3950949` audit)

- **Response validation (`backend/ai/response-validator.js`):** Added deterministic evidence-backed binary & superlative price comparison validation (`cheaper than`, `more expensive than`, `costs less/more than`, `same price as`, `cheapest`, `most expensive`, plus negated forms and cross-currency rejection) and structured availability/ordering polarity extraction (`on hand`, `can be ordered`, `available to order/buy`, `ready to ship`, `ships today`, `neither`/`none` negative quantifiers).
- **Money numeric grouping (`backend/intelligence/money.js`):** Removed blind `.replace(/\s+/g, '')` so `"INR 10 20"` and `"10.99 20"` fail as `ambiguous_format` while legitimate space-grouped thousands (`"1 234.50"`, NBSP/narrow-NBSP) parse cleanly across JSON, CSV, and SQLite.
- **SQLite aggregation completeness (`backend/connectors/sqlite-connector.js`, `backend/intelligence/response-composer.js`):** Tracks `missingCount` (`NULL`/blank), `invalidCount`, and `excludedCount` separately, marks `incomplete: true` whenever `excludedCount > 0`, and provides `composeAggregationReply()` to disclose partial calculations honestly.
- **Non-monetary aggregations (`backend/connectors/sqlite-connector.js`):** Currency checks and `currency` metadata now apply only to monetary fields; `SUM(stock)` across mixed-currency catalogues returns `8` with no currency attached.
- **Sibling fixes (v4.5.1):** Fixed string `stock` (`"0"`, `"5"`) ignoring availability validation in `response-validator.js`, `evidence-builder.js`, `tool-router.js`, and `relationship-resolver.js`; extended `NEGATIVE_PRICE_OR_NONFINITE_RE` to `CAD`/`AUD`/`AED`/`JPY`/`A$`/`C$`/`S$`; added space-grouped thousands support in `extractCurrencyMentions()`; wired `parseMoney()` into `business-discovery.js` `cleanCellValue()` (rejecting malformed `"CAD 10 20"` / `"10.99 20"`) and expanded currency detection to `AUD`/`CAD`/`AED`; excluded non-monetary `*_rate`/`rating`/`discount_pct` columns in `SqliteConnector.isMonetaryField()`.
- **Regression suite:** Added `test/v45-stabilization.test.js` (including unseen wording variations, positive controls, and JSON/CSV/SQLite consistency).

## v4.4 Deep Self-Audit Fixes Completed (proactive adversarial sweep of `272b8cd`)

- **Multi-tenant feedback isolation (`sqlite-storage.js`, `storage.js`):** Enforced `allowedConfigIds` inside `listFeedback()` across SQLite, PostgreSQL, and `local-json` and passed `allowedConfigIds` in `getOverviewMetrics()` (closed cross-tenant feedback/rating leak).
- **Restore safety & snapshot validation (`sqlite-storage.js`):** `restoreFromExport()` rejects `options.configIds` missing from snapshot (`INVALID_RESTORE_SCOPE`, preventing unrelated business wipes); `validateExportSnapshot()` rejects duplicate IDs across all 8 sections; `importConfigRecord()` prunes stale `ec_config_versions` rows when `overwrite: true` or `prefer_backup` shrinks history.
- **Hallucination validator & currency parity (`response-validator.js`, `money.js`, `json-connector.js`, `sqlite-connector.js`):** Extended `response-validator.js` to catch `CAD`, `AUD`, `AED`, `JPY`, `CHF`, `SGD`, `HKD`, `NZD`, `CNY`, `CA$`, `AU$`, `S$`, `Dhs`, `¥`; hardened `money.js` against non-scalars (`boolean`/`object`), non-numeric strings returning `currency: null`, and `S$`/`HK$`/`NZ$`; wired explicit currency-only filtering in `JsonConnector.search()` and `__CONFLICT__` surfacing in `SqliteConnector.query()`.
- **Complete identity diffing & legacy migration parity (`record-identity.js`, `migration-tool.js`, `storage.js`):** Added `requiresCustomerAuth`, `customerIdField`, and `sourceKey` to `connectorEqual()`, full canonical comparison in `profileEqual()`, `sessionId`/`notificationStatus` in `leadEqual()`, legacy `versions[]` normalization in `migration-tool.js`, PII/60-message policy-aware comparison (plus `excludedByPolicy` logging), and SHA-256 `manifest` output in `local-json`/`postgres` `exportAll()`.
- **Wave-2 deep self-audit fixes (`response-composer.js`, `response-validator.js`):** Fixed `formatMoney()` defaulting `CAD`/`AUD`/`AED`/unknown currencies to `₹` and failing to parse currency-prefixed strings (which printed `****` in mixed-currency cheapest replies); added collective-pronoun (`both`/`all`/`every`/`each`) entity checking to `validateModelResponse()` (blocking `"Both watches cost $100."` when items differ); corrected `v44-deep-audit.test.js` to pass `evidenceRecords`.
- **Wave-3 deep self-audit fix (`response-validator.js`):** Extended availability contradiction detection to catch plural/adverbial claims (`are available`, `available right now`, `available today`, `isn't/aren't available`) so `"All lamps are available right now."` cannot slip past an out-of-stock item.
- **Regression suite:** Added `test/v44-deep-audit.test.js`.

## v4.3 Architectural Integrity Fixes Completed (from `33c3a33` audit)

- **P0-1 Unified monetary normalization (`backend/intelligence/money.js`):** Single shared `parseMoney()` module covering `INR`, `USD`, `EUR`, `GBP`, `AUD`, `CAD`, `AED` (prefix & suffix, with & without whitespace) plus explicit rejection of ambiguous formats (`1.499,00`, `12,34`), unsupported currencies (`JPY`, `CHF`, `SGD`, `¥`, etc.), conflicts, negatives, and formulas. Wired identically across `sqlite-connector.js` (`ec_num` fixed 2-arg + `ec_cur`), `json-connector.js`, and `catalog-index.js`.
- **P0-2 Complete canonical configuration diff (`backend/storage/record-identity.js`, `migration-tool.js`):** Compares all persisted `normalizeConfig()` fields (plus full `knowledgeBase`, `leadFields`, and version histories), explicitly distinguishing `cleared`, `missing_in_source`, `added_in_source`, `changed`, and `unchanged`. Shared with migration dry-run, real run, and merge-restore.
- **P0-3 Explicit populated-database restore modes (`backend/storage/sqlite-storage.js`):** `restoreFromExport(snapshot, { mode: 'exact' | 'merge', confirmReplace, conflictStrategy, dryRun, configIds })`. `exact` requires `confirmReplace: true` when destination has data, replaces only targeted businesses (preserving unrelated businesses), resets `resolved` (both `0` and `1`) and exact `versions[]`, and reconciles exact normalized equality before `COMMIT`. `merge` preserves conflicting destination records by default and reports conflicts honestly.
- **P1-1 Unified analytics event identity (`sqlite-storage.js`, `storage.js`):** Added `event_uid` column + unique index (with automatic backfill for legacy DBs) across normal recording, JSON migration, SQLite storage, export, and restore. Restoring a database's own export no longer duplicates analytics while distinct identical-attribute events retain unique UIDs.
- **P1-2 Order-independent analytics migration (`record-identity.js`, `migration-tool.js`):** Removed array-position hashing. Legacy events without `eventUid` use `(contentSignature, occurrenceOrdinalWithinSignatureGroup)`, so reordering never duplicates events while legitimate duplicates are preserved.
- **P1-3 Dry-run analytics counter parity (`migration-tool.js`):** Shared planner evaluates `analyticsEvents` identically for both `dryRun` and execution.
- **Verification suite:** Added `test/v43-invariants.test.js` (parameterized cross-connector monetary tests, 32-mutation table-driven config diff, exact/merge restore, self-restore, reorder/duplicate/append tests, legacy DB upgrade, and stateful full-lifecycle sequence).

## v4.2 Release-Blocker Fixes Completed (from `9cdd7a4` audit)

- **P0-1 Atomic migration reconciliation (`migration-tool.js`):** Moved full post-migration reconciliation inside the SQLite `BEGIN IMMEDIATE` transaction **before** `COMMIT`. Any mismatch rolls back all writes (`rolledBack: true`) and logs `rolled_back_failed`.
- **P0-2 Complete normalized diffing, shared planner & honest counters (`migration-tool.js`):** Compares all meaningful fields across configs (incl. draft `businessName` & KB), leads (`message`, `phone`, `notes`, `status`), feedback (`comment`, `rating`), conversations (`messages`, `resolved`), unanswered (`count`, `status`, `sampleQuestion`), connectors, and profiles. `dryRun` runs the exact same conflict planner. Separate `stats`: `imported`, `updated`, `unchanged`, `preserved`, `conflicted`, `excluded`, `failed`.
- **P0-3 Embedded & cross-currency SQLite handling (`sqlite-connector.js`):** Added deterministic `ec_cur` SQL function detecting currency codes/symbols directly inside price strings even without `currencyColumn`. Rejects `MIXED_CURRENCY_AGGREGATION` and `MIXED_CURRENCY_COMPARISON` (sorting & price filtering) loudly unless a `currency` filter is specified.
- **P1-1 Official widget `sessionToken` integration (`widget/embeddable-chatbot.js`, `server.js`):** Captures `sessionToken` from standard & SSE `meta` responses, persists per scope, sends `X-Session-Token` on `DELETE /api/chat/history/:sessionId` (added to CORS `allowedHeaders`), rotates cleanly on business switch/logout, and notifies honestly if server deletion fails. Verified live in Chrome (`200` on desktop `1280×800` and mobile `390×844`).
- **P1-2 Mandatory backup manifest validation (`sqlite-storage.js`):** Requires `manifest.format`, `manifest.schemaVersion === 1`, `manifest.exportedAt`, `manifest.storageMode`, 64-hex `manifest.sha256`, and all `manifest.counts` (incl. `configVersions`). Reconciles restored counts inside the transaction before `COMMIT`.

## v4.1 Follow-Up Audit Fixes Completed (from `4748178` audit)

- **#1 & #5 Conflict-safe migration & reconciliation (`migration-tool.js`):** Defaults to `overwrite: false`, preserving newer destination configs/leads/notes/connectors/profiles and recording conflicts explicitly; records runs in `ec_migration_runs`; reconciles field-level contents.
- **#2 & #3 Duplicate ID rejection & atomic migration (`migration-tool.js`):** Validates unique IDs and individual record shapes BEFORE dry-run returns `verified: true` or writes start; wraps SQLite writes in `BEGIN IMMEDIATE ... COMMIT` / `ROLLBACK` (zero partial writes on failure).
- **#4 Historical conversations (`migration-tool.js`, `sqlite-storage.js`):** Uses `skipRetentionPrune: true` during migration/restore (`preserveExpired: true` default), or reports every excluded conversation in `excludedByPolicy`.
- **#6 Configurable migration source (`server.js`):** `POST /api/admin/storage/migrate` respects `LEGACY_STORE_DIR` / `STORE_DIR` and requires explicit `confirmLegacySource: true` for allowlisted paths.
- **#7 PostgreSQL migration parity guard (`migration-tool.js`):** Fails loudly with `UNSUPPORTED_OPERATION` when a target adapter lacks verified transactional import helpers (no silent downgrade).
- **#8 & #9 Backup manifest & dedupe lifecycle (`sqlite-storage.js`):** `exportAll()` includes versioned `manifest` (`format`, `schemaVersion: 1`, `counts`, `sha256`); `restoreFromExport()` validates manifest, sections, checksum, and record shapes atomically; `ec_migrated_events` tracks `config_id` and cleans up inside `deleteBusinessData()` so repeated restore after delete keeps analytics.
- **#10 Currency-aware SQLite numerics (`sqlite-connector.js`):** Adds `currencyColumn`, rejects unsupported `currency` filters without column mapping, refuses `MIXED_CURRENCY_AGGREGATION`, and flags ambiguous values (`"1.499,00"`) with `incomplete: true` + `excludedUnparseableCount`.
- **#11 Dashboard SQLite mapping parity (`demo/dashboard.html`):** Adds `cn-sq-sku`, `cn-sq-search`, and `cn-sq-currency` fields.
- **#12 Server-issued session ownership token (`server.js`):** Issues `sessionToken` on `POST /api/chat` and `POST /api/chat/stream`; requires matching `X-Session-Token` (or scoped admin key) on `GET/DELETE /api/chat/history/:sessionId` (`401` otherwise).
- **#13 Flaky test isolation (`integration-reliability-v15.test.js`, `release-candidate-v16.test.js`):** Isolated each test with temp `STORE_DIR` and awaited child process exit.

## v4.0.1 Audit Fixes Completed (from `d4e4adf` independent audit)

- **P0-1 Fixed (`registry.js`):** `ConnectorRegistry` now uses `_usesDurableStorage()` (`postgres` OR `sqlite`) consistently across hydration, reads, saves, refreshes, and deletes — spreadsheet imports under SQLite are immediately visible to the dashboard and chatbot and survive server restarts.
- **P0-2 Fixed (`business-profile.js`):** `BusinessProfileStore` routes `saveAsync()`, `getAsync()`, and `deleteAsync()` through the active `sqlite` or `postgres` adapter with zero stray local JSON writes.
- **P0-3, P0-4 & P1-2 Fixed (`migration-tool.js`, `sqlite-storage.js`):** Migration strictly validates source directory and JSON structure (missing/corrupted files fail with `verified: false`), preserves drafts separately from published configs, preserves full version history, preserves exact unanswered counts/timestamps, deduplicates analytics events via `ec_migrated_events`, stays idempotent across reruns, and performs record-level reconciliation via complete `exportAll()`.
- **P0-5 & P1-7 Fixed (`sqlite-connector.js`):** Registers deterministic `ec_num` SQL function using `parseStrictNumeric()` (`"1,499"` → `1499`, `"12,34,567"` → `1234567`, ambiguous `"1.499,00"` → `null`) across filters, sorting, and `SUM`/`MIN`/`MAX`/`AVG`. `aggregate()` reuses `_buildWhereClause()` for filtered counts and rejects unsupported filters loudly (`UNSUPPORTED_FILTER`).
- **P1-1 Fixed (`sqlite-storage.js`, `storage.js`):** `exportAll()` queries all tables without dashboard `LIMIT`s (verified with 520 records), includes full `configs` (`draft`, `published`, `versions`), `businessProfiles`, `analyticsEvents`, and `counts`. Added `restoreFromExport()`.
- **P1-6 Fixed (`mysql-connector.js`, `mongodb-connector.js`):** Added `minPrice`, `maxPrice`, inclusive/exclusive bounds, `category`, `sku`/`id`, and stable `sortBy` parity; rejects unsupported filters loudly (`UNSUPPORTED_FILTER`).
- **P1-3, P1-4 & P1-5 Fixed (`demo/dashboard.html`):** Added `ensureWizBusinessSelected()` so onboarding buttons create/select the intended business (`new-shop`) before opening Knowledge/Connections; exposed `neon`, `sqlite`, `mysql`, `mariadb`, `mongodb`, and `graphql` in `#cn-type` with guided fields; replaced `SHOP_DATABASE_URL` / `SHOP_API_KEY` with `CONNECTOR_DB_URL_SHOP` / `CONNECTOR_API_KEY_SHOP`.
- **P1-14 Fixed (`server.js`):** `/api/admin/storage/summary` explicitly discloses outbound external connectors, webhooks, and email notifications even when cloud AI is disabled.

## Implementation Status

### Implemented and locally tested
- Built-in transactional **SQLite storage adapter** (`backend/storage/sqlite-storage.js`) via `node:sqlite` (WAL, FK, busy timeout, migrations, online `backup()` + `PRAGMA integrity_check`, export, business deletion, HTTP restart persistence).
- **Universal storage adapter contract** (`backend/storage/storage-adapter.js`), **storage recommender** (`backend/storage/storage-recommender.js`), and **verified JSON→SQLite/PG migration tool** (`backend/storage/migration-tool.js`, preserving original JSON files).
- **Local JSON storage adapter** parity (`backend/storage.js`).
- **Universal connector contract** (`backend/connectors/base-connector.js`).
- **JSON, CSV, Docs/PDF, Website** connectors (existing, hardened).
- **Read-only SQLite business data connector** (`backend/connectors/sqlite-connector.js`) with `discoverSchema()`, `suggestMappings()`, `search()`, `getById()`, `aggregate()`, pagination, and excluded column projection.
- **Restricted read-only GraphQL connector** (`backend/connectors/graphql-connector.js`, tested with mocked fetch).
- **Guided "I'm not sure" platform assistant & developer instructions generator** (`backend/understanding/platform-assistant.js`).
- **Storage transparency API & dashboard UI** (`/api/admin/storage/*`, `/api/understanding/discover-path`, `demo/dashboard.html`).
- **Scoped `loadSettings()` fix** in `demo/dashboard.html` so scoped `business` keys do not hit `allowedOrigins.join` TypeError.
- **BYOK AI orchestration & offline deterministic engine** (offline/mocked tested).

### Implemented awaiting live integration verification
- **PostgreSQL / Supabase / Neon** storage adapter & business connector (real SQL generation & parity tests exist; no live `DATABASE_URL` configured in this environment).
- **MySQL / MariaDB** optional connector (`backend/connectors/mysql-connector.js`; requires optional `mysql2` + live server).
- **MongoDB / Atlas** optional connector (`backend/connectors/mongodb-connector.js`; requires optional `mongodb` + live server, unit-tested with mocked driver).
- **Gemini, Groq, Cloudflare Workers AI** cloud providers (no live API keys configured in this environment).
- **REST API & Website** live external network calls.
- **Smart local ONNX embeddings** (`@huggingface/transformers` weights not preloaded).

### Partially implemented
- Unified 5-step onboarding wizard inside `demo/dashboard.html` (existing wizard preserved; "Not sure what you use?" assistant added as a progressive disclosure panel; deeper interactive unification & authenticated browser walkthrough remain).
- Multi-tenant session secret binding on `GET/DELETE /api/chat/history/:sessionId` (currently relies on caller-supplied `sessionId`).

### Planned (not yet implemented — no fake stubs)
- Native **MySQL / MariaDB** and **MongoDB** application-storage adapters.
- **Firebase Firestore** & **Firebase Realtime Database** connectors.
- **Microsoft SQL Server**, **Oracle Database**, **AWS DynamoDB** connectors.
- **Google Sheets** OAuth, **Airtable**, **Shopify** OAuth/API, **WooCommerce** preset, **WordPress** plugin integrations.
- Native **Excel (XLSX)** and **Word (DOCX)** parsers.

### Blocked by external requirements
- Live verification of PostgreSQL/Supabase/Neon, MySQL, MongoDB, Gemini, Groq, Cloudflare Workers AI, Docker/TLS reverse-proxy deployment, and `npm audit` against live registry (no external credentials or running database services in this environment).
