# Multi-stage production build for Bloodcells on Fly.io:
#   1. blood-builder: compiles Blood (v0.0.26) -> zero-import public/bloodcells.wasm
#   2. web-builder:   bundles Vite frontend into dist/ and prunes devDependencies
#   3. runtime:       minimal non-root Node 22 server hosting dist/ + blind E2EE WS relay

FROM debian:13-slim AS blood-builder

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates clang curl git lld \
    && rm -rf /var/lib/apt/lists/*

# Pinned to match bloodcells/workspace.blood and bloodcells/package.lock.
ENV BLOOD_VERSION=0.0.28
RUN curl -fsSL "https://raw.githubusercontent.com/anomalyco/blood/v${BLOOD_VERSION}/tools/install/install.sh" | sh
ENV PATH="/root/.blood/bin:${PATH}" BLOOD_CC=clang

WORKDIR /src/bloodcells

# Fetch locked Blood dependencies in their own layer for Docker build caching.
COPY bloodcells/workspace.blood bloodcells/package.lock bloodcells/package.blood ./
COPY bloodcells/deps/web/package.blood ./deps/web/
RUN blood pkg fetch

COPY bloodcells/ ./
RUN mkdir -p /src/public \
    && blood build bloodcells.bw_call \
         -o /src/public/bloodcells.wasm \
         --emit cdylib \
         --target wasm32-unknown-unknown \
         --opt z \
         --lto full

FROM node:22-slim AS web-builder

WORKDIR /app

COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then \
      npm ci --no-audit --no-fund; \
    else \
      npm install --no-audit --no-fund; \
    fi

COPY index.html vite.config.ts tsconfig.json ./
COPY src ./src
COPY public ./public
COPY --from=blood-builder /src/public/bloodcells.wasm ./public/bloodcells.wasm

RUN npm run build \
    && npm prune --omit=dev

FROM node:22-slim AS runtime

RUN useradd --system --uid 1001 app

WORKDIR /app

COPY --from=web-builder /app/package.json ./package.json
COPY --from=web-builder /app/node_modules ./node_modules
COPY --from=web-builder /app/dist ./dist
COPY server.ts ./server.ts

ENV NODE_ENV=production PORT=3000
EXPOSE 3000

USER app
CMD ["node", "server.ts"]
