# Contributing to Embeddable Chatbot

Thank you for helping improve Embeddable Chatbot!

## Local Setup

```bash
cd upload-to-github
npm install
cp env.example .env
npm start
```

## Checks to Run Before Opening a PR

```bash
cd upload-to-github
npm run check       # Syntax checks
npm run build       # Rebuild widget + inspect raw/min/gzip/brotli sizes
npm test            # Unit & integration tests
node scripts/eval-fallback.js   # Run the 100+ question fallback eval
```

## Guidelines

- Keep the embedded widget dependency-free vanilla JS inside Shadow DOM.
- Never commit `.env`, real API keys, or customer lead files.
- Never invent placeholder emails (`example.com`), hours, or prices inside real config defaults.
- Add regression tests for every confirmed bug fix.
