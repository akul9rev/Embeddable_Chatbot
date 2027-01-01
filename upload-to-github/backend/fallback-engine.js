'use strict';

/**
 * Generates grounded, helpful responses when GEMINI_API_KEY is not configured
 * or when the upstream AI service is temporarily unreachable.
 */

const STOP_WORDS = new Set([
  'the', 'is', 'at', 'which', 'on', 'a', 'an', 'and', 'or', 'to', 'of', 'in',
  'for', 'with', 'about', 'can', 'you', 'your', 'me', 'my', 'do', 'does', 'how',
  'what', 'when', 'where', 'who', 'why', 'are', 'have', 'has', 'it', 'this',
  'that', 'i', 'we', 'our', 'tell', 'give', 'show', 'please', 'need', 'want'
]);

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(token => token.length > 1 && !STOP_WORDS.has(token));
}

function scoreOverlap(queryTokens, targetText) {
  if (!queryTokens.length || !targetText) return 0;
  const targetTokens = new Set(tokenize(targetText));
  let hits = 0;
  for (const token of queryTokens) {
    if (targetTokens.has(token)) {
      hits += 2;
      continue;
    }
    for (const target of targetTokens) {
      if (target.length > 3 && token.length > 3 && (target.startsWith(token) || token.startsWith(target))) {
        hits += 1;
        break;
      }
    }
  }
  return hits;
}

function getFallbackResponse(message, config = {}) {
  const raw = String(message || '').trim();
  const lower = raw.toLowerCase();
  const businessName = config.businessName || config.title || 'our team';
  const contactEmail = config.contactEmail || '';
  const kb = config.knowledgeBase || {};

  // Greeting
  if (/^(hi|hello|hey|greetings|good\s+(morning|afternoon|evening))\b[!.?]*$/i.test(raw)) {
    const quick = Array.isArray(config.quickReplies) && config.quickReplies.length
      ? ` You can ask me about: ${config.quickReplies.slice(0, 3).map(q => `**${q}**`).join(', ')}.`
      : '';
    return `Hi! Welcome to **${businessName}**.${quick}`;
  }

  // Gratitude / farewell
  if (/^(thanks|thank you|thx|cheers)\b/i.test(raw)) {
    return `You're welcome! Let me know if there's anything else I can help you with at **${businessName}**.`;
  }
  if (/^(bye|goodbye|see you|take care)\b/i.test(raw)) {
    return `Thanks for stopping by **${businessName}**! Feel free to reach out anytime.`;
  }

  const queryTokens = tokenize(raw);

  // Match FAQs by token overlap
  if (Array.isArray(kb.faqs) && kb.faqs.length > 0 && queryTokens.length > 0) {
    let bestFaq = null;
    let bestScore = 0;
    for (const faq of kb.faqs) {
      const score = scoreOverlap(queryTokens, `${faq.question} ${faq.answer}`);
      if (score > bestScore) {
        bestScore = score;
        bestFaq = faq;
      }
    }
    if (bestFaq && bestScore >= 2) {
      return `${bestFaq.answer}\n\n_Want to go deeper? Ask another question${contactEmail ? ` or reach us at **${contactEmail}**` : ''}._`;
    }
  }

  // Pricing intent
  if (/\b(price|pricing|cost|plan|plans|fee|how much|expensive|cheap|tier)\b/.test(lower) && kb.pricing) {
    return `**Pricing at ${businessName}:** ${kb.pricing}`;
  }

  // Contact / support intent
  if (/\b(contact|email|support|human|agent|reach|talk to|speak|help desk|phone)\b/.test(lower)) {
    const hours = kb.hours ? `\n\n**Hours:** ${kb.hours}` : '';
    const emailLine = contactEmail ? `You can email our team directly at **${contactEmail}**.` : 'Leave your email using the contact button in the header and our team will follow up.';
    return `${emailLine}${hours}`;
  }

  // Hours / availability intent
  if (/\b(hours|open|schedule|available|availability|when)\b/.test(lower) && kb.hours) {
    return `**Hours:** ${kb.hours}`;
  }

  // Reviews / trust intent
  if (/\b(review|reviews|rating|trustpilot|reliable|legit|testimonials)\b/.test(lower) && config.rating) {
    return `Customers rate **${businessName}** at **${config.rating}**.`;
  }

  // Offer / services / what do you do intent
  if (/\b(offer|service|services|product|products|feature|features|what do you do|about|arrival|collection|new)\b/.test(lower)) {
    const desc = kb.description ? `${kb.description}\n\n` : '';
    const list = Array.isArray(kb.services) && kb.services.length
      ? kb.services.map(s => `- ${s}`).join('\n')
      : '';
    if (desc || list) {
      return `${desc}${list}`.trim();
    }
  }

  // Helpful, honest default (clearly guides user instead of fake canned chatter)
  const contactHint = contactEmail
    ? ` You can also leave your details via the **envelope icon** above or email **${contactEmail}**.`
    : ' You can also leave your details via the **envelope icon** above so our team can help directly.';
  const tip = config.quickReplies && config.quickReplies.length
    ? `\n\nPopular topics: ${config.quickReplies.map(q => `**${q}**`).join(' · ')}`
    : '';
  return `I'm running in **local demo mode** right now (no live \`GEMINI_API_KEY\` connected), so I can answer questions from ${businessName}'s built-in knowledge base.${contactHint}${tip}`;
}

module.exports = { getFallbackResponse, tokenize, scoreOverlap };
