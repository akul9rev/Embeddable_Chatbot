'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

delete process.env.GEMINI_API_KEY;
delete process.env.DATABASE_URL;
process.env.REQUIRE_PERSISTENT_DB = 'false';
process.env.ADMIN_API_KEY = 'v3-superadmin-test-key';
process.env.BUSINESS_API_KEYS = JSON.stringify({ 'brightleaf-clinic': 'clinic-scoped-key-123' });
process.env.ALLOWED_ORIGINS = '*';
process.env.STORE_CONVERSATIONS = 'true';

const app = require('../backend/server');
const { getStructuredFallbackResponse } = require('../backend/fallback-engine');
const {
  loadConfig,
  createBlankConfig,
  toPublicWidgetConfig,
  buildSystemInstruction,
  isPlaceholderEmail,
  getConfigWarnings
} = require('../backend/config-store');
const { isBlockedIp, validateUrlSyntax, parseRobotsTxt, isPathAllowedByRobots, extractMetadataFromHtml } = require('../backend/url-inspector');
const { importStructuredKnowledge } = require('../backend/knowledge-importer');
const { notifyLeadWebhook, sendWithRetry } = require('../backend/notifications');
const { StorageAdapter } = require('../backend/storage');

let server;
let baseUrl;
const storeDir = path.join(__dirname, '..', 'data', 'store');

function req(urlPath, options = {}) {
  return fetch(`${baseUrl}${urlPath}`, options);
}

const adminHeaders = { 'Content-Type': 'application/json', 'X-Admin-Key': 'v3-superadmin-test-key' };
const clinicHeaders = { 'Content-Type': 'application/json', 'X-Admin-Key': 'clinic-scoped-key-123' };

