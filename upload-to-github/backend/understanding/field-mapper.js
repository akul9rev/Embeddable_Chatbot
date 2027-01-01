'use strict';

/**
 * Multi-signal Automatic Field Mapper & Natural-Language Business Rule Parser.
 *
 * Distinguishes:
 * - selling_price vs retail_price vs original_price vs purchase_cost vs wholesale_price vs discounted_price
 * - minor_currency_units (price_in_paise, price_cents)
 * - available_stock vs total_stock
 * - Handles snake_case, camelCase, PascalCase, abbreviations, spreadsheet headers, and Hindi/Hinglish labels.
 * - Converts natural-language corrections into validated typed rules (ZERO SQL/code generation).
 */

const { isSensitiveFieldName, validateBusinessRule } = require('./mapping-validator');

const FIELD_PATTERNS = [
  // Pricing nuances (checked most-specific first!)
  { role: 'purchase_cost', visibility: 'private', confidence: 'high', re: /^(purchase_?cost|cost_?price|unit_?cost|buy_?price|buying_?price|supplier_?cost|cogs|cost)$/i, reason: 'Matches internal purchase/cost naming' },
  { role: 'wholesale_price', visibility: 'private', confidence: 'high', re: /^(wholesale_?price|dealer_?price|b2b_?cost|trade_?cost|wholesale)$/i, reason: 'Matches internal wholesale price naming' },
  { role: 'price_in_minor_units', visibility: 'public', confidence: 'high', re: /(price_?in_?paise|amount_?in_?paise|price_?paise|price_?cents|amount_?cents|unit_?amount_?cents)$/i, minorScale: 100, reason: 'Numeric minor currency unit (paise/cents)' },
  { role: 'discounted_price', visibility: 'public', confidence: 'high', re: /^(discounted_?price|sale_?price|offer_?price|promo_?price|special_?price|deal_?price)$/i, reason: 'Matches promotional/discounted price naming' },
  { role: 'original_price', visibility: 'public', confidence: 'high', re: /^(original_?price|compare_?at_?price|list_?price|mrp|strike_?price|regular_?price)$/i, reason: 'Matches original/list price (MRP) naming' },
  { role: 'tax_inclusive_price', visibility: 'public', confidence: 'medium', re: /(price_?incl|incl_?tax|final_?amount|gross_?price|total_?price_?incl)/i, reason: 'Likely tax-inclusive or final customer price' },
  { role: 'tax_exclusive_price', visibility: 'public', confidence: 'medium', re: /(price_?excl|excl_?tax|net_?price|base_?price|subtotal)/i, reason: 'Likely tax-exclusive base price' },
  { role: 'selling_price', visibility: 'public', confidence: 'high', re: /^(selling_?price|sell_?price|current_?price|price|rate|fee|fees|tuition|tariff|amount|cost_?to_?customer|kimat|daam)$/i, reason: 'Matches customer-facing price/rate header' },
  { role: 'selling_price', visibility: 'public', confidence: 'medium', re: /(sale_?amt|item_?price|prod_?price|unit_?price|charge)/i, reason: 'Pricing-related name — confirm whether tax-inclusive selling price' },
  { role: 'currency', visibility: 'public', confidence: 'high', re: /^(currency|curr|currency_?code|iso_?currency)$/i, reason: 'Matches currency code column' },

  // Inventory nuances (available vs total)
  { role: 'available_stock', visibility: 'public', confidence: 'high', re: /^(available_?quantity|available_?qty|available_?stock|qty_?avail|sellable_?qty|remaining_?stock|stock_?count|in_?stock_?count|qty|quantity|stock)$/i, reason: 'Matches sellable/available inventory count' },
  { role: 'total_stock', visibility: 'private', confidence: 'medium', re: /^(total_?stock|total_?inventory|warehouse_?qty|inventory_?total|on_?hand)$/i, reason: 'Total inventory may include reserved stock — confirm before displaying' },
  { role: 'availability', visibility: 'public', confidence: 'high', re: /^(available|is_?available|in_?stock|availability|is_?active|active|status_?available)$/i, reason: 'Matches boolean/status availability column' },

  // Core entity identity
  { role: 'sku', visibility: 'public', confidence: 'high', re: /^(sku|item_?code|product_?code|model_?no|model_?number|part_?no|barcode)$/i, reason: 'Matches product identifier / SKU naming' },
  { role: 'id', visibility: 'private', confidence: 'high', re: /^(id|product_?id|prod_?id|item_?id|variant_?id|course_?id|dish_?id|service_?id|order_?id)$/i, reason: 'Matches identifier / primary key naming' },
  { role: 'name', visibility: 'public', confidence: 'high', re: /^(name|product|product_?name|prod_?name|product_?title|prod_?title|p_?title|item_?name|item_?title|dish_?name|dish|course_?name|course_?title|service_?name|display_?name|title|item|naam)$/i, reason: 'Matches primary item/product name' },
  { role: 'description', visibility: 'public', confidence: 'high', re: /^(description|item_?desc|prod_?desc|product_?description|public_?description|short_?desc|summary|details|about|overview)$/i, reason: 'Matches descriptive text column' },
  { role: 'category', visibility: 'public', confidence: 'high', re: /^(category|category_?name|cat_?name|cat|type|product_?type|item_?type|department|section|course_?category|group)$/i, reason: 'Matches category/type classification' },
  { role: 'brand', visibility: 'public', confidence: 'high', re: /^(brand|brand_?name|manufacturer|make|vendor|label)$/i, reason: 'Matches brand/manufacturer naming' },
  { role: 'color', visibility: 'public', confidence: 'high', re: /^(colou?r|colou?rs|shade|shades|finish|rang)$/i, reason: 'Matches colour attribute' },
  { role: 'size', visibility: 'public', confidence: 'high', re: /^(size|sizes|dimension|dimensions|fit|weight|volume)$/i, reason: 'Matches size/dimension attribute' },
  { role: 'dietary', visibility: 'public', confidence: 'high', re: /^(dietary|diet|diet_?type|veg_?non_?veg|food_?type|allergen_?info)$/i, reason: 'Matches dietary tag column' },
  { role: 'rating', visibility: 'public', confidence: 'high', re: /^(rating|avg_?rating|average_?rating|score|stars|review_?score)$/i, reason: 'Matches rating score column' },
  { role: 'image', visibility: 'public', confidence: 'high', re: /^(image|image_?url|img|img_?url|photo|thumbnail|thumb_?url)$/i, reason: 'Matches image URL column' },
  { role: 'url', visibility: 'public', confidence: 'high', re: /^(url|link|product_?url|page_?url|slug_?url|booking_?url)$/i, reason: 'Matches public URL column' },
  { role: 'date', visibility: 'public', confidence: 'high', re: /^(date|slot_?date|appointment_?date|start_?date|admission_?date|event_?date)$/i, reason: 'Matches date/schedule column' },
  { role: 'time', visibility: 'public', confidence: 'high', re: /^(time|slot_?time|start_?time|hours|timing|duration)$/i, reason: 'Matches time/duration column' },
  { role: 'customer_id', visibility: 'private', confidence: 'high', re: /^(customer_?id|user_?id|account_?id|buyer_?id|client_?id)$/i, reason: 'Customer identity key — private, used only for scoped auth' },
  { role: 'active_flag', visibility: 'private', confidence: 'medium', re: /^(active|is_?active|enabled|published|is_?published|archived|status)$/i, reason: 'Visibility/status flag for filtering inactive items' }
];

