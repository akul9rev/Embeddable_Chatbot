'use strict';

/**
 * Unified Business Discovery Orchestrator.
 * Powers the 5-step Simple Setup Wizard AND Advanced Setup with real stages:
 *   connecting -> understanding -> finding_entities -> organizing_faqs -> preparing -> ready
 *
 * Includes messy-spreadsheet CSV analyzer (empty rows, duplicate headers,
 * Indian ₹ currency strings, numbers-as-strings, booleans, auto header detection).
 * Macros/formulas are NEVER executed.
 */

const { mapTableColumns, normalizeHeaderKey } = require('./field-mapper');
const { detectBusinessType } = require('./entity-detector');
const { validateFieldMappings } = require('./mapping-validator');
const { compileKnowledgeProfile } = require('./knowledge-compiler');
const { inferSchemaFromRecords } = require('./schema-discovery');

const { splitCsvLines } = require('../connectors/csv-connector');
const { parsePriceValue } = require('../connectors/json-connector');

const MAX_SPREADSHEET_BYTES = 2 * 1024 * 1024;
const MAX_SPREADSHEET_ROWS = 10000;

function parseCsvLine(line) {
  const cols = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i += 1; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

function cleanCellValue(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  // Preserve uppercase 2-letter "NO" (Norway country code / variant) as a string!
  if (trimmed === 'NO') return 'NO';
  if (/^(true|yes|available|in\s*stock)$/i.test(trimmed)) return true;
  if (/^(false|no|unavailable|sold\s*out|out\s*of\s*stock)$/i.test(trimmed)) return false;
  // Indian / US currency strings: "₹3,499", "Rs. 1,200.50", "$99", "USD 99", "99 INR"
  const money = trimmed.match(/^(?:[₹$€£]|(?:rs\.?|inr|usd|eur|gbp)\s+)?(-?\d[\d,]*(?:\.\d+)?)(?:\s*(?:inr|usd|eur|gbp))?$/i);
  if (money && !/^0\d+$/.test(money[1])) {
    const num = Number(money[1].replace(/,/g, ''));
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

function dedupeHeaders(rawHeaders) {
  const seen = new Map();
  return rawHeaders.map((h, i) => {
    const base = String(h || '').trim() || `column_${i + 1}`;
    const count = (seen.get(base.toLowerCase()) || 0) + 1;
    seen.set(base.toLowerCase(), count);
    return count > 1 ? `${base}_${count}` : base;
  });
}

function analyzeSpreadsheetCsv(csvText, { sourceName = 'Uploaded Spreadsheet' } = {}) {
  const text = String(csvText || '');
  if (!text.trim()) throw new Error('Spreadsheet content is empty.');
  if (Buffer.byteLength(text, 'utf8') > MAX_SPREADSHEET_BYTES) {
    throw new Error('Spreadsheet is too large (max 2 MB for direct upload).');
  }

  const stages = [
    { id: 'connecting', label: 'Connecting to your spreadsheet', done: true }
  ];

  const allRows = splitCsvLines(text).filter(cells => cells.some(c => String(c || '').trim()));
  if (allRows.length < 2) {
    throw new Error('Spreadsheet needs a header row and at least one data row.');
  }

  // Auto-detect header row (first row with >= 2 non-empty text cells)
  let headerIdx = 0;
  for (let i = 0; i < Math.min(5, allRows.length); i += 1) {
    const cells = allRows[i].filter(Boolean);
    if (cells.length >= 2 && cells.some(c => /[a-zA-Z]/.test(c))) {
      headerIdx = i;
      break;
    }
  }

  const headers = dedupeHeaders(allRows[headerIdx]);
  const dataLines = allRows.slice(headerIdx + 1);
  if (dataLines.length > MAX_SPREADSHEET_ROWS) {
    throw new Error(`Spreadsheet has ${dataLines.length.toLocaleString()} rows, exceeding the maximum supported limit of ${MAX_SPREADSHEET_ROWS.toLocaleString()} rows per upload. Split the file or connect a read-only database.`);
  }

  const records = [];
  let skippedRowCount = 0;
  for (let i = 0; i < dataLines.length; i += 1) {
    const vals = dataLines[i];
    if (vals.every(v => !String(v).trim())) {
      skippedRowCount += 1;
      continue;
    }
    const rec = {};
    for (let j = 0; j < headers.length; j += 1) {
      rec[headers[j]] = cleanCellValue(vals[j]);
    }
    records.push(rec);
  }

  stages.push({ id: 'understanding', label: 'Understanding columns & values', done: true });

  const schema = inferSchemaFromRecords(records, normalizeHeaderKey(sourceName) || 'items');
  const mappings = schema.mappings;
  const validation = validateFieldMappings(mappings);

  stages.push({ id: 'finding_entities', label: `Found ${records.length} item(s) across ${headers.length} column(s)`, done: true });

  const detection = detectBusinessType({
    entities: [{ name: sourceName, fields: headers }],
    textSample: records.slice(0, 5).map(r => Object.values(r).join(' ')).join(' ')
  });

  // Normalize records preserving DISTINCT price fields (never letting originalPrice overwrite sellingPrice!)
  const hasCurrencyRupee = text.includes('₹') || /\binr\b/i.test(text);
  const currency = hasCurrencyRupee ? 'INR' : (text.includes('$') || /\busd\b/i.test(text) ? 'USD' : (text.includes('€') || /\beur\b/i.test(text) ? 'EUR' : (text.includes('£') || /\bgbp\b/i.test(text) ? 'GBP' : 'INR')));
  const { normalizedRows: sampleNorm, fieldLookup } = normalizeSpreadsheetRecords(records.slice(0, 5), mappings, currency);

  stages.push({ id: 'preparing', label: 'Preparing your preview', done: true });
  stages.push({ id: 'ready', label: 'Ready for your review', done: true });

  return {
    ok: true,
    sourceName,
    rowCount: records.length,
    detectedRowCount: dataLines.length,
    importedRowCount: records.length,
    skippedRowCount,
    truncated: false,
    headerRowIndex: headerIdx,
    headers,
    currency,
    detectedBusinessType: detection,
    mappings,
    fieldLookup,
    validation,
    previewRows: records.slice(0, 5),
    normalizedRecordsSample: sampleNorm,
    allRecords: records,
    stages
  };
}

/**
 * Resolves the customer-facing effective price from distinct price fields.
 * Precedence:
 *   1. discountedPrice (ONLY when explicitly marked active: saleActive/discountActive === true or status === 'on_sale')
 *   2. sellingPrice
 *   3. taxInclusivePrice
 *   4. taxExclusivePrice (only if no tax-inclusive/selling price exists)
 *   5. originalPrice (ONLY if NO selling/discounted/tax price exists!)
 * Never lets originalPrice/MRP or an unconfirmed/expired discountedPrice overwrite sellingPrice!
 */
function resolveEffectivePrice(row = {}) {
  const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const disc = num(row.discountedPrice);
  const sell = num(row.sellingPrice);
  const taxIncl = num(row.taxInclusivePrice);
  const taxExcl = num(row.taxExclusivePrice);
  const orig = num(row.originalPrice);

  const saleActive = row.saleActive === true || row.discountActive === true || String(row.saleStatus || '').toLowerCase() === 'on_sale';
  if (disc !== null && saleActive) return disc;
  if (sell !== null) return sell;
  if (taxIncl !== null) return taxIncl;
  if (taxExcl !== null) return taxExcl;
  if (orig !== null) return orig;
  return null;
}

const ROLE_TO_CANONICAL = {
  selling_price: 'sellingPrice',
  original_price: 'originalPrice',
  discounted_price: 'discountedPrice',
  tax_inclusive_price: 'taxInclusivePrice',
  tax_exclusive_price: 'taxExclusivePrice',
  price_in_minor_units: 'sellingPrice',
  available_stock: 'stock',
  availability: 'available',
  name: 'name',
  sku: 'sku',
  category: 'category',
  brand: 'brand',
  color: 'color',
  size: 'size',
  description: 'description',
  dietary: 'dietary',
  rating: 'rating',
  image: 'image',
  url: 'url',
  date: 'date',
  time: 'time',
  currency: 'currency'
};

const PRICE_CANONICAL_FIELDS = new Set(['sellingPrice', 'originalPrice', 'discountedPrice', 'taxInclusivePrice', 'taxExclusivePrice']);

function sanitizeNumericField(value, { allowZero = true, allowNegative = false } = {}) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') {
    const t = value.trim();
    if (!t || /^(?:=|\+|-?infinity$|nan$)/i.test(t)) return null;
    if (!/^-?\d+(?:\.\d+)?$/.test(t)) return null;
    const n = Number(t);
    if (!Number.isFinite(n)) return null;
    if (!allowNegative && n < 0) return null;
    if (!allowZero && n === 0) return null;
    return n;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (!allowNegative && value < 0) return null;
    if (!allowZero && value === 0) return null;
    return value;
  }
  return null;
}

function normalizeSpreadsheetRecords(records = [], mappings = [], defaultCurrency = 'INR') {
  const fieldLookup = {};
  const allowedFields = new Set(['currency']);

  for (const m of mappings) {
    if (!m || m.visibility !== 'public' || m.confirmed === false || !m.semanticRole || m.semanticRole === 'unknown') continue;
    const canonical = ROLE_TO_CANONICAL[m.semanticRole];
    if (!canonical) continue;
    // Never overwrite sellingPrice with a lower-precedence or duplicate mapping
    if (!fieldLookup[canonical]) {
      fieldLookup[canonical] = { col: m.sourceField, scale: Number(m.minorScale) || 1 };
      allowedFields.add(canonical);
    }
  }

  const hasAnyPrice = Boolean(fieldLookup.sellingPrice || fieldLookup.discountedPrice || fieldLookup.taxInclusivePrice || fieldLookup.taxExclusivePrice || fieldLookup.originalPrice);
  if (hasAnyPrice) allowedFields.add('price');

  const normalizedRows = records.map(r => {
    const out = { currency: defaultCurrency };
    for (const [canonical, info] of Object.entries(fieldLookup)) {
      let v = r[info.col];
      if (PRICE_CANONICAL_FIELDS.has(canonical)) {
        const cleanPrice = sanitizeNumericField(v, { allowZero: true, allowNegative: false });
        v = cleanPrice !== null && info.scale > 1 ? cleanPrice / info.scale : cleanPrice;
      } else if (canonical === 'stock') {
        v = sanitizeNumericField(v, { allowZero: true, allowNegative: false });
      }
      out[canonical] = v;
    }
    const eff = resolveEffectivePrice(out);
    out.price = eff;
    return out;
  });

  return { normalizedRows, fieldLookup, allowedFields: [...allowedFields] };
}

/**
 * Applies validated owner business rules atomically using paired `{ raw, norm }`
 * entries so filtering NEVER shifts indices between original and normalized rows!
 *
 * Guarantees:
 * - Deduplicates equivalent rules (idempotent unit conversions: paise entered twice divides ONCE!).
 * - Evaluates internal filter fields (`status`, `stock`, `final_amount`) against `raw`
 *   even when those columns aren't publicly exposed to visitors.
 * - Reports unexecutable rules in `warnings` instead of silently claiming success.
 */
function findRawFieldValue(rawRow, targetName) {
  if (!rawRow || typeof rawRow !== 'object' || !targetName) return { found: false, value: undefined };
  if (Object.prototype.hasOwnProperty.call(rawRow, targetName)) return { found: true, value: rawRow[targetName] };
  const tLow = String(targetName).toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const [k, v] of Object.entries(rawRow)) {
    if (String(k).toLowerCase().replace(/[^a-z0-9]/g, '') === tLow) {
      return { found: true, value: v };
    }
  }
  return { found: false, value: undefined };
}

