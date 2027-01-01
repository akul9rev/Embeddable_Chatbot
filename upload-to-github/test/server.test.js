'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// Ensure deterministic local fallback test environment
delete process.env.GEMINI_API_KEY;
process.env.ADMIN_API_KEY = 'test-secret-admin-key';
process.env.ALLOWED_ORIGINS = '*';

const app = require('../backend/server');
const { getFallbackResponse } = require('../backend/fallback-engine');
const { loadConfig, toPublicWidgetConfig, buildSystemInstruction } = require('../backend/config-store');
const { isBlockedIp, validateUrlSyntax, extractMetadataFromHtml } = require('../backend/url-inspector');
const { notifyLeadWebhook } = require('../backend/storage');

let server;
let baseUrl;
const leadsFile = path.join(__dirname, '..', 'data', 'leads.json');
let leadsBackup = null;

function request(urlPath, options = {}) {
  return fetch(`${baseUrl}${urlPath}`, options);
}

before(async () => {
  if (fs.existsSync(leadsFile)) {
    leadsBackup = fs.readFileSync(leadsFile, 'utf8');
  }
  await new Promise(resolve => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  if (leadsBackup !== null) {
    fs.writeFileSync(leadsFile, leadsBackup, 'utf8');
  } else if (fs.existsSync(leadsFile)) {
    fs.unlinkSync(leadsFile);
  }
});

describe('Config store & prompt builder', () => {
  it('strips private systemPrompt and knowledgeBase from public config', () => {
    const raw = loadConfig('noir-vogue');
    const pub = toPublicWidgetConfig(raw);
    assert.equal(pub.id, 'noir-vogue');
    assert.equal('systemPrompt' in pub, false);
    assert.equal('knowledgeBase' in pub, false);
    assert.equal(pub.palette.primaryColor, raw.primaryColor);
  });

  it('builds grounded system instruction with KB and page context', () => {
    const raw = loadConfig('noir-vogue');
    const prompt = buildSystemInstruction(raw, { title: 'Coats', url: 'https://example.com/coats' });
    assert.match(prompt, /Noir Vogue/);
    assert.match(prompt, /concierge@noirvogue\.example/);
    assert.match(prompt, /4\.9\/5/);
    assert.match(prompt, /Coats/);
  });

  it('sanitizes invalid config IDs safely back to default', () => {
    const cfg = loadConfig('../../etc/passwd');
    assert.equal(cfg.id, 'default');
  });
});

describe('Fallback engine', () => {
  const cfg = loadConfig('noir-vogue');

  it('answers sizing FAQ questions from knowledge base', () => {
    const reply = getFallbackResponse('How does your sizing fit?', cfg);
    assert.match(reply, /relaxed, tailored drape/i);
  });

  it('answers pricing questions from knowledge base', () => {
    const reply = getFallbackResponse('What is your pricing?', cfg);
    assert.match(reply, /\$48/);
  });

  it('answers review questions using rating proof', () => {
    const reply = getFallbackResponse('Do you have good reviews?', cfg);
    assert.match(reply, /4\.9\/5/);
  });

  it('answers contact questions with email', () => {
    const reply = getFallbackResponse('How can I contact support?', cfg);
    assert.match(reply, /concierge@noirvogue\.example/);
  });
});

describe('HTTP API', () => {
  it('GET /api/health returns healthy status', async () => {
    const res = await request('/api/health');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.status, 'healthy');
    assert.equal(data.aiConfigured, false);
    assert.equal(data.model, 'local-fallback');
    assert.equal(data.storage, 'local-json');
    assert.equal(typeof data.aiRequestsToday, 'number');
  });

  it('GET /api/widget/config/:id returns public config only', async () => {
    const res = await request('/api/widget/config/noir-vogue');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(data.config.id, 'noir-vogue');
    assert.equal(data.config.systemPrompt, undefined);
    assert.equal(data.config.knowledgeBase, undefined);
  });

  it('GET /api/widget/configs lists all 3 example presets', async () => {
    const res = await request('/api/widget/configs');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.configs.some(c => c.id === 'default'));
    assert.ok(data.configs.some(c => c.id === 'noir-vogue'));
    assert.ok(data.configs.some(c => c.id === 'brightleaf-clinic'));
  });

  it('GET /embed.js loads correct widget path and prevents injection', async () => {
    const res = await request('/embed.js?config=%27%3Balert(1)%3B%2F%2F');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /javascript/);
    const body = await res.text();
    assert.match(body, /\/widget\/embeddable-chatbot\.js/);
    assert.match(body, /window\.EmbeddableChatbot/);
    assert.match(body, /document\.currentScript/);
    assert.doesNotMatch(body, /enhanced-chat-widget\.js/);
    assert.doesNotMatch(body, /alert\(1\)/);
  });

  it('GET /embed.js supports safe one-line query overrides', async () => {
    const res = await request('/embed.js?config=noir-vogue&title=Atelier&color=0f766e&theme=light&position=bottom-left');
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /"title":"Atelier"/);
    assert.match(body, /"primaryColor":"#0f766e"/);
    assert.match(body, /"theme":"light"/);
    assert.match(body, /"position":"bottom-left"/);

    // Invalid color/theme/position values are ignored safely
    const bad = await request('/embed.js?color=red;alert(1)&theme=neon&position=middle');
    const badBody = await bad.text();
    assert.doesNotMatch(badBody, /alert\(1\)/);
    assert.doesNotMatch(badBody, /"neon"/);
    assert.doesNotMatch(badBody, /"middle"/);
  });

  it('serves static widget and demo pages regardless of cwd', async () => {
    const widgetRes = await request('/widget/embeddable-chatbot.js');
    assert.equal(widgetRes.status, 200);
    const demoRes = await request('/');
    assert.equal(demoRes.status, 200);
    const html = await demoRes.text();
    assert.match(html, /Embeddable Chatbot/);
  });

  it('POST /api/chat validates empty messages', async () => {
    const res = await request('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '   ' })
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/chat returns fallback reply and saves/clears session history', async () => {
    const sessionId = 'test_session_12345';
    const chatRes = await request('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'What is your return policy?',
        sessionId,
        configId: 'noir-vogue'
      })
    });
    assert.equal(chatRes.status, 200);
    const chatData = await chatRes.json();
    assert.equal(chatData.success, true);
    assert.equal(chatData.isAI, false);
    assert.equal(chatData.source, 'fallback');
    assert.match(chatData.response, /30 days/i);

    const histRes = await request(`/api/chat/history/${sessionId}`);
    const histData = await histRes.json();
    assert.equal(histData.messages.length, 2);

    const delRes = await request(`/api/chat/history/${sessionId}`, { method: 'DELETE' });
    const delData = await delRes.json();
    assert.equal(delData.cleared, true);

    const emptyHist = await (await request(`/api/chat/history/${sessionId}`)).json();
    assert.equal(emptyHist.messages.length, 0);
  });

  it('POST /api/chat/stream streams SSE chunk and done events', async () => {
    const res = await request('/api/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'What is your pricing?',
        sessionId: 'stream_session_12345',
        configId: 'noir-vogue'
      })
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    const raw = await res.text();
    assert.match(raw, /event: meta/);
    assert.match(raw, /event: chunk/);
    assert.match(raw, /event: done/);
    const chunkMatches = [...raw.matchAll(/event: chunk\ndata: (.+)\n/g)].map(m => JSON.parse(m[1]).text);
    assert.ok(chunkMatches.length > 3, `expected multiple streamed chunks, got ${chunkMatches.length}`);
    const assembled = chunkMatches.join('');
    assert.match(assembled, /\$48/);
    assert.match(assembled, /\$240/);
  });

  it('POST /api/leads validates email, saves lead, and protects GET /api/leads', async () => {
    const badRes = await request('/api/leads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alice', email: 'not-an-email' })
    });
    assert.equal(badRes.status, 400);

    const goodRes = await request('/api/leads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice',
        email: 'alice@example.com',
        message: 'Interested in styling',
        configId: 'noir-vogue'
      })
    });
    assert.equal(goodRes.status, 201);
    const goodData = await goodRes.json();
    assert.equal(goodData.success, true);
    assert.ok(goodData.leadId);

    const unauthRes = await request('/api/leads');
    assert.equal(unauthRes.status, 401);

    const authRes = await request('/api/leads', {
      headers: { 'X-Admin-Key': 'test-secret-admin-key' }
    });
    assert.equal(authRes.status, 200);
    const authData = await authRes.json();
    assert.ok(authData.leads.some(l => l.email === 'alice@example.com'));

    // DELETE requires admin key and deletes cleanly
    const delUnauth = await request(`/api/leads/${goodData.leadId}`, { method: 'DELETE' });
    assert.equal(delUnauth.status, 401);

    const delOk = await request(`/api/leads/${goodData.leadId}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Key': 'test-secret-admin-key' }
    });
    assert.equal(delOk.status, 200);
    assert.equal((await delOk.json()).deleted, true);

    const delMissing = await request(`/api/leads/${goodData.leadId}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Key': 'test-secret-admin-key' }
    });
    assert.equal(delMissing.status, 404);
  });

  it('GET /embed-frame returns standalone iframe HTML safely', async () => {
    const res = await request('/embed-frame?config=noir-vogue&title=Frame%20%3Cscript%3E&color=0f766e&theme=light');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
    const html = await res.text();
    assert.match(html, /\/widget\/embeddable-chatbot\.js/);
    assert.match(html, /"#0f766e"/);
    assert.match(html, /"theme":"light"/);
    assert.doesNotMatch(html, /<title>Frame <script>/);
    assert.match(html, /\\u003cscript>/);
  });

  it('POST /api/widget/generate-from-url blocks SSRF/private targets', async () => {
    const blockedUrls = [
      'http://localhost:3000',
      'http://127.0.0.1:8080',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/admin',
      'http://192.168.1.1',
      'http://[::1]/',
      'file:///etc/passwd',
      'not a url'
    ];
    for (const url of blockedUrls) {
      const res = await request('/api/widget/generate-from-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
      });
      assert.equal(res.status, 400, `Expected 400 for blocked URL: ${url}`);
    }
  });
});

