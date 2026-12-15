# Build stage
# Pinned by digest (immutable): a moving tag could ship unexpected or
# compromised content. Update deliberately: `crane digest node:22-alpine`.
FROM node:22-alpine@sha256:16e22a550f3863206a3f701448c45f7912c6896a62de43add43bb9c86130c3e2 AS builder
WORKDIR /app

# The lockfile is pnpm's, so npm cannot install from it. Corepack ships with
# Node 22 and fetches exactly the pnpm version package.json names.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable pnpm

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY scripts/ ./scripts/
COPY src/ ./src/
# Build, then drop the dev dependencies so the runtime stage can copy
# node_modules as it is.
RUN pnpm run build && pnpm prune --prod

# Runtime stage
FROM node:22-alpine@sha256:16e22a550f3863206a3f701448c45f7912c6896a62de43add43bb9c86130c3e2 AS runtime
WORKDIR /app

ENV NODE_ENV=production
# Port default, overridden by the docker-compose environment section
ENV PORT=3456
# The config directory is mounted here (see docker-compose.yml).
ENV ACCOUNTS_PATH=/home/node/.cc-router/accounts.json

# Drop root: the node:alpine base already ships an unprivileged `node` user (uid
# 1000). Any RCE in the process is then non-root with no write access outside
# the app dir. NOTE (Linux hosts): the mounted ~/.cc-router directory must be
# readable/writable by uid 1000, or set `user:` in docker-compose to match the
# host owner. Otherwise token-refresh writes will fail.
COPY --chown=node:node package.json ./
COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/dist ./dist
# A named volume mounted here starts out owned by `node`.
RUN mkdir -p /home/node/.cc-router && chown node:node /app /home/node/.cc-router
USER node

EXPOSE 3456

ENTRYPOINT ["node", "dist/cli/index.js"]
# Foreground: without it `start` asks for run preferences, or hands off to a
# background daemon and exits, and either one stops the container.
CMD ["start", "--foreground"]
