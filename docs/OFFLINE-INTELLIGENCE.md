# Offline / Local Intelligence Architecture

Embeddable Chatbot stays genuinely useful **without** external API keys, **without** Ollama, **without** a GPU, **without** a Python inference server, and **without** downloading models into visitors' browsers.

## Three Distinct Operating Modes

It is important to distinguish these honestly:

1. **No-API-Key Mode (Lite — default offline):** Zero external AI credentials and zero model downloads. Uses BM25 lexical search, conservative typo tolerance, informal price/attribute extraction (`2k`, `1.5k`, `3000 ke andar`), strict structured connector filtering, multi-turn conversation state, disambiguation, and natural response composition.
2. **Fully Local Semantic Mode (Smart — optional):** Adds local quantized ONNX embeddings via `@huggingface/transformers` + `Xenova/multilingual-e5-small` (`dtype: q8`, ~123 MB total on disk) running entirely inside Node.js on CPU, fused with BM25 via Reciprocal Rank Fusion (RRF).
3. **Cloud AI Mode (BYOK):** Uses your configured Cloudflare Workers AI, Google Gemini, or Groq credentials for open-ended reasoning, while keeping exact structured queries, policies, and sensitive order lookups local.

## Local Resource Profiles

Set `LOCAL_INTELLIGENCE_MODE` in `.env`:

| Profile | Value | Model Download | Suitable For |
| :--- | :--- | :--- | :--- |
| **Lite** | `lite` | None (0 MB) | Low-memory containers (e.g., 512 MB RAM), instant cold start. |
| **Smart** | `smart` | `Xenova/multilingual-e5-small` (`q8`, ~123 MB cached) | Servers with ≥640 MB RAM seeking multilingual paraphrase & semantic retrieval. |
| **Auto** *(default)* | `auto` | Uses Smart **only** if `@huggingface/transformers` is installed, container memory ≥ 640 MB, and model is already cached locally; otherwise Lite. | Safe production default — never triggers surprise downloads during visitor chats. |

## Preloading the Local Embedding Model

To enable Smart mode offline (e.g., during local setup or inside a Docker build step):

```bash
npm install @huggingface/transformers   # optionalDependency
npm run preload:model
```

The preloader caches weights in `EMBEDDING_CACHE_DIR` (default `data/models/`), applies E5 prefixes (`"query: "` / `"passage: "`), mean pooling, and L2 normalization, and prints measured disk size, load time, latency, and RAM delta.

## Safety & Accuracy Guarantees

- **Hard constraints beat similarity:** Category, budget (`minPrice`/`maxPrice`), exclusions, dietary restrictions, colours, sizes, availability, and customer identity are enforced *strictly* before ranking and limiting.
- **No fabricated empty-result substitutions:** Asking for shoes under ₹3,000 returns an honest no-results reply rather than unrelated T-shirts.
- **Distinct stock semantics:** `"Show available jackets"` filters out `stock === 0`; `"Is Double-Breasted Wool Coat in stock?"` returns the out-of-stock item so the bot answers honestly.
- **Zero-leak response composer:** Customer replies never expose internal connector IDs, `"Here's what I found from <Catalog>:"`, env var names, or JSON paths.
- **Heuristic confidence scores:** Retrieval scores (`0–1`) in `confidence-engine.js` are ranking thresholds, **not** calibrated probabilities of factual correctness.
- **Honest limitations:** A small embedding model improves paraphrase retrieval across English/Hindi/Hinglish, but it does **not** provide unrestricted open-ended generative reasoning like a cloud LLM.

## Multilingual Scope

Tested and evaluated on **English**, **Hinglish** (Romanized Hindi/English mix), and **basic Devanagari Hindi phrases**. Additional languages supported by `multilingual-e5-small` or cloud models are available architecturally, but only English, Hinglish, and basic Hindi have been benchmarked in this repository.
