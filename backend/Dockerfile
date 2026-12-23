# syntax=docker/dockerfile:1
#
# Quittance API image. Build context is backend/:
#
#   docker build -t quittance-api backend
#   docker run --read-only --tmpfs /tmp -p 3001:3001 quittance-api
#
# The base is pinned by digest. The digest is the multi-architecture index, so
# the same line builds for linux/amd64 and linux/arm64. To update it, pull the
# new tag, read `docker image inspect --format '{{index .RepoDigests 0}}'` and
# replace NODE_IMAGE below; the CI "Container image" job rebuilds and rescans it.
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

# ---- build: full dependencies, compile TypeScript --------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build

# ---- deps: production dependencies only ------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ---- runtime ----------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
# tini is PID 1, so SIGTERM from `docker stop` reaches Node, which then stops
# the background jobs and closes the listener (see src/lifecycle/server-lifecycle.ts).
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/* \
 # The server runs with plain node; npm and its bundled packages are not
 # needed at run time and only widen the image.
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

ENV NODE_ENV=production \
    PORT=3001
WORKDIR /app
COPY --from=deps  --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
# Fonts for the server-rendered proof PDF (src/pdf/proof-renderer.ts).
COPY --chown=root:root assets ./assets
COPY --chown=root:root package.json ./

# Application files belong to root and are read-only to the service user, which
# is the unprivileged `node` account (uid 1000). The only writable path the
# server needs is /tmp, so the container runs with `--read-only --tmpfs /tmp`.
USER node
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--enable-source-maps", "dist/server-mvp.js"]
