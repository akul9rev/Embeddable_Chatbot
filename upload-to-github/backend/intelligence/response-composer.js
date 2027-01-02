'use strict';

/**
 * Natural Response Composer — turns verified structured records & knowledge
 * excerpts into clear, friendly, human-sounding answers WITHOUT exposing
 * internal connector names, filenames, or environment variables.
 *
 * Also builds structured `cards` for rich widget rendering (never fabricated!).
 */

const { extractProductTypeTokens, getRecordCurrency, getDistinctCurrencies, parsePriceValue } = require('../connectors/json-connector');
const { parseMoney } = require('./money');

function formatQuantity(value, singular = 'unit', plural = `${singular}s`) {
  const num = Number(value);
  if (!Number.isFinite(num)) return String(value ?? '');
  const abs = Math.abs(num);
  return `${num} ${abs === 1 ? singular : plural}`;
}

function formatMoney(value, currency = undefined) {
  if (value === null || value === undefined || value === '') return '';
  const explicitCur = currency !== undefined && currency !== null && String(currency).trim() !== ''
    ? String(currency).trim().toUpperCase()
    : null;
  const num = typeof value === 'number'
    ? (Number.isFinite(value) && value >= 0 ? value : null)
    : parsePriceValue(value);
  if (num === null) return '';
  const m = parseMoney(value, { explicitCurrency: explicitCur, defaultCurrency: 'INR' });
  const code = explicitCur || (m.currency && m.currencyExplicit ? m.currency : 'INR');
  const symMap = { USD: '$', EUR: '€', GBP: '£', INR: '₹', AUD: 'A$', CAD: 'C$', AED: 'AED ' };
  const sym = symMap[code] || `${code} `;
  const locale = code === 'INR' ? 'en-IN' : (code === 'GBP' || code === 'EUR' ? 'en-GB' : 'en-US');
  const rounded = Math.round((num + Number.EPSILON) * 100) / 100;
  return `${sym}${rounded.toLocaleString(locale, { maximumFractionDigits: 2 })}`;
}

function getStockNumber(r) {
  if (!r || typeof r !== 'object') return null;
  if (typeof r.stock === 'number' && Number.isFinite(r.stock)) return r.stock;
  if (typeof r.stock === 'string' && /^-?\d+(?:\.\d+)?$/.test(r.stock.trim())) return Number(r.stock.trim());
  return null;
}

function isRecordUnavailable(r) {
  const num = getStockNumber(r);
  if (num !== null) return num <= 0;
  return r?.available === false || r?.inStock === false;
}

function isHinglishOrHindi(lang) {
  return lang === 'hi' || lang === 'hinglish';
}

