# syntax=docker/dockerfile:1
FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS base

# Node 26 no longer bundles Corepack. Install the exact pnpm version declared
# in package.json so local and container dependency resolution stay aligned.
RUN npm install --global pnpm@12.26.0 --no-audit --no-fund

WORKDIR /app
RUN chown -R node:node /app
USER node

FROM base AS deps
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS test
COPY --chown=node:node . .
CMD ["pnpm", "test"]

FROM deps AS build
COPY --chown=node:node . .
RUN pnpm build

# Known limitation (U1 scope): the runtime image keeps devDependencies and
# the full source tree instead of a slimmed production-only install, to keep
# this infrastructure spike simple. Revisit before a real production deploy.
FROM build AS runtime
ENV NODE_ENV=production
EXPOSE 3000
CMD ["pnpm", "start"]
