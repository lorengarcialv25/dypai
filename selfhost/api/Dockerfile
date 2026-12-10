# DYPAI self-host admin API (build context: selfhost/).
FROM oven/bun:1
WORKDIR /opt/dypai-api
COPY api/package.json api/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY api/vendor ./vendor
COPY api/templates ./templates
COPY api/src ./src
COPY mcp/dypai-mcp.ts /opt/dypai-mcp/dypai-mcp.ts
EXPOSE 8080
CMD ["bun", "src/server.ts"]