function applyBusinessRulesToRecords(rawRecords = [], normalizedRows = [], allowedFields = [], rules = []) {
  const paired = rawRecords.map((raw, i) => ({ raw, norm: { ...(normalizedRows[i] || {}) } }));
  const nextAllowed = new Set(allowedFields);
  const warnings = [];
  const appliedRules = [];
  const seenKeys = new Set();

  // Deduplicate rules + enforce single idempotent unit conversion per currency scale
  const uniqueRules = [];
  let appliedPriceScale = false;
  for (const r of (Array.isArray(rules) ? rules : [])) {
    if (!r || typeof r !== 'object' || !r.operator) continue;
    const key = r.operator === 'price_unit_scale'
      ? `price_unit_scale:${Number(r.scale) || 100}`
      : `${r.operator}:${String(r.field || '').toLowerCase()}:${String(r.targetRole || '').toLowerCase()}:${String(r.value ?? '').toLowerCase()}`;
    if (seenKeys.has(key)) continue;
    if (r.operator === 'price_unit_scale' && appliedPriceScale) continue;
    seenKeys.add(key);
    if (r.operator === 'price_unit_scale') appliedPriceScale = true;
    uniqueRules.push(r);
  }

  // Apply field-mapping / override rules BEFORE row filtering & scaling!
  const ordered = [
    ...uniqueRules.filter(r => r.operator === 'use_field_as' || r.operator === 'use_field_when_true'),
    ...uniqueRules.filter(r => r.operator === 'price_unit_scale'),
    ...uniqueRules.filter(r => r.operator === 'exclude_when_equals' || r.operator === 'require_field_gt'),
    ...uniqueRules.filter(r => r.operator === 'hide_field')
  ];

  let activePairs = paired;
  const sampleRaw = rawRecords[0] || {};

  for (const rule of ordered) {
    if (rule.operator === 'use_field_as' && rule.field) {
      const check = findRawFieldValue(sampleRaw, rule.field);
      if (!check.found) {
        warnings.push(`Rule skipped: column "${rule.field}" was not found in the spreadsheet.`);
        continue;
      }
      const role = rule.targetRole || 'selling_price';
      const canonical = ROLE_TO_CANONICAL[role] || (role === 'selling_price' ? 'sellingPrice' : null);
      if (!canonical) {
        warnings.push(`Rule skipped: unsupported target role "${role}".`);
        continue;
      }
      for (const entry of activePairs) {
        const hit = findRawFieldValue(entry.raw, rule.field);
        if (!hit.found) continue;
        if (canonical === 'sellingPrice' || canonical === 'originalPrice' || canonical === 'discountedPrice' || canonical === 'taxInclusivePrice' || canonical === 'taxExclusivePrice') {
          const parsed = parsePriceValue(hit.value);
          if (parsed !== null) {
            entry.norm[canonical] = parsed;
            if (canonical === 'sellingPrice') entry.norm.price = parsed;
          }
        } else if (canonical === 'stock') {
          const num = Number(hit.value);
          if (Number.isFinite(num)) entry.norm.stock = num;
        } else {
          entry.norm[canonical] = hit.value;
        }
      }
      nextAllowed.add(canonical);
      if (canonical === 'sellingPrice') nextAllowed.add('price');
      appliedRules.push(rule);
    } else if (rule.operator === 'use_field_when_true' && rule.field && rule.secondaryField) {
      const checkPrimary = findRawFieldValue(sampleRaw, rule.field);
      const checkFlag = findRawFieldValue(sampleRaw, rule.secondaryField);
      if (!checkPrimary.found || !checkFlag.found) {
        warnings.push(`Rule skipped: column "${rule.field}" or condition "${rule.secondaryField}" was not found in the spreadsheet.`);
        continue;
      }
      for (const entry of activePairs) {
        const flagHit = findRawFieldValue(entry.raw, rule.secondaryField);
        const flagVal = flagHit.value;
        const isActive = flagVal === true || /^(true|yes|1|active|on|enabled|on_sale)$/i.test(String(flagVal ?? '').trim());
        const valHit = findRawFieldValue(entry.raw, rule.field);
        const parsed = parsePriceValue(valHit.value);
        if (isActive && parsed !== null) {
          entry.norm.discountedPrice = parsed;
          entry.norm.saleActive = true;
          entry.norm.price = parsed;
        } else {
          entry.norm.saleActive = false;
          entry.norm.price = resolveEffectivePrice(entry.norm);
        }
      }
      nextAllowed.add('price');
      nextAllowed.add('discountedPrice');
      appliedRules.push(rule);
    } else if (rule.operator === 'price_unit_scale' && Number(rule.scale) > 1) {
      const scale = Number(rule.scale);
      for (const entry of activePairs) {
        for (const pk of ['price', 'sellingPrice', 'originalPrice', 'discountedPrice', 'taxInclusivePrice', 'taxExclusivePrice']) {
          if (typeof entry.norm[pk] === 'number' && Number.isFinite(entry.norm[pk])) {
            entry.norm[pk] = Number((entry.norm[pk] / scale).toFixed(2));
          }
        }
        if (rule.currency) entry.norm.currency = rule.currency;
      }
      appliedRules.push(rule);
    } else if (rule.operator === 'exclude_when_equals' && rule.field) {
      const targetVal = String(rule.value ?? '').toLowerCase();
      const check = findRawFieldValue(sampleRaw, rule.field);
      if (!check.found && !(rule.field in (activePairs[0]?.norm || {}))) {
        warnings.push(`Rule skipped: field "${rule.field}" was not found in the spreadsheet.`);
        continue;
      }
      activePairs = activePairs.filter(entry => {
        const rawHit = findRawFieldValue(entry.raw, rule.field);
        const val = rawHit.found ? rawHit.value : entry.norm[rule.field];
        return String(val ?? '').trim().toLowerCase() !== targetVal;
      });
      appliedRules.push(rule);
    } else if (rule.operator === 'require_field_gt' && rule.field) {
      const minVal = Number(rule.value ?? 0);
      activePairs = activePairs.filter(entry => {
        const rawHit = findRawFieldValue(entry.raw, rule.field);
        const normVal = entry.norm[rule.field];
        const candidate = normVal !== undefined ? normVal : (rawHit.found ? rawHit.value : undefined);
        const resolved = candidate !== undefined
          ? candidate
          : (rule.field === 'stock' ? (findRawFieldValue(entry.raw, 'qty').value ?? findRawFieldValue(entry.raw, 'available_quantity').value ?? findRawFieldValue(entry.raw, 'available').value) : undefined);
        if (typeof resolved === 'boolean') return resolved ? 1 > minVal : 0 > minVal;
        if (typeof resolved === 'string') {
          const low = resolved.trim().toLowerCase();
          if (/^(available|in\s*stock|yes|true)$/.test(low)) return 1 > minVal;
          if (/^(unavailable|out\s*of\s*stock|sold\s*out|no|false)$/.test(low)) return 0 > minVal;
        }
        return Number(resolved ?? 0) > minVal;
      });
      appliedRules.push(rule);
    } else if (rule.operator === 'hide_field' && rule.field) {
      const fNorm = String(rule.field).toLowerCase().replace(/[^a-z0-9]/g, '');
      for (const f of [...nextAllowed]) {
        if (f.toLowerCase().replace(/[^a-z0-9]/g, '') === fNorm) nextAllowed.delete(f);
      }
      for (const entry of activePairs) {
        for (const k of Object.keys(entry.norm)) {
          if (k.toLowerCase().replace(/[^a-z0-9]/g, '') === fNorm) delete entry.norm[k];
        }
      }
      appliedRules.push(rule);
    }
  }

  return {
    rows: activePairs.map(p => p.norm),
    allowedFields: [...nextAllowed],
    appliedRules,
    warnings
  };
}

