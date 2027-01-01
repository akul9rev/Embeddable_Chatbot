#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i += 1;
      } else {
        args[key] = true;
      }
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const rawId = String(args.id || 'my-brand').toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
const id = rawId || 'my-brand';
const name = String(args.name || 'My Brand');
const email = String(args.email || '');
const primary = /^#[0-9a-f]{3,8}$/i.test(String(args.primary || '')) ? args.primary : '#6366f1';
const secondary = /^#[0-9a-f]{3,8}$/i.test(String(args.secondary || '')) ? args.secondary : '#06b6d4';
const theme = args.theme === 'light' ? 'light' : 'dark';
const position = ['bottom-right', 'bottom-left', 'top-right', 'top-left'].includes(args.position)
  ? args.position
  : 'bottom-right';
const rating = String(args.rating || '');
const description = String(args.description || `${name} website assistant powered by Google Gemini.`);
const outPath = path.resolve(process.cwd(), String(args.out || `${id}.json`));

const config = {
  id,
  title: `${name} — Assistant`,
  subtitle: 'Typically replies in seconds',
  businessName: name,
  welcomeMessage: `Hi! Welcome to ${name}. How can I help you today?`,
  placeholder: 'Type your message...',
  position,
  width: 390,
  height: 580,
  borderRadius: 18,
  primaryColor: primary,
  secondaryColor: secondary,
  headerTextColor: '#ffffff',
  theme,
  showTypingIndicator: true,
  showTimestamps: true,
  showSettingsButton: false,
  showLeadCapture: true,
  persistHistory: true,
  enableStreaming: true,
  maxMessages: 60,
  autoExpand: false,
  quickReplies: [
    'What do you offer?',
    'Pricing & plans',
    'Contact support'
  ],
  contactEmail: email,
  rating,
  systemPrompt: `You are a concise, helpful, and friendly AI assistant for ${name}. Answer visitor questions strictly using the provided company context. Never invent prices, policies, or contact details. When unsure, invite the visitor to share their email via the lead form${email ? ` or write to ${email}` : ''}.`,
  knowledgeBase: {
    description,
    services: [],
    pricing: '',
    hours: '24/7 AI support',
    faqs: []
  }
};

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
console.log(`Generated widget config at ${outPath}`);
console.log(`Embed snippet: <script src="https://YOUR-SERVER/embed.js?config=${id}" async></script>`);
