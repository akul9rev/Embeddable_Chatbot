# Deployment Guide

## Recommended: Railway + Supabase PostgreSQL

1. Push your repo to GitHub and create a new Railway project (`railway.json` is preconfigured).
2. Add a PostgreSQL database (Railway Postgres or Supabase).
3. Set environment variables:
   - `DATABASE_URL` (Postgres connection string)
   - `REQUIRE_PERSISTENT_DB=true`
   - `ADMIN_API_KEY` (long random secret)
   - `ALLOWED_ORIGINS` (comma-separated domains allowed to embed the widget)
   - `GEMINI_API_KEY` (optional — enables live Gemini AI)
   - `DAILY_AI_REQUEST_CAP=250` (controls demo spending)
   - `LEAD_WEBHOOK_URL` (optional instant Slack/Discord/Zapier notification)
4. Tables in `upload-to-github/backend/migrations/001_init.sql` are created automatically on startup.
5. Verify `/api/health` and `/api/ready`.

## Docker Compose (Self-Hosted)

```bash
GEMINI_API_KEY=your_key ADMIN_API_KEY=your_long_secret docker compose up -d --build
```

Includes PostgreSQL 16 with persistent volume `pgdata` and `REQUIRE_PERSISTENT_DB=true`.

## Render

Click the **Deploy to Render** button in `README.md` (`render.yaml` included). Note: Render's free tier sleeps after ~15 minutes of inactivity. For live customer sites, use an always-on instance with `DATABASE_URL`.

## VPS (PM2 + Caddy/Nginx)

1. `cd upload-to-github && npm ci && npm run build`
2. Start with `pm2 start backend/server.js --name embeddable-chatbot`
3. Reverse proxy HTTPS to `127.0.0.1:3000`. Disable proxy buffering on `/api/chat/stream` so SSE stays instant.

## Backup & Restore (PostgreSQL)

```bash
pg_dump "$DATABASE_URL" > backup.sql
psql "$DATABASE_URL" < backup.sql
```