before(async () => {
  await new Promise(resolve => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  if (fs.existsSync(storeDir)) {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

describe('Phase 1: Zero placeholders & regression fixes', () => {
  it('removes developer placeholders from all demo configs and fallback replies', () => {
    for (const id of ['default', 'noir-vogue', 'spice-garden', 'apex-academy', 'maya-studio', 'brightleaf-clinic']) {
      const cfg = loadConfig(id);
      const serialized = JSON.stringify(cfg);
      assert.doesNotMatch(serialized, /Customize this section|default\.json|GEMINI_API_KEY/i);
      const unknown = getStructuredFallbackResponse('Do you ship to Antarctica?', cfg);
      assert.doesNotMatch(unknown.answer, /GEMINI_API_KEY|local demo mode|default\.json/i);
    }
  });

  it('handles mixed intent: "Thanks, what are your opening hours?"', () => {
    const cfg = loadConfig('noir-vogue');
    const res = getStructuredFallbackResponse('Thanks, what are your opening hours?', cfg);
    assert.equal(res.matched, true);
    assert.equal(res.intent, 'hours');
    assert.match(res.answer, /10:00 AM/);
  });

  it('answers every quick reply on Noir Vogue meaningfully', () => {
    const cfg = loadConfig('noir-vogue');
    for (const qr of cfg.quickReplies) {
      const res = getStructuredFallbackResponse(qr, cfg);
      assert.equal(res.matched, true, `Quick reply "${qr}" failed to match`);
      assert.doesNotMatch(res.answer, /GEMINI_API_KEY|local demo mode/i);
    }
  });

  it('createBlankConfig never invents hours, prices, ratings, or example.com emails', () => {
    const blank = createBlankConfig('real-bakery', { businessName: 'Fresh Crumb Bakery' });
    assert.equal(blank.isDemo, false);
    assert.equal(blank.status, 'draft');
    assert.equal(blank.contactEmail, '');
    assert.equal(blank.knowledgeBase.hours, '');
    assert.equal(blank.knowledgeBase.pricing, '');
    assert.equal(blank.rating, '');
    assert.ok(getConfigWarnings(blank).length >= 3);
    assert.equal(isPlaceholderEmail('support@example.com'), true);
    assert.equal(isPlaceholderEmail('hello@freshcrumb.in'), false);
  });

  it('handles follow-up context ("What about Mumbai?")', () => {
    const cfg = loadConfig('noir-vogue');
    const res = getStructuredFallbackResponse('What about Mumbai?', cfg, [
      { role: 'user', content: 'Do you deliver to Delhi?' }
    ]);
    assert.equal(res.matched, true);
    assert.match(res.answer, /2–4 business days/);
  });

  it('strips private fields from public config & hides placeholder emails for non-demo configs', () => {
    const real = createBlankConfig('test-shop', { isDemo: false, contactEmail: 'hi@example.com' });
    const pub = toPublicWidgetConfig(real);
    assert.equal('systemPrompt' in pub, false);
    assert.equal('knowledgeBase' in pub, false);
    assert.equal(pub.contactEmail, '');
    const prompt = buildSystemInstruction(loadConfig('noir-vogue'));
    assert.match(prompt, /APPROVED BUSINESS DATA/);
  });
});

describe('Phase 2: Storage, notifications, auth & importers', () => {
  it('REQUIRE_PERSISTENT_DB=true refuses to start without DATABASE_URL', async () => {
    const strict = new StorageAdapter({ databaseUrl: '', requirePersistent: true });
    await assert.rejects(() => strict.init(), /DATABASE_URL is missing/);
  });

  it('imports CSV, Markdown, and rejects raw PDF parsing honestly', () => {
    const csv = importStructuredKnowledge({
      format: 'csv',
      content: 'question,answer\n"What is shipping?","Free over ₹999."'
    });
    assert.equal(csv.faqs.length, 1);
    assert.equal(csv.faqs[0].approved, false);

    const md = importStructuredKnowledge({
      format: 'markdown',
      content: 'Q: Are you open?\nA: Yes, Mon-Fri.'
    });
    assert.equal(md.faqs.length, 1);

    assert.throws(() => importStructuredKnowledge({ format: 'pdf', content: '%PDF' }), /Paste the extracted text/);
  });

  it('retries transient 500 webhook errors and succeeds', async () => {
    let attempts = 0;
    const result = await notifyLeadWebhook(
      { id: 'lead_retry', configId: 'default', name: 'Test', email: 't@domain.test', message: 'Hi' },
      {
        webhookUrl: 'https://hooks.example.com/lead',
        noDelay: true,
        fetchFn: async () => {
          attempts += 1;
          return attempts < 2 ? { ok: false, status: 500 } : { ok: true, status: 200 };
        }
      }
    );
    assert.equal(result.sent, true);
    assert.equal(attempts, 2);

    const notRetry = await sendWithRetry('https://hooks.example.com/bad', { method: 'POST' }, {
      noDelay: true,
      fetchFn: async () => ({ ok: false, status: 400 })
    });
    assert.equal(notRetry.sent, false);
    assert.equal(notRetry.attempts, 1);
  });
});

describe('Phase 3: Website inspector, robots.txt & SSRF guard', () => {
  it('blocks private/loopback/metadata/IPv4-mapped IPv6 addresses', () => {
    assert.equal(isBlockedIp('127.0.0.1'), true);
    assert.equal(isBlockedIp('10.0.0.1'), true);
    assert.equal(isBlockedIp('172.16.0.1'), true);
    assert.equal(isBlockedIp('192.168.1.5'), true);
    assert.equal(isBlockedIp('169.254.169.254'), true);
    assert.equal(isBlockedIp('::1'), true);
    assert.equal(isBlockedIp('::ffff:127.0.0.1'), true);
    assert.equal(isBlockedIp('93.184.216.34'), false);
    assert.throws(() => validateUrlSyntax('https://user:pass@example.com'));
  });

  it('parses robots.txt disallow rules accurately', () => {
    const rules = parseRobotsTxt('User-agent: *\nDisallow: /admin/\nDisallow: /private');
    assert.equal(isPathAllowedByRobots('/about', rules), true);
    assert.equal(isPathAllowedByRobots('/admin/settings', rules), false);
    assert.equal(isPathAllowedByRobots('/private-page', rules), false);
  });

  it('extracts JSON-LD FAQPage, metadata, theme color, phone, and mailto email', () => {
    const html = `
      <html>
        <head>
          <title>Acme Studio | Web Design</title>
          <meta name="description" content="Fast websites for small businesses." />
          <meta name="theme-color" content="#0F766E" />
          <script type="application/ld+json">
            {"@context":"https://schema.org","@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Do you offer retainers?","acceptedAnswer":{"@type":"Answer","text":"Yes, monthly retainers are available."}}]}
          </script>
        </head>
        <body>
          <a href="mailto:hello@acmestudio.co">Email</a>
          <a href="tel:+919876543210">Call</a>
        </body>
      </html>
    `;
    const out = extractMetadataFromHtml(html, 'https://acmestudio.co');
    assert.equal(out.primaryColor, '#0f766e');
    assert.equal(out.contactEmail, 'hello@acmestudio.co');
    assert.equal(out.contactPhone, '+919876543210');
    assert.equal(out.knowledgeBase.faqs.length, 1);
    assert.equal(out.knowledgeBase.faqs[0].approved, false);
  });
});

describe('HTTP API & End-to-End Admin Workflows', () => {
  it('GET /api/health and /api/ready return v3.0 status', async () => {
    const h = await (await req('/api/health')).json();
    assert.equal(h.status, 'healthy');
    assert.equal(h.version, '3.0.0');
    const r = await (await req('/api/ready')).json();
    assert.equal(r.ready, true);
  });

  it('GET /api/widget/configs lists all 6 example businesses', async () => {
    const data = await (await req('/api/widget/configs')).json();
    for (const id of ['default', 'noir-vogue', 'spice-garden', 'apex-academy', 'maya-studio', 'brightleaf-clinic']) {
      assert.ok(data.configs.some(c => c.id === id), `Missing preset ${id}`);
    }
  });

  it('serves landing page, dashboard, /embed.js, and /embed-frame safely', async () => {
    assert.equal((await req('/')).status, 200);
    assert.equal((await req('/dashboard')).status, 200);

    const embed = await (await req('/embed.js?config=noir-vogue&title=Shop&color=0f766e&theme=system')).text();
    assert.match(embed, /"title":"Shop"/);
    assert.match(embed, /"theme":"system"/);
    assert.match(embed, /document\.currentScript/);

    const frame = await (await req('/embed-frame?config=noir-vogue&title=F%3Cscript%3E')).text();
    assert.doesNotMatch(frame, /<title>F<script>/);
    assert.match(frame, /\\u003cscript>/);
  });

  it('namespaces session state per business config', async () => {
    const sid = 'shared_sid_12345';
    const chatRes = await (await req('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configId: 'noir-vogue', sessionId: sid, message: 'Do you deliver to Delhi?' })
    })).json();
    assert.ok(chatRes.sessionToken);
    const histNv = await (await req(`/api/chat/history/${sid}?configId=noir-vogue`, { headers: { 'X-Session-Token': chatRes.sessionToken } })).json();
    const histSg = await (await req(`/api/chat/history/${sid}?configId=spice-garden`, { headers: { 'X-Session-Token': chatRes.sessionToken } })).json();
    assert.equal(histNv.messages.length, 2);
    assert.equal(histSg.messages.length, 0);
  });

  it('streams multi-chunk SSE responses cleanly', async () => {
    const res = await req('/api/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configId: 'noir-vogue', sessionId: 'sse_v3_12345', message: 'What is your pricing?' })
    });
    const raw = await res.text();
    const chunks = [...raw.matchAll(/event: chunk\ndata: (.+)\n/g)].map(m => JSON.parse(m[1]).text);
    assert.ok(chunks.length > 3);
    assert.match(chunks.join(''), /1,499/);
  });

  it('records unanswered question and promotes approved FAQ to published config', async () => {
    // 1. Create a real business draft
    const createRes = await req('/api/admin/configs', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'test-bakery', businessName: 'Test Bakery' })
    });
    assert.equal(createRes.status, 201);

    for (const configId of ['test-bakery', 'missing-business']) {
      assert.equal((await req('/api/widget/config/' + configId)).status, 404);
      for (const endpoint of ['/api/chat', '/api/chat/stream']) {
        const response = await req(endpoint, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ configId, message: 'Hello' })
        });
        assert.equal(response.status, 404);
        assert.match((await response.json()).error, /published/);
      }
    }
    const preview = await req('/api/chat', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ configId: 'test-bakery', previewDraft: true, message: 'Hello' })
    });
    assert.equal(preview.status, 200);

    // 2. Reject publishing placeholder email
    const badPub = await req('/api/admin/configs/test-bakery/publish', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ config: { id: 'test-bakery', businessName: 'Test Bakery', contactEmail: 'fake@example.com' } })
    });
    assert.equal(badPub.status, 400);

    // 3. Publish cleanly
    const pub = await req('/api/admin/configs/test-bakery/publish', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ config: { id: 'test-bakery', businessName: 'Test Bakery', contactEmail: 'hello@testbakery.in' } })
    });
    assert.equal(pub.status, 200);
    assert.equal((await pub.json()).version, 1);

    // 4. Ask unanswered question
    const ask = await (await req('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configId: 'test-bakery', sessionId: 'bakery_sess_1', message: 'Do you make eggless cakes?' })
    })).json();
    assert.equal(ask.matched, false);

    // Wait briefly for async unanswered recording
    await new Promise(r => setTimeout(r, 80));
    const uqList = await (await req('/api/admin/unanswered?configId=test-bakery', { headers: adminHeaders })).json();
    assert.ok(uqList.items.length >= 1);
    const topic = uqList.items[0];

    // 5. Approve FAQ from unanswered question -> auto-publishes v2
    const approve = await (await req(`/api/admin/unanswered/${topic.id}/approve`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ answer: 'Yes, all cakes can be ordered eggless with 24 hours notice.' })
    })).json();
    assert.equal(approve.version, 2);

    // 6. Ask again -> now answers accurately!
    const ask2 = await (await req('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configId: 'test-bakery', sessionId: 'bakery_sess_2', message: 'Do you make eggless cakes?' })
    })).json();
    assert.equal(ask2.matched, true);
    assert.match(ask2.response, /eggless with 24 hours notice/);

    // 7. Rollback to v1
    const rb = await (await req('/api/admin/configs/test-bakery/rollback', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ version: 1 })
    })).json();
    assert.equal(rb.version, 3);
  });

  it('enforces business-scoped authorization isolation', async () => {
    const okOwn = await req('/api/admin/configs/brightleaf-clinic', { headers: clinicHeaders });
    assert.equal(okOwn.status, 200);
    const denyOther = await req('/api/admin/configs/noir-vogue', { headers: clinicHeaders });
    assert.equal(denyOther.status, 403);
    const denyCreate = await req('/api/admin/configs', {
      method: 'POST',
      headers: clinicHeaders,
      body: JSON.stringify({ id: 'hijack-test' })
    });
    assert.equal(denyCreate.status, 403);
  });

  it('deduplicates rapid leads, updates status/notes, exports safe CSV, and deletes', async () => {
    const leadRes = await req('/api/leads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        configId: 'test-bakery',
        name: '=HYPERLINK("evil")',
        email: 'buyer@testbakery.in',
        message: 'Birthday cake',
        consentGiven: true
      })
    });
    assert.equal(leadRes.status, 201);
    const { leadId } = await leadRes.json();

    const dup = await (await req('/api/leads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configId: 'test-bakery', email: 'buyer@testbakery.in', consentGiven: true })
    })).json();
    assert.equal(dup.duplicate, true);

    const patch = await (await req(`/api/admin/leads/${leadId}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ status: 'qualified', notes: 'Called visitor' })
    })).json();
    assert.equal(patch.lead.status, 'qualified');

    const csv = await (await req('/api/admin/leads/export.csv?configId=test-bakery', { headers: adminHeaders })).text();
    assert.match(csv, /'=HYPERLINK/);

    assert.equal((await req(`/api/admin/leads/${leadId}`, { method: 'DELETE', headers: adminHeaders })).status, 200);
  });

  it('blocks SSRF targets on /api/onboarding/extract and /api/widget/generate-from-url', async () => {
    for (const url of ['http://localhost:3000', 'http://127.0.0.1', 'http://169.254.169.254', 'file:///etc/passwd']) {
      const r1 = await req('/api/widget/generate-from-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
      });
      assert.equal(r1.status, 400);
      const r2 = await req('/api/onboarding/extract', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ url })
      });
      assert.equal(r2.status, 400);
    }
  });
});
