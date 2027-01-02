'use strict';

/**
 * Guided "I'm not sure" Platform Discovery & Developer Instructions Generator (v4.0).
 *
 * Uses ONLY owner-provided answers (never attempts unauthorized probing of
 * private infrastructure from a public website!). Returns:
 *   - honest recommendation matching implemented vs planned integrations
 *   - step-by-step non-technical next actions
 *   - a concise, platform-specific developer handoff brief
 */

const { recommendStorage } = require('../storage/storage-recommender');

function buildDeveloperBrief({ platform, recommendedConnector, businessName, websiteUrl, requiredEnv = [] }) {
  const biz = businessName || 'our website';
  const site = websiteUrl ? ` (${websiteUrl})` : '';
  const envLine = requiredEnv.length
    ? `\nServer environment variables to configure (never paste into frontend/embed code):\n- ${requiredEnv.join('\n- ')}`
    : '';

  switch (recommendedConnector) {
    case 'supabase':
    case 'postgres':
    case 'neon':
      return [
        `Hi — we are connecting a read-only chatbot assistant to ${biz}${site}.`,
        `Recommended connector: ${recommendedConnector.toUpperCase()} (read-only).`,
        '',
        'Please set up:',
        '1. A dedicated READ-ONLY database user (SELECT only) restricted to the approved public catalogue tables/views and columns.',
        '2. Exclude private columns (supplier cost, emails, passwords, tokens, raw orders unless behind signed customer auth).',
        '3. Configure the connection URL on the chatbot server only (never in browser JavaScript or embed snippet).',
        '4. Share back the approved table name, column names, and the env var name (prefix: CONNECTOR_DB_URL_*).',
        envLine
      ].filter(Boolean).join('\n');

    case 'mysql':
    case 'mariadb':
      return [
        `Hi — we are connecting a read-only chatbot assistant to ${biz}${site}.`,
        `Recommended connector: ${recommendedConnector.toUpperCase()} (optional \`mysql2\` driver required on server).`,
        '',
        'Please set up:',
        '1. Install the optional driver on the chatbot server: `npm install mysql2`.',
        '2. Create a READ-ONLY MySQL/MariaDB user (SELECT only) limited to approved public tables/columns.',
        '3. Set `CONNECTOR_DB_URL_<NAME>` on the server (never in browser code).',
        '4. Share the approved table and column allowlist.',
        envLine
      ].filter(Boolean).join('\n');

    case 'mongodb':
      return [
        `Hi — we are connecting a read-only chatbot assistant to ${biz}${site}.`,
        'Recommended connector: MongoDB / Atlas (optional `mongodb` driver required on server).',
        '',
        'Please set up:',
        '1. Install the optional driver on the chatbot server: `npm install mongodb`.',
        '2. Create a READ-ONLY database user limited to approved collections.',
        '3. Set `CONNECTOR_DB_URL_<NAME>` on the server (never in browser code).',
        '4. Share the approved collection name and public field names.',
        envLine
      ].filter(Boolean).join('\n');

    case 'graphql':
      return [
        `Hi — we are connecting a read-only chatbot assistant to ${biz}${site}.`,
        'Recommended connector: Restricted GraphQL (predefined read-only query templates).',
        '',
        'Please provide:',
        '1. The HTTPS GraphQL endpoint URL.',
        '2. One read-only `query` document returning public product/service fields (no mutations).',
        '3. Optional bearer API key configured as `CONNECTOR_API_KEY_<NAME>` on the server.',
        envLine
      ].filter(Boolean).join('\n');

    case 'rest-api':
      return [
        `Hi — we are connecting a read-only chatbot assistant to ${biz}${site}.`,
        `Platform context: ${platform || 'Custom backend'}.`,
        '',
        'Please provide:',
        '1. A read-only HTTPS GET endpoint returning JSON products, services, menu, or availability.',
        '2. Optional API key stored on the server as `CONNECTOR_API_KEY_<NAME>` (never in frontend JS).',
        '3. The list of public fields safe to show visitors.',
        envLine
      ].filter(Boolean).join('\n');

    default:
      return [
        `Hi — we are setting up a chatbot assistant for ${biz}${site}.`,
        'No database credentials are needed right now.',
        'Please export the current public product/service list as a clean CSV (name, category, price, stock/availability), or share the public website pages containing FAQs, hours, and policies.'
      ].join('\n');
  }
}

