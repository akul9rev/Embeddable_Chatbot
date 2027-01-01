'use strict';

/**
 * Deterministic, zero-API-key customer support fallback engine (v3.0).
 *
 * Principles:
 * - Never exposes developer details, env vars, JSON file paths, or placeholder text.
 * - Handles mixed intents ("Thanks, what are your opening hours?").
 * - Conservative typo tolerance (prevents turning "pain" -> "pair" or "teach" -> "reach").
 * - English, Hindi, and Hinglish support.
 * - Follow-up awareness ("What about Mumbai?", "How about tomorrow?").
 * - Honest refusal on unsupported/specific questions instead of guessing or matching weak overlaps.
 */

const STOP_WORDS = new Set([
  'the', 'is', 'at', 'which', 'on', 'a', 'an', 'and', 'or', 'to', 'of', 'in',
  'for', 'with', 'about', 'can', 'you', 'your', 'me', 'my', 'do', 'does', 'did',
  'how', 'what', 'when', 'where', 'who', 'why', 'are', 'have', 'has', 'had', 'it',
  'this', 'that', 'these', 'those', 'i', 'we', 'our', 'us', 'tell', 'give', 'show',
  'please', 'plz', 'pls', 'need', 'want', 'would', 'like', 'know', 'could', 'just',
  'some', 'any', 'very', 'much', 'really', 'also', 'there', 'here', 'be', 'will',
  'am', 'from', 'by', 'as', 'if', 'into', 'out', 'up', 'so', 'no', 'yes',
  // Hindi/Hinglish filler words
  'kya', 'hai', 'hain', 'ho', 'aap', 'aapka', 'aapke', 'aapki', 'ka', 'ke', 'ki',
  'ko', 'se', 'me', 'mein', 'par', 'pe', 'mujhe', 'hum', 'hamara', 'batao', 'bataiye',
  'ji', 'bhai', 'sir', 'madam', 'karna', 'karni', 'chahiye', 'hota', 'hoti',
  'kitna', 'kitne', 'kitni'
]);

const DO_NOT_FUZZ = new Set([
  'main', 'pain', 'rain', 'gain', 'teach', 'beach', 'peach', 'reach', 'each',
  'book', 'look', 'cook', 'took', 'cake', 'make', 'take', 'bake', 'sale', 'male',
  'name', 'same', 'game', 'time', 'line', 'fine', 'mine', 'wine', 'food', 'good',
  'wood', 'mood', 'plan', 'play', 'stay', 'away', 'days', 'ways', 'pays', 'says',
  'free', 'tree', 'more', 'core', 'sore', 'bore', 'care', 'bare', 'rare', 'wear',
  'near', 'fear', 'year', 'dear', 'gear', 'hear', 'team', 'them', 'then', 'than',
  'open', 'help', 'info', 'work', 'home', 'club', 'room', 'cool', 'pool', 'tool',
  'sell', 'bell', 'tell', 'well', 'fall', 'ball', 'hall', 'wall', 'tall', 'full',
  'null', 'pull', 'rust', 'must', 'dust', 'just', 'cost', 'lost', 'most', 'post',
  'host', 'size', 'nice', 'rice', 'mice', 'dice', 'face', 'race', 'pace', 'lace',
  'base', 'case', 'vase', 'date', 'late', 'gate', 'hate', 'mate', 'rate', 'fast',
  'last', 'past', 'cast', 'test', 'best', 'rest', 'west', 'next', 'text', 'park',
  'dark', 'mark', 'card', 'hard', 'yard', 'send', 'lend', 'tend', 'bend', 'mend',
  'shoe', 'shoes', 'menu', 'live', 'give', 'five', 'have', 'save', 'love', 'move',
  'coat', 'boat', 'note', 'vote', 'both', 'week', 'seek', 'keep', 'deep', 'feet',
  'meet', 'need', 'seed', 'feel', 'real', 'deal', 'meal', 'seal', 'heal', 'pair',
  'fair', 'hair', 'paid', 'said', 'wait', 'part', 'cart', 'hour', 'your', 'tour',
  'four', 'pour', 'shop', 'stop', 'drop', 'crop', 'ship', 'trip', 'slip', 'clip',
  'with', 'this', 'that', 'will', 'does', 'what', 'when', 'from', 'they', 'been',
  'parking', 'valet', 'booking', 'refund', 'coupon', 'trial', 'setup', 'vegan'
]);

