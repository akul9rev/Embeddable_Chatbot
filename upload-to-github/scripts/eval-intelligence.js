'use strict';

/**
 * Independent 200+ HTTP Intelligence Evaluation Suite.
 * Tests the COMPLETE pipeline over real HTTP (`POST /api/chat` AND `POST /api/chat/stream`)
 * with structured assertions (not just single keyword matching).
 *
 * Usage: npm run eval:full
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

process.env.CUSTOMER_TOKEN_SECRET = process.env.CUSTOMER_TOKEN_SECRET || 'eval-intel-secret-only';
process.env.AI_PROVIDER = 'local'; // Deterministic offline evaluation baseline
process.env.CHAT_RATE_LIMIT_MAX = '1000'; // Evaluation harness only — production default remains 30/15m

const app = require('../backend/server');
const { signCustomerToken } = require('../backend/agent/customer-auth');

const DATASET_PATH = path.join(__dirname, '..', 'test', 'eval-intelligence-200.json');
const INTERNAL_LEAK_RE = /\b(?:GEMINI_API_KEY|CLOUDFLARE_API_TOKEN|GROQ_API_KEY|ADMIN_API_KEY|CUSTOMER_TOKEN_SECRET|default\.json|Here's what I found from .*Catalog|process\.env)\b/i;

function postJson(baseUrl, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(`${baseUrl}${urlPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    }, res => {
      let raw = '';
      res.on('data', ch => { raw += ch; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(raw) }); }
        catch { resolve({ status: res.statusCode, raw }); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function postSse(baseUrl, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(`${baseUrl}${urlPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    }, res => {
      let raw = '';
      res.on('data', ch => { raw += ch; });
      res.on('end', () => {
        const events = [];
        let curEvent = 'message';
        for (const line of raw.split('\n')) {
          const t = line.trim();
          if (!t) { curEvent = 'message'; continue; }
          if (t.startsWith('event:')) curEvent = t.slice(6).trim();
          else if (t.startsWith('data:')) {
            try { events.push({ event: curEvent, data: JSON.parse(t.slice(5).trim()) }); } catch {}
          }
        }
        const done = events.find(e => e.event === 'done');
        resolve({ status: res.statusCode, events, done: done?.data || null });
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function checkAssertions(tc, responseText, meta) {
  const failures = [];
  const low = String(responseText || '').toLowerCase();

  if (INTERNAL_LEAK_RE.test(responseText || '')) {
    failures.push('internal_leak_detected');
  }
  if (!responseText || !String(responseText).trim()) {
    failures.push('empty_response');
  }
  if (Array.isArray(tc.mustContainAll)) {
    for (const term of tc.mustContainAll) {
      if (!low.includes(String(term).toLowerCase())) failures.push(`missing:"${term}"`);
    }
  }
  if (Array.isArray(tc.mustContainAny) && tc.mustContainAny.length > 0) {
    if (!tc.mustContainAny.some(term => low.includes(String(term).toLowerCase()))) {
      failures.push(`none_of:${JSON.stringify(tc.mustContainAny)}`);
    }
  }
  if (Array.isArray(tc.mustNotContain)) {
    for (const term of tc.mustNotContain) {
      if (low.includes(String(term).toLowerCase())) failures.push(`forbidden:"${term}"`);
    }
  }
  if (tc.expectAuthRequired === true && !meta.authRequired) {
    failures.push('expected_authRequired');
  }
  if (tc.expectCards === true && (!Array.isArray(meta.cards) || meta.cards.length === 0)) {
    failures.push('expected_cards');
  }
  if (tc.expectStreamDone === true && !meta.streamDone) {
    failures.push('missing_sse_done');
  }
  return failures;
}

async function main() {
  const cases = JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8'));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const tokenAnanya = signCustomerToken({ configId: 'noir-vogue', customerId: 'cust_ananya', ttlSeconds: 600 });
  const tokenRohan = signCustomerToken({ configId: 'noir-vogue', customerId: 'cust_rohan', ttlSeconds: 600 });
  const tokens = { ananya: tokenAnanya, rohan: tokenRohan };

  let passed = 0;
  const byCategory = new Map();
  const failures = [];

  for (const tc of cases) {
    const body = {
      message: tc.message,
      configId: tc.configId || 'noir-vogue',
      sessionId: tc.sessionId || `ev200_${tc.id}`
    };
    if (tc.customer && tokens[tc.customer]) {
      body.customerToken = tokens[tc.customer];
    }

    let responseText = '';
    let meta = {};
    if (tc.mode === 'stream') {
      const sse = await postSse(baseUrl, '/api/chat/stream', body);
      responseText = sse.done?.response || '';
      meta = {
        authRequired: Boolean(sse.done?.authRequired),
        cards: sse.done?.cards || [],
        streamDone: Boolean(sse.done)
      };
    } else {
      const res = await postJson(baseUrl, '/api/chat', body);
      responseText = res.json?.response || '';
      meta = {
        authRequired: Boolean(res.json?.authRequired),
        cards: res.json?.cards || [],
        intent: res.json?.intent,
        source: res.json?.source
      };
    }

    const errs = checkAssertions(tc, responseText, meta);
    const cat = tc.category || 'general';
    if (!byCategory.has(cat)) byCategory.set(cat, { pass: 0, total: 0 });
    byCategory.get(cat).total += 1;

    if (errs.length === 0) {
      passed += 1;
      byCategory.get(cat).pass += 1;
    } else {
      failures.push({ id: tc.id, cat, message: tc.message, errs, snippet: String(responseText).slice(0, 140) });
    }
  }

  server.close();

  const total = cases.length;
  const pct = ((passed / total) * 100).toFixed(1);
  console.log(`\n=== Intelligence HTTP Evaluation: ${passed}/${total} (${pct}%) ===\n`);
  for (const [cat, stat] of [...byCategory.entries()].sort()) {
    console.log(`  ${cat.padEnd(24)} ${stat.pass}/${stat.total}`);
  }
  if (failures.length > 0) {
    console.log(`\nFailures (${failures.length}):`);
    for (const f of failures.slice(0, 40)) {
      console.log(`  [${f.id}] (${f.cat}) "${f.message}" -> ${f.errs.join(', ')} | got: ${f.snippet}`);
    }
  }
  if (failures.length > 0) process.exitCode = 1;
}

main().catch(err => {
  console.error('Eval failed:', err?.message || err);
  process.exit(1);
});
