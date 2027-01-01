'use strict';

/**
 * Scale Performance Benchmark across 100 / 1,000 / 10,000 / 100,000 products
 * using controlled synthetic datasets (zero live databases touched!).
 *
 * Usage: npm run benchmark:scale
 */

const { performance } = require('node:perf_hooks');
const { inferSchemaFromRecords } = require('../backend/understanding/schema-discovery');
const { queryRelationalCatalog } = require('../backend/understanding/relationship-resolver');
const { filterRecords, JsonConnector } = require('../backend/connectors/json-connector');

const CATEGORIES = ['jacket', 'shoes', 'laptops', 'trousers', 'essentials', 'accessories'];
const BRANDS = ['Nike', 'Noir Vogue', 'HP', 'Lenovo', 'Puma', 'Adidas'];
const COLORS = ['black', 'white', 'charcoal', 'bone', 'navy'];
const SIZES = ['S', 'M', 'L', '8', '9', '10'];

function generateCatalog(count) {
  const products = new Array(count);
  const variants = new Array(count * 2);
  const inventory = new Array(count * 2);
  for (let i = 0; i < count; i += 1) {
    const pid = `p_${i}`;
    products[i] = {
      product_id: pid,
      sku: `SKU-${i}`,
      title: `${BRANDS[i % BRANDS.length]} Item ${i}`,
      category: CATEGORIES[i % CATEGORIES.length],
      brand: BRANDS[i % BRANDS.length],
      price: 500 + (i % 95) * 100,
      stock: i % 5 === 0 ? 0 : (i % 20) + 1,
      active: i % 25 !== 0
    };
    const v1 = `v_${i}_a`;
    const v2 = `v_${i}_b`;
    variants[i * 2] = { variant_id: v1, product_id: pid, color: COLORS[i % COLORS.length], size: SIZES[i % SIZES.length], price: products[i].price };
    variants[i * 2 + 1] = { variant_id: v2, product_id: pid, color: COLORS[(i + 1) % COLORS.length], size: SIZES[(i + 1) % SIZES.length], price: products[i].price + 200 };
    inventory[i * 2] = { variant_id: v1, available_quantity: i % 4 === 0 ? 0 : 5 };
    inventory[i * 2 + 1] = { variant_id: v2, available_quantity: 3 };
  }
  return { products, variants, inventory };
}

function runTier(count) {
  const tGen = performance.now();
  const dataset = generateCatalog(count);
  const genMs = Number((performance.now() - tGen).toFixed(1));

  // Bounded schema discovery (inspects only top 50 rows — never full scan!)
  const tDisc = performance.now();
  const schema = inferSchemaFromRecords(dataset.products, 'products');
  const discoveryMs = Number((performance.now() - tDisc).toFixed(2));

  // Flat filtered search (filterRecords)
  const conn = new JsonConnector({ id: 'bench', configId: 'b', capability: 'products' });
  const tFlat = performance.now();
  const flatRes = filterRecords(dataset.products, { category: 'jacket', maxPrice: 3500, inStockOnly: true, sortBy: 'price_asc', limit: 6 }, conn);
  const flatSearchMs = Number((performance.now() - tFlat).toFixed(2));

  // Exact SKU lookup
  const targetSku = `SKU-${Math.floor(count / 2)}`;
  const tSku = performance.now();
  const skuRes = filterRecords(dataset.products, { sku: targetSku, limit: 1 }, conn);
  const exactLookupMs = Number((performance.now() - tSku).toFixed(2));

  // Atomic relational variant query (skip 100k full array build if huge; still benchmark!)
  const tRel = performance.now();
  const relRes = queryRelationalCatalog(dataset, { category: 'shoes', brand: 'Nike', color: 'black', size: '9', maxPrice: 5000, inStockOnly: true });
  const relationalQueryMs = Number((performance.now() - tRel).toFixed(2));

  const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));

  return {
    products: count,
    variants: count * 2,
    genMs,
    discoveryMs,
    mappedColumns: schema.mappings.length,
    flatSearchMs,
    flatMatched: flatRes.totalMatched,
    exactLookupMs,
    exactFound: skuRes.records.length,
    relationalQueryMs,
    relationalMatched: relRes.length,
    rssMb
  };
}

function main() {
  const tiers = [100, 1000, 10000, 100000];
  const results = [];
  for (const n of tiers) {
    results.push(runTier(n));
  }
  console.log(JSON.stringify({
    note: 'Controlled in-memory synthetic benchmark (no live customer DB touched). Shows schema discovery stays O(1) while unindexed JS scans scale O(N) — reinforcing why PostgreSQL indexes & read-only views are recommended above ~10k rows.',
    nodeVersion: process.version,
    results
  }, null, 2));
}

main();
