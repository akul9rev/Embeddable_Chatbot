'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');

const MAX_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 6000;
const MAX_REDIRECTS = 3;

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa'
];

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'ip6-localhost',
  'ip6-loopback'
]);

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true;                          // 0.0.0.0/8 (unspecified)
  if (a === 10) return true;                         // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true;                        // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true;           // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true;           // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true;    // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true;                         // multicast & reserved
  return false;
}

function isPrivateIPv6(ip) {
  const lower = ip.toLowerCase().split('%')[0];
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique local fc00::/7
  if (/^fe[89ab]/.test(lower)) return true;                          // link-local fe80::/10
  if (lower.startsWith('ff')) return true;                           // multicast
  // IPv4-mapped IPv6 address (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice(7);
    if (net.isIPv4(tail)) return isPrivateIPv4(tail);
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isPrivateIPv4(ipv4);
      }
    }
    return true;
  }
  return false;
}

function isBlockedIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) return isPrivateIPv4(ip);
  if (family === 6) return isPrivateIPv6(ip);
  return true;
}

function validateUrlSyntax(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Please provide a valid website URL.');
  }
  let candidate = rawUrl.trim();
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('Invalid URL format.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are allowed.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new Error('URL must include a hostname.');
  }
  if (BLOCKED_HOSTNAMES.has(hostname) || BLOCKED_HOSTNAME_SUFFIXES.some(s => hostname.endsWith(s))) {
    throw new Error('Private or local addresses are not allowed.');
  }
  if (net.isIP(hostname) && isBlockedIp(hostname)) {
    throw new Error('Private or local IP addresses are not allowed.');
  }

  return parsed;
}

async function assertPublicHost(rawUrl, lookupFn = dns.lookup) {
  const parsed = validateUrlSyntax(rawUrl);
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname)) {
      throw new Error('Private or local IP addresses are not allowed.');
    }
    return parsed;
  }

  let records;
  try {
    records = await lookupFn(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error('Could not resolve that domain name.');
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Could not resolve that domain name.');
  }

  for (const record of records) {
    if (!record || !record.address || isBlockedIp(record.address)) {
      throw new Error('Target domain resolves to a private or blocked IP address.');
    }
  }

  return parsed;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isInteger(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function extractMetaContent(html, attrName, attrValue) {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patternA = new RegExp(
    `<meta[^>]*${attrName}\\s*=\\s*["']${escaped}["'][^>]*content\\s*=\\s*["']([^"']*)["'][^>]*>`,
    'i'
  );
  const patternB = new RegExp(
    `<meta[^>]*content\\s*=\\s*["']([^"']*)["'][^>]*${attrName}\\s*=\\s*["']${escaped}["'][^>]*>`,
    'i'
  );
  const match = html.match(patternA) || html.match(patternB);
  return match ? decodeHtmlEntities(match[1]).trim() : '';
}

function slugify(text, fallback = 'my-site') {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || fallback;
}

function extractMetadataFromHtml(html, sourceUrl) {
  const safeHtml = String(html || '').slice(0, MAX_BYTES);
  let hostname = 'website';
  try {
    hostname = new URL(sourceUrl).hostname.replace(/^www\./i, '');
  } catch {
    // ignore
  }

  const titleMatch = safeHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const rawTitle = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ')).trim() : '';
  const ogSiteName = extractMetaContent(safeHtml, 'property', 'og:site_name');
  const ogTitle = extractMetaContent(safeHtml, 'property', 'og:title');
  const description =
    extractMetaContent(safeHtml, 'name', 'description') ||
    extractMetaContent(safeHtml, 'property', 'og:description') ||
    '';

  const rawThemeColor = extractMetaContent(safeHtml, 'name', 'theme-color');
  const themeColorMatch = rawThemeColor.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  const primaryColor = themeColorMatch ? `#${themeColorMatch[1].toLowerCase()}` : '#18181b';

  const mailtoMatches = [...safeHtml.matchAll(/href\s*=\s*["']mailto:([^"'?\s]+)(?:\?[^"']*)?["']/gi)]
    .map(m => decodeHtmlEntities(m[1]).trim().toLowerCase())
    .filter(email => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
  const contactEmail = mailtoMatches[0] || '';

  const fallbackName = hostname.split('.')[0] || 'Assistant';
  const rawName = (ogSiteName || rawTitle.split(/[|–—-]/)[0] || ogTitle || fallbackName).trim();
  const businessName = rawName.slice(0, 60) || 'Assistant';
  const configId = slugify(hostname.split('.')[0] || businessName);

  const welcomeMessage = description
    ? `Hi! Welcome to ${businessName}. ${description.slice(0, 140)}${description.length > 140 ? '…' : ''} How can I help?`
    : `Hi! Welcome to ${businessName}. How can I help you today?`;

  return {
    configId,
    businessName,
    title: businessName,
    subtitle: 'Online now',
    welcomeMessage,
    placeholder: 'Ask a question...',
    primaryColor,
    secondaryColor: primaryColor,
    theme: 'light',
    position: 'bottom-right',
    contactEmail,
    quickReplies: [
      'What do you offer?',
      'Pricing & plans',
      contactEmail ? 'Contact support' : 'Get in touch'
    ],
    source: {
      url: sourceUrl,
      title: rawTitle.slice(0, 160),
      description: description.slice(0, 300),
      themeColor: themeColorMatch ? primaryColor : null,
      emailsFound: [...new Set(mailtoMatches)].slice(0, 5)
    }
  };
}

async function readLimitedText(response, maxBytes = MAX_BYTES) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let total = 0;
  let result = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      const remaining = Math.max(0, maxBytes - (total - value.byteLength));
      if (remaining > 0) {
        result += decoder.decode(value.subarray(0, remaining), { stream: false });
      }
      await reader.cancel().catch(() => {});
      break;
    }
    result += decoder.decode(value, { stream: true });
  }
  return result + decoder.decode();
}

async function fetchWebsiteConfig(rawUrl, options = {}) {
  const fetchFn = options.fetchFn || global.fetch;
  const lookupFn = options.lookupFn || dns.lookup;
  let currentUrl = rawUrl;

  for (let attempt = 0; attempt <= MAX_REDIRECTS; attempt += 1) {
    const parsed = await assertPublicHost(currentUrl, lookupFn);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    let response;
    try {
      response = await fetchFn(parsed.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'EmbeddableChatbotConfigBot/2.0',
          Accept: 'text/html,application/xhtml+xml;q=0.9'
        }
      });
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new Error('Timed out while fetching that website.');
      }
      throw new Error('Failed to fetch that website.');
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location || attempt === MAX_REDIRECTS) {
        throw new Error('Too many redirects or missing redirect location.');
      }
      currentUrl = new URL(location, parsed).toString();
      continue;
    }

    if (!response.ok) {
      throw new Error(`Website returned HTTP ${response.status}.`);
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
      throw new Error('That URL did not return an HTML page.');
    }

    const html = await readLimitedText(response);
    return extractMetadataFromHtml(html, parsed.toString());
  }

  throw new Error('Could not inspect that website.');
}

module.exports = {
  isBlockedIp,
  validateUrlSyntax,
  assertPublicHost,
  extractMetadataFromHtml,
  fetchWebsiteConfig
};
