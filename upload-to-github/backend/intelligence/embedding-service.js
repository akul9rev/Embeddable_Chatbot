'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_MODEL_ID = 'Xenova/multilingual-e5-small';
const DEFAULT_DTYPE = 'q8'; // ~118 MB INT8 quantized ONNX + ~5.1 MB tokenizer
const MIN_SMART_MEMORY_MB = 640; // Conservative floor for containerized hosting

/**
 * Reads container memory limit (cgroup v2 / v1) if running inside Docker/Railway/Render,
 * otherwise falls back to host free+total RAM.
 */
function detectAvailableMemoryMb() {
  try {
    if (fs.existsSync('/sys/fs/cgroup/memory.max')) {
      const raw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
      if (raw && raw !== 'max') {
        const bytes = Number(raw);
        if (Number.isFinite(bytes) && bytes > 0) return Math.round(bytes / (1024 * 1024));
      }
    }
    if (fs.existsSync('/sys/fs/cgroup/memory/memory.limit_in_bytes')) {
      const raw = fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8').trim();
      const bytes = Number(raw);
      if (Number.isFinite(bytes) && bytes > 0 && bytes < 1e15) return Math.round(bytes / (1024 * 1024));
    }
  } catch {
    // ignore cgroup read error
  }
  return Math.round(os.totalmem() / (1024 * 1024));
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Shared singleton local embedding engine using @huggingface/transformers + ONNX Runtime.
 * - Zero Ollama, zero GPU, zero Python, zero browser downloads.
 * - Single-flight initialization prevents duplicate concurrent loads.
 * - Never blocks server startup or crashes when unavailable (automatically degrades to Lite mode).
 * - Honors E5 prefix rules ("query: " / "passage: "), mean pooling, and L2 normalization.
 */
class EmbeddingService {
  constructor(options = {}) {
    this.mode = String(options.mode ?? process.env.LOCAL_INTELLIGENCE_MODE ?? 'auto').trim().toLowerCase();
    this.modelId = String(options.modelId ?? process.env.EMBEDDING_MODEL_ID ?? DEFAULT_MODEL_ID).trim();
    this.dtype = String(options.dtype ?? process.env.EMBEDDING_DTYPE ?? DEFAULT_DTYPE).trim();
    this.cacheDir = path.resolve(options.cacheDir || process.env.EMBEDDING_CACHE_DIR || path.join(__dirname, '..', '..', 'data', 'models'));
    this.localFilesOnly = String(options.localFilesOnly ?? process.env.EMBEDDING_LOCAL_ONLY ?? 'false').toLowerCase() === 'true';

    this.extractor = null;
    this.loadPromise = null;
    this.loadError = null;
    this.loadTimeMs = 0;
    this.availableMemoryMb = detectAvailableMemoryMb();
    this.packageInstalled = this.checkPackageInstalled();
  }

  checkPackageInstalled() {
    try {
      require.resolve('@huggingface/transformers');
      return true;
    } catch {
      return false;
    }
  }

  hasLocalModelCached() {
    const folderName = this.modelId.replace('/', path.sep);
    const p1 = path.join(this.cacheDir, folderName);
    const p2 = path.join(this.cacheDir, this.modelId.replace(/\//g, '--'));
    return fs.existsSync(p1) || fs.existsSync(p2);
  }

  shouldEnableSmart() {
    if (this.mode === 'lite' || this.mode === 'off' || this.mode === 'disabled') return false;
    if (!this.packageInstalled) return false;
    if (this.mode === 'smart') return true;
    // auto mode: require enough memory AND either already cached locally or explicit opt-in preload
    if (this.availableMemoryMb < MIN_SMART_MEMORY_MB) return false;
    return this.hasLocalModelCached();
  }

  getActiveProfile() {
    if (this.extractor) return 'smart';
    return 'lite';
  }

  getStatus() {
    return {
      configuredMode: this.mode,
      activeProfile: this.getActiveProfile(),
      modelId: this.modelId,
      dtype: this.dtype,
      packageInstalled: this.packageInstalled,
      modelCachedLocally: this.hasLocalModelCached(),
      cacheDir: this.cacheDir,
      availableMemoryMb: this.availableMemoryMb,
      minSmartMemoryMb: MIN_SMART_MEMORY_MB,
      loaded: Boolean(this.extractor),
      loadTimeMs: this.loadTimeMs,
      lastError: this.loadError ? String(this.loadError) : null
    };
  }

  async ensureLoaded({ allowDownload = false } = {}) {
    if (this.extractor) return true;
    if (this.mode === 'lite' || this.mode === 'off') return false;
    if (!this.packageInstalled) return false;
    if (!allowDownload && !this.hasLocalModelCached() && this.localFilesOnly) return false;
    if (!allowDownload && this.mode === 'auto' && !this.hasLocalModelCached()) return false;
    if (this.loadError && !allowDownload) return false;
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      const start = Date.now();
      try {
        fs.mkdirSync(this.cacheDir, { recursive: true });
        const { pipeline, env } = await import('@huggingface/transformers');
        env.cacheDir = this.cacheDir;
        env.allowLocalModels = true;
        if (!allowDownload && (this.localFilesOnly || this.mode === 'auto')) {
          env.allowRemoteModels = false;
        }
        this.extractor = await pipeline('feature-extraction', this.modelId, {
          dtype: this.dtype,
          local_files_only: !allowDownload && (this.localFilesOnly || this.mode === 'auto')
        });
        this.loadTimeMs = Date.now() - start;
        this.loadError = null;
        return true;
      } catch (err) {
        this.loadError = err?.message || 'Embedding model failed to load; continuing in Lite mode.';
        this.extractor = null;
        return false;
      } finally {
        this.loadPromise = null;
      }
    })();

    return this.loadPromise;
  }

  formatText(text, kind = 'passage') {
    const clean = String(text || '').trim().slice(0, 1200);
    if (/e5/i.test(this.modelId)) {
      return `${kind === 'query' ? 'query' : 'passage'}: ${clean}`;
    }
    return clean;
  }

  async embed(texts, kind = 'passage') {
    const list = Array.isArray(texts) ? texts : [texts];
    if (!list.length) return [];
    const ready = await this.ensureLoaded({ allowDownload: false });
    if (!ready || !this.extractor) return null;

    const formatted = list.map(t => this.formatText(t, kind));
    const output = await this.extractor(formatted, { pooling: 'mean', normalize: true });
    const flat = output.data;
    const dim = flat.length / list.length;
    const vectors = [];
    for (let i = 0; i < list.length; i += 1) {
      vectors.push(Float32Array.from(flat.subarray(i * dim, (i + 1) * dim)));
    }
    return vectors;
  }

  async embedOne(text, kind = 'query') {
    const vecs = await this.embed([text], kind);
    return vecs ? vecs[0] : null;
  }
}

module.exports = {
  EmbeddingService,
  cosineSimilarity,
  detectAvailableMemoryMb,
  DEFAULT_MODEL_ID,
  DEFAULT_DTYPE,
  MIN_SMART_MEMORY_MB
};