function buildProductCards(records = []) {
  return records
    .filter(r => r && (r.name || r.dish) && !r.excerpt && !r.orderId)
    .slice(0, 5)
    .map(r => {
      const stockNum = getStockNumber(r);
      const stockText = stockNum !== null
        ? (stockNum > 0 ? `In stock (${stockNum} left)` : 'Out of stock')
        : (r.available === true || r.inStock === true ? 'Available' : (isRecordUnavailable(r) ? 'Unavailable' : ''));
      const card = {
        title: String(r.name || r.dish),
        price: formatMoney(r.price, r.currency),
        availability: stockText,
        available: stockNum !== null ? stockNum > 0 : !isRecordUnavailable(r),
        description: r.description ? String(r.description).slice(0, 140) : '',
        category: r.category ? String(r.category) : '',
        dietary: r.dietary ? String(r.dietary) : ''
      };
      if (Array.isArray(r.sizes) && r.sizes.length) card.sizes = r.sizes;
      if (Array.isArray(r.colors) && r.colors.length) card.colors = r.colors;
      if (r.url && /^https?:\/\//i.test(r.url)) card.url = r.url;
      if (r.image && /^https?:\/\//i.test(r.image)) card.image = r.image;
      return card;
    });
}

function describeSingleProductNatural(r, lang = 'en') {
  const name = r.name || r.dish || 'Item';
  const price = formatMoney(r.price, r.currency);
  const parts = [];

  const stockNum = getStockNumber(r);
  if (isHinglishOrHindi(lang)) {
    const stockTxt = stockNum !== null
      ? (stockNum > 0 ? `abhi stock mein hai (${stockNum} left)` : 'abhi out of stock hai')
      : (isRecordUnavailable(r) ? 'abhi available nahi hai' : 'available hai');
    parts.push(`**${name}**${price ? ` ki price **${price}** hai aur yeh` : ''} ${stockTxt}.`);
    if (r.description) parts.push(r.description);
    if (Array.isArray(r.sizes) && r.sizes.length) parts.push(`Available sizes: ${r.sizes.join(', ')}.`);
    if (Array.isArray(r.colors) && r.colors.length) parts.push(`Listed colours: ${r.colors.join(', ')}.`);
    return parts.join(' ');
  }

  let stockClause = '';
  if (stockNum !== null) {
    stockClause = stockNum > 0 ? ` and currently in stock (${stockNum} left)` : ' and currently **out of stock**';
  } else if (r.available === true || r.inStock === true) {
    stockClause = ' and currently available';
  } else if (isRecordUnavailable(r)) {
    stockClause = ' and currently **unavailable**';
  }

  if (price) {
    parts.push(`Our **${name}** is **${price}**${stockClause}.`);
  } else if (stockClause) {
    const cleanStock = stockClause.replace(/^\s*and\s+/, '');
    parts.push(`The **${name}** is ${cleanStock}, but its price hasn't been provided yet. Would you like to contact the store?`);
  } else {
    parts.push(`The **${name}** is listed in our catalog, though its price hasn't been provided yet.`);
  }

  if (r.description) parts.push(String(r.description).replace(/\.+$/, '') + '.');
  const follow = [];
  if (Array.isArray(r.sizes) && r.sizes.length && r.sizes[0] !== 'One Size') follow.push(`available sizes (${r.sizes.join(', ')})`);
  if (Array.isArray(r.colors) && r.colors.length) follow.push(`listed colours (${r.colors.join(', ')})`);
  if (follow.length) {
    parts.push(`Let me know if you'd like details on ${follow.join(' or ')}.`);
  }
  return parts.join(' ');
}

function describeRecordLine(r) {
  if (r.excerpt) {
    return `**${r.heading || 'Guide'}**\n${r.excerpt}`;
  }
  const name = r.name || r.dish || r.service || r.orderId || r.id || 'Item';
  const meta = [];
  const price = formatMoney(r.price, r.currency);
  if (price) meta.push(price);
  if (r.dietary) meta.push(r.dietary);
  if (r.status) meta.push(`Status: **${r.status}**`);
  const stockNum = getStockNumber(r);
  if (stockNum !== null) meta.push(stockNum > 0 ? `${stockNum} in stock` : '**Out of stock**');
  else if (isRecordUnavailable(r)) meta.push('Unavailable');
  if (r.date && r.time) meta.push(`${r.date} at ${r.time}`);
  if (r.dentist) meta.push(r.dentist);
  if (r.eta) meta.push(`ETA: ${r.eta}`);
  if (r.description) meta.push(r.description);
  return `- **${name}**${meta.length ? ` — ${meta.join(' · ')}` : ''}`;
}

function composeEmptyReply(plan, intentLabel = 'items') {
  const subjectParts = [];
  if (plan.dietary) subjectParts.push(plan.dietary);
  if (plan.category) subjectParts.push(plan.category);
  else if (plan.query) {
    const toks = extractProductTypeTokens(plan.query);
    if (toks.length) subjectParts.push(toks.join(' '));
  }
  const subject = subjectParts.length ? subjectParts.join(' ') : intentLabel;
  const constraints = [];
  if (plan.color) constraints.push(`in ${plan.color}`);
  if (plan.size) constraints.push(`in size ${plan.size}`);
  const cur = plan.currency || 'INR';
  if (plan.filterExpr?.operator === 'OR' && Array.isArray(plan.filterExpr.conditions)) {
    const condTxt = plan.filterExpr.conditions.map(c => `${c.operator} ${formatMoney(c.value, c.currency || cur)}`).join(' or ');
    constraints.push(`with price ${condTxt}`);
  } else if (plan.minPrice != null && plan.maxPrice != null) constraints.push(`between ${formatMoney(plan.minPrice, cur)} and ${formatMoney(plan.maxPrice, cur)}`);
  else if (plan.maxPrice != null) constraints.push(`${plan.maxPriceInclusive === false ? 'under' : 'at or below'} ${formatMoney(plan.maxPrice, cur)}`);
  else if (plan.minPrice != null) constraints.push(`${plan.minPriceInclusive === false ? 'above' : 'at or above'} ${formatMoney(plan.minPrice, cur)}`);
  if (plan.minStock != null && plan.maxStock != null) {
    constraints.push(plan.minStock === plan.maxStock ? `with stock equal to ${plan.minStock}` : `with stock between ${plan.minStock} and ${plan.maxStock}`);
  } else if (plan.minStock != null) {
    constraints.push(`with ${plan.minStockInclusive === false ? 'more than' : 'at least'} ${formatQuantity(plan.minStock, 'unit')} in stock`);
  } else if (plan.maxStock != null) {
    constraints.push(`with ${plan.maxStockInclusive === false ? 'fewer than' : 'at most'} ${formatQuantity(plan.maxStock, 'unit')} in stock`);
  }
  if (plan.availabilityStatus === 'out_of_stock') constraints.push('currently out of stock');
  else if (plan.availabilityStatus === 'preorder') constraints.push('on preorder');
  else if (plan.inStockOnly || plan.availabilityStatus === 'in_stock') constraints.push('currently in stock');
  const suffix = constraints.length ? ` ${constraints.join(' ')}` : '';
  const convNote = plan.currencyExplicit ? ` (Note: prices in other currencies are not converted automatically.)` : '';

  if (isHinglishOrHindi(plan.language)) {
    return `Abhi koi **${subject}**${suffix} nahi mila. Kya aap budget ya category badal kar dekhna chahenge?`;
  }
  return `I couldn't find any **${subject}**${suffix}.${convNote} Would you like to adjust your budget or explore other available options?`;
}

function pluralizeLabel(rawLabel, count) {
  const s = String(rawLabel || 'item').trim();
  if (count === 1) {
    return s
      .replace(/\bdishes$/i, m => m.slice(0, -2))
      .replace(/\b(items|products|lamps|chairs|jackets|coats|tees|shirts|trousers|bags|shoes|options|slots|books|desks|laptops|tablets|courses)$/i, m => m.slice(0, -1));
  }
  return s;
}

function composeCountReply(totalCount, plan, options = {}) {
  const statusLbl = plan.availabilityStatus === 'out_of_stock'
    ? 'out-of-stock'
    : (plan.availabilityStatus === 'preorder' ? 'preorder' : (plan.inStockOnly || plan.availabilityStatus === 'in_stock' ? 'in-stock' : ''));
  const nounFallback = plan.category || (plan.query ? extractProductTypeTokens(plan.query).join(' ') : '') || 'items';
  const baseLabel = [statusLbl, plan.dietary || '', nounFallback].filter(Boolean).join(' ');
  const label = pluralizeLabel(baseLabel, totalCount);
  const countIsExact = options.countIsExact !== false;

  if (isHinglishOrHindi(plan.language)) {
    if (!countIsExact) {
      return `Kam se kam **${totalCount}** ${label} mile hain (multiple connected sources ke beech exact unique count abhi confirm nahi ho saka).`;
    }
    return `Abhi **${totalCount}** ${label} ${totalCount === 1 ? 'hai' : 'hain'}.`;
  }
  if (totalCount === 0 && countIsExact) return composeEmptyReply(plan, baseLabel);
  if (!countIsExact) {
    return `I found at least **${totalCount}** ${label} matching your request (exact unique count across multiple overlapping or partially paginated sources couldn't be confirmed).`;
  }
  return `We currently have **${totalCount}** ${label} matching your request.`;
}

function composeAttributeCheckReply(record, plan) {
  const name = record.name || record.dish || 'that item';
  if (plan.color) {
    const listed = Array.isArray(record.colors) ? record.colors.map(c => String(c).toLowerCase()) : [];
    const descLow = String(record.description || '').toLowerCase();
    if (listed.length > 0) {
      if (listed.includes(plan.color)) {
        return `Yes, **${name}** is listed in **${plan.color}** (listed colours: ${listed.join(', ')}).`;
      }
      return `The listed colours for **${name}** are ${listed.join(', ')}. **${plan.color.charAt(0).toUpperCase() + plan.color.slice(1)}** isn't listed.`;
    }
    if (descLow.includes(plan.color)) {
      return `Yes, **${name}** mentions **${plan.color}** in its description: "${record.description}"`;
    }
    return `I don't have confirmed colour options listed for **${name}**, so I can't confirm whether **${plan.color}** is available.`;
  }
  if (plan.size) {
    const sizes = Array.isArray(record.sizes) ? record.sizes.map(s => String(s).toUpperCase()) : [];
    if (sizes.length > 0) {
      if (sizes.includes(plan.size.toUpperCase()) || sizes.includes('ONE SIZE')) {
        return `Yes, **${name}** is listed in size **${plan.size}** (sizes: ${sizes.join(', ')}).`;
      }
      return `**${name}** is currently listed in sizes ${sizes.join(', ')}. Size **${plan.size}** isn't listed.`;
    }
    return `I don't have size availability listed for **${name}** yet.`;
  }
  return describeSingleProductNatural(record, plan.language);
}

function composeComparisonReply(records = []) {
  if (records.length < 2) {
    return 'Please share at least two product names so I can compare them side by side.';
  }
  const rows = records.slice(0, 4).map(r => {
    const stockNum = getStockNumber(r);
    const stock = stockNum !== null
      ? (stockNum > 0 ? `${stockNum} in stock` : 'Out of stock')
      : (isRecordUnavailable(r) ? 'Unavailable' : 'Available');
    return `| **${r.name || r.dish}** | ${formatMoney(r.price, r.currency) || '—'} | ${r.category || '—'} | ${stock} |`;
  });
  return `Here is a quick side-by-side comparison:\n\n| Item | Price | Category | Availability |\n| :--- | :--- | :--- | :--- |\n${rows.join('\n')}`;
}

function composeClarificationReply(candidates = [], lang = 'en') {
  const names = candidates.slice(0, 4).map(c => `**${(c.rec || c).name || (c.rec || c).dish}**`);
  if (isHinglishOrHindi(lang)) {
    return `Aap inmein se kis item ke baare mein pooch rahe hain: ${names.join(', ')}?`;
  }
  return `Which item do you mean? We were just looking at ${names.join(', ')}.`;
}

function composeRecordsReply(records = [], plan, options = {}) {
  const lang = plan.language || 'en';
  const cards = options.includeCards === false ? [] : buildProductCards(records);

  if (!records.length) {
    if (plan.capability === 'orders') {
      const text = isHinglishOrHindi(lang)
        ? 'Is account mein order nahi mila. Order number aur sign-in account check karein.'
        : "I couldn't find a matching order on this account. Please check the order number and make sure you're signed in to the right account.";
      return { text, cards: [] };
    }
    return { text: composeEmptyReply(plan, options.intentLabel || 'items'), cards: [] };
  }

  // Orders formatting
  if (plan.capability === 'orders') {
    const lines = records.slice(0, 5).map(row => describeRecordLine(row.orderId ? { ...row, name: row.orderId } : row));
    return {
      text: isHinglishOrHindi(lang) ? `Aapke order ki details:\n\n${lines.join('\n')}` : `Here are your order details:\n\n${lines.join('\n')}`,
      cards: []
    };
  }

  // Documentation excerpts
  if (records[0].excerpt) {
    const blocks = records.slice(0, 2).map(describeRecordLine);
    return { text: blocks.join('\n\n'), cards: [] };
  }

  // Appointment slots
  if (plan.capability === 'appointments') {
    const lines = records.slice(0, 6).map(describeRecordLine);
    return {
      text: isHinglishOrHindi(lang)
        ? `Yeh appointment slots available hain:\n\n${lines.join('\n')}`
        : `Here are the available appointment slots:\n\n${lines.join('\n')}`,
      cards: []
    };
  }

  // Superlative answer ("cheapest", "most expensive", "highest rated")
  if (plan.superlative && records.length >= 1) {
    // Guard: NEVER compare raw numeric amounts across mixed currencies without an exchange rate!
    if (plan.superlative === 'cheapest' || plan.superlative === 'most expensive') {
      const currencies = getDistinctCurrencies(records, 'INR');
      if (currencies.length > 1) {
        const lines = currencies.map(cur => {
          const subset = records
            .filter(r => getRecordCurrency(r, 'INR') === cur && parsePriceValue(r.price) !== null)
            .sort((a, b) => plan.superlative === 'cheapest'
              ? parsePriceValue(a.price) - parsePriceValue(b.price)
              : parsePriceValue(b.price) - parsePriceValue(a.price));
          const best = subset[0];
          return best ? `- **${cur}:** **${best.name || best.dish}** at **${formatMoney(best.price, cur)}**` : null;
        }).filter(Boolean);
        return {
          text: `These items use different currencies (${currencies.join(', ')}), and automatic currency conversion isn't configured, so I can't compare them directly. Here is the ${plan.superlative} option in each currency:\n\n${lines.join('\n')}`,
          cards: []
        };
      }
    }
    const top = records[0];
    const name = top.name || top.dish || 'Item';
    const price = formatMoney(top.price, top.currency);
    if ((plan.superlative === 'cheapest' || plan.superlative === 'most expensive') && !price) {
      return {
        text: `I don't have confirmed prices listed for these items yet, so I can't identify the ${plan.superlative} option reliably.`,
        cards: []
      };
    }
    const qual = [plan.dietary, plan.category].filter(Boolean).join(' ');
    const subject = qual ? `${plan.superlative} ${qual} option` : `${plan.superlative} option`;
    const desc = top.description ? ` — ${String(top.description).replace(/\.+$/, '')}` : '';
    const text = isHinglishOrHindi(lang)
      ? `Sabse ${plan.superlative === 'cheapest' ? 'sasta' : 'mehenga'} option **${name}** hai${price ? ` (**${price}**)` : ''}${desc}.`
      : `Our ${subject} is **${name}**${price ? ` at **${price}**` : ''}${desc}.`;
    const rankNote = plan.rankingIsGlobal === false
      ? ' (Note: based on the retrieved subset because this data source does not support global ranking on this attribute.)'
      : '';
    return { text: `${text}${rankNote}`, cards: buildProductCards([top]) };
  }

  // Single exact product / menu item
  if (records.length === 1) {
    let text = describeSingleProductNatural(records[0], lang);
    const recCur = getRecordCurrency(records[0], 'INR');
    if (plan.requestedCurrency && plan.requestedCurrency !== recCur) {
      text += ` (Currency conversion from ${recCur} to ${plan.requestedCurrency} isn't configured, so I'm showing the verified ${recCur} price.)`;
    }
    return {
      text,
      cards: buildProductCards(records)
    };
  }

  // Multiple matching items
  const lines = records.slice(0, 6).map(describeRecordLine);
  const intro = [];
  if (plan.dietary) intro.push(plan.dietary);
  if (plan.category) intro.push(plan.category);
  const label = intro.length ? intro.join(' ') : (plan.capability === 'menu' ? 'menu options' : 'options');
  const displayCur = records[0]?.currency || plan.currency || 'INR';
  const budgetNote = (plan.minPrice != null && plan.maxPrice != null)
    ? ` priced between ${formatMoney(plan.minPrice, displayCur)} and ${formatMoney(plan.maxPrice, displayCur)}`
    : (plan.maxPrice != null
        ? ` ${plan.maxPriceInclusive === false ? 'under' : 'at or below'} ${formatMoney(plan.maxPrice, displayCur)}`
        : (plan.minPrice != null ? ` ${plan.minPriceInclusive === false ? 'above' : 'at or above'} ${formatMoney(plan.minPrice, displayCur)}` : ''));

  const availNote = plan.availabilityStatus === 'out_of_stock'
    ? 'out-of-stock '
    : (plan.availabilityStatus === 'preorder' ? 'preorder ' : '');
  const listCurrencies = (plan.sortBy === 'price_asc' || plan.sortBy === 'price_desc')
    ? getDistinctCurrencies(records, 'INR')
    : [];
  const mixedSortNote = listCurrencies.length > 1
    ? `\n\n*Note: These items use different currencies (${listCurrencies.join(', ')}), and automatic currency conversion isn't configured, so prices were not sorted across currencies.*`
    : '';
  const header = isHinglishOrHindi(lang)
    ? `Yeh ${availNote}${label}${budgetNote} mile:`
    : `Here are the matching ${availNote}${label}${budgetNote}:`;

  return {
    text: `${header}\n\n${lines.join('\n')}${mixedSortNote}`,
    cards
  };
}

function composeAggregationReply(agg, options = {}) {
  if (!agg || typeof agg !== 'object' || !agg.ok) {
    return 'I could not complete that calculation reliably.';
  }
  const op = String(agg.op || 'sum').toLowerCase();
  const field = String(options.label || agg.field || 'value');
  const scopeSuffix = options.scopeLabel ? ` for **${options.scopeLabel}**` : '';
  const isMonetary = Boolean(agg.currency);
  const warnings = Array.isArray(options.notes) && options.notes.length
    ? `\n\nNote: ${options.notes.join(' ')}`
    : '';
  const opLabel = op === 'sum_product'
    ? (options.valuationLabel || 'total inventory value')
    : (op === 'sum' ? 'total' : (op === 'avg' ? 'average' : (op === 'min' ? 'minimum' : (op === 'max' ? 'maximum' : 'count'))));
  if (agg.value === null || agg.value === undefined) {
    if (agg.incomplete) {
      const reasons = [];
      if (agg.missingCount > 0) reasons.push(`${agg.missingCount} missing`);
      if (agg.invalidCount > 0) reasons.push(`${agg.invalidCount} invalid or unreadable`);
      return `I can't calculate a reliable ${opLabel} for **${field}**${scopeSuffix} because all matching records had incomplete values (${reasons.join(' and ') || `${agg.excludedCount || 0} excluded`}).${warnings}`;
    }
    return `I couldn't find any matching records to calculate the ${opLabel} for **${field}**${scopeSuffix}.${warnings}`;
  }
  const formattedVal = isMonetary
    ? formatMoney(agg.value, agg.currency)
    : (options.unit ? formatQuantity(agg.value, options.unit === 'units' ? 'unit' : options.unit) : String(agg.value));
  const unitSuffix = '';
  const heading = op === 'sum_product'
    ? `**${opLabel}**`
    : (scopeSuffix ? `${opLabel} **${field}**` : `${opLabel} for **${field}**`);
  if (agg.incomplete) {
    const reasons = [];
    if (agg.missingCount > 0) reasons.push(`${agg.missingCount} missing`);
    if (agg.invalidCount > 0) reasons.push(`${agg.invalidCount} invalid or unreadable`);
    const detail = reasons.length ? reasons.join(' and ') : `${agg.excludedCount || agg.excludedUnparseableCount || 0} excluded`;
    return `Partial ${heading}${scopeSuffix}: **${formattedVal}${unitSuffix}** — **incomplete calculation** (${detail} record(s) excluded, so this is not a complete ${op === 'sum_product' ? 'value' : opLabel}).${warnings}`;
  }
  return `The ${heading}${scopeSuffix} is **${formattedVal}${unitSuffix}**.${warnings}`;
}

module.exports = {
  formatMoney,
  formatQuantity,
  buildProductCards,
  describeSingleProductNatural,
  composeEmptyReply,
  composeCountReply,
  composeAttributeCheckReply,
  composeComparisonReply,
  composeAggregationReply,
  composeClarificationReply,
  composeRecordsReply
};
