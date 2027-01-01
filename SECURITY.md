# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability, please report it privately via GitHub Security Advisories on `https://github.com/akul9rev/Embeddable_Chatbot` rather than opening a public issue.

## Supported Defensive Controls

- Server-side secret storage (`.env`, never shipped to browser bundles)
- Scoped CORS (`ALLOWED_ORIGINS` / `WIDGET_ORIGINS`) keeping conversation history and admin routes same-origin by default
- Timing-safe administrative authentication (`ADMIN_API_KEY` and per-business `BUSINESS_API_KEYS`)
- Strict SSRF protections in `backend/url-inspector.js` (protocol allowlist, DNS lookup checks, private/loopback/link-local/IPv4-mapped IPv6 blocking, manual redirect validation, timeouts, body limits)
- Safe HTML escaping before Markdown rendering in the Shadow DOM widget
- `JSON.stringify` serialization in `/embed.js` and `\\u003c` escaping in `/embed-frame`
- Parameterized SQL queries across PostgreSQL storage
- Per-IP general and chat rate limits + optional global daily AI request cap
- CSV formula-injection neutralization on lead exports
- PII redaction before storing unanswered question topics

## Known Limitations

- No application is completely immune to vulnerabilities; always configure HTTPS, `ALLOWED_ORIGINS`, `ADMIN_API_KEY`, `DATABASE_URL`, and `REQUIRE_PERSISTENT_DB=true` for live customer deployments.
- Single-instance rate limits and in-memory active session buffers reset on process restarts.
- Automated website extraction reads only unauthenticated public HTML and treats extracted text strictly as untrusted data requiring owner review before publishing.
