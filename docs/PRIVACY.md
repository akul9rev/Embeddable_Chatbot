# Privacy & Data Handling

- **Visitor questions:** Processed in memory per namespaced session (`configId::sessionId`) with configurable TTL (`SESSION_TTL_MS`, default 1 hour) and bounded session cap (`2,000`).
- **Transcript storage:** Controlled via `STORE_CONVERSATIONS=true|false` (demo presets skip transcript persistence). Owners can mark resolved or delete transcripts from `/dashboard`.
- **Unanswered questions:** Common email addresses and phone numbers are redacted before saving normalized topic records.
- **Lead capture:** Requires explicit email + consent checkbox, displays the business's `privacyNotice`, deduplicates repeats within 10 minutes, and supports CSV export and permanent deletion.
- **Secrets:** `GEMINI_API_KEY`, `ADMIN_API_KEY`, `BUSINESS_API_KEYS`, and `DATABASE_URL` stay strictly on the server.
- **Untrusted scraped content:** Website imports are stripped of scripts/styles, saved as unverified drafts, and framed strictly as reference data inside Gemini system instructions.
