# syntax=docker/dockerfile:1

# Pinned to the exact Bun version CI tests against (package.json#packageManager).
FROM oven/bun:1.3.14-alpine@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0 AS base
WORKDIR /app

RUN apk add --no-cache libcrypto3=3.5.10-r0 libssl3=3.5.10-r0

# Install dependencies separately for caching
FROM base AS deps
COPY bun.lock package.json tsconfig.json ./
COPY drizzle.config.ts ./
COPY patches/ ./patches/
RUN bun install --frozen-lockfile

# Production-only dependencies for the runtime image (devDeps never ship)
FROM base AS prod-deps
COPY bun.lock package.json tsconfig.json ./
COPY drizzle.config.ts ./
COPY patches/ ./patches/
RUN bun install --frozen-lockfile --production

# Build the application
FROM deps AS build
# Ensure `bun build` inlines production NODE_ENV so the prod logger path is used
# and pino-pretty (devDependency) is not required at runtime.
ENV NODE_ENV=production
COPY . ./
RUN bun run build

# Test image retains dev dependencies and source/tests so CI can execute the
# hermetic unit suite with Docker networking disabled.
FROM deps AS test
ENV NODE_ENV=test
RUN apk add --no-cache bash coreutils curl
COPY . ./
CMD ["bun", "test", "tests/unit"]

# Build the host-side runner as a glibc Linux executable. The final image only
# carries the artifact so deploy can extract it to the VPS; it is never run in
# the application container.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS host-runner-build
WORKDIR /app
COPY bun.lock package.json tsconfig.json ./
COPY drizzle.config.ts ./
COPY patches/ ./patches/
RUN bun install --frozen-lockfile
COPY src ./src
RUN bun build src/content/host-grok-runner.ts --compile --target=bun-linux-x64 --outfile=/out/letletme-grok-runner

# Smoke-test image intentionally contains only the compiled artifact and the
# Bun runtime. It must not inherit the builder's node_modules, because the
# deployed host runner is extracted as a standalone executable on the VPS.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS host-runner-smoke
COPY --from=host-runner-build /out/letletme-grok-runner /out/letletme-grok-runner

# Final runtime image
FROM oven/bun:1.3.14-alpine@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0 AS runner
WORKDIR /app
ENV NODE_ENV=production

RUN apk add --no-cache libcrypto3=3.5.10-r0 libssl3=3.5.10-r0
RUN apk add --no-cache \
  busybox=1.37.0-r24 busybox-binsh=1.37.0-r24 ssl_client=1.37.0-r24 \
  musl=1.2.5-r13 musl-utils=1.2.5-r13 \
  zlib=1.4-r0

# Copy runtime files
COPY --from=build /app/package.json ./
COPY --from=build /app/bun.lock ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/src ./src
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/config/briefing ./config/briefing
COPY --from=build /app/drizzle.config.ts ./
COPY --from=build /app/validate-env.ts ./
COPY --from=build /app/tsconfig.json ./
COPY --from=host-runner-build /out/letletme-grok-runner /app/letletme-grok-runner

RUN addgroup -S -g 1555 letletme-grok-bridge \
    && addgroup -S -g 1001 appuser \
    && adduser -S -D -H -u 1001 -G appuser appuser \
    && mkdir -p /home/appuser /tmp \
    && chown appuser:appuser /home/appuser \
    && chown -R appuser:appuser /app
USER appuser
ENV HOME=/home/appuser

RUN test -x /app/letletme-grok-runner

EXPOSE 3000

CMD ["bun", "dist/index.js"]
