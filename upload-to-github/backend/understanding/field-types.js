'use strict';

/**
 * Semantic Field Classifier (v4.6)
 *
 * Resolution precedence:
 *   1. Explicit owner-configured field mappings (`settings.fieldTypes`, role columns,
 *      per-field `currencyColumns`, `monetaryFields`, `quantityFields`).
 *   2. Trusted database schema hints (declared column types like DATE/TIMESTAMP/BOOLEAN/MONEY).
 *   3. Conservative name inference last — NEVER classifies ambiguous names like
 *      `total_units`, `total_items`, `total`, `amount`, or `amount_in_stock` as `money`.
 */

const FIELD_TYPES = Object.freeze([
  'money',
  'quantity',
  'percentage',
  'rating',
  'identifier',
  'date',
  'text',
  'boolean',
  'measurement',
  'unknown'
]);

const VALID_TYPE_SET = new Set(FIELD_TYPES);

const UNAMBIGUOUS_QUANTITY_RE = /(?:^|_)(?:stock|qty|quantity|inventory|units?|unit_count|item_count|row_count|order_count|count|pieces|pcs|available_quantity|on_hand|reorder_level|min_stock|max_stock|total_(?:units?|items?|qty|quantity|stock|count|orders?|sold|rows?|pieces|pcs)|amount_(?:in_stock|sold|ordered|remaining|available)|num_(?:items?|units?|orders?))(?:$|_)/i;
const UNAMBIGUOUS_PERCENT_RE = /(?:^|_)(?:percent|percentage|pct|discount_pct|tax_rate|exchange_rate|interest_rate|frame_rate|refresh_rate|conversion_rate|success_rate|heart_rate|bit_rate|sample_rate|ratio|margin_pct|commission_rate)(?:$|_)/i;
const UNAMBIGUOUS_RATING_RE = /(?:^|_)(?:rating|stars|review_score|avg_rating|score_out_of_5)(?:$|_)/i;
const UNAMBIGUOUS_MEASUREMENT_RE = /(?:^|_)(?:weight|height|width|length|depth|diameter|volume|capacity|battery_hours|ram_gb|storage_gb|size_cm|size_mm|weight_kg|weight_g)(?:$|_)/i;
const UNAMBIGUOUS_IDENTIFIER_RE = /(?:^|_)(?:id|sku|code|uuid|isbn|upc|ean|barcode|order_id|customer_id|product_id|variant_id|tracking_number)(?:$|_)/i;
const UNAMBIGUOUS_DATE_RE = /(?:^|_)(?:date|created_at|updated_at|published_at|timestamp|expires_at|dob|shipped_at|delivered_at)(?:$|_)/i;
const UNAMBIGUOUS_BOOLEAN_RE = /(?:^|_)(?:is_active|in_stock|enabled|verified|resolved|approved|active|available|on_sale|sale_active|discount_active)(?:$|_)/i;
const UNAMBIGUOUS_MONEY_RE = /(?:^|_)(?:price|selling_price|unit_price|original_price|discounted_price|mrp|cost|unit_cost|fee|fare|tariff|salary|wage|revenue|subtotal|discount_amount|tax_amount|shipping_fee|shipping_cost|order_total|grand_total|total_price|total_cost|total_amount|amount_paid|amount_due|price_amount|unit_amount|net_amount|gross_amount)(?:$|_)/i;

function classifyField(fieldName, options = {}) {
  const clean = String(fieldName || '').trim();
  if (!clean) return 'unknown';
  const low = clean.toLowerCase();

  // 1. Configured explicit mappings (highest precedence)
  if (options.fieldTypes && typeof options.fieldTypes === 'object') {
    const mapped = options.fieldTypes[clean] ?? options.fieldTypes[low];
    if (mapped && VALID_TYPE_SET.has(String(mapped).toLowerCase())) {
      return String(mapped).toLowerCase();
    }
  }
  if (Array.isArray(options.monetaryFields) && options.monetaryFields.map(String).includes(clean)) return 'money';
  if (Array.isArray(options.quantityFields) && options.quantityFields.map(String).includes(clean)) return 'quantity';
  if (options.currencyColumns && typeof options.currencyColumns === 'object' && options.currencyColumns[clean]) {
    return 'money';
  }
  if (options.priceColumn && clean === options.priceColumn) return 'money';
  if (options.stockColumn && clean === options.stockColumn) return 'quantity';
  if (options.ratingColumn && clean === options.ratingColumn) return 'rating';
  if (options.idColumn && clean === options.idColumn) return 'identifier';
  if (options.currencyColumn && clean === options.currencyColumn) return 'text';
  if (options.categoryColumn && clean === options.categoryColumn) return 'text';
  if (options.nameColumn && clean === options.nameColumn) return 'text';

  // 2. Trusted schema hints (e.g. declared SQL column type)
  if (options.schemaType) {
    const st = String(options.schemaType).trim().toUpperCase();
    if (/^(?:DATE|TIME|DATETIME|TIMESTAMP)\b/.test(st)) return 'date';
    if (/^(?:BOOL|BOOLEAN)\b/.test(st)) return 'boolean';
    if (/^(?:MONEY|CURRENCY)\b/.test(st)) return 'money';
  }

  // 3. Conservative inference (ambiguous bare "total", "amount", "value", "total_units" are NEVER money!)
  // Check unambiguous monetary phrases FIRST so `unit_cost` / `unit_price` / `unit_amount` are `money`
  // rather than matching `unit` in quantity regex!
  if (UNAMBIGUOUS_MONEY_RE.test(clean)) return 'money';
  if (UNAMBIGUOUS_QUANTITY_RE.test(clean)) return 'quantity';
  if (UNAMBIGUOUS_PERCENT_RE.test(clean)) return 'percentage';
  if (UNAMBIGUOUS_RATING_RE.test(clean)) return 'rating';
  if (UNAMBIGUOUS_MEASUREMENT_RE.test(clean)) return 'measurement';
  if (UNAMBIGUOUS_IDENTIFIER_RE.test(clean)) return 'identifier';
  if (UNAMBIGUOUS_DATE_RE.test(clean)) return 'date';
  if (UNAMBIGUOUS_BOOLEAN_RE.test(clean)) return 'boolean';

  return 'unknown';
}

function isMonetaryField(fieldName, options = {}) {
  return classifyField(fieldName, options) === 'money';
}

module.exports = {
  FIELD_TYPES,
  classifyField,
  isMonetaryField
};