/**
 * Generates a human-readable discovery summary from config + connectors + optional discovery info.
 */
function buildHumanDiscoverySummary({ config = {}, connectors = [], profile = null, rowCounts = {} }) {
  const detection = profile?.businessType
    ? { primary: profile.businessType, label: profile.businessTypeLabel || profile.businessType }
    : detectBusinessType({ config });
  const bullets = [];
  const totalProducts = rowCounts.products ?? config.knowledgeBase?.products?.length ?? 0;
  if (totalProducts > 0) bullets.push(`${totalProducts} product(s) or item(s)`);
  if (rowCounts.categories > 0) bullets.push(`${rowCounts.categories} categories`);
  if (connectors.some(c => c.capability === 'menu')) bullets.push('Live menu items & dietary tags');
  if (connectors.some(c => c.capability === 'products') || config.knowledgeBase?.pricing) bullets.push('Pricing information');
  if (connectors.some(c => c.capability === 'products' || c.capability === 'menu')) bullets.push('Stock & availability');
  if (connectors.some(c => c.capability === 'appointments')) bullets.push('Appointment slots');
  if (connectors.some(c => c.capability === 'docs')) bullets.push('Documentation guides');
  if (config.knowledgeBase?.shippingPolicy) bullets.push('Shipping information');
  if (config.knowledgeBase?.returnPolicy || config.knowledgeBase?.refundPolicy) bullets.push('Return / refund policy');
  if (config.knowledgeBase?.hours) bullets.push('Opening hours');
  if (config.contactEmail || config.contactPhone) bullets.push('Customer support details');
  if (config.knowledgeBase?.faqs?.length) bullets.push(`${config.knowledgeBase.faqs.length} approved FAQ(s)`);

  const compiled = compileKnowledgeProfile({ config, connectors, profile: { ...profile, businessType: detection.primary } });

  return {
    headline: `We understood your ${detection.label.toLowerCase()}.`,
    businessType: detection.primary,
    bullets,
    checklist: compiled.checklist,
    suggestedQuestions: compiled.suggestedQuestions
  };
}

module.exports = {
  analyzeSpreadsheetCsv,
  normalizeSpreadsheetRecords,
  applyBusinessRulesToRecords,
  resolveEffectivePrice,
  buildHumanDiscoverySummary,
  cleanCellValue,
  dedupeHeaders,
  MAX_SPREADSHEET_BYTES,
  MAX_SPREADSHEET_ROWS
};
