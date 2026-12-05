FROM oven/bun:1-slim AS base

WORKDIR /app

COPY package.json bun.lock ./
# Keep drizzle-kit available so both the server and the one-shot migrate service
# reuse the same image cleanly.
RUN bun install --frozen-lockfile

COPY tsconfig.json drizzle.config.ts ./
COPY drizzle ./drizzle
COPY src ./src

ENV NODE_ENV=production
EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:4000/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

USER bun
CMD ["bun", "run", "src/index.ts"]
