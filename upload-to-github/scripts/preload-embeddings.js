'use strict';

/**
 * Explicit local embedding model preloader & verifier.
 * Run during setup or Docker build so Smart offline mode starts instantaneously
 * with zero downloads during customer conversations.
 *
 * Usage: npm run preload:model
 */

const fs = require('node:fs');
const path = require('node:path');
const { EmbeddingService } = require('../backend/intelligence/embedding-service');

function getDirSizeMb(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const walk = cur => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else total += fs.statSync(full).size;
    }
  };
  walk(dirPath);
  return Number((total / (1024 * 1024)).toFixed(2));
}

async function main() {
  const svc = new EmbeddingService({ mode: 'smart' });
  console.log('Embedding preloader status:', JSON.stringify({
    modelId: svc.modelId,
    dtype: svc.dtype,
    packageInstalled: svc.packageInstalled,
    cacheDir: svc.cacheDir,
    availableMemoryMb: svc.availableMemoryMb
  }, null, 2));

  if (!svc.packageInstalled) {
    console.error('\n@huggingface/transformers is not installed.');
    console.error('Install optional dependency first: npm install @huggingface/transformers');
    process.exit(1);
  }

  const memBefore = process.memoryUsage().rss / (1024 * 1024);
  const start = Date.now();
  const ok = await svc.ensureLoaded({ allowDownload: true });
  if (!ok) {
    console.error('Model preload failed:', svc.loadError);
    process.exit(1);
  }
  const loadMs = Date.now() - start;

  const embedStart = Date.now();
  const vec = await svc.embedOne('Show jackets under 3500 rupees', 'query');
  const embedMs = Date.now() - embedStart;
  const memAfter = process.memoryUsage().rss / (1024 * 1024);

  console.log('\nModel preloaded and verified!');
  console.log(JSON.stringify({
    loadTimeMs: loadMs,
    firstQueryEmbedMs: embedMs,
    embeddingDimensions: vec ? vec.length : 0,
    cacheSizeMb: getDirSizeMb(svc.cacheDir),
    rssBeforeMb: Number(memBefore.toFixed(1)),
    rssAfterMb: Number(memAfter.toFixed(1)),
    rssDeltaMb: Number((memAfter - memBefore).toFixed(1))
  }, null, 2));
}

main().catch(err => {
  console.error('Unexpected preload error:', err?.message || err);
  process.exit(1);
});
