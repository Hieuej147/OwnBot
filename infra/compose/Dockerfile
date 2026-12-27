ARG NODE_BUILD=node:24.18.1-bookworm@sha256:19cd848a0e073d34bd8cd5545a1b6b4d28489b3e3b607366621ced442bd5f6b4
ARG NODE_RUNTIME=node:24.18.1-bookworm-slim@sha256:235600a8101ab264e117b1768e925532262668dc9b581ef1dd7d96ced463b8e7
ARG CADDY_IMAGE=caddy:2@sha256:df7f1c2fb114453b951de51a98efc010db1655a92c2e86be6706714e2417a78d

FROM ${NODE_BUILD} AS manifests
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc .pnpmfile.cjs ./
RUN corepack enable && corepack install
COPY apps/agent-computer/package.json apps/agent-computer/
COPY apps/model-gateway/package.json apps/model-gateway/
COPY apps/server/package.json apps/server/
COPY apps/supervisor/package.json apps/supervisor/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/adapter-kit/package.json packages/adapter-kit/
COPY packages/adapters/package.json packages/adapters/
COPY packages/client-core/package.json packages/client-core/
COPY packages/contracts/package.json packages/contracts/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/runner/package.json packages/runner/
COPY packages/testkit/package.json packages/testkit/

FROM manifests AS web-build
RUN --mount=type=cache,target=/pnpm/store pnpm --filter @ownbot/web... install --frozen-lockfile --ignore-scripts --store-dir=/pnpm/store
COPY tsconfig.base.json ./
COPY apps/web/ apps/web/
COPY packages/client-core/ packages/client-core/
COPY packages/contracts/ packages/contracts/
COPY packages/dev-tools/ packages/dev-tools/
RUN pnpm --filter @ownbot/web build

FROM manifests AS runtime-deps
RUN --mount=type=cache,target=/pnpm/store pnpm --filter @ownbot/model-gateway... --filter @ownbot/server... --filter @ownbot/worker... --filter @ownbot/supervisor... install --prod --frozen-lockfile --ignore-scripts --store-dir=/pnpm/store

FROM ${NODE_RUNTIME} AS app
WORKDIR /app
ENV NODE_ENV=production NODE_OPTIONS=--experimental-transform-types
COPY --from=runtime-deps /app/ /app/
COPY apps/server/src/ apps/server/src/
COPY apps/model-gateway/src/ apps/model-gateway/src/
COPY apps/worker/src/ apps/worker/src/
COPY packages/adapter-kit/src/ packages/adapter-kit/src/
COPY packages/adapters/src/ packages/adapters/src/
COPY packages/contracts/src/ packages/contracts/src/
COPY packages/core/src/ packages/core/src/
COPY packages/runner/src/ packages/runner/src/
COPY packages/db/src/ packages/db/src/
COPY packages/db/drizzle/ packages/db/drizzle/
COPY packages/db/builtin-catalog/ packages/db/builtin-catalog/
COPY infra/compose/api-discovery.mjs infra/compose/supervisor-tunnel.mjs infra/compose/
COPY THIRD_PARTY_NOTICES ./
RUN install -d -o node -g node -m 0700 /data/artifacts /run/ownbot-model /run/ownbot-supervisor /credentials/accounts
USER node
CMD ["node", "apps/server/src/index.ts"]

FROM docker:28.5.2-cli@sha256:625d9431a9f54c5a2bc90f24f0e1c3d55b1349fd857dd85035f98c2c9acbdd4d AS docker-cli

FROM app AS supervisor
USER root
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY apps/supervisor/src/ apps/supervisor/src/
COPY apps/supervisor/provider-blocklist.json apps/supervisor/NOTICE apps/supervisor/
COPY apps/supervisor/scripts/probe-provider-config.mjs apps/supervisor/scripts/LICENSE.rakazo apps/supervisor/scripts/
RUN install -d -o node -g node -m 0700 /data/supervisor
USER node
CMD ["node", "apps/supervisor/src/main.ts"]

FROM ${NODE_BUILD} AS edge-launcher
COPY infra/compose/caddy-start.c /tmp/caddy-start.c
RUN cc -O2 -static -Wall -Wextra -Werror -o /usr/local/bin/ownbot-caddy-start /tmp/caddy-start.c

FROM ${CADDY_IMAGE} AS edge
ENV HOME=/data
RUN mkdir -p /data/caddy && chown 10001:10001 /data /config /data/caddy && chmod 0700 /data
# Drop the upstream file capability. A Kubernetes pod without privilege escalation cannot exec a
# binary whose file capabilities it may not gain, and binds low ports through a pod sysctl instead.
# Compose keeps binding them: its launcher raises an ambient capability that survives this exec.
RUN setcap -r /usr/bin/caddy
COPY --from=edge-launcher /usr/local/bin/ownbot-caddy-start /usr/local/bin/ownbot-caddy-start
COPY --from=web-build /app/apps/web/dist/ /srv/
COPY infra/compose/Caddyfile infra/compose/Caddyfile.direct infra/compose/Caddyfile.cloudflare infra/compose/Caddyfile.upstream.* infra/compose/Caddyfile.internal.* /etc/caddy/
COPY --chmod=0755 infra/compose/caddy-entrypoint.sh /usr/local/bin/ownbot-caddy-entrypoint
ENTRYPOINT ["/usr/local/bin/ownbot-caddy-entrypoint"]
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
