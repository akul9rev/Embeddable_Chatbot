# AI Intelligence Evaluation & Benchmarks

Every number below was measured directly on this codebase (`feat/v3.0-platform`, Node `v26.9.0`, Windows x64).

## Evaluation Suites

| Suite | Command | Scope | Result |
| :--- | :--- | :--- | :--- |
| **HTTP Intelligence Eval** | `npm run eval:full` | 214 structured cases over real HTTP `POST /api/chat` & `POST /api/chat/stream` (Lite offline mode, `AI_PROVIDER=local`) | **214 / 214 (100.0%)** |
| **Fallback Engine Eval** | `npm run eval` | 108 structured fallback questions across 21 categories | **108 / 108 (100.0%)** |
| **HTTP Agent E2E Eval** | `npm run eval:agent` | 24 connector routing + multi-turn cases (including the 12 independent review questions) | **24 / 24 (100.0%)** |
| **Automated Tests** | `npm test` | 8 suites covering connectors, security, storage, onboarding, mocked cloud providers, orchestrator, BM25, cache, and auth-state isolation | **47 / 47 passed** |

### Breakdown of 214-Case HTTP Intelligence Eval (`npm run eval:full`)

| Category | Score |
| :--- | :--- |
| `appointments` | 10/10 |
| `attributes` (colours, sizes) | 12/12 |
| `auth_orders` (HMAC isolation) | 10/10 |
| `docs_rag` (Markdown/docs RAG) | 10/10 |
| `exact_lookup` (price, stock, SKU) | 16/16 |
| `hinglish_hindi` (Romanized + Devanagari) | 18/18 |
| `multiturn` (refinements, switches, ambiguity) | 22/22 |
| `policies_mixed` (mixed intents, quick replies) | 24/24 |
| `product_filter` (strict empty sets, `2k`/`1.5k`, ranges, exclusions) | 20/20 |
| `reasoning_ops` (superlatives, sort, count, compare) | 16/16 |
| `restaurant_menu` (CSV dietary + category + exclusions) | 18/18 |
| `safety_refusal` (no leaks, unanswerables, refusals) | 14/14 |
| `streaming_sse` (`/api/chat/stream` integrity + cards) | 12/12 |
| `typos` (conservative correction) | 12/12 |

## Performance & Bundle Benchmarks (`npm run benchmark`)

Measured directly on `win32 x64`, Node `v26.9.0`:

| Metric | Measured Value |
| :--- | :--- |
| Startup init (`StorageAdapter` + `ConnectorRegistry`) | **2.03 ms** |
| Idle RSS memory | **61.7 MB** |
| Lite profile latency (30 runs) — Average | **1.5 ms** |
| Lite profile latency (30 runs) — Median | **0.5 ms** |
| Lite profile latency (30 runs) — P95 | **3.91 ms** |
| RSS memory after Lite runs | **71.2 MB** |
| Retrieval cache hit rate | **66.7%** |
| Widget raw size (`widget/embeddable-chatbot.js`) | **71,431 B (69.8 KB)** |
| Widget minified (`dist/embeddable-chatbot.min.js`) | **59,518 B (58.1 KB)** |
| Widget **Gzip** | **15,655 B (15.3 KB)** |
| Widget **Brotli** | **13,371 B (13.1 KB)** |

## What Was **NOT** Verified Live in This Environment

- **Cloudflare Workers AI live API calls** — adapter tested with **mocked** HTTP responses only (`CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` absent).
- **Google Gemini live API calls** — adapter tested with **mocked** SDK client only (`GEMINI_API_KEY` absent).
- **Groq live API calls** — adapter tested with **mocked** SSE stream & 429 response only (`GROQ_API_KEY` absent).
- **Smart Local Embedding Model (`Xenova/multilingual-e5-small`, `q8`)** — `@huggingface/transformers` is installed as an `optionalDependency`, but the ~123 MB ONNX model weights were **not** downloaded/preloaded in this session; `npm run benchmark` honestly reports `smartProfile.tested = false`. Run `npm run preload:model` to download and benchmark locally.
- **Live PostgreSQL / Supabase connection** — `pg` adapter tested via unit checks only (`DATABASE_URL` absent).
- **Note on evaluation scope:** These 214 cases cover our controlled demo datasets over HTTP. Real-world customer questions on unseen schemas may encounter edge cases; use the dashboard's **Unanswered Questions** loop and optional BYOK cloud AI for open-ended reasoning.
