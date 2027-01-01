(function (global) {
  'use strict';

  const DEFAULT_CONFIG = {
    configId: 'default',
    title: 'Chat Assistant',
    subtitle: 'Typically replies in seconds',
    welcomeMessage: 'Hi! How can I help you today?',
    placeholder: 'Type your message...',
    position: 'bottom-right',

    width: 390,
    height: 580,
    borderRadius: 18,

    primaryColor: '#6366f1',
    secondaryColor: '#8b5cf6',
    headerTextColor: '#ffffff',
    theme: 'dark',
    backgroundColor: null,
    surfaceColor: null,
    textColor: null,
    botBubbleColor: null,
    inputBorderColor: null,
    userBubbleColor: null,

    showTypingIndicator: true,
    showTimestamps: true,
    showSettingsButton: false,
    showLeadCapture: true,
    persistHistory: true,
    enableStreaming: true,
    maxMessages: 60,
    autoExpand: false,
    quickReplies: [],

    apiUrl: null,

    onMessageSent: null,
    onMessageReceived: null,
    onWidgetOpen: null,
    onWidgetClose: null,
    onLeadSubmitted: null
  };

  const THEME_TOKENS = {
    dark: {
      backgroundColor: '#111113',
      surfaceColor: '#1c1c1f',
      textColor: '#f4f4f5',
      mutedTextColor: '#a1a1aa',
      botBubbleColor: '#1c1c1f',
      inputBorderColor: '#2e2e32',
      inputBgColor: '#18181b',
      borderColor: 'rgba(255, 255, 255, 0.09)',
      codeBgColor: '#09090b',
      shadow: '0 24px 64px rgba(0, 0, 0, 0.5)'
    },
    light: {
      backgroundColor: '#ffffff',
      surfaceColor: '#fafaf9',
      textColor: '#18181b',
      mutedTextColor: '#71717a',
      botBubbleColor: '#f4f4f2',
      inputBorderColor: '#e4e4e7',
      inputBgColor: '#fafaf9',
      borderColor: 'rgba(24, 24, 27, 0.09)',
      codeBgColor: '#f4f4f5',
      shadow: '0 24px 64px rgba(24, 24, 27, 0.14), 0 2px 8px rgba(24, 24, 27, 0.05)'
    }
  };

  const ICONS = {
    chat: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>',
    close: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
    send: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>',
    settings: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
    mail: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
    copy: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
    sparkle: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12 2l1.8 5.2L19 9l-5.2 1.8L12 16l-1.8-5.2L5 9l5.2-1.8L12 2zM19 15l.9 2.6L22.5 18.5l-2.6.9L19 22l-.9-2.6-2.6-.9 2.6-.9L19 15z"/></svg>'
  };

  function escapeHtml(text) {
    return String(text || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeColor(value, fallback) {
    const str = String(value || '').trim();
    if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(str)) return str;
    if (/^rgba?\([\d\s.,%]+\)$/i.test(str)) return str;
    return fallback;
  }

  function clampNumber(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
  }

  function formatInlineMarkdown(escaped) {
    let out = escaped;
    // Inline code
    out = out.replace(/`([^`\n]+)`/g, '<code class="ec-code-inline">$1</code>');
    // Bold
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    // Italic (avoid breaking snake_case)
    out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
    out = out.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
    // Safe markdown links [label](https://...)
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (match, label, url) => {
      const safeUrl = escapeHtml(url);
      return `<a class="ec-link" href="${safeUrl}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });
    return out;
  }

  function renderMarkdown(rawText) {
    const text = String(rawText || '');
    const segments = text.split(/(```[\s\S]*?```)/g);
    const htmlParts = [];

    for (const seg of segments) {
      if (seg.startsWith('```') && seg.endsWith('```') && seg.length >= 6) {
        const inner = seg.slice(3, -3).replace(/^[a-zA-Z0-9_-]+\n/, '');
        htmlParts.push(`<pre class="ec-code-block"><code>${escapeHtml(inner.trim())}</code></pre>`);
        continue;
      }

      const lines = escapeHtml(seg).split('\n');
      let inUl = false;
      let inOl = false;

      const closeLists = () => {
        if (inUl) {
          htmlParts.push('</ul>');
          inUl = false;
        }
        if (inOl) {
          htmlParts.push('</ol>');
          inOl = false;
        }
      };

      for (const line of lines) {
        const ulMatch = line.match(/^\s*[-*]\s+(.*)$/);
        const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);

        if (ulMatch) {
          if (inOl) {
            htmlParts.push('</ol>');
            inOl = false;
          }
          if (!inUl) {
            htmlParts.push('<ul class="ec-list">');
            inUl = true;
          }
          htmlParts.push(`<li>${formatInlineMarkdown(ulMatch[1])}</li>`);
        } else if (olMatch) {
          if (inUl) {
            htmlParts.push('</ul>');
            inUl = false;
          }
          if (!inOl) {
            htmlParts.push('<ol class="ec-list">');
            inOl = true;
          }
          htmlParts.push(`<li>${formatInlineMarkdown(olMatch[1])}</li>`);
        } else if (!line.trim()) {
          closeLists();
        } else {
          closeLists();
          htmlParts.push(`<p class="ec-p">${formatInlineMarkdown(line)}</p>`);
        }
      }
      closeLists();
    }

    return htmlParts.join('');
  }

  function detectDefaultApiUrl() {
    if (global.location.protocol === 'http:' || global.location.protocol === 'https:') {
      if (global.location.hostname === 'localhost' || global.location.hostname === '127.0.0.1') {
        return global.location.port === '3000'
          ? `${global.location.origin}/api`
          : 'http://localhost:3000/api';
      }
      return `${global.location.origin}/api`;
    }
    return 'http://localhost:3000/api';
  }

  function safeStorageGet(key) {
    try {
      return global.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function safeStorageSet(key, value) {
    try {
      global.localStorage.setItem(key, value);
    } catch {
      // Ignore storage quota or privacy-mode errors
    }
  }

  function safeStorageRemove(key) {
    try {
      global.localStorage.removeItem(key);
    } catch {
      // Ignore
    }
  }

  class EmbeddableChatbot {
    constructor(config = {}) {
      this.config = this.normalizeConfig({ ...DEFAULT_CONFIG, ...config });
      this.isOpen = false;
      this.isSending = false;
      this.activePanel = null; // 'settings' | 'lead' | null
      this.openedAt = 0;
      this.messages = [];
      this.storagePrefix = `ec_v2_${this.config.configId}`;
      this.sessionId = this.loadOrCreateSessionId();
      this.boundOutsideClick = this.handleOutsideClick.bind(this);
      this.boundKeydown = this.handleKeydown.bind(this);

      this.init();
    }

    normalizeConfig(raw) {
      const cfg = { ...raw };
      cfg.width = clampNumber(cfg.width, 300, 520, 390);
      cfg.height = clampNumber(cfg.height, 400, 760, 580);
      cfg.borderRadius = clampNumber(cfg.borderRadius, 8, 28, 18);
      cfg.primaryColor = sanitizeColor(cfg.primaryColor, '#6366f1');
      cfg.secondaryColor = sanitizeColor(cfg.secondaryColor, '#8b5cf6');
      cfg.headerTextColor = sanitizeColor(cfg.headerTextColor, '#ffffff');
      cfg.theme = cfg.theme === 'light' ? 'light' : 'dark';
      cfg.apiUrl = (cfg.apiUrl || detectDefaultApiUrl()).replace(/\/+$/, '');
      if (!['bottom-right', 'bottom-left', 'top-right', 'top-left'].includes(cfg.position)) {
        cfg.position = 'bottom-right';
      }
      if (!Array.isArray(cfg.quickReplies)) {
        cfg.quickReplies = [];
      }
      return cfg;
    }

    getTokens() {
      const base = THEME_TOKENS[this.config.theme] || THEME_TOKENS.dark;
      return {
        backgroundColor: sanitizeColor(this.config.backgroundColor, base.backgroundColor),
        surfaceColor: sanitizeColor(this.config.surfaceColor, base.surfaceColor),
        textColor: sanitizeColor(this.config.textColor, base.textColor),
        mutedTextColor: base.mutedTextColor,
        botBubbleColor: sanitizeColor(this.config.botBubbleColor, base.botBubbleColor),
        inputBorderColor: sanitizeColor(this.config.inputBorderColor, base.inputBorderColor),
        inputBgColor: base.inputBgColor,
        borderColor: base.borderColor,
        codeBgColor: base.codeBgColor,
        shadow: base.shadow,
        userBubbleColor: sanitizeColor(this.config.userBubbleColor, this.config.primaryColor)
      };
    }

    init() {
      // Remove any existing instance container first
      const existing = document.getElementById('embeddable-chatbot-host');
      if (existing) existing.remove();

      this.host = document.createElement('div');
      this.host.id = 'embeddable-chatbot-host';
      this.shadow = this.host.attachShadow({ mode: 'open' });

      this.render();
      document.body.appendChild(this.host);
      this.cacheElements();
      this.bindEvents();
      this.applyThemeVariables();
      this.restoreOrWelcome();

      if (this.config.autoExpand) {
        setTimeout(() => this.open(), 350);
      }
    }

    getStyles() {
      return `
        :host {
          all: initial;
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif;
          --ec-primary: #6366f1;
          --ec-secondary: #8b5cf6;
          --ec-header-text: #ffffff;
          --ec-bg: #0f172a;
          --ec-surface: #1e293b;
          --ec-text: #f1f5f9;
          --ec-muted: #94a3b8;
          --ec-bot-bg: #1e293b;
          --ec-user-bg: #6366f1;
          --ec-input-border: #334155;
          --ec-input-bg: #0b1120;
          --ec-border: rgba(148, 163, 184, 0.16);
          --ec-code-bg: #0b1120;
          --ec-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
          --ec-radius: 18px;
          --ec-width: 390px;
          --ec-height: 580px;
        }

        *, *::before, *::after {
          box-sizing: border-box;
        }

        .ec-bubble {
          position: fixed;
          z-index: 2147483000;
          width: 60px;
          height: 60px;
          border: none;
          border-radius: 50%;
          background: linear-gradient(135deg, var(--ec-primary), var(--ec-secondary));
          color: var(--ec-header-text);
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(255,255,255,0.12) inset;
          transition: transform 0.22s cubic-bezier(0.34, 1.56, 0.64, 1), box-shadow 0.22s ease, opacity 0.2s ease;
        }

        .ec-bubble:hover {
          transform: scale(1.08) translateY(-2px);
          box-shadow: 0 16px 38px rgba(0, 0, 0, 0.42);
        }

        .ec-bubble:focus-visible {
          outline: 3px solid var(--ec-secondary);
          outline-offset: 3px;
        }

        .ec-bubble.ec-hidden {
          opacity: 0;
          pointer-events: none;
          transform: scale(0.75);
        }

        .ec-pos-bottom-right { bottom: 22px; right: 22px; }
        .ec-pos-bottom-left  { bottom: 22px; left: 22px; }
        .ec-pos-top-right    { top: 22px; right: 22px; }
        .ec-pos-top-left     { top: 22px; left: 22px; }

        .ec-window {
          position: fixed;
          z-index: 2147483001;
          width: var(--ec-width);
          height: var(--ec-height);
          max-width: calc(100vw - 24px);
          max-height: calc(100vh - 36px);
          border-radius: var(--ec-radius);
          background: var(--ec-bg);
          color: var(--ec-text);
          border: 1px solid var(--ec-border);
          box-shadow: var(--ec-shadow);
          display: flex;
          flex-direction: column;
          overflow: hidden;
          opacity: 0;
          pointer-events: none;
          transform: translateY(16px) scale(0.96);
          transition: opacity 0.22s ease, transform 0.24s cubic-bezier(0.16, 1, 0.3, 1);
        }

        .ec-window.ec-open {
          opacity: 1;
          pointer-events: auto;
          transform: translateY(0) scale(1);
        }

        .ec-header {
          background: linear-gradient(135deg, var(--ec-primary), var(--ec-secondary));
          color: var(--ec-header-text);
          padding: 14px 16px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-shrink: 0;
        }

        .ec-header-info {
          display: flex;
          align-items: center;
          gap: 10px;
          min-width: 0;
        }

        .ec-avatar {
          width: 34px;
          height: 34px;
          border-radius: 10px;
          background: rgba(255, 255, 255, 0.18);
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }

        .ec-title-wrap {
          min-width: 0;
        }

        .ec-title {
          font-size: 14.5px;
          font-weight: 650;
          line-height: 1.25;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        .ec-subtitle {
          font-size: 11.5px;
          opacity: 0.88;
          display: flex;
          align-items: center;
          gap: 5px;
          margin-top: 1px;
        }

        .ec-status-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: #4ade80;
          box-shadow: 0 0 0 2px rgba(74, 222, 128, 0.25);
          flex-shrink: 0;
        }

        .ec-header-actions {
          display: flex;
          align-items: center;
          gap: 4px;
          flex-shrink: 0;
        }

        .ec-icon-btn {
          background: rgba(255, 255, 255, 0.12);
          border: none;
          color: var(--ec-header-text);
          width: 30px;
          height: 30px;
          border-radius: 8px;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: background 0.18s ease, transform 0.15s ease;
        }

        .ec-icon-btn:hover {
          background: rgba(255, 255, 255, 0.24);
        }

        .ec-icon-btn:active {
          transform: scale(0.94);
        }

        .ec-icon-btn.ec-active {
          background: rgba(255, 255, 255, 0.3);
        }

        .ec-panel {
          background: var(--ec-surface);
          border-bottom: 1px solid var(--ec-border);
          padding: 14px 16px;
          display: none;
          flex-shrink: 0;
          max-height: 290px;
          overflow-y: auto;
        }

        .ec-panel.ec-visible {
          display: block;
        }

        .ec-panel-title {
          margin: 0 0 12px;
          font-size: 13px;
          font-weight: 650;
          color: var(--ec-text);
          display: flex;
          justify-content: space-between;
          align-items: center;
        }

        .ec-grid {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 10px;
        }

        .ec-field {
          display: flex;
          flex-direction: column;
          gap: 4px;
        }

        .ec-full {
          grid-column: 1 / -1;
        }

        .ec-field label {
          font-size: 11px;
          color: var(--ec-muted);
          font-weight: 500;
        }

        .ec-field input,
        .ec-field select,
        .ec-field textarea {
          width: 100%;
          border: 1px solid var(--ec-input-border);
          background: var(--ec-input-bg);
          color: var(--ec-text);
          border-radius: 8px;
          padding: 7px 9px;
          font-size: 12.5px;
          font-family: inherit;
          outline: none;
        }

        .ec-field input[type="color"] {
          height: 32px;
          padding: 2px;
          cursor: pointer;
        }

        .ec-field input:focus,
        .ec-field select:focus,
        .ec-field textarea:focus {
          border-color: var(--ec-primary);
        }

        .ec-panel-actions {
          margin-top: 12px;
          display: flex;
          gap: 8px;
          justify-content: flex-end;
        }

        .ec-btn {
          border: none;
          border-radius: 8px;
          padding: 7px 14px;
          font-size: 12.5px;
          font-weight: 600;
          cursor: pointer;
          font-family: inherit;
          transition: opacity 0.16s ease, transform 0.12s ease;
        }

        .ec-btn:hover { opacity: 0.92; }
        .ec-btn:active { transform: scale(0.97); }

        .ec-btn-primary {
          background: linear-gradient(135deg, var(--ec-primary), var(--ec-secondary));
          color: var(--ec-header-text);
        }

        .ec-btn-ghost {
          background: transparent;
          color: var(--ec-muted);
          border: 1px solid var(--ec-input-border);
        }

        .ec-lead-status {
          font-size: 12px;
          margin-top: 8px;
          line-height: 1.4;
        }

        .ec-lead-status.ec-ok { color: #4ade80; }
        .ec-lead-status.ec-err { color: #f87171; }

        .ec-messages {
          flex: 1;
          overflow-y: auto;
          padding: 16px 14px;
          display: flex;
          flex-direction: column;
          gap: 12px;
          background: var(--ec-bg);
          scroll-behavior: smooth;
          transition: opacity 0.18s ease;
        }

        .ec-messages.ec-dimmed {
          opacity: 0.25;
          pointer-events: none;
        }

        .ec-messages::-webkit-scrollbar {
          width: 6px;
        }

        .ec-messages::-webkit-scrollbar-track {
          background: transparent;
        }

        .ec-messages::-webkit-scrollbar-thumb {
          background: rgba(148, 163, 184, 0.28);
          border-radius: 99px;
        }

        .ec-messages::-webkit-scrollbar-thumb:hover {
          background: rgba(148, 163, 184, 0.45);
        }

        .ec-msg-row {
          display: flex;
          flex-direction: column;
          max-width: 86%;
          animation: ecFadeIn 0.2s ease;
        }

        .ec-msg-row.ec-user {
          align-self: flex-end;
          align-items: flex-end;
        }

        .ec-msg-row.ec-bot {
          align-self: flex-start;
          align-items: flex-start;
        }

        @keyframes ecFadeIn {
          from { opacity: 0; transform: translateY(6px); }
          to   { opacity: 1; transform: translateY(0); }
        }

        .ec-msg-bubble {
          padding: 10px 13px;
          border-radius: 14px;
          font-size: 13.75px;
          line-height: 1.5;
          word-wrap: break-word;
          overflow-wrap: anywhere;
          position: relative;
        }

        .ec-msg-row.ec-user .ec-msg-bubble {
          background: linear-gradient(135deg, var(--ec-user-bg), var(--ec-secondary));
          color: #ffffff;
          border-bottom-right-radius: 4px;
        }

        .ec-msg-row.ec-bot .ec-msg-bubble {
          background: var(--ec-bot-bg);
          color: var(--ec-text);
          border: 1px solid var(--ec-border);
          border-bottom-left-radius: 4px;
        }

        .ec-msg-row.ec-error .ec-msg-bubble {
          border-color: rgba(248, 113, 113, 0.4);
          background: rgba(248, 113, 113, 0.1);
        }

        .ec-p {
          margin: 0 0 6px;
        }

        .ec-p:last-child {
          margin-bottom: 0;
        }

        .ec-list {
          margin: 4px 0 6px;
          padding-left: 18px;
        }

        .ec-list:last-child {
          margin-bottom: 0;
        }

        .ec-list li {
          margin: 3px 0;
        }

        .ec-code-inline {
          background: var(--ec-code-bg);
          padding: 1px 5px;
          border-radius: 5px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-size: 12.2px;
        }

        .ec-code-block {
          background: var(--ec-code-bg);
          border: 1px solid var(--ec-border);
          border-radius: 8px;
          padding: 9px 11px;
          margin: 6px 0;
          overflow-x: auto;
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-size: 12px;
          line-height: 1.45;
        }

        .ec-link {
          color: #818cf8;
          text-decoration: underline;
          text-underline-offset: 2px;
        }

        .ec-msg-meta {
          display: flex;
          align-items: center;
          gap: 8px;
          margin-top: 4px;
          padding: 0 2px;
          font-size: 10.5px;
          color: var(--ec-muted);
        }

        .ec-copy-btn {
          background: none;
          border: none;
          color: var(--ec-muted);
          cursor: pointer;
          padding: 1px 3px;
          border-radius: 4px;
          display: inline-flex;
          align-items: center;
          gap: 3px;
          font-size: 10.5px;
          opacity: 0;
          transition: opacity 0.15s ease, color 0.15s ease;
        }

        .ec-msg-row:hover .ec-copy-btn,
        .ec-copy-btn:focus-visible {
          opacity: 1;
        }

        .ec-copy-btn:hover {
          color: var(--ec-text);
        }

        .ec-quick-replies {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          margin-top: 2px;
        }

        .ec-chip {
          border: 1px solid var(--ec-input-border);
          background: var(--ec-surface);
          color: var(--ec-text);
          border-radius: 999px;
          padding: 6px 11px;
          font-size: 12px;
          font-family: inherit;
          cursor: pointer;
          transition: border-color 0.15s ease, background 0.15s ease, transform 0.12s ease;
        }

        .ec-chip:hover {
          border-color: var(--ec-primary);
          transform: translateY(-1px);
        }

        .ec-typing {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 10px 14px;
          background: var(--ec-bot-bg);
          border: 1px solid var(--ec-border);
          border-radius: 14px;
          border-bottom-left-radius: 4px;
          align-self: flex-start;
        }

        .ec-typing span {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: var(--ec-muted);
          animation: ecBounce 1.2s infinite ease-in-out;
        }

        .ec-typing span:nth-child(2) { animation-delay: 0.16s; }
        .ec-typing span:nth-child(3) { animation-delay: 0.32s; }

        @keyframes ecBounce {
          0%, 80%, 100% { transform: scale(0.7); opacity: 0.45; }
          40% { transform: scale(1); opacity: 1; }
        }

        .ec-composer {
          padding: 12px;
          border-top: 1px solid var(--ec-border);
          background: var(--ec-bg);
          flex-shrink: 0;
        }

        .ec-input-wrap {
          display: flex;
          align-items: flex-end;
          gap: 8px;
          background: var(--ec-input-bg);
          border: 1px solid var(--ec-input-border);
          border-radius: 14px;
          padding: 6px 6px 6px 12px;
          transition: border-color 0.15s ease, box-shadow 0.15s ease;
        }

        .ec-input-wrap:focus-within {
          border-color: var(--ec-primary);
          box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.18);
        }

        .ec-input {
          flex: 1;
          border: none;
          background: transparent;
          color: var(--ec-text);
          font-family: inherit;
          font-size: 13.75px;
          line-height: 1.4;
          resize: none;
          outline: none;
          max-height: 110px;
          padding: 5px 0;
        }

        .ec-input::placeholder {
          color: var(--ec-muted);
        }

        .ec-send-btn {
          width: 36px;
          height: 36px;
          border: none;
          border-radius: 10px;
          background: linear-gradient(135deg, var(--ec-primary), var(--ec-secondary));
          color: var(--ec-header-text);
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          transition: opacity 0.15s ease, transform 0.15s ease;
        }

        .ec-send-btn:hover:not(:disabled) {
          transform: scale(1.05);
        }

        .ec-send-btn:disabled {
          opacity: 0.45;
          cursor: not-allowed;
        }

        .ec-footer-note {
          text-align: center;
          font-size: 10.5px;
          color: var(--ec-muted);
          margin-top: 7px;
          opacity: 0.78;
        }

        @media (max-width: 480px) {
          .ec-window {
            inset: 0 !important;
            width: 100vw !important;
            height: 100dvh !important;
            max-width: 100vw !important;
            max-height: 100dvh !important;
            border-radius: 0 !important;
            border: none !important;
          }
          .ec-bubble {
            bottom: 16px !important;
            right: 16px !important;
          }
        }

        @media (prefers-reduced-motion: reduce) {
          *, *::before, *::after {
            animation: none !important;
            transition: none !important;
          }
        }
      `;
    }

    render() {
      const cfg = this.config;
      const posClass = `ec-pos-${cfg.position}`;

      this.shadow.innerHTML = `
        <style>${this.getStyles()}</style>

        <button class="ec-bubble ${posClass}" id="ec-bubble" type="button" aria-label="Open chat">
          ${ICONS.chat}
        </button>

        <section class="ec-window ${posClass}" id="ec-window" role="dialog" aria-label="${escapeHtml(cfg.title)}" aria-hidden="true">
          <header class="ec-header">
            <div class="ec-header-info">
              <div class="ec-avatar" aria-hidden="true">${ICONS.sparkle}</div>
              <div class="ec-title-wrap">
                <div class="ec-title" id="ec-title">${escapeHtml(cfg.title)}</div>
                <div class="ec-subtitle">
                  <span class="ec-status-dot" aria-hidden="true"></span>
                  <span id="ec-subtitle">${escapeHtml(cfg.subtitle)}</span>
                </div>
              </div>
            </div>
            <div class="ec-header-actions">
              ${cfg.showLeadCapture ? `<button class="ec-icon-btn" id="ec-lead-btn" type="button" title="Leave a message" aria-label="Leave a message">${ICONS.mail}</button>` : ''}
              <button class="ec-icon-btn" id="ec-clear-btn" type="button" title="Clear conversation" aria-label="Clear conversation">${ICONS.trash}</button>
              ${cfg.showSettingsButton ? `<button class="ec-icon-btn" id="ec-settings-btn" type="button" title="Customize widget" aria-label="Customize widget">${ICONS.settings}</button>` : ''}
              <button class="ec-icon-btn" id="ec-close-btn" type="button" title="Close chat" aria-label="Close chat">${ICONS.close}</button>
            </div>
          </header>

          <!-- Lead capture panel -->
          <div class="ec-panel" id="ec-lead-panel">
            <div class="ec-panel-title">
              <span>Leave your details</span>
              <button class="ec-btn ec-btn-ghost" type="button" id="ec-lead-close" style="padding:2px 8px;font-size:11px;">Back</button>
            </div>
            <form id="ec-lead-form" class="ec-grid">
              <div class="ec-field">
                <label for="ec-lead-name">Name</label>
                <input id="ec-lead-name" type="text" placeholder="Your name" maxlength="120" />
              </div>
              <div class="ec-field">
                <label for="ec-lead-email">Email *</label>
                <input id="ec-lead-email" type="email" placeholder="you@company.com" required maxlength="200" />
              </div>
              <div class="ec-field ec-full">
                <label for="ec-lead-msg">How can we help?</label>
                <textarea id="ec-lead-msg" rows="2" placeholder="Tell us what you need..." maxlength="2000"></textarea>
              </div>
              <div class="ec-full ec-panel-actions" style="margin-top:4px;justify-content:stretch;">
                <button class="ec-btn ec-btn-primary" type="submit" id="ec-lead-submit" style="width:100%;padding:9px 14px;">Send Details</button>
              </div>
            </form>
            <div class="ec-lead-status" id="ec-lead-status" role="status"></div>
          </div>

          <!-- Settings customizer panel -->
          <div class="ec-panel" id="ec-settings-panel">
            <div class="ec-panel-title">
              <span>Customize Widget</span>
              <button class="ec-btn ec-btn-ghost" type="button" id="ec-settings-reset" style="padding:2px 8px;font-size:11px;">Reset</button>
            </div>
            <div class="ec-grid">
              <div class="ec-field ec-full">
                <label for="ec-set-title">Title</label>
                <input id="ec-set-title" type="text" value="${escapeHtml(cfg.title)}" />
              </div>
              <div class="ec-field">
                <label for="ec-set-primary">Primary Color</label>
                <input id="ec-set-primary" type="color" value="${escapeHtml(cfg.primaryColor)}" />
              </div>
              <div class="ec-field">
                <label for="ec-set-secondary">Secondary Color</label>
                <input id="ec-set-secondary" type="color" value="${escapeHtml(cfg.secondaryColor)}" />
              </div>
              <div class="ec-field">
                <label for="ec-set-theme">Theme</label>
                <select id="ec-set-theme">
                  <option value="dark" ${cfg.theme === 'dark' ? 'selected' : ''}>Dark</option>
                  <option value="light" ${cfg.theme === 'light' ? 'selected' : ''}>Light</option>
                </select>
              </div>
              <div class="ec-field">
                <label for="ec-set-position">Position</label>
                <select id="ec-set-position">
                  <option value="bottom-right" ${cfg.position === 'bottom-right' ? 'selected' : ''}>Bottom Right</option>
                  <option value="bottom-left" ${cfg.position === 'bottom-left' ? 'selected' : ''}>Bottom Left</option>
                  <option value="top-right" ${cfg.position === 'top-right' ? 'selected' : ''}>Top Right</option>
                  <option value="top-left" ${cfg.position === 'top-left' ? 'selected' : ''}>Top Left</option>
                </select>
              </div>
              <div class="ec-field">
                <label for="ec-set-width">Width (px)</label>
                <input id="ec-set-width" type="number" min="300" max="520" value="${cfg.width}" />
              </div>
              <div class="ec-field">
                <label for="ec-set-height">Height (px)</label>
                <input id="ec-set-height" type="number" min="400" max="760" value="${cfg.height}" />
              </div>
              <div class="ec-field ec-full">
                <label for="ec-set-radius">Corner Radius (px)</label>
                <input id="ec-set-radius" type="number" min="8" max="28" value="${cfg.borderRadius}" />
              </div>
            </div>
            <div class="ec-panel-actions">
              <button class="ec-btn ec-btn-ghost" type="button" id="ec-settings-cancel">Cancel</button>
              <button class="ec-btn ec-btn-primary" type="button" id="ec-settings-apply">Apply</button>
            </div>
          </div>

          <div class="ec-messages" id="ec-messages" aria-live="polite"></div>

          <div class="ec-composer">
            <div class="ec-input-wrap">
              <textarea
                id="ec-input"
                class="ec-input"
                rows="1"
                placeholder="${escapeHtml(cfg.placeholder)}"
                aria-label="Message input"
              ></textarea>
              <button class="ec-send-btn" id="ec-send-btn" type="button" aria-label="Send message">
                ${ICONS.send}
              </button>
            </div>
            <div class="ec-footer-note">Powered by Gemini</div>
          </div>
        </section>
      `;
    }

    cacheElements() {
      const $ = id => this.shadow.getElementById(id);
      this.bubble = $('ec-bubble');
      this.chatWindow = $('ec-window');
      this.titleEl = $('ec-title');
      this.subtitleEl = $('ec-subtitle');
      this.messagesEl = $('ec-messages');
      this.input = $('ec-input');
      this.sendBtn = $('ec-send-btn');
      this.closeBtn = $('ec-close-btn');
      this.clearBtn = $('ec-clear-btn');
      this.settingsBtn = $('ec-settings-btn');
      this.settingsPanel = $('ec-settings-panel');
      this.leadBtn = $('ec-lead-btn');
      this.leadPanel = $('ec-lead-panel');
      this.leadForm = $('ec-lead-form');
      this.leadStatus = $('ec-lead-status');
    }

    bindEvents() {
      this.bubble.addEventListener('click', () => this.toggle());
      this.closeBtn.addEventListener('click', () => this.close());
      this.sendBtn.addEventListener('click', () => this.sendMessage());
      this.clearBtn.addEventListener('click', () => this.clearMessages());

      if (this.settingsBtn) {
        this.settingsBtn.addEventListener('click', () => this.togglePanel('settings'));
        this.shadow.getElementById('ec-settings-apply').addEventListener('click', () => this.applySettingsFromPanel());
        this.shadow.getElementById('ec-settings-cancel').addEventListener('click', () => this.togglePanel(null));
        this.shadow.getElementById('ec-settings-reset').addEventListener('click', () => this.resetSettings());
      }

      if (this.leadBtn) {
        this.leadBtn.addEventListener('click', () => this.togglePanel('lead'));
        this.shadow.getElementById('ec-lead-close').addEventListener('click', () => this.togglePanel(null));
        this.leadForm.addEventListener('submit', e => this.handleLeadSubmit(e));
      }

      this.input.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          this.sendMessage();
        }
      });

      this.input.addEventListener('input', () => {
        this.input.style.height = 'auto';
        this.input.style.height = `${Math.min(this.input.scrollHeight, 110)}px`;
      });

      document.addEventListener('click', this.boundOutsideClick);
      document.addEventListener('keydown', this.boundKeydown);
    }

    handleOutsideClick(event) {
      if (!this.isOpen) return;
      // Ignore the same click gesture that just opened the widget from an external button
      if (performance.now() - this.openedAt < 120) return;
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      if (path.includes(this.host) || this.host.contains(event.target)) return;
      if (event.target && typeof event.target.closest === 'function' && event.target.closest('[data-ec-keep-open]')) return;
      this.close();
    }

    handleKeydown(event) {
      if (event.key === 'Escape' && this.isOpen) {
        this.close();
      }
    }

    applyThemeVariables() {
      const t = this.getTokens();
      const s = this.host.style;
      s.setProperty('--ec-primary', this.config.primaryColor);
      s.setProperty('--ec-secondary', this.config.secondaryColor);
      s.setProperty('--ec-header-text', this.config.headerTextColor);
      s.setProperty('--ec-bg', t.backgroundColor);
      s.setProperty('--ec-surface', t.surfaceColor);
      s.setProperty('--ec-text', t.textColor);
      s.setProperty('--ec-muted', t.mutedTextColor);
      s.setProperty('--ec-bot-bg', t.botBubbleColor);
      s.setProperty('--ec-user-bg', t.userBubbleColor);
      s.setProperty('--ec-input-border', t.inputBorderColor);
      s.setProperty('--ec-input-bg', t.inputBgColor);
      s.setProperty('--ec-border', t.borderColor);
      s.setProperty('--ec-code-bg', t.codeBgColor);
      s.setProperty('--ec-shadow', t.shadow);
      s.setProperty('--ec-radius', `${this.config.borderRadius}px`);
      s.setProperty('--ec-width', `${this.config.width}px`);
      s.setProperty('--ec-height', `${this.config.height}px`);

      const posClasses = ['ec-pos-bottom-right', 'ec-pos-bottom-left', 'ec-pos-top-right', 'ec-pos-top-left'];
      this.bubble.classList.remove(...posClasses);
      this.chatWindow.classList.remove(...posClasses);
      const nextPos = `ec-pos-${this.config.position}`;
      this.bubble.classList.add(nextPos);
      this.chatWindow.classList.add(nextPos);

      if (this.titleEl) this.titleEl.textContent = this.config.title;
      if (this.subtitleEl) this.subtitleEl.textContent = this.config.subtitle;
    }

    loadOrCreateSessionId() {
      if (this.config.persistHistory) {
        const stored = safeStorageGet(`${this.storagePrefix}_session`);
        if (stored && /^[a-zA-Z0-9_-]{6,128}$/.test(stored)) return stored;
      }
      let id;
      if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
        const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
        id = 'session_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      } else {
        id = 'session_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
      }
      if (this.config.persistHistory) {
        safeStorageSet(`${this.storagePrefix}_session`, id);
      }
      return id;
    }

    saveMessages() {
      if (!this.config.persistHistory) return;
      const trimmed = this.messages.slice(-this.config.maxMessages);
      safeStorageSet(`${this.storagePrefix}_messages`, JSON.stringify(trimmed));
    }

    restoreOrWelcome() {
      // Restore saved appearance overrides if user used customizer
      const savedPrefs = safeStorageGet(`${this.storagePrefix}_prefs`);
      if (savedPrefs) {
        try {
          const parsed = JSON.parse(savedPrefs);
          this.config = this.normalizeConfig({ ...this.config, ...parsed });
          this.applyThemeVariables();
        } catch {
          // ignore invalid JSON
        }
      }

      if (this.config.persistHistory) {
        const raw = safeStorageGet(`${this.storagePrefix}_messages`);
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length > 0) {
              this.messages = parsed.slice(-this.config.maxMessages);
              this.messages.forEach(m => this.appendMessageElement(m));
              if (this.messages.length === 1 && this.messages[0].role === 'bot') {
                this.renderQuickReplies();
              }
              this.scrollToBottom();
              return;
            }
          } catch {
            // ignore corrupted storage
          }
        }
      }

      this.addWelcomeMessage();
    }

    addWelcomeMessage() {
      const msg = this.createMessageRecord('bot', this.config.welcomeMessage);
      this.messages.push(msg);
      this.appendMessageElement(msg);
      this.renderQuickReplies();
      this.saveMessages();
    }

    renderQuickReplies() {
      const existing = this.messagesEl.querySelector('.ec-quick-replies');
      if (existing) existing.remove();
      if (!this.config.quickReplies.length) return;

      const wrap = document.createElement('div');
      wrap.className = 'ec-quick-replies';
      for (const label of this.config.quickReplies.slice(0, 6)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ec-chip';
        chip.textContent = String(label);
        chip.addEventListener('click', () => this.sendMessage(String(label)));
        wrap.appendChild(chip);
      }
      this.messagesEl.appendChild(wrap);
      this.scrollToBottom();
    }

    createMessageRecord(role, content, isError = false) {
      return {
        id: 'm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
        role,
        content,
        isError,
        timestamp: new Date().toISOString()
      };
    }

    appendMessageElement(message) {
      const row = document.createElement('div');
      row.className = `ec-msg-row ${message.role === 'user' ? 'ec-user' : 'ec-bot'}${message.isError ? ' ec-error' : ''}`;
      row.dataset.id = message.id;

      const bubble = document.createElement('div');
      bubble.className = 'ec-msg-bubble';
      if (message.role === 'user') {
        bubble.textContent = message.content;
      } else {
        bubble.innerHTML = renderMarkdown(message.content);
      }
      row.appendChild(bubble);

      const meta = document.createElement('div');
      meta.className = 'ec-msg-meta';
      if (this.config.showTimestamps) {
        const timeEl = document.createElement('span');
        const date = new Date(message.timestamp);
        timeEl.textContent = Number.isNaN(date.getTime())
          ? ''
          : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        meta.appendChild(timeEl);
      }

      if (message.role === 'bot' && !message.isError) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'ec-copy-btn';
        copyBtn.innerHTML = `${ICONS.copy}<span>Copy</span>`;
        copyBtn.addEventListener('click', () => {
          if (navigator.clipboard) {
            navigator.clipboard.writeText(bubble.innerText || message.content).then(() => {
              copyBtn.innerHTML = `${ICONS.check}<span>Copied</span>`;
              setTimeout(() => {
                copyBtn.innerHTML = `${ICONS.copy}<span>Copy</span>`;
              }, 1600);
            }).catch(() => {});
          }
        });
        meta.appendChild(copyBtn);
      }

      row.appendChild(meta);
      this.messagesEl.appendChild(row);
      return { row, bubble };
    }

    showTyping() {
      this.hideTyping();
      if (!this.config.showTypingIndicator) return;
      const el = document.createElement('div');
      el.className = 'ec-typing';
      el.id = 'ec-typing-el';
      el.setAttribute('aria-label', 'Assistant is typing');
      el.innerHTML = '<span></span><span></span><span></span>';
      this.messagesEl.appendChild(el);
      this.scrollToBottom();
    }

    hideTyping() {
      const el = this.shadow.getElementById('ec-typing-el');
      if (el) el.remove();
    }

    scrollToBottom() {
      this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    }

    togglePanel(panelName) {
      const next = this.activePanel === panelName ? null : panelName;
      this.activePanel = next;

      if (this.settingsPanel) {
        this.settingsPanel.classList.toggle('ec-visible', next === 'settings');
      }
      if (this.settingsBtn) {
        this.settingsBtn.classList.toggle('ec-active', next === 'settings');
      }
      if (this.leadPanel) {
        this.leadPanel.classList.toggle('ec-visible', next === 'lead');
      }
      if (this.leadBtn) {
        this.leadBtn.classList.toggle('ec-active', next === 'lead');
      }
      if (this.messagesEl) {
        this.messagesEl.classList.toggle('ec-dimmed', Boolean(next));
      }
    }

    openLeadForm() {
      if (!this.isOpen) this.open();
      if (this.leadPanel) this.togglePanel('lead');
    }

    closeLeadForm() {
      if (this.activePanel === 'lead') this.togglePanel(null);
    }

    async handleLeadSubmit(event) {
      event.preventDefault();
      const name = this.shadow.getElementById('ec-lead-name').value.trim();
      const email = this.shadow.getElementById('ec-lead-email').value.trim();
      const message = this.shadow.getElementById('ec-lead-msg').value.trim();
      const submitBtn = this.shadow.getElementById('ec-lead-submit');

      this.leadStatus.textContent = '';
      this.leadStatus.className = 'ec-lead-status';
      submitBtn.disabled = true;

      try {
        const res = await fetch(`${this.config.apiUrl}/leads`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            email,
            message,
            configId: this.config.configId,
            sessionId: this.sessionId,
            pageUrl: global.location.href
          })
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || 'Could not submit details.');
        }

        this.leadStatus.textContent = data.message || 'Thanks! We received your message.';
        this.leadStatus.className = 'ec-lead-status ec-ok';
        this.leadForm.reset();

        if (typeof this.config.onLeadSubmitted === 'function') {
          this.config.onLeadSubmitted({ name, email, message, leadId: data.leadId });
        }

        setTimeout(() => {
          this.closeLeadForm();
          const confirmMsg = this.createMessageRecord('bot', `Thanks **${name || 'there'}**! Our team received your note and will reply to **${email}** soon.`);
          this.messages.push(confirmMsg);
          this.appendMessageElement(confirmMsg);
          this.saveMessages();
          this.scrollToBottom();
        }, 900);
      } catch (err) {
        this.leadStatus.textContent = err.message || 'Network error. Please try again.';
        this.leadStatus.className = 'ec-lead-status ec-err';
      } finally {
        submitBtn.disabled = false;
      }
    }

    async sendMessage(overrideText) {
      if (this.isSending) return;
      const text = String(overrideText !== undefined ? overrideText : this.input.value).trim();
      if (!text) return;

      // Remove starter chips once user begins chatting
      const chips = this.messagesEl.querySelector('.ec-quick-replies');
      if (chips) chips.remove();

      if (overrideText === undefined) {
        this.input.value = '';
        this.input.style.height = 'auto';
      }

      this.isSending = true;
      this.sendBtn.disabled = true;

      const userMsg = this.createMessageRecord('user', text);
      this.messages.push(userMsg);
      this.appendMessageElement(userMsg);
      this.saveMessages();
      this.scrollToBottom();

      if (typeof this.config.onMessageSent === 'function') {
        this.config.onMessageSent(text);
      }

      this.showTyping();

      try {
        let replyText;
        if (this.config.enableStreaming && typeof ReadableStream !== 'undefined') {
          replyText = await this.sendStreaming(text);
        } else {
          replyText = await this.sendStandard(text);
        }

        if (typeof this.config.onMessageReceived === 'function') {
          this.config.onMessageReceived(replyText);
        }
      } catch (error) {
        this.hideTyping();
        const errMsg = this.createMessageRecord(
          'bot',
          error.message || 'Could not reach the chat server. Make sure the backend is running and try again.',
          true
        );
        this.messages.push(errMsg);
        this.appendMessageElement(errMsg);
        this.saveMessages();
        this.scrollToBottom();
      } finally {
        this.isSending = false;
        this.sendBtn.disabled = false;
        if (this.isOpen) this.input.focus();
      }
    }

    getRequestPayload(message) {
      return {
        message,
        sessionId: this.sessionId,
        configId: this.config.configId,
        pageContext: {
          title: document.title || '',
          url: global.location.href || ''
        }
      };
    }

    async sendStandard(message) {
      const response = await fetch(`${this.config.apiUrl}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this.getRequestPayload(message))
      });

      const data = await response.json().catch(() => ({}));
      this.hideTyping();

      if (!response.ok) {
        if (data.fallback) {
          const botMsg = this.createMessageRecord('bot', data.fallback);
          this.messages.push(botMsg);
          this.appendMessageElement(botMsg);
          this.saveMessages();
          this.scrollToBottom();
          return data.fallback;
        }
        throw new Error(data.error || `Request failed (${response.status})`);
      }

      const reply = data.response || 'No response received.';
      const botMsg = this.createMessageRecord('bot', reply);
      this.messages.push(botMsg);
      this.appendMessageElement(botMsg);
      this.saveMessages();
      this.scrollToBottom();
      return reply;
    }

    async sendStreaming(message) {
      let response;
      try {
        response = await fetch(`${this.config.apiUrl}/chat/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(this.getRequestPayload(message))
        });
      } catch {
        return this.sendStandard(message);
      }

      if (!response.ok || !response.body) {
        return this.sendStandard(message);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let currentEvent = 'message';
      let accumulated = '';
      let msgRef = null;
      let record = null;

      const ensureBubble = () => {
        if (!msgRef) {
          this.hideTyping();
          record = this.createMessageRecord('bot', '');
          msgRef = this.appendMessageElement(record);
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) {
            currentEvent = 'message';
            continue;
          }
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
            continue;
          }
          if (line.startsWith('data:')) {
            let payload;
            try {
              payload = JSON.parse(line.slice(5).trim());
            } catch {
              continue;
            }
            if (currentEvent === 'chunk' && typeof payload.text === 'string') {
              ensureBubble();
              accumulated += payload.text;
              msgRef.bubble.innerHTML = renderMarkdown(accumulated);
              this.scrollToBottom();
            } else if (currentEvent === 'done') {
              if (typeof payload.response === 'string' && payload.response.trim()) {
                ensureBubble();
                accumulated = payload.response;
                msgRef.bubble.innerHTML = renderMarkdown(accumulated);
              }
            }
          }
        }
      }

      this.hideTyping();
      if (!accumulated.trim()) {
        return this.sendStandard(message);
      }

      record.content = accumulated;
      this.messages.push(record);
      this.saveMessages();
      this.scrollToBottom();
      return accumulated;
    }

    open() {
      if (this.isOpen) return;
      this.isOpen = true;
      this.openedAt = performance.now();
      this.chatWindow.inert = false;
      this.chatWindow.classList.add('ec-open');
      this.chatWindow.setAttribute('aria-hidden', 'false');
      this.bubble.classList.add('ec-hidden');
      setTimeout(() => {
        this.input.focus();
        this.scrollToBottom();
      }, 60);
      if (typeof this.config.onWidgetOpen === 'function') {
        this.config.onWidgetOpen();
      }
    }

    close() {
      if (!this.isOpen) return;
      this.isOpen = false;
      if (this.shadow.activeElement && typeof this.shadow.activeElement.blur === 'function') {
        this.shadow.activeElement.blur();
      }
      this.chatWindow.classList.remove('ec-open');
      this.chatWindow.setAttribute('aria-hidden', 'true');
      this.chatWindow.inert = true;
      this.bubble.classList.remove('ec-hidden');
      if (typeof this.config.onWidgetClose === 'function') {
        this.config.onWidgetClose();
      }
    }

    toggle() {
      if (this.isOpen) this.close();
      else this.open();
    }

    isWidgetOpen() {
      return this.isOpen;
    }

    updateConfig(newConfig = {}) {
      this.config = this.normalizeConfig({ ...this.config, ...newConfig });
      this.applyThemeVariables();
      if (newConfig.placeholder && this.input) {
        this.input.placeholder = this.config.placeholder;
      }
    }

    applySettingsFromPanel() {
      const overrides = {
        title: this.shadow.getElementById('ec-set-title').value.trim() || this.config.title,
        primaryColor: this.shadow.getElementById('ec-set-primary').value,
        secondaryColor: this.shadow.getElementById('ec-set-secondary').value,
        theme: this.shadow.getElementById('ec-set-theme').value,
        position: this.shadow.getElementById('ec-set-position').value,
        width: Number(this.shadow.getElementById('ec-set-width').value),
        height: Number(this.shadow.getElementById('ec-set-height').value),
        borderRadius: Number(this.shadow.getElementById('ec-set-radius').value)
      };
      this.updateConfig(overrides);
      safeStorageSet(`${this.storagePrefix}_prefs`, JSON.stringify(overrides));
      this.togglePanel(null);
    }

    resetSettings() {
      safeStorageRemove(`${this.storagePrefix}_prefs`);
      const defaults = this.normalizeConfig({
        ...DEFAULT_CONFIG,
        configId: this.config.configId,
        apiUrl: this.config.apiUrl,
        showSettingsButton: this.config.showSettingsButton,
        showLeadCapture: this.config.showLeadCapture,
        quickReplies: this.config.quickReplies
      });
      this.config = defaults;
      this.applyThemeVariables();
      this.togglePanel(null);
    }

    async clearMessages() {
      this.messages = [];
      this.messagesEl.innerHTML = '';
      safeStorageRemove(`${this.storagePrefix}_messages`);
      try {
        await fetch(`${this.config.apiUrl}/chat/history/${encodeURIComponent(this.sessionId)}`, {
          method: 'DELETE'
        });
      } catch {
        // Offline clear still resets local UI
      }
      this.addWelcomeMessage();
    }

    destroy() {
      document.removeEventListener('click', this.boundOutsideClick);
      document.removeEventListener('keydown', this.boundKeydown);
      if (this.host && this.host.parentNode) {
        this.host.parentNode.removeChild(this.host);
      }
    }
  }

  global.EmbeddableChatbot = EmbeddableChatbot;

  function readScriptTagConfig(scriptEl) {
    if (!scriptEl || !scriptEl.dataset) return null;
    const d = scriptEl.dataset;
    const hasConfig = d.config || d.title || d.color || d.theme || d.position || d.apiUrl || d.welcome;
    if (!hasConfig) return null;
    const cfg = {};
    if (d.config) cfg.configId = d.config;
    if (d.title) cfg.title = d.title;
    if (d.subtitle) cfg.subtitle = d.subtitle;
    if (d.welcome) cfg.welcomeMessage = d.welcome;
    if (d.placeholder) cfg.placeholder = d.placeholder;
    if (d.color) {
      cfg.primaryColor = d.color;
      cfg.secondaryColor = d.secondary || d.color;
    }
    if (d.theme === 'light' || d.theme === 'dark') cfg.theme = d.theme;
    if (d.position) cfg.position = d.position;
    if (d.apiUrl) cfg.apiUrl = d.apiUrl;
    if (d.open === 'true') cfg.autoExpand = true;
    if (d.leads === 'false') cfg.showLeadCapture = false;
    return cfg;
  }

  // Auto-init from window.EMBEDDABLE_CHATBOT_CONFIG or direct data-* attributes on the <script> tag
  // (Skip if loaded by /embed.js, which boots manually with merged server config)
  const autoConfig = !global.__EMBEDDABLE_CHATBOT_LOADED__
    ? (global.EMBEDDABLE_CHATBOT_CONFIG || readScriptTagConfig(document.currentScript))
    : null;

  if (autoConfig) {
    const start = () => {
      global.chatbot = new EmbeddableChatbot(autoConfig);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start);
    } else {
      start();
    }
  }
})(window);
