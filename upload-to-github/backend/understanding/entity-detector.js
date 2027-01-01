'use strict';

/**
 * Automatic business-type detection across all 10 supported templates.
 * Supports multi-category businesses and owner override.
 */

const BUSINESS_TEMPLATES = [
  {
    type: 'ecommerce',
    label: 'Online Store / E-commerce',
    keywords: ['product', 'sku', 'cart', 'shipping', 'size', 'variant', 'wear', 'jacket', 'coat', 'trouser', 'shoe', 'tote', 'bag', 'shop', 'boutique', 'stock', 'store'],
    typicalTopics: ['Products', 'Prices', 'Variants', 'Stock', 'Shipping', 'Returns', 'Comparisons']
  },
  {
    type: 'restaurant',
    label: 'Restaurant or Cafe',
    keywords: ['menu', 'dish', 'curry', 'vegan', 'vegetarian', 'paneer', 'coffee', 'chai', 'starter', 'main course', 'dessert', 'takeaway', 'dine-in', 'kitchen', 'cafe', 'restaurant'],
    typicalTopics: ['Menu', 'Prices', 'Dietary options', 'Availability', 'Opening hours', 'Reservations']
  },
  {
    type: 'education',
    label: 'Educational Institute',
    keywords: ['course', 'courses', 'admission', 'admissions', 'tuition', 'syllabus', 'student', 'batch', 'degree', 'certification', 'academy', 'college', 'school', 'eligibility', 'cohort'],
    typicalTopics: ['Courses', 'Fees', 'Admission dates', 'Eligibility', 'Duration', 'Contact']
  },
  {
    type: 'saas',
    label: 'SaaS / Software Product',
    keywords: ['saas', 'api', 'webhook', 'sdk', 'plan', 'workspace', 'subscription', 'rate limit', 'integration', 'dashboard', 'cloud', 'software', 'trial'],
    typicalTopics: ['Pricing plans', 'Features', 'Integrations', 'Documentation', 'Troubleshooting', 'Support']
  },
  {
    type: 'appointments',
    label: 'Appointments / Clinic',
    keywords: ['appointment', 'clinic', 'dental', 'dentist', 'doctor', 'patient', 'checkup', 'slot', 'consultation', 'salon', 'spa', 'therapist', 'booking'],
    typicalTopics: ['Services', 'Providers', 'Available slots', 'Office hours', 'Booking link']
  },
  {
    type: 'hotel',
    label: 'Hotel / Accommodation',
    keywords: ['room', 'suite', 'check-in', 'check-out', 'night', 'hotel', 'resort', 'villa', 'breakfast included', 'amenities', 'stay'],
    typicalTopics: ['Room types', 'Rates', 'Check-in/out', 'Amenities', 'Availability']
  },
  {
    type: 'portfolio',
    label: 'Freelance / Portfolio',
    keywords: ['portfolio', 'freelance', 'designer', 'developer', 'case study', 'hire me', 'projects', 'commission', 'availability for work'],
    typicalTopics: ['Work samples', 'Services', 'Availability', 'Rates', 'Contact']
  },
  {
    type: 'documentation',
    label: 'Documentation / Support Hub',
    keywords: ['documentation', 'docs', 'reference', 'manual', 'guide', 'changelog', 'troubleshooting', 'knowledge base'],
    typicalTopics: ['Guides', 'API reference', 'Troubleshooting', 'Examples']
  },
  {
    type: 'local_service',
    label: 'Local Service Business',
    keywords: ['repair', 'plumber', 'electrician', 'cleaning', 'service area', 'callout', 'quote', 'estimate', 'maintenance'],
    typicalTopics: ['Services', 'Service area', 'Estimates', 'Hours', 'Contact']
  },
  {
    type: 'general',
    label: 'General Business',
    keywords: [],
    typicalTopics: ['About', 'Services', 'Pricing', 'Hours', 'Contact']
  }
];

function detectBusinessType({ config = {}, entities = [], textSample = '', overrideType = null } = {}) {
  if (overrideType && BUSINESS_TEMPLATES.some(t => t.type === overrideType)) {
    const tpl = BUSINESS_TEMPLATES.find(t => t.type === overrideType);
    return { primary: tpl.type, label: tpl.label, secondary: [], confidence: 'owner_override', typicalTopics: tpl.typicalTopics };
  }

  const corpus = [
    config.businessName || '',
    config.title || '',
    config.subtitle || '',
    config.knowledgeBase?.description || '',
    ...(config.knowledgeBase?.services || []),
    ...entities.map(e => `${e.name || ''} ${(e.fields || []).join(' ')}`),
    textSample
  ].join(' ').toLowerCase();

  const scores = BUSINESS_TEMPLATES
    .filter(t => t.type !== 'general')
    .map(t => {
      let score = 0;
      for (const kw of t.keywords) {
        if (corpus.includes(kw)) score += 1;
      }
      return { template: t, score };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score);

  if (!scores.length) {
    const gen = BUSINESS_TEMPLATES.find(t => t.type === 'general');
    return { primary: 'general', label: gen.label, secondary: [], confidence: 'low', typicalTopics: gen.typicalTopics };
  }

  const top = scores[0];
  const secondary = scores.slice(1, 3).filter(s => s.score >= Math.max(2, top.score * 0.5)).map(s => s.template.type);
  return {
    primary: top.template.type,
    label: top.template.label,
    secondary,
    confidence: top.score >= 3 ? 'high' : 'medium',
    typicalTopics: top.template.typicalTopics
  };
}

module.exports = { BUSINESS_TEMPLATES, detectBusinessType };
