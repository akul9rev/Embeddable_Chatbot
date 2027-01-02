'use strict';

/**
 * Intent classifier prioritizing substantive customer questions over greetings,
 * gratitude, and conversational filler (e.g., "Thanks, what are your opening hours?" -> "hours").
 */

const { detectLanguage } = require('../fallback-engine');
const { extractEntities } = require('./entity-extractor');

const POLICY_PATTERNS = [
  ['hours', /\b(opening\s+hours?|business\s+hours?|store\s+hours?|open\s+(?:today|tomorrow|on|now|sunday|monday)|when\s+(?:do\s+you|are\s+you)\s+(?:open|close)|timing|timings|samay|kab\s+khul|kab\s+band|sunday\s+ko\s+open)\b|\b(?:store|shop|office|restaurant|clinic|you)\s+(?:is\s+|are\s+)?closed?\b|\bclosed?\s+(?:today|tomorrow|on|now|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i],
  ['shipping', /\b(shipping\s+(?:policy|info|rates?|costs?|time|days|charges?)|deliver(?:y|s)?\s+(?:policy|time|days|charges?|info)|dispatch|courier|international\s+shipping|delivery\s+charges?|kitne\s+din|bhejte)\b|^(?:do\s+you\s+(?:ship|deliver)|how\s+(?:long|much)\s+(?:does\s+|is\s+)?(?:shipping|delivery))\b|\bfree\s+shipping\s*\??$/i],
  ['returns', /\b(return|returns|refund|refunds|exchange|money\s+back|wapas|cancel\s+order|cancellation)\b/i],
  ['location', /\b(where\s+are\s+you|location|address|located|directions?|pata|kahan\s+hai|office\s+address)\b/i],
  ['contact', /\b(contact\s+email|email\s+address|phone\s+number|call\s+you|reach\s+you|whatsapp|support\s+email|contact\s+info|contact\s+details)\b/i],
  ['handoff', /\b(talk\s+to\s+(?:a\s+)?(?:human|person|agent|team|someone)|speak\s+(?:to|with)\s+(?:a\s+)?(?:human|person|agent|someone)|human\s+support|real\s+person|call\s+back|quote|quotation|mujhe\s+kisi\s+se\s+baat|baat\s+karni\s+hai)\b/i]
];

function isFollowUpRefinement(text) {
  const s = String(text || '').trim().toLowerCase();
  return /^(?:what\s+about|how\s+about|actually\s+(?:make|keep|change|switch|set|put|show)|make\s+(?:it|that|them)|keep\s+(?:it|that|them)|change\s+(?:it|that|them)|switch\s+(?:it|that)\s+to|only\s+(?:the\s+)?(?:ones?|those|these)|just\s+(?:the\s+)?(?:ones?|those|these)|the\s+ones?\s+(?:above|over|under|below|in\s+stock|out\s+of\s+stock|with)|anything\s+cheaper|cheaper\s+option|thoda\s+sasta|aur\s+sasta|and\s+(?:under|below|above|over|only|in|without|excluding|sort|cheaper)|only\s+|just\s+|in\s+stock\s+only|available\s+only|exclude\s+|excluding\s+|without\s+|sort\s+by|cheapest\s+first|compare\s+(?:them|those|these)|do\s+you\s+have\s+(?:it|this|that)\s+in\b|is\s+(?:it|this|that)\s+available|iska\s+|uska\s+)/i.test(s);
}

function classifyIntent(message, options = {}) {
  const raw = String(message || '').trim();
  const entities = options.entities || extractEntities(raw);
  const lower = entities.normalized.toLowerCase();
  const language = detectLanguage(raw);

  // Explicit order lookup takes highest priority (matches singular & plural "orders")
  if (entities.orderId || /\b(my\s+orders?|mera\s+order|order\s+status|where\s+is\s+my\s+order|track\s+(?:my\s+)?orders?)\b/i.test(lower)) {
    return { intent: 'orders', confidence: 0.96, language, entities, isFollowUp: false };
  }

  // Substantive policy/handoff checks (always win over leading filler like "Thanks, ...")
  for (const [intent, re] of POLICY_PATTERNS) {
    if (re.test(lower)) {
      return { intent, confidence: 0.9, language, entities, isFollowUp: false };
    }
  }

  // Comparison & comparative questions ("Compare X and Y", "Is X more expensive than Y?")
  if (entities.asksCompare || entities.asksComparative) {
    return { intent: 'compare', confidence: 0.92, language, entities, isFollowUp: isFollowUpRefinement(raw) };
  }

  // Remaining-stock follow-up ("How many are left?")
  if (entities.asksRemainingStock) {
    return { intent: 'inventory', confidence: 0.93, language, entities, isFollowUp: true };
  }

  // Appointments / booking slots
  const wantsAppointments = /\b(appointment|appointments|slot|slots|checkup\s+slot|dentist\s+slot|booking\s+slot|kal\s+available)\b/i.test(lower)
    || (Boolean(entities.date) && /\b(slot|available|appointment|book|open|free)\b/i.test(lower));
  if (wantsAppointments) {
    return { intent: 'appointments', confidence: 0.92, language, entities, isFollowUp: false };
  }

  // Docs / technical documentation / PDF RAG (don't hijack shopping queries like "manual coffee grinder")
  const hasShoppingSignal = Boolean(entities.category || entities.maxPrice !== null || entities.minPrice !== null || /\b(buy|price|cost|shop|grinder|treadmill|lamps?|shoes?|jackets?)\b/i.test(lower));
  if (/\b(doc|docs|documentation|guide|webhook|webhooks|api|sdk|rate\s+limit|rate\s+limits|inbox\s+routing|data\s+export|configure|setup|pdf)\b/i.test(lower) || (!hasShoppingSignal && /\b(manual|install)\b/i.test(lower))) {
    return { intent: 'docs_rag', confidence: 0.9, language, entities, isFollowUp: false };
  }

  // Menu / restaurant / dietary (avoid hijacking non-food hardware like "coffee grinder" / "coffee table")
  const MENU_CATEGORIES = new Set(['mains', 'starters', 'drinks', 'desserts']);
  const isCoffeeHardware = /\bcoffee\s+(?:grinder|maker|machine|table|mug|cup|press|pot|scale|filter|kettle)s?\b/i.test(lower);
  const cleanedForMenu = isCoffeeHardware ? lower.replace(/\bcoffee\s+\w+/gi, ' ') : lower;
  const wantsMenu = MENU_CATEGORIES.has(entities.category)
    || /\b(menu|dish|dishes|eat|food|vegan|vegetarian|veg|non[- ]?veg|gluten|curry|coffee|chai|starter|starters|main|mains|dessert|desserts|kulcha|khana|biryani|paneer)\b/i.test(cleanedForMenu)
    || Boolean(entities.dietary);
  if (wantsMenu) {
    return { intent: 'menu', confidence: 0.92, language, entities, isFollowUp: isFollowUpRefinement(raw) };
  }

  // Count query ("How many jackets are available?")
  if (entities.asksCount && (entities.category || entities.asksStock || /\b(products?|items?|jackets?|dishes?|slots?)\b/i.test(lower))) {
    return { intent: 'count', confidence: 0.92, language, entities, isFollowUp: isFollowUpRefinement(raw) };
  }

  // Explicit attribute or ambiguous-item follow-up check (BEFORE generic follow-up filter inheritance!)
  if (entities.isAmbiguousRef && !entities.category && !entities.dietary && entities.maxPrice === null && entities.minPrice === null) {
    return {
      intent: (entities.color || entities.size) ? 'attribute_check' : 'followup_refinement',
      confidence: 0.9,
      language,
      entities,
      isFollowUp: true
    };
  }

  // Follow-up refinement (with previous context expected)
  if (isFollowUpRefinement(raw) && !entities.sku) {
    return { intent: 'followup_refinement', confidence: 0.85, language, entities, isFollowUp: true };
  }

  // Explicit attribute question on referenced/mentioned product
  if ((entities.color || entities.size) && (entities.isAmbiguousRef || /\b(do\s+you\s+have|available\s+in|come\s+in|milega|mil\s+jayega)\b/i.test(lower))) {
    return { intent: 'attribute_check', confidence: 0.88, language, entities, isFollowUp: entities.isAmbiguousRef };
  }

  // Products / catalog / budget / sorting / SKU / brand / specs / ordinal / typed stock / quantity
  const wantsProducts = Boolean(entities.sku)
    || Boolean(entities.category)
    || Boolean(entities.brand)
    || entities.minRamGb != null
    || entities.minStock != null
    || entities.purchaseQuantity != null
    || entities.minRating != null
    || Boolean(entities.filterExpr)
    || Boolean(entities.asksBattery)
    || entities.ordinalRef !== null
    || Boolean(entities.asksReset)
    || Boolean(entities.asksSameBudget)
    || entities.maxPrice !== null
    || entities.minPrice !== null
    || Boolean(entities.sortBy)
    || /\b(product|products|catalog|shop|buy|show|find|recommend|suggest|anything|kuch\s+hai|dikhao|batao)\b/i.test(lower);

  if (wantsProducts) {
    let intent = 'product_search';
    if (entities.asksPrice && entities.maxPrice === null && entities.minPrice === null && !entities.sortBy) intent = 'product_price';
    else if (entities.asksStock && !entities.asksInStockOnly && entities.maxPrice === null && entities.minPrice === null) intent = 'inventory';
    return { intent, confidence: 0.88, language, entities, isFollowUp: false };
  }

  // Pure greeting / gratitude (only when no substantive terms matched!)
  if (/^(?:hi|hello|hey|namaste|good\s+(?:morning|afternoon|evening)|hola|hii+)\s*[!.?]*$/i.test(raw)) {
    return { intent: 'greeting', confidence: 0.98, language, entities, isFollowUp: false };
  }
  if (/^(?:thanks?|thank\s+you|thx|ty|dhanyawad|shukriya|great|awesome|cool|ok|okay|got\s+it)\s*[!.?]*$/i.test(raw)) {
    return { intent: 'gratitude', confidence: 0.95, language, entities, isFollowUp: false };
  }

  return { intent: 'general_knowledge', confidence: 0.5, language, entities, isFollowUp: false };
}

module.exports = { classifyIntent, isFollowUpRefinement };
