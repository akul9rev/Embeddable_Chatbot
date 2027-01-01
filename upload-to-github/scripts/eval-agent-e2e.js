'use strict';

/**
 * Full End-to-End HTTP Agent Evaluation Suite.
 *
 * Unlike `eval-fallback.js` (which tests fallback-engine.js directly),
 * this script spins up the REAL Express app and sends HTTP requests through:
 *   /api/chat -> CustomerAuth -> ToolRouter -> Connectors -> FallbackEngine
 * including multi-turn memory, sorting, excludes, comparisons, and ALL 12
 * independent-review scenarios!
 */

const http = require('node:http');

delete process.env.GEMINI_API_KEY;
delete process.env.DATABASE_URL;
process.env.ADMIN_API_KEY = 'e2e-eval-admin-key';
process.env.CUSTOMER_TOKEN_SECRET = 'e2e-eval-hmac-secret-32-chars!!';

const app = require('../backend/server');
const { signCustomerToken } = require('../backend/agent/customer-auth');

const SCENARIOS = [
  // All 12 independent review questions
  { id: 'rev_01', biz: 'noir-vogue', sid: 'eval_jkt_01', q: 'Show jackets under ₹3,500', must: ['Cropped Utility Jacket'], mustNot: ['Tee', 'Trouser', 'Coat'] },
  { id: 'rev_02', biz: 'noir-vogue', sid: 'eval_jkt_01', q: 'What about under ₹3,000?', must: ['couldn\'t find', 'jacket'], mustNot: ['Heavyweight Organic Tee', 'Merino Rib Knit', 'Minimal Leather Tote'] },
  { id: 'rev_03', biz: 'noir-vogue', sid: 's_coat', q: 'Is the Double-Breasted Wool Coat in stock?', must: ['Out of stock'] },
  { id: 'rev_04', biz: 'noir-vogue', sid: 's_jkt2', q: 'Show jackets under ₹2,000', must: ['couldn\'t find', 'jacket'], mustNot: ['Heavyweight Organic Tee'] },
  { id: 'rev_05', biz: 'noir-vogue', sid: 's_shoe', q: 'Do you have shoes under ₹3,000?', must: ['couldn\'t find', 'shoe'], mustNot: ['Heavyweight Organic Tee', 'Merino Rib Knit'] },
  { id: 'rev_06', biz: 'noir-vogue', sid: 's_chp', q: 'Show me the cheapest product', must: ['Heavyweight Organic Tee', '1,499'] },
  { id: 'rev_07', biz: 'noir-vogue', sid: 's_tote', q: 'How much is the Minimal Leather Tote?', must: ['Minimal Leather Tote', '2,499'] },
  { id: 'rev_08', biz: 'spice-garden', sid: 'eval_veg_01', q: 'Show vegan dishes under ₹450', must: ['Malabar Coconut Curry', 'Charred Cauliflower Bowl'], mustNot: ['Cardamom Cold Brew'] },
  { id: 'rev_09', biz: 'spice-garden', sid: 'eval_veg_01', q: 'Only mains please', must: ['Malabar Coconut Curry', 'Charred Cauliflower Bowl'], mustNot: ['Cardamom Cold Brew', 'Masala Chai'] },
  { id: 'rev_10', biz: 'spice-garden', sid: 's_vm', q: 'Show vegan mains under ₹400', must: ['Charred Cauliflower Bowl'], mustNot: ['Cardamom Cold Brew', 'Malabar Coconut Curry'] },
  { id: 'rev_11', biz: 'spice-garden', sid: 's_v150', q: 'Vegan food under ₹150?', must: ['couldn\'t find'] },
  { id: 'rev_12', biz: 'spice-garden', sid: 's_vchp', q: 'What is your cheapest vegan dish?', must: ['cheapest', 'Charred Cauliflower Bowl', '380'], mustNot: ['Cardamom Cold Brew'] },

  // Extra reasoning & multi-turn scenarios
  { id: 'ext_01', biz: 'noir-vogue', sid: 's_exp', q: 'What is your most expensive product?', must: ['Double-Breasted Wool Coat', '7,999'] },
  { id: 'ext_02', biz: 'noir-vogue', sid: 's_cmp', q: 'Compare Heavyweight Organic Tee and Merino Rib Knit', must: ['1,499', '2,899', 'Comparison'.toLowerCase()] },
  { id: 'ext_03', biz: 'noir-vogue', sid: 's_rng', q: 'Show products between ₹2,000 and ₹3,000', must: ['Merino Rib Knit', 'Minimal Leather Tote'], mustNot: ['Heavyweight Organic Tee', 'Pleated Wide-Leg Trouser'] },
  { id: 'ext_04', biz: 'spice-garden', sid: 's_ex', q: 'Show vegan dishes excluding drinks', must: ['Malabar Coconut Curry', 'Charred Cauliflower Bowl'], mustNot: ['Cardamom Cold Brew'] },
  { id: 'ext_05', biz: 'noir-vogue', sid: 's_hi', q: '3000 ke andar kya hai?', must: ['1,499'] },
  { id: 'ext_06', biz: 'default', sid: 's_doc', q: 'How do webhooks work?', must: ['X-CloudDesk-Signature'] },
  { id: 'ext_07', biz: 'brightleaf-clinic', sid: 's_ap', q: 'Any slots available tomorrow?', must: ['10:00 AM', '2:30 PM'], mustNot: ['5:00 PM'] },
  { id: 'ext_08', biz: 'brightleaf-clinic', sid: 's_mx', q: 'Thanks, what are your opening hours?', must: ['8:00 AM'] },
  { id: 'ext_09', biz: 'noir-vogue', sid: 's_oa', q: 'Where is my order ORD-1001?', must: ['sign in'], mustNot: ['Shipped'] },
  { id: 'ext_10', biz: 'noir-vogue', sid: 's_ob', q: 'Where is my order ORD-1001?', tokenFor: 'cust_ananya', must: ['ORD-1001', 'Shipped'] },
  { id: 'ext_11', biz: 'noir-vogue', sid: 's_oc', q: 'Where is my order ORD-1002?', tokenFor: 'cust_ananya', mustNot: ['Cropped Utility Jacket'] },
  { id: 'ext_12', biz: 'noir-vogue', sid: 's_uns', q: 'Do you deliver internationally?', must: ['confirmed information'] }
];

