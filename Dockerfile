FROM node:22-alpine AS base
WORKDIR /app/upload-to-github

COPY upload-to-github/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY upload-to-github/ ./
RUN npm run build \
  && mkdir -p data/store/profiles data/models \
  && chown -R node:node /app

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

USER node
CMD ["npm", "start"]