function discoverIntegrationPath(answers = {}) {
  const businessName = String(answers.businessName || '').trim().slice(0, 100);
  const websiteUrl = String(answers.websiteUrl || '').trim().slice(0, 300);
  const platform = String(answers.platform || 'unsure').toLowerCase().trim();
  const updateMethod = String(answers.updateMethod || 'unsure').toLowerCase().trim();
  const usesSpreadsheet = Boolean(answers.usesSpreadsheet) || updateMethod === 'spreadsheet';
  const hasDeveloper = Boolean(answers.hasDeveloper);
  const existingDb = String(answers.existingDb || '').toLowerCase().trim();

  let recommendedConnector = 'csv';
  let status = 'implemented';
  let title = 'Start with your website + a spreadsheet (CSV)';
  let summary = 'Fastest way to launch without touching databases or code. Upload a CSV export of your products/services and add your website URL for hours, FAQs, and policies.';
  const alternatives = ['Manual FAQ entry', 'Markdown / PDF documentation'];
  const requiredEnv = [];

  if (['supabase', 'postgres', 'postgresql', 'neon'].includes(existingDb) || ['supabase', 'postgres', 'postgresql', 'neon'].includes(platform)) {
    const db = ['supabase', 'neon'].includes(existingDb || platform) ? (existingDb || platform) : 'postgres';
    recommendedConnector = db;
    status = 'implemented';
    title = `Connect your existing ${db === 'supabase' ? 'Supabase' : db === 'neon' ? 'Neon' : 'PostgreSQL'} database (read-only)`;
    summary = 'Your database stays the authoritative source. The chatbot reads only approved tables and columns through parameterized read-only queries.';
    requiredEnv.push('CONNECTOR_DB_URL_CATALOG');
    alternatives.push('CSV spreadsheet export (quickest demo start)');
  } else if (['mysql', 'mariadb'].includes(existingDb) || ['mysql', 'mariadb'].includes(platform)) {
    recommendedConnector = existingDb === 'mariadb' || platform === 'mariadb' ? 'mariadb' : 'mysql';
    status = 'implemented_optional_driver';
    title = `Connect ${recommendedConnector === 'mariadb' ? 'MariaDB' : 'MySQL'} (requires optional mysql2 driver)`;
    summary = 'Install `mysql2` on your server and supply a read-only connection URL. Until then, you can launch immediately with a CSV export.';
    requiredEnv.push('CONNECTOR_DB_URL_CATALOG');
    alternatives.push('CSV export today', 'Read-only REST API');
  } else if (['mongodb', 'mongo', 'atlas'].includes(existingDb) || ['mongodb', 'atlas'].includes(platform)) {
    recommendedConnector = 'mongodb';
    status = 'implemented_optional_driver';
    title = 'Connect MongoDB / Atlas (requires optional mongodb driver)';
    summary = 'Install `mongodb` on your server and grant read-only access to approved collections.';
    requiredEnv.push('CONNECTOR_DB_URL_CATALOG');
    alternatives.push('CSV/JSON export today', 'Read-only REST API');
  } else if (platform === 'graphql' || updateMethod === 'graphql') {
    recommendedConnector = 'graphql';
    status = 'implemented';
    title = 'Connect your read-only GraphQL API';
    summary = 'Provide one predefined read-only GraphQL query template returning approved public records.';
    requiredEnv.push('CONNECTOR_API_KEY_API (if authenticated)');
    alternatives.push('REST API connector');
  } else if (['shopify', 'woocommerce'].includes(platform)) {
    recommendedConnector = usesSpreadsheet ? 'csv' : 'rest-api';
    status = 'implemented';
    title = platform === 'shopify'
      ? 'Shopify: start with CSV export or REST API (native OAuth planned)'
      : 'WooCommerce: connect via read-only REST API or CSV export (preset planned)';
    summary = `Dedicated one-click ${platform === 'shopify' ? 'Shopify' : 'WooCommerce'} OAuth integration is planned (not yet implemented). Today you can export products as CSV or connect a read-only REST endpoint.`;
    alternatives.push('Website content import for policies/FAQs', 'CSV export from store admin');
    if (recommendedConnector === 'rest-api') requiredEnv.push('CONNECTOR_API_KEY_STORE');
  } else if (['wordpress', 'wix', 'squarespace', 'webflow'].includes(platform)) {
    recommendedConnector = usesSpreadsheet ? 'csv' : 'website';
    status = 'implemented';
    title = usesSpreadsheet
      ? 'Import your website + spreadsheet catalog (CSV)'
      : 'Import your public website content';
    summary = `Native ${platform} plugin integration is planned. Importing your public website pages (plus a CSV if you maintain a product/menu list) works immediately with zero code.`;
    alternatives.push('PDF / Markdown documentation', 'Manual FAQs');
  } else if (updateMethod === 'api' || platform === 'custom-api') {
    recommendedConnector = 'rest-api';
    status = 'implemented';
    title = 'Connect your existing read-only REST API';
    summary = 'Point the chatbot to an HTTPS GET endpoint that returns JSON products, services, or availability.';
    requiredEnv.push('CONNECTOR_API_KEY_API (if authenticated)');
    alternatives.push('GraphQL connector', 'CSV export');
  } else if (usesSpreadsheet) {
    recommendedConnector = 'csv';
    status = 'implemented';
    title = 'Upload your spreadsheet (CSV)';
    summary = 'Export your Google Sheet or Excel workbook as CSV. You can review every detected column and keep private columns hidden.';
    alternatives.push('Website import for store policies', 'PDF/Markdown docs');
  } else if (websiteUrl) {
    recommendedConnector = 'website';
    status = 'implemented';
    title = 'Start with your public website content';
    summary = 'We read public pages (respecting robots.txt) to draft FAQs, business hours, services, and policies for your review before publishing.';
    alternatives.push('Upload a CSV product/menu list', 'Paste PDF text / Markdown docs');
  }

  const storageRecommendation = recommendStorage({
    existingDb: existingDb || (['supabase', 'postgres', 'neon', 'mysql', 'mariadb', 'mongodb'].includes(recommendedConnector) ? recommendedConnector : 'none'),
    hosting: answers.hosting || 'unknown',
    hasPersistentVolume: Boolean(answers.hasPersistentVolume),
    expectedScale: answers.expectedScale || 'small'
  });

  const developerBrief = buildDeveloperBrief({
    platform,
    recommendedConnector,
    businessName,
    websiteUrl,
    requiredEnv
  });

  return {
    recommendedConnector,
    status,
    title,
    summary,
    requiresDeveloper: hasDeveloper || ['postgres', 'supabase', 'neon', 'mysql', 'mariadb', 'mongodb', 'rest-api', 'graphql'].includes(recommendedConnector),
    privacyNotice: 'We never scan private infrastructure or guess hidden databases from your public website. Recommendations are based strictly on what you select.',
    requiredEnv,
    alternatives,
    storageRecommendation,
    developerBrief
  };
}

module.exports = { discoverIntegrationPath, buildDeveloperBrief };