async function run() {
  const srv = http.createServer(app);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  let passed = 0;
  const failures = [];

  for (const sc of SCENARIOS) {
    const body = { configId: sc.biz, sessionId: sc.sid, message: sc.q };
    if (sc.tokenFor) {
      body.customerToken = signCustomerToken({ configId: sc.biz, customerId: sc.tokenFor });
    }
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    const reply = String(data.response || '');
    const low = reply.toLowerCase();
    const errs = [];
    for (const m of sc.must || []) {
      if (!low.includes(m.toLowerCase())) errs.push(`missing "${m}"`);
    }
    for (const mn of sc.mustNot || []) {
      if (low.includes(mn.toLowerCase())) errs.push(`unexpectedly contained "${mn}"`);
    }
    if (errs.length === 0) {
      passed += 1;
    } else {
      failures.push({ id: sc.id, q: sc.q, errs, reply: reply.replace(/\n/g, ' ').slice(0, 140) });
    }
  }

  await new Promise(r => srv.close(r));
  console.log(`Full HTTP Agent E2E Evaluation: ${passed}/${SCENARIOS.length} passed (${((passed / SCENARIOS.length) * 100).toFixed(1)}%)`);
  if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) {
      console.log(`  [${f.id}] "${f.q}" -> ${f.errs.join('; ')}`);
      console.log(`    reply: ${f.reply}`);
    }
    process.exitCode = 1;
  }
}

run();
