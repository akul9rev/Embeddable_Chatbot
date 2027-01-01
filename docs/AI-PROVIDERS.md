# Online AI Providers (BYOK Architecture)

Embeddable Chatbot uses a **Bring Your Own Key (BYOK)** provider-independent architecture. You never rely on a developer-owned API key, and you are **never** silently switched to another paid provider.

## Supported Modes

| Mode | Configuration | API Cost | How It Works |
| :--- | :--- | :--- | :--- |
| **Built-in Intelligence (No API Key)** | Default when no cloud key is set (`AI_PROVIDER=local`) | **$0** | Shared query planner, strict connector filtering, BM25 lexical search, optional local `multilingual-e5-small` embeddings (`smart` profile), multi-turn memory, natural response composer. |
| **Cloudflare Workers AI** *(Economy)* | `AI_PROVIDER=cloudflare`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | Your Cloudflare account (free daily neuron allocation varies by usage) | Server-side REST API (`@cf/ibm-granite/granite-4.0-h-micro` default). Tool calling & token tracking supported. |
| **Google Gemini** *(Advanced)* | `GEMINI_API_KEY` (auto-selected when `AI_PROVIDER` is unset) | Your Google AI account | Official `@google/genai` SDK (`gemini-flash-latest` default). Native function calling & live SSE streaming. |
| **Groq** *(Alternative)* | `AI_PROVIDER=groq`, `GROQ_API_KEY` | Your Groq account | OpenAI-compatible REST API (`openai/gpt-oss-20b` default). Live SSE streaming & tool calling. |

> **Important:** Free allocations and neuron/token limits depend on input length, output length, model choice, tool calls, and provider policies. We do **not** guarantee a fixed number of free messages.

## Cost-Saving Orchestration Hierarchy

Every visitor message flows through `backend/ai/ai-orchestrator.js`:

1. **Exact deterministic structured answer** (product prices, inventory, counts, SKU lookups, comparisons, orders, menu filters, appointment slots) — **skips cloud AI entirely** so you don't pay tokens for lookups code answers more accurately.
2. **Simple local KB facts** (greetings, opening hours, contact email, shipping/return policy matches) — handled locally.
3. **Configured & healthy cloud provider** (only when enabled, credentials are valid, circuit breaker is closed, and daily cap allows).
4. **Authorized backup cloud provider** — **ONLY** if you explicitly set `AI_FALLBACK_PROVIDER=<name>`.
5. **Local hybrid retrieval + deterministic fallback engine** — always available if a provider times out, hits rate limits, or runs out of quota.

## Circuit Breaker & Failure Recovery

- Each provider has an independent circuit breaker (`CIRCUIT_FAILURE_THRESHOLD=3`, `CIRCUIT_COOLDOWN_MS=60000`).
- Repeated failures open the circuit so visitors don't wait on a degraded provider.
- Outgoing cloud replies pass through `backend/ai/response-validator.js` to block accidental leaks of API keys, environment variable names, or internal filenames.
- Customer-scoped lookups (such as authenticated orders) are formatted deterministically on the server and **never** sent to external cloud LLMs.

## Environment Variables

```env
AI_ENABLED=true
AI_PROVIDER=auto            # local | cloudflare | gemini | groq | auto
AI_FALLBACK_PROVIDER=       # Optional explicit backup cloud provider
AI_FALLBACK_MODE=hybrid
AI_REQUEST_TIMEOUT_MS=12000
AI_MAX_OUTPUT_TOKENS=500
DAILY_AI_REQUEST_CAP=0      # 0 = unlimited

# Cloudflare Workers AI (Economy)
CLOUDFLARE_ACCOUNT_ID=
CLOUDFLARE_API_TOKEN=
CLOUDFLARE_MODEL=@cf/ibm-granite/granite-4.0-h-micro

# Google Gemini (Backward compatible if AI_PROVIDER is unset)
GEMINI_API_KEY=
GEMINI_MODEL=gemini-flash-latest

# Groq (Alternative)
GROQ_API_KEY=
GROQ_MODEL=openai/gpt-oss-20b
```

Use **minimum-privilege inference tokens** whenever creating credentials. Never place API keys in frontend HTML, embed scripts, or browser storage.

## Testing Status Notice

Unit tests in `test/providers.test.js` verify Cloudflare, Gemini, and Groq adapters, streaming, tool calls, circuit breaker behavior, and error normalization using **mocked** HTTP/SDK responses. Live calls against real Cloudflare, Gemini, and Groq API keys require your own credentials and are marked *unverified live* in this repository.
