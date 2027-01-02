'use strict';

/**
 * Permanent v20 regression suite (from independent reinspection of commit de71cf91):
 *   1. Long-prefix (>80 chars) spreadsheet identity collisions, explicit replacement,
 *      Unicode names, and >2000-char rejection.
 *   2. demo/index.html switchPreset() reverse-order network race condition (both with
 *      AbortController AND non-abortable fetch), loading indicator, error rollback,
 *      retry recovery, and preview/tab/select/snippet synchronization.
 *   3. Full STORE_DIR process isolation across StorageAdapter, ConnectorRegistry,
 *      BusinessProfileStore, and UsageTracker.
 *   4. Empty quotation response after clearing or removing the last item.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

const { JsonConnector } = require('../backend/connectors/json-connector');
const { routeWithDeterministicAgent } = require('../backend/agent/tool-router');
const { applyStateUpdate } = require('../backend/intelligence/conversation-state');
const { StorageAdapter } = require('../backend/storage');
const { ConnectorRegistry } = require('../backend/connectors/registry');
const { BusinessProfileStore } = require('../backend/understanding/business-profile');
const { UsageTracker } = require('../backend/ai/usage-tracker');

async function startTempServer(port, storeDir) {
  const serverPath = path.join(__dirname, '..', 'backend', 'server.js');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      STORE_DIR: storeDir,
      ADMIN_API_KEY: 'test-v20-admin-key',
      CUSTOMER_TOKEN_SECRET: 'test-v20-cust-secret'
    },
    stdio: 'pipe'
  });
  let stderrBuf = '';
  child.stderr.on('data', chunk => { stderrBuf += chunk.toString(); });
  const base = `http://127.0.0.1:${port}`;
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Server start timeout${stderrBuf ? `: ${stderrBuf}` : ''}`)), 12000);
    const poll = async () => {
      try { if ((await fetch(`${base}/api/health`)).ok) { clearTimeout(t); resolve(); return; } } catch {}
      setTimeout(poll, 120);
    };
    child.once('exit', code => {
      clearTimeout(t);
      reject(new Error(`Server exited early (${code})${stderrBuf ? `: ${stderrBuf}` : ''}`));
    });
    poll();
  });
  return { child, base };
}

function makeFakeElement(tag = 'div', attrs = {}) {
  const classes = new Set((attrs.className || '').split(/\s+/).filter(Boolean));
  const listeners = new Map();
  const children = [];
  const attributes = { ...(attrs.attributes || {}) };
  const el = {
    tagName: tag.toUpperCase(),
    textContent: attrs.textContent || '',
    value: attrs.value || '',
    innerHTML: '',
    hidden: Boolean(attrs.hidden),
    dataset: { ...(attrs.dataset || {}) },
    options: [],
    className: attrs.className || '',
    classList: {
      add: (...cs) => cs.forEach(c => classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      toggle: (c, force) => {
        const next = force === undefined ? !classes.has(c) : Boolean(force);
        if (next) classes.add(c); else classes.delete(c);
        return next;
      },
      contains: c => classes.has(c)
    },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatchEvent: async ev => {
      const list = listeners.get(ev.type || ev) || [];
      for (const fn of list) await fn(ev);
    },
    click: async () => {
      const list = listeners.get('click') || [];
      for (const fn of list) await fn({ type: 'click', currentTarget: el, preventDefault() {} });
    },
    appendChild: child => { children.push(child); return child; },
    setAttribute: (k, v) => { attributes[k] = String(v); },
    getAttribute: k => attributes[k],
    add: opt => { el.options.push(opt); },
    children
  };
  return el;
}

function loadDemoSandbox(fetchImpl) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'demo', 'index.html'), 'utf8');
  const scriptBlocks = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (!/\bsrc\s*=/i.test(m[1])) scriptBlocks.push(m[2]);
  }
  assert.ok(scriptBlocks.length >= 4, 'Expected inline scripts in demo/index.html');

  const ids = {
    'status-dot': makeFakeElement('span'),
    'status-text': makeFakeElement('span'),
    'snippet-out': makeFakeElement('pre'),
    'bookmarklet': makeFakeElement('a'),
    'demo-category': makeFakeElement('div'),
    'demo-name': makeFakeElement('h3', { textContent: 'Noir Vogue' }),
    'demo-desc': makeFakeElement('p'),
    'demo-prompts': makeFakeElement('div'),
    'demo-status': makeFakeElement('div', { hidden: true }),
    'demo-status-text': makeFakeElement('span'),
    'demo-retry-btn': makeFakeElement('button', { hidden: true }),
    'cfg-title': makeFakeElement('input', { value: 'Noir Vogue' }),
    'cfg-position': makeFakeElement('select', { value: 'bottom-right' }),
    'hero-try-btn': makeFakeElement('button'),
    'stage-open-btn': makeFakeElement('button'),
    'copy-btn': makeFakeElement('button'),
    'sample': makeFakeElement('select', { value: 'noir-vogue' })
  };

  const presets = ['noir-vogue', 'spice-garden', 'default', 'apex-academy', 'maya-studio', 'brightleaf-clinic'];
  const demoTabs = presets.map((p, i) => makeFakeElement('button', {
    className: i === 0 ? 'demo-tab active' : 'demo-tab',
    textContent: p,
    dataset: { preset: p }
  }));
  const swatches = [
    makeFakeElement('button', { className: 'swatch active', dataset: { color: '#18181b', secondary: '#3f3f46' } }),
    makeFakeElement('button', { className: 'swatch', dataset: { color: '#0f766e', secondary: '#14b8a6' } }),
    makeFakeElement('button', { className: 'swatch', dataset: { color: '#1d4ed8', secondary: '#2563eb' } })
  ];
  const demoStage = makeFakeElement('div', { className: 'demo-stage' });
  const demoTabsWrap = makeFakeElement('div', { className: 'demo-tabs' });

  const chatbotUpdates = [];
  const chatbot = {
    resetCount: 0,
    open() {},
    sendMessage() {},
    updateConfig(cfg) { chatbotUpdates.push(cfg); },
    resetConversation() { this.resetCount += 1; }
  };

  const document = {
    documentElement: makeFakeElement('html'),
    getElementById: id => ids[id] || makeFakeElement('div'),
    querySelector: sel => {
      if (sel === '.demo-stage') return demoStage;
      if (sel === '.demo-tabs') return demoTabsWrap;
      return makeFakeElement('div');
    },
    querySelectorAll: sel => {
      if (sel === '.demo-tab' || sel === '.demo-tab[data-preset]') return demoTabs;
      if (sel === '.swatch') return swatches;
      return [];
    },
    createElement: tag => makeFakeElement(tag),
    addEventListener: () => {}
  };

  const windowObj = {
    location: { origin: 'http://localhost:3000', protocol: 'http:' },
    chatbot,
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: { clipboard: { writeText: async () => {} } }
  };

  const ctx = vm.createContext({
    window: windowObj,
    document,
    location: windowObj.location,
    navigator: windowObj.navigator,
    localStorage: windowObj.localStorage,
    matchMedia: windowObj.matchMedia,
    URLSearchParams,
    AbortController,
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    Option: function Option(text, value) { return { text, value }; },
    alert: () => {},
    console
  });

  // Skip script 0 (dark mode head script) and run the config/demo/sample scripts
  for (let i = 1; i < scriptBlocks.length; i += 1) {
    vm.runInContext(scriptBlocks[i], ctx, { filename: `demo/index.html#script${i + 1}` });
  }

  return { ctx, ids, demoTabs, demoStage, chatbot, chatbotUpdates };
}

describe('v20 Review Fixes', () => {
  it('keeps long-prefix (>80 char) spreadsheets distinct, preserves explicit replacement, keeps Unicode distinct, and rejects >2000-char names', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-v20-'));
    const port = 47000 + Math.floor(Math.random() * 1500);
    const { child, base } = await startTempServer(port, tmpDir);
    const cfgId = `v20-long-${Date.now().toString(36)}`;
    const adminH = { 'Content-Type': 'application/json', 'X-Admin-Key': 'test-v20-admin-key' };

    try {
      await fetch(`${base}/api/admin/configs/${cfgId}/publish`, {
        method: 'POST', headers: adminH,
        body: JSON.stringify({ config: { id: cfgId, businessName: 'Long Prefix Store', isDemo: true, status: 'published' } })
      });

      const sharedPrefix = 'Acme Corp Regional Wholesale Master Product Catalog Export Verified Sheet Alpha — ';
      assert.ok(sharedPrefix.length > 80, 'Prefix must exceed 80 characters');
      const nameA = `${sharedPrefix}Fans Edition`;
      const nameB = `${sharedPrefix}Lights Edition`;

      const resA = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminH,
        body: JSON.stringify({ configId: cfgId, sourceName: nameA, saveAsConnector: true, mode: 'replace', csvText: 'sku,name,price,stock\nF-1,Desk Fan,799,5\n' })
      })).json();
      const resB = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminH,
        body: JSON.stringify({ configId: cfgId, sourceName: nameB, saveAsConnector: true, mode: 'replace', csvText: 'sku,name,price,stock\nL-1,Orbit Lamp,900,4\n' })
      })).json();

      assert.equal(resA.success, true);
      assert.equal(resB.success, true);
      assert.notEqual(resA.savedConnector.id, resB.savedConnector.id, 'Long-prefix names must produce distinct connector IDs');

      // Explicit replacement of sheet A must update A only and leave sheet B untouched
      const resA2 = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminH,
        body: JSON.stringify({ configId: cfgId, sourceName: nameA, saveAsConnector: true, mode: 'replace', csvText: 'sku,name,price,stock\nF-1,Desk Fan,849,6\n' })
      })).json();
      assert.equal(resA2.savedConnector.id, resA.savedConnector.id);

      const listRes = await (await fetch(`${base}/api/admin/connectors?configId=${cfgId}`, { headers: adminH })).json();
      assert.equal(listRes.count, 2, 'Both long-prefix connectors must remain present after replacing sheet A');

      const qFan = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'lp1', message: 'How much is Desk Fan?' })
      })).json();
      assert.ok(qFan.response.includes('₹849'), `Expected updated Desk Fan ₹849, got:\n${qFan.response}`);

      const qLamp = await (await fetch(`${base}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ configId: cfgId, sessionId: 'lp2', message: 'How much is Orbit Lamp?' })
      })).json();
      assert.ok(qLamp.response.includes('₹900'), `Orbit Lamp must remain ₹900, got:\n${qLamp.response}`);

      // Unicode distinctness check inside same isolated store
      const u1 = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminH,
        body: JSON.stringify({ configId: cfgId, sourceName: 'फैन', saveAsConnector: true, mode: 'replace', csvText: 'sku,name,price,stock\nHF-1,Tower Fan,1200,3\n' })
      })).json();
      const u2 = await (await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminH,
        body: JSON.stringify({ configId: cfgId, sourceName: 'लाइट', saveAsConnector: true, mode: 'replace', csvText: 'sku,name,price,stock\nHL-1,Wall Sconce,650,4\n' })
      })).json();
      assert.notEqual(u1.savedConnector.id, u2.savedConnector.id);

      // Overly long sourceName (>2000 chars) rejected cleanly with 400
      const tooLong = await fetch(`${base}/api/understanding/spreadsheet`, {
        method: 'POST', headers: adminH,
        body: JSON.stringify({ configId: cfgId, sourceName: 'A'.repeat(2005), saveAsConnector: true, mode: 'replace', csvText: 'sku,name,price,stock\nX-1,Thing,10,1\n' })
      });
      assert.equal(tooLong.status, 400);
    } finally {
      child.kill();
      await new Promise(r => child.once('exit', r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('demo/index.html switchPreset() prevents reverse-order race conditions (even if fetch ignores abort), rolls back on failure, and recovers on Retry', async () => {
    const configs = {
      'noir-vogue': { title: 'Noir Vogue', primaryColor: '#18181b', secondaryColor: '#3f3f46' },
      'spice-garden': { title: 'Spice Garden', primaryColor: '#b45309', secondaryColor: '#d97706' },
      'brightleaf-clinic': { title: 'Brightleaf Dental', primaryColor: '#0f766e', secondaryColor: '#14b8a6' }
    };
    const resolvers = {};
    let clinicShouldFail = false;

    const fakeFetch = (url, opts = {}) => {
      if (url.endsWith('/health')) return Promise.resolve({ ok: true, json: async () => ({ aiConfigured: false }) });
      const id = decodeURIComponent(url.split('/').pop());
      // Intentionally IGNORE opts.signal to prove the sequence guard also protects non-abortable fetches
      return new Promise((resolve, reject) => {
        if (opts.signal && id === 'spice-garden') {
          // Track that AbortController signal was actually wired up!
          fakeFetch.sawAbortSignal = true;
        }
        resolvers[id] = {
          resolve: () => resolve({ ok: true, status: 200, json: async () => ({ success: true, config: configs[id] }) }),
          fail: () => reject(new Error('Network offline'))
        };
        if (id === 'brightleaf-clinic' && clinicShouldFail) {
          resolvers[id].resolve = () => resolve({ ok: false, status: 503, json: async () => ({ success: false, error: 'Temporarily unavailable' }) });
        }
      });
    };

    const { ctx, ids, demoTabs, demoStage, chatbotUpdates } = loadDemoSandbox(fakeFetch);

    // 1. Start Restaurant (slow) then immediately Clinic (fast)
    const pRest = ctx.switchPreset('spice-garden');
    assert.equal(ids['demo-status'].hidden, false, 'Loading indicator must be visible while pending');
    assert.equal(demoStage.getAttribute('aria-busy'), 'true');
    assert.equal(fakeFetch.sawAbortSignal, true, 'switchPreset must pass AbortController signal to fetch');

    const pClinic = ctx.switchPreset('brightleaf-clinic');
    // Resolve Clinic FIRST
    resolvers['brightleaf-clinic'].resolve();
    await pClinic;

    assert.equal(ids['demo-name'].textContent, 'Brightleaf Dental');
    assert.equal(ids['cfg-title'].value, 'Brightleaf Dental');
    assert.equal(ids['sample'].value, 'brightleaf-clinic');
    assert.equal(demoTabs.find(t => t.classList.contains('active')).dataset.preset, 'brightleaf-clinic');
    assert.ok(ids['snippet-out'].textContent.includes('data-config="brightleaf-clinic"'));
    assert.equal(chatbotUpdates[chatbotUpdates.length - 1].configId, 'brightleaf-clinic');

    // Now resolve the STALE Restaurant response LAST — must be completely ignored!
    resolvers['spice-garden'].resolve();
    await pRest;

    assert.equal(ids['demo-name'].textContent, 'Brightleaf Dental', 'Stale restaurant response must NOT overwrite clinic');
    assert.equal(ids['cfg-title'].value, 'Brightleaf Dental');
    assert.equal(ids['sample'].value, 'brightleaf-clinic');
    assert.ok(ids['snippet-out'].textContent.includes('data-config="brightleaf-clinic"'));
    assert.equal(chatbotUpdates[chatbotUpdates.length - 1].configId, 'brightleaf-clinic');
    assert.equal(ids['demo-status'].hidden, true);
    assert.equal(demoStage.getAttribute('aria-busy'), 'false');

    // 2. Simulate failed switch to Restaurant — must keep Brightleaf Dental & show Retry
    const pFail = ctx.switchPreset('spice-garden');
    resolvers['spice-garden'].fail();
    const okFail = await pFail;
    assert.equal(okFail, false);
    assert.equal(ids['demo-name'].textContent, 'Brightleaf Dental', 'Must roll back / keep previous working business');
    assert.equal(ids['sample'].value, 'brightleaf-clinic');
    assert.equal(demoTabs.find(t => t.classList.contains('active')).dataset.preset, 'brightleaf-clinic');
    assert.ok(ids['snippet-out'].textContent.includes('data-config="brightleaf-clinic"'));
    assert.equal(ids['demo-status'].hidden, false);
    assert.equal(ids['demo-status'].classList.contains('is-error'), true);
    assert.equal(ids['demo-retry-btn'].hidden, false);
    assert.ok(ids['demo-status-text'].textContent.includes('Could not load Spice Garden'));

    // 3. Click Retry and succeed — everything updates atomically and hides error bar
    const retryPromise = ids['demo-retry-btn'].click();
    resolvers['spice-garden'].resolve();
    await new Promise(r => setTimeout(r, 10));
    await retryPromise;

    assert.equal(ids['demo-name'].textContent, 'Spice Garden');
    assert.equal(ids['sample'].value, 'spice-garden');
    assert.ok(ids['snippet-out'].textContent.includes('data-config="spice-garden"'));
    assert.equal(chatbotUpdates[chatbotUpdates.length - 1].configId, 'spice-garden');
    assert.equal(ids['demo-status'].hidden, true);
    assert.equal(ids['demo-retry-btn'].hidden, true);
  });

  it('honors process.env.STORE_DIR across StorageAdapter, ConnectorRegistry, BusinessProfileStore, and UsageTracker', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-storedir-'));
    const prev = process.env.STORE_DIR;
    process.env.STORE_DIR = tmpDir;
    try {
      const s = new StorageAdapter();
      const r = new ConnectorRegistry({ storage: s });
      const p = new BusinessProfileStore({ storage: s });
      const u = new UsageTracker();
      assert.equal(path.resolve(s.dataDir), path.resolve(tmpDir));
      assert.equal(path.resolve(r.connectorsFile), path.resolve(path.join(tmpDir, 'connectors.json')));
      assert.equal(path.resolve(p.dir), path.resolve(path.join(tmpDir, 'profiles')));
      assert.equal(path.resolve(u.persistPath), path.resolve(path.join(tmpDir, 'ai-usage.json')));
    } finally {
      if (prev === undefined) delete process.env.STORE_DIR;
      else process.env.STORE_DIR = prev;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('answers "What is the total now?" cleanly after clearing the quotation or removing the last item', async () => {
    const conn = new JsonConnector({
      id: 'fan-v20', name: 'Fans', capability: 'products', priority: 100,
      settings: {
        currency: 'INR',
        records: [
          { sku: 'F-1', name: 'Desk Fan', price: 799, stock: 5 },
          { sku: 'F-2', name: 'Table Fan', price: 249, stock: 2 }
        ]
      }
    });
    const session = { id: 'empty-q-1' };
    const turn = async message => {
      const res = await routeWithDeterministicAgent(message, [conn], { conversationState: session.conversationState });
      if (res?.nextQueryState) applyStateUpdate(session, res.nextQueryState, 'fan-store', null);
      return res;
    };

    const t1 = await turn('How much for 2 Desk Fans and 1 Table Fan?');
    assert.ok(t1.answer.includes('1,847'), t1.answer);

    const t2 = await turn('Remove all items.');
    assert.match(t2.answer, /cleared your estimated quotation/i);

    const t3 = await turn('What is the total now?');
    assert.equal(t3.handled, true);
    assert.equal(t3.intent, 'quotation_empty');
    assert.equal(t3.answer, 'Your quotation is empty. Add a product to calculate a new total.');

    // Adding a new quote resets quotationCleared cleanly
    const t4 = await turn('How much for 1 Desk Fan?');
    assert.ok(t4.answer.includes('799'), t4.answer);

    // Removing the last remaining item also marks quotationCleared
    const t5 = await turn('Remove 1 Desk Fan.');
    assert.match(t5.answer, /empty/i);

    const t6 = await turn("What's my total now?");
    assert.equal(t6.answer, 'Your quotation is empty. Add a product to calculate a new total.');
  });
});
