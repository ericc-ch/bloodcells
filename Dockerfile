# Blood to WASM.
FROM docker.io/library/debian:13-slim AS blood
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates clang curl git lld \
    && rm -rf /var/lib/apt/lists/*

# Same release as bloodcells/package.lock.
ENV BLOOD_VERSION=0.0.28
RUN curl -fsSL "https://raw.githubusercontent.com/anomalyco/blood/v${BLOOD_VERSION}/tools/install/install.sh" | sh
ENV PATH="/root/.blood/bin:${PATH}" BLOOD_CC=clang

WORKDIR /src/bloodcells
# A step of its own, so the packages are only downloaded again when these files change.
COPY bloodcells/workspace.blood bloodcells/package.lock bloodcells/package.blood ./
COPY bloodcells/deps/web/package.blood ./deps/web/
RUN blood pkg fetch
COPY bloodcells ./
RUN mkdir ../src && blood build bloodcells.bw_call -o ../src/bloodcells.wasm \
      --emit cdylib --target wasm32-unknown-unknown --opt z --lto full

# The web page, and the two packages the server needs.
FROM docker.io/oven/bun:1.4.5-slim AS web
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production && mv node_modules /node_modules \
    && bun install --frozen-lockfile
COPY index.html vite.config.ts ./
COPY public ./public
COPY src ./src
COPY --from=blood /src/src/bloodcells.wasm ./src/
RUN bun run build:web

FROM docker.io/library/node:24-slim
WORKDIR /app
COPY package.json server.ts ./
COPY --from=web /node_modules ./node_modules
COPY --from=web /app/dist ./dist

ENV NODE_ENV=production PORT=3000
EXPOSE 3000
USER node
CMD ["node", "server.ts"]
