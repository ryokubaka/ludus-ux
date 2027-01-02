# Node 24 is Active LTS (2025–2026).
FROM node:24-alpine@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53 AS base

# Install dependencies only when needed
FROM base AS deps
RUN apk add --no-cache libc6-compat python3 make g++
WORKDIR /app

COPY package.json package-lock.json* ./
COPY vendor/braces ./vendor/braces
COPY vendor/picomatch ./vendor/picomatch
# One layer so the builder snapshots node_modules once.
# esbuild and noVNC come from package-lock.json like everything else.
# Do not add RUN --mount=type=cache: GitLab builds this file with Kaniko 1.23,
# which rejects that flag. npm is bumped so the install matches CI; the runner
# stage deletes it.
RUN npm install -g npm@11.14.0 \
 && npm ci --legacy-peer-deps \
 && mkdir -p /app/novnc-static \
 && ./node_modules/.bin/esbuild node_modules/@novnc/novnc/core/rfb.js \
        --bundle --format=esm --outfile=/app/novnc-static/rfb.js \
 && rm -rf node_modules/@novnc

# Rebuild the source code only when needed
FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1

# Next inlines NEXT_PUBLIC_* at build time. .env is not in the build context.
ARG NEXT_PUBLIC_LUX_GOAD_CHAIN_DEBUG=""
ENV NEXT_PUBLIC_LUX_GOAD_CHAIN_DEBUG=${NEXT_PUBLIC_LUX_GOAD_CHAIN_DEBUG}

# Copy the bundled noVNC ESM file into the Next.js public directory
COPY --from=deps /app/novnc-static ./public/novnc

RUN npm run build

# Compile the custom WebSocket proxy server into a self-contained CJS bundle.
# --external:next  keeps `next` as a runtime require() (it lives in standalone/node_modules).
# bufferutil/utf-8-validate are optional ws native addons — exclude so ws runs in pure-JS mode.
RUN ./node_modules/.bin/esbuild server/ws-server.ts \
    --bundle \
    --platform=node \
    --target=node24 \
    --format=cjs \
    --external:./server \
    --external:bufferutil \
    --external:utf-8-validate \
    --external:ssh2 \
    --external:better-sqlite3 \
    --outfile=.next/standalone/ws-server.js

# Production image, copy all the files and run next
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Patch Alpine (zlib and the rest of the base image) and add openssl plus
# util-linux-misc (/usr/bin/nsenter for the in-app host helper) before any app
# file is copied. A later source change then reuses this layer instead of
# downloading the package index again. Bump the base image digest when Node
# itself should move.
RUN apk update && apk upgrade --no-cache && apk add --no-cache openssl util-linux-misc

# Default uid/gid are outside the range typical host service accounts use.
# docker-compose.yml passes .env LUX_UID and LUX_GID. A change needs a rebuild.
# On the host, `getent passwd <uid>` should print nothing. A user namespace remap is safer still.
ARG LUX_UID=64532
ARG LUX_GID=64532
RUN addgroup --system --gid ${LUX_GID} nodejs \
 && adduser --system --uid ${LUX_UID} --ingroup nodejs nextjs

COPY --from=builder /app/public ./public
# noVNC files are already inside public/novnc (copied from deps stage → builder → here)

# Set the correct permission for prerender cache
RUN mkdir .next
RUN chown nextjs:nodejs .next

# Automatically leverage output traces to reduce image size
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

# Native addon: Next standalone trace can omit `better_sqlite3.node`, which breaks
# all SQLite-backed features (settings decrypt, GOAD tasks, etc.) at runtime.
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/better-sqlite3 ./node_modules/better-sqlite3

# Release notes API (`GET /api/changelog`) reads `CHANGELOG.md` from cwd — not part of Next standalone trace.
COPY --from=builder --chown=nextjs:nodejs /app/CHANGELOG.md ./CHANGELOG.md
# Sample exercise scenarios offered in setup.
COPY --from=builder --chown=nextjs:nodejs /app/docs/exercise-playbook/*.yml ./docs/exercise-playbook/
# Only what the app sends to the Ludus or Docker host, or runs itself.
COPY --from=builder --chown=nextjs:nodejs /app/scripts/upgrade.sh /app/scripts/lux-verify-tag.sh /app/scripts/lux-git-identity.sh ./scripts/
COPY --from=builder --chown=nextjs:nodejs /app/scripts/lux-host/lux-host /app/scripts/lux-host/sudoers.in /app/scripts/lux-host/record-update-key.mjs ./scripts/lux-host/

# Standalone Next runs with `node` only. The official Node image ships npm under
# /usr/local/lib/node_modules/npm with its own dependency tree; Trivy reports those
# CVEs on `trivy image` even though the container never executes npm at runtime.
RUN rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx \
    && for d in /opt/yarn-*; do [ -d "$d" ] && rm -rf "$d"; done 2>/dev/null || true

# Create SSH keys directory
RUN mkdir -p /app/ssh && chown nextjs:nodejs /app/ssh

# Create persistent data directory (SQLite DB lives here; volume-mounted at runtime)
RUN mkdir -p /app/data && chown nextjs:nodejs /app/data

# Optional directory when Node terminates TLS (DISABLE_HTTPS=false); unused with bundled nginx + DISABLE_HTTPS=true
RUN mkdir -p /app/certificates && chown nextjs:nodejs /app/certificates

# Copy and enable the entrypoint script.
# The entrypoint runs as root so it can inject hostname→IP mappings into
# /etc/hosts (needed when LUDUS_SSH_HOST is a name Docker can't resolve),
# then drops to the nextjs user before starting the app.
COPY docker/entrypoint.sh /app/docker-entrypoint.sh
# Strip Windows CRLF line endings so ash/sh can parse it on Alpine
RUN sed -i 's/\r//' /app/docker-entrypoint.sh && chmod +x /app/docker-entrypoint.sh

# Stay as root — entrypoint will su to nextjs after /etc/hosts setup.
EXPOSE 3000 443

ENV PORT=3000
ENV HOSTNAME=0.0.0.0

ENTRYPOINT ["/bin/sh", "/app/docker-entrypoint.sh"]