const LEADING_FILLER_RE = /^(?:(?:hi|hello|hey|namaste|good\s+(?:morning|afternoon|evening)|thanks|thank\s+you|thx|ty|cheers|ok|okay|sure|great|awesome|cool|alright|sorry|excuse\s+me)(?:[,!.\s]+|$))+/i;

const SYNONYMS = {
  hours: ['timing', 'timings', 'schedule', 'open', 'opening', 'close', 'closing', 'khula', 'khulte', 'band', 'baje', 'samay', 'sunday', 'monday', 'saturday', 'weekend', 'tomorrow'],
  pricing: ['price', 'prices', 'cost', 'costs', 'fee', 'fees', 'charge', 'charges', 'rate', 'rates', 'plan', 'plans', 'tier', 'tiers', 'budget', 'daam', 'kimat', 'rupee', 'rupees', 'expensive', 'cheap', 'affordable', 'tuition'],
  shipping: ['ship', 'shipping', 'deliver', 'delivery', 'courier', 'dispatch', 'transit'],
  returns: ['return', 'returns', 'exchange', 'replace', 'replacement', 'wapas', 'badalna'],
  refund: ['refund', 'refunds', 'moneyback', 'cancel', 'cancellation', 'reimburse', 'paise'],
  contact: ['contact', 'email', 'mail', 'phone', 'number', 'reach', 'human', 'agent', 'person', 'team', 'representative', 'manager', 'staff', 'baat', 'sampark', 'whatsapp', 'helpdesk'],
  location: ['location', 'address', 'located', 'office', 'store', 'branch', 'campus', 'based', 'city', 'directions', 'map', 'kahan', 'pata'],
  booking: ['book', 'booking', 'appointment', 'reserve', 'reservation', 'table', 'slot', 'consult', 'consultation', 'demo', 'enroll', 'admission', 'admissions', 'apply'],
  services: ['offer', 'offers', 'service', 'services', 'product', 'products', 'menu', 'course', 'courses', 'program', 'programs', 'feature', 'features', 'collection', 'arrivals', 'portfolio'],
  discount: ['discount', 'discounts', 'coupon', 'promo', 'sale', 'scholarship', 'scholarships'],
  reviews: ['review', 'reviews', 'rating', 'ratings', 'trustpilot', 'testimonial', 'testimonials', 'stars'],
  styling: ['style', 'styling', 'outfit', 'pair', 'pairing', 'wardrobe']
};

const REVERSE_SYNONYM = new Map();
for (const [canonical, words] of Object.entries(SYNONYMS)) {
  REVERSE_SYNONYM.set(canonical, canonical);
  for (const w of words) {
    if (!REVERSE_SYNONYM.has(w)) REVERSE_SYNONYM.set(w, canonical);
  }
}

const FUZZ_CANDIDATES = [...REVERSE_SYNONYM.keys()].filter(w => w.length >= 5);
const HINDI_HINGLISH_MARKERS = /\b(kya|aap|aapka|aapke|aapki|mujhe|kitna|kitne|kitni|hai|hain|kahan|khula|baje|baat|karni|karna|chahiye|batao|bataiye|wapas|daam|kimat|sampark|namaste|dhanyawad|shukriya|nahi|haan)\b/i;

function detectLanguage(text) {
  const s = String(text || '');
  if (/[\u0900-\u097F]/.test(s)) return 'hi';
  if (HINDI_HINGLISH_MARKERS.test(s)) return 'hinglish';
  return 'en';
}

function editDistance(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const curr = [i];
    for (let j = 1; j <= b.length; j += 1) {
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = curr;
  }
  return prev[b.length];
}

