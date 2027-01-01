# Troubleshooting

- **Dashboard says "Administrative access is not configured":** Set `ADMIN_API_KEY` in `upload-to-github/.env` and restart the server.
- **CORS error when embedding on another domain:** Add your website origin (e.g. `https://yoursite.com`) to `ALLOWED_ORIGINS` (comma-separated) or use `*` for open demos.
- **Streaming replies arrive all at once behind Nginx:** Add `proxy_buffering off;` to the `/api/chat/stream` location block.
- **Website onboarding blocks my URL:** `url-inspector.js` intentionally blocks `localhost`, private IPs, and non-HTTP(S) URLs to prevent SSRF. Use manual setup for local sites.
- **Fallback replies say "I don't have confirmed information":** Add that fact or FAQ in `/dashboard` → **Knowledge** (or approve it under **Unanswered**), then click **Publish changes**.
- **Server refuses to start with `REQUIRE_PERSISTENT_DB=true`:** Verify `DATABASE_URL` is set and reachable, and check `DATABASE_SSL` (`false` for local non-SSL Postgres, `true` for Supabase/managed cloud Postgres).
