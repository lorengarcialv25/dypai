# Exporter image: pg_dump 17 + bun. Build from selfhost/:
#   docker build -f export/Dockerfile -t dypai-exporter .
#   docker run --rm -v "$PWD/out:/out" -e CONTROL_PLANE_DATABASE_URL=… -e … \
#     dypai-exporter --project <uuid> --out /out/app.dypai
FROM oven/bun:1 AS bun
FROM postgres:17-bookworm
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
# curl streams the upload from disk (constant memory, any size up to 5 GiB).
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /exporter
COPY admin/commands/bundle.ts admin/commands/bundle.ts
COPY export/export.ts export/live-web.ts export/
ENTRYPOINT ["bun", "/exporter/export/export.ts"]
