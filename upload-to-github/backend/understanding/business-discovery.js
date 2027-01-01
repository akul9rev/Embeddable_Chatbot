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

const MAX_SPREADSHEET_BYTES = 512 * 1024;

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
  if (/^(true|yes|available|in\s*stock)$/i.test(trimmed)) return true;
  if (/^(false|no|unavailable|sold\s*out|out\s*of\s*stock)$/i.test(trimmed)) return false;
  // Indian / US currency strings: "₹3,499", "Rs. 1,200.50", "$99"
  const money = trimmed.match(/^[₹$€£]?\s*(?:rs\.?\s*)?(-?\d[\d,]*(?:\.\d+)?)$/i);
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
    throw new Error('Spreadsheet is too large (max 512 KB for direct upload).');
  }

  const stages = [
    { id: 'connecting', label: 'Connecting to your spreadsheet', done: true }
  ];

  const allLines = text.split(/\r?\n/).filter(l => l.trim() && !/^[,\s"]+$/.test(l));
  if (allLines.length < 2) {
    throw new Error('Spreadsheet needs a header row and at least one data row.');
  }

  // Auto-detect header row (first row with >= 2 non-empty text cells)
  let headerIdx = 0;
  for (let i = 0; i < Math.min(5, allLines.length); i += 1) {
    const cells = parseCsvLine(allLines[i]).filter(Boolean);
    if (cells.length >= 2 && cells.some(c => /[a-zA-Z]/.test(c))) {
      headerIdx = i;
      break;
    }
  }

  const headers = dedupeHeaders(parseCsvLine(allLines[headerIdx]));
  const records = [];
  for (let i = headerIdx + 1; i < allLines.length && records.length < 1000; i += 1) {
    const vals = parseCsvLine(allLines[i]);
    if (vals.every(v => !String(v).trim())) continue;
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
      if ((canonical === 'sellingPrice' || canonical === 'originalPrice' || canonical === 'discountedPrice' || canonical === 'taxInclusivePrice' || canonical === 'taxExclusivePrice') && typeof v === 'number' && info.scale > 1) {
        v = v / info.scale;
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
  resolveEffectivePrice,
  buildHumanDiscoverySummary,
  cleanCellValue,
  dedupeHeaders,
  MAX_SPREADSHEET_BYTES
};
