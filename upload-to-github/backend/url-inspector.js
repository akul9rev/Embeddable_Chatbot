'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');

const MAX_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 6000;
const MAX_REDIRECTS = 3;
const MAX_PAGES = 6;
const BOT_USER_AGENT = 'EmbeddableChatbotBot/3.0';

const BLOCKED_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'ip6-localhost',
  'ip6-loopback'
]);

const RELEVANT_LINK_PATTERN = /\/(about|about-us|services|products|pricing|plans|faq|faqs|help|contact|contact-us|hours|shipping|delivery|returns|refund|policy|policies|book|booking|appointment)\b/i;

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && parts[2] === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

function isPrivateIPv6(ip) {
  const lower = ip.toLowerCase().split('%')[0];
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (/^fe[89ab]/.test(lower)) return true;
  if (lower.startsWith('ff')) return true;
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice(7);
    if (net.isIPv4(tail)) return isPrivateIPv4(tail);
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isPrivateIPv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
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
  if (!/^https?:\/\//i.test(candidate)) candidate = `https://${candidate}`;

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
  if (!hostname) throw new Error('URL must include a hostname.');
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
    if (isBlockedIp(hostname)) throw new Error('Private or local IP addresses are not allowed.');
    return parsed;
  }
  let records;
  try {
    records = await lookupFn(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error('Could not resolve that domain name.');
  }
  if (!Array.isArray(records) || !records.length) {
    throw new Error('Could not resolve that domain name.');
  }
  for (const r of records) {
    if (!r || !r.address || isBlockedIp(r.address)) {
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
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isInteger(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function stripTags(html) {
  return decodeHtmlEntities(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
  ).trim();
}

function extractMetaContent(html, attrName, attrValue) {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pA = new RegExp(`<meta[^>]*${attrName}\\s*=\\s*["']${escaped}["'][^>]*content\\s*=\\s*["']([^"']*)["'][^>]*>`, 'i');
  const pB = new RegExp(`<meta[^>]*content\\s*=\\s*["']([^"']*)["'][^>]*${attrName}\\s*=\\s*["']${escaped}["'][^>]*>`, 'i');
  const m = html.match(pA) || html.match(pB);
  return m ? decodeHtmlEntities(m[1]).trim() : '';
}

function parseRobotsTxt(robotsText) {
  const disallowed = [];
  const lines = String(robotsText || '').split(/\r?\n/);
  let applies = false;
  for (const rawLine of lines) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const [rawKey, ...rest] = line.split(':');
    const key = (rawKey || '').trim().toLowerCase();
    const val = rest.join(':').trim();
    if (key === 'user-agent') {
      applies = val === '*' || /embeddablechatbotbot/i.test(val);
    } else if (applies && key === 'disallow' && val) {
      disallowed.push(val);
    }
  }
  return disallowed;
}

function isPathAllowedByRobots(pathname, disallowedRules) {
  for (const rule of disallowedRules) {
    if (rule === '/') return false;
    if (pathname.startsWith(rule)) return false;
  }
  return true;
}

function extractJsonLd(html) {
  const blocks = [...String(html || '').matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  const faqs = [];
  const info = {};

  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    const type = String(node['@type'] || '');
    if (/FAQPage/i.test(type) && Array.isArray(node.mainEntity)) {
      for (const q of node.mainEntity) {
        const question = String(q?.name || '').trim().slice(0, 300);
        const answer = stripTags(q?.acceptedAnswer?.text || '').slice(0, 1200);
        if (question && answer) faqs.push({ question, answer });
      }
    }
    if (/Organization|LocalBusiness|Store|Restaurant|MedicalBusiness|EducationalOrganization/i.test(type)) {
      if (node.name && !info.name) info.name = String(node.name).trim().slice(0, 80);
      if (node.description && !info.description) info.description = stripTags(node.description).slice(0, 500);
      if (node.email && !info.email) info.email = String(node.email).replace(/^mailto:/i, '').trim();
      if (node.telephone && !info.phone) info.phone = String(node.telephone).trim();
      if (node.openingHours && !info.hours) {
        info.hours = Array.isArray(node.openingHours) ? node.openingHours.join('; ') : String(node.openingHours);
      }
      if (node.address && typeof node.address === 'object' && !info.location) {
        info.location = [
          node.address.streetAddress,
          node.address.addressLocality,
          node.address.addressRegion,
          node.address.postalCode,
          node.address.addressCountry
        ].filter(Boolean).join(', ');
      }
      if (node.logo && !info.logo) {
        info.logo = typeof node.logo === 'string' ? node.logo : node.logo.url || '';
      }
    }
    if (Array.isArray(node['@graph'])) visit(node['@graph']);
  };

  for (const m of blocks) {
    try {
      visit(JSON.parse(m[1]));
    } catch {
      // ignore invalid JSON-LD
    }
  }
  return { faqs, info };
}

function extractSameOriginLinks(html, baseUrl) {
  const base = new URL(baseUrl);
  const found = [];
  const seen = new Set([base.href]);

  for (const m of String(html || '').matchAll(/href\s*=\s*["']([^"'#]+)["']/gi)) {
    const raw = m[1].trim();
    if (/^(mailto:|tel:|javascript:|data:)/i.test(raw)) continue;
    try {
      const target = new URL(raw, base);
      if (target.origin !== base.origin) continue;
      if (target.pathname === base.pathname && target.pathname !== '/') continue;
      if (!RELEVANT_LINK_PATTERN.test(target.pathname)) continue;
      const cleanHref = `${target.origin}${target.pathname}`;
      if (seen.has(cleanHref)) continue;
      seen.add(cleanHref);
      found.push(cleanHref);
    } catch {
      // ignore invalid link
    }
  }
  return found.slice(0, MAX_PAGES - 1);
}

function slugify(text, fallback = 'my-site') {
  const clean = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return clean || fallback;
}

function extractMetadataFromHtml(html, sourceUrl) {
  const safeHtml = String(html || '').slice(0, MAX_BYTES);
  const nowIso = new Date().toISOString();
  let hostname = 'website';
  let origin = '';
  try {
    const u = new URL(sourceUrl);
    hostname = u.hostname.replace(/^www\./i, '');
    origin = u.origin;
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

  const iconMatch = safeHtml.match(/<link[^>]*rel\s*=\s*["'](?:shortcut\s+)?icon["'][^>]*href\s*=\s*["']([^"']+)["']/i);
  let logoUrl = '';
  if (iconMatch && origin) {
    try {
      logoUrl = new URL(iconMatch[1], sourceUrl).toString();
    } catch {
      logoUrl = '';
    }
  }

  const mailtoMatches = [...safeHtml.matchAll(/href\s*=\s*["']mailto:([^"'?\s]+)(?:\?[^"']*)?["']/gi)]
    .map(m => decodeHtmlEntities(m[1]).trim().toLowerCase())
    .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  const telMatches = [...safeHtml.matchAll(/href\s*=\s*["']tel:([^"']+)["']/gi)]
    .map(m => decodeHtmlEntities(m[1]).replace(/[^\d+().\s-]/g, '').trim())
    .filter(p => p.length >= 7);

  const socialLinks = [];
  for (const m of safeHtml.matchAll(/href\s*=\s*["'](https?:\/\/(?:www\.)?(?:instagram|linkedin|twitter|x|facebook|youtube)\.com\/[^"']+)["']/gi)) {
    const u = m[1];
    if (!socialLinks.includes(u)) socialLinks.push(u);
  }
  const bookingMatch = safeHtml.match(/href\s*=\s*["'](https?:\/\/(?:calendly\.com|cal\.com)[^"']+)["']/i);

  const jsonLd = extractJsonLd(safeHtml);
  if (jsonLd.info.logo && !logoUrl) {
    try {
      const candidate = new URL(jsonLd.info.logo, sourceUrl);
      if (candidate.protocol === 'https:' || candidate.protocol === 'http:') {
        logoUrl = candidate.toString();
      }
    } catch {
      // ignore invalid JSON-LD logo URL
    }
  }

  const fallbackName = hostname.split('.')[0] || 'My Business';
  const rawName = (jsonLd.info.name || ogSiteName || rawTitle.split(/[|–—-]/)[0] || ogTitle || fallbackName).trim();
  const businessName = rawName.slice(0, 60) || 'My Business';
  const configId = slugify(hostname.split('.')[0] || businessName);
  const contactEmail = jsonLd.info.email || mailtoMatches[0] || '';
  const contactPhone = jsonLd.info.phone || telMatches[0] || '';
  const finalDesc = (jsonLd.info.description || description).slice(0, 500);

  const welcomeMessage = finalDesc
    ? `Hi! Welcome to ${businessName}. How can I help you today?`
    : `Hi! Welcome to ${businessName}. How can I help you today?`;

  return {
    configId,
    businessName,
    title: businessName,
    subtitle: 'Here to help',
    welcomeMessage,
    placeholder: 'Ask a question...',
    primaryColor,
    secondaryColor: primaryColor,
    theme: 'light',
    position: 'bottom-right',
    logoUrl,
    contactEmail,
    contactPhone,
    bookingUrl: bookingMatch ? bookingMatch[1] : '',
    location: jsonLd.info.location || '',
    quickReplies: [
      contactEmail || contactPhone ? 'Contact us' : 'How can you help?'
    ],
    knowledgeBase: {
      description: finalDesc,
      services: [],
      products: [],
      pricing: '',
      hours: jsonLd.info.hours || '',
      location: jsonLd.info.location || '',
      shippingPolicy: '',
      returnPolicy: '',
      refundPolicy: '',
      bookingInfo: '',
      links: socialLinks.slice(0, 6).map(url => ({ label: new URL(url).hostname.replace(/^www\./, ''), url, type: 'social' })),
      faqs: jsonLd.faqs.map((f, idx) => ({
        id: `ext_faq_${idx + 1}`,
        question: f.question,
        answer: f.answer,
        sourceUrl,
        verified: false,
        approved: false,
        extractedAt: nowIso
      })),
      sources: [{ url: sourceUrl, title: rawTitle.slice(0, 160), extractedAt: nowIso }]
    },
    source: {
      url: sourceUrl,
      title: rawTitle.slice(0, 160),
      description: finalDesc.slice(0, 300),
      themeColor: themeColorMatch ? primaryColor : null,
      emailsFound: [...new Set([contactEmail, ...mailtoMatches].filter(Boolean))].slice(0, 5),
      phonesFound: [...new Set([contactPhone, ...telMatches].filter(Boolean))].slice(0, 3),
      socialLinks: socialLinks.slice(0, 6),
      extractedAt: nowIso
    }
  };
}

async function readLimitedText(response, maxBytes = MAX_BYTES) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return (await response.text()).slice(0, maxBytes);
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
      if (remaining > 0) result += decoder.decode(value.subarray(0, remaining), { stream: false });
      await reader.cancel().catch(() => {});
      break;
    }
    result += decoder.decode(value, { stream: true });
  }
  return result + decoder.decode();
}

async function safeFetchPage(rawUrl, options = {}) {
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
          'User-Agent': BOT_USER_AGENT,
          Accept: options.accept || 'text/html,application/xhtml+xml;q=0.9'
        }
      });
    } catch (error) {
      if (error && error.name === 'AbortError') throw new Error('Timed out while fetching that website.');
      throw new Error('Failed to fetch that website.');
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get('location');
      if (!loc || attempt === MAX_REDIRECTS) throw new Error('Too many redirects.');
      currentUrl = new URL(loc, parsed).toString();
      continue;
    }

    return { response, finalUrl: parsed.toString() };
  }
  throw new Error('Could not fetch page.');
}

async function fetchWebsiteConfig(rawUrl, options = {}) {
  const { response, finalUrl } = await safeFetchPage(rawUrl, options);
  if (!response.ok) throw new Error(`Website returned HTTP ${response.status}.`);
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
    throw new Error('That URL did not return an HTML page.');
  }
  const html = await readLimitedText(response);
  return extractMetadataFromHtml(html, finalUrl);
}

/**
 * Bounded, robots.txt-respecting multi-page extractor for guided onboarding.
 * Visits homepage + up to 5 permitted relevant same-origin pages (About, Pricing, FAQ, Contact, Policies).
 */
async function extractWebsiteOnboarding(rawUrl, options = {}) {
  const nowIso = new Date().toISOString();
  const { response: homeRes, finalUrl: homeUrl } = await safeFetchPage(rawUrl, options);
  if (!homeRes.ok) throw new Error(`Website returned HTTP ${homeRes.status}.`);
  const homeCt = (homeRes.headers.get('content-type') || '').toLowerCase();
  if (homeCt && !homeCt.includes('text/html') && !homeCt.includes('application/xhtml+xml')) {
    throw new Error('That URL did not return an HTML page.');
  }

  const homeHtml = await readLimitedText(homeRes);
  const baseConfig = extractMetadataFromHtml(homeHtml, homeUrl);
  const origin = new URL(homeUrl).origin;

  // Check robots.txt gracefully
  let disallowedRules = [];
  try {
    const { response: robotsRes } = await safeFetchPage(`${origin}/robots.txt`, { ...options, accept: 'text/plain' });
    if (robotsRes.ok) {
      disallowedRules = parseRobotsTxt(await readLimitedText(robotsRes, 32 * 1024));
    }
  } catch {
    // Missing or unreachable robots.txt — proceed conservatively
  }

  const candidateLinks = extractSameOriginLinks(homeHtml, homeUrl).filter(url => {
    try {
      return isPathAllowedByRobots(new URL(url).pathname, disallowedRules);
    } catch {
      return false;
    }
  });

  const visitedPages = [{ url: homeUrl, title: baseConfig.source.title, status: 'extracted', extractedAt: nowIso }];
  const faqSeen = new Set(baseConfig.knowledgeBase.faqs.map(f => f.question.toLowerCase()));
  const extraEmails = new Set(baseConfig.source.emailsFound || []);
  const extraPhones = new Set(baseConfig.source.phonesFound || []);
  const pageLinks = [...baseConfig.knowledgeBase.links];
  const policyCandidates = {
    shippingPolicy: '',
    returnPolicy: '',
    refundPolicy: '',
    hours: baseConfig.knowledgeBase.hours || '',
    pricing: baseConfig.knowledgeBase.pricing || ''
  };

  for (const link of candidateLinks) {
    try {
      const { response: res, finalUrl } = await safeFetchPage(link, options);
      if (!res.ok) continue;
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct && !ct.includes('text/html')) continue;
      const html = await readLimitedText(res, 256 * 1024);
      const parsed = extractMetadataFromHtml(html, finalUrl);
      const plain = stripTags(html);

      visitedPages.push({ url: finalUrl, title: parsed.source.title, status: 'extracted', extractedAt: nowIso });
      baseConfig.knowledgeBase.sources.push({ url: finalUrl, title: parsed.source.title, extractedAt: nowIso });
      pageLinks.push({
        label: new URL(finalUrl).pathname.replace(/^\/|\/$/g, '').split('/')[0] || 'page',
        url: finalUrl,
        type: 'page'
      });

      parsed.source.emailsFound.forEach(e => extraEmails.add(e));
      parsed.source.phonesFound.forEach(p => extraPhones.add(p));

      if (!baseConfig.contactEmail && parsed.contactEmail) baseConfig.contactEmail = parsed.contactEmail;
      if (!baseConfig.contactPhone && parsed.contactPhone) baseConfig.contactPhone = parsed.contactPhone;
      if (!baseConfig.bookingUrl && parsed.bookingUrl) baseConfig.bookingUrl = parsed.bookingUrl;
      if (!baseConfig.knowledgeBase.description && parsed.knowledgeBase.description) {
        baseConfig.knowledgeBase.description = parsed.knowledgeBase.description;
      }

      for (const faq of parsed.knowledgeBase.faqs) {
        const key = faq.question.toLowerCase();
        if (!faqSeen.has(key) && baseConfig.knowledgeBase.faqs.length < 30) {
          faqSeen.add(key);
          baseConfig.knowledgeBase.faqs.push(faq);
        }
      }

      // Extract conservative snippet candidates from policy/hours pages (marked unverified for owner approval!)
      const pLower = new URL(finalUrl).pathname.toLowerCase();
      if (/shipping|delivery/.test(pLower) && !policyCandidates.shippingPolicy) {
        policyCandidates.shippingPolicy = plain.slice(0, 320);
      }
      if (/return/.test(pLower) && !policyCandidates.returnPolicy) {
        policyCandidates.returnPolicy = plain.slice(0, 320);
      }
      if (/refund/.test(pLower) && !policyCandidates.refundPolicy) {
        policyCandidates.refundPolicy = plain.slice(0, 320);
      }
      if (/hours|contact/.test(pLower) && !policyCandidates.hours) {
        const hMatch = plain.match(/(?:mon(?:day)?|hours|open)[^.]{8,140}(?:am|pm|closed)/i);
        if (hMatch) policyCandidates.hours = hMatch[0].trim();
      }
    } catch {
      visitedPages.push({ url: link, title: '', status: 'skipped', extractedAt: nowIso });
    }
  }

  baseConfig.knowledgeBase.links = pageLinks.slice(0, 12);
  baseConfig.source.emailsFound = [...extraEmails].slice(0, 5);
  baseConfig.source.phonesFound = [...extraPhones].slice(0, 3);

  return {
    draftConfig: baseConfig,
    extractedFacts: {
      visitedPages,
      policyCandidates,
      emailsFound: baseConfig.source.emailsFound,
      phonesFound: baseConfig.source.phonesFound,
      faqsExtracted: baseConfig.knowledgeBase.faqs.length,
      robotsChecked: true,
      note: 'All extracted facts start as unverified drafts. Review and approve before publishing.'
    }
  };
}

module.exports = {
  isBlockedIp,
  validateUrlSyntax,
  assertPublicHost,
  parseRobotsTxt,
  isPathAllowedByRobots,
  extractJsonLd,
  extractMetadataFromHtml,
  fetchWebsiteConfig,
  extractWebsiteOnboarding
};
