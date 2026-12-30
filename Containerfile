ARG NODE_IMAGE=docker.io/library/node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

FROM ${NODE_IMAGE} AS node-runtime

FROM mcr.microsoft.com/dotnet/sdk:10.0.405@sha256:20ea3ff66cb468380b277c332b64cf816a385e44179a11f43fbd9385de4b0f60 AS csharp
WORKDIR /app
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY scripts/build-csharp.mjs scripts/smoke-csharp.mjs ./scripts/
COPY tools/csharp/ ./tools/csharp/
RUN node scripts/build-csharp.mjs --fetch
RUN --network=none node scripts/build-csharp.mjs

FROM ${NODE_IMAGE} AS npm-base
WORKDIR /app
RUN --mount=type=secret,id=npm_config,required=true \
    NPM_CONFIG_USERCONFIG=/run/secrets/npm_config \
    npm install --global npm@12.2.3 --ignore-scripts --no-audit --no-fund
COPY package.json package-lock.json .npmrc ./

FROM npm-base AS build
# Factory-managed workspace and git-exec tests invoke local git >= 2.38 during npm test.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
RUN --mount=type=secret,id=npm_config,required=true \
    NPM_CONFIG_USERCONFIG=/run/secrets/npm_config \
    npm ci --include=dev --ignore-scripts --strict-peer-deps --no-audit --no-fund
COPY scripts/prepare-model.mjs ./scripts/
COPY src/server/slices/repository-information/model-assets.ts ./src/server/slices/repository-information/
RUN npm run model:prepare -- --fetch
COPY . .
COPY --from=csharp /app/.csharp/linux-x64 ./.csharp/linux-x64
ARG BUILD_REVISION=
ARG BUILD_TIMESTAMP=
ARG BUILD_RUN_URL=
# Nothing else would notice a stray file or a secret in src/. Stop at one before the slow checks.
RUN --network=none npm test -- src/server/core/source-files.test.ts
# Bound parallel database and server startups on shared build VMs without relaxing test deadlines.
RUN --network=none npm run check && npm test -- --maxWorkers=2 && npm run build:app
RUN rm dist/server/slices/identity/copilot-access.js dist/server/core/composition/desktop-sidecar.js dist/server/slices/runs/proofs/prove-team-runs.js dist/server/slices/runs/proofs/proof-steps.js

FROM npm-base AS prod-deps
RUN --mount=type=secret,id=npm_config,required=true \
    NPM_CONFIG_USERCONFIG=/run/secrets/npm_config \
    npm ci --omit=dev --include=optional --ignore-scripts --strict-peer-deps --no-audit --no-fund
COPY scripts/prune-inference.mjs ./scripts/
COPY src/server/slices/repository-information/native-runtime.ts ./src/server/slices/repository-information/
RUN --network=none node scripts/prune-inference.mjs node_modules

FROM ${NODE_IMAGE} AS runtime
# OpenSSL verifies TLS for the Copilot SDK runtime; Debian Bookworm's git (2.39.x >= 2.38)
# backs Factory-managed workspaces including `git merge-tree --write-tree`.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libssl3 git \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production PORT=3000 FACTORY_DATA_DIR=/data
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist ./dist
COPY scripts/healthcheck.sh ./healthcheck.sh
USER node
RUN --network=none --mount=type=bind,source=scripts/smoke-typescript-worker.mjs,target=/app/smoke-worker.mjs \
    node smoke-worker.mjs dist/server/slices/repository-information/typescript-worker.js /app
RUN --network=none --mount=type=bind,source=scripts/smoke-csharp.mjs,target=/app/smoke-csharp.mjs \
    node smoke-csharp.mjs dist/server/csharp
RUN --network=none --mount=type=bind,source=scripts/smoke-embedding.mjs,target=/app/smoke-embedding.mjs \
    node smoke-embedding.mjs dist/server/slices/repository-information/embeddings.js /app
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s \
    CMD ["timeout","2","bash","/app/healthcheck.sh"]
CMD ["node", "dist/server/main.js", "--container"]
