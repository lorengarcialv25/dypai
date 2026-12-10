# DYPAI self-host admin API (build context: selfhost/).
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
COPY api/panel ./panel
COPY mcp/dypai-mcp.ts /opt/dypai-mcp/dypai-mcp.ts
EXPOSE 8080
CMD ["bun", "src/server.ts"]
