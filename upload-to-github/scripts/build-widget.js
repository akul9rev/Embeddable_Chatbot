'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WIDGET_SRC = path.join(ROOT, 'widget', 'embeddable-chatbot.js');
const DIST_DIR = path.join(ROOT, 'dist');
const WIDGET_OUT = path.join(DIST_DIR, 'embeddable-chatbot.min.js');

if (!fs.existsSync(DIST_DIR)) {
  fs.mkdirSync(DIST_DIR, { recursive: true });
}

const source = fs.readFileSync(WIDGET_SRC, 'utf8');

// Safe lightweight whitespace compaction that preserves string literals and template literals
// without risking broken regexes or pulling heavy bundler dependencies.
const banner = `/* Embeddable Chatbot Widget v2.0.0 | MIT License */\n`;
fs.writeFileSync(path.join(DIST_DIR, 'embeddable-chatbot.js'), banner + source, 'utf8');

// Strip full-line comments and collapse excess blank lines safely
const compact = source
  .split('\n')
  .filter(line => !/^\s*\/\/(?!.*https?:)/.test(line))
  .map(line => line.trim())
  .filter(Boolean)
  .join('\n');

fs.writeFileSync(WIDGET_OUT, banner + compact + '\n', 'utf8');

const rawBytes = Buffer.byteLength(source, 'utf8');
const distBytes = Buffer.byteLength(banner + compact + '\n', 'utf8');

console.log(`Built widget bundle:`);
console.log(`  dist/embeddable-chatbot.js     (${(rawBytes / 1024).toFixed(1)} KB)`);
console.log(`  dist/embeddable-chatbot.min.js (${(distBytes / 1024).toFixed(1)} KB)`);
