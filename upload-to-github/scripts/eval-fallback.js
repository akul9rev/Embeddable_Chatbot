'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('../backend/config-store');
const { getStructuredFallbackResponse } = require('../backend/fallback-engine');

const datasetPath = path.join(__dirname, '..', 'test', 'eval-dataset.json');
const cases = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
const configCache = new Map();

function getCfg(id) {
  if (!configCache.has(id)) configCache.set(id, loadConfig(id));
  return configCache.get(id);
}

const byCategory = new Map();
const failures = [];
let passed = 0;

const FORBIDDEN_LEAKS = /GEMINI_API_KEY|default\.json|local demo mode|process\.env|stack trace/i;

for (const tc of cases) {
  const cfg = getCfg(tc.biz);
  const res = getStructuredFallbackResponse(tc.q, cfg, tc.history || []);
  const reasons = [];

  if (FORBIDDEN_LEAKS.test(res.answer)) {
    reasons.push('Leaked internal/developer text');
  }
  if (tc.expectMatch !== undefined && res.matched !== tc.expectMatch) {
    reasons.push(`expected matched=${tc.expectMatch}, got ${res.matched} (intent=${res.intent})`);
  }
  if (tc.mustContain && !res.answer.toLowerCase().includes(tc.mustContain.toLowerCase())) {
    reasons.push(`missing "${tc.mustContain}"`);
  }
  if (tc.mustNotContain && res.answer.toLowerCase().includes(tc.mustNotContain.toLowerCase())) {
    reasons.push(`unexpectedly contained "${tc.mustNotContain}"`);
  }

  const stat = byCategory.get(tc.cat) || { pass: 0, total: 0 };
  stat.total += 1;
  if (reasons.length === 0) {
    passed += 1;
    stat.pass += 1;
  } else {
    failures.push({ biz: tc.biz, cat: tc.cat, q: tc.q, reasons, answer: res.answer.slice(0, 120) });
  }
  byCategory.set(tc.cat, stat);
}

console.log(`Fallback Evaluation: ${passed}/${cases.length} passed (${((passed / cases.length) * 100).toFixed(1)}%)`);
console.log('\nBy category:');
for (const [cat, s] of [...byCategory.entries()].sort()) {
  console.log(`  ${cat.padEnd(14)} ${s.pass}/${s.total}`);
}

if (failures.length > 0) {
  console.log(`\nFailures (${failures.length}):`);
  for (const f of failures) {
    console.log(`  [${f.biz} / ${f.cat}] "${f.q}" -> ${f.reasons.join('; ')}`);
    console.log(`     reply: ${f.answer.replace(/\n/g, ' ')}`);
  }
  process.exitCode = 1;
}
