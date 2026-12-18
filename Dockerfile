# syntax=docker/dockerfile:1
#
# Stages: base -> build -> prod-deps -> migrate (release job only) -> runtime (last, so a bare
# `docker build .` yields the app image). Everything runs as the unprivileged `node` user.
#
# Install scripts: every `npm ci` here uses --ignore-scripts. That disables ALL dependency install
# scripts, not only esbuild's (the ETXTBSY failure came from esbuild's script, a dev-only tool).
# Nothing the scripts would have produced is assumed: each artifact is verified explicitly below
# (Prisma client + engine, bcrypt native binding, compiled output, schema engine, the absence of
# the Prisma CLI in the runtime image). If a check fails the build fails.
ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-bookworm-slim AS base
# Prisma needs OpenSSL to pick its engine; the slim image does not ship it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir /app && chown node:node /app
WORKDIR /app
USER node

# ---- build: full dependency tree, generated Prisma client, compiled output ----
FROM base AS build
COPY --chown=node:node package.json package-lock.json ./
RUN --mount=type=cache,target=/home/node/.npm,uid=1000,gid=1000 \
    npm ci --ignore-scripts --no-audit --no-fund
COPY --chown=node:node prisma ./prisma
# generated inside the target platform's stage, so the engine matches the image (never host-built)
RUN npx prisma generate
COPY --chown=node:node tsconfig.json tsconfig.build.json ./
COPY --chown=node:node src ./src
RUN npm run build
# explicit artifact checks (skipped install scripts must not hide a missing piece), plus the only
# source files swagger-jsdoc reads at runtime (route annotations), copied without the rest of src
RUN test -f dist/server.js \
 && test -f dist/scripts/bootstrapAdmin.js \
 && test -f node_modules/.prisma/client/index.js \
 && ls node_modules/.prisma/client/libquery_engine-*.node > /dev/null \
 && mkdir .swagger \
 && (cd src && find modules -name '*.routes.ts' -exec cp --parents {} ../.swagger/ \;)

# ---- prod-deps: production tree without the Prisma CLI ----
FROM base AS prod-deps
COPY --chown=node:node package.json package-lock.json ./
# `--omit=dev` still installs prisma (+ engines, typescript) because the lockfile marks them
# devOptional (optional peers of @prisma/client). The uninstall below removes the CLI and the
# packages only it needs; typescript is an optional peer that is not needed at runtime. The
# runtime stage then proves the tree works (scripts/verify-runtime-deps.js).
RUN --mount=type=cache,target=/home/node/.npm,uid=1000,gid=1000 \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm uninstall prisma --omit=dev --no-save --ignore-scripts --no-audit --no-fund \
 && rm -rf node_modules/typescript \
 && test ! -e node_modules/prisma \
 && test ! -e node_modules/@prisma/engines \
 && test ! -e node_modules/effect \
 && test ! -e node_modules/typescript

# ---- migrate: release job image (Prisma CLI, schema, migrations). Never the app. ----
FROM build AS migrate
# the schema engine is normally fetched by a skipped install script: fetch and check it here
RUN node node_modules/prisma/build/index.js -v > /dev/null \
 && ls node_modules/@prisma/engines/schema-engine-* > /dev/null
ENTRYPOINT ["node", "node_modules/prisma/build/index.js"]
CMD ["migrate", "deploy"]

# ---- runtime: the application image (last stage) ----
FROM base AS runtime
ENV NODE_ENV=production \
    PORT=5000
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/.swagger ./src
COPY --chown=node:node scripts/healthcheck.js ./scripts/healthcheck.js
# build-time proof that the runtime tree is complete and free of build tooling; not shipped
RUN --mount=type=bind,source=scripts/verify-runtime-deps.js,target=/tmp/verify-runtime-deps.js \
    --mount=type=bind,source=package.json,target=/tmp/package.json \
    node /tmp/verify-runtime-deps.js /tmp/package.json
EXPOSE 5000
STOPSIGNAL SIGTERM
# liveness only: a dependency outage or a draining instance must not look dead (readiness is /readyz)
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "scripts/healthcheck.js"]
CMD ["node", "dist/server.js"]
