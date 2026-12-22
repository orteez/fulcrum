# Multi-stage, cloud-agnostic Docker image for self-hosting Fulcrum
# Serves both the stateless Fastify OLAP API (DuckDB + Parquet) and built Vite SPA on :3001

# Base image pinning: deliberately a moving tag. A digest pin must be the multi-arch INDEX digest
# (`docker buildx imagetools inspect node:22-bookworm-slim`), which cannot be resolved offline; a
# digest copied from a local single-arch pull would break arm64 builds. Dependabot (docker ecosystem,
# see .github/dependabot.yml) proposes updates; pin the index digest here when you have registry access.
FROM node:22-bookworm-slim AS base
RUN corepack enable && corepack prepare pnpm@10.0.0 --activate
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json ./packages/core/
COPY packages/engine/package.json ./packages/engine/
COPY packages/ingest/package.json ./packages/ingest/
COPY packages/api/package.json ./packages/api/
COPY packages/eval/package.json ./packages/eval/
COPY apps/web/package.json ./apps/web/
RUN pnpm install --frozen-lockfile

# Production-only dependency tree for the runtime image (no eslint/vitest/tsx/vite/typescript).
FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json ./packages/core/
COPY packages/engine/package.json ./packages/engine/
COPY packages/ingest/package.json ./packages/ingest/
COPY packages/api/package.json ./packages/api/
COPY packages/eval/package.json ./packages/eval/
COPY apps/web/package.json ./apps/web/
RUN pnpm install --frozen-lockfile --prod --filter @fulcrum/api...

FROM deps AS build
COPY tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
RUN pnpm build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    DATA_DIR=/app/data \
    STATIC_DIR=/app/apps/web/dist

COPY --from=build /app/package.json /app/pnpm-workspace.yaml ./
COPY LICENSE ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/packages/core/package.json ./packages/core/
COPY --from=build /app/packages/core/dist ./packages/core/dist
COPY --from=prod-deps /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=build /app/packages/engine/package.json ./packages/engine/
COPY --from=build /app/packages/engine/dist ./packages/engine/dist
COPY --from=prod-deps /app/packages/engine/node_modules ./packages/engine/node_modules
COPY --from=build /app/packages/api/package.json ./packages/api/
COPY --from=build /app/packages/api/dist ./packages/api/dist
COPY --from=prod-deps /app/packages/api/node_modules ./packages/api/node_modules
COPY --from=build /app/apps/web/dist ./apps/web/dist

# /app/data is the dataset volume (first boot auto-seeds ONLY an empty dir; see ADR-0017). The
# image-owned empty dir lets a NAMED volume inherit node:node ownership; bind mounts keep host ownership
# (chown the host dir to uid 1000 or use a named volume). The root filesystem can run read-only:
# DuckDB spills to /tmp (mount a tmpfs there) and nothing else is written outside /app/data.
RUN mkdir -p /app/data && chown -R node:node /app/data
VOLUME ["/app/data"]
USER node

# Production init step (preferred over seeding inside server boot):
#   docker run --rm -v fulcrum-data:/app/data fulcrum:local node packages/engine/dist/seed.js
# Boot-time auto-seed takes ~8s (default) to ~100s (9x scale) before the port opens, hence the generous
# start-period below.
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "packages/api/dist/index.js"]