describe('URL inspector & SSRF guard', () => {
  it('blocks private, loopback, link-local, and IPv4-mapped IPv6 addresses', () => {
    assert.equal(isBlockedIp('127.0.0.1'), true);
    assert.equal(isBlockedIp('10.2.3.4'), true);
    assert.equal(isBlockedIp('172.16.0.5'), true);
    assert.equal(isBlockedIp('192.168.0.1'), true);
    assert.equal(isBlockedIp('169.254.169.254'), true);
    assert.equal(isBlockedIp('::1'), true);
    assert.equal(isBlockedIp('::ffff:127.0.0.1'), true);
    assert.equal(isBlockedIp('93.184.216.34'), false);
    assert.throws(() => validateUrlSyntax('https://user:pass@example.com'));
  });

  it('extracts title, description, theme color, and mailto email from HTML', () => {
    const sample = `
      <html>
        <head>
          <title>Acme Studio | Design Tools</title>
          <meta property="og:site_name" content="Acme Studio" />
          <meta name="description" content="Simple tools for modern teams." />
          <meta name="theme-color" content="#0F766E" />
        </head>
        <body>
          <a href="mailto:hello@acmestudio.com?subject=Hi">Email us</a>
        </body>
      </html>
    `;
    const cfg = extractMetadataFromHtml(sample, 'https://acmestudio.com');
    assert.equal(cfg.businessName, 'Acme Studio');
    assert.equal(cfg.title, 'Acme Studio');
    assert.equal(cfg.primaryColor, '#0f766e');
    assert.equal(cfg.contactEmail, 'hello@acmestudio.com');
    assert.equal(cfg.configId, 'acmestudio');
    assert.match(cfg.welcomeMessage, /Simple tools for modern teams/);
  });
});

