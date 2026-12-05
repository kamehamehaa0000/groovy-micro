FROM oven/bun:1-slim AS base

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY tsconfig.json ./
COPY src ./src

ENV NODE_ENV=production

RUN mkdir -p /tmp/groovy-media-worker && chown -R bun:bun /tmp/groovy-media-worker

USER bun
CMD ["bun", "run", "src/index.ts"]
