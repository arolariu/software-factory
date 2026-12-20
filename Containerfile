ARG NODE_IMAGE=docker.io/library/node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
ARG RUST_IMAGE=docker.io/library/rust:1.95.0-slim-bookworm@sha256:d7482085ff5b415f84dba5647ae71606650bdef00db7aeb69f4b3d170c3e4082

FROM ${RUST_IMAGE} AS gateway-build
WORKDIR /app
COPY src-byoc ./src-byoc
RUN cargo build --release --locked --manifest-path src-byoc/Cargo.toml --bin factory-gateway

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
COPY . .
COPY --from=gateway-build /app/src-byoc/target/release/factory-gateway /app/src-byoc/target/release/factory-gateway
ARG BUILD_REVISION=
ARG BUILD_TIMESTAMP=
ARG BUILD_RUN_URL=
# Bound parallel database and server startups on shared build VMs without relaxing test deadlines.
RUN --network=none npm run check && npm test -- --maxWorkers=2 && npm run build
RUN rm dist/server/slices/identity/copilot-access.js dist/server/slices/settings/desktop-sidecar.js dist/server/slices/tasks/trials/copilot-cloud-trial.js dist/server/slices/tasks/trials/copilot-portal-trial.js dist/server/slices/runs/proofs/prove-team-runs.js dist/server/slices/runs/proofs/proof-steps.js

FROM npm-base AS prod-deps
RUN --mount=type=secret,id=npm_config,required=true \
    NPM_CONFIG_USERCONFIG=/run/secrets/npm_config \
    npm ci --omit=dev --include=optional --ignore-scripts --strict-peer-deps --no-audit --no-fund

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
COPY --from=gateway-build /app/src-byoc/target/release/factory-gateway /app/dist/bin/factory-gateway
COPY scripts/healthcheck.sh ./healthcheck.sh
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s \
    CMD ["timeout","2","bash","/app/healthcheck.sh"]
CMD ["node", "dist/server/main.js", "--container"]
