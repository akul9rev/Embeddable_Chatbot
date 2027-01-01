# Deployment Guide

## Environment Variables

| Variable | Required | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `GEMINI_API_KEY` | Yes (for live AI) | — | API key from Google AI Studio (`https://aistudio.google.com/app/apikey`). |
| `GEMINI_MODEL` | No | `gemini-flash-latest` | Active Gemini model identifier. |
| `PORT` | No | `3000` | HTTP port bound by Express. |
| `ALLOWED_ORIGINS` | Recommended | `*` | Comma-separated allowed origins for CORS. |
| `RATE_LIMIT_WINDOW_MS` | No | `900000` | Rate limit window in ms. |
| `RATE_LIMIT_MAX_REQUESTS` | No | `100` | Max requests per IP per window. |
| `ADMIN_API_KEY` | Recommended | — | Required for `GET /api/leads` and `PUT /api/widget/config/:id`. |

## Quick Hosting Options

### Render / Railway / Fly.io (Recommended)
1. Point the service root directory to `upload-to-github`.
2. Build command: `npm ci`
3. Start command: `npm start`
4. Set environment variables (`GEMINI_API_KEY`, `ALLOWED_ORIGINS`, `ADMIN_API_KEY`).
5. Health check path: `/api/health`
6. Embed on any client website with:
   ```html
   <script src="https://your-app.onrender.com/embed.js?config=default" async></script>
   ```

### VPS (PM2 + Nginx)
1. Run `npm ci && npm run build` inside `upload-to-github`.
2. Start with `pm2 start backend/server.js --name embeddable-chatbot`.
3. Reverse proxy HTTPS traffic via Nginx to `127.0.0.1:3000`.
4. Ensure Nginx disables response buffering for `/api/chat/stream` (`proxy_buffering off;`) so SSE streaming stays instant.

### Production Note on Storage
- Chat sessions are held in memory with TTL cleanup. For multi-instance deployments, back `chatSessions` with Redis.
- Captured leads are stored in `data/leads.json`. For high volume, swap `saveLead`/`readLeads` to Postgres, Supabase, or a webhook forwarder.
