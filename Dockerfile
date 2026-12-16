FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4173 \
    KESTREL_HOME=/data/.kestrel

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY bin ./bin
COPY src ./src
COPY assets ./assets
COPY docs ./docs

RUN mkdir -p /data/.kestrel /workspace && chown -R node:node /data /workspace /app
USER node

WORKDIR /workspace
EXPOSE 4173

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4173/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "/app/bin/mausbot.js", "serve", "--host", "0.0.0.0", "--port", "4173"]
