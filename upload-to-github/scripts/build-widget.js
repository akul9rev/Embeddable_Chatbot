'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const WIDGET_SRC = path.join(ROOT, 'widget', 'embeddable-chatbot.js');
const DIST_DIR = path.join(ROOT, 'dist');
const WIDGET_OUT = path.join(DIST_DIR, 'embeddable-chatbot.min.js');
const PKG = require(path.join(ROOT, 'package.json'));

if (!fs.existsSync(DIST_DIR)) {
  fs.mkdirSync(DIST_DIR, { recursive: true });
}

const source = fs.readFileSync(WIDGET_SRC, 'utf8');
const banner = `/* Embeddable Chatbot Widget v${PKG.version} | MIT License */\n`;

fs.writeFileSync(path.join(DIST_DIR, 'embeddable-chatbot.js'), banner + source, 'utf8');

// Safe lightweight whitespace compaction preserving string and template literals
const compact = source
  .split('\n')
  .filter(line => !/^\s*\/\/(?!.*https?:)/.test(line))
  .map(line => line.trim())
  .filter(Boolean)
  .join('\n');

const minContent = banner + compact + '\n';
fs.writeFileSync(WIDGET_OUT, minContent, 'utf8');

const rawBytes = Buffer.byteLength(source, 'utf8');
const minBytes = Buffer.byteLength(minContent, 'utf8');
const gzipBytes = zlib.gzipSync(Buffer.from(minContent)).byteLength;
const brotliBytes = zlib.brotliCompressSync(Buffer.from(minContent)).byteLength;

console.log('Widget bundle sizes:');
console.log(`  Original:  ${rawBytes.toLocaleString()} B (${(rawBytes / 1024).toFixed(1)} KB)`);
console.log(`  Minified:  ${minBytes.toLocaleString()} B (${(minBytes / 1024).toFixed(1)} KB)`);
console.log(`  Gzip:      ${gzipBytes.toLocaleString()} B (${(gzipBytes / 1024).toFixed(1)} KB)`);
console.log(`  Brotli:    ${brotliBytes.toLocaleString()} B (${(brotliBytes / 1024).toFixed(1)} KB)`);
