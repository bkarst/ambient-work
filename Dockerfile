# The worker, the dashboard and the database tools. Build from the repository root:
#   docker build --target worker .
#   docker build --target web .
FROM node:22-slim AS base
ENV CI=true NEXT_TELEMETRY_DISABLED=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_HOME=/opt/corepack
WORKDIR /app
# Manifests first, so the dependency layer is reused until one of them changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm at the version package.json names, fetched once here and usable by the unprivileged user
# the containers run as, so `pnpm db:migrate` and `pnpm kill-switch` need no network at run time.
RUN corepack enable && corepack install && chmod -R a+rwX /opt/corepack
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY services/worker/package.json services/worker/
RUN pnpm install --frozen-lockfile
COPY packages packages
COPY services services
COPY apps apps
# The dashboard serves the install command from here.
COPY installer installer

# Also runs migrations, the seed and the kill switch: `pnpm db:migrate`, `pnpm kill-switch on`.
FROM base AS worker
USER node
CMD ["pnpm", "--filter", "@ambiently/worker", "exec", "tsx", "src/main.ts"]

# The production dashboard. Sign-in is not built yet (spec, Remaining work step 11) and the
# development sign-in is off in a production build, so until then Compose runs `web-dev`.
FROM base AS web
RUN pnpm --filter web build
USER node
EXPOSE 3000
CMD ["pnpm", "--filter", "web", "start"]

FROM base AS web-dev
RUN chown -R node /app/apps/web
USER node
EXPOSE 3000
CMD ["pnpm", "--filter", "web", "exec", "next", "dev", "--hostname", "0.0.0.0"]
