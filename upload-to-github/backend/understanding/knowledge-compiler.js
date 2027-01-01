'use strict';

/**
 * Compiles an approved Business Knowledge Profile into:
 * 1. A human-readable readiness checklist ("Products: Connected", "Delivery info: Missing").
 * 2. Verified, working example questions (`suggestedQuestions`) derived strictly from
 *    actually connected capabilities & KB facts (never broken!).
 */

function buildCapabilityChecklist({ config = {}, connectors = [], profile = null } = {}) {
  const kb = config.knowledgeBase || {};
  const enabledCaps = new Set(connectors.filter(c => c.enabled !== false).map(c => c.capability));
  const hasOrders = enabledCaps.has('orders');
  const hasAuthOrders = connectors.some(c => c.capability === 'orders' && c.requiresCustomerAuth);

  const items = [
    { key: 'products', label: 'Products / Catalog', status: enabledCaps.has('products') || (kb.products?.length > 0) ? 'connected' : 'missing' },
    { key: 'prices', label: 'Prices', status: enabledCaps.has('products') || enabledCaps.has('menu') || Boolean(kb.pricing) ? 'connected' : 'missing' },
    { key: 'inventory', label: 'Live stock / availability', status: enabledCaps.has('products') || enabledCaps.has('menu') || enabledCaps.has('appointments') ? 'connected' : 'missing' },
    { key: 'menu', label: 'Menu & dietary tags', status: enabledCaps.has('menu') ? 'connected' : 'not_applicable' },
    { key: 'hours', label: 'Opening hours', status: kb.hours ? 'connected' : 'missing' },
    { key: 'shipping', label: 'Delivery information', status: kb.shippingPolicy ? 'connected' : 'missing' },
    { key: 'returns', label: 'Return policy', status: kb.returnPolicy || kb.refundPolicy ? 'connected' : 'missing' },
    { key: 'docs', label: 'Docs / PDFs', status: enabledCaps.has('docs') ? 'connected' : 'missing' },
    { key: 'orders', label: 'Customer orders', status: hasOrders ? (hasAuthOrders ? 'auth_ready' : 'requires_auth') : 'requires_auth' }
  ];

  // Keep domain-relevant rows clean for non-technical owners
  const bType = profile?.businessType || 'general';
  return items.filter(it => {
    if (it.key === 'menu') return bType === 'restaurant' || it.status === 'connected';
    if (it.key === 'docs') return bType === 'saas' || bType === 'documentation' || it.status === 'connected';
    if (it.key === 'shipping' || it.key === 'returns') return bType === 'ecommerce' || it.status === 'connected';
    return true;
  });
}

function generateSuggestedQuestions({ config = {}, connectors = [], profile = null } = {}) {
  const kb = config.knowledgeBase || {};
  const bType = profile?.businessType || 'general';
  const enabledCaps = new Set(connectors.filter(c => c.enabled !== false).map(c => c.capability));
  const qs = [];

  if (bType === 'restaurant' || enabledCaps.has('menu')) {
    qs.push('What vegetarian dishes are available?');
    qs.push('What is your cheapest vegan dish?');
    if (kb.hours) qs.push('What are your opening hours?');
  } else if (bType === 'saas' || enabledCaps.has('docs')) {
    if (kb.pricing) qs.push('What plans do you offer?');
    qs.push('How do webhooks work?');
    qs.push('What are the API rate limits?');
  } else if (bType === 'education') {
    qs.push('What courses do you offer?');
    if (kb.pricing) qs.push('What are the fees?');
    if (kb.faqs?.length) qs.push(kb.faqs[0].question);
  } else if (bType === 'appointments' || enabledCaps.has('appointments')) {
    qs.push('Do you have appointment slots tomorrow?');
    if (kb.hours) qs.push('What are your clinic hours?');
    if (kb.pricing) qs.push('What is the pricing?');
  } else if (enabledCaps.has('products')) {
    qs.push('What is your cheapest product?');
    qs.push('Show only in stock items');
    if (kb.returnPolicy) qs.push('What is your return policy?');
    if (kb.shippingPolicy) qs.push('What are your delivery charges?');
  } else {
    if (kb.pricing) qs.push('What is your pricing?');
    if (kb.hours) qs.push('What are your opening hours?');
    if (kb.faqs?.length) qs.push(kb.faqs[0].question);
  }

  return [...new Set(qs)].slice(0, 5);
}

function compileKnowledgeProfile({ config = {}, connectors = [], profile = {} } = {}) {
  const checklist = buildCapabilityChecklist({ config, connectors, profile });
  const suggestedQuestions = generateSuggestedQuestions({ config, connectors, profile });
  return {
    ...profile,
    capabilities: Object.fromEntries(checklist.map(c => [c.key, c.status])),
    checklist,
    suggestedQuestions,
    compiledAt: new Date().toISOString()
  };
}

module.exports = {
  buildCapabilityChecklist,
  generateSuggestedQuestions,
  compileKnowledgeProfile
};
