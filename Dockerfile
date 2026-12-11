# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    libvulkan1 \
    libgomp1 \
    tini \
    gosu \
  && rm -rf /var/lib/apt/lists/* \
  && (groupadd --system --gid 101 bot 2>/dev/null || true) \
  && (useradd --system --uid 101 --gid 101 --home-dir /app --shell /usr/sbin/nologin bot 2>/dev/null || true)

COPY --from=deps /app/node_modules ./node_modules
COPY . .
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
  && mkdir -p /app/data /app/models \
  && chown -R 101:101 /app/data /app/models
ENV NODE_ENV=production
HEALTHCHECK --interval=30s --timeout=5s --start-period=1800s --retries=3 \
  CMD ["node", "scripts/healthcheck.mjs"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "src/index.mjs"]
