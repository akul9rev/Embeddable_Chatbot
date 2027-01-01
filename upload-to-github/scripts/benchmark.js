'use strict';

/**
 * Reproducible Performance & Memory Benchmark.
 * Measures actual startup, widget bundle sizes, Lite & Smart (if cached/available)
 * retrieval latency (avg/median/P95), RSS memory, and cache hit rates.
 *
 * Usage: npm run benchmark
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { performance } = require('node:perf_hooks');

const { ConnectorRegistry } = require('../backend/connectors/registry');
const { EmbeddingService } = require('../backend/intelligence/embedding-service');
const { HybridRetriever } = require('../backend/intelligence/hybrid-retriever');
const { KnowledgeIndex } = require('../backend/intelligence/knowledge-index');
const { AiOrchestrator } = require('../backend/ai/ai-orchestrator');
const { ProviderRegistry } = require('../backend/ai/provider-registry');
const { UsageTracker } = require('../backend/ai/usage-tracker');
const { StorageAdapter } = require('../backend/storage');

function pct(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

function measureBundle() {
  const widgetSrc = path.join(__dirname, '..', 'widget', 'embeddable-chatbot.js');
  const distMin = path.join(__dirname, '..', 'dist', 'embeddable-chatbot.min.js');
  const raw = fs.readFileSync(widgetSrc);
  const min = fs.existsSync(distMin) ? fs.readFileSync(distMin) : raw;
  return {
    rawBytes: raw.length,
    minBytes: min.length,
    gzipBytes: zlib.gzipSync(min).length,
    brotliBytes: zlib.brotliCompressSync(min).length
  };
}

function dirSizeMb(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const walk = cur => {
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) walk(full);
      else total += fs.statSync(full).size;
    }
  };
  walk(dirPath);
  return Number((total / (1024 * 1024)).toFixed(2));
}

async function main() {
  const bootStart = performance.now();
  const storage = new StorageAdapter();
  await storage.init();
  const connectors = new ConnectorRegistry();
  const config = await storage.getWidgetConfig('noir-vogue');
  const nvConns = connectors.getConnectorsForConfig('noir-vogue', { enabledOnly: true });
  const initMs = Number((performance.now() - bootStart).toFixed(2));

  const rssIdleMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
  const queries = [
    'Show jackets under 3500',
    'Show jackets under 2000',
    'How much is the Minimal Leather Tote?',
    'What is your cheapest product?',
    'Do you have shoes under 3000?',
    'How does your sizing fit?',
    'Do you deliver to Delhi?',
    'Thanks, what are your opening hours?',
    'Compare Cropped Utility Jacket and Heavyweight Organic Tee',
    'How many jackets are available?'
  ];

  // Lite Profile benchmark
  const liteUsage = new UsageTracker();
  const liteRetriever = new HybridRetriever(null);
  const liteOrch = new AiOrchestrator({
    registry: new ProviderRegistry({ primaryProvider: 'local' }),
    usageTracker: liteUsage,
    embeddingService: null,
    hybridRetriever: liteRetriever
  });

  const liteLatencies = [];
  for (let pass = 0; pass < 3; pass += 1) {
    for (const q of queries) {
      const t0 = performance.now();
      await liteOrch.handleMessage({ message: q, config, session: { id: `bench_l_${pass}`, messages: [] }, connectors: nvConns });
      liteLatencies.push(performance.now() - t0);
    }
  }
  const rssAfterLiteMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));

  // Smart Profile benchmark (ONLY if model is installed & cached locally)
  const embedSvc = new EmbeddingService({ mode: 'auto' });
  let smartReport = { tested: false, reason: embedSvc.packageInstalled ? 'Model not cached locally — run npm run preload:model' : '@huggingface/transformers not installed' };
  if (embedSvc.packageInstalled && embedSvc.hasLocalModelCached()) {
    const loadStart = performance.now();
    const ok = await embedSvc.ensureLoaded({ allowDownload: false });
    if (ok) {
      const modelLoadMs = Number((performance.now() - loadStart).toFixed(1));
      const idxStart = performance.now();
      const idx = new KnowledgeIndex('noir-vogue', embedSvc);
      idx.ensureSynced(config);
      await idx.ensureEmbeddings();
      const indexBuildMs = Number((performance.now() - idxStart).toFixed(1));

      const smartRetriever = new HybridRetriever(embedSvc);
      const smartLatencies = [];
      for (const q of queries.slice(5)) {
        const t0 = performance.now();
        await smartRetriever.retrieve(q, config, KnowledgeIndex);
        smartLatencies.push(performance.now() - t0);
      }
      const repeatStart = performance.now();
      await smartRetriever.retrieve(queries[5], config, KnowledgeIndex);
      const cachedQueryMs = Number((performance.now() - repeatStart).toFixed(2));

      smartReport = {
        tested: true,
        modelId: embedSvc.modelId,
        dtype: embedSvc.dtype,
        modelDiskSizeMb: dirSizeMb(embedSvc.cacheDir),
        modelLoadMs,
        indexBuildMs,
        avgLatencyMs: Number((smartLatencies.reduce((a, b) => a + b, 0) / smartLatencies.length).toFixed(2)),
        medianLatencyMs: pct(smartLatencies, 50),
        p95LatencyMs: pct(smartLatencies, 95),
        cachedQueryMs,
        rssAfterSmartMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
        cacheStats: smartRetriever.getStats().cache
      };
    }
  }

  const report = {
    nodeVersion: process.version,
    platform: `${process.platform} ${process.arch}`,
    startupInitMs: initMs,
    rssIdleMb,
    bundle: measureBundle(),
    liteProfile: {
      runs: liteLatencies.length,
      avgLatencyMs: Number((liteLatencies.reduce((a, b) => a + b, 0) / liteLatencies.length).toFixed(2)),
      medianLatencyMs: pct(liteLatencies, 50),
      p95LatencyMs: pct(liteLatencies, 95),
      rssAfterLiteMb,
      cacheStats: liteRetriever.getStats().cache,
      localCallsAvoided: liteUsage.getSummary().localCallsAvoided
    },
    smartProfile: smartReport
  };

  console.log(JSON.stringify(report, null, 2));
  await storage.close();
}

main().catch(err => {
  console.error('Benchmark failed:', err?.message || err);
  process.exit(1);
});
