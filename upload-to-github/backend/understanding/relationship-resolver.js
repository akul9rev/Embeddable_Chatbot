'use strict';

/**
 * Approved Relationship Graph Resolver with STRICT VARIANT ATOMICITY.
 *
 * Prevents cross-variant hallucination:
 *   If a shoe has Variant A { color: 'black', size: '8', stock: 4 }
 *   and Variant B { color: 'white', size: '9', stock: 3 },
 *   a query for { color: 'black', size: '9', inStockOnly: true } MUST return ZERO matches!
 *
 * Supports bounded 1:1, 1:N, M:N (via junction lookup), and category hierarchies.
 */

const { matchesPriceBounds } = require('../connectors/json-connector');
const { parseMoney } = require('../intelligence/money');

const MAX_RELATION_DEPTH = 2;

function norm(s) {
  return String(s ?? '').trim().toLowerCase();
}

function indexByKey(rows = [], keyField = 'id') {
  const map = new Map();
  for (const r of rows) {
    if (!r || r[keyField] === undefined || r[keyField] === null) continue;
    const k = String(r[keyField]);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}

/**
 * Queries normalized relational fixtures:
 *   { products, categories?, brands?, variants?, inventory? }
 * Enforces EVERY constraint atomically at the matching variant + inventory row!
 */
function queryRelationalCatalog(dataset = {}, filters = {}) {
  const products = Array.isArray(dataset.products) ? dataset.products : [];
  const categories = Array.isArray(dataset.categories) ? dataset.categories : [];
  const brands = Array.isArray(dataset.brands) ? dataset.brands : [];
  const variants = Array.isArray(dataset.variants) ? dataset.variants : [];
  const inventory = Array.isArray(dataset.inventory) ? dataset.inventory : [];

  const catById = new Map(categories.map(c => [String(c.category_id ?? c.id), c]));
  const brandById = new Map(brands.map(b => [String(b.brand_id ?? b.id), b]));
  const variantsByProd = indexByKey(variants, 'product_id');
  const invByVariant = new Map(inventory.map(inv => [String(inv.variant_id), inv]));

  const reqBrand = filters.brand ? norm(filters.brand) : null;
  const reqCat = filters.category ? norm(filters.category) : null;
  const reqColor = filters.color ? norm(filters.color) : null;
  const reqSize = filters.size ? norm(filters.size) : null;
  const reqMinPrice = filters.minPrice != null ? Number(filters.minPrice) : null;
  const reqMaxPrice = filters.maxPrice != null ? Number(filters.maxPrice) : null;
  const minPriceInclusive = filters.minPriceInclusive !== false;
  const maxPriceInclusive = filters.maxPriceInclusive !== false;
  const inStockOnly = Boolean(filters.inStockOnly);
  const excludeColor = filters.excludeColor ? norm(filters.excludeColor) : null;

  const matches = [];

  for (const prod of products) {
    // Respect inactive/archived flag
    if (prod.active === false || norm(prod.status) === 'inactive') continue;

    const pid = String(prod.product_id ?? prod.id);
    const cat = catById.get(String(prod.category_id)) || null;
    const brand = brandById.get(String(prod.brand_id)) || null;
    const catName = String(cat?.category_name || prod.category || '');
    const brandName = String(brand?.brand_name || prod.brand || '');

    if (reqBrand && !norm(brandName).includes(reqBrand)) continue;
    if (reqCat && !norm(catName).includes(reqCat) && !norm(prod.title || prod.name).includes(reqCat)) continue;

    const prodVariants = variantsByProd.get(pid) || [];
    if (!prodVariants.length) {
      // Single-SKU product without variant rows
      const parsedProd = parseMoney(prod.price, { explicitCurrency: prod.currency });
      const price = parsedProd.ok && parsedProd.reliable ? parsedProd.amount : NaN;
      const stock = typeof prod.stock === 'number' && Number.isFinite(prod.stock)
        ? prod.stock
        : (typeof prod.stock === 'string' && /^-?\d+(?:\.\d+)?$/.test(prod.stock.trim()) ? Number(prod.stock.trim()) : null);
      if (reqColor && !norm(prod.color).includes(reqColor)) continue;
      if (excludeColor && norm(prod.color).includes(excludeColor)) continue;
      if (reqSize && norm(prod.size) !== reqSize) continue;
      if (!matchesPriceBounds(price, { minPrice: reqMinPrice, maxPrice: reqMaxPrice, minPriceInclusive, maxPriceInclusive })) continue;
      if (inStockOnly && stock !== null && stock <= 0) continue;
      matches.push({
        productId: pid,
        name: prod.title || prod.name,
        brand: brandName,
        category: catName,
        price: Number.isFinite(price) ? price : null,
        currency: prod.currency || 'INR',
        stock,
        matchingVariants: []
      });
      continue;
    }

    // STRICT VARIANT ATOMICITY: EVERY variant constraint must pass on the SAME variant row!
    const validVariants = [];
    for (const v of prodVariants) {
      const inv = invByVariant.get(String(v.variant_id));
      const toNumOrNull = v => typeof v === 'number' && Number.isFinite(v)
        ? v
        : (typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim()) ? Number(v.trim()) : null);
      const availQty = inv != null
        ? toNumOrNull(inv.available_quantity ?? inv.stock)
        : toNumOrNull(v.available_quantity ?? v.stock);
      const rawVp = v.price !== null && v.price !== undefined && String(v.price).trim() !== '' ? v.price : prod.price;
      const parsedVp = parseMoney(rawVp, { explicitCurrency: v.currency || prod.currency });
      const vPrice = parsedVp.ok && parsedVp.reliable ? parsedVp.amount : NaN;
      const vColor = norm(v.color ?? v.colour);
      const vSize = norm(v.size);

      if (reqColor && vColor !== reqColor) continue;
      if (excludeColor && vColor === excludeColor) continue;
      if (reqSize && vSize !== reqSize) continue;
      if (!matchesPriceBounds(vPrice, { minPrice: reqMinPrice, maxPrice: reqMaxPrice, minPriceInclusive, maxPriceInclusive })) continue;
      if (inStockOnly && (availQty === null || availQty <= 0)) continue;

      validVariants.push({
        variantId: v.variant_id,
        color: v.color ?? v.colour,
        size: v.size,
        price: vPrice,
        availableQuantity: availQty,
        locationId: inv?.location_id || null
      });
    }

    if (validVariants.length > 0) {
      const lowest = validVariants.reduce((a, b) => (a.price <= b.price ? a : b));
      matches.push({
        productId: pid,
        name: prod.title || prod.name,
        brand: brandName,
        category: catName,
        color: lowest.color,
        size: lowest.size,
        price: lowest.price,
        currency: prod.currency || 'INR',
        stock: lowest.availableQuantity,
        description: prod.description || '',
        matchingVariants: validVariants
      });
    }
  }

  return matches;
}

/**
 * Validates approved relationship chain stays within bounded depth.
 */
function validateRelationships(relationships = []) {
  const valid = [];
  const rejected = [];
  for (const rel of relationships) {
    if (!rel?.fromTable || !rel?.fromColumn || !rel?.toTable || !rel?.toColumn) {
      rejected.push({ rel, reason: 'Missing table or column names.' });
      continue;
    }
    const depth = Number(rel.depth || 1);
    if (depth > MAX_RELATION_DEPTH) {
      rejected.push({ rel, reason: `Relationship depth ${depth} exceeds max allowed depth (${MAX_RELATION_DEPTH}).` });
      continue;
    }
    valid.push(rel);
  }
  return { valid, rejected };
}

module.exports = {
  queryRelationalCatalog,
  validateRelationships,
  MAX_RELATION_DEPTH
};
