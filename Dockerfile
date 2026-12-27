# syntax=docker/dockerfile:1.7

ARG NODE_BASE_IMAGE=node:26-bookworm-slim
ARG APP_DEPENDENCY_CHECKSUM=unknown
ARG APP_SOURCE_REVISION=unknown

FROM ${NODE_BASE_IMAGE} AS target-base

ENV PNPM_HOME=/pnpm
ENV COREPACK_HOME=/corepack
ENV PATH=$PNPM_HOME:$PATH

# Node stopped shipping corepack with 25: it reads the pinned pnpm from package.json, as before.
RUN npm install --global corepack@0.37.0 && corepack enable

WORKDIR /app

FROM target-base AS prod-deps

ARG TARGETARCH

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm applies patches/ (patchedDependencies) while it installs.
COPY patches ./patches
COPY apps/runtime/package.json ./apps/runtime/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/db/package.json ./packages/db/package.json
COPY packages/fansly/package.json ./packages/fansly/package.json
COPY packages/platform-core/package.json ./packages/platform-core/package.json
COPY packages/shared/package.json ./packages/shared/package.json

RUN --mount=type=cache,id=agency-hub-corepack-target-${TARGETARCH},target=/corepack,sharing=locked \
    --mount=type=cache,id=agency-hub-pnpm-target-${TARGETARCH},target=/pnpm/store,sharing=locked \
    pnpm config set store-dir /pnpm/store \
    && pnpm install --prod --frozen-lockfile --filter @agency_hub_core/runtime... \
    && pnpm rebuild --pending --filter @agency_hub_core/runtime...

FROM --platform=$BUILDPLATFORM ${NODE_BASE_IMAGE} AS build

ENV PNPM_HOME=/pnpm
ENV COREPACK_HOME=/corepack
ENV PATH=$PNPM_HOME:$PATH

RUN npm install --global corepack@0.37.0 && corepack enable

WORKDIR /app

ARG BUILDARCH

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm applies patches/ (patchedDependencies) while it installs.
COPY patches ./patches
COPY apps/dashboard/package.json ./apps/dashboard/package.json
COPY apps/runtime/package.json ./apps/runtime/package.json
COPY apps/workboard/package.json ./apps/workboard/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/db/package.json ./packages/db/package.json
COPY packages/fansly/package.json ./packages/fansly/package.json
COPY packages/platform-core/package.json ./packages/platform-core/package.json
COPY packages/sdk/package.json ./packages/sdk/package.json
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/typecheck/package.json ./packages/typecheck/package.json
COPY packages/ui/package.json ./packages/ui/package.json

RUN --mount=type=cache,id=agency-hub-corepack-build-${BUILDARCH},target=/corepack,sharing=locked \
    --mount=type=cache,id=agency-hub-pnpm-build-${BUILDARCH},target=/pnpm/store,sharing=locked \
    pnpm config set store-dir /pnpm/store \
    && pnpm install --frozen-lockfile \
    && pnpm rebuild --pending

COPY tsconfig.base.json tsconfig.json tsconfig.web.json vitest.config.ts ./
COPY apps ./apps
COPY packages ./packages
COPY scripts ./scripts

# Direct Docker/full deploys typecheck by default. CI may reuse its explicit
# typecheck or an identical-tree proof, but must opt out deliberately.
ARG CI_TYPECHECK_ALREADY_PASSED=false
RUN --mount=type=cache,id=agency-hub-corepack-build-${BUILDARCH},target=/corepack,sharing=locked \
    bash scripts/build-container.sh

# Changes only with the dependencies, so it is what CI keeps in its layer cache
# (.github/workflows/ci.yml, "Image layer cache"): whatever comes from the
# sources belongs to the next stage.
FROM ${NODE_BASE_IMAGE} AS runtime-deps

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

COPY package.json ./
COPY apps/runtime/package.json ./apps/runtime/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/db/package.json ./packages/db/package.json
COPY packages/fansly/package.json ./packages/fansly/package.json
COPY packages/platform-core/package.json ./packages/platform-core/package.json
COPY packages/shared/package.json ./packages/shared/package.json
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps/runtime/node_modules ./apps/runtime/node_modules
COPY --from=prod-deps /app/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=prod-deps /app/packages/db/node_modules ./packages/db/node_modules
COPY --from=prod-deps /app/packages/fansly/node_modules ./packages/fansly/node_modules
COPY --from=prod-deps /app/packages/shared/node_modules ./packages/shared/node_modules
RUN node apps/runtime/node_modules/playwright/cli.js install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* /tmp/*

FROM runtime-deps AS runtime

COPY scripts/smoke-playwright-runtime.mjs ./scripts/smoke-playwright-runtime.mjs
COPY --from=build /app/apps/dashboard/dist ./apps/dashboard/dist
COPY --from=build /app/apps/workboard/dist ./apps/workboard/dist
COPY --from=build /app/apps/runtime/dist ./apps/runtime/dist
COPY --from=build /app/packages/db/dist ./packages/db/dist
COPY --from=build /app/packages/db/migrations ./packages/db/migrations

# A V8 compile cache of this image's bundles (`startup.js`, `cli.js` and the
# packages they import), made here by the image's own Node: every process start
# (each role, every `cli.js` run) skips compiling them. Node keys the cache by
# its version and V8 flags and checks each entry against the file's contents,
# so an entry of another build is recompiled, never run. The dist-only overlay
# (scripts/deploy-production.sh, create_dist_overlay_context) drops this cache
# and makes its own from its dist: keep the two warm-ups the same.
ENV NODE_COMPILE_CACHE=/app/.node-compile-cache
RUN node apps/runtime/dist/startup.js print-public-capabilities >/dev/null \
    && node apps/runtime/dist/cli.js --help >/dev/null

# RUN implicitly receives every ARG declared in its stage. Keep release
# metadata after the browser install so a new revision reuses that layer.
ARG APP_DEPENDENCY_CHECKSUM=unknown
ARG APP_SOURCE_REVISION=unknown

LABEL agency-hub.dependency-checksum="${APP_DEPENDENCY_CHECKSUM}"
LABEL agency-hub.source-revision="${APP_SOURCE_REVISION}"
# What this image's sync engine does with a page whose transport is its
# browser (Project Browser PR 14): 1 — it reads sync_pages.transport and
# takes a page off its browser only once the leave is confirmed. The deploy's
# rollback reads it from its target (scripts/deploy-production.sh,
# verify_rollback_target_runs_no_browser_page): an image without it runs
# every page through Node, and is no target while a page is on its browser.
LABEL agency-hub.sync-page-transport="1"
# The build identity every role reports in its heartbeat
# (`runtime_instances.image_tag`) and the CLI inside the api compares with the
# sync role's (the step-3 switch precondition "same build").
ENV GIT_SHA=${APP_SOURCE_REVISION}

CMD ["node", "apps/runtime/dist/startup.js", "worker"]