describe('Storage webhook & third preset', () => {
  it('answers Brightleaf Dental clinic FAQs from fallback engine', () => {
    const clinic = loadConfig('brightleaf-clinic');
    assert.match(getFallbackResponse('Which insurance plans do you accept?', clinic), /Delta Dental/);
    assert.match(getFallbackResponse('What are your clinic hours?', clinic), /8:00 AM/);
  });

  it('dispatches formatted lead webhook payloads and skips missing URLs', async () => {
    const skipped = await notifyLeadWebhook({ id: 'lead_1' }, { webhookUrl: '' });
    assert.equal(skipped.sent, false);

    let captured = null;
    const sent = await notifyLeadWebhook(
      { id: 'lead_2', name: 'Bob', email: 'bob@example.com', message: 'Book exam', configId: 'brightleaf-clinic' },
      {
        webhookUrl: 'https://hooks.example.com/test',
        fetchFn: async (url, init) => {
          captured = { url, body: JSON.parse(init.body) };
          return { ok: true, status: 200 };
        }
      }
    );
    assert.equal(sent.sent, true);
    assert.equal(captured.url, 'https://hooks.example.com/test');
    assert.equal(captured.body.event, 'lead.created');
    assert.match(captured.body.text, /bob@example\.com/);
  });
});
