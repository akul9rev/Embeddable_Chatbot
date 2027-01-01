'use strict';

const MAX_IMPORT_BYTES = 250 * 1024;

function parseCsvLine(line) {
  const cols = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cols.push(current.trim());
  return cols;
}

function importCsvFaqs(csvText) {
  const lines = String(csvText || '').split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) return { faqs: [], notes: '' };

  const faqs = [];
  const startIdx = /^["']?question["']?\s*,/i.test(lines[0]) ? 1 : 0;

  for (let i = startIdx; i < lines.length && faqs.length < 100; i += 1) {
    const cols = parseCsvLine(lines[i]);
    const question = (cols[0] || '').trim().slice(0, 300);
    const answer = (cols[1] || '').trim().slice(0, 2000);
    const sourceUrl = (cols[2] || '').trim().slice(0, 300);
    if (question && answer) {
      faqs.push({
        id: `csv_${Date.now().toString(36)}_${i}`,
        question,
        answer,
        sourceUrl,
        verified: true,
        approved: false,
        updatedAt: new Date().toISOString()
      });
    }
  }

  return { faqs, notes: '' };
}

function importMarkdownOrText(content) {
  const raw = String(content || '').trim();
  const faqs = [];
  const sections = raw.split(/\n(?=##?\s+|Q:\s*)/i);
  const notesParts = [];

  for (const section of sections) {
    const qaMatch = section.match(/^Q:\s*(.+?)\r?\nA:\s*([\s\S]+)$/i);
    if (qaMatch) {
      faqs.push({
        id: `md_${Date.now().toString(36)}_${faqs.length}`,
        question: qaMatch[1].trim().slice(0, 300),
        answer: qaMatch[2].trim().slice(0, 2000),
        sourceUrl: '',
        verified: false,
        approved: false,
        updatedAt: new Date().toISOString()
      });
      continue;
    }

    const headingMatch = section.match(/^##?\s+(.+?)\r?\n([\s\S]+)$/);
    if (headingMatch && /\?$/.test(headingMatch[1].trim())) {
      faqs.push({
        id: `md_${Date.now().toString(36)}_${faqs.length}`,
        question: headingMatch[1].trim().slice(0, 300),
        answer: headingMatch[2].trim().slice(0, 2000),
        sourceUrl: '',
        verified: false,
        approved: false,
        updatedAt: new Date().toISOString()
      });
      continue;
    }

    notesParts.push(section.trim());
  }

  return {
    faqs: faqs.slice(0, 100),
    notes: notesParts.join('\n\n').slice(0, 3000)
  };
}

function importStructuredKnowledge({ format, content }) {
  const text = String(content || '');
  if (!text.trim()) {
    throw new Error('Import content cannot be empty.');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_IMPORT_BYTES) {
    throw new Error(`Import is too large (max ${Math.round(MAX_IMPORT_BYTES / 1024)} KB).`);
  }

  const fmt = String(format || 'text').toLowerCase().trim();
  if (fmt === 'csv') return importCsvFaqs(text);
  if (fmt === 'markdown' || fmt === 'md' || fmt === 'text' || fmt === 'txt') {
    return importMarkdownOrText(text);
  }
  if (fmt === 'json') {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('Invalid JSON content.');
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('JSON must be an object or FAQ array.');
    }
    if (Array.isArray(parsed)) {
      const faqs = parsed
        .filter(item => item && item.question && item.answer)
        .slice(0, 100)
        .map((item, idx) => ({
          id: `json_${Date.now().toString(36)}_${idx}`,
          question: String(item.question).trim().slice(0, 300),
          answer: String(item.answer).trim().slice(0, 2000),
          sourceUrl: String(item.sourceUrl || '').trim().slice(0, 300),
          verified: Boolean(item.verified),
          approved: false,
          updatedAt: new Date().toISOString()
        }));
      return { faqs, notes: '' };
    }
    return { configPatch: parsed, faqs: Array.isArray(parsed.faqs) ? parsed.faqs : [], notes: '' };
  }

  if (fmt === 'pdf') {
    throw new Error('Direct binary PDF parsing requires an external parser. Paste the extracted text from your PDF using Text/Markdown format.');
  }

  throw new Error('Unsupported import format. Use csv, markdown, text, or json.');
}

module.exports = {
  MAX_IMPORT_BYTES,
  importCsvFaqs,
  importMarkdownOrText,
  importStructuredKnowledge
};
