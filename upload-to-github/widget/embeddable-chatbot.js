(function (global) {
  'use strict';

  const DEFAULT_CONFIG = {
    configId: 'default',
    title: 'Chat Assistant',
    subtitle: 'Online',
    businessName: 'Chat Assistant',
    welcomeMessage: 'Hi! How can I help you today?',
    placeholder: 'Type your message...',
    position: 'bottom-right',
    offsetX: 22,
    offsetY: 22,
    width: 380,
    height: 560,
    borderRadius: 18,

    primaryColor: '#18181b',
    secondaryColor: '#3f3f46',
    headerTextColor: '#ffffff',
    theme: 'light', // 'light' | 'dark' | 'system'
    backgroundColor: '',
    avatarUrl: '',
    logoUrl: '',
    launcherIcon: 'chat', // 'chat' | 'sparkle' | 'help'

    showTypingIndicator: true,
    showTimestamps: true,
    showSettingsButton: false,
    showLeadCapture: true,
    showFeedback: true,
    showExpandButton: true,
    showSources: true,
    persistHistory: true,
    enableStreaming: true,
    proactiveGreetingDelay: 0,
    maxMessages: 60,
    autoExpand: false,
    quickReplies: [],
    contactMethods: { email: '', phone: '', whatsapp: '', bookingUrl: '' },
    privacyNotice: 'We use your contact details only to respond to your enquiry.',
    leadFields: { name: true, email: true, phone: false, message: true, preferredContact: false },
    apiUrl: null,

    onMessageSent: null,
    onMessageReceived: null,
    onWidgetOpen: null,
    onWidgetClose: null,
    onLeadSubmitted: null
  };

  const THEME_TOKENS = {
    dark: {
      bg: '#111113',
      surface: '#1c1c1f',
      text: '#f4f4f5',
      muted: '#a1a1aa',
      botBg: '#1c1c1f',
      inputBorder: '#2e2e32',
      inputBg: '#18181b',
      border: 'rgba(255, 255, 255, 0.09)',
      codeBg: '#09090b',
      shadow: '0 24px 64px rgba(0, 0, 0, 0.5)'
    },
    light: {
      bg: '#ffffff',
      surface: '#fafaf9',
      text: '#18181b',
      muted: '#71717a',
      botBg: '#f4f4f2',
      inputBorder: '#e4e4e7',
      inputBg: '#fafaf9',
      border: 'rgba(24, 24, 27, 0.09)',
      codeBg: '#f4f4f5',
      shadow: '0 24px 64px rgba(24, 24, 27, 0.14), 0 2px 8px rgba(24, 24, 27, 0.05)'
    }
  };

  const ICONS = {
    chat: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>',
    sparkle: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M12 2l1.8 5.2L19 9l-5.2 1.8L12 16l-1.8-5.2L5 9l5.2-1.8L12 2z"/></svg>',
    help: '<svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    close: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
    expand: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/></svg>',
    shrink: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14h6v6"/><path d="M20 10h-6V4"/><path d="M14 10l7-7"/><path d="M3 21l7-7"/></svg>',
    send: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>',
    stop: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
    mail: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>',
    settings: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/></svg>',
    copy: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
    thumbUp: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/></svg>',
    thumbDown: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/></svg>'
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

  function sanitizeUrl(value) {
    const str = String(value || '').trim();
    if (!str) return '';
    try {
      const u = new URL(str);
      if (['https:', 'http:', 'mailto:', 'tel:'].includes(u.protocol)) return u.toString();
    } catch {
      return '';
    }
    return '';
  }

  function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function formatInlineMarkdown(escaped) {
    let out = escaped;
    out = out.replace(/`([^`\n]+)`/g, '<code class="ec-code-inline">$1</code>');
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
    out = out.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+|tel:[^\s)]+)\)/g, (m, label, url) => {
      // `url` is already HTML-escaped from renderMarkdown() — avoid double-escaping `&` to `&amp;amp;`!
      return `<a class="ec-link" href="${url.replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });
    return out;
  }

  function renderMarkdown(rawText) {
    const segments = String(rawText || '').split(/(```[\s\S]*?```)/g);
    const out = [];
    for (const seg of segments) {
      if (seg.startsWith('```') && seg.endsWith('```') && seg.length >= 6) {
        const inner = seg.slice(3, -3).replace(/^[a-zA-Z0-9_-]+\n/, '');
        out.push(`<pre class="ec-code-block"><code>${escapeHtml(inner.trim())}</code></pre>`);
        continue;
      }
      const lines = escapeHtml(seg).split('\n');
      let inUl = false;
      let inOl = false;
      const close = () => {
        if (inUl) { out.push('</ul>'); inUl = false; }
        if (inOl) { out.push('</ol>'); inOl = false; }
      };
      for (const line of lines) {
        const ul = line.match(/^\s*[-*]\s+(.*)$/);
        const ol = line.match(/^\s*\d+\.\s+(.*)$/);
        if (ul) {
          if (inOl) { out.push('</ol>'); inOl = false; }
          if (!inUl) { out.push('<ul class="ec-list">'); inUl = true; }
          out.push(`<li>${formatInlineMarkdown(ul[1])}</li>`);
        } else if (ol) {
          if (inUl) { out.push('</ul>'); inUl = false; }
          if (!inOl) { out.push('<ol class="ec-list">'); inOl = true; }
          out.push(`<li>${formatInlineMarkdown(ol[1])}</li>`);
        } else if (!line.trim()) {
          close();
        } else {
          close();
          out.push(`<p class="ec-p">${formatInlineMarkdown(line)}</p>`);
        }
      }
      close();
    }
    return out.join('');
  }

  function detectDefaultApiUrl() {
    if (global.location.protocol === 'http:' || global.location.protocol === 'https:') {
      if (global.location.hostname === 'localhost' || global.location.hostname === '127.0.0.1') {
        return global.location.port === '3000' ? `${global.location.origin}/api` : 'http://localhost:3000/api';
      }
      return `${global.location.origin}/api`;
    }
    return 'http://localhost:3000/api';
  }

  function safeStorageGet(key) {
    try { return global.localStorage.getItem(key); } catch { return null; }
  }
  function safeStorageSet(key, val) {
    try { global.localStorage.setItem(key, val); } catch {}
  }
  function safeStorageRemove(key) {
    try { global.localStorage.removeItem(key); } catch {}
  }

  function generateOpaqueSessionId() {
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
      return 'session_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    }
    return 'session_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
  }

  function dispatchWidgetEvent(name, detail = {}) {
    try {
      global.dispatchEvent(new CustomEvent(name, { detail }));
    } catch {}
  }

  function computeIdentityScope(customerToken) {
    const tok = String(customerToken || '').trim();
    if (!tok) return 'anon';
    // Non-reversible short FNV-1a fingerprint so distinct customers never share
    // localStorage message history or session IDs on shared devices!
    let h = 2166136261;
    for (let i = 0; i < tok.length; i += 1) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'cust_' + (h >>> 0).toString(36);
  }

  class EmbeddableChatbot {
    constructor(config = {}) {
      const merged = { ...DEFAULT_CONFIG, ...config };
      if (!config.businessName && config.title) merged.businessName = config.title;
      this.config = this.normalizeConfig(merged);
      this.isOpen = false;
      this.isExpanded = false;
      this.isSending = false;
      this.activePanel = null;
      this.abortController = null;
      this.openedAt = 0;
      this.unreadCount = 0;
      this.messages = [];
      this.lastFailedMessage = null;
      this.storagePrefix = `ec_v3_${this.config.configId}_${computeIdentityScope(this.config.customerToken)}`;
      this.sessionId = this.loadOrCreateSessionId();
      this.sessionToken = this.loadSessionToken();

      this.boundOutsideClick = this.handleOutsideClick.bind(this);
      this.boundKeydown = this.handleKeydown.bind(this);
      this.boundOnline = () => this.setOfflineState(false);
      this.boundOffline = () => this.setOfflineState(true);
      this.mediaQuery = global.matchMedia ? global.matchMedia('(prefers-color-scheme: dark)') : null;
      this.boundThemeChange = () => {
        if (this.config.theme === 'system') this.applyThemeVariables();
      };

      this.init();
    }

    normalizeConfig(raw) {
      const cfg = { ...raw };
      cfg.width = clampNumber(cfg.width, 300, 520, 380);
      cfg.height = clampNumber(cfg.height, 400, 760, 560);
      cfg.offsetX = clampNumber(cfg.offsetX, 8, 96, 22);
      cfg.offsetY = clampNumber(cfg.offsetY, 8, 96, 22);
      cfg.borderRadius = clampNumber(cfg.borderRadius, 8, 28, 18);
      cfg.primaryColor = sanitizeColor(cfg.primaryColor, '#18181b');
      cfg.secondaryColor = sanitizeColor(cfg.secondaryColor || cfg.primaryColor, '#3f3f46');
      cfg.headerTextColor = sanitizeColor(cfg.headerTextColor, '#ffffff');
      cfg.theme = ['light', 'dark', 'system'].includes(cfg.theme) ? cfg.theme : 'light';
      cfg.position = ['bottom-right', 'bottom-left', 'top-right', 'top-left'].includes(cfg.position) ? cfg.position : 'bottom-right';
      cfg.apiUrl = (cfg.apiUrl || detectDefaultApiUrl()).replace(/\/+$/, '');
      cfg.quickReplies = Array.isArray(cfg.quickReplies) ? cfg.quickReplies.slice(0, 6) : [];
      cfg.contactMethods = cfg.contactMethods && typeof cfg.contactMethods === 'object' ? cfg.contactMethods : {};
      cfg.leadFields = { ...DEFAULT_CONFIG.leadFields, ...(cfg.leadFields || {}) };
      return cfg;
    }

    resolvedTheme() {
      if (this.config.theme === 'system') {
        return this.mediaQuery && this.mediaQuery.matches ? 'dark' : 'light';
      }
      return this.config.theme === 'dark' ? 'dark' : 'light';
    }

    init() {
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
      this.setOfflineState(navigator.onLine === false);

      if (this.config.autoExpand) {
        setTimeout(() => this.open(), 250);
      } else if (this.config.proactiveGreetingDelay > 0 && !safeStorageGet(`${this.storagePrefix}_proactive_shown`)) {
        this.proactiveTimer = setTimeout(() => {
          if (!this.isOpen) {
            this.unreadCount = 1;
            this.updateBadge();
            safeStorageSet(`${this.storagePrefix}_proactive_shown`, '1');
          }
        }, this.config.proactiveGreetingDelay * 1000);
      }

      dispatchWidgetEvent('ec:ready', { configId: this.config.configId });
    }

    getStyles() {
      return `
        :host {
          all: initial;
          font-family: -apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', Roboto, sans-serif;
          --ec-primary: #18181b;
          --ec-secondary: #3f3f46;
          --ec-header-text: #ffffff;
          --ec-bg: #ffffff;
          --ec-surface: #fafaf9;
          --ec-text: #18181b;
          --ec-muted: #71717a;
          --ec-bot-bg: #f4f4f2;
          --ec-input-border: #e4e4e7;
          --ec-input-bg: #fafaf9;
          --ec-border: rgba(24, 24, 27, 0.09);
          --ec-code-bg: #f4f4f5;
          --ec-shadow: 0 24px 64px rgba(24, 24, 27, 0.14);
          --ec-radius: 18px;
          --ec-width: 380px;
          --ec-height: 560px;
          --ec-ox: 22px;
          --ec-oy: 22px;
        }
        *, *::before, *::after { box-sizing: border-box; }
        .ec-bubble {
          position: fixed;
          z-index: 2147483000;
          width: 56px;
          height: 56px;
          border: none;
          border-radius: 50%;
          background: linear-gradient(135deg, var(--ec-primary), var(--ec-secondary));
          color: var(--ec-header-text);
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          box-shadow: 0 10px 28px rgba(0, 0, 0, 0.24);
          transition: transform 0.2s cubic-bezier(0.34, 1.56, 0.64, 1), opacity 0.18s ease;
        }
        .ec-bubble:hover { transform: scale(1.06) translateY(-1px); }
        .ec-bubble:focus-visible { outline: 3px solid var(--ec-primary); outline-offset: 3px; }
        .ec-bubble.ec-hidden { opacity: 0; pointer-events: none; transform: scale(0.75); }
        .ec-badge {
          position: absolute; top: -2px; right: -2px; min-width: 18px; height: 18px;
          border-radius: 999px; background: #ef4444; color: #fff; font-size: 11px;
          font-weight: 700; display: none; align-items: center; justify-content: center;
          padding: 0 4px; border: 2px solid #fff;
        }
        .ec-badge.ec-show { display: flex; }

        .ec-pos-bottom-right { bottom: calc(var(--ec-oy) + env(safe-area-inset-bottom, 0px)); right: calc(var(--ec-ox) + env(safe-area-inset-right, 0px)); }
        .ec-pos-bottom-left  { bottom: calc(var(--ec-oy) + env(safe-area-inset-bottom, 0px)); left: calc(var(--ec-ox) + env(safe-area-inset-left, 0px)); }
        .ec-pos-top-right    { top: calc(var(--ec-oy) + env(safe-area-inset-top, 0px)); right: calc(var(--ec-ox) + env(safe-area-inset-right, 0px)); }
        .ec-pos-top-left     { top: calc(var(--ec-oy) + env(safe-area-inset-top, 0px)); left: calc(var(--ec-ox) + env(safe-area-inset-left, 0px)); }

        .ec-window {
          position: fixed;
          z-index: 2147483001;
          width: var(--ec-width);
          height: var(--ec-height);
          max-width: calc(100vw - 24px);
          max-height: calc(100dvh - 32px);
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
          transform: translateY(14px) scale(0.97);
          transition: opacity 0.2s ease, transform 0.22s cubic-bezier(0.16, 1, 0.3, 1), width 0.2s ease, height 0.2s ease;
        }
        .ec-window.ec-expanded { width: min(560px, calc(100vw - 28px)); height: min(760px, calc(100dvh - 32px)); }
        .ec-window.ec-open { opacity: 1; pointer-events: auto; transform: translateY(0) scale(1); }

        .ec-header {
          background: linear-gradient(135deg, var(--ec-primary), var(--ec-secondary));
          color: var(--ec-header-text);
          padding: 13px 14px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-shrink: 0;
        }
        .ec-header-info { display: flex; align-items: center; gap: 10px; min-width: 0; }
        .ec-avatar {
          width: 34px; height: 34px; border-radius: 10px;
          background: rgba(255,255,255,0.16); color: inherit;
          display: flex; align-items: center; justify-content: center;
          overflow: hidden; flex-shrink: 0; font-size: 13px; font-weight: 700;
        }
        .ec-avatar img { width: 100%; height: 100%; object-fit: cover; }
        .ec-title-wrap { min-width: 0; }
        .ec-title { font-size: 14.5px; font-weight: 620; line-height: 1.25; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .ec-subtitle { font-size: 11.5px; opacity: 0.86; display: flex; align-items: center; gap: 5px; }
        .ec-dot { width: 6px; height: 6px; border-radius: 50%; background: #4ade80; flex-shrink: 0; }
        .ec-dot.offline { background: #f59e0b; }
        .ec-actions { display: flex; align-items: center; gap: 3px; flex-shrink: 0; }
        .ec-icon-btn {
          background: rgba(255,255,255,0.12); border: none; color: inherit;
          width: 30px; height: 30px; border-radius: 8px; cursor: pointer;
          display: flex; align-items: center; justify-content: center;
          transition: background 0.15s ease;
        }
        .ec-icon-btn:hover { background: rgba(255,255,255,0.24); }
        .ec-icon-btn:focus-visible { outline: 2px solid #fff; outline-offset: 1px; }
        .ec-icon-btn.ec-active { background: rgba(255,255,255,0.3); }

        .ec-offline-banner {
          display: none; background: #fef3c7; color: #92400e;
          font-size: 12px; padding: 6px 12px; text-align: center; flex-shrink: 0;
        }
        .ec-offline-banner.ec-show { display: block; }
        .ec-cards { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; width: 100%; max-width: 92%; }
        .ec-card {
          background: var(--ec-surface); border: 1px solid var(--ec-border);
          border-radius: 12px; padding: 9px 11px; display: flex; gap: 9px; align-items: flex-start;
        }
        .ec-card-img { width: 48px; height: 48px; border-radius: 8px; object-fit: cover; flex-shrink: 0; }
        .ec-card-body { min-width: 0; flex: 1; }
        .ec-card-top { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; }
        .ec-card-title { font-size: 12.5px; font-weight: 600; color: var(--ec-text); }
        .ec-card-price { font-size: 12.5px; font-weight: 700; color: var(--ec-primary); white-space: nowrap; }
        .ec-card-meta { font-size: 11px; color: var(--ec-muted); margin-top: 2px; }
        .ec-card-desc { font-size: 11.5px; color: var(--ec-text); opacity: 0.82; margin-top: 3px; line-height: 1.35; }
        .ec-card-link { display: inline-block; margin-top: 4px; font-size: 11px; color: var(--ec-primary); text-decoration: none; font-weight: 600; }

        .ec-panel {
          background: var(--ec-surface); border-bottom: 1px solid var(--ec-border);
          padding: 14px 16px; display: none; flex-shrink: 0; max-height: 360px; overflow-y: auto;
        }
        .ec-panel.ec-visible { display: block; }
        .ec-panel-title { margin: 0 0 10px; font-size: 13px; font-weight: 620; display: flex; justify-content: space-between; align-items: center; }
        .ec-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; }
        .ec-full { grid-column: 1 / -1; }
        .ec-field { display: flex; flex-direction: column; gap: 3px; }
        .ec-field label { font-size: 11px; color: var(--ec-muted); font-weight: 500; }
        .ec-field input, .ec-field select, .ec-field textarea {
          width: 100%; border: 1px solid var(--ec-input-border); background: var(--ec-bg);
          color: var(--ec-text); border-radius: 8px; padding: 7px 9px;
          font-size: 12.5px; font-family: inherit; outline: none;
        }
        .ec-field input:focus, .ec-field select:focus, .ec-field textarea:focus { border-color: var(--ec-primary); }
        .ec-field input[type="color"] { height: 32px; padding: 2px; cursor: pointer; }
        .ec-consent { display: flex; gap: 7px; align-items: flex-start; font-size: 11px; color: var(--ec-muted); line-height: 1.4; }
        .ec-consent input { width: auto; margin-top: 2px; }
        .ec-btn { border: none; border-radius: 8px; padding: 8px 14px; font-size: 12.5px; font-weight: 600; cursor: pointer; font-family: inherit; }
        .ec-btn-primary { background: linear-gradient(135deg, var(--ec-primary), var(--ec-secondary)); color: var(--ec-header-text); }
        .ec-btn-ghost { background: transparent; color: var(--ec-muted); border: 1px solid var(--ec-input-border); }
        .ec-contact-links { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
        .ec-contact-pill {
          font-size: 11.5px; text-decoration: none; color: var(--ec-text);
          border: 1px solid var(--ec-input-border); background: var(--ec-bg);
          padding: 4px 10px; border-radius: 999px; font-weight: 500;
        }
        .ec-contact-pill:hover { border-color: var(--ec-primary); }
        .ec-lead-status { font-size: 12px; margin-top: 8px; }
        .ec-lead-status.ok { color: #059669; }
        .ec-lead-status.err { color: #dc2626; }

        .ec-messages {
          flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column;
          gap: 11px; background: var(--ec-bg); scroll-behavior: smooth; transition: opacity 0.16s ease;
        }
        .ec-messages.ec-dimmed { opacity: 0.25; pointer-events: none; }
        .ec-messages::-webkit-scrollbar { width: 5px; }
        .ec-messages::-webkit-scrollbar-thumb { background: rgba(113,113,122,0.28); border-radius: 99px; }

        .ec-msg-row { display: flex; flex-direction: column; max-width: 88%; animation: ecIn 0.18s ease; }
        .ec-msg-row.ec-user { align-self: flex-end; align-items: flex-end; }
        .ec-msg-row.ec-bot { align-self: flex-start; align-items: flex-start; }
        @keyframes ecIn { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: translateY(0); } }

        .ec-bubble-msg {
          padding: 10px 13px; border-radius: 14px; font-size: 13.7px; line-height: 1.5;
          word-wrap: break-word; overflow-wrap: anywhere;
        }
        .ec-msg-row.ec-user .ec-bubble-msg {
          background: linear-gradient(135deg, var(--ec-primary), var(--ec-secondary));
          color: var(--ec-header-text); border-bottom-right-radius: 4px;
        }
        .ec-msg-row.ec-bot .ec-bubble-msg {
          background: var(--ec-bot-bg); color: var(--ec-text);
          border: 1px solid var(--ec-border); border-bottom-left-radius: 4px;
        }
        .ec-msg-row.ec-error .ec-bubble-msg {
          border-color: rgba(220, 38, 38, 0.35); background: rgba(220, 38, 38, 0.06);
        }
        .ec-p { margin: 0 0 6px; }
        .ec-p:last-child { margin-bottom: 0; }
        .ec-list { margin: 4px 0 6px; padding-left: 18px; }
        .ec-list:last-child { margin-bottom: 0; }
        .ec-code-inline { background: var(--ec-code-bg); padding: 1px 5px; border-radius: 4px; font-family: ui-monospace, monospace; font-size: 12px; }
        .ec-code-block { background: var(--ec-code-bg); border: 1px solid var(--ec-border); border-radius: 8px; padding: 8px 10px; margin: 6px 0; overflow-x: auto; font-size: 12px; font-family: ui-monospace, monospace; }
        .ec-link { color: var(--ec-primary); text-decoration: underline; text-underline-offset: 2px; }
        .ec-sources { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
        .ec-source-link {
          font-size: 11px; color: var(--ec-muted); text-decoration: none;
          border: 1px solid var(--ec-border); padding: 2px 7px; border-radius: 6px;
        }
        .ec-source-link:hover { color: var(--ec-text); border-color: var(--ec-primary); }

        .ec-meta {
          display: flex; align-items: center; gap: 6px; margin-top: 4px;
          padding: 0 2px; font-size: 10.5px; color: var(--ec-muted);
        }
        .ec-meta-btn {
          background: none; border: none; color: var(--ec-muted); cursor: pointer;
          padding: 2px 4px; border-radius: 4px; display: inline-flex; align-items: center; gap: 3px;
          font-size: 10.5px; font-family: inherit; transition: color 0.14s ease, background 0.14s ease;
        }
        .ec-meta-btn:hover { color: var(--ec-text); background: var(--ec-bot-bg); }
        .ec-meta-btn.ec-rated { color: var(--ec-primary); }
        .ec-retry-btn {
          margin-top: 6px; background: var(--ec-bg); border: 1px solid var(--ec-input-border);
          color: var(--ec-text); border-radius: 999px; padding: 4px 10px; font-size: 11.5px; cursor: pointer;
        }

        .ec-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 2px; }
        .ec-chip {
          border: 1px solid var(--ec-input-border); background: var(--ec-bg); color: var(--ec-text);
          border-radius: 999px; padding: 6px 11px; font-size: 12px; font-family: inherit;
          cursor: pointer; transition: border-color 0.14s ease, transform 0.12s ease;
        }
        .ec-chip:hover { border-color: var(--ec-primary); transform: translateY(-1px); }

        .ec-typing {
          display: inline-flex; align-items: center; gap: 4px; padding: 10px 14px;
          background: var(--ec-bot-bg); border: 1px solid var(--ec-border);
          border-radius: 14px; border-bottom-left-radius: 4px; align-self: flex-start;
        }
        .ec-typing span { width: 6px; height: 6px; border-radius: 50%; background: var(--ec-muted); animation: ecB 1.2s infinite ease-in-out; }
        .ec-typing span:nth-child(2) { animation-delay: 0.15s; }
        .ec-typing span:nth-child(3) { animation-delay: 0.3s; }
        @keyframes ecB { 0%,80%,100% { transform: scale(0.7); opacity: 0.45; } 40% { transform: scale(1); opacity: 1; } }

        .ec-composer { padding: 10px 12px calc(10px + env(safe-area-inset-bottom, 0px)); border-top: 1px solid var(--ec-border); background: var(--ec-bg); flex-shrink: 0; }
        .ec-input-wrap {
          display: flex; align-items: flex-end; gap: 8px;
          background: var(--ec-input-bg); border: 1px solid var(--ec-input-border);
          border-radius: 14px; padding: 5px 5px 5px 12px;
        }
        .ec-input-wrap:focus-within { border-color: var(--ec-primary); }
        .ec-input {
          flex: 1; border: none; background: transparent; color: var(--ec-text);
          font-family: inherit; font-size: 13.7px; line-height: 1.4;
          resize: none; outline: none; max-height: 110px; padding: 5px 0;
        }
        .ec-input::placeholder { color: var(--ec-muted); }
        .ec-send {
          width: 36px; height: 36px; border: none; border-radius: 10px;
          background: linear-gradient(135deg, var(--ec-primary), var(--ec-secondary));
          color: var(--ec-header-text); cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0;
        }
        .ec-send:focus-visible { outline: 2px solid var(--ec-primary); outline-offset: 2px; }
        .ec-footer { text-align: center; font-size: 10.5px; color: var(--ec-muted); margin-top: 6px; opacity: 0.8; }

        @media (max-width: 480px) {
          .ec-window, .ec-window.ec-expanded {
            inset: 0 !important; width: 100vw !important; height: 100dvh !important;
            max-width: 100vw !important; max-height: 100dvh !important;
            border-radius: 0 !important; border: none !important;
          }
          #ec-expand-btn { display: none !important; }
        }
        @media (prefers-reduced-motion: reduce) {
          *, *::before, *::after { animation: none !important; transition: none !important; }
        }
      `;
    }

    renderAvatarInner() {
      const url = sanitizeUrl(this.config.avatarUrl || this.config.logoUrl);
      if (url) return `<img src="${escapeHtml(url)}" alt="" />`;
      const initials = String(this.config.businessName || this.config.title || 'A')
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map(w => w[0].toUpperCase())
        .join('');
      return escapeHtml(initials || 'A');
    }

    renderContactLinks() {
      const cm = this.config.contactMethods || {};
      const links = [];
      if (cm.email) links.push(`<a class="ec-contact-pill" href="mailto:${escapeHtml(cm.email)}">Email</a>`);
      if (cm.phone) links.push(`<a class="ec-contact-pill" href="tel:${escapeHtml(cm.phone)}">Call</a>`);
      if (cm.whatsapp) {
        const digits = String(cm.whatsapp).replace(/[^\d]/g, '');
        if (digits) links.push(`<a class="ec-contact-pill" href="https://wa.me/${digits}" target="_blank" rel="noopener noreferrer">WhatsApp</a>`);
      }
      if (cm.bookingUrl && sanitizeUrl(cm.bookingUrl)) {
        links.push(`<a class="ec-contact-pill" href="${escapeHtml(sanitizeUrl(cm.bookingUrl))}" target="_blank" rel="noopener noreferrer">Book</a>`);
      }
      return links.length ? `<div class="ec-contact-links">${links.join('')}</div>` : '';
    }

    render() {
      const cfg = this.config;
      const posClass = `ec-pos-${cfg.position}`;
      const launcherSvg = ICONS[cfg.launcherIcon] || ICONS.chat;

      this.shadow.innerHTML = `
        <style>${this.getStyles()}</style>
        <button class="ec-bubble ${posClass}" id="ec-bubble" type="button" aria-label="Open chat">
          ${launcherSvg}
          <span class="ec-badge" id="ec-badge" aria-hidden="true"></span>
        </button>

        <section class="ec-window ${posClass}" id="ec-window" role="dialog" aria-label="${escapeHtml(cfg.title)}" aria-hidden="true">
          <header class="ec-header">
            <div class="ec-header-info">
              <div class="ec-avatar" id="ec-avatar" aria-hidden="true">${this.renderAvatarInner()}</div>
              <div class="ec-title-wrap">
                <div class="ec-title" id="ec-title">${escapeHtml(cfg.title)}</div>
                <div class="ec-subtitle">
                  <span class="ec-dot" id="ec-dot" aria-hidden="true"></span>
                  <span id="ec-subtitle">${escapeHtml(cfg.subtitle)}</span>
                </div>
              </div>
            </div>
            <div class="ec-actions">
              ${cfg.showLeadCapture ? `<button class="ec-icon-btn" id="ec-lead-btn" type="button" title="Contact team" aria-label="Contact team">${ICONS.mail}</button>` : ''}
              <button class="ec-icon-btn" id="ec-clear-btn" type="button" title="New conversation" aria-label="New conversation">${ICONS.refresh}</button>
              ${cfg.showExpandButton ? `<button class="ec-icon-btn" id="ec-expand-btn" type="button" title="Expand chat" aria-label="Expand chat">${ICONS.expand}</button>` : ''}
              ${cfg.showSettingsButton ? `<button class="ec-icon-btn" id="ec-settings-btn" type="button" title="Customize" aria-label="Customize">${ICONS.settings}</button>` : ''}
              <button class="ec-icon-btn" id="ec-close-btn" type="button" title="Minimize chat" aria-label="Minimize chat">${ICONS.close}</button>
            </div>
          </header>

          <div class="ec-offline-banner" id="ec-offline" role="status">You appear to be offline. Messages will send once reconnected.</div>

          <div class="ec-panel" id="ec-lead-panel">
            <div class="ec-panel-title">
              <span>Contact the team</span>
              <button class="ec-btn ec-btn-ghost" type="button" id="ec-lead-close" style="padding:2px 8px;font-size:11px;">Back</button>
            </div>
            <div id="ec-contact-links">${this.renderContactLinks()}</div>
            <form id="ec-lead-form" class="ec-grid">
              <div class="ec-field">
                <label for="ec-lead-name">Name</label>
                <input id="ec-lead-name" type="text" placeholder="Your name" maxlength="120" />
              </div>
              <div class="ec-field">
                <label for="ec-lead-email">Email *</label>
                <input id="ec-lead-email" type="email" placeholder="you@domain.com" required maxlength="200" />
              </div>
              ${cfg.leadFields.phone ? `<div class="ec-field ec-full"><label for="ec-lead-phone">Phone (optional)</label><input id="ec-lead-phone" type="tel" placeholder="+91 ..." maxlength="40" /></div>` : ''}
              <div class="ec-field ec-full">
                <label for="ec-lead-msg">How can we help?</label>
                <textarea id="ec-lead-msg" rows="2" placeholder="Write a quick note..." maxlength="2000"></textarea>
              </div>
              <label class="ec-consent ec-full">
                <input type="checkbox" id="ec-lead-consent" required />
                <span>${escapeHtml(cfg.privacyNotice)}${cfg.privacyPolicyUrl && sanitizeUrl(cfg.privacyPolicyUrl) ? ` <a href="${escapeHtml(sanitizeUrl(cfg.privacyPolicyUrl))}" target="_blank" rel="noopener noreferrer">Privacy Policy</a>` : ''}</span>
              </label>
              <div class="ec-full">
                <button class="ec-btn ec-btn-primary" type="submit" id="ec-lead-submit" style="width:100%;">Send enquiry</button>
              </div>
            </form>
            <div class="ec-lead-status" id="ec-lead-status" role="status"></div>
          </div>

          <div class="ec-panel" id="ec-settings-panel">
            <div class="ec-panel-title">
              <span>Appearance</span>
              <button class="ec-btn ec-btn-ghost" type="button" id="ec-settings-reset" style="padding:2px 8px;font-size:11px;">Reset</button>
            </div>
            <div class="ec-grid">
              <div class="ec-field ec-full"><label for="ec-set-title">Title</label><input id="ec-set-title" type="text" value="${escapeHtml(cfg.title)}" /></div>
              <div class="ec-field"><label for="ec-set-primary">Primary</label><input id="ec-set-primary" type="color" value="${escapeHtml(cfg.primaryColor)}" /></div>
              <div class="ec-field"><label for="ec-set-secondary">Accent</label><input id="ec-set-secondary" type="color" value="${escapeHtml(cfg.secondaryColor)}" /></div>
              <div class="ec-field"><label for="ec-set-theme">Theme</label><select id="ec-set-theme"><option value="light" ${cfg.theme === 'light' ? 'selected' : ''}>Light</option><option value="dark" ${cfg.theme === 'dark' ? 'selected' : ''}>Dark</option><option value="system" ${cfg.theme === 'system' ? 'selected' : ''}>System</option></select></div>
              <div class="ec-field"><label for="ec-set-pos">Position</label><select id="ec-set-pos"><option value="bottom-right" ${cfg.position === 'bottom-right' ? 'selected' : ''}>Bottom Right</option><option value="bottom-left" ${cfg.position === 'bottom-left' ? 'selected' : ''}>Bottom Left</option></select></div>
              <div class="ec-full" style="display:flex;justify-content:flex-end;gap:6px;margin-top:4px;">
                <button class="ec-btn ec-btn-ghost" type="button" id="ec-settings-cancel">Cancel</button>
                <button class="ec-btn ec-btn-primary" type="button" id="ec-settings-apply">Apply</button>
              </div>
            </div>
          </div>

          <div class="ec-messages" id="ec-messages" aria-live="polite" aria-atomic="false"></div>

          <div class="ec-composer">
            <div class="ec-input-wrap">
              <textarea id="ec-input" class="ec-input" rows="1" placeholder="${escapeHtml(cfg.placeholder)}" aria-label="Message input"></textarea>
              <button class="ec-send" id="ec-send-btn" type="button" aria-label="Send message">${ICONS.send}</button>
            </div>
            <div class="ec-footer">Powered by ${escapeHtml(cfg.businessName || 'Embeddable Chatbot')}</div>
          </div>
        </section>
      `;
    }

    cacheElements() {
      const $ = id => this.shadow.getElementById(id);
      this.bubble = $('ec-bubble');
      this.badge = $('ec-badge');
      this.chatWindow = $('ec-window');
      this.avatarEl = $('ec-avatar');
      this.titleEl = $('ec-title');
      this.subtitleEl = $('ec-subtitle');
      this.dotEl = $('ec-dot');
      this.offlineBanner = $('ec-offline');
      this.messagesEl = $('ec-messages');
      this.input = $('ec-input');
      this.sendBtn = $('ec-send-btn');
      this.closeBtn = $('ec-close-btn');
      this.clearBtn = $('ec-clear-btn');
      this.expandBtn = $('ec-expand-btn');
      this.settingsBtn = $('ec-settings-btn');
      this.settingsPanel = $('ec-settings-panel');
      this.leadBtn = $('ec-lead-btn');
      this.leadPanel = $('ec-lead-panel');
      this.leadForm = $('ec-lead-form');
      this.leadStatus = $('ec-lead-status');
      this.contactLinksEl = $('ec-contact-links');
    }

    bindEvents() {
      this.bubble.addEventListener('click', () => this.toggle());
      this.closeBtn.addEventListener('click', () => this.close());
      this.clearBtn.addEventListener('click', () => this.resetConversation());
      this.sendBtn.addEventListener('click', () => {
        if (this.isSending) this.stopGenerating();
        else this.sendMessage();
      });
      if (this.expandBtn) {
        this.expandBtn.addEventListener('click', () => this.toggleExpand());
      }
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
          if (!this.isSending) this.sendMessage();
        }
      });
      this.input.addEventListener('input', () => {
        this.input.style.height = 'auto';
        this.input.style.height = `${Math.min(this.input.scrollHeight, 110)}px`;
      });

      document.addEventListener('click', this.boundOutsideClick);
      document.addEventListener('keydown', this.boundKeydown);
      global.addEventListener('online', this.boundOnline);
      global.addEventListener('offline', this.boundOffline);
      if (this.mediaQuery && typeof this.mediaQuery.addEventListener === 'function') {
        this.mediaQuery.addEventListener('change', this.boundThemeChange);
      }
    }

    setOfflineState(isOffline) {
      if (this.offlineBanner) this.offlineBanner.classList.toggle('ec-show', isOffline);
      if (this.dotEl) this.dotEl.classList.toggle('offline', isOffline);
    }

    updateBadge() {
      if (!this.badge) return;
      if (this.unreadCount > 0 && !this.isOpen) {
        this.badge.textContent = String(Math.min(this.unreadCount, 9));
        this.badge.classList.add('ec-show');
      } else {
        this.badge.classList.remove('ec-show');
      }
    }

    handleOutsideClick(event) {
      if (!this.isOpen) return;
      if (performance.now() - this.openedAt < 120) return;
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      if (path.includes(this.host) || this.host.contains(event.target)) return;
      if (event.target && typeof event.target.closest === 'function' && event.target.closest('[data-ec-keep-open]')) return;
      this.close();
    }

    handleKeydown(event) {
      if (event.key === 'Escape' && this.isOpen) this.close();
    }

    applyThemeVariables() {
      const mode = this.resolvedTheme();
      const t = THEME_TOKENS[mode] || THEME_TOKENS.light;
      const s = this.host.style;
      s.setProperty('--ec-primary', this.config.primaryColor);
      s.setProperty('--ec-secondary', this.config.secondaryColor);
      s.setProperty('--ec-header-text', this.config.headerTextColor);
      s.setProperty('--ec-bg', this.config.backgroundColor || t.bg);
      s.setProperty('--ec-surface', t.surface);
      s.setProperty('--ec-text', t.text);
      s.setProperty('--ec-muted', t.muted);
      s.setProperty('--ec-bot-bg', t.botBg);
      s.setProperty('--ec-input-border', t.inputBorder);
      s.setProperty('--ec-input-bg', t.inputBg);
      s.setProperty('--ec-border', t.border);
      s.setProperty('--ec-code-bg', t.codeBg);
      s.setProperty('--ec-shadow', t.shadow);
      s.setProperty('--ec-radius', `${this.config.borderRadius}px`);
      s.setProperty('--ec-width', `${this.config.width}px`);
      s.setProperty('--ec-height', `${this.config.height}px`);
      s.setProperty('--ec-ox', `${this.config.offsetX}px`);
      s.setProperty('--ec-oy', `${this.config.offsetY}px`);

      const posClasses = ['ec-pos-bottom-right', 'ec-pos-bottom-left', 'ec-pos-top-right', 'ec-pos-top-left'];
      this.bubble.classList.remove(...posClasses);
      this.chatWindow.classList.remove(...posClasses);
      const cls = `ec-pos-${this.config.position}`;
      this.bubble.classList.add(cls);
      this.chatWindow.classList.add(cls);

      if (this.titleEl) this.titleEl.textContent = this.config.title;
      if (this.subtitleEl) this.subtitleEl.textContent = this.config.subtitle;
      if (this.avatarEl) this.avatarEl.innerHTML = this.renderAvatarInner();
      if (this.contactLinksEl) this.contactLinksEl.innerHTML = this.renderContactLinks();
      if (this.input) this.input.placeholder = this.config.placeholder;
      const footerEl = this.shadow.querySelector('.ec-footer');
      if (footerEl) footerEl.textContent = `Powered by ${this.config.businessName || this.config.title || 'Embeddable Chatbot'}`;
    }

    loadOrCreateSessionId() {
      if (this.config.persistHistory) {
        const stored = safeStorageGet(`${this.storagePrefix}_session`);
        if (stored && /^[a-zA-Z0-9_-]{6,128}$/.test(stored)) return stored;
      }
      const id = generateOpaqueSessionId();
      if (this.config.persistHistory) safeStorageSet(`${this.storagePrefix}_session`, id);
      return id;
    }

    loadSessionToken() {
      if (!this.config.persistHistory) return null;
      const tok = safeStorageGet(`${this.storagePrefix}_session_token`);
      return tok && typeof tok === 'string' && tok.length >= 16 ? tok : null;
    }

    saveSessionToken(tok) {
      if (typeof tok === 'string' && tok.length >= 16) {
        this.sessionToken = tok;
        if (this.config.persistHistory) safeStorageSet(`${this.storagePrefix}_session_token`, tok);
      }
    }

    clearSessionToken() {
      this.sessionToken = null;
      safeStorageRemove(`${this.storagePrefix}_session_token`);
    }

    saveMessages() {
      if (!this.config.persistHistory) return;
      safeStorageSet(`${this.storagePrefix}_messages`, JSON.stringify(this.messages.slice(-this.config.maxMessages)));
    }

    restoreOrWelcome() {
      const savedPrefs = safeStorageGet(`${this.storagePrefix}_prefs`);
      if (savedPrefs) {
        try {
          this.config = this.normalizeConfig({ ...this.config, ...JSON.parse(savedPrefs) });
          this.applyThemeVariables();
        } catch {}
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
          } catch {}
        }
      }
      this.addWelcomeMessage();
    }

    addWelcomeMessage() {
      const msg = this.createRecord('bot', this.config.welcomeMessage);
      this.messages.push(msg);
      this.appendMessageElement(msg);
      this.renderQuickReplies();
      this.saveMessages();
    }

    renderQuickReplies() {
      const existing = this.messagesEl.querySelector('.ec-chips');
      if (existing) existing.remove();
      if (!this.config.quickReplies.length) return;
      const wrap = document.createElement('div');
      wrap.className = 'ec-chips';
      for (const label of this.config.quickReplies.slice(0, 6)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ec-chip';
        btn.textContent = String(label);
        btn.addEventListener('click', () => this.sendMessage(String(label)));
        wrap.appendChild(btn);
      }
      this.messagesEl.appendChild(wrap);
      this.scrollToBottom();
    }

    createRecord(role, content, extra = {}) {
      return {
        id: 'm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
        role,
        content,
        isError: Boolean(extra.isError),
        cards: Array.isArray(extra.cards) ? extra.cards : [],
        sources: Array.isArray(extra.sources) ? extra.sources : [],
        offerLead: Boolean(extra.offerLead),
        rating: null,
        timestamp: new Date().toISOString()
      };
    }

    appendMessageElement(message) {
      const row = document.createElement('div');
      row.className = `ec-msg-row ${message.role === 'user' ? 'ec-user' : 'ec-bot'}${message.isError ? ' ec-error' : ''}`;
      row.dataset.id = message.id;

      const bubble = document.createElement('div');
      bubble.className = 'ec-bubble-msg';
      if (message.role === 'user') bubble.textContent = message.content;
      else bubble.innerHTML = renderMarkdown(message.content);
      row.appendChild(bubble);

      const cardsWrap = document.createElement('div');
      cardsWrap.className = 'ec-cards';
      if (Array.isArray(message.cards) && message.cards.length) {
        this.fillCards(cardsWrap, message.cards);
      }
      row.appendChild(cardsWrap);

      const sourcesWrap = document.createElement('div');
      sourcesWrap.className = 'ec-sources';
      if (this.config.showSources && Array.isArray(message.sources) && message.sources.length) {
        this.fillSources(sourcesWrap, message.sources);
      }
      row.appendChild(sourcesWrap);

      if (message.isError && this.lastFailedMessage) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'ec-retry-btn';
        retryBtn.textContent = 'Retry';
        retryBtn.addEventListener('click', () => {
          row.remove();
          this.sendMessage(this.lastFailedMessage);
        });
        row.appendChild(retryBtn);
      }

      const meta = document.createElement('div');
      meta.className = 'ec-meta';
      if (this.config.showTimestamps) {
        const tEl = document.createElement('span');
        const d = new Date(message.timestamp);
        tEl.textContent = Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        meta.appendChild(tEl);
      }

      if (message.role === 'bot' && !message.isError) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'ec-meta-btn';
        copyBtn.setAttribute('aria-label', 'Copy response');
        copyBtn.innerHTML = `${ICONS.copy}<span>Copy</span>`;
        copyBtn.addEventListener('click', () => {
          if (navigator.clipboard) {
            navigator.clipboard.writeText(bubble.innerText || message.content).then(() => {
              copyBtn.innerHTML = `${ICONS.check}<span>Copied</span>`;
              setTimeout(() => { copyBtn.innerHTML = `${ICONS.copy}<span>Copy</span>`; }, 1500);
            }).catch(() => {});
          }
        });
        meta.appendChild(copyBtn);

        if (this.config.showFeedback) {
          const upBtn = document.createElement('button');
          upBtn.type = 'button';
          upBtn.className = 'ec-meta-btn';
          upBtn.setAttribute('aria-label', 'Helpful');
          upBtn.innerHTML = ICONS.thumbUp;
          const downBtn = document.createElement('button');
          downBtn.type = 'button';
          downBtn.className = 'ec-meta-btn';
          downBtn.setAttribute('aria-label', 'Not helpful');
          downBtn.innerHTML = ICONS.thumbDown;

          const sendRate = rating => {
            upBtn.classList.toggle('ec-rated', rating === 'up');
            downBtn.classList.toggle('ec-rated', rating === 'down');
            message.rating = rating;
            this.saveMessages();
            fetch(`${this.config.apiUrl}/feedback`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                configId: this.config.configId,
                sessionId: this.sessionId,
                messageId: message.id,
                rating
              })
            }).catch(() => {});
          };
          upBtn.addEventListener('click', () => sendRate('up'));
          downBtn.addEventListener('click', () => sendRate('down'));
          meta.appendChild(upBtn);
          meta.appendChild(downBtn);
        }
      }

      row.appendChild(meta);
      this.messagesEl.appendChild(row);
      return { row, bubble, cardsWrap, sourcesWrap };
    }

    fillCards(wrap, cards) {
      wrap.innerHTML = '';
      if (!Array.isArray(cards) || !cards.length) return;
      for (const c of cards.slice(0, 4)) {
        if (!c || !c.title) continue;
        const card = document.createElement('div');
        card.className = 'ec-card';
        const imgUrl = sanitizeUrl(c.image);
        if (imgUrl) {
          const img = document.createElement('img');
          img.className = 'ec-card-img';
          img.src = imgUrl;
          img.alt = String(c.title);
          card.appendChild(img);
        }
        const body = document.createElement('div');
        body.className = 'ec-card-body';
        const top = document.createElement('div');
        top.className = 'ec-card-top';
        const title = document.createElement('span');
        title.className = 'ec-card-title';
        title.textContent = String(c.title);
        top.appendChild(title);
        if (c.price) {
          const price = document.createElement('span');
          price.className = 'ec-card-price';
          price.textContent = String(c.price);
          top.appendChild(price);
        }
        body.appendChild(top);
        const metaBits = [c.availability, c.dietary, c.category].filter(Boolean);
        if (metaBits.length) {
          const meta = document.createElement('div');
          meta.className = 'ec-card-meta';
          meta.textContent = metaBits.join(' · ');
          body.appendChild(meta);
        }
        if (c.description) {
          const desc = document.createElement('div');
          desc.className = 'ec-card-desc';
          desc.textContent = String(c.description);
          body.appendChild(desc);
        }
        const href = sanitizeUrl(c.url);
        if (href) {
          const a = document.createElement('a');
          a.className = 'ec-card-link';
          a.href = href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = 'View item →';
          body.appendChild(a);
        }
        card.appendChild(body);
        wrap.appendChild(card);
      }
    }

    fillSources(wrap, sources) {
      wrap.innerHTML = '';
      if (!this.config.showSources || !Array.isArray(sources)) return;
      for (const s of sources.slice(0, 3)) {
        const href = sanitizeUrl(s?.url);
        if (!href) continue;
        const a = document.createElement('a');
        a.className = 'ec-source-link';
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = s.label || 'Source';
        wrap.appendChild(a);
      }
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

    setSendingState(sending) {
      this.isSending = sending;
      this.sendBtn.innerHTML = sending ? ICONS.stop : ICONS.send;
      this.sendBtn.setAttribute('aria-label', sending ? 'Stop generating' : 'Send message');
    }

    stopGenerating() {
      if (this.abortController) {
        this.abortController.abort();
        this.abortController = null;
      }
      this.hideTyping();
      this.setSendingState(false);
    }

    toggleExpand() {
      this.isExpanded = !this.isExpanded;
      this.chatWindow.classList.toggle('ec-expanded', this.isExpanded);
      if (this.expandBtn) {
        this.expandBtn.innerHTML = this.isExpanded ? ICONS.shrink : ICONS.expand;
        const label = this.isExpanded ? 'Restore chat size' : 'Expand chat';
        this.expandBtn.setAttribute('aria-label', label);
        this.expandBtn.setAttribute('title', label);
      }
    }

    togglePanel(name) {
      const next = this.activePanel === name ? null : name;
      this.activePanel = next;
      if (this.settingsPanel) this.settingsPanel.classList.toggle('ec-visible', next === 'settings');
      if (this.settingsBtn) this.settingsBtn.classList.toggle('ec-active', next === 'settings');
      if (this.leadPanel) this.leadPanel.classList.toggle('ec-visible', next === 'lead');
      if (this.leadBtn) this.leadBtn.classList.toggle('ec-active', next === 'lead');
      if (this.messagesEl) this.messagesEl.classList.toggle('ec-dimmed', Boolean(next));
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
      const phoneEl = this.shadow.getElementById('ec-lead-phone');
      const phone = phoneEl ? phoneEl.value.trim() : '';
      const message = this.shadow.getElementById('ec-lead-msg').value.trim();
      const consent = this.shadow.getElementById('ec-lead-consent').checked;
      const submitBtn = this.shadow.getElementById('ec-lead-submit');

      this.leadStatus.textContent = '';
      this.leadStatus.className = 'ec-lead-status';
      submitBtn.disabled = true;

      try {
        const res = await fetch(`${this.config.apiUrl}/leads`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name, email, phone, message,
            consentGiven: consent,
            configId: this.config.configId,
            sessionId: this.sessionId,
            pageUrl: this.getMinimizedPageUrl()
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || 'Could not submit details.');

        this.leadStatus.textContent = data.message || 'Thanks! We received your enquiry.';
        this.leadStatus.className = 'ec-lead-status ok';
        this.leadForm.reset();
        this.shadow.getElementById('ec-lead-consent').checked = false;

        dispatchWidgetEvent('ec:lead', { configId: this.config.configId, leadId: data.leadId });
        if (typeof this.config.onLeadSubmitted === 'function') {
          this.config.onLeadSubmitted({ name, email, leadId: data.leadId });
        }

        setTimeout(() => {
          this.closeLeadForm();
          const confirm = this.createRecord('bot', `Thanks **${name || 'there'}**! Our team received your note and will reply to **${email}**.`);
          this.messages.push(confirm);
          this.appendMessageElement(confirm);
          this.saveMessages();
          this.scrollToBottom();
        }, 700);
      } catch (err) {
        this.leadStatus.textContent = err.message || 'Connection issue. Please try again.';
        this.leadStatus.className = 'ec-lead-status err';
        dispatchWidgetEvent('ec:error', { configId: this.config.configId, type: 'lead' });
      } finally {
        submitBtn.disabled = false;
      }
    }

    async sendMessage(overrideText) {
      if (this.isSending) return;
      const text = String(overrideText !== undefined ? overrideText : this.input.value).trim();
      if (!text) return;

      const chips = this.messagesEl.querySelector('.ec-chips');
      if (chips) chips.remove();

      if (overrideText === undefined) {
        this.input.value = '';
        this.input.style.height = 'auto';
      }

      this.lastFailedMessage = null;
      this.setSendingState(true);
      this.abortController = new AbortController();

      const userMsg = this.createRecord('user', text);
      this.messages.push(userMsg);
      this.appendMessageElement(userMsg);
      this.saveMessages();
      this.scrollToBottom();

      if (typeof this.config.onMessageSent === 'function') this.config.onMessageSent(text);
      this.showTyping();

      try {
        const reply = this.config.enableStreaming && typeof ReadableStream !== 'undefined'
          ? await this.sendStreaming(text, this.abortController.signal)
          : await this.sendStandard(text, this.abortController.signal);

        dispatchWidgetEvent('ec:message', { configId: this.config.configId });
        if (typeof this.config.onMessageReceived === 'function') this.config.onMessageReceived(reply);
      } catch (err) {
        this.hideTyping();
        if (err && err.name === 'AbortError') return;
        this.lastFailedMessage = text;
        const errMsg = this.createRecord(
          'bot',
          'Sorry — we could not reach the assistant right now. Check your connection and try again.',
          { isError: true }
        );
        this.messages.push(errMsg);
        this.appendMessageElement(errMsg);
        this.saveMessages();
        this.scrollToBottom();
        dispatchWidgetEvent('ec:error', { configId: this.config.configId, type: 'chat' });
      } finally {
        this.abortController = null;
        this.setSendingState(false);
        if (this.isOpen) this.input.focus();
      }
    }

    getMinimizedPageUrl() {
      try {
        const loc = global.location;
        if (!loc || !loc.origin) return '';
        const origin = String(loc.origin);
        if (!/^https?:\/\//i.test(origin)) return '';
        return `${origin}${loc.pathname || '/'}`;
      } catch {
        return '';
      }
    }

    getPayload(message) {
      const shareCtx = this.remoteConfig ? this.remoteConfig.sharePageContext !== false : true;
      const payload = {
        message,
        sessionId: this.sessionId,
        configId: this.config.configId
      };
      if (shareCtx) {
        payload.pageContext = {
          title: document.title || '',
          origin: global.location && global.location.origin ? String(global.location.origin) : '',
          pathname: global.location && global.location.pathname ? String(global.location.pathname) : '/'
        };
      }
      if (this.config.customerToken) {
        payload.customerToken = String(this.config.customerToken);
      }
      return payload;
    }

    async sendStandard(message, signal) {
      const res = await fetch(`${this.config.apiUrl}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify(this.getPayload(message))
      });
      const data = await res.json().catch(() => ({}));
      this.hideTyping();
      if (!res.ok) throw new Error(data.error || 'Request failed.');
      if (data.sessionToken) this.saveSessionToken(data.sessionToken);

      const botMsg = this.createRecord('bot', data.response || 'I did not receive a reply.', {
        cards: data.cards || [],
        sources: data.sources || [],
        offerLead: Boolean(data.offerLead)
      });
      this.messages.push(botMsg);
      this.appendMessageElement(botMsg);
      this.saveMessages();
      this.scrollToBottom();
      return botMsg.content;
    }

    async sendStreaming(message, signal) {
      let res;
      try {
        res = await fetch(`${this.config.apiUrl}/chat/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          body: JSON.stringify(this.getPayload(message))
        });
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        return this.sendStandard(message, signal);
      }

      if (res.status === 400 || res.status === 429) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Request failed.');
      }
      if (!res.ok || !res.body) return this.sendStandard(message, signal);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let currentEvent = 'message';
      let accumulated = '';
      let msgRef = null;
      let record = null;

      const ensureBubble = () => {
        if (!msgRef) {
          this.hideTyping();
          record = this.createRecord('bot', '');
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
          if (!line) { currentEvent = 'message'; continue; }
          if (line.startsWith('event:')) { currentEvent = line.slice(6).trim(); continue; }
          if (line.startsWith('data:')) {
            let payload;
            try { payload = JSON.parse(line.slice(5).trim()); } catch { continue; }
            if (currentEvent === 'meta' && payload && typeof payload.sessionToken === 'string') {
              this.saveSessionToken(payload.sessionToken);
            } else if (currentEvent === 'status' && typeof payload.text === 'string') {
              const typingEl = this.shadow.getElementById('ec-typing-el');
              if (typingEl) {
                typingEl.innerHTML = `<span style="width:auto;height:auto;border-radius:0;background:none;animation:none;font-size:12px;color:var(--ec-muted);">${escapeHtml(payload.text)}</span>`;
              }
            } else if (currentEvent === 'chunk' && typeof payload.text === 'string') {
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
              if (msgRef && Array.isArray(payload.cards) && payload.cards.length) {
                record.cards = payload.cards;
                this.fillCards(msgRef.cardsWrap, payload.cards);
              }
              if (msgRef && Array.isArray(payload.sources) && payload.sources.length) {
                record.sources = payload.sources;
                this.fillSources(msgRef.sourcesWrap, payload.sources);
              }
            }
          }
        }
      }

      this.hideTyping();
      if (!accumulated.trim()) return this.sendStandard(message, signal);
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
      this.unreadCount = 0;
      this.updateBadge();
      this.chatWindow.inert = false;
      this.chatWindow.classList.add('ec-open');
      this.chatWindow.setAttribute('aria-hidden', 'false');
      this.bubble.classList.add('ec-hidden');
      setTimeout(() => { this.input.focus(); this.scrollToBottom(); }, 60);
      dispatchWidgetEvent('ec:open', { configId: this.config.configId });
      if (typeof this.config.onWidgetOpen === 'function') this.config.onWidgetOpen();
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
      dispatchWidgetEvent('ec:close', { configId: this.config.configId });
      if (typeof this.config.onWidgetClose === 'function') this.config.onWidgetClose();
    }

    toggle() { if (this.isOpen) this.close(); else this.open(); }
    isWidgetOpen() { return this.isOpen; }

    updateConfig(newConfig = {}) {
      const prevConfigId = this.config.configId;
      const prevToken = this.config.customerToken || '';
      const prevPrefix = this.storagePrefix;
      this.config = this.normalizeConfig({ ...this.config, ...newConfig });
      this.storagePrefix = `ec_v3_${this.config.configId}_${computeIdentityScope(this.config.customerToken)}`;
      this.applyThemeVariables();
      if (this.chatWindow) this.chatWindow.setAttribute('aria-label', this.config.title);
      const tokenChanged = (this.config.customerToken || '') !== prevToken;
      if (this.config.configId !== prevConfigId || tokenChanged || this.storagePrefix !== prevPrefix) {
        this.stopGenerating();
        if (this.activePanel) this.togglePanel(null);
        this.unreadCount = 0;
        this.updateBadge();
        this.lastFailedMessage = null;
        // On logout (token cleared), wipe prior customer's cached local history!
        if (tokenChanged && !this.config.customerToken) {
          safeStorageRemove(`${prevPrefix}_messages`);
          safeStorageRemove(`${prevPrefix}_session`);
          safeStorageRemove(`${prevPrefix}_session_token`);
        }
        this.messages = [];
        this.messagesEl.innerHTML = '';
        this.sessionId = this.loadOrCreateSessionId();
        this.sessionToken = this.loadSessionToken();
        this.restoreOrWelcome();
      }
    }

    applySettingsFromPanel() {
      const overrides = {
        title: this.shadow.getElementById('ec-set-title').value.trim() || this.config.title,
        primaryColor: this.shadow.getElementById('ec-set-primary').value,
        secondaryColor: this.shadow.getElementById('ec-set-secondary').value,
        theme: this.shadow.getElementById('ec-set-theme').value,
        position: this.shadow.getElementById('ec-set-pos').value
      };
      this.updateConfig(overrides);
      safeStorageSet(`${this.storagePrefix}_prefs`, JSON.stringify(overrides));
      this.togglePanel(null);
    }

    resetSettings() {
      safeStorageRemove(`${this.storagePrefix}_prefs`);
      this.config = this.normalizeConfig({ ...DEFAULT_CONFIG, configId: this.config.configId, apiUrl: this.config.apiUrl, showSettingsButton: this.config.showSettingsButton, quickReplies: this.config.quickReplies });
      this.applyThemeVariables();
      this.togglePanel(null);
    }

    async resetConversation() {
      this.stopGenerating();
      const oldSessionId = this.sessionId;
      const oldToken = this.sessionToken;
      let serverDeleteError = null;

      if (oldToken) {
        try {
          const delRes = await fetch(
            `${this.config.apiUrl}/chat/history/${encodeURIComponent(oldSessionId)}?configId=${encodeURIComponent(this.config.configId)}`,
            { method: 'DELETE', headers: { 'X-Session-Token': oldToken } }
          );
          if (!delRes.ok) {
            serverDeleteError = `HTTP ${delRes.status}`;
          }
        } catch {
          serverDeleteError = 'network error';
        }
      }

      this.messages = [];
      this.messagesEl.innerHTML = '';
      safeStorageRemove(`${this.storagePrefix}_messages`);
      this.clearSessionToken();
      this.sessionId = generateOpaqueSessionId();
      if (this.config.persistHistory) safeStorageSet(`${this.storagePrefix}_session`, this.sessionId);
      this.addWelcomeMessage();

      if (serverDeleteError) {
        const notice = this.createRecord('bot', `Started a new conversation view, but could not confirm deleting the previous server session (${serverDeleteError}).`);
        this.appendMessageElement(notice);
        this.scrollToBottom();
      }
    }

    clearMessages() {
      return this.resetConversation();
    }

    destroy() {
      if (this.proactiveTimer) clearTimeout(this.proactiveTimer);
      this.stopGenerating();
      document.removeEventListener('click', this.boundOutsideClick);
      document.removeEventListener('keydown', this.boundKeydown);
      global.removeEventListener('online', this.boundOnline);
      global.removeEventListener('offline', this.boundOffline);
      if (this.mediaQuery && typeof this.mediaQuery.removeEventListener === 'function') {
        this.mediaQuery.removeEventListener('change', this.boundThemeChange);
      }
      if (this.host && this.host.parentNode) this.host.parentNode.removeChild(this.host);
    }
  }

  global.EmbeddableChatbot = EmbeddableChatbot;

  function readScriptTagConfig(scriptEl) {
    if (!scriptEl || !scriptEl.dataset) return null;
    const d = scriptEl.dataset;
    if (!(d.config || d.title || d.color || d.theme || d.position || d.apiUrl || d.welcome)) return null;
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
    if (['light', 'dark', 'system'].includes(d.theme)) cfg.theme = d.theme;
    if (d.position) cfg.position = d.position;
    if (d.apiUrl) cfg.apiUrl = d.apiUrl;
    if (d.open === 'true') cfg.autoExpand = true;
    if (d.leads === 'false') cfg.showLeadCapture = false;
    return cfg;
  }

  const autoConfig = !global.__EMBEDDABLE_CHATBOT_LOADED__
    ? (global.EMBEDDABLE_CHATBOT_CONFIG || readScriptTagConfig(document.currentScript))
    : null;

  if (autoConfig) {
    const start = () => { global.chatbot = new EmbeddableChatbot(autoConfig); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
  }
})(window);
