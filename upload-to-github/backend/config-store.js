'use strict';

const fs = require('fs');
const path = require('path');

const CONFIG_DIR = path.join(__dirname, 'configs');
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function sanitizeConfigId(rawId) {
  const id = String(rawId || 'default').trim().toLowerCase();
  return ID_PATTERN.test(id) ? id : 'default';
}

function listConfigs() {
  if (!fs.existsSync(CONFIG_DIR)) return [];
  return fs
    .readdirSync(CONFIG_DIR)
    .filter(file => file.endsWith('.json'))
    .map(file => {
      const id = path.basename(file, '.json');
      try {
        const data = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, file), 'utf8'));
        return {
          id: data.id || id,
          title: data.title || id,
          businessName: data.businessName || data.title || id,
          position: data.position || 'bottom-right',
          primaryColor: data.primaryColor || '#6366f1',
          secondaryColor: data.secondaryColor || '#8b5cf6'
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function loadConfig(rawId = 'default') {
  const id = sanitizeConfigId(rawId);
  const targetPath = path.join(CONFIG_DIR, `${id}.json`);
  const fallbackPath = path.join(CONFIG_DIR, 'default.json');

  const resolvedPath = fs.existsSync(targetPath) ? targetPath : fallbackPath;
  if (!fs.existsSync(resolvedPath)) {
    return {
      id: 'default',
      title: 'Chat Assistant',
      subtitle: 'Online',
      businessName: 'Assistant',
      welcomeMessage: 'Hi! How can I help you today?',
      placeholder: 'Type your message...',
      position: 'bottom-right',
      width: 380,
      height: 560,
      borderRadius: 16,
      primaryColor: '#6366f1',
      secondaryColor: '#8b5cf6',
      textColor: '#f1f5f9',
      backgroundColor: '#0f172a',
      surfaceColor: '#1e293b',
      headerTextColor: '#ffffff',
      botBubbleColor: '#1e293b',
      inputBorderColor: '#334155',
      theme: 'dark',
      showTypingIndicator: true,
      showTimestamps: true,
      showSettingsButton: false,
      showLeadCapture: true,
      persistHistory: true,
      enableStreaming: true,
      maxMessages: 60,
      autoExpand: false,
      quickReplies: [],
      systemPrompt: 'You are a helpful, friendly, and concise customer support chatbot.',
      knowledgeBase: {}
    };
  }

  const loaded = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
  return { ...loaded, id: loaded.id || id };
}

/**
 * Strip private server-side fields before sending config to the browser widget.
 */
function toPublicWidgetConfig(config) {
  const { systemPrompt, knowledgeBase, ...publicFields } = config;
  return {
    ...publicFields,
    theme: publicFields.theme || 'dark',
    palette: {
      primaryColor: publicFields.primaryColor || '#6366f1',
      secondaryColor: publicFields.secondaryColor || '#8b5cf6',
      textColor: publicFields.textColor || '#f1f5f9',
      backgroundColor: publicFields.backgroundColor || '#0f172a'
    }
  };
}

/**
 * Build a grounded Gemini system instruction from widget config and optional visitor context.
 */
function buildSystemInstruction(config = {}, pageContext = null) {
  const parts = [];
  parts.push(
    config.systemPrompt ||
      `You are a helpful, concise, friendly AI assistant for ${config.businessName || config.title || 'this website'}.`
  );

  if (config.businessName) {
    parts.push(`Business name: ${config.businessName}`);
  }
  if (config.rating) {
    parts.push(`Customer rating / social proof: ${config.rating}`);
  }
  if (config.contactEmail) {
    parts.push(`Support / contact email: ${config.contactEmail}`);
  }

  const kb = config.knowledgeBase;
  if (kb && typeof kb === 'object') {
    if (kb.description) parts.push(`About the business: ${kb.description}`);
    if (Array.isArray(kb.services) && kb.services.length) {
      parts.push(`Offerings / features:\n${kb.services.map(s => `- ${s}`).join('\n')}`);
    }
    if (kb.pricing) parts.push(`Pricing: ${kb.pricing}`);
    if (kb.hours) parts.push(`Hours: ${kb.hours}`);
    if (Array.isArray(kb.faqs) && kb.faqs.length) {
      const faqText = kb.faqs
        .filter(f => f && f.question && f.answer)
        .map(f => `Q: ${f.question}\nA: ${f.answer}`)
        .join('\n\n');
      if (faqText) parts.push(`Frequently asked questions:\n${faqText}`);
    }
    if (typeof kb.extraNotes === 'string' && kb.extraNotes.trim()) {
      parts.push(`Additional notes:\n${kb.extraNotes.trim()}`);
    }
  }

  if (pageContext && typeof pageContext === 'object') {
    const safeTitle = String(pageContext.title || '').slice(0, 160);
    const safeUrl = String(pageContext.url || '').slice(0, 300);
    if (safeTitle || safeUrl) {
      parts.push(
        `Current page visitor is viewing: ${safeTitle ? `"${safeTitle}"` : ''}${safeUrl ? ` (${safeUrl})` : ''}`
      );
    }
  }

  parts.push(
    'Formatting guidelines: Keep answers crisp and scannable. Use short paragraphs, bullet points, or **bold** emphasis where helpful. Never fabricate policies, prices, or links that are not in the context.'
  );

  return parts.join('\n\n');
}

function saveConfig(rawId, configData) {
  const id = sanitizeConfigId(rawId);
  if (!ID_PATTERN.test(String(rawId || ''))) {
    throw new Error('Invalid config ID. Use lowercase letters, numbers, hyphens, or underscores.');
  }
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }
  const clean = { ...configData, id };
  fs.writeFileSync(path.join(CONFIG_DIR, `${id}.json`), JSON.stringify(clean, null, 2) + '\n', 'utf8');
  return clean;
}

module.exports = {
  CONFIG_DIR,
  sanitizeConfigId,
  listConfigs,
  loadConfig,
  saveConfig,
  toPublicWidgetConfig,
  buildSystemInstruction
};