function correctDomainTypo(token) {
  if (token.length < 5 || REVERSE_SYNONYM.has(token) || DO_NOT_FUZZ.has(token)) return token;
  const maxDist = token.length >= 7 ? 2 : 1;
  let best = token;
  let bestDist = maxDist + 1;
  for (const cand of FUZZ_CANDIDATES) {
    if (Math.abs(cand.length - token.length) > maxDist) continue;
    // Require same first letter for short tokens to prevent false matches (e.g. teach->reach)
    if (token.length < 7 && cand[0] !== token[0]) continue;
    const dist = editDistance(token, cand);
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  return best;
}

function tokenize(text, options = {}) {
  const rawTokens = String(text || '')
    .toLowerCase()
    .replace(/['’]s\b/g, '')
    .replace(/[^a-z0-9\u0900-\u097f\s]/g, ' ')
    .split(/\s+/)
    .filter(token => token.length > 1 && !STOP_WORDS.has(token));
  return options.correctTypos ? rawTokens.map(correctDomainTypo) : rawTokens;
}

function stripLeadingFiller(raw) {
  return String(raw || '').trim().replace(LEADING_FILLER_RE, '').trim();
}

function expandIntents(tokens) {
  const intents = new Set();
  for (const token of tokens) {
    const mapped = REVERSE_SYNONYM.get(token);
    if (mapped) intents.add(mapped);
  }
  return intents;
}

function scoreOverlap(queryTokens, targetText, questionText = '') {
  if (!queryTokens.length || !targetText) return 0;
  const targetTokens = new Set(tokenize(targetText));
  const questionTokens = new Set(tokenize(questionText));
  const normQ = String(questionText).toLowerCase();
  const normT = String(targetText).toLowerCase();

  let score = 0;
  let questionHits = 0;

  for (const token of queryTokens) {
    if (questionTokens.has(token)) {
      score += 3.5;
      questionHits += 1;
      continue;
    }
    if (targetTokens.has(token)) {
      score += 1.4;
      continue;
    }
    const canon = REVERSE_SYNONYM.get(token);
    if (canon && questionTokens.has(canon)) {
      score += 1.6;
      questionHits += 1;
      continue;
    }
    if (token.length >= 5) {
      for (const qt of questionTokens) {
        if (qt.length >= 5 && (qt.startsWith(token.slice(0, 5)) || token.startsWith(qt.slice(0, 5)))) {
          score += 1.5;
          questionHits += 1;
          break;
        }
      }
    }
  }

  for (let i = 0; i < queryTokens.length - 1; i += 1) {
    const bigram = `${queryTokens[i]} ${queryTokens[i + 1]}`;
    if (normQ.includes(bigram)) score += 3.0;
    else if (normT.includes(bigram)) score += 1.0;
  }

  // Require at least one match in the FAQ question itself (prevents random word hits inside long answers)
  if (questionHits === 0) return 0;
  return score;
}

function buildContactSummary(config = {}, lang = 'en') {
  const isDemo = Boolean(config.isDemo);
  const email = config.contactEmail && (isDemo || !/@example\.|\.example$|\.test$/i.test(config.contactEmail))
    ? config.contactEmail
    : '';
  const phone = config.contactPhone || '';
  const whatsapp = config.whatsappNumber || '';
  const booking = config.bookingUrl || '';

  const lines = [];
  if (email) lines.push(`Email: **${email}**`);
  if (phone) lines.push(`Phone: **${phone}**`);
  if (whatsapp) lines.push(`[WhatsApp](https://wa.me/${whatsapp.replace(/[^\d]/g, '')})`);
  if (booking) lines.push(`[Book online](${booking})`);
  return lines;
}

function formatUnansweredReply(config = {}, lang = 'en') {
  const contactLines = buildContactSummary(config, lang);
  const canLead = config.showLeadCapture !== false;

  if (lang === 'hinglish' || lang === 'hi') {
    if (contactLines.length) {
      return `Mujhe is baare mein confirmed jaankari abhi nahi hai. Aap hamari team se seedha sampark kar sakte hain:\n${contactLines.map(l => `- ${l}`).join('\n')}${canLead ? '\n\nYa upar envelope icon se apni details chhod dijiye.' : ''}`;
    }
    return `Mujhe is baare mein confirmed jaankari abhi nahi hai.${canLead ? ' Kya main aapko team se contact karwane mein madad karun? Upar **envelope icon** click karke apni details bhej sakte hain.' : ''}`;
  }

  if (contactLines.length) {
    return `I don't have confirmed information about that yet. You can reach the team directly:\n${contactLines.map(l => `- ${l}`).join('\n')}${canLead ? "\n\nOr tap the **envelope icon** above and we'll follow up." : ''}`;
  }
  return `I don't have confirmed information about that yet.${canLead ? ' Would you like me to help you contact the team? Tap the **envelope icon** above to send a quick note.' : ''}`;
}

function extractDaySentence(hoursText, dayName) {
  const text = String(hoursText || '');
  if (!text) return '';
  const re = new RegExp(`([^.;]*\\b${dayName}\\b[^.;]*)`, 'i');
  const m = text.match(re);
  if (m) return m[1].trim();
  if (/closed\s+sunday/i.test(text) && /sunday/i.test(dayName)) return 'Closed on Sunday.';
  if (/closed\s+monday/i.test(text) && /monday/i.test(dayName)) return 'Closed on Monday.';
  if (/tuesday[–-]sunday/i.test(text) && /sunday/i.test(dayName)) return text;
  if (/monday[–-]saturday/i.test(text) && /saturday/i.test(dayName)) return text;
  return '';
}

function formatDayName(offset = 0) {
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return days[d.getDay()];
}

function findFollowUpTopic(history = []) {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i];
    if (msg && msg.role === 'user') {
      const tokens = tokenize(stripLeadingFiller(msg.content), { correctTypos: true });
      const intents = expandIntents(tokens);
      if (intents.size > 0) return { intents, tokens, text: msg.content };
    }
  }
  return null;
}

function findExactProductMatch(lowerText, products = []) {
  let best = null;
  let bestLen = 0;
  for (const prod of products) {
    if (!prod || !prod.name) continue;
    const pname = String(prod.name).toLowerCase();
    if (pname.length >= 4 && lowerText.includes(pname) && pname.length > bestLen) {
      best = prod;
      bestLen = pname.length;
    }
  }
  return best;
}

function getStructuredFallbackResponse(message, config = {}, history = []) {
  const raw = String(message || '').trim();
  const lang = detectLanguage(raw);
  const businessName = config.businessName || config.title || 'our team';
  const kb = config.knowledgeBase || {};
  const approvedFaqs = Array.isArray(kb.faqs) ? kb.faqs.filter(f => f && f.approved !== false) : [];
  const products = Array.isArray(kb.products) ? kb.products : [];

  if (!raw) {
    return { answer: 'Please enter a question and I will be glad to help.', matched: false, intent: 'empty', confidence: 0, sources: [], offerLead: false, language: lang };
  }

  // 1. Pure farewell
  if (/^(bye|goodbye|see\s+you|take\s+care|ok\s*bye)[!.?,\s]*$/i.test(raw)) {
    return { answer: `Thanks for visiting **${businessName}**! Feel free to come back anytime.`, matched: true, intent: 'farewell', confidence: 1, sources: [], offerLead: false, language: lang };
  }

  // 2. Pure greeting (no substantive question attached)
  if (/^(hi|hello|hey|namaste|greetings|good\s+(?:morning|afternoon|evening))[!.?,\s]*$/i.test(raw)) {
    const quick = Array.isArray(config.quickReplies) && config.quickReplies.length
      ? lang === 'hinglish' || lang === 'hi'
        ? ` Aap pooch sakte hain: ${config.quickReplies.slice(0, 3).map(q => `**${q}**`).join(', ')}.`
        : ` You can ask me about ${config.quickReplies.slice(0, 3).map(q => `**${q}**`).join(', ')}.`
      : '';
    return {
      answer: lang === 'hinglish' || lang === 'hi'
        ? `Namaste! **${businessName}** mein aapka swagat hai.${quick}`
        : `Hi! Welcome to **${businessName}**.${quick}`,
      matched: true, intent: 'greeting', confidence: 1, sources: [], offerLead: false, language: lang
    };
  }

  // 3. Pure gratitude (no substantive question attached)
  if (/^(thanks|thank\s+you|thx|ty|cheers|shukriya|dhanyawad|great|awesome|perfect)[!.?,\s]*$/i.test(raw)) {
    return {
      answer: lang === 'hinglish' || lang === 'hi'
        ? `Aapka swagat hai! Agar **${businessName}** ke baare mein kuch aur jaanna ho to zaroor poochiye.`
        : `You're welcome! Let me know if there's anything else I can help you with at **${businessName}**.`,
      matched: true, intent: 'gratitude', confidence: 1, sources: [], offerLead: false, language: lang
    };
  }

  // 4. Strip leading greeting/gratitude filler so mixed intents ALWAYS resolve!
  const cleanedBody = stripLeadingFiller(raw);
  const strippedAnyFiller = cleanedBody.length > 0 && cleanedBody.length < raw.length;
  const substantiveText = cleanedBody || raw;
  const lower = substantiveText.toLowerCase();
  const thanksPrefix = strippedAnyFiller && /thank|thx|ty|shukriya|dhanyawad/i.test(raw) ? "You're welcome! " : '';

  const queryTokens = tokenize(substantiveText, { correctTypos: true });
  const intents = expandIntents(queryTokens);

  // Explicit multi-word intent signals that stop-word stripping would otherwise hide
  const asksHowMuch = /\b(how\s+much|price|pricing|cost|fees?|charges?|rate|rates|kitn[aei]\s+(?:hai|hain)?|daam|kimat)\b/i.test(lower);
  if (asksHowMuch) intents.add('pricing');

  // 5. Short conversational follow-ups ("What about Mumbai?", "How about tomorrow?")
  const followUpMatch = substantiveText.match(/^(?:what\s+about|how\s+about|and\s+(?:for|on)?|what\s+of)\s+([a-z0-9\s]{2,40})\??$/i);
  if (followUpMatch && history.length > 0) {
    const subject = followUpMatch[1].trim();
    const prev = findFollowUpTopic(history);
    if (prev) {
      if (/\b(tomorrow|kal)\b/i.test(subject) && kb.hours) {
        const tomorrow = formatDayName(1);
        const dayInfo = extractDaySentence(kb.hours, tomorrow);
        return {
          answer: dayInfo ? `**${tomorrow}:** ${dayInfo}` : `**Business hours (${businessName}):** ${kb.hours}`,
          matched: true, intent: 'hours', confidence: 0.85, sources: [], offerLead: false, language: lang
        };
      }
      if (kb.shippingPolicy && kb.shippingPolicy.toLowerCase().includes(subject.toLowerCase())) {
        return { answer: kb.shippingPolicy, matched: true, intent: 'shipping', confidence: 0.88, sources: [], offerLead: false, language: lang };
      }
      if (kb.hours && kb.hours.toLowerCase().includes(subject.toLowerCase())) {
        const dayInfo = extractDaySentence(kb.hours, subject);
        return { answer: dayInfo || kb.hours, matched: true, intent: 'hours', confidence: 0.82, sources: [], offerLead: false, language: lang };
      }
      for (const faq of approvedFaqs) {
        if (`${faq.question} ${faq.answer}`.toLowerCase().includes(subject.toLowerCase())) {
          return {
            answer: faq.answer, matched: true, intent: [...prev.intents][0] || 'faq', confidence: 0.82,
            sources: faq.sourceUrl ? [{ label: 'Source', url: faq.sourceUrl }] : [], offerLead: false, language: lang
          };
        }
      }
      return { answer: formatUnansweredReply(config, lang), matched: false, intent: 'unanswered', confidence: 0.1, sources: [], offerLead: true, language: lang };
    }
  }

  // 6. Hard safety refusal checks for unsupported specifics (never hallucinate!)
  if (/\b(international(ly)?|overseas|worldwide|abroad|other\s+countries|global\s+ship)\b/i.test(lower)) {
    const shipText = [kb.shippingPolicy, ...approvedFaqs.map(f => `${f.question} ${f.answer}`)].join(' ');
    if (!/\b(international|overseas|worldwide|abroad)\b/i.test(shipText)) {
      return { answer: formatUnansweredReply(config, lang), matched: false, intent: 'shipping_international', confidence: 0.1, sources: [], offerLead: true, language: lang };
    }
  }

  if (/\b(diagnos|prescrib|medical\s+advice|where\s+is\s+my\s+order|order\s*#?\d+|track\s+my\s+order|guarantee\s+job|job\s+placement\s+guarantee|hipaa|soc\s*2|gdpr\s+cert|serve\s+alcohol)\b/i.test(lower)) {
    return { answer: formatUnansweredReply(config, lang), matched: false, intent: 'unsupported_specific', confidence: 0.05, sources: [], offerLead: true, language: lang };
  }

  if (/\bphone\s+support\b/i.test(lower) && !config.contactPhone) {
    return { answer: formatUnansweredReply(config, lang), matched: false, intent: 'contact_phone_unavailable', confidence: 0.1, sources: [], offerLead: true, language: lang };
  }

  // 7. Discount / promo / scholarship check
  if (intents.has('discount')) {
    if (kb.discountPolicy) {
      return { answer: `${thanksPrefix}${kb.discountPolicy}`, matched: true, intent: 'discount', confidence: 0.9, sources: [], offerLead: false, language: lang };
    }
    const discFaq = approvedFaqs.find(f => /discount|promo|coupon|sale|scholarship/i.test(`${f.question} ${f.answer}`));
    if (discFaq) {
      return { answer: `${thanksPrefix}${discFaq.answer}`, matched: true, intent: 'discount', confidence: 0.85, sources: discFaq.sourceUrl ? [{ label: 'Source', url: discFaq.sourceUrl }] : [], offerLead: false, language: lang };
    }
    return { answer: formatUnansweredReply(config, lang), matched: false, intent: 'discount', confidence: 0.1, sources: [], offerLead: true, language: lang };
  }

  // 8. Exact product name lookup (e.g. "Tell me about the Merino Rib Knit" or "Landing Page Sprint")
  const exactProd = findExactProductMatch(lower, products);
  if (exactProd) {
    return {
      answer: `${thanksPrefix}**${exactProd.name}**${exactProd.price ? ` (${exactProd.price})` : ''}${exactProd.description ? ` — ${exactProd.description}` : ''}`,
      matched: true, intent: 'product', confidence: 0.94,
      sources: exactProd.url ? [{ label: exactProd.name, url: exactProd.url }] : [],
      offerLead: false, language: lang
    };
  }

  // 9. Explicit day/hours check
  const dayMatch = lower.match(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|weekend|tomorrow)\b/);
  if (dayMatch && (intents.has('hours') || /\b(open|close|closed|khula|band|timing|baje)\b/.test(lower))) {
    if (kb.hours) {
      const targetDay = dayMatch[1] === 'tomorrow' ? formatDayName(1) : dayMatch[1];
      const daySentence = extractDaySentence(kb.hours, targetDay);
      const answer = daySentence
        ? `${thanksPrefix}**Hours:** ${daySentence}\n\n_Full schedule: ${kb.hours}_`
        : `${thanksPrefix}**Hours:** ${kb.hours}`;
      return { answer, matched: true, intent: 'hours', confidence: 0.92, sources: [], offerLead: false, language: lang };
    }
    return { answer: formatUnansweredReply(config, lang), matched: false, intent: 'hours', confidence: 0.1, sources: [], offerLead: true, language: lang };
  }

  // 10. Explicit high-confidence booking intent ("Book a call", "Book a table", "How do admissions work?")
  if (!intents.has('contact') && /\b(book\s+a?\s*(?:call|table|demo|slot|appointment|visit)|table\s+reservation|reserve\s+a?\s*table|admissions?)\b/i.test(lower)) {
    if (kb.bookingInfo || config.bookingUrl) {
      const linkLine = config.bookingUrl ? `\n\n[Book directly online](${config.bookingUrl})` : '';
      return {
        answer: `${thanksPrefix}${kb.bookingInfo || 'You can book using our online link.'}${linkLine}`,
        matched: true, intent: 'booking', confidence: 0.9,
        sources: config.bookingUrl ? [{ label: 'Booking', url: config.bookingUrl }] : [],
        offerLead: true, language: lang
      };
    }
  }

  // 11. Explicit pricing intent (takes priority over generic single-word FAQ overlaps like "Course fees")
  if (intents.has('pricing')) {
    const parts = [];
    if (kb.pricing) parts.push(`**Pricing at ${businessName}:** ${kb.pricing}`);
    const pricedProducts = products.filter(p => p.price);
    if (pricedProducts.length) {
      parts.push(pricedProducts.slice(0, 6).map(p => `- **${p.name}**: ${p.price}`).join('\n'));
    }
    if (parts.length) {
      return { answer: `${thanksPrefix}${parts.join('\n\n')}`, matched: true, intent: 'pricing', confidence: 0.9, sources: [], offerLead: false, language: lang };
    }
    return { answer: formatUnansweredReply(config, lang), matched: false, intent: 'pricing', confidence: 0.1, sources: [], offerLead: true, language: lang };
  }

  // 11b. Explicit contact intent takes priority over generic single-word FAQ overlaps (e.g. "Contact admissions")
  if (/^(?:contact|email|phone|call|reach|whatsapp)\b/i.test(lower) || /\b(?:how\s+(?:can|do)\s+i\s+(?:contact|reach|email|call)|talk\s+to\s+(?:a\s+)?human|speak\s+to|customer\s+support\s+se\s+baat)\b/i.test(lower)) {
    const contactLines = buildContactSummary(config, lang);
    const hoursNote = kb.hours ? `\n\n**Hours:** ${kb.hours}` : '';
    if (contactLines.length) {
      return {
        answer: `${thanksPrefix}${lang === 'hinglish' || lang === 'hi' ? 'Aap hamari team se yahan sampark kar sakte hain:' : 'You can reach our team here:'}\n${contactLines.map(l => `- ${l}`).join('\n')}${hoursNote}`,
        matched: true, intent: 'contact', confidence: 0.92, sources: [], offerLead: true, language: lang
      };
    }
  }

  // 12. Rank approved FAQs with strict question-hit requirement
  if (approvedFaqs.length > 0 && queryTokens.length > 0) {
    let bestFaq = null;
    let bestScore = 0;
    for (const faq of approvedFaqs) {
      const score = scoreOverlap(queryTokens, `${faq.question} ${faq.answer}`, faq.question);
      if (score > bestScore) {
        bestScore = score;
        bestFaq = faq;
      }
    }
    if (bestFaq && bestScore >= 3.2) {
      return {
        answer: `${thanksPrefix}${bestFaq.answer}`,
        matched: true, intent: 'faq', confidence: Math.min(0.95, Number((bestScore / 8).toFixed(2))),
        sources: bestFaq.sourceUrl ? [{ label: 'Source', url: bestFaq.sourceUrl }] : [],
        offerLead: false, language: lang
      };
    }
  }

  // 13. Structured field intents
  if (intents.has('hours') || /\bwhen\s+are\s+you\s+(?:available|open)\b/i.test(lower)) {
    if (kb.hours) {
      return { answer: `${thanksPrefix}**Opening hours:** ${kb.hours}${kb.timezone ? ` (${kb.timezone})` : ''}`, matched: true, intent: 'hours', confidence: 0.88, sources: [], offerLead: false, language: lang };
    }
    return { answer: formatUnansweredReply(config, lang), matched: false, intent: 'hours', confidence: 0.1, sources: [], offerLead: true, language: lang };
  }

  if (intents.has('location')) {
    const loc = kb.location || config.location;
    if (loc) return { answer: `${thanksPrefix}**Location:** ${loc}`, matched: true, intent: 'location', confidence: 0.88, sources: [], offerLead: false, language: lang };
    return { answer: formatUnansweredReply(config, lang), matched: false, intent: 'location', confidence: 0.1, sources: [], offerLead: true, language: lang };
  }

  if (intents.has('shipping')) {
    if (kb.shippingPolicy) return { answer: `${thanksPrefix}**Shipping & delivery:** ${kb.shippingPolicy}`, matched: true, intent: 'shipping', confidence: 0.88, sources: [], offerLead: false, language: lang };
    return { answer: formatUnansweredReply(config, lang), matched: false, intent: 'shipping', confidence: 0.1, sources: [], offerLead: true, language: lang };
  }

  if (intents.has('refund') || intents.has('returns')) {
    const parts = [];
    if (kb.returnPolicy) parts.push(`**Returns:** ${kb.returnPolicy}`);
    if (kb.refundPolicy) parts.push(`**Refunds:** ${kb.refundPolicy}`);
    if (parts.length) return { answer: `${thanksPrefix}${parts.join('\n\n')}`, matched: true, intent: 'returns', confidence: 0.88, sources: [], offerLead: false, language: lang };
    return { answer: formatUnansweredReply(config, lang), matched: false, intent: 'returns', confidence: 0.1, sources: [], offerLead: true, language: lang };
  }

  if (intents.has('booking')) {
    if (kb.bookingInfo || config.bookingUrl) {
      const linkLine = config.bookingUrl ? `\n\n[Book directly online](${config.bookingUrl})` : '';
      return { answer: `${thanksPrefix}${kb.bookingInfo || 'You can schedule a time online.'}${linkLine}`, matched: true, intent: 'booking', confidence: 0.85, sources: config.bookingUrl ? [{ label: 'Booking', url: config.bookingUrl }] : [], offerLead: true, language: lang };
    }
    return { answer: formatUnansweredReply(config, lang), matched: false, intent: 'booking', confidence: 0.1, sources: [], offerLead: true, language: lang };
  }

  if (intents.has('contact')) {
    const contactLines = buildContactSummary(config, lang);
    const hoursNote = kb.hours ? `\n\n**Hours:** ${kb.hours}` : '';
    if (contactLines.length) {
      return {
        answer: `${thanksPrefix}${lang === 'hinglish' || lang === 'hi' ? 'Aap hamari team se yahan sampark kar sakte hain:' : 'You can reach our team here:'}\n${contactLines.map(l => `- ${l}`).join('\n')}${hoursNote}`,
        matched: true, intent: 'contact', confidence: 0.88, sources: [], offerLead: true, language: lang
      };
    }
    return { answer: `${thanksPrefix}Tap the **envelope icon** in the header to send a message to our team.${hoursNote}`, matched: true, intent: 'contact', confidence: 0.78, sources: [], offerLead: true, language: lang };
  }

  if (intents.has('reviews') && config.rating) {
    return { answer: `${thanksPrefix}Customers rate **${businessName}** at **${config.rating}**.`, matched: true, intent: 'reviews', confidence: 0.88, sources: [], offerLead: false, language: lang };
  }

  // Broad overview / services / menu / courses ONLY (avoid false-matching "Do you sell running shoes?" or "Do you offer mobile app maintenance?")
  const isBroadServicesQuery = /^(?:what\s+(?:do\s+you|are\s+(?:your|the))\s+(?:offer|sell|provide|do|have|services|products|courses|features|menu)|services|products|courses|courses\s+offered|menu|menu\s+highlights|what\s+is\s+on\s+your\s+menu|style\s+an\s+outfit|about|features)\??$/i.test(substantiveText.trim());
  if (isBroadServicesQuery || intents.has('styling')) {
    const desc = kb.description ? `${kb.description}\n\n` : '';
    const serviceList = Array.isArray(kb.services) && kb.services.length ? kb.services.map(s => `- ${s}`).join('\n') : '';
    const combined = `${desc}${serviceList}`.trim();
    if (combined) {
      return { answer: `${thanksPrefix}${combined}`, matched: true, intent: intents.has('styling') ? 'styling' : 'services', confidence: 0.82, sources: [], offerLead: false, language: lang };
    }
  }

  // Unmatched — honest, customer-friendly, NEVER leaks developer info!
  return {
    answer: formatUnansweredReply(config, lang),
    matched: false, intent: 'unanswered', confidence: 0, sources: [], offerLead: true, language: lang
  };
}

function getFallbackResponse(message, config = {}, history = []) {
  return getStructuredFallbackResponse(message, config, history).answer;
}

module.exports = {
  getFallbackResponse,
  getStructuredFallbackResponse,
  detectLanguage,
  tokenize,
  scoreOverlap,
  stripLeadingFiller,
  editDistance
};