function normalizeHeaderKey(raw) {
  return String(raw || '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function inspectSampleValues(samples = []) {
  const nonEmpty = samples.filter(v => v !== null && v !== undefined && String(v).trim() !== '').slice(0, 12);
  if (!nonEmpty.length) return { inferredType: 'unknown', hasCurrencySymbol: false, looksNumeric: false, looksBoolean: false };
  const hasCurrencySymbol = nonEmpty.some(v => /[₹$€£]/.test(String(v)));
  const looksNumeric = nonEmpty.every(v => /^[₹$€£\s,-]*\d+(?:\.\d+)?$/.test(String(v).trim()));
  const looksBoolean = nonEmpty.every(v => /^(true|false|yes|no|1|0|active|inactive|available|sold\s*out)$/i.test(String(v).trim()));
  return {
    inferredType: looksBoolean ? 'boolean' : looksNumeric ? 'number' : hasCurrencySymbol ? 'currency' : 'text',
    hasCurrencySymbol,
    looksNumeric,
    looksBoolean
  };
}

function suggestFieldMapping(fieldName, { tableName = '', dataType = '', comment = '', sampleValues = [] } = {}) {
  const norm = normalizeHeaderKey(fieldName);
  const sampleInfo = inspectSampleValues(sampleValues);

  if (isSensitiveFieldName(fieldName) || isSensitiveFieldName(norm)) {
    const role = /(cost|purchase|buy|cogs)/i.test(norm)
      ? 'purchase_cost'
      : /(wholesale|dealer|trade)/i.test(norm)
        ? 'wholesale_price'
        : /(pass|secret|token|key|auth)/i.test(norm)
          ? 'credential'
          : 'private_customer_field';
    return {
      sourceField: String(fieldName),
      tableName: String(tableName || ''),
      semanticRole: role,
      visibility: 'private',
      confidence: 'high',
      confirmed: false,
      reason: 'Sensitive or internal field detected — excluded from public answers by default'
    };
  }

  for (const pat of FIELD_PATTERNS) {
    if (pat.re.test(norm)) {
      let confidence = pat.confidence;
      let reason = pat.reason;
      if (pat.role.includes('price') && (sampleInfo.looksNumeric || sampleInfo.hasCurrencySymbol || /num|int|dec|float|money/i.test(dataType))) {
        confidence = 'high';
        if (sampleInfo.hasCurrencySymbol) reason += ' with currency values';
      }
      if (tableName && pat.role === 'name') {
        reason += ` (in ${tableName})`;
      }
      if (comment) reason += ` · note: ${String(comment).slice(0, 60)}`;

      return {
        sourceField: String(fieldName),
        tableName: String(tableName || ''),
        semanticRole: pat.role,
        visibility: pat.visibility,
        confidence,
        minorScale: pat.minorScale || 1,
        confirmed: confidence === 'high' && pat.visibility === 'public' ? true : false,
        inferredType: dataType || sampleInfo.inferredType,
        reason
      };
    }
  }

  // Comment-based hint fallback
  if (comment) {
    const cLow = String(comment).toLowerCase();
    if (/sell.*price|customer.*price/.test(cLow)) {
      return { sourceField: String(fieldName), tableName, semanticRole: 'selling_price', visibility: 'public', confidence: 'medium', confirmed: false, reason: `Comment hints at selling price: "${comment.slice(0, 50)}"` };
    }
    if (/stock|available qty|inventory/.test(cLow)) {
      return { sourceField: String(fieldName), tableName, semanticRole: 'available_stock', visibility: 'public', confidence: 'medium', confirmed: false, reason: `Comment hints at inventory: "${comment.slice(0, 50)}"` };
    }
  }

  return {
    sourceField: String(fieldName),
    tableName: String(tableName || ''),
    semanticRole: 'unknown',
    visibility: 'private',
    confidence: 'low',
    confirmed: false,
    inferredType: dataType || sampleInfo.inferredType,
    reason: 'Unknown column meaning — left private until owner confirms'
  };
}

function mapTableColumns(columns = [], tableName = '') {
  return columns.map(col => {
    if (typeof col === 'string') return suggestFieldMapping(col, { tableName });
    return suggestFieldMapping(col.name, {
      tableName,
      dataType: col.dataType || '',
      comment: col.comment || '',
      sampleValues: col.samples || []
    });
  });
}

/**
 * Deterministic Natural-Language Rule Parser.
 * Converts plain owner instructions into validated, typed business rule objects
 * (NO SQL or code generation).
 */
function parseNaturalLanguageRule(instruction) {
  const raw = String(instruction || '').trim();
  const s = raw.toLowerCase();

  // 1. "The selling price is stored in final_amount."
  let m = raw.match(/(?:selling\s+price|price|rate)\s+(?:is\s+)?(?:stored\s+in|in|comes\s+from|is)\s+[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?/i);
  if (m) {
    const rule = {
      operator: 'use_field_as',
      field: m[1],
      targetRole: 'selling_price',
      interpretation: `Display "${m[1]}" as the customer-facing selling price.`,
      confirmed: false,
      rawInstruction: raw
    };
    const v = validateBusinessRule(rule);
    return v.ok ? { ok: true, rule } : { ok: false, error: v.error };
  }

  // 2. "Our prices are stored in paise / cents."
  if (/prices?\s+(?:are\s+)?(?:stored\s+)?in\s+paise|amounts?\s+in\s+paise/i.test(s)) {
    return {
      ok: true,
      rule: {
        operator: 'price_unit_scale',
        field: 'price',
        scale: 100,
        currency: 'INR',
        interpretation: 'Divide stored price amounts by 100 (convert paise to ₹ rupees) before showing customers.',
        confirmed: false,
        rawInstruction: raw
      }
    };
  }
  if (/prices?\s+(?:are\s+)?(?:stored\s+)?in\s+cents/i.test(s)) {
    return {
      ok: true,
      rule: {
        operator: 'price_unit_scale',
        field: 'price',
        scale: 100,
        currency: 'USD',
        interpretation: 'Divide stored price amounts by 100 (convert cents to dollars) before showing customers.',
        confirmed: false,
        rawInstruction: raw
      }
    };
  }

  // 3. "Use discounted_price only when the sale is active."
  m = raw.match(/use\s+[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?\s+only\s+when\s+(?:the\s+)?[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?(?:\s+is\s+(?:active|true|on|enabled))?/i);
  if (m) {
    const rule = {
      operator: 'use_field_when_true',
      field: m[1],
      secondaryField: m[2],
      targetRole: 'selling_price',
      interpretation: `Show "${m[1]}" as the active price only when "${m[2]}" is active/true.`,
      confirmed: false,
      rawInstruction: raw
    };
    const v = validateBusinessRule(rule);
    return v.ok ? { ok: true, rule } : { ok: false, error: v.error };
  }

  // 4. "Don't show products that are marked inactive."
  if (/(?:don['’]?t|do\s+not|never|hide|exclude)\s+show\s+(?:products?|items?|dishes?|records?)?\s*(?:that\s+are\s+)?(?:marked\s+|flagged\s+|set\s+to\s+)?inactive/i.test(s)) {
    return {
      ok: true,
      rule: {
        operator: 'exclude_when_equals',
        field: 'status',
        value: 'inactive',
        interpretation: 'Exclude any product or record marked as "inactive" from visitor answers.',
        confirmed: false,
        rawInstruction: raw
      }
    };
  }

  // 5. "We only want to show available products."
  if (/only\s+(?:want\s+to\s+)?show\s+(?:available|in[- ]stock)\s+(?:products?|items?|dishes?)/i.test(s)) {
    return {
      ok: true,
      rule: {
        operator: 'require_field_gt',
        field: 'stock',
        value: 0,
        interpretation: 'Only display items that are currently available / in stock (stock > 0).',
        confirmed: false,
        rawInstruction: raw
      }
    };
  }

  // 6. "Customers should never see our wholesale prices." / "Hide cost_price"
  m = raw.match(/(?:never\s+see|hide|do\s+not\s+show|don'?t\s+show|keep\s+private)\s+(?:our\s+|the\s+)?[`"']?([a-zA-Z_][a-zA-Z0-9_\s]{2,30}?)[`"']?(?:\s+from\s+customers)?[.!]?$/i);
  if (m) {
    const target = m[1].trim().replace(/\s+/g, '_').toLowerCase();
    const rule = {
      operator: 'hide_field',
      field: target,
      interpretation: `Always hide "${target}" from customers and public API responses.`,
      confirmed: false,
      rawInstruction: raw
    };
    const v = validateBusinessRule(rule);
    return v.ok ? { ok: true, rule } : { ok: false, error: v.error };
  }

  // 7. "Use the product_variants table to check sizes."
  m = raw.match(/use\s+(?:the\s+)?[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?\s+table\s+to\s+(?:check|get|find)\s+(sizes?|colou?rs?|stock|inventory|prices?)/i);
  if (m) {
    const rule = {
      operator: 'use_relation_for',
      field: m[1],
      targetRole: m[2].toLowerCase().replace(/s$/, ''),
      interpretation: `Use the approved "${m[1]}" table relationship when checking ${m[2].toLowerCase()}.`,
      confirmed: false,
      rawInstruction: raw
    };
    const v = validateBusinessRule(rule);
    return v.ok ? { ok: true, rule } : { ok: false, error: v.error };
  }

  return {
    ok: false,
    error: 'I could not confidently turn that sentence into a safe rule. Try the dropdown mapping controls or phrasing like "The selling price is stored in final_amount" or "Our prices are stored in paise".'
  };
}

module.exports = {
  normalizeHeaderKey,
  inspectSampleValues,
  suggestFieldMapping,
  mapTableColumns,
  parseNaturalLanguageRule
};
