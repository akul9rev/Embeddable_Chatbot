# Universal Business Understanding Engine

Embeddable Chatbot translates diverse business websites, spreadsheets, documents, and read-only databases into one normalized, versioned semantic knowledge profile — **without** forcing owners to learn SQL, JSON, embeddings, RAG, or prompt engineering.

## Two Setup Modes

- **Simple Setup (Default):** 5-step guided wizard at `/dashboard#onboarding` (`Connect → Understand → Review → Personalize → Test & Embed`) with 6 plain-language cards (*My website*, *My online store*, *My spreadsheet*, *My documents*, *My database*, *Enter manually*).
- **Advanced Setup:** Read-only PostgreSQL/Supabase metadata discovery, REST APIs, JSON datasets, and explicit column allowlists under **Connections**.

## Core Modules (`upload-to-github/backend/understanding/`)

| Module | Responsibility |
| :--- | :--- |
| `business-profile.js` | Normalized, versioned, rollback-safe semantic catalogue (`data/store/profiles/<configId>.json`). Stores only metadata, rules, and capabilities — never credentials or raw customer records. |
| `field-mapper.js` | Multi-signal auto-mapper (`snake_case`, `camelCase`, `PascalCase`, abbreviations, spreadsheet headers, Hindi/Hinglish labels) distinguishing `selling_price` vs `original_price` vs `discounted_price` vs `purchase_cost` (private) vs `wholesale_price` (private) vs `price_in_paise` (minor unit scale 100) and `available_stock` vs `total_stock`. Also parses plain-English owner rules into typed objects (**zero SQL generation**). |
| `mapping-validator.js` | Enforces public allowlists, blocks exposing private/cost/credential fields, prevents silent cost-price substitution, and validates typed rule operators. |
| `schema-discovery.js` | Bounded read-only PostgreSQL/Supabase metadata discovery (`information_schema`, `pg_class.reltuples` approx row counts, PKs, FKs, comments — **zero `SELECT *`**, **zero mutations**) + normalized JSON/CSV record inference. |
| `relationship-resolver.js` | Bounded depth (`<= 2`) relational traversal enforcing **strict variant atomicity** (a product with `{black, 8}` + `{white, 9}` never matches `{black, 9}`). |
| `entity-detector.js` | Automatic classification across 10 business templates (E-commerce, Restaurant, Education, SaaS, Appointments, Hotel, Portfolio, Documentation, Local Service, General) with owner override. |
| `source-priority.js` | Authoritative source order & freshness policy (`live` vs `cached`) + unresolved price conflict flagging. |
| `schema-monitor.js` | SHA-256 schema fingerprinting detecting renamed/removed columns and suggesting safe replacements requiring owner approval. |
| `knowledge-compiler.js` | Builds readiness checklist (`Connected` / `Missing` / `Requires auth`) and verified suggested example questions. |
| `business-discovery.js` | Real-stage discovery progress + messy CSV spreadsheet analyzer (empty rows, duplicate headers, Indian `₹` currency strings, booleans, zero macro execution). |
| `multi-source.js` | Combines live catalog price + size check + approved return/shipping policy into one concise response with provenance. |

## Scale Benchmarks (`npm run benchmark:scale`)

Measured on controlled synthetic in-memory datasets (`win32 x64`, Node `v26.9.0`, no live customer DB touched):

| Products | Variants | Discovery (O(1)) | Filtered Search | Exact SKU | Atomic Variant Query | RSS |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 200 | 2.13 ms | 0.61 ms | 0.03 ms | 0.33 ms | 52.7 MB |
| 1,000 | 2,000 | 0.17 ms | 0.8 ms | 0.09 ms | 1.13 ms | 54.4 MB |
| 10,000 | 20,000 | 0.16 ms | 4.27 ms | 0.26 ms | 6.4 ms | 71.1 MB |
| 100,000 | 200,000 | 0.17 ms | 50.97 ms | 2.77 ms | 86.4 ms | 213.4 MB |

> Schema discovery samples at most 50 records / metadata rows (`O(1)`). Because unindexed JS scans grow `O(N)`, use indexed read-only **PostgreSQL / Supabase views** for catalogs above ~10,000 items.

## Privacy & Limitations

- Private fields (`password`, `cost_price`, `wholesale_price`, `token`, `ssn`, `internal_note`, etc.) are excluded by default.
- External OAuth integrations (**Google Sheets live sync**, **Shopify OAuth**, **WooCommerce REST keys**) require external store/account credentials and are **deferred**; owners can upload CSV exports immediately with zero credentials.
- Direct **MySQL**, **MongoDB**, and **Firebase** connectors remain **planned**.
- Scanned image-only PDFs without selectable text are rejected honestly (OCR is unavailable).
