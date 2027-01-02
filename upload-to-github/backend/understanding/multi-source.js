'use strict';

/**
 * Composes answers across multiple authoritative sources simultaneously — e.g.:
 *   "How much does the jacket cost, is it available in medium and can I return it?"
 * Combines live product price + size availability + approved return policy
 * into ONE concise natural reply with per-claim provenance.
 */

const { formatMoney } = require('../intelligence/response-composer');

function composeMultiSourceSupplement({ message, config = {}, existingText = '', record = null }) {
  const low = String(message || '').toLowerCase();
  const kb = config.knowledgeBase || {};
  const extraParts = [];
  const extraSources = [];

  if (/\b(return|returns|refund|exchange)\b/i.test(low) && kb.returnPolicy && !/return|30 days/i.test(existingText)) {
    extraParts.push(`**Returns:** ${kb.returnPolicy}`);
    extraSources.push({ label: 'Return Policy', type: 'policy' });
  }
  if (/\b(deliver|delivery|shipping|ship)\b/i.test(low) && kb.shippingPolicy && !/deliver|shipping/i.test(existingText)) {
    const mentionsDelhi = /\bdelhi\b/i.test(low);
    const mentionsMumbai = /\bmumbai\b/i.test(low);
    if (mentionsDelhi || mentionsMumbai) {
      const target = mentionsDelhi ? 'delhi' : 'mumbai';
      const sentence = kb.shippingPolicy.split(/(?<=\.)\s+/).find(s => s.toLowerCase().includes(target)) || kb.shippingPolicy;
      extraParts.push(`**Delivery:** ${sentence}`);
    } else {
      extraParts.push(`**Delivery:** ${kb.shippingPolicy}`);
    }
    extraSources.push({ label: 'Shipping Policy', type: 'policy' });
  }

  // If user asked for a specific size in a combined question and wasn't checked yet
  const sizeMatch = low.match(/\b(?:in|size)\s+(extra\s+small|extra\s+large|medium|small|large|xxs|xs|xxl|xl|s|m|l)\b|\b(extra\s+small|extra\s+large|medium|small|large)\s+size\b/i);
  if (sizeMatch && record && Array.isArray(record.sizes)) {
    const map = { 'extra small': 'XS', 'extra large': 'XL', small: 'S', medium: 'M', large: 'L' };
    const rawSz = (sizeMatch[1] || sizeMatch[2]).toLowerCase().replace(/\s+/g, ' ');
    const code = map[rawSz] || rawSz.toUpperCase();
    const hasSize = record.sizes.map(s => String(s).toUpperCase()).includes(code);
    if (!new RegExp(`size\\s+\\*{0,2}${code}\\*{0,2}\\b|isn't listed|is listed`, 'i').test(existingText)) {
      extraParts.unshift(
        hasSize
          ? `Size **${code}** is listed as available (sizes: ${record.sizes.join(', ')}).`
          : `Size **${code}** isn't listed (available sizes: ${record.sizes.join(', ')}).`
      );
    }
  }

  if (!extraParts.length) return { text: existingText, sources: [] };
  const combined = `${existingText}\n\n${extraParts.join(' ')}`;
  return { text: combined, sources: extraSources };
}

module.exports = { composeMultiSourceSupplement, formatMoney };
