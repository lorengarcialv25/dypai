# DYPAI self-host admin API (build context: selfhost/).

# The web panel (panel-ui/: React + Vite) is built here, so the person who
# installs DYPAI needs nothing but Docker. Only the static dist/ is kept.
FROM oven/bun:1 AS panel
WORKDIR /panel-ui
COPY panel-ui/package.json panel-ui/bun.lock ./
RUN bun install --frozen-lockfile
COPY panel-ui ./
RUN bun run build

FROM oven/bun:1
WORKDIR /opt/dypai-api
# pg_restore/psql: import of apps from DYPAI cloud (src/importcloud.ts).
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client-17 \
 && rm -rf /var/lib/apt/lists/*
COPY api/package.json api/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY api/vendor ./vendor
COPY api/templates ./templates
COPY api/src ./src
COPY --from=panel /panel-ui/dist ./panel
COPY mcp/dypai-mcp.ts /opt/dypai-mcp/dypai-mcp.ts
EXPOSE 8080
CMD ["bun", "src/server.ts"]
